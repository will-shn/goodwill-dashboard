"""Reader: open news articles inside the app (a clean text view in tabs), export them, and open originals in your
default browser.

Google News links are redirects whose target can't be read without Google's private API, so the reader looks the
headline up in Bing News' public RSS search instead, whose links carry the real address. The best match from the same
outlet wins; otherwise a syndicated copy (MSN, Yahoo…) of the same headline is used and labelled "via". Text comes from
trafilatura. Paywalled and bot-blocking sites give a teaser or nothing: the reader says so and offers the original.
"""
from __future__ import annotations

import hashlib
import io
import ipaddress
import os
import re
import socket
import threading
import time
from datetime import date, timedelta
from difflib import SequenceMatcher
from urllib.parse import parse_qs, quote_plus, urljoin, urlsplit

import requests
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel

import feeds
from cache import saved

router = APIRouter(prefix="/api/reader")
UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      "Accept-Language": "en-CA,en;q=0.9"}

# Typical access policy by outlet (names as Google News gives them, and domains). Policies change; these are labels.
PAYWALL = {"bloomberg", "bloomberg.com", "bloomberg law", "the wall street journal", "wsj", "financial times", "ft",
           "barron's", "the economist", "the information", "nikkei asia", "investor's business daily", "the times",
           "the athletic", "the globe and mail", "the logic", "politico pro", "the australian", "handelsblatt"}
METERED = {"the new york times", "the washington post", "marketwatch", "business insider", "toronto star",
           "financial post", "national post", "the telegraph", "fortune", "wired", "the atlantic",
           "los angeles times", "the boston globe", "forbes", "seeking alpha", "south china morning post"}
PAYWALL_DOMAINS = {"bloomberg.com", "wsj.com", "ft.com", "barrons.com", "economist.com", "theinformation.com",
                   "asia.nikkei.com", "investors.com", "thetimes.co.uk", "theathletic.com", "theglobeandmail.com",
                   "thelogic.co"}
METERED_DOMAINS = {"nytimes.com", "washingtonpost.com", "marketwatch.com", "businessinsider.com", "thestar.com",
                   "financialpost.com", "nationalpost.com", "telegraph.co.uk", "fortune.com", "wired.com",
                   "theatlantic.com", "latimes.com", "bostonglobe.com", "forbes.com", "seekingalpha.com", "scmp.com"}


def _domain(url: str) -> str:
    return (urlsplit(url).hostname or "").lower().removeprefix("www.")


def access(source: str = "", url: str = "") -> str:
    """'paywall', 'metered' or 'free' (the usual policy for this outlet)."""
    s, d = (source or "").lower().strip(), _domain(url) if url and "news.google.com" not in url else ""
    if s in PAYWALL or any(d == x or d.endswith("." + x) for x in PAYWALL_DOMAINS):
        return "paywall"
    if s in METERED or any(d == x or d.endswith("." + x) for x in METERED_DOMAINS):
        return "metered"
    return "free"


_NORM = re.compile(r"[^a-z0-9]+")


def _norm(s: str) -> str:
    return _NORM.sub(" ", (s or "").lower()).strip()


def _same_outlet(source: str, bing_source: str, url: str) -> bool:
    s = _norm(source).replace("the ", "")
    if not s:
        return False
    b, d = _norm(bing_source).replace("the ", ""), _domain(url).replace(".", " ")
    return s == b or s.replace(" ", "") in d.replace(" ", "") or (len(s) > 3 and s in b)


def candidates(title: str, source: str) -> list[dict]:
    """Copies of this headline found by Bing News, same outlet first, then free copies."""
    q = re.sub(r"[\"“”]", "", title)[:180]
    out = []
    for query in (q, f"{q} {source}"):
        feed = feeds.parse(f"https://www.bing.com/news/search?q={quote_plus(query)}&format=rss&setlang=en-CA",
                            request_headers=UA)
        for e in feed.entries[:12]:
            url = parse_qs(urlsplit(e.link).query).get("url", [e.link])[0]
            if not url.startswith("http") or any(c["url"] == url for c in out):
                continue
            sim = SequenceMatcher(None, _norm(title), _norm(e.title)).ratio()
            if sim < 0.82:
                continue
            bsrc = e.get("news_source") or e.get("source", {}).get("title", "") or _domain(url)
            out.append({"url": url, "source": bsrc, "sim": round(sim, 2), "same": _same_outlet(source, bsrc, url),
                        "access": access(bsrc, url)})
        if any(c["same"] for c in out):
            break
    rank = {"free": 0, "metered": 1, "paywall": 2}
    # MSN pages build their text with scripts (nothing to read), so their copies go last
    out.sort(key=lambda c: ("msn.com" in _domain(c["url"]), not c["same"], rank[c["access"]], -c["sim"]))
    return out[:5]


