"""Earnings hub: the coming weeks' reports for the stocks you hold and watch, each with how the stock has moved on its
last results, its beat record, whether moves kept going afterwards (post-earnings drift) and, for US names, the move
the options market is pricing; plus the results that came out in the last few days and how the stock reacted.

GET /api/earnings-hub  ->  {"upcoming": [...], "recent": [...], "asOf", "stale"}

Sources (all free): Yahoo's per-company calendar and earnings history (yfinance), daily closes, and the option chain
of the first expiry after the report (US listings only; Yahoo has no Canadian chains). Built in the background and kept
on disk (3 h): the first build asks Yahoo about every name once, so it takes ~10-20 s.
"""
from __future__ import annotations

import math
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone

import numpy as np
import pandas as pd
import yfinance as yf
from fastapi import APIRouter

from cache import saved

router = APIRouter(prefix="/api/earnings-hub", tags=["earnings"])
WINDOW_DAYS = 42      # how far ahead the hub looks
HISTORY = 8           # past reports used for the move, beat and drift statistics
DRIFT_DAYS = 5        # sessions after the reaction day over which drift is measured


def _f(x, d: int = 2):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else round(x, d)


def _universe() -> dict[str, dict]:
    """symbol -> {name, held, mine}: stocks you hold, your own watchlist (its stocks; funds and indices have no
    earnings and drop out when Yahoo has no date for them) and the app's list of large US and Canadian names."""
    import server
    from home import WATCH, _earnings_symbol
    out: dict[str, dict] = {}
    for s, name in WATCH.items():
        out[s] = {"name": name, "held": False, "mine": False}
    try:
        for item in server.load_watchlist():
            s = str(item.get("symbol") or "").upper()
            if s and not any(c in s for c in "^=:") and not s.endswith("-USD"):
                s = _earnings_symbol(s)
                out.setdefault(s, {"name": item.get("name") or s, "held": False, "mine": False})["mine"] = True
    except Exception:
        pass
    for h in server.load_holdings():
        # holdings.json types are "Canadian equity", "US equity", "Fixed income", "Commodities" ("Stocks" in older files);
        # equity funds (XEQT) come along and drop out, having no earnings dates
        if h.get("type") == "Stocks" or "equity" in str(h.get("type") or "").lower():
            s = _earnings_symbol(h["symbol"])
            out.setdefault(s, {"name": h.get("name") or s, "held": False, "mine": False})["held"] = True
    return out


def timing(ts) -> str | None:
    """'bmo' (before the open), 'amc' (after the close), 'dmh' (during market hours) or None when Yahoo has no time
    (it reports midnight then)."""
    try:
        t = pd.Timestamp(ts)
        if t.tzinfo is not None:
            t = t.tz_convert("America/New_York")
    except Exception:
        return None
    if t.hour == 0 and t.minute == 0:
        return None
    if (t.hour, t.minute) < (9, 30):
        return "bmo"
    return "amc" if t.hour >= 16 else "dmh"


