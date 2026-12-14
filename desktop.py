"""Frameless native WebView2 desktop shell for GoodWill.

Features:
- Native Win11 rounded corners, Aero Snap, persistent localStorage.
- System tray icon (WinForms NotifyIcon via pythonnet); X hides to tray, Quit exits cleanly.
- --tray flag starts hidden in the tray (used by Windows Startup).
- Single-instance IPC: launching again brings the existing window to front.
- Windows notifications (polls /api/notifications every 15s; click opens the target page).
- Pop-out windows via JsApi.pop_out(url, kind, title) with remembered size/position per kind.
"""
from __future__ import annotations

import argparse
import ctypes
import json
import os
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import requests
import webview

ROOT = Path(__file__).parent
ICON_PATH = ROOT / "static" / "app.ico"
STORAGE_DIR = Path(os.environ.get("LOCALAPPDATA", str(ROOT))) / "MarketsDashboard" / "webview2"
BOUNDS_FILE = STORAGE_DIR / "popout_bounds.json"
IPC_PORT = 47891

WM_GETMINMAXINFO = 0x0024
WM_NCDESTROY = 0x0082
WM_NCCALCSIZE = 0x0083
WM_POWERBROADCAST = 0x0218
PBT_APMRESUMESUSPEND = 0x0007
PBT_APMRESUMEAUTOMATIC = 0x0012
GWLP_WNDPROC = -4
GWL_STYLE = -16
WS_CAPTION = 0x00C00000
WS_SYSMENU = 0x00080000
WS_THICKFRAME = 0x00040000
WS_MINIMIZEBOX = 0x00020000
WS_MAXIMIZEBOX = 0x00010000
MONITOR_DEFAULTTONEAREST = 2
ABM_GETSTATE = 0x00000004
ABM_GETTASKBARPOS = 0x00000005
ABS_AUTOHIDE = 0x00000001
ABE_LEFT, ABE_TOP, ABE_RIGHT, ABE_BOTTOM = 0, 1, 2, 3
HWND_TOPMOST = -1
HWND_NOTOPMOST = -2
SWP_NOSIZE = 0x0001
SWP_NOMOVE = 0x0002
SWP_NOZORDER = 0x0004
SWP_NOACTIVATE = 0x0010
SWP_FRAMECHANGED = 0x0020
WM_SETICON = 0x0080
ICON_SMALL = 0
ICON_BIG = 1
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x0010
LR_DEFAULTSIZE = 0x0040
WM_NCLBUTTONDOWN = 0x00A1
HTCAPTION = 2
SW_HIDE = 0
SW_MAXIMIZE = 3
SW_SHOW = 5
SW_MINIMIZE = 6
SW_RESTORE = 9
DWMWA_TRANSITIONS_FORCEDISABLED = 3
DWMWA_USE_IMMERSIVE_DARK_MODE = 20
DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMWCP_ROUND = 2
DWMWCP_DONOTROUND = 1
DWMWA_BORDER_COLOR = 34
DWMWA_COLOR_DEFAULT = 0xFFFFFFFF
DWMWA_COLOR_NONE = 0xFFFFFFFE


def _port_open(host: str = "127.0.0.1", port: int = 8000) -> bool:
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except OSError:
        return False


def _signal_existing(msg: str = "SHOW") -> bool:
    """If another desktop.py is listening on IPC_PORT, send a command to the existing instance and return True."""
    try:
        with socket.create_connection(("127.0.0.1", IPC_PORT), timeout=0.4) as s:
            s.sendall(msg.encode("utf-8"))
            return True
    except OSError:
        return False


def _get_hwnd(win) -> int:
    try:
        if getattr(win, "native", None) is not None:
            return int(win.native.Handle.ToInt64())
    except Exception:
        pass
    try:
        return int(ctypes.windll.user32.FindWindowW(None, "GoodWill"))
    except Exception:
        return 0


def _on_ui(win, fn) -> None:
    try:
        native = getattr(win, "native", None)
        if native is not None and getattr(native, "InvokeRequired", False):
            from System import Action
            native.Invoke(Action(fn))
            return
    except Exception:
        pass
    fn()


_SUBCLASSES: dict[int, tuple] = {}
_WAKE_TIMER: list = [None]
_TICKER_WIN: list = [None]
_MAIN_REF: list = [None]  # (win, tray)
_JUMPLIST_DONE = False