_CGNAT = ipaddress.ip_network("100.64.0.0/10")


def _is_safe_public_url(url: str) -> bool:
    """Reject non-HTTP(S) schemes and any hostname resolving to loopback, private, link-local, or CGNAT/Tailscale IPs."""
    try:
        p = urlsplit(url)
    except ValueError:
        return False
    if p.scheme not in ("http", "https") or not p.hostname:
        return False
    host = p.hostname.strip().lower()
    if host in ("localhost", "localhost.localdomain") or host.endswith(".local") or host.endswith(".internal"):
        return False
    try:
        infos = socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80), type=socket.SOCK_STREAM)
    except OSError:
        return False
    if not infos:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0])
        except ValueError:
            return False
        if (ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_multicast
                or ip.is_reserved or ip.is_unspecified or (ip.version == 4 and ip in _CGNAT)):
            return False
    return True


def extract(url: str) -> dict | None:
    cur = url
    r = None
    for _ in range(4):
        if not _is_safe_public_url(cur):
            return {"status": 403, "words": 0}
        try:
            r = requests.get(cur, headers=UA, timeout=15, allow_redirects=False)
        except requests.RequestException:
            return None
        if r.status_code in (301, 302, 303, 307, 308) and r.headers.get("Location"):
            cur = urljoin(cur, r.headers["Location"])
            continue
        break
    if r is None:
        return None
    if r.status_code >= 400 or "html" not in r.headers.get("Content-Type", "html"):
        return {"status": r.status_code, "words": 0}
    import trafilatura
    d = trafilatura.bare_extraction(r.text, url=r.url, with_metadata=True, include_images=False, include_comments=False)
    if d is None:
        return {"status": r.status_code, "words": 0}
    d = d if isinstance(d, dict) else d.as_dict()
    text = d.get("text") or ""
    paras = [p.strip() for p in text.split("\n") if p.strip()]
    return {"status": r.status_code, "url": r.url, "title": d.get("title"), "site": d.get("sitename") or _domain(r.url),
            "date": d.get("date"), "author": d.get("author"), "image": d.get("image"), "paragraphs": paras,
            "words": len(text.split())}


def build_article(title: str, source: str, link: str) -> dict:
    tried, best = [], None
    direct = link and link.startswith("http") and "news.google.com" not in link
    targets = ([{"url": link, "source": source, "same": True, "access": access(source, link)}] if direct else []) \
        + candidates(title, source)
    for c in targets[:4]:
        x = extract(c["url"])
        old = bool(x and x.get("date") and x["date"] < (date.today() - timedelta(days=10)).isoformat() and not direct)
        tried.append({"url": c["url"], "source": c["source"], "status": x and x.get("status"), "words": x and x.get("words"),
                      **({"skipped": "older story with a similar headline"} if old else {})})
        if old:
            continue
        if x and x.get("words", 0) >= 150:
            best = (c, x)
            break
        if x and x.get("words", 0) and (not best or x["words"] > best[1]["words"]):
            best = (c, x)
    acc = access(source, link)
    if not best:
        return {"ok": False, "title": title, "source": source, "link": link, "access": acc, "tried": tried,
                "reason": "No readable copy found: the site blocks automated readers, or the story is too new for "
                          "Bing's index. Open the original instead."}
    c, x = best
    return {"ok": True, "title": title or x["title"], "source": source or x["site"], "link": link, "access": acc,
            "url": x["url"], "via": None if c["same"] else x["site"], "viaAccess": c["access"],
            "date": x["date"], "author": x["author"], "image": x["image"], "paragraphs": x["paragraphs"],
            "words": x["words"], "teaser": x["words"] < 150, "tried": tried}


@router.get("/article")
def article(title: str = "", source: str = "", link: str = ""):
    if not title and not link:
        raise HTTPException(400, "title or link needed")
    key = "article-" + hashlib.md5(f"{title}|{source}|{link}".encode()).hexdigest()[:16]
    v, _ = saved(key, 12 * 3600, lambda: build_article(title.strip(), source.strip(), link.strip()))
    return v


@router.get("/access")
def access_label(source: str = "", url: str = ""):
    return {"access": access(source, url)}


class OpenBody(BaseModel):
    url: str


@router.post("/open")
def open_in_browser(body: OpenBody, request: Request):
    """Open a link in your default browser (your normal Edge profile, not the Markets window's own profile).
    Only from this computer, and only web addresses."""
    import server
    if not server.is_local(request):
        raise HTTPException(403, "Only from this computer")
    if not re.match(r"^https?://[^\s\"'<>]+$", body.url):
        raise HTTPException(400, "Not a web address")
    before = dict(_browser_windows())
    os.startfile(body.url)  # noqa: S606 (local desktop app: hands the URL to Windows' default browser)
    threading.Thread(target=_raise_browser, args=(before,), daemon=True).start()
    return {"ok": True}