def reactions(ed: pd.DataFrame | None, closes: pd.Series, today: date, n: int = HISTORY) -> list[dict]:
    """The last n reported quarters, newest first: estimate, actual, surprise, and the stock's move from the close
    before the news to the close of the first session that could react (`move`, %), then to DRIFT_DAYS sessions
    later (`move5`); `drift` is the part after the reaction day, signed so that + means the move kept going."""
    rows: list[dict] = []
    if ed is None or not len(ed) or len(closes) < 10:
        return rows
    idx = closes.index
    for ts, r in ed.sort_index(ascending=False).iterrows():
        t = pd.Timestamp(ts)
        day = (t.tz_convert("America/New_York") if t.tzinfo is not None else t).tz_localize(None).normalize()
        if day.date() >= today:
            continue
        when = timing(ts)
        # after the close (or no time given, as most are): the next session reacts; otherwise that same session
        react_from = day + timedelta(days=1) if when in ("amc", None) else day
        after = idx[idx >= react_from]
        before = idx[idx < react_from]
        if not len(after) or not len(before):
            continue
        i1 = idx.get_loc(after[0])
        p0, p1 = float(closes.iloc[idx.get_loc(before[-1])]), float(closes.iloc[i1])
        p5 = float(closes.iloc[i1 + DRIFT_DAYS - 1]) if i1 + DRIFT_DAYS - 1 < len(closes) else None
        move = (p1 / p0 - 1) * 100 if p0 else None
        move5 = (p5 / p0 - 1) * 100 if p0 and p5 else None
        drift = (p5 / p1 - 1) * 100 * (1 if (move or 0) >= 0 else -1) if p5 and p1 else None
        est, act = _f(r.get("EPS Estimate"), 3), _f(r.get("Reported EPS"), 3)
        if act is None:  # announced but no result recorded: not a usable quarter
            continue
        sur = _f(r.get("Surprise(%)"))
        if sur is None and est:
            sur = _f((act - est) / abs(est) * 100)
        rows.append({"date": day.date().isoformat(), "when": when, "est": est, "act": act, "surprise": sur,
                     "beat": None if est is None else act > est, "move": _f(move), "move5": _f(move5),
                     "drift": _f(drift)})
        if len(rows) >= n:
            break
    return rows


def summary(rows: list[dict]) -> dict:
    moves = [r["move"] for r in rows if r["move"] is not None]
    beats = [r["beat"] for r in rows if r["beat"] is not None]
    drifts = [r["drift"] for r in rows if r["drift"] is not None]
    return {
        "n": len(rows),
        "beats": sum(beats), "rated": len(beats),
        "avgAbsMove": _f(np.mean(np.abs(moves))) if moves else None,
        "medAbsMove": _f(np.median(np.abs(moves))) if moves else None,
        "upRate": _f(sum(m > 0 for m in moves) / len(moves) * 100, 0) if moves else None,
        "avgDrift": _f(np.mean(drifts)) if len(drifts) >= 3 else None,
        "avgSurprise": _f(np.median([r["surprise"] for r in rows if r["surprise"] is not None]))
        if any(r["surprise"] is not None for r in rows) else None,
    }


def implied_move(sym: str, report: date, when: str | None) -> dict | None:
    """The move the options market prices for the report itself, as an expected absolute % move (comparable with the
    stock's average absolute reaction). The first expiry after the report carries the event plus ordinary volatility
    up to it; the last expiry before the report carries only the ordinary part. Their at-the-money implied variances
    give the event's own variance: (IV_after^2 - IV_before^2) x T_after; expected |move| = sqrt(2/pi) x its root.
    With no expiry before the report (it's this week), the after-expiry straddle / price stands in, when that
    expiry is within a week of the report. US listings only (Yahoo carries no Canadian chains)."""
    if "." in sym:
        return None
    import options
    try:
        info = options._ticker_info(sym)
        exps = [date.fromisoformat(e) for e in info["expiries"]]
        first_after = report if when == "bmo" else report + timedelta(days=1)
        post = next((e for e in exps if e >= first_after), None)
        if not post or (post - report).days > 31:
            return None
        pre = max((e for e in exps if e < report and (e - date.today()).days >= 2), default=None)
        now = options.quote_time(datetime.now(timezone.utc), sym)
        t_post = options.analyse(sym, post.isoformat(), info["spot"], now)
        if not t_post:
            return None
        out = {"expiry": post.isoformat(), "daysAfter": (post - report).days, "atmIV": _f(t_post.get("atmIV"), 4)}
        t_pre = options.analyse(sym, pre.isoformat(), info["spot"], now) if pre else None
        if t_pre and t_pre.get("atmIV") and t_post.get("atmIV") and t_post.get("T"):
            ev = (t_post["atmIV"] ** 2 - t_pre["atmIV"] ** 2) * t_post["T"]
            if ev <= 0:  # no premium for the event in the options (rare; usually stale quotes)
                return None
            out.update(pct=_f(math.sqrt(2 / math.pi) * math.sqrt(ev) * 100), method="split",
                       preExpiry=pre.isoformat(), baseIV=_f(t_pre["atmIV"], 4))
        elif t_post.get("movePct") is not None and (post - report).days <= 7:
            out.update(pct=_f(t_post["movePct"]), method="straddle")
        else:
            return None
        return out
    except Exception:
        return None