def _set_topmost(hwnd: int, on: bool) -> None:
    if not hwnd:
        return
    try:
        u32 = ctypes.windll.user32
        u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
        u32.SetWindowPos.restype = ctypes.c_int
        u32.SetWindowPos(hwnd, HWND_TOPMOST if on else HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
    except Exception:
        pass


def _notify_windows_wake() -> None:
    """Debounced 2.5s after Windows wakes from sleep so Wi-Fi reconnects before refreshing live quotes."""
    prev = _WAKE_TIMER[0]
    if prev is not None:
        prev.cancel()

    def _fire():
        js = (
            "try{window.dispatchEvent(new CustomEvent('gw:wake'));"
            "var f=document.getElementById('appFrame');"
            "if(f&&f.contentWindow)f.contentWindow.dispatchEvent(new CustomEvent('gw:wake'));}catch(e){}"
        )
        for w in list(webview.windows):
            try:
                _on_ui(w, lambda win=w: win.evaluate_js(js))
            except Exception:
                pass

    t = threading.Timer(2.5, _fire)
    t.daemon = True
    _WAKE_TIMER[0] = t
    t.start()


def _register_jump_list() -> None:
    """Register native Windows Taskbar Jump List tasks under GoodWill.Dashboard."""
    global _JUMPLIST_DONE
    if _JUMPLIST_DONE:
        return
    try:
        dll = Path(os.environ.get("LOCALAPPDATA", "")) / "MarketsDashboard" / "AppId.dll"
        if not dll.is_file():
            return
        import clr
        clr.AddReference(str(dll))
        import AppId  # type: ignore
        if not hasattr(AppId, "SetJumpList"):
            return
        conhost = f'{os.environ.get("WINDIR", r"C:\Windows")}\\System32\\conhost.exe'
        base = f'--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{ROOT / "launch.ps1"}"'
        ico = str(ICON_PATH)
        wd = str(ROOT)
        from System import Array, String
        rows = [
            ("Portfolio", f'{base} -Open /portfolio.html'),
            ("Screener", f'{base} -Open /screener.html'),
            ("Macro & Rates", f'{base} -Open /rates.html'),
            ("Equities & 13F", f'{base} -Open /equities.html'),
            ("Mini Ticker Bar", f'{base} -TickerBar'),
        ]
        tasks = Array[Array[String]]([Array[String]([title, conhost, args, wd, ico]) for title, args in rows])
        AppId.SetJumpList("GoodWill.Dashboard", tasks)
        _JUMPLIST_DONE = True
    except Exception:
        pass


class _POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


class _RECT(ctypes.Structure):
    _fields_ = [("left", ctypes.c_long), ("top", ctypes.c_long), ("right", ctypes.c_long), ("bottom", ctypes.c_long)]


class _MINMAXINFO(ctypes.Structure):
    _fields_ = [
        ("ptReserved", _POINT),
        ("ptMaxSize", _POINT),
        ("ptMaxPosition", _POINT),
        ("ptMinTrackSize", _POINT),
        ("ptMaxTrackSize", _POINT),
    ]


class _MONITORINFO(ctypes.Structure):
    _fields_ = [("cbSize", ctypes.c_uint), ("rcMonitor", _RECT), ("rcWork", _RECT), ("dwFlags", ctypes.c_uint)]


class _APPBARDATA(ctypes.Structure):
    _fields_ = [
        ("cbSize", ctypes.c_uint),
        ("hWnd", ctypes.c_void_p),
        ("uCallbackMessage", ctypes.c_uint),
        ("uEdge", ctypes.c_uint),
        ("rc", _RECT),
        ("lParam", ctypes.c_ssize_t),
    ]


_WNDPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t)


def _auto_hide_taskbar_edge() -> int | None:
    """Return the docked edge (ABE_*) if the Windows taskbar is set to auto-hide, else None."""
    try:
        u32 = ctypes.windll.user32
        s32 = ctypes.windll.shell32
        s32.SHAppBarMessage.argtypes = [ctypes.c_uint, ctypes.POINTER(_APPBARDATA)]
        s32.SHAppBarMessage.restype = ctypes.c_size_t
        abd = _APPBARDATA()
        abd.cbSize = ctypes.sizeof(_APPBARDATA)
        abd.hWnd = u32.FindWindowW("Shell_TrayWnd", None)
        state = s32.SHAppBarMessage(ABM_GETSTATE, ctypes.byref(abd))
        if not (state & ABS_AUTOHIDE):
            return None
        if s32.SHAppBarMessage(ABM_GETTASKBARPOS, ctypes.byref(abd)):
            return int(abd.uEdge)
        return ABE_BOTTOM
    except Exception:
        return None