# Browser windows end with these in their title (app windows like Markets don't, so they're never picked)
_BROWSER_TITLES = ("Microsoft​ Edge", "Microsoft Edge", "Google Chrome", "Mozilla Firefox", "Brave", "Opera")


def _browser_windows() -> list[tuple[int, str]]:
    """Visible browser windows, front to back, with their titles."""
    import ctypes
    from ctypes import wintypes as wt
    user32, out = ctypes.windll.user32, []

    @ctypes.WINFUNCTYPE(wt.BOOL, wt.HWND, wt.LPARAM)
    def each(h, _):
        if user32.IsWindowVisible(h):
            n = user32.GetWindowTextLengthW(h)
            if n:
                buf = ctypes.create_unicode_buffer(n + 1)
                user32.GetWindowTextW(h, buf, n + 1)
                if buf.value.endswith(_BROWSER_TITLES):
                    out.append((h, buf.value))
        return True
    user32.EnumWindows(each, 0)
    return out


def _raise_browser(before: dict | None = None):
    """Windows doesn't let a background program (this server) bring a window forward, so the new tab would open
    behind the Markets window. Bring forward the browser window the tab opened in (the one whose title changed;
    otherwise the front-most one), borrowing the foreground window's input rights."""
    import ctypes
    from ctypes import wintypes as wt
    user32, kernel32 = ctypes.windll.user32, ctypes.windll.kernel32
    user32.GetForegroundWindow.restype = wt.HWND
    h = None
    for k in range(16):  # up to ~4 s: the browser may take a moment to open the tab (or to start)
        time.sleep(0.25)
        now = _browser_windows()
        changed = [w for w, t in now if before is None or before.get(w) != t]
        if changed:
            h = changed[0]
            break
        if now and k >= 8:
            h = now[0][0]
            break
    if not h:
        return
    if user32.IsIconic(h):
        user32.ShowWindow(h, 9)  # SW_RESTORE
    fg = user32.GetForegroundWindow()
    fg_thread = user32.GetWindowThreadProcessId(fg, None)
    me = kernel32.GetCurrentThreadId()
    attached = bool(fg_thread and fg_thread != me and user32.AttachThreadInput(me, fg_thread, True))
    try:
        user32.BringWindowToTop(h)
        user32.SetForegroundWindow(h)
    finally:
        if attached:
            user32.AttachThreadInput(me, fg_thread, False)
    if user32.GetForegroundWindow() != h:
        user32.SwitchToThisWindow(h, True)


class ExportArticle(BaseModel):
    title: str
    source: str = ""
    via: str | None = None
    date: str | None = None
    author: str | None = None
    url: str | None = None
    link: str | None = None
    paragraphs: list[str]


class ExportBody(BaseModel):
    format: str = "docx"
    article: ExportArticle


def _safe(s: str) -> str:
    return re.sub(r'[\\/:*?"<>|]+', "", s).strip()[:90] or "Article"


@router.post("/export")
def export_article(body: ExportBody):
    a = body.article
    if body.format != "docx":
        raise HTTPException(400, "format must be docx")
    from docx import Document
    from docx.shared import Pt, RGBColor
    doc = Document()
    doc.styles["Normal"].font.name = "Calibri"
    doc.styles["Normal"].font.size = Pt(11)
    doc.add_heading(a.title, level=1)
    meta = " · ".join(x for x in [a.source + (f" (via {a.via})" if a.via else ""), a.author, a.date] if x)
    p = doc.add_paragraph(meta)
    p.runs[0].font.color.rgb = RGBColor(0x6E, 0x6E, 0x73)
    if a.url or a.link:
        q = doc.add_paragraph(a.url or a.link)
        q.runs[0].font.size = Pt(9)
        q.runs[0].font.color.rgb = RGBColor(0x00, 0x71, 0xE3)
    for para in a.paragraphs:
        doc.add_paragraph(para)
    f = doc.add_paragraph(f"Saved from the Markets dashboard on {date.today().isoformat()} for personal reference.")
    f.runs[0].font.size = Pt(8)
    f.runs[0].font.color.rgb = RGBColor(0x86, 0x86, 0x8B)
    buf = io.BytesIO()
    doc.save(buf)
    name = f"{_safe(a.title)} - {_safe(a.source or 'news')}.docx"
    return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    headers={"Content-Disposition": f'attachment; filename="{name.encode("ascii", "ignore").decode()}"'})
