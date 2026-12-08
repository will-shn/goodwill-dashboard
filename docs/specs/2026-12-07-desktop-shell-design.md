# Desktop shell: tray, notifications, autostart, pop-out windows (design, approved 2026-12-07)

## Why
GoodWill should behave like a desktop app: always there in the tray, alerting the user even when the window is out of
sight, and usable across two monitors.

## Goals
- Tray icon; ✕ hides to tray.
- Starts with Windows, straight into the tray.
- Windows notifications for price/yield alerts, holdings earnings and big market moves.
- Pop-out windows for the chart and Workspace tabs.

## Non-goals / anti-goals
- No morning-brief notification (user didn't pick it).
- Don't weaken anything about the local-only endpoints.
- No new heavy dependencies where pythonnet (already loaded by pywebview) can do the job.

## Decisions (user)
- ✕ hides to tray; Quit from the tray menu.
- Notifications: price & yield alerts, holdings earnings, big market moves.
- Autostart: yes, into the tray.
- Pop-outs as proposed (accepted).

## Design
**Tray (`desktop.py`)**
- WinForms `NotifyIcon` through pythonnet with `static/app.ico`. Menu: Open, Home / Portfolio / Equities / Workspace,
  Pause alerts, Quit. Double-click opens. ✕ (`JsApi.close`) hides the window instead of destroying it; Quit stops the
  window and the server it started. Starting again while running just shows the window.
- Launch flag `--tray` starts hidden.

**Autostart**
- A shortcut in the user's Startup folder running `launch.ps1 -Tray` (same AppUserModelID `GoodWill.Dashboard`).
  Nothing else currently starts the dashboard at sign-in.

**Notifications**
- Windows toasts under the existing AUMID `GoodWill.Dashboard` (the Start menu shortcut from `make-shortcut.ps1`
  already carries it), via a small library such as `windows-toasts`, or WinRT through pythonnet. Clicking a toast
  opens the right page (Quote page for a price alert, Portfolio for earnings).
- **Background checker (server):** a thread evaluates `/api/alerts` logic every 60 s, independent of open pages
  (today alerts only run while a visible page polls). Each alert fires once, as today.
- **Holdings earnings:** a heads-up the day before; the result (EPS vs estimate) when reported.
- **Big moves:** S&P 500, TSX, US 10Y, USD/CAD beyond ±2%, ±2%, ±10 bp, ±1% (defaults, editable in the Alerts
  window), during market hours only, once per day each.
- The server queues notifications; `desktop.py` polls a local-only `GET /api/notifications?since=` every 15 s and
  shows them (so the server never needs UI access). Without `desktop.py` (Edge fallback) there are no toasts.

**Pop-out windows**
- `JsApi.pop_out(url)` creates another frameless window (pywebview supports creating windows while running). A "Pop
  out" button on the chart and on Workspace tabs. Sizes and positions remembered per kind. A popped-out chart can
  follow the main window's symbol (toggle).

## Left to the builder
Tray menu wording, pop-out window chrome (reuse the app header style).

## Check
✕ hides, tray reopens, Quit exits and frees port 8000; sign-out/in starts in the tray; a price alert set just under
the current price toasts with the window hidden and opens the quote on click; a pop-out chart on a second window;
battery: background checks pause polling of anything not needed for notifications.