def _square_frame(hwnd: int, square: bool) -> None:
    """Square corners and no 1px border while the window fills the screen. It's sized to the work area rather than
    maximized by Windows (see _work_area_for_hwnd), so Windows 11 would otherwise keep a normal window's rounded
    corners and border, leaving slivers of the desktop at the edges. Back to round with the border on restore."""
    try:
        dwm = ctypes.windll.dwmapi
        corner = ctypes.c_int(DWMWCP_DONOTROUND if square else DWMWCP_ROUND)
        dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), DWMWA_WINDOW_CORNER_PREFERENCE, ctypes.byref(corner), ctypes.sizeof(corner))
        color = ctypes.c_uint(DWMWA_COLOR_NONE if square else DWMWA_COLOR_DEFAULT)
        dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), DWMWA_BORDER_COLOR, ctypes.byref(color), ctypes.sizeof(color))
    except Exception:
        pass


def _work_area_for_hwnd(hwnd: int) -> tuple[int, int, int, int] | None:
    """Return (x, y, w, h) for maximized frameless window on hwnd's monitor, leaving a 2px strip on
    the auto-hide taskbar edge so Windows reveals the taskbar on hover instead of exclusive fullscreen."""
    try:
        u32 = ctypes.windll.user32
        mon_from_win = u32.MonitorFromWindow
        mon_from_win.argtypes = [ctypes.c_void_p, ctypes.c_uint]
        mon_from_win.restype = ctypes.c_void_p
        get_mon_info = u32.GetMonitorInfoW
        get_mon_info.argtypes = [ctypes.c_void_p, ctypes.POINTER(_MONITORINFO)]
        get_mon_info.restype = ctypes.c_int
        hmon = mon_from_win(hwnd, MONITOR_DEFAULTTONEAREST)
        mi = _MONITORINFO()
        mi.cbSize = ctypes.sizeof(_MONITORINFO)
        if not (hmon and get_mon_info(hmon, ctypes.byref(mi))):
            return None
        rc_m, rc_w = mi.rcMonitor, mi.rcWork
        x, y = rc_w.left, rc_w.top
        w, h = rc_w.right - rc_w.left, rc_w.bottom - rc_w.top
        if rc_w.left == rc_m.left and rc_w.top == rc_m.top and rc_w.right == rc_m.right and rc_w.bottom == rc_m.bottom:
            edge = _auto_hide_taskbar_edge()
            if edge is None or edge == ABE_BOTTOM:
                h -= 2
            elif edge == ABE_TOP:
                y += 2
                h -= 2
            elif edge == ABE_LEFT:
                x += 2
                w -= 2
            elif edge == ABE_RIGHT:
                w -= 2
        return (x, y, w, h)
    except Exception:
        return None