def _one(sym: str, meta: dict, today: date) -> dict | None:
    from home import _next_report
    nxt = _next_report(sym)
    if not nxt:
        return None
    d = date.fromisoformat(nxt["date"])
    if not (today - timedelta(days=1) <= d <= today + timedelta(days=WINDOW_DAYS)):
        return None
    tk = yf.Ticker(sym)
    try:
        ed = tk.get_earnings_dates(limit=HISTORY + 6)
    except Exception:
        ed = None
    try:
        closes = tk.history(period="3y", interval="1d", auto_adjust=False)["Close"].dropna()
        closes.index = pd.to_datetime(closes.index).tz_localize(None).normalize()
    except Exception:
        closes = pd.Series(dtype=float)
    when, eps_est = None, _f(nxt.get("epsEst"), 3)
    if ed is not None and len(ed):  # the upcoming row: the announced time of day, and the consensus Yahoo's earnings
        up = [ts for ts in ed.index if pd.Timestamp(ts).tz_convert("America/New_York").date() == d]  # page shows
        if up:  # (t.calendar's "Earnings Average" can be a different period's: LULU 1.03 against 2.21)
            when = timing(up[0])
            eps_est = _f(ed.loc[up[0]].get("EPS Estimate"), 3) if not isinstance(ed.loc[up[0]], pd.DataFrame) else eps_est
            eps_est = eps_est if eps_est is not None else _f(nxt.get("epsEst"), 3)
    past = reactions(ed, closes, today)
    imp = implied_move(sym, d, when) if (d - today).days <= IMPLIED_WITHIN else None
    stats = summary(past)
    if imp and stats["avgAbsMove"]:
        imp["vsUsual"] = _f(imp["pct"] / stats["avgAbsMove"])
    return {"symbol": sym, "name": meta["name"], "held": meta["held"], "mine": meta["mine"],
            "country": "CA" if sym.endswith((".TO", ".V", ".NE")) else "US",
            "date": d.isoformat(), "when": when, "estimated": nxt.get("estimated", False),
            "daysTo": (d - today).days, "epsEst": eps_est, "revEst": _f(nxt.get("revEst"), 0),
            "price": _f(closes.iloc[-1]) if len(closes) else None,
            "implied": imp, "stats": stats, "history": past}


RECENT_DAYS = 10
IMPLIED_WITHIN = 21  # days: further out, the split between the two expiries is mostly noise (thin, wide quotes)
# US listings of Canadian names report the same results; shown under the TSX symbol (as the home page does: T and L
# in the US are AT&T and Loews, not Telus and Loblaw)
US_TO_TSX = {"NTIOF": "NA.TO", "CNI": "CNR.TO", "TU": "T.TO", "ATDRY": "ATD.TO", "DLMAF": "DOL.TO", "CNSWF": "CSU.TO",
             "LBLCF": "L.TO"}


def _tsx(sym: str, universe: dict) -> str:
    if sym in US_TO_TSX:
        return US_TO_TSX[sym]
    return f"{sym}.TO" if sym not in ("T", "L") and f"{sym}.TO" in universe else sym


