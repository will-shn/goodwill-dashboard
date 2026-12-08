"""Background notification checker and local queue for Windows desktop toasts.

Evaluates every 60 s in a background thread:
- Price / % / yield alerts (via portfolio_ext.list_alerts)
- Holdings earnings (1 day before + result when reported)
- Big market moves (S&P 500, TSX, US 10Y, USD/CAD during market hours, once/day each)
"""
from __future__ import annotations

import json
import os
import threading
import time
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import yfinance as yf
from fastapi import APIRouter
from pydantic import BaseModel

import portfolio_ext

ROOT = Path(__file__).parent
CFG_FILE = ROOT / "notifications_config.json"
ET = ZoneInfo("America/New_York")

DEFAULT_BIG_MOVES = {
    "^GSPC": {"label": "S&P 500", "threshold": 2.0, "unit": "pct"},
    "^GSPTSE": {"label": "TSX Composite", "threshold": 2.0, "unit": "pct"},
    "^TNX": {"label": "US 10Y Yield", "threshold": 10.0, "unit": "bp"},
    "CAD=X": {"label": "USD/CAD", "threshold": 1.0, "unit": "pct"},
}

_lock = threading.Lock()
_events: list[dict] = []
_next_id = 1
_seen_daily: set[tuple[str, str]] = set()
_started = False


def load_config() -> dict:
    try:
        d = json.loads(CFG_FILE.read_text(encoding="utf-8"))
        if isinstance(d, dict):
            bm = {k: {**v, **(d.get("bigMoves", {}).get(k) or {})} for k, v in DEFAULT_BIG_MOVES.items()}
            return {"paused": bool(d.get("paused", False)), "bigMoves": bm}
    except (OSError, ValueError):
        pass
    return {"paused": False, "bigMoves": {k: dict(v) for k, v in DEFAULT_BIG_MOVES.items()}}


def save_config(cfg: dict) -> dict:
    tmp = CFG_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(cfg, indent=2), encoding="utf-8")
    os.replace(tmp, CFG_FILE)
    return cfg


def push_event(title: str, body: str, url: str = "/", kind: str = "info") -> dict:
    global _next_id
    with _lock:
        ev = {"id": _next_id, "ts": time.time(), "title": title, "body": body, "url": url, "kind": kind}
        _next_id += 1
        _events.append(ev)
        if len(_events) > 200:
            del _events[:-200]
        return ev


def _mark_once(key: str) -> bool:
    today = datetime.now(ET).date().isoformat()
    with _lock:
        # prune old days
        stale = [k for k in _seen_daily if k[0] != today]
        for k in stale:
            _seen_daily.discard(k)
        tok = (today, key)
        if tok in _seen_daily:
            return False
        _seen_daily.add(tok)
        return True


def _is_market_hours() -> bool:
    now = datetime.now(ET)
    if now.weekday() >= 5:
        return False
    hm = now.hour * 60 + now.minute
    return 9 * 60 + 30 <= hm <= 16 * 60 + 15


def _check_alerts():
    before = {a["id"]: a.get("triggeredAt") for a in portfolio_ext._load_alerts()}
    res = portfolio_ext.list_alerts()
    for a in res.get("alerts") or []:
        if a.get("triggeredAt") and not before.get(a["id"]):
            push_event(
                f"Alert: {a['symbol']}",
                f"{a['kind']} {a['op']} {a['target']} (now {a.get('lastValue')})",
                url=f"/quote.html?s={a['symbol']}",
                kind="alert",
            )


_earn_dates: dict[str, tuple[float, object]] = {}  # symbol -> (keep until, Yahoo's earnings-dates frame or None)


def _earnings_dates(sym: str):
    """Yahoo's recent and next earnings dates for one holding. This check runs every minute, so the answer is kept:
    6 h normally, 30 min on a day the company reports (to catch the reported EPS soon after), a day for a fund or
    anything else with no earnings, 30 min after a failed request. It used to ask Yahoo every minute for every holding."""
    now = time.time()
    hit = _earn_dates.get(sym)
    if hit and now < hit[0]:
        return hit[1]
    try:
        ed = yf.Ticker(sym).get_earnings_dates(limit=4)
        if ed is None or ed.empty:
            ed, ttl = None, 86400
        else:
            today = datetime.now(ET).date()
            reports_today = any(pd.Timestamp(d).tz_localize(None).date() == today and pd.isna(r.get("Reported EPS"))
                                for d, r in ed.iterrows())
            ttl = 1800 if reports_today else 6 * 3600
    except Exception:
        ed, ttl = None, 1800
    _earn_dates[sym] = (now + ttl, ed)
    return ed