def _enable_native_animations(hwnd: int) -> None:
    """Restore Win11 DWM open/close/minimize/restore animations on a frameless window.

    Frameless WinForms windows lack WS_CAPTION/WS_MINIMIZEBOX, so DWM treats them as popups
    and skips animations. Adding those styles while handling WM_NCCALCSIZE (returning 0)
    keeps the window completely frameless while re-enabling native taskbar and open/close transitions.
    """
    if not hwnd or hwnd in _SUBCLASSES:
        return
    try:
        u32 = ctypes.windll.user32
        get_wl = getattr(u32, "GetWindowLongPtrW", u32.GetWindowLongW)
        set_wl = getattr(u32, "SetWindowLongPtrW", u32.SetWindowLongW)
        get_wl.argtypes = [ctypes.c_void_p, ctypes.c_int]
        get_wl.restype = ctypes.c_ssize_t
        set_wl.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_ssize_t]
        set_wl.restype = ctypes.c_ssize_t
        call_wp = u32.CallWindowProcW
        call_wp.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint, ctypes.c_size_t, ctypes.c_ssize_t]
        call_wp.restype = ctypes.c_ssize_t

        orig = get_wl(hwnd, GWLP_WNDPROC)
        if not orig:
            return

        def _wndproc(h, msg, wp, lp):
            if msg == WM_NCCALCSIZE and wp != 0:
                return 0
            if msg == WM_NCDESTROY:
                set_wl(h, GWLP_WNDPROC, orig)
                _SUBCLASSES.pop(hwnd, None)
            return call_wp(orig, h, msg, wp, lp)

        cb = _WNDPROC(_wndproc)
        _SUBCLASSES[hwnd] = (cb, orig)
        set_wl(hwnd, GWLP_WNDPROC, ctypes.cast(cb, ctypes.c_void_p).value)

        style = get_wl(hwnd, GWL_STYLE)
        style |= WS_CAPTION | WS_THICKFRAME | WS_MINIMIZEBOX | WS_MAXIMIZEBOX | WS_SYSMENU
        set_wl(hwnd, GWL_STYLE, style)

        try:
            dwm = ctypes.windll.dwmapi
            disabled = ctypes.c_int(0)
            dwm.DwmSetWindowAttribute(ctypes.c_void_p(hwnd), DWMWA_TRANSITIONS_FORCEDISABLED, ctypes.byref(disabled), ctypes.sizeof(disabled))
        except Exception:
            pass

        u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
        u32.SetWindowPos.restype = ctypes.c_int
        u32.SetWindowPos(hwnd, 0, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED)
    except Exception:
        pass