def _recent(universe: dict[str, dict]) -> list[dict]:
    """Results of the last RECENT_DAYS days for your stocks, the watch lists and US companies worth $20B+ (Yahoo's
    US earnings calendar, one request), plus the Canadian names from the home page's list (it asks each one), with
    the stock's reaction once the session after the report has closed."""
    import server
    today = date.today()
    items: list[dict] = []
    try:
        cal = yf.Calendars().get_earnings_calendar(market_cap=5e9, filter_most_active=False, limit=100,
                                                   start=(today - timedelta(days=RECENT_DAYS)).isoformat(),
                                                   end=(today + timedelta(days=1)).isoformat())
        for us_sym, r in cal.iterrows():
            sym = _tsx(us_sym, universe)
            eps, est = _f(r.get("Reported EPS"), 3), _f(r.get("EPS Estimate"), 3)
            if eps is None or not (sym in universe or (r.get("Marketcap") or 0) >= 20e9):
                continue
            ts = pd.Timestamp(r["Event Start Date"])
            name = universe.get(sym, {}).get("name") or str(r.get("Company") or sym)
            items.append({"symbol": sym, "name": name, "country": "CA" if sym.endswith(".TO") else "US", "at": ts.isoformat(),
                          "date": ts.tz_convert("America/New_York").date().isoformat(), "when": timing(ts),
                          "eps": eps, "est": est, "surprise": _f(r.get("Surprise(%)")) if _f(r.get("Surprise(%)")) is not None
                          else (_f((eps - est) / abs(est) * 100) if est else None)})
    except Exception:
        pass
    try:  # Canadian names: Yahoo's calendar is US-only; the home page's list asks the TSX names one by one
        seen = {i["symbol"] for i in items}
        for r in saved("released-earn", 1800, server.build_released_earnings)[0]:
            if r.get("kind") == "earn" and r["symbol"] not in seen and r.get("country") == "CA":
                items.append({k: r.get(k) for k in ("symbol", "name", "country", "at", "date", "eps", "est", "surprise")}
                             | {"when": {"Before open": "bmo", "After close": "amc"}.get(r.get("when"), "dmh")})
    except Exception:
        pass
    items = sorted(items, key=lambda r: r.get("at") or "", reverse=True)[:40]
    syms = sorted({r["symbol"] for r in items})
    closes: dict[str, pd.Series] = {}
    if syms:
        try:
            df = yf.download(syms, period="1mo", interval="1d", progress=False, group_by="ticker", threads=True,
                             auto_adjust=False)
            for s in syms:
                try:
                    c = (df[s] if len(syms) > 1 else df)["Close"].dropna()
                    c.index = pd.to_datetime(c.index).tz_localize(None).normalize()
                    closes[s] = c
                except Exception:
                    pass
        except Exception:
            pass
    out = []
    for r in items:
        c = closes.get(r["symbol"])
        move = None
        if c is not None and len(c) > 2:
            day = pd.Timestamp(r["date"])
            react_from = day + timedelta(days=1) if r.get("when") in ("amc", None) else day
            after, before = c.index[c.index >= react_from], c.index[c.index < react_from]
            if len(after) and len(before):
                move = (float(c.loc[after[0]]) / float(c.loc[before[-1]]) - 1) * 100
        meta = universe.get(r["symbol"], {})
        out.append({**r, "reaction": _f(move), "held": meta.get("held", False), "mine": meta.get("mine", False),
                    "watched": r["symbol"] in universe,
                    "beat": None if r.get("est") is None or r.get("eps") is None else r["eps"] > r["est"]})
    return out


def build() -> dict:
    today = date.today()
    uni = _universe()
    with ThreadPoolExecutor(max_workers=8) as pool:  # a few Yahoo requests per name
        rows = [r for r in pool.map(lambda s: _safe_one(s, uni[s], today), sorted(uni)) if r]
    rows.sort(key=lambda r: (r["date"], not r["held"], not r["mine"], r["name"]))
    return {"upcoming": rows, "recent": _recent(uni), "window": WINDOW_DAYS,
            "asOf": datetime.now(timezone.utc).isoformat()}


def _safe_one(sym, meta, today):
    try:
        return _one(sym, meta, today)
    except Exception:
        return None


@router.get("")
def earnings_hub():
    v, stale = saved("earnings-hub", 3 * 3600, build)
    return {**v, "stale": stale}