def _check_earnings():
    try:
        hdoc = portfolio_ext._load_holdings_doc()
        holdings = hdoc.get("holdings") or []
    except Exception:
        return
    today = datetime.now(ET).date()
    tomorrow = today + timedelta(days=1)
    seen_syms = set()
    for h in holdings:
        sym = (h.get("symbol") or "").strip().upper()
        if not sym or sym in seen_syms or sym == "GOLD" or sym.startswith("^") or "=" in sym:
            continue
        seen_syms.add(sym)
        try:
            ed = _earnings_dates(sym)
            if ed is None or ed.empty:
                continue
            for dt_idx, row in ed.iterrows():
                d = pd.Timestamp(dt_idx).tz_localize(None).date()
                if d == tomorrow and _mark_once(f"earn-pre:{sym}"):
                    push_event(f"Earnings tomorrow: {sym}", f"{h.get('name') or sym} reports tomorrow", "/portfolio.html", "earnings")
                elif d == today:
                    act = row.get("Reported EPS")
                    est = row.get("EPS Estimate")
                    if pd.notna(act) and _mark_once(f"earn-res:{sym}"):
                        est_str = f" vs {float(est):.2f} est" if pd.notna(est) else ""
                        push_event(f"Earnings: {sym}", f"Reported EPS {float(act):.2f}{est_str}", "/portfolio.html", "earnings")
        except Exception:
            continue


def _check_big_moves(cfg: dict):
    if not _is_market_hours():
        return
    for sym, meta in (cfg.get("bigMoves") or {}).items():
        thr = float(meta.get("threshold") or 0)
        if thr <= 0:
            continue
        q = portfolio_ext._quick_quote(sym)
        price, prev = q.get("price"), q.get("prev")
        if not price or not prev:
            continue
        if meta.get("unit") == "bp":
            # ^TNX is quoted as yield * 10 (e.g. 42.5 = 4.25%), so 1.0 = 100 bp, 0.1 = 10 bp
            chg_bp = (price - prev) * 10.0
            if abs(chg_bp) >= thr and _mark_once(f"move:{sym}"):
                push_event(f"Big move: {meta['label']}", f"{chg_bp:+.1f} bps today", f"/quote.html?s={sym}", "bigmove")
        else:
            chg_pct = (price / prev - 1.0) * 100.0
            if abs(chg_pct) >= thr and _mark_once(f"move:{sym}"):
                push_event(f"Big move: {meta['label']}", f"{chg_pct:+.2f}% today", f"/quote.html?s={sym}", "bigmove")


def check_once():
    cfg = load_config()
    if cfg.get("paused"):
        return
    try:
        _check_alerts()
    except Exception:
        pass
    try:
        _check_earnings()
    except Exception:
        pass
    try:
        _check_big_moves(cfg)
    except Exception:
        pass


def start_background_checker():
    global _started
    if _started or os.environ.get("GOODWILL_NO_PREWARM") == "1":  # a dev copy or a test run: the app's server checks
        return
    _started = True

    def loop():
        time.sleep(10)  # let server finish warming first
        while True:
            check_once()
            time.sleep(60)

    threading.Thread(target=loop, daemon=True, name="notif-checker").start()


router = APIRouter(prefix="/api/notifications", tags=["notifications"])


class ConfigBody(BaseModel):
    paused: bool | None = None
    bigMoves: dict | None = None


class PauseBody(BaseModel):
    paused: bool | None = None


@router.get("")
def api_list(since: int = 0):
    cfg = load_config()
    with _lock:
        evs = [e for e in _events if e["id"] > since]
        latest = _events[-1]["id"] if _events else since
    return {"events": evs, "latest": latest, "paused": cfg["paused"]}


@router.get("/config")
def api_get_config():
    return load_config()


@router.post("/config")
def api_set_config(body: ConfigBody):
    cfg = load_config()
    if body.paused is not None:
        cfg["paused"] = body.paused
    if body.bigMoves is not None:
        for k, v in body.bigMoves.items():
            if k in cfg["bigMoves"] and isinstance(v, dict) and "threshold" in v:
                cfg["bigMoves"][k]["threshold"] = float(v["threshold"])
    return save_config(cfg)


@router.post("/pause")
def api_pause(body: PauseBody | None = None):
    cfg = load_config()
    cfg["paused"] = (not cfg["paused"]) if (body is None or body.paused is None) else body.paused
    save_config(cfg)
    return {"paused": cfg["paused"]}