def _style_window(win, native_anim: bool = True) -> None:
    hwnd = _get_hwnd(win)
    if not hwnd:
        return
    if native_anim:
        _enable_native_animations(hwnd)
    try:
        dwm = ctypes.windll.dwmapi
        dark = ctypes.c_int(1)
        dwm.DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ctypes.byref(dark), ctypes.sizeof(dark))
        corner = ctypes.c_int(DWMWCP_ROUND)
        dwm.DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ctypes.byref(corner), ctypes.sizeof(corner))
    except Exception:
        pass

    try:
        if ICON_PATH.is_file():
            user32 = ctypes.windll.user32
            hicon = user32.LoadImageW(0, str(ICON_PATH), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
            if hicon:
                user32.SendMessageW(hwnd, WM_SETICON, ICON_BIG, hicon)
                user32.SendMessageW(hwnd, WM_SETICON, ICON_SMALL, hicon)
            if getattr(win, "native", None) is not None:
                from System.Drawing import Icon
                win.native.Icon = Icon(str(ICON_PATH))
    except Exception:
        pass

    try:
        dll = Path(os.environ.get("LOCALAPPDATA", "")) / "MarketsDashboard" / "AppId.dll"
        if dll.is_file():
            import clr
            clr.AddReference(str(dll))
            import AppId  # type: ignore
            from System import IntPtr
            relaunch = (
                f'"{os.environ.get("WINDIR", r"C:\Windows")}\\System32\\conhost.exe" '
                f'--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File "{ROOT / "launch.ps1"}"'
            )
            AppId.SetForWindow(IntPtr(hwnd), "GoodWill.Dashboard", relaunch, f"{ICON_PATH},0", "GoodWill")
    except Exception:
        pass
    _register_jump_list()


def _load_bounds() -> dict:
    try:
        return json.loads(BOUNDS_FILE.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _save_bounds(kind: str, win) -> None:
    try:
        b = _load_bounds()
        b[kind] = {"x": int(win.x), "y": int(win.y), "width": int(win.width), "height": int(win.height)}
        STORAGE_DIR.mkdir(parents=True, exist_ok=True)
        BOUNDS_FILE.write_text(json.dumps(b, indent=2), encoding="utf-8")
    except Exception:
        pass


def _toggle_ticker_bar() -> dict[str, bool]:
    """Open or close the floating always-on-top Mini Ticker Bar."""
    cur = _TICKER_WIN[0]
    if cur is not None and cur in webview.windows:
        _save_bounds("tickerbar", cur)
        _TICKER_WIN[0] = None
        try:
            _on_ui(cur, cur.destroy)
        except Exception:
            pass
        return {"open": False}
    b = _load_bounds().get("tickerbar") or {}
    tb_api = JsApi(is_popout=True, kind="tickerbar")
    tb_win = webview.create_window(
        title="GoodWill Ticker",
        url="http://127.0.0.1:8000/tickerbar.html",
        js_api=tb_api,
        width=int(b.get("width", 780)),
        height=int(b.get("height", 44)),
        x=b.get("x"),
        y=b.get("y"),
        min_size=(420, 40),
        resizable=True,
        frameless=True,
        easy_drag=False,
        on_top=True,
        background_color="#0c0d10",
    )
    tb_api.attach(tb_win)
    _TICKER_WIN[0] = tb_win

    def _on_shown():
        _style_window(tb_win, native_anim=False)
        _set_topmost(_get_hwnd(tb_win), True)

    tb_win.events.shown += lambda: _on_ui(tb_win, _on_shown)
    return {"open": True}


class JsApi:
    def __init__(self, is_popout: bool = False, kind: str = "main") -> None:
        self._win = None
        self._is_popout = is_popout
        self._kind = kind
        self._topmost = kind == "tickerbar"
        self._maximized = False
        self._restore_rect: tuple[int, int, int, int] | None = None

    def attach(self, win) -> None:
        self._win = win

    def minimize(self) -> None:
        if not self._win:
            return

        def _min():
            hwnd = _get_hwnd(self._win)
            if hwnd:
                ctypes.windll.user32.ShowWindow(ctypes.c_void_p(hwnd), SW_MINIMIZE)
            else:
                self._win.minimize()

        _on_ui(self._win, _min)

    def set_topmost(self, on: bool | None = None) -> dict[str, bool]:
        if not self._win:
            return {"topmost": False}
        target = (not self._topmost) if on is None else bool(on)
        self._topmost = target

        def _apply():
            _set_topmost(_get_hwnd(self._win), target)

        _on_ui(self._win, _apply)
        return {"topmost": target}

    def toggle_ticker_bar(self) -> dict[str, bool]:
        return _toggle_ticker_bar()

    def open_main(self, url: str = "/app.html") -> None:
        ref = _MAIN_REF[0]
        if ref:
            _, tray = ref
            tray.show_window(url)

    def toggle_maximize(self) -> dict[str, bool]:
        if not self._win:
            return {"maximized": False}
        state = {"maximized": self._maximized}

        def _toggle():
            hwnd = _get_hwnd(self._win)
            if not hwnd:
                return
            u32 = ctypes.windll.user32
            if u32.IsZoomed(hwnd):
                u32.ShowWindow(hwnd, SW_RESTORE)
                _square_frame(hwnd, False)
                self._maximized = False
                state["maximized"] = False
                return
            if self._maximized and self._restore_rect:
                rx, ry, rw, rh = self._restore_rect
                u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
                u32.SetWindowPos.restype = ctypes.c_int
                u32.SetWindowPos(hwnd, 0, rx, ry, rw, rh, 0x0004 | 0x0040)  # SWP_NOZORDER | SWP_SHOWWINDOW
                _square_frame(hwnd, False)
                self._maximized = False
                state["maximized"] = False
            else:
                rc = _RECT()
                if u32.GetWindowRect(hwnd, ctypes.byref(rc)):
                    self._restore_rect = (rc.left, rc.top, rc.right - rc.left, rc.bottom - rc.top)
                area = _work_area_for_hwnd(hwnd)
                if area:
                    ax, ay, aw, ah = area
                    u32.SetWindowPos.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_uint]
                    u32.SetWindowPos.restype = ctypes.c_int
                    u32.SetWindowPos(hwnd, 0, ax, ay, aw, ah, 0x0004 | 0x0040)
                    _square_frame(hwnd, True)
                    self._maximized = True
                    state["maximized"] = True
                else:
                    u32.ShowWindow(hwnd, SW_MAXIMIZE)
                    self._maximized = True
                    state["maximized"] = True

        _on_ui(self._win, _toggle)
        return state

    def start_drag(self) -> None:
        if not self._win:
            return

        def _drag():
            hwnd = _get_hwnd(self._win)
            if not hwnd:
                return
            user32 = ctypes.windll.user32
            user32.ReleaseCapture()
            user32.SendMessageW(hwnd, WM_NCLBUTTONDOWN, HTCAPTION, 0)

        _on_ui(self._win, _drag)

    def close(self) -> None:
        if not self._win:
            return
        if self._is_popout:
            _save_bounds(self._kind, self._win)
            if self._kind == "tickerbar" and _TICKER_WIN[0] is self._win:
                _TICKER_WIN[0] = None
            _on_ui(self._win, self._win.destroy)
        else:
            _on_ui(self._win, self._win.hide)

    def pop_out(self, url: str, kind: str = "chart", title: str = "GoodWill") -> None:
        if url.startswith("/"):
            url = f"http://127.0.0.1:8000{url}"
        b = _load_bounds().get(kind) or {}
        pop_api = JsApi(is_popout=True, kind=kind)
        pop_win = webview.create_window(
            title=title or "GoodWill",
            url=url,
            js_api=pop_api,
            width=int(b.get("width", 1040)),
            height=int(b.get("height", 680)),
            x=b.get("x"),
            y=b.get("y"),
            min_size=(540, 420),
            resizable=True,
            frameless=True,
            easy_drag=False,
            background_color="#0b0c0e",
        )
        pop_api.attach(pop_win)
        pop_win.events.shown += lambda: _on_ui(pop_win, lambda: _style_window(pop_win))


class TrayController:
    def __init__(self, win, managed_server) -> None:
        self.win = win
        self.managed_server = managed_server
        self.icon = None
        self.pause_item = None
        self.last_url = "/"
        self._stop = threading.Event()

    def show_window(self, url: str | None = None) -> None:
        def _do():
            try:
                hwnd = _get_hwnd(self.win)
                u32 = ctypes.windll.user32
                if hwnd:
                    u32.ShowWindow(ctypes.c_void_p(hwnd), SW_RESTORE if u32.IsIconic(ctypes.c_void_p(hwnd)) else SW_SHOW)
                    u32.SetForegroundWindow(ctypes.c_void_p(hwnd))
                else:
                    self.win.show()
                    self.win.restore()
                if url:
                    full = f"http://127.0.0.1:8000{url}" if url.startswith("/") else url
                    self.win.load_url(full)
            except Exception:
                pass
        _on_ui(self.win, _do)

    def quit_app(self) -> None:
        self._stop.set()
        try:
            if self.icon is not None:
                self.icon.Visible = False
                self.icon.Dispose()
        except Exception:
            pass
        for w in list(webview.windows):
            try:
                _on_ui(w, w.destroy)
            except Exception:
                pass
        if self.managed_server is not None:
            try:
                self.managed_server.terminate()
                self.managed_server.wait(timeout=3)
            except Exception:
                try:
                    self.managed_server.kill()
                except Exception:
                    pass

    def _toggle_pause(self, sender=None, args=None) -> None:
        try:
            r = requests.post("http://127.0.0.1:8000/api/notifications/pause", timeout=3)
            if r.ok and self.pause_item is not None:
                self.pause_item.Checked = bool(r.json().get("paused"))
        except Exception:
            pass

    def start(self) -> None:
        def _setup():
            try:
                from System.Drawing import Icon
                from System.Windows.Forms import ContextMenuStrip, NotifyIcon, ToolStripMenuItem, ToolStripSeparator, ToolTipIcon

                ni = NotifyIcon()
                ni.Text = "GoodWill — Markets Dashboard"
                if ICON_PATH.is_file():
                    ni.Icon = Icon(str(ICON_PATH))
                menu = ContextMenuStrip()

                def add_item(label, cb, bold=False):
                    it = ToolStripMenuItem(label)
                    if bold:
                        from System.Drawing import Font, FontStyle
                        it.Font = Font(it.Font, FontStyle.Bold)
                    it.Click += lambda s, e: cb()
                    menu.Items.Add(it)
                    return it

                add_item("Open GoodWill", lambda: self.show_window(), bold=True)
                menu.Items.Add(ToolStripSeparator())
                add_item("Home", lambda: self.show_window("/app.html"))
                add_item("Portfolio", lambda: self.show_window("/app.html#/portfolio.html"))
                add_item("Equities", lambda: self.show_window("/app.html#/equities.html"))
                add_item("Workspace", lambda: self.show_window("/app.html#/workspace.html"))
                add_item("Mini ticker bar", lambda: _toggle_ticker_bar())
                menu.Items.Add(ToolStripSeparator())
                self.pause_item = add_item("Pause alerts", self._toggle_pause)
                add_item("Quit", self.quit_app)

                ni.ContextMenuStrip = menu
                ni.DoubleClick += lambda s, e: self.show_window()
                ni.BalloonTipClicked += lambda s, e: self.show_window(self.last_url)
                ni.Visible = True
                self.icon = ni
                self._ToolTipIcon = ToolTipIcon
                try:
                    from Microsoft.Win32 import PowerModes, SystemEvents
                    self._on_power = lambda s, e: _notify_windows_wake() if e.Mode == PowerModes.Resume else None
                    SystemEvents.PowerModeChanged += self._on_power
                except Exception:
                    pass
            except Exception:
                pass

        _on_ui(self.win, _setup)
        threading.Thread(target=self._poll_notifications, daemon=True, name="tray-notifs").start()
        threading.Thread(target=self._ipc_server, daemon=True, name="tray-ipc").start()

    def _ipc_server(self) -> None:
        try:
            srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            srv.bind(("127.0.0.1", IPC_PORT))
            srv.listen(4)
            srv.settimeout(1.0)
            while not self._stop.is_set():
                try:
                    conn, _ = srv.accept()
                    with conn:
                        data = conn.recv(256).decode("utf-8", errors="ignore").strip()
                        if data.startswith("OPEN "):
                            target = data[5:].strip()
                            if target.startswith("/"):
                                self.show_window(f"/app.html#{target}")
                            else:
                                self.show_window()
                        elif data == "TICKERBAR":
                            _toggle_ticker_bar()
                        elif "SHOW" in data:
                            self.show_window()
                except socket.timeout:
                    continue
                except OSError:
                    break
            srv.close()
        except OSError:
            pass

    def _poll_notifications(self) -> None:
        since = 0
        while not self._stop.is_set():
            try:
                r = requests.get(f"http://127.0.0.1:8000/api/notifications?since={since}", timeout=4)
                if r.ok:
                    d = r.json()
                    since = int(d.get("latest") or since)
                    if self.pause_item is not None:
                        _on_ui(self.win, lambda p=bool(d.get("paused")): setattr(self.pause_item, "Checked", p))
                    for ev in d.get("events") or []:
                        self.last_url = ev.get("url") or "/"
                        if self.icon is not None:
                            _on_ui(self.win, lambda e=ev: self.icon.ShowBalloonTip(5000, e["title"], e["body"], self._ToolTipIcon.Info))
            except Exception:
                pass
            self._stop.wait(15)


def main() -> None:
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID("GoodWill.Dashboard")
    except Exception:
        pass

    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default="")
    parser.add_argument("--tray", action="store_true")
    parser.add_argument("--open", default="")
    parser.add_argument("--tickerbar", action="store_true")
    args = parser.parse_args()

    ipc_cmd = "TICKERBAR" if args.tickerbar else (f"OPEN {args.open.strip()}" if args.open.strip() else "SHOW")
    if _signal_existing(ipc_cmd):
        return

    managed_server = None
    url = args.url.strip()
    if not url:
        if _port_open():
            url = "http://127.0.0.1:8000/app.html"
        else:
            managed_server = subprocess.Popen(
                [sys.executable, "-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", "8000"],
                cwd=str(ROOT),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            sw_dir = STORAGE_DIR / "EBWebView" / "Default" / "Service Worker"
            splash = ROOT / "static" / "loading.html"
            if sw_dir.exists():
                url = "http://127.0.0.1:8000/app.html"
            else:
                url = splash.as_uri() if splash.is_file() else "http://127.0.0.1:8000/app.html"

    STORAGE_DIR.mkdir(parents=True, exist_ok=True)
    webview.settings["ALLOW_DOWNLOADS"] = True
    api = JsApi(is_popout=False, kind="main")
    win = webview.create_window(
        title="GoodWill",
        url=url,
        js_api=api,
        width=1440,
        height=900,
        min_size=(960, 620),
        resizable=True,
        frameless=True,
        easy_drag=False,
        hidden=args.tray,
        background_color="#0b0c0e",
    )
    if args.open.strip().startswith("/") and url.endswith("/app.html"):
        url = f"{url}#{args.open.strip()}"
    api.attach(win)
    tray = TrayController(win, managed_server)
    _MAIN_REF[0] = (win, tray)
    win.events.shown += lambda: (
        _on_ui(win, lambda: _style_window(win)),
        tray.start(),
        _toggle_ticker_bar() if args.tickerbar else None,
    )

    try:
        webview.start(gui="edgechromium", private_mode=False, storage_path=str(STORAGE_DIR))
    finally:
        tray.quit_app()


if __name__ == "__main__":
    main()
