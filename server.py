"""Personal markets dashboard: a small FastAPI backend that serves the page in static/.

Data sources (all free):
  prices   Yahoo Finance via yfinance (polled; near real-time, some listings lag)
  US macro FRED API (release dates + values) - needs FRED_API_KEY in .env
  CA macro Statistics Canada WDS + Bank of Canada Valet (no key) + calendar_manual.json
  news     Google News RSS searches, one per region

Run:  .venv\\Scripts\\python.exe -m uvicorn server:app --port 8000
"""
from __future__ import annotations

import html
import json
import math
import os
import re
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote_plus, urlsplit

import pandas as pd
import requests
import yfinance as yf
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse

import feeds
from cache import fresh, keep_good, saved, warm
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

ROOT = Path(__file__).parent
load_dotenv(ROOT / ".env")
FRED_KEY = os.getenv("FRED_API_KEY", "").strip()

from fastapi.middleware.gzip import GZipMiddleware

@asynccontextmanager
async def _lifespan(_app: FastAPI):
    _start_warming()
    yield


app = FastAPI(title="Markets dashboard", lifespan=_lifespan)
app.add_middleware(GZipMiddleware, minimum_size=1000)

# ---------------------------------------------------------------- sharing: visitors are read-only
# Only a browser on this PC talking to the server directly can change saved things (watchlist, indicator bar).
# Anything relayed in from outside (Tailscale Funnel / serve, or any other proxy) arrives with a public host name
# or forwarding headers and gets read-only access; the "ro" cookie tells the pages to hide the edit controls.
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
PROXY_HEADERS = ("x-forwarded-for", "x-forwarded-host", "forwarded", "tailscale-funnel-request",
                 "tailscale-user-login", "tailscale-headers-info")


def is_local(request: Request) -> bool:
    client = request.client.host if request.client else ""
    try:
        host = urlsplit("//" + request.headers.get("host", "")).hostname or ""
    except ValueError:
        host = ""
    return (client in ("127.0.0.1", "::1") and host in LOCAL_HOSTS
            and not any(h in request.headers for h in PROXY_HEADERS))


_last_req = time.monotonic()


@app.middleware("http")
async def read_only_for_visitors(request: Request, call_next):
    global _last_req
    _last_req = time.monotonic()
    local = is_local(request)
    if not local and request.method not in ("GET", "HEAD", "OPTIONS") and request.url.path != "/api/export":
        return JSONResponse({"detail": "This shared copy is read-only."}, status_code=403)
    resp = await call_next(request)
    resp.set_cookie("ro", "0" if local else "1", samesite="lax")
    if not request.url.path.startswith("/api/"):
        # pages, scripts and styles: always check for a newer copy (a cheap 304 when unchanged), so the app window
        # never runs an old script against a newer server
        resp.headers["Cache-Control"] = "no-cache"
    return resp

# ---------------------------------------------------------------- tiny cache
_cache: dict[str, tuple[float, object]] = {}
_cache_locks: dict[str, threading.RLock] = {}
_cache_guard = threading.Lock()
_cache_pruned = [time.time()]
EMPTY_TTL = 20  # seconds an empty result (usually a transient Yahoo failure) is kept
CACHE_MAX_AGE = 2 * 3600  # entries older than this are dropped (the longest ttl used with cached() is 1 h)
CACHE_STATS = {"hit": 0, "miss": 0}  # reported by /api/health


def _is_empty(v) -> bool:
    if v is None:
        return True
    if isinstance(v, (list, dict, str)):
        return not v
    return bool(getattr(v, "empty", False)) if hasattr(v, "empty") else False


def _prune_cache(now: float):
    """Drop old entries so a long session that opened many symbols doesn't hold every chart in memory."""
    _cache_pruned[0] = now
    for k in [k for k, (t, _) in list(_cache.items()) if now - t > CACHE_MAX_AGE]:
        _cache.pop(k, None)
        with _cache_guard:
            lk = _cache_locks.get(k)
            if lk is not None and lk.acquire(blocking=False):
                _cache_locks.pop(k, None)
                lk.release()


def cached(key: str, ttl: float, fn):
    """In-memory TTL cache. Parallel requests for one key share a single fetch (per-key lock); an empty result is
    kept only EMPTY_TTL seconds, so a Yahoo hiccup doesn't blank a chart for the whole ttl."""
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        CACHE_STATS["hit"] += 1
        return hit[1]
    with _cache_guard:
        lock = _cache_locks.setdefault(key, threading.RLock())
    with lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            CACHE_STATS["hit"] += 1  # another request fetched it while this one waited
            return hit[1]
        CACHE_STATS["miss"] += 1
        value = fn()
        now = time.time()
        _cache[key] = (now - max(0.0, ttl - EMPTY_TTL) if _is_empty(value) else now, value)
    if now - _cache_pruned[0] > 600:
        _prune_cache(now)
    return value


# ---------------------------------------------------------------- prices
MARKET_STRIP = [  # default top bar; your edited version is saved in strip.json
    ("^GSPTSE", "S&P/TSX", "index"),
    ("^GSPC", "S&P 500", "index"),
    ("^IXIC", "Nasdaq", "index"),
    ("^DJI", "Dow", "index"),
    ("BTC-USD", "Bitcoin", "crypto"),
    ("CAD=X", "USD/CAD", "fx"),
    ("CA10Y", "CA 10Y", "yield"),
    ("^TNX", "US 10Y", "yield"),
    ("CL=F", "WTI oil", "commodity"),
    ("GC=F", "Gold", "commodity"),
    ("^VIX", "VIX", "index"),
]
GOLD_PROXY = "GC=F"  # gold futures in USD/oz, converted to CAD for the GOLD holding


def load_holdings() -> list[dict]:
    path = ROOT / "holdings.json"
    if not path.is_file():
        path = ROOT / "holdings.demo.json"
    return json.loads(path.read_text(encoding="utf-8"))["holdings"]


def _quote(symbol: str) -> dict:
    try:
        fi = yf.Ticker(symbol).fast_info
        last = float(fi["last_price"])
        # fast_info["previous_close"] is often a session stale or includes after-hours trades for US names (IONQ, SPY, gold
        # futures): use the official regular-session close, falling back where Yahoo has none (crypto)
        try:
            prev = float(fi["regular_market_previous_close"])
        except Exception:
            prev = math.nan
        if not math.isfinite(prev) or prev <= 0:
            prev = float(fi["previous_close"])
        out = {"symbol": symbol, "price": last, "prev": prev, "currency": fi.get("currency")}
    except Exception as exc:  # one bad ticker shouldn't sink the page
        return {"symbol": symbol, "error": str(exc)}
    try:  # the chart metadata came with the price (no extra request), so these are as fresh as it is
        md = fi._get_exchange_metadata()
        if (t := _epoch(md.get("regularMarketTime"))) is not None:
            out["time"] = t
        out["state"] = _session_state(md)
        out["day"] = {k: md[m] for k, m in (("dayHigh", "regularMarketDayHigh"), ("dayLow", "regularMarketDayLow"),
                                             ("volume", "regularMarketVolume")) if md.get(m) is not None}
    except Exception:
        pass
    return out


def _extended(state: str, info: dict, regular_time) -> dict | None:
    """The extended-hours price for the quote header. After hours stays on show once that session ends (8 p.m. ET until
    pre-market at 4 a.m., and over a weekend) as long as it traded after the regular close: it's still the latest
    trade, and after an evening earnings report it's the one that matters (LULU, Dec 8 2026: -7% at 8 p.m.)."""
    post = info.get("postMarketPrice")
    # an after-hours price equal to the close with no change is the closing print carried over (SUNB): nothing traded
    if post and not info.get("postMarketChange") and abs(post - (info.get("regularMarketPrice") or 0)) < 1e-9:
        post = None
    if post and (state.startswith("POST") or state == "CLOSED"
                 and (_epoch(info.get("postMarketTime")) or 0) > (_epoch(regular_time) or 0)):
        return {"label": "After hours", "price": post, "pct": info.get("postMarketChangePercent")}
    if state.startswith("PRE") and info.get("preMarketPrice"):
        return {"label": "Pre-market", "price": info["preMarketPrice"], "pct": info.get("preMarketChangePercent")}
    return None


def _ext_mask(index, md: dict) -> list[bool]:
    """True for each bar outside the regular session (pre-market, after hours), by its time of day on the exchange
    against Yahoo's currentTradingPeriod. All False when the metadata can't tell."""
    try:
        reg, tz = md["currentTradingPeriod"]["regular"], md.get("exchangeTimezoneName") or "America/New_York"
        tod = lambda ts: ts.hour * 60 + ts.minute  # noqa: E731
        s, e = (tod(pd.Timestamp(_epoch(reg[k]), unit="s", tz="UTC").tz_convert(tz)) for k in ("start", "end"))
        if s == e:
            return [False] * len(index)
        return [not (s <= tod(t) < e) for t in index.tz_convert(tz)]
    except Exception:
        return [False] * len(index)


def _ext_trim(df: pd.DataFrame, md: dict) -> tuple[pd.DataFrame, list[bool]]:
    """The pre-market and after-hours bars worth showing, and which bars they are (_ext_mask). One day's pre-market or
    after hours is kept only when the listing has extended-hours trading at all (Yahoo's hasPrePostMarketData; TSX
    names don't, and their 4 p.m. closing print looks like an after-hours bar) and it actually traded: at least 3 bars
    at 2 or more prices. Yahoo reports no volume for these bars, so the price is the only sign of trading: a lone
    closing print (BRK-A) or a few bars at one unchanged price (UHAL) are dropped, so the chart doesn't stretch to 8 p.m.
    for nothing."""
    mask = _ext_mask(df.index, md)
    if not any(mask):
        return df, mask
    keep = [True] * len(df)
    if not md.get("hasPrePostMarketData"):
        keep = [not x for x in mask]
    else:
        loc = df.index.tz_convert(md.get("exchangeTimezoneName") or "America/New_York")
        sessions: dict = {}
        for i, (x, t) in enumerate(zip(mask, loc)):
            if x:
                sessions.setdefault((t.date(), t.hour < 12), []).append(i)  # (day, pre-market?)
        closes = df["Close"].to_numpy()
        for rows in sessions.values():
            if len(rows) < 3 or len({round(float(closes[i]), 6) for i in rows}) < 2:
                for i in rows:
                    keep[i] = False
    return df[keep], [m for m, k in zip(mask, keep) if k]


def _epoch(v) -> int | None:
    if v is None:
        return None
    return int(v) if isinstance(v, (int, float)) else int(pd.Timestamp(v).timestamp())


def _session_state(md: dict, now: float | None = None) -> str | None:
    """REGULAR, PRE, POST or CLOSED from the trading sessions in Yahoo's chart metadata. None when it can't tell,
    including a regular session with no trade yet today (what a holiday looks like): the caller then keeps .info's flag."""
    try:
        now = time.time() if now is None else now
        ctp = md["currentTradingPeriod"]
        span = lambda p: (_epoch(p["start"]), _epoch(p["end"]))
        s, e = span(ctp["regular"])
        if s <= now < e:
            t = _epoch(md.get("regularMarketTime"))
            return "REGULAR" if t is not None and t >= s else None
        for name, state in (("pre", "PRE"), ("post", "POST")):
            if ctp.get(name):
                s, e = span(ctp[name])
                if s <= now < e:
                    return state
        return "CLOSED"
    except Exception:
        return None


def _ca10y() -> dict:
    obs = requests.get(
        "https://www.bankofcanada.ca/valet/observations/BD.CDN.10YR.DQ.YLD/json?recent=2", timeout=15
    ).json()["observations"]
    return {"symbol": "CA10Y", "price": float(obs[0]["BD.CDN.10YR.DQ.YLD"]["v"]),
            "prev": float(obs[1]["BD.CDN.10YR.DQ.YLD"]["v"]), "currency": "CAD", "asOf": obs[0]["d"]}


def cquote(symbol: str) -> dict:
    """Quote with a 15-second cache shared by the portfolio and the top bar."""
    if symbol == "CA10Y":
        try:
            return cached("ca10y", 3600, _ca10y)
        except Exception as exc:
            return {"symbol": "CA10Y", "error": str(exc)}
    return cached(f"q:{symbol}", 15, lambda: _quote(symbol))


def fetch_quotes() -> dict:
    symbols = {h["symbol"] for h in load_holdings() if h["symbol"] != "GOLD"} | {"CAD=X", GOLD_PROXY}
    with ThreadPoolExecutor(max_workers=12) as pool:
        return {q["symbol"]: q for q in pool.map(cquote, sorted(symbols))}


@app.get("/api/portfolio")
def portfolio():
    quotes = cached("quotes", 15, fetch_quotes)
    usdcad = quotes.get("CAD=X", {}).get("price")
    usdcad_prev = quotes.get("CAD=X", {}).get("prev", usdcad)

    rows = []
    for h in load_holdings():
        if h["symbol"] == "GOLD":
            g = quotes.get(GOLD_PROXY, {})
            q = {"price": g["price"] * usdcad, "prev": g["prev"] * usdcad_prev} if "price" in g and usdcad else {}
        else:
            q = quotes.get(h["symbol"], {})
        fx = usdcad if h["currency"] == "USD" else 1.0
        row = {**h, "fx": fx}
        if "price" in q and fx:
            value = q["price"] * h["quantity"]
            row.update(
                price=q["price"], prev=q["prev"], value=value, valueCad=value * fx,
                dayChange=(q["price"] - q["prev"]) * h["quantity"],
                dayPct=(q["price"] / q["prev"] - 1) * 100 if q["prev"] else None,
                gain=value - h["cost"], gainPct=(value / h["cost"] - 1) * 100 if h["cost"] else None,
            )
        else:
            row["error"] = q.get("error", "no quote")
        rows.append(row)

    return {"asOf": datetime.now(timezone.utc).isoformat(), "usdcad": usdcad,
            "holdings": rows, "goldProxy": "Gold futures (GC=F) x USD/CAD"}


# ---------------------------------------------------------------- editable top bar
STRIP_FILE = ROOT / "strip.json"
SYMBOL_RE = re.compile(r"^[A-Za-z0-9.^=\-]{1,20}$")


class StripItem(BaseModel):
    symbol: str
    label: str


class StripBody(BaseModel):
    items: list[StripItem]


def strip_kind(sym: str) -> str:
    if sym in RATE_SYMBOLS:
        return "yield"
    if sym.endswith("=X"):
        return "fx"
    if sym.endswith(("-USD", "-CAD")):
        return "crypto"
    if sym.endswith("=F") or sym == "GOLD":
        return "commodity"
    return "index" if sym.startswith("^") else "equity"


def load_strip() -> list[dict]:
    try:
        items = json.loads(STRIP_FILE.read_text())["items"]
        if isinstance(items, list):
            return items
    except (FileNotFoundError, ValueError, KeyError):
        pass
    return [{"symbol": s, "label": label} for s, label, _ in MARKET_STRIP]


@app.get("/api/strip")
def get_strip():
    items = load_strip()
    with ThreadPoolExecutor(max_workers=12) as pool:
        quotes = list(pool.map(lambda i: cquote(resolve(i["symbol"])), items))
    out = []
    for item, q in zip(items, quotes):
        row = {**item, "kind": strip_kind(item["symbol"])}
        if "price" in q:
            row.update(price=q["price"], prev=q["prev"])
        else:
            row["error"] = "no quote"
        out.append(row)
    return {"items": out, "custom": STRIP_FILE.exists()}


@app.put("/api/strip")
def put_strip(body: StripBody):
    items = []
    for i in body.items[:30]:
        sym, label = i.symbol.strip(), i.label.strip()[:40]
        if not SYMBOL_RE.match(sym):
            raise HTTPException(400, f"Not a valid symbol: {sym[:20]}")
        items.append({"symbol": sym, "label": label or sym})
    STRIP_FILE.write_text(json.dumps({"items": items}, indent=2))
    return get_strip()


@app.delete("/api/strip")
def reset_strip():
    STRIP_FILE.unlink(missing_ok=True)
    return get_strip()


# ---------------------------------------------------------------- watchlist (Equities page)
WATCH_FILE = ROOT / "watchlist.json"


class WatchItem(BaseModel):
    symbol: str
    name: str = ""


class WatchBody(BaseModel):
    items: list[WatchItem]


def default_watchlist() -> list[dict]:
    """Starts as your holdings (one row per ticker); gold shows as COMEX gold futures."""
    out, seen = [], set()
    for h in load_holdings():
        sym = GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"]
        if sym not in seen:
            seen.add(sym)
            out.append({"symbol": sym, "name": "Gold (COMEX futures)" if h["symbol"] == "GOLD" else h["name"]})
    return out


def load_watchlist() -> list[dict]:
    try:
        items = json.loads(WATCH_FILE.read_text())["items"]
        if isinstance(items, list):
            return items
    except (FileNotFoundError, ValueError, KeyError):
        pass
    return default_watchlist()


@app.get("/api/watchlist")
def get_watchlist():
    items = load_watchlist()
    held = {GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"] for h in load_holdings()}
    with ThreadPoolExecutor(max_workers=12) as pool:
        quotes = list(pool.map(lambda i: cquote(resolve(i["symbol"])), items))
    out = []
    for item, q in zip(items, quotes):
        row = {**item, "held": item["symbol"] in held, "kind": strip_kind(item["symbol"])}
        if "price" in q:
            row.update(price=q["price"], prev=q["prev"], currency=q.get("currency"),
                       changePct=(q["price"] / q["prev"] - 1) * 100 if q["prev"] else None)
        else:
            row["error"] = "no quote"
        out.append(row)
    return {"items": out, "custom": WATCH_FILE.exists()}


@app.put("/api/watchlist")
def put_watchlist(body: WatchBody):
    items, seen = [], set()
    for i in body.items[:60]:
        sym = i.symbol.strip()
        if not SYMBOL_RE.match(sym):
            raise HTTPException(400, f"Not a valid symbol: {sym[:20]}")
        if sym not in seen:
            seen.add(sym)
            items.append({"symbol": sym, "name": i.name.strip()[:80] or sym})
    WATCH_FILE.write_text(json.dumps({"items": items}, indent=2))
    return get_watchlist()


@app.delete("/api/watchlist")
def reset_watchlist():
    WATCH_FILE.unlink(missing_ok=True)
    return get_watchlist()


# ---------------------------------------------------------------- portfolio history and risk (Portfolio page)
BENCHMARKS = {"^GSPC": "S&P 500", "^GSPTSE": "S&P/TSX"}
PF_RANGES = {"1M": 31, "6M": 183, "YTD": None, "1Y": 365, "2Y": 730, "5Y": 1826}


def _pf_closes() -> pd.DataFrame:
    """Five years of daily closes for every holding, USD/CAD and the benchmarks (forward-filled across holidays)."""
    syms = sorted({GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"] for h in load_holdings()} | {"CAD=X", *BENCHMARKS})
    # Canadian depositary receipts (MU.NE) track a US share; Yahoo often has only days of CDR history
    cdrs = {s: s[:-3] for s in syms if s.endswith(".NE")}

    def load():
        # plain closes (not dividend-adjusted): values match what you paid and hold, and compare like for like with
        # the benchmarks, which are price indices
        df = yf.download(sorted(set(syms) | set(cdrs.values())), period="5y", interval="1d", progress=False,
                         auto_adjust=False, group_by="column", threads=True)["Close"]
        df.index = pd.to_datetime(df.index).tz_localize(None).normalize()
        df = df[df.index <= pd.Timestamp(date.today())]  # futures can carry the next session's date
        df = df[~df.index.duplicated(keep="last")].sort_index()
        for cdr, under in cdrs.items():
            if cdr in df and under in df:
                df[cdr] = cdr_backfill(df[cdr], df[under])
        return df.drop(columns=[u for u in cdrs.values() if u not in syms and u in df]).ffill()
    return cached("pf:closes", 1800, load)


def cdr_backfill(cdr: pd.Series, under: pd.Series) -> pd.Series:
    """A CDR with little history of its own, extended back with its US share's price times the CDR/share ratio where
    both first trade. CDRs are currency-hedged, so they follow the share's USD return (no exchange rate)."""
    both = cdr.notna() & under.notna()
    if not both.any() or cdr.notna().sum() >= 0.5 * under.notna().sum():
        return cdr
    first = both[both].index[0]
    proxy = under * (cdr[first] / under[first])
    return cdr.where(cdr.notna() | (cdr.index >= first), proxy)


def cdr_under(sym: str) -> str | None:
    """The US share a Canadian depositary receipt tracks (MU.NE -> MU)."""
    return sym[:-3] if sym.endswith(".NE") else None


def cdr_extend(cdr: pd.DataFrame, under: pd.DataFrame, under_sym: str | None = None) -> pd.DataFrame:
    """cdr_backfill for OHLCV bars (quote chart, technicals, Advanced chart). Yahoo often has only today's bar for a
    CDR (MU.NE), so bars before its first one come from the US share times the CDR/share ratio there. The share's
    bar that holds that moment (this week's or month's) is left to the CDR's own. Volume is empty on those bars."""
    cdr = cdr.dropna(subset=["Close"])
    under = under.dropna(subset=["Close"])
    if cdr.empty or under.empty or len(cdr) >= 0.5 * len(under):
        return cdr
    under = under.copy()
    if cdr.index.tz is not None and under.index.tz is not None:
        under.index = under.index.tz_convert(cdr.index.tz)
    first = cdr.index[0]
    held = under.index[under.index <= first]
    if not len(held):
        return cdr
    ratio = float(cdr["Close"].iloc[0]) / float(under["Close"][under.index == held[-1]].iloc[-1])
    if not math.isfinite(ratio) or ratio <= 0:
        return cdr
    proxy = under[under.index < held[-1]].reindex(columns=cdr.columns)
    for k in proxy.columns:
        proxy[k] = (under.loc[proxy.index, k] * ratio if k in ("Open", "High", "Low", "Close", "Adj Close")
                    else math.nan if k == "Volume" else 0.0)
    out = pd.concat([proxy, cdr])
    out.attrs["cdr"] = {"under": under_sym, "from": first.date().isoformat(), "ratio": round(ratio, 6)}
    return out


# Yahoo's company figures for a CDR are its own and don't agree with the company's (MU.NE: P/E 11.8 vs MU's 9.0, a
# "market cap" from 6.6B CDR units). Key stats take them from the US share: the company's as they are, per-share
# figures times the CDR/share price ratio. The CDR's own trading (open, range, volume) stays.
CDR_COMPANY_STATS = ("marketCap", "sharesOutstanding", "trailingPE", "forwardPE", "beta", "dividendYield",
                     "exDividendDate")
CDR_PER_SHARE_STATS = ("trailingEps", "dividendRate", "fiftyTwoWeekHigh", "fiftyTwoWeekLow")


def cdr_stats(stats: dict, under_info: dict, ratio: float) -> dict:
    out = {k: v for k, v in stats.items() if k not in CDR_COMPANY_STATS + CDR_PER_SHARE_STATS}
    for k in CDR_COMPANY_STATS:
        if under_info.get(k) is not None:
            out[k] = under_info[k]
    for k in CDR_PER_SHARE_STATS:
        if under_info.get(k) is not None:
            out[k] = under_info[k] * ratio
    if "marketCap" in out:
        out["marketCapCurrency"] = under_info.get("currency") or "USD"
    return out


def _pf_start(index: pd.DatetimeIndex, range: str, account: str) -> tuple[pd.Timestamp, pd.Timestamp | None]:
    """Where a Portfolio window starts, and the purchase date when that cuts it short (Performance and Risk lab agree)."""
    days = PF_RANGES[range]
    # YTD is measured from the last close of the previous year
    start = pd.Timestamp(date(date.today().year - 1, 12, 31) if days is None else date.today() - timedelta(days=days))
    if days is None and (index <= start).any():
        start = index[index <= start][-1]
    # don't price holdings back before they were bought: start at the last close on or before the purchase date
    bought = [h["bought"] for h in load_holdings() if h.get("bought") and (account == "All" or h["account"] == account)]
    since = None
    if bought:
        before = index[index <= pd.Timestamp(min(bought))]
        if len(before) and before[-1] > start:
            start = since = before[-1]
    return start, since


@app.get("/api/portfolio/history")
def portfolio_history(range: str = "1Y", account: str = "All"):
    """What today's holdings would have been worth each day (CAD), with risk stats and benchmarks.
    Uses current quantities throughout, so it shows the mix you hold now, not your actual trading history."""
    if range not in PF_RANGES:
        raise HTTPException(400, "unknown range")
    closes = _pf_closes()
    fx = closes["CAD=X"]
    value = pd.Series(0.0, index=closes.index)
    for h in load_holdings():
        if account != "All" and h["account"] != account:
            continue
        sym = GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"]
        if sym not in closes:
            continue
        px = closes[sym] * (fx if h["symbol"] == "GOLD" or h["currency"] == "USD" else 1.0)
        value = value.add(px * h["quantity"], fill_value=0)
    df = pd.concat({"v": value, **{b: closes[b] for b in BENCHMARKS}}, axis=1).dropna()
    df = df[df["v"] > 0]
    start, since = _pf_start(df.index, range, account)
    w = df[df.index >= start]
    if len(w) < 3:
        raise HTTPException(503, "not enough price history")
    r = w.pct_change().dropna()
    v = w["v"]
    dd = v / v.cummax() - 1
    ann = 252 ** 0.5

    def beta(b):
        var = r[b].var()
        return _clean(r["v"].cov(r[b]) / var) if var else None
    stats = {
        "return": _clean((v.iloc[-1] / v.iloc[0] - 1) * 100),
        "vol": _clean(r["v"].std() * ann * 100),
        "maxDrawdown": _clean(dd.min() * 100), "drawdownNow": _clean(dd.iloc[-1] * 100),
        "bestDay": {"date": r["v"].idxmax().date().isoformat(), "pct": _clean(r["v"].max() * 100)},
        "worstDay": {"date": r["v"].idxmin().date().isoformat(), "pct": _clean(r["v"].min() * 100)},
        "benchmarks": {b: {"name": n, "return": _clean((w[b].iloc[-1] / w[b].iloc[0] - 1) * 100), "beta": beta(b),
                           "corr": _clean(r["v"].corr(r[b])), "vol": _clean(r[b].std() * ann * 100)}
                       for b, n in BENCHMARKS.items()},
        "days": int(len(r)),
    }
    step = max(1, len(w) // 400)
    pts = w.iloc[::step]
    if pts.index[-1] != w.index[-1]:
        pts = pd.concat([pts, w.iloc[-1:]])
    note = ("Holdings valued daily in CAD (USD assets and gold converted at each day's USD/CAD), using current quantities. "
            "Price only: distributions aren't included. Benchmarks are price indices rebased to the same start value, "
            "in their own currencies.")
    if since is not None:
        note = f"Since purchase: starts at the {since:%b} {since.day}, {since.year} close, the price paid. " + note
    return {"range": range, "account": account, "stats": stats, "since": since.date().isoformat() if since is not None else None,
            "points": [{"t": t.date().isoformat(), "c": round(float(row["v"]), 2),
                        **{b: round(float(row[b] / w[b].iloc[0] * w["v"].iloc[0]), 2) for b in BENCHMARKS}}
                       for t, row in pts.iterrows()],
            "note": note}


RANGES = {  # button -> (period, interval)
    "1D": ("1d", "5m"), "5D": ("5d", "30m"), "1M": ("1mo", "1d"), "6M": ("6mo", "1d"),
    "YTD": ("ytd", "1d"), "1Y": ("1y", "1d"), "5Y": ("5y", "1wk"), "MAX": ("max", "1mo"),
}
DAILY_RANGES = {"1M": 31, "6M": 183, "YTD": None, "1Y": 365}  # drawn from the 2-year daily series
ALIASES = {"GOLD": GOLD_PROXY}
CA10Y_SERIES = "BD.CDN.10YR.DQ.YLD"


def resolve(symbol: str) -> str:
    return ALIASES.get(symbol, symbol)


def _clean(x):
    """numpy/pandas number -> JSON-safe float (NaN/inf -> None)."""
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


def _valet_df(years: int = 30) -> pd.DataFrame:
    start = (date.today() - timedelta(days=365 * years)).isoformat()
    obs = requests.get(f"https://www.bankofcanada.ca/valet/observations/{CA10Y_SERIES}/json",
                       params={"start_date": start}, timeout=20).json()["observations"]
    s = pd.Series({pd.Timestamp(o["d"]): float(o[CA10Y_SERIES]["v"]) for o in obs if o.get(CA10Y_SERIES)})
    return pd.DataFrame({"Close": s, "High": s, "Low": s, "Volume": 0.0}).sort_index()


def _daily_yahoo(sym: str) -> pd.DataFrame:
    t = yf.Ticker(sym)
    df = t.history(period="2y", interval="1d").dropna(subset=["Close"])
    # Yahoo's daily series often lacks today's bar until well after the close: add it from the live quote
    try:
        fi = t.fast_info
        now_et = datetime.now(timezone.utc).astimezone(df.index.tz) if len(df) else None
        if now_et is not None and now_et.weekday() < 5 and (now_et.hour, now_et.minute) >= (9, 30) \
                and df.index[-1].date() < now_et.date():
            def g(key):
                try:
                    return _clean(fi[key])
                except Exception:
                    return None
            ts = pd.Timestamp(now_et.date(), tz=df.index.tz)
            price = float(fi["last_price"])
            df.loc[ts] = {"Open": g("open") or price, "High": max(g("day_high") or price, price),
                          "Low": min(g("day_low") or price, price), "Close": price,
                          "Volume": g("last_volume") or 0}
    except Exception:
        pass
    if u := cdr_under(sym):  # a CDR with days of history: extend it with its US share
        df = cdr_extend(df, daily_df(u), u)
    return df


def _macro_id(symbol: str) -> str | None:
    if not symbol or not symbol.lower().startswith("m:"):
        return None
    mid = symbol[2:].strip().lower()
    from macro import I as MACRO_I
    return mid if mid in MACRO_I else None


def _macro_df(mid: str) -> pd.DataFrame:
    from macro import series as macro_series
    s = macro_series(mid).dropna().sort_index()
    if s.empty:
        return pd.DataFrame(columns=["Open", "High", "Low", "Close", "Volume"])
    idx = pd.to_datetime(s.index)
    idx = idx.tz_localize("UTC") if getattr(idx, "tz", None) is None else idx.tz_convert("UTC")
    vals = s.astype(float).values
    return pd.DataFrame({"Open": vals, "High": vals, "Low": vals, "Close": vals, "Volume": 0.0}, index=idx)


def daily_df(symbol: str) -> pd.DataFrame:
    """Two years of daily bars (cached), the base for daily charts and every indicator."""
    mid = _macro_id(symbol)
    if mid:
        return cached(f"daily:m:{mid}", 600, lambda: _macro_df(mid))
    sym = resolve(symbol)
    if sym == "CA10Y":
        return cached("daily:CA10Y", 3600, lambda: _valet_df(3))
    return cached(f"daily:{sym}", 300, lambda: _daily_yahoo(sym))


def overlays(df: pd.DataFrame) -> dict[str, pd.Series]:
    c = df["Close"]
    mid, sd = c.rolling(20).mean(), c.rolling(20).std()
    return {"sma20": mid, "sma50": c.rolling(50).mean(), "sma200": c.rolling(200).mean(),
            "bbUpper": mid + 2 * sd, "bbLower": mid - 2 * sd}


@app.get("/api/history")
def history(symbol: str, range: str = "1M", ext: bool = False):
    if range not in RANGES:
        raise HTTPException(400, "unknown range")
    mid = _macro_id(symbol)
    sym = f"m:{mid}" if mid else resolve(symbol)

    def load():
        lines, session_end, extra = {}, None, {}
        xmask = None
        if mid:
            full = daily_df(sym)
            if full.empty:
                return {"points": [], "lines": {}}
            days_map = {"1D": None, "5D": None, "1M": 31, "6M": 183, "YTD": None, "1Y": 365, "5Y": 1826, "MAX": 100000}
            if range in ("1D", "5D"):
                df = full.iloc[-30:]
                start = df.index[0]
            elif range == "YTD":
                start = pd.Timestamp(date(date.today().year, 1, 1), tz="UTC")
                df = full[full.index >= start]
                if len(df) < 2:
                    df = full.iloc[-12:]
                    start = df.index[0]
            else:
                d = days_map.get(range, 365)
                start = pd.Timestamp(full.index[-1].date() - timedelta(days=d), tz="UTC")
                df = full[full.index >= start]
            if len(full) >= 20:
                lines = {k: [_clean(v) for v in s[s.index >= start]] for k, s in overlays(full).items()}
        elif range in DAILY_RANGES:  # slice the cached daily series so indicator lines line up
            full = daily_df(symbol)
            if full.empty:
                raise HTTPException(404, f"No data for {symbol}")
            days = DAILY_RANGES[range]
            tz = full.index.tz
            start = pd.Timestamp(date(date.today().year, 1, 1) if days is None
                                 else date.today() - timedelta(days=days), tz=tz)
            df = full[full.index >= start]
            lines = {k: [_clean(v) for v in s[s.index >= start]] for k, s in overlays(full).items()}
        elif sym == "CA10Y":
            df = _valet_df(30 if range in ("5Y", "MAX") else 1)
            df = df.iloc[-5:] if range in ("1D", "5D") else df
            if range == "5Y":
                df = df[df.index >= pd.Timestamp(date.today() - timedelta(days=5 * 365))]
        else:
            period, interval = RANGES[range]
            tk = yf.Ticker(sym)
            df = tk.history(period=period, interval=interval, prepost=ext and range == "1D")
            if range == "1D":
                # the regular session's real end, for the 1D chart's x-axis: ^TNX trades 8:20 a.m.-3 p.m. New York
                # time, which the chart's old 9:30-or-24-hours guess drew across a 24-hour axis
                try:
                    session_end = _epoch(tk.history_metadata["currentTradingPeriod"]["regular"]["end"])
                except Exception:
                    session_end = None
                if ext:  # which bars are pre-market / after hours, and where after hours ends (8 p.m. ET)
                    df, xmask = _ext_trim(df.dropna(subset=["Close"]), tk.history_metadata)
                    try:
                        extra["postEnd"] = _epoch(tk.history_metadata["currentTradingPeriod"]["post"]["end"]) * 1000
                    except Exception:
                        pass
            if u := cdr_under(sym):
                df = cdr_extend(df, yf.Ticker(u).history(period=period, interval=interval), u)
        df = df.dropna(subset=["Close"])
        points = [{"t": ts.isoformat(), "c": round(float(c), 4), "v": _clean(v)}
                  for ts, c, v in zip(df.index, df["Close"], df.get("Volume", pd.Series(0, index=df.index)))]
        if xmask and len(xmask) == len(points):
            for pt, x in zip(points, xmask):
                if x:
                    pt["x"] = 1
        return {"points": points, "lines": lines, **({"sessionEnd": session_end * 1000} if session_end else {}), **extra}

    data = cached(f"h:{sym}:{range}{':x' if ext else ''}", 60, load)
    return {"symbol": symbol, "range": range, **data}


# Advanced chart (Chart tab): full OHLCV bars per interval, as much history as Yahoo serves for it.
# Prices are split-adjusted, not dividend-adjusted (as on TradingView).
BAR_PERIODS = {"1m": "7d", "5m": "60d", "15m": "60d", "30m": "60d", "1h": "730d", "1d": "max", "1wk": "max", "1mo": "max"}


@app.get("/api/bars")
def bars(symbol: str, interval: str = "1d", ext: bool = False):
    if interval not in BAR_PERIODS:
        raise HTTPException(400, "unknown interval")
    mid = _macro_id(symbol)
    sym = f"m:{mid}" if mid else resolve(symbol)

    intra = interval in ("1m", "5m", "15m", "30m", "1h")
    ext = ext and intra

    def load():
        iv, xmask = interval, None
        if mid:
            df = daily_df(sym)
            if iv in ("1wk", "1mo") and not df.empty:
                df = df.resample("W-FRI" if iv == "1wk" else "MS").agg(
                    {"Open": "first", "High": "max", "Low": "min", "Close": "last", "Volume": "sum"})
            else:
                iv = "1d"
        elif sym == "CA10Y":  # Bank of Canada: daily closes only
            df = _valet_df(30)
            df["Open"] = df["Close"]
            if iv in ("1wk", "1mo"):
                df = df.resample("W-FRI" if iv == "1wk" else "MS").agg(
                    {"Open": "first", "High": "max", "Low": "min", "Close": "last", "Volume": "sum"})
            else:
                iv = "1d"
        else:
            tk = yf.Ticker(sym)
            df = tk.history(period=BAR_PERIODS[iv], interval=iv, auto_adjust=False, prepost=ext)
            if ext:
                df, xmask = _ext_trim(df.dropna(subset=["Close"]), tk.history_metadata)
            if u := cdr_under(sym):
                df = cdr_extend(df, yf.Ticker(u).history(period=BAR_PERIODS[iv], interval=iv, auto_adjust=False), u)
            if iv == "1d" and len(df):  # today's bar, if Yahoo hasn't posted it yet
                try:
                    last = daily_df(symbol).iloc[-1:]
                    if last.index[0].date() > df.index[-1].date():
                        df = pd.concat([df, last[["Open", "High", "Low", "Close", "Volume"]]])
                except Exception:
                    pass
        df = df.dropna(subset=["Close"])
        if df.empty:
            raise HTTPException(404, "no bars")
        o, h, l, c = (df[k].fillna(df["Close"]) for k in ("Open", "High", "Low", "Close"))
        v = df["Volume"].fillna(0) if "Volume" in df else pd.Series(0, index=df.index)
        r = lambda s: [round(float(x), 6) for x in s]  # noqa: E731
        return {"symbol": symbol, "interval": iv, "tz": str(df.index.tz or "UTC"),
                "intraday": iv in ("1m", "5m", "15m", "30m", "1h"),
                "t": [int(ts.timestamp()) for ts in df.index], "o": r(o), "h": r(h), "l": r(l), "c": r(c),
                "v": [float(x) for x in v],
                **({"x": [int(b) for b in xmask]} if xmask and len(xmask) == len(df) and any(xmask) else {})}

    return cached(f"bars:{sym}:{interval}{':x' if ext else ''}", 60 if interval in ("1m", "5m", "15m", "30m", "1h") else 300, load)


# ---------------------------------------------------------------- quote page
RATE_SYMBOLS = {"CA10Y", "^TNX", "^TYX", "^FVX", "^IRX"}


def technicals(df: pd.DataFrame, is_rate: bool = False, diff_only: bool = False) -> dict | None:
    """Standard trading indicators on daily bars. Descriptive only.
    For yields, returns are changes in basis points rather than percent."""
    df = df.dropna(subset=["Close"])
    if len(df) < 30:
        return None
    c, h, l, v = df["Close"], df["High"], df["Low"], df["Volume"]
    last = c.iloc[-1]
    ov = overlays(df)

    delta = c.diff()
    gain = delta.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    loss = (-delta.clip(upper=0)).ewm(alpha=1 / 14, adjust=False).mean()
    rsi = 100 - 100 / (1 + gain / loss.replace(0, math.nan))

    macd = c.ewm(span=12, adjust=False).mean() - c.ewm(span=26, adjust=False).mean()
    signal = macd.ewm(span=9, adjust=False).mean()

    prev_c = c.shift()
    tr = pd.concat([h - l, (h - prev_c).abs(), (l - prev_c).abs()], axis=1).max(axis=1)
    atr = tr.ewm(alpha=1 / 14, adjust=False).mean()
    ratio = (c / prev_c).where((c > 0) & (prev_c > 0))
    logret = ratio.apply(lambda x: math.log(x) if pd.notna(x) and x > 0 else math.nan)

    up, lo = ov["bbUpper"].iloc[-1], ov["bbLower"].iloc[-1]
    yr = c.iloc[-252:]

    def change(base):
        if diff_only:
            return _clean(last - base)
        if is_rate:
            return _clean((last - base) * 100)
        return _clean((last / base - 1) * 100) if base else None

    def ret(n):
        return change(c.iloc[-n - 1]) if len(c) > n else None

    prev_year = c[c.index.year < c.index[-1].year]
    sma50, sma200 = ov["sma50"], ov["sma200"]
    cross = None
    if sma200.notna().sum() > 1:
        state = (sma50 > sma200).dropna()
        flips = state.ne(state.shift()).iloc[1:]
        last_flip = flips[flips].index[-1] if flips.any() else None
        cross = {"golden": bool(state.iloc[-1]),
                 "since": last_flip.date().isoformat() if last_flip is not None else None}

    has_volume = v.iloc[-20:].sum() > 0
    sma20_last = ov["sma20"].iloc[-1]
    return {
        "asOf": c.index[-1].date().isoformat(),
        "price": _clean(last),
        "sma": {k: {"value": _clean(ov[k].iloc[-1]),
                    "diffPct": _clean((last / ov[k].iloc[-1] - 1) * 100) if ov[k].iloc[-1] else None}
                for k in ("sma20", "sma50", "sma200")},
        "cross": cross,
        "rsi": _clean(rsi.iloc[-1]),
        "macd": {"macd": _clean(macd.iloc[-1]), "signal": _clean(signal.iloc[-1]),
                 "hist": _clean(macd.iloc[-1] - signal.iloc[-1]),
                 "histPrev": _clean(macd.iloc[-2] - signal.iloc[-2])},
        "bollinger": {"upper": _clean(up), "lower": _clean(lo),
                      "pctB": _clean((last - lo) / (up - lo)) if (up - lo) else None,
                      "bandwidth": _clean((up - lo) / sma20_last * 100) if sma20_last else None},
        "atr": _clean(atr.iloc[-1]), "atrPct": _clean(atr.iloc[-1] / last * 100) if last else None,
        "vol20": _clean(logret.iloc[-20:].std() * math.sqrt(252) * 100),
        "vol60": _clean(logret.iloc[-60:].std() * math.sqrt(252) * 100),
        "volume": {"last": _clean(v.iloc[-1]), "avg20": _clean(v.iloc[-21:-1].mean()),
                   "rel": _clean(v.iloc[-1] / v.iloc[-21:-1].mean())} if has_volume else None,
        "returns": {"1W": ret(5), "1M": ret(21), "3M": ret(63), "6M": ret(126), "1Y": ret(252),
                    "YTD": change(prev_year.iloc[-1]) if len(prev_year) else None},
        "returnsUnit": "bp" if is_rate else "%",
        "range52": {"high": _clean(yr.max()), "low": _clean(yr.min()),
                    "fromHigh": _clean((last / yr.max() - 1) * 100) if yr.max() else None},
        "range20": {"high": _clean(h.iloc[-20:].max()), "low": _clean(l.iloc[-20:].min())},
        "maxDrawdown": _clean(((yr / yr.cummax()) - 1).min() * 100) if (yr > 0).all() else None,
    }


INFO_STATS = ["open", "dayHigh", "dayLow", "previousClose", "volume", "averageVolume", "marketCap",
              "trailingPE", "forwardPE", "trailingEps", "dividendRate", "dividendYield", "yield", "beta",
              "fiftyTwoWeekHigh", "fiftyTwoWeekLow", "sharesOutstanding", "totalAssets", "netExpenseRatio",
              "exDividendDate"]
INFO_PROFILE = ["longBusinessSummary", "sector", "industry", "website", "fullTimeEmployees",
                "fundFamily", "category", "country", "city"]


def _calendar_changes(c: pd.Series, change) -> dict:
    """Changes over calendar horizons, for series that aren't daily bars (macro data): technicals() counts trading
    days, so on a monthly series its "3M" reached back 63 observations (five years). Each horizon is measured from the
    last observation on or before its start date; a horizon with no observation near that date (1M on a quarterly
    series) is None rather than a longer change under the wrong label."""
    c = c.dropna()
    end = c.index[-1]
    out = {}
    for k, months in (("1W", 0), ("1M", 1), ("3M", 3), ("6M", 6), ("1Y", 12)):
        target = end - (pd.DateOffset(months=months) if months else pd.Timedelta(days=7))
        base = c[c.index <= target]
        slack = max(4, (end - target).days // 2)
        out[k] = change(float(base.iloc[-1])) if len(base) and (target - base.index[-1]).days <= slack else None
    return out


def _info(sym: str, ttl: float = 600) -> dict:
    """Yahoo's .info, cached; parallel requests share one fetch. A failed or partial answer is retried after EMPTY_TTL."""
    def fetch():
        try:
            i = yf.Ticker(sym).info or {}
        except Exception:
            return {}
        return i if isinstance(i, dict) and "quoteType" in i else {}
    return cached(f"info:{sym}", ttl, fetch)


@app.get("/api/quote")
def quote(symbol: str):
    if not symbol.strip():
        raise HTTPException(400, "symbol is required")
    mid = _macro_id(symbol)
    if mid:
        from macro import I as MACRO_I
        spec = MACRO_I[mid]
        df = daily_df(f"m:{mid}")
        if df.empty:
            raise HTTPException(404, f"No data for m:{mid}")
        c = df["Close"]
        price = float(c.iloc[-1])
        prev = float(c.iloc[-2]) if len(c) >= 2 else price
        is_rate_pct = spec["chg"] == "bp" and spec["unit"] == "%"
        diff_only = spec["chg"] in ("bp", "pp", "abs") and not is_rate_pct
        # short series (quarterly GDP: ~24 points) get no indicators, but still get their cycle changes
        tech = technicals(df, is_rate=is_rate_pct, diff_only=diff_only) or {"returns": {}}
        tech["returnsUnit"] = spec["chg"] if spec["chg"] in ("bp", "pp", "abs") else "%"

        def chg(base):
            if diff_only:
                return _clean(price - base)
            if is_rate_pct:
                return _clean((price - base) * 100)
            return _clean((price / base - 1) * 100) if base else None
        tech["returns"].update(_calendar_changes(c, chg))
        if "YTD" not in tech["returns"]:
            before = c.dropna()
            before = before[before.index.year < before.index[-1].year]
            tech["returns"]["YTD"] = chg(float(before.iloc[-1])) if len(before) else None
        yr = c[c.index >= pd.Timestamp(df.index[-1].date() - timedelta(days=365), tz="UTC")]
        w5 = c[c.index >= pd.Timestamp(df.index[-1].date() - timedelta(days=5 * 365), tz="UTC")]
        if yr.empty:
            yr = c
        if w5.empty:
            w5 = c
        pct5y = round(float((w5 <= price).mean() * 100), 1) if len(w5) > 1 else None
        freq_lbl = {"D": "Daily", "W": "Weekly", "M": "Monthly", "Q": "Quarterly"}.get(spec.get("freq", "D"), spec.get("freq", "Daily"))
        return {
            "symbol": f"m:{mid}",
            "yahoo": spec["src"][1] if spec["src"][0] == "yahoo" else f"m:{mid}",
            "name": spec["label"],
            "shortName": spec["label"],
            "quoteType": "MACRO",
            "exchange": spec.get("sub") or "Macro / Fixed Income",
            "currency": spec.get("unit") or "",
            "marketState": "CLOSED",
            "time": int(df.index[-1].timestamp()),
            "price": _clean(price),
            "prev": _clean(prev),
            "change": _clean(price - prev),
            "changePct": _clean((price / prev - 1) * 100) if prev else None,
            "dec": spec.get("dec", 2),
            "unit": spec.get("unit", ""),
            "chgUnit": spec.get("chg", "bp"),
            "freq": spec.get("freq", "D"),
            "macroSection": spec.get("section", "macro"),
            "extended": None,
            "stats": {
                "previousClose": _clean(prev),
                "fiftyTwoWeekHigh": _clean(yr.max()),
                "fiftyTwoWeekLow": _clean(yr.min()),
                "fiveYearHigh": _clean(w5.max()),
                "fiveYearLow": _clean(w5.min()),
                "fiveYearPct": pct5y,
                "freq": freq_lbl,
                "asOf": df.index[-1].date().isoformat(),
            },
            "profile": {
                "longBusinessSummary": spec.get("note") or f"{spec['label']} ({spec.get('sub', '')}). Source: {spec['src'][0].upper()}."
            },
            "technicals": tech,
            "position": [],
            "note": spec.get("note"),
        }

    sym = resolve(symbol)
    q, u, u_info, u_q = {}, cdr_under(sym), {}, {}
    if sym == "CA10Y":
        df = daily_df("CA10Y")
        info = {"longName": "Government of Canada 10-year bond yield", "quoteType": "YIELD",
                "currency": "CAD", "fullExchangeName": "Bank of Canada", "marketState": "CLOSED"}
        price, prev = df["Close"].iloc[-1], df["Close"].iloc[-2]
        pf = portfolio()
    else:
        # the pieces are independent Yahoo calls: fetch them side by side (a first visit took their sum, ~0.8-1.5 s)
        with ThreadPoolExecutor(max_workers=6) as pool:
            f_info, f_q = pool.submit(_info, sym), pool.submit(cquote, sym)
            f_df, f_pf = pool.submit(daily_df, symbol), pool.submit(portfolio)
            f_u = (pool.submit(_info, u), pool.submit(cquote, u)) if u else None
            q = f_q.result()
            info = f_info.result()
            if q.get("state") in ("PRE", "POST"):
                info = _info(sym, 60)  # extended-hours prices come from .info: keep it at most a minute old then
            df, pf = f_df.result(), f_pf.result()
            if f_u:
                u_info, u_q = f_u[0].result(), f_u[1].result()
        price, prev = q.get("price"), q.get("prev")
        if not info or "quoteType" not in info:
            # Fallback when Yahoo's .info endpoint transiently fails/rate-limits while fast_info/history succeed
            if price is None and len(df):
                price = float(df["Close"].iloc[-1])
                prev = float(df["Close"].iloc[-2]) if len(df) >= 2 else price
            if price is None:
                raise HTTPException(404, f"No data for {symbol}")
            try:
                fi = dict(yf.Ticker(sym).fast_info)
            except Exception:
                fi = {}
            info = {
                "longName": symbol,
                "quoteType": fi.get("quoteType") or "EQUITY",
                "currency": fi.get("currency"),
                "exchange": fi.get("exchange"),
                "dayHigh": fi.get("dayHigh"),
                "dayLow": fi.get("dayLow"),
                "open": fi.get("open"),
                "previousClose": prev,
                "volume": fi.get("lastVolume"),
                "fiftyTwoWeekHigh": fi.get("yearHigh"),
                "fiftyTwoWeekLow": fi.get("yearLow"),
                "marketCap": fi.get("marketCap"),
            }

    # .info is cached 10 minutes: the session and last-trade time come with the price instead (Yahoo's TSX quotes are
    # real time), falling back to .info's flag when the chart metadata can't tell
    state = q.get("state") or info.get("marketState", "")
    extended = _extended(state, info, q.get("time") or info.get("regularMarketTime"))

    held = [h for h in pf["holdings"] if h["symbol"] in (symbol, sym) or h["ticker"] == symbol]
    note = "Gold holding is priced from COMEX gold futures (GC=F), shown here in USD/oz." if symbol == "GOLD" else None
    stats = {k: info.get(k) for k in INFO_STATS if info.get(k) is not None}
    stats.update(q.get("day") or {})  # day range and volume as fresh as the price
    if cdr := df.attrs.get("cdr"):
        d0 = date.fromisoformat(cdr["from"])
        note = (f"Yahoo has this CDR's own prices only from {d0:%b} {d0.day}, {d0.year}. Before that, the chart, "
                f"performance and technicals use {cdr['under']}'s US share price × {cdr['ratio']:.4f} (the CDR/share "
                f"ratio then). CDRs are currency-hedged, so they follow the share's US-dollar return.")
    if u and price:
        try:
            u_price = u_q.get("price")
            if u_price and u_info.get("quoteType"):
                stats = cdr_stats(stats, u_info, float(price) / float(u_price))
                note = (note + " " if note else "") + (
                    f"Market cap, shares, P/E, beta and dividend yield are {u}'s; EPS, dividend and the 52-week "
                    f"range are {u}'s per share × {float(price) / float(u_price):.4f}, today's CDR/share price ratio.")
        except Exception:
            pass
    return {
        "symbol": symbol, "yahoo": sym,
        "name": "Gold (COMEX futures, USD/oz)" if symbol in ("GOLD", "GC=F")
                else info.get("longName") or info.get("shortName") or symbol,
        "shortName": info.get("shortName"),
        "quoteType": info.get("quoteType"), "exchange": info.get("fullExchangeName") or info.get("exchange"),
        "currency": info.get("currency"), "marketState": state,
        "time": q.get("time") or info.get("regularMarketTime"),
        "price": _clean(price), "prev": _clean(prev),
        "change": _clean(price - prev) if price is not None and prev else None,
        "changePct": _clean((price / prev - 1) * 100) if price is not None and prev else None,
        "extended": extended,
        "stats": stats,
        "profile": {k: info.get(k) for k in INFO_PROFILE if info.get(k) is not None},
        "technicals": technicals(df, sym in RATE_SYMBOLS) if len(df) else None,
        "position": held,
        "note": note,
    }


@app.get("/api/symbol-news")
def symbol_news(symbol: str):
    mid = _macro_id(symbol)
    if mid:
        from macro import I as MACRO_I
        spec = MACRO_I[mid]
        q_str = re.sub(r"\([^)]*\)", "", spec["label"]).strip()
        return {"items": cached(f"sn:m:{mid}", 600, lambda: _parse_feed(f'"{q_str}"', "", limit=12))}
    sym = resolve(symbol)

    def load():
        items = []
        if sym != "CA10Y":
            for n in (yf.Ticker(sym).news or [])[:12]:
                c = n.get("content", n)
                url = (c.get("canonicalUrl") or {}).get("url") or (c.get("clickThroughUrl") or {}).get("url")
                if c.get("title") and url:
                    items.append({"title": c["title"], "source": (c.get("provider") or {}).get("displayName", ""),
                                  "link": url, "published": c.get("pubDate"), "summary": c.get("summary")})
        if len(items) < 4:  # thin coverage (many TSX ETFs): fall back to a headline search
            info = cached(f"info:{sym}", 600, lambda: yf.Ticker(sym).info) if sym != "CA10Y" else {}
            name = info.get("shortName") or info.get("longName") or symbol
            query = '"Canada 10-year" bond yield' if sym == "CA10Y" else f'"{name.split(",")[0].title()}"'
            items += _parse_feed(query, "", limit=12)
        return items[:15]

    return {"items": cached(f"sn:{sym}", 600, load)}


@app.get("/api/search")
def search(q: str):
    q = q.strip()
    if not q:
        return {"results": []}
    ql = q.lower()

    def load():
        out, seen = [], set()
        qu = q.upper()
        if re.fullmatch(r"[A-Z]{2}[A-Z0-9]{9}[0-9]", qu):
            out.append({"symbol": qu, "name": f"Bond Quote · {qu}", "exchange": "ISIN", "type": "Bond", "href": f"/bond.html?isin={qu}"})
        try:
            from bond_quotes import CORP_ISSUERS, CORPORATE_ISINS, SOVEREIGN_RATINGS
            for cc, meta in SOVEREIGN_RATINGS.items():
                if ql == cc.lower() or ql in meta["name"].lower() or ql in meta["official"].lower():
                    out.append({"symbol": cc, "name": f"{meta['name']} government bonds", "exchange": f"{meta['sp']} · {meta['ccy']}", "type": "Sovereign", "href": f"/country.html?c={cc}"})
            for isin, tk in CORPORATE_ISINS:
                im = CORP_ISSUERS.get(tk, {})
                if ql == tk.lower() or ql in im.get("name", "").lower() or ql in isin.lower():
                    out.append({"symbol": isin, "name": f"{im.get('name', tk)} ({tk}) bond", "exchange": f"{im.get('sp', '')} · Corp", "type": "Corp Bond", "href": f"/bond.html?isin={isin}"})
                    if len([x for x in out if x.get("type") == "Corp Bond"]) >= 3:
                        break
        except Exception:
            pass
        for h in load_holdings():  # your holdings first
            if ql in h["ticker"].lower() or ql in h["name"].lower():
                if h["ticker"] not in seen:
                    seen.add(h["ticker"])
                    out.append({"symbol": h["symbol"] if h["symbol"] != "GOLD" else "GOLD", "name": h["name"],
                                "exchange": "Your holding", "type": h["type"], "held": True})
        if "canada" in ql or "10y" in ql.replace(" ", "") or "bond" in ql:
            out.append({"symbol": "CA10Y", "name": "Government of Canada 10-year yield", "exchange": "Bank of Canada", "type": "Yield"})
        from macro import I as MACRO_I
        m_hits = 0
        for mid, sp in MACRO_I.items():
            if sp.get("section") == "hidden":
                continue
            if ql in sp["label"].lower() or ql in sp.get("sub", "").lower() or ql == mid:
                out.append({"symbol": f"m:{mid}", "name": sp["label"], "exchange": sp.get("sub") or "Macro", "type": "Macro"})
                m_hits += 1
                if m_hits >= 5:
                    break
        try:
            for r in yf.Search(q, max_results=8, news_count=0).quotes:
                s = r.get("symbol")
                if s and s not in {o["symbol"] for o in out}:
                    out.append({"symbol": s, "name": r.get("longname") or r.get("shortname") or s,
                                "exchange": r.get("exchDisp", ""), "type": r.get("typeDisp") or r.get("quoteType", "")})
        except Exception:
            pass
        return out[:10]

    return {"results": cached(f"s:{ql}", 600, load)}


# ---------------------------------------------------------------- macro calendar
# FRED release name -> (label, time ET, importance, value key)
US_RELEASES = {
    "Employment Situation": ("Jobs report (NFP)", "8:30", "h", "us_nfp"),
    "Consumer Price Index": ("CPI", "8:30", "h", "us_cpi"),
    "Producer Price Index": ("PPI", "8:30", "h", "us_ppi"),
    "Gross Domestic Product": ("GDP", "8:30", "h", "us_gdp"),
    "Personal Income and Outlays": ("PCE inflation", "8:30", "h", "us_pce"),
    "Advance Monthly Sales for Retail and Food Services": ("Retail sales", "8:30", "h", "us_retail"),
    "Unemployment Insurance Weekly Claims Report": ("Jobless claims", "8:30", "m", "us_claims"),
    "Job Openings and Labor Turnover Survey": ("JOLTS job openings", "10:00", "m", "us_jolts"),
    "Surveys of Consumers": ("UMich sentiment", "10:00", "m", "us_umich"),
    "G.17 Industrial Production and Capacity Utilization": ("Industrial production", "9:15", "m", "us_indpro"),
    "New Residential Construction": ("Housing starts", "8:30", "m", "us_houst"),
}

# value key -> (FRED series, units, label formatter)
FRED_VALUES = {
    "us_nfp": ("PAYEMS", "chg", lambda v: f"{v:+,.0f}K"),
    "us_cpi": ("CPIAUCSL", "pc1", lambda v: f"{v:.1f}%"),
    "us_ppi": ("PPIFIS", "pc1", lambda v: f"{v:.1f}%"),
    "us_gdp": ("A191RL1Q225SBEA", "lin", lambda v: f"{v:.1f}%"),
    "us_pce": ("PCEPILFE", "pc1", lambda v: f"{v:.1f}%"),
    "us_retail": ("RSAFS", "pch", lambda v: f"{v:+.1f}%"),
    "us_claims": ("ICSA", "lin", lambda v: f"{v / 1000:,.0f}K"),
    "us_jolts": ("JTSJOL", "lin", lambda v: f"{v / 1000:.2f}M"),
    "us_umich": ("UMCSENT", "lin", lambda v: f"{v:.1f}"),
    "us_indpro": ("INDPRO", "pch", lambda v: f"{v:+.1f}%"),
    "us_houst": ("HOUST", "lin", lambda v: f"{v / 1000:.2f}M"),
    "us_rate": ("DFEDTARU", "lin", lambda v: f"{v:.2f}%"),
}


# what the value columns measure, shown as a small tag after the event name (keeps the numbers short)
VALUE_UNITS = {"us_cpi": "y/y", "us_ppi": "y/y", "us_gdp": "q/q ann.", "us_pce": "core y/y", "us_retail": "m/m",
               "us_indpro": "m/m", "us_houst": "ann. rate",
               "us_rate": "upper bound", "ca_cpi": "y/y", "ca_gdp": "m/m", "ca_unemp": "unemp. rate",
               "ca_rate": "overnight", "ca_trade": "C$ balance", "ca_permits": "m/m", "ca_mfg": "m/m",
               "ca_wholesale": "m/m", "ca_retail": "m/m", "m:ecb_dfr": "deposit rate", "m:boe_rate": "Bank Rate",
               "m:jp_call": "call rate, mo. avg"}


def _fred(path: str, **params) -> dict:
    params.update(api_key=FRED_KEY, file_type="json")
    r = requests.get(f"https://api.stlouisfed.org/fred/{path}", params=params, timeout=20)
    r.raise_for_status()
    return r.json()


def _fred_last_two(key: str) -> tuple[str, str] | None:
    series, units, fmt = FRED_VALUES[key]
    daily = key == "us_rate"  # a daily policy-rate series: prior = the rate before the last change
    obs = _fred("series/observations", series_id=series, units=units, sort_order="desc",
                limit=800 if daily else 6)["observations"]
    obs = [o for o in obs if o["value"] not in (".", "")]
    vals = [float(o["value"]) for o in obs]
    if len(vals) < 2:
        return None
    prior = next((v for v in vals[1:] if v != vals[0]), vals[1]) if daily else vals[1]
    # realtime_start = the day the latest value was published (for monthly data, the release day); a daily policy
    # rate updates every day, so it can't say when the decision was
    if daily:  # the day the latest rate is for: a change shows from the day after the decision
        return fmt(vals[0]), fmt(prior), None, obs[0]["date"]
    return fmt(vals[0]), fmt(prior), obs[0].get("realtime_start")


# Statistics Canada series behind each Canadian release (WDS vectors, seasonally adjusted, The Daily's headline)
STATCAN_VECTORS = {
    "ca_unemp": 2062815, "ca_cpi": 41690973, "ca_gdp": 65201210,
    "ca_trade": 87008984,        # merchandise trade balance, balance-of-payments basis, C$ millions (table 12-10-0011)
    "ca_permits": 1675119645,    # building permits, total value (34-10-0292)
    "ca_mfg": 800450,            # manufacturing sales (16-10-0047)
    "ca_wholesale": 1545665354,  # wholesale sales excluding petroleum and oilseed and grain, the headline (20-10-0074)
    "ca_retail": 1446859483,     # retail sales (20-10-0056)
}


def _statcan_last_two(key: str) -> tuple[str, str] | None:
    n = {"ca_unemp": 2, "ca_cpi": 14, "ca_trade": 2}.get(key, 3)
    r = requests.post("https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods",
                      json=[{"vectorId": STATCAN_VECTORS[key], "latestN": n}], timeout=20).json()
    pts = r[0]["object"]["vectorDataPoint"]
    v = [p["value"] for p in pts]
    released = (pts[-1].get("releaseTime") or "")[:10] or None  # when the latest value was published
    if key == "ca_unemp":
        return f"{v[-1]:.1f}%", f"{v[-2]:.1f}%", released
    if key == "ca_cpi":  # index -> year over year
        return f"{(v[-1] / v[-13] - 1) * 100:.1f}%", f"{(v[-2] / v[-14] - 1) * 100:.1f}%", released
    if key == "ca_trade":  # C$ millions -> billions, the way the consensus is quoted ("4.9B")
        return f"{v[-1] / 1000:.1f}B", f"{v[-2] / 1000:.1f}B", released

    def mom(a, b):  # % month over month; round first so a tiny dip reads "+0.0%", not "-0.0%"
        return f"{round((a / b - 1) * 100, 1) + 0.0:+.1f}%"
    return mom(v[-1], v[-2]), mom(v[-2], v[-3]), released


def _boc_rate() -> tuple[str, str] | None:
    obs = requests.get("https://www.bankofcanada.ca/valet/observations/V39079/json?recent=60", timeout=15).json()
    obs = obs["observations"]
    vals = [float(o["V39079"]["v"]) for o in obs]
    prior = next((x for x in vals[1:] if x != vals[0]), vals[0])
    # newest first; the new target shows from the day after the announcement (Oct 28 2026's hike: Oct 29)
    return f"{vals[0]:.2f}%", f"{prior:.2f}%", None, obs[0]["d"]


def _macro_last_two(mid: str) -> tuple[str, str] | None:
    """Latest value and the one before it (for policy rates: the rate before the last change) from the macro catalogue."""
    s = macro_series(mid).dropna()
    if len(s) < 2:
        return None
    vals = list(s.values[::-1][:800])
    prior = next((v for v in vals[1:] if v != vals[0]), vals[1])
    return f"{vals[0]:.2f}%", f"{prior:.2f}%", None, s.index[-1].date().isoformat()


# Euro-area, UK and Japanese data come from a free weekly feed (this week only); central-bank decisions are in
# calendar_manual.json, so the feed's own copies of those are skipped.
FEED_URL = "https://nfs.faireconomy.media/ff_calendar_thisweek.json"
FEED_COUNTRY = {"EUR": "EU", "GBP": "UK", "JPY": "JP"}
FEED_SKIP = re.compile(r"Refinancing Rate|Deposit Facility|Bank Rate|Policy Rate|Monetary Policy|Press Conference|"
                       r"Rate Statement|MPC .*Vote|Outlook Report|Bank Holiday", re.I)


FEED_FILE = ROOT / "feed_cache.json"  # last good copy: the feed rate-limits repeat requests (HTTP 429)


def _feed_data() -> list[dict]:
    saved = None
    try:
        saved = json.loads(FEED_FILE.read_text(encoding="utf-8"))
        if time.time() - saved["fetched"] < 3600:
            return saved["data"]
    except Exception:
        pass
    try:
        r = requests.get(FEED_URL, headers={"User-Agent": "Mozilla/5.0"}, timeout=20)
        r.raise_for_status()
        fresh_data = r.json()
        # Keep the last 14 days of prior feed items so Sunday's weekly rollover doesn't wipe out
        # Thursday/Friday consensus estimates still shown in "Just released".
        cutoff = (date.today() - timedelta(days=14)).isoformat()
        merged: dict[tuple[str, str, str], dict] = {}
        for item in (saved.get("data", []) if saved else []):
            if str(item.get("date", ""))[:10] >= cutoff:
                merged[(item.get("country", ""), item.get("date", ""), item.get("title", ""))] = item
        for item in fresh_data:
            merged[(item.get("country", ""), item.get("date", ""), item.get("title", ""))] = item
        data = list(merged.values())
        FEED_FILE.write_text(json.dumps({"fetched": time.time(), "data": data}), encoding="utf-8")
        return data
    except Exception:
        if saved:  # stale but still this week's schedule
            return saved["data"]
        raise


def _feed_events() -> list[dict]:
    from zoneinfo import ZoneInfo
    data = _feed_data()
    out = []
    for e in data:
        country = FEED_COUNTRY.get(e.get("country"))
        imp = {"High": "h", "Medium": "m"}.get(e.get("impact"))
        title = e.get("title", "")
        if not country or not imp or FEED_SKIP.search(title) or ("Speaks" in title and imp != "h"):
            continue
        t = datetime.fromisoformat(e["date"]).astimezone(ZoneInfo("America/Toronto"))
        out.append({"date": t.date().isoformat(), "country": country, "time": f"{t.hour}:{t.minute:02d}", "name": title,
                    "importance": imp, "last": e.get("previous") or None, "prior": None,
                    "forecast": e.get("forecast") or None, "feed": True, "key": _feed_key(country, title)})
    return out


# Consensus for US and Canadian releases, from the same weekly feed (this week only). key -> (feed currency, headline
# title as a regex or None, +1 if a higher print is good news / -1 if bad / 0 neither, [(label, extra title regex)]).
# The headline's units must match our own print (so it can be compared); the extras are shown as they are.
CONSENSUS = {
    "us_nfp": ("USD", r"Non-Farm Employment Change", 1,
               [("unemp.", r"Unemployment Rate"), ("wages m/m", r"Average Hourly Earnings m/m")]),
    "us_claims": ("USD", r"Unemployment Claims", -1, []),
    "us_jolts": ("USD", r"JOLTS Job Openings", 1, []),
    "ca_unemp": ("CAD", r"Unemployment Rate", -1, [("jobs", r"Employment Change")]),
    "us_cpi": ("USD", r"CPI y/y", 0, [("m/m", r"CPI m/m"), ("core m/m", r"Core CPI m/m"), ("core y/y", r"Core CPI y/y")]),
    "us_ppi": ("USD", r"PPI y/y", 0, [("m/m", r"PPI m/m"), ("core m/m", r"Core PPI m/m")]),
    "us_pce": ("USD", r"Core PCE Price Index y/y", 0, [("core m/m", r"Core PCE Price Index m/m")]),
    "us_gdp": ("USD", r"(Advance |Prelim |Final )?GDP q/q", 1, [("price index", r"(Advance |Prelim |Final )?GDP Price Index q/q")]),
    "us_retail": ("USD", r"Retail Sales m/m", 1, [("core m/m", r"Core Retail Sales m/m")]),
    "us_umich": ("USD", r"(Prelim |Revised )?UoM Consumer Sentiment", 1, [("infl. exp.", r"(Prelim |Revised )?UoM Inflation Expectations")]),
    "us_indpro": ("USD", r"Industrial Production m/m", 1, []),
    "us_houst": ("USD", r"Housing Starts", 1, [("permits", r"Building Permits")]),
    "us_rate": ("USD", r"Federal Funds Rate", 0, []),
    "ca_cpi": ("CAD", None, 0, [("m/m", r"CPI m/m"), ("median y/y", r"Median CPI y/y"), ("trim y/y", r"Trimmed CPI y/y")]),
    "ca_gdp": ("CAD", r"GDP m/m", 1, []),
    "ca_rate": ("CAD", r"Overnight Rate", 0, []),
    "ca_trade": ("CAD", r"Trade Balance", 1, []),
    "ca_permits": ("CAD", r"Building Permits m/m", 1, []),
    "ca_mfg": ("CAD", r"Manufacturing Sales m/m", 1, []),
    "ca_wholesale": ("CAD", r"Wholesale Sales m/m", 1, []),
    "ca_retail": ("CAD", r"Retail Sales m/m", 1, [("core m/m", r"Core Retail Sales m/m")]),
}

# calendar_manual.json's Canadian lines -> their series, by name, so a new month's line needs no "key"
CA_NAME_KEYS = [(r"Labour Force Survey", "ca_unemp"), (r"CPI\b", "ca_cpi"), (r"GDP by industry", "ca_gdp"),
                (r"Merchandise trade", "ca_trade"), (r"Building permits", "ca_permits"),
                (r"Manufacturing sales", "ca_mfg"), (r"Wholesale trade", "ca_wholesale"), (r"Retail trade", "ca_retail")]


def _ca_key(name: str) -> str | None:
    return next((k for p, k in CA_NAME_KEYS if re.match(p, name, re.I)), None)


def _num(s) -> float | None:
    m = re.fullmatch(r"\s*([+-]?\d+(?:\.\d+)?)\s*([KMB%]?)\s*", str(s or ""))
    return float(m[1]) * {"K": 1e3, "M": 1e6, "B": 1e9}.get(m[2], 1) if m else None


def _add_consensus(events: list[dict]) -> None:
    """Attach the feed's forecast (and the report's other consensus numbers) to our US/Canadian jobs events."""
    try:
        feed = _feed_data()
    except Exception:
        return
    from zoneinfo import ZoneInfo
    by: dict[tuple[str, str], list[tuple[str, str]]] = {}  # (currency, ET date) -> [(title, forecast)]
    for f in feed:
        if f.get("country") in ("USD", "CAD") and f.get("forecast"):
            d = datetime.fromisoformat(f["date"]).astimezone(ZoneInfo("America/New_York")).date().isoformat()
            by.setdefault((f["country"], d), []).append((f.get("title", ""), f["forecast"]))

    def find(cur, day, pattern):
        return next((fc for t, fc in by.get((cur, day), []) if re.fullmatch(pattern, t)), None) if pattern else None

    for e in events:
        c = CONSENSUS.get(e.get("key") or "")
        if not c or e.get("feed"):
            continue
        cur, title, good, extras = c
        fc = find(cur, e["date"], title)
        more = [f"{label} {v}" for label, t in extras if (v := find(cur, e["date"], t))]
        if more:
            e["forecastMore"] = " · ".join(more)
        if not fc:
            continue
        e["forecast"] = fc
        a, f = _num(e.get("actual")), _num(fc)
        if a is not None and f is not None:  # how the print came in vs consensus, and whether that's good news
            e["vsFcst"] = "inline" if a == f else ("above" if a > f else "below")
            e["good"] = None if a == f or not good else (a > f) == (good > 0)


def _values(key: str | None):
    if not key:
        return None
    try:
        if key.startswith("m:"):
            return _macro_last_two(key[2:])
        if key.startswith("us_"):
            return _fred_last_two(key) if FRED_KEY else None
        if key == "ca_rate":
            return _boc_rate()
        return _statcan_last_two(key)
    except Exception:
        return None


def build_calendar() -> dict:
    today = date.today()
    start, end = today - timedelta(days=3), today + timedelta(days=30)
    events, notes = [], []

    if FRED_KEY:
        try:
            data = _fred("releases/dates", realtime_start=start.isoformat(), realtime_end=end.isoformat(),
                         include_release_dates_with_no_data="true", sort_order="asc", limit=1000)
            for d in data.get("release_dates", []):
                meta = US_RELEASES.get(d["release_name"])
                if meta:
                    label, t, imp, key = meta
                    events.append({"date": d["date"], "country": "US", "time": t, "name": label,
                                   "importance": imp, "key": key})
        except Exception as exc:
            notes.append(f"FRED calendar unavailable: {exc}")
    else:
        notes.append("Add FRED_API_KEY to .env to see US releases.")

    manual = json.loads((ROOT / "calendar_manual.json").read_text(encoding="utf-8"))["events"]
    for e in manual:
        if e["country"] == "CA" and not e.get("key") and (k := _ca_key(e["name"])):
            e["key"] = k
    events += [e for e in manual if start.isoformat() <= e["date"] <= end.isoformat()]
    try:
        events += [e for e in _feed_events() if start.isoformat() <= e["date"] <= end.isoformat()]
    except Exception:
        notes.append("Euro-area, UK and Japanese data releases are unavailable right now.")

    # de-duplicate (weekly claims etc. can repeat) and sort
    seen, unique = set(), []
    for e in sorted(events, key=lambda e: (e["date"], e["time"].zfill(5), e["country"])):
        k = (e["date"], e["country"], e["name"])
        if k not in seen:
            seen.add(k)
            unique.append(e)

    keys = {e.get("key") for e in unique if e.get("key")}
    with ThreadPoolExecutor(max_workers=8) as pool:
        # a source that fails this time keeps its last good numbers (up to 3 days) instead of blanking its releases
        values = dict(zip(keys, pool.map(lambda k: keep_good(f"vals:{k}", _values(k), 3 * 86400), keys)))
    for e in unique:
        if e.get("feed"):  # the feed carries its own previous print and consensus
            continue
        v = values.get(e.get("key"))
        e["last"], e["prior"], e["released"], e["asof"] = (tuple(v) + (None,))[:4] if v else (None, None, None, None)
        e["unit"] = VALUE_UNITS.get(e.get("key"))

    # Actual and previous for each event. The sources give the latest print and the one before it. A print is this
    # event's actual when the source says it was published on the event's day; for series that can't say (policy
    # rates), when the event has passed and the data was fetched at least an hour later. Only the newest release of
    # each series gets the print. Otherwise the latest print is the previous one. The weekly feed has no actuals.
    now = datetime.now(timezone.utc)
    claimed = set()
    for e in reversed(unique):
        if e.get("feed"):
            e["actual"], e["prev"] = None, e.get("last")
            continue
        key, at = e.get("key"), _et_dt(e["date"], e["time"])
        if e.get("released"):
            out = e["released"] >= e["date"]
        elif e.get("asof"):  # a policy rate: yesterday's rate an hour after a decision is not its result
            out = e["asof"] > e["date"]
        else:
            out = e.get("last") is not None and now >= at + timedelta(hours=1)
        out = out and at <= now + timedelta(minutes=1) and key not in claimed and e.get("last") is not None
        if out and key:
            claimed.add(key)
        e["actual"], e["prev"] = (e["last"], e["prior"]) if out else (None, e.get("last"))
    _add_consensus(unique)
    return {"events": unique, "notes": notes, "hasFred": bool(FRED_KEY),
            "asOf": now.isoformat()}


@app.get("/api/calendar")
def calendar():
    v, stale = saved("calendar", 1800, build_calendar)
    return {**v, "stale": stale}


# ---------------------------------------------------------------- news
REGIONS = {
    "Canada": '"S&P/TSX" OR "Bank of Canada" OR "Canadian economy" OR "Canadian dollar"',
    "US": '"Wall Street" OR "S&P 500" OR "Federal Reserve" OR "Treasury yields"',
    "Europe": '"European stocks" OR "European Central Bank" OR "STOXX 600" OR "Bank of England" OR "FTSE 100" OR DAX',
    "LATAM": '"Brazilian real" OR Bovespa OR "Mexican peso" OR "Banxico" OR "Argentina economy" OR "Latin American markets"',
    "China": '"Chinese yuan" OR "China\'s economy" OR "Hang Seng" OR PBOC OR "Chinese stocks" OR "Shanghai Composite"',
    "Japan": 'Nikkei OR "Bank of Japan" OR "Japanese yen" OR "Japan\'s economy"',
    "Other": 'OPEC OR "oil prices" OR "gold prices" OR "emerging markets" OR Sensex',
}
EXCLUDE = " -obituary -cricket"
_TAG = re.compile(r"<[^>]+>")


def _parse_feed(query: str, region: str, limit: int = 15) -> list[dict]:
    url = (f"https://news.google.com/rss/search?q={quote_plus(query + EXCLUDE + ' when:2d')}"
           "&hl=en-CA&gl=CA&ceid=CA:en")
    items = []
    for e in feeds.parse(url).entries[:limit]:
        source = e.get("source", {}).get("title", "")
        title = e.title.rsplit(" - ", 1)[0] if source and e.title.endswith(source) else e.title
        published = datetime(*e.published_parsed[:6], tzinfo=timezone.utc) if e.get("published_parsed") else None
        items.append({"region": region, "title": html.unescape(title), "source": source,
                      "link": e.link, "published": published.isoformat() if published else None})
    return items


def build_news() -> list[dict]:
    # "news" in holdings.json = the phrase to search for (ETFs without one are skipped)
    terms = {h["ticker"]: h["news"] for h in load_holdings() if h.get("news")}
    jobs = [(q, r) for r, q in REGIONS.items()]
    if terms:
        jobs.append((" OR ".join(f'"{t}"' for t in sorted(set(terms.values()))), "My holdings"))
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = pool.map(lambda j: _parse_feed(*j), jobs)
    items, seen = [], set()
    for i in (i for batch in results for i in batch):
        if i["title"] not in seen:  # the same story can match several regions
            seen.add(i["title"])
            items.append(i)
    for i in items:  # tag stories that mention a holding
        text = i["title"].lower()
        i["tickers"] = sorted({t for t, term in terms.items() if term.lower() in text})
        if i["tickers"] and i["region"] != "My holdings":
            i["alsoMine"] = True
    items.sort(key=lambda i: i["published"] or "", reverse=True)
    return items


@app.get("/api/news")
def news():
    items, stale = saved("news", 300, build_news)
    return {"items": items, "regions": [*REGIONS, "My holdings"], "stale": stale}


# ---------------------------------------------------------------- just released (Home): recent prints + earnings
# Official pages for each series (where the release itself is published) and, per release, a news search that
# finds the first headline about it. A headline only counts if it mentions one of the match words.
OFFICIAL = {
    "us_nfp": ("BLS", "https://www.bls.gov/news.release/empsit.nr0.htm"),
    "us_cpi": ("BLS", "https://www.bls.gov/news.release/cpi.nr0.htm"),
    "us_ppi": ("BLS", "https://www.bls.gov/news.release/ppi.nr0.htm"),
    "us_jolts": ("BLS", "https://www.bls.gov/news.release/jolts.nr0.htm"),
    "us_gdp": ("BEA", "https://www.bea.gov/data/gdp/gross-domestic-product"),
    "us_pce": ("BEA", "https://www.bea.gov/data/personal-consumption-expenditures-price-index"),
    "us_retail": ("Census", "https://www.census.gov/retail/index.html"),
    "us_houst": ("Census", "https://www.census.gov/construction/nrc/current/index.html"),
    "us_claims": ("Labor Dept.", "https://www.dol.gov/ui/data.pdf"),
    "us_umich": ("U. Michigan", "https://www.sca.isr.umich.edu/"),
    "us_indpro": ("Federal Reserve", "https://www.federalreserve.gov/releases/g17/current/"),
    "us_rate": ("Federal Reserve", "https://www.federalreserve.gov/newsevents/pressreleases.htm"),
    "ca_rate": ("Bank of Canada", "https://www.bankofcanada.ca/core-functions/monetary-policy/key-interest-rate/"),
    "m:ecb_dfr": ("ECB", "https://www.ecb.europa.eu/press/pr/html/index.en.html"),
    "m:boe_rate": ("Bank of England", "https://www.bankofengland.co.uk/monetary-policy-summary-and-minutes/monetary-policy-summary-and-minutes"),
    "m:jp_call": ("Bank of Japan", "https://www.boj.or.jp/en/mopo/mpmdeci/index.htm"),
}
STATCAN_DAILY = ("Statistics Canada", "https://www150.statcan.gc.ca/n1/dai-quo/index-eng.htm")
FEED_OFFICIAL = {"EU": ("Eurostat", "https://ec.europa.eu/eurostat/web/euro-indicators"),
                 "UK": ("ONS", "https://www.ons.gov.uk/releasecalendar")}
NEWS_QUERY = {  # key -> (search, words a matching headline must contain one of)
    "us_nfp": ('"jobs report" OR payrolls OR nonfarm', ("job", "payroll", "nonfarm", "employ", "hiring")),
    "us_cpi": ('"consumer price index" OR "consumer prices" OR CPI inflation', ("cpi", "inflation", "consumer price")),
    "us_ppi": ('"producer price index" OR "producer prices"', ("ppi", "producer price", "wholesale price")),
    "us_gdp": ('US GDP economy grew', ("gdp", "economy", "growth")),
    "us_pce": ('PCE inflation', ("pce", "inflation")),
    "us_retail": ('US "retail sales"', ("retail",)),
    "us_claims": ('"jobless claims"', ("claims",)),
    "us_jolts": ('JOLTS OR "job openings"', ("openings", "jolts")),
    "us_umich": ('"consumer sentiment" Michigan', ("sentiment",)),
    "us_indpro": ('"industrial production"', ("industrial", "factory", "manufacturing output")),
    "us_houst": ('"housing starts"', ("housing", "home construction", "homebuilding")),
    "us_rate": ('Fed "interest rate" decision', ("fed", "rate")),
    "ca_unemp": ('Canada jobs unemployment "Statistics Canada"', ("job", "unemploy", "employ")),
    "ca_cpi": ('Canada inflation CPI', ("inflation", "cpi", "consumer price")),
    "ca_gdp": ('Canada GDP economy', ("gdp", "economy")),
    "ca_rate": ('"Bank of Canada" rate', ("bank of canada",)),
    "m:ecb_dfr": ('ECB "interest rates"', ("ecb",)),
    "m:boe_rate": ('"Bank of England" rates', ("bank of england", "boe")),
    "m:jp_call": ('"Bank of Japan" rates', ("bank of japan", "boj")),
}
COUNTRY_WORD = {"US": "US", "CA": "Canada", "EU": "euro zone", "UK": "UK", "JP": "Japan"}
NAME_NOISE = {"y/y", "m/m", "q/q", "flash", "prelim", "final", "estimate", "s.a.", "nsa", "change", "rate", "index",
              "the", "of", "and", "(nov)", "(dec)", "(oct)"}


def _et_dt(d: str, t: str) -> datetime:
    from zoneinfo import ZoneInfo
    hh, mm = (int(x) for x in (t or "0:00").split(":")) if ":" in (t or "") else (0, 0)
    return datetime.fromisoformat(d).replace(hour=hh, minute=mm, tzinfo=ZoneInfo("America/Toronto"))


# previews and quote pages, not stories about the result
NOT_RESULT = re.compile(r"to be released|ahead of|what to expect|preview|expected to|will report|set to report|"
                        r"stock price|quote & history|price, news|options chain", re.I)


RESULT_WORDS = ("earning", "result", "profit", "quarter", "q1", "q2", "q3", "q4", "revenue", "sales", "beat", "miss",
                "eps", "guidance", "outlook", "forecast", "income")


def _headline(query: str, words, after: datetime, need=None) -> dict | None:
    """First story about the release: mentions a match word (and one of `need`, if given) and was published after
    it came out."""
    try:
        for i in _parse_feed(query, "", limit=12):
            t = i["title"].lower()
            if (any(w in t for w in words) and (not need or any(w in t for w in need))
                    and not NOT_RESULT.search(i["title"]) and i["published"]
                    and datetime.fromisoformat(i["published"]) >= after):
                return {k: i[k] for k in ("title", "source", "link", "published")}
    except Exception:
        pass
    return None


def _release_news(e: dict, at: datetime) -> dict | None:
    q = NEWS_QUERY.get(e.get("key") or "")
    if q:
        return _headline(q[0], q[1], at)
    base = re.sub(r"\s*\(.*?\)", "", e["name"])
    words = [w for w in base.lower().split() if w not in NAME_NOISE and len(w) > 2]
    return _headline(f'{COUNTRY_WORD.get(e["country"], "")} "{base}"', words, at) if words else None


_MOVE_HEDGE = re.compile(r"\b(expect\w*|could|may|might|likely|poised|seen|set to|bets?|economists?|preview|ahead|will|what to|why|how)\b", re.I)
_MOVES = [("hike", r"\b(hikes?|raises?|increases?|lifts?|ups)\b"), ("cut", r"\b(cuts?|lowers?|reduces?|trims?|slashes)\b"),
          ("hold", r"\b(holds?|keeps?|leaves?|maintains?|pauses?|steady|unchanged)\b")]


def _rate_move(title: str | None) -> str | None:
    """'hike', 'cut' or 'hold' from a headline reporting a rate decision ("Bank of Canada hikes rates, says ..."),
    None for previews and anything unclear. Fills the gap until the official series has the new rate the next day."""
    # about a rate: says "rate", or the move goes to a percentage ("Bank of Canada Hikes to 2.75%"). "As expected"
    # reports the result ("Fed raises rates by 25 basis points, as expected"); a preview hedges otherwise.
    if title:
        title = re.sub(r"\b(as|was|were|in line with)( widely)? expect\w*", "", title, flags=re.I)
    if not title or _MOVE_HEDGE.search(title) or not re.search(r"\brates?\b|\bto \d[\d.]*\s?[¼½¾]?\s?(%|per ?cent)", title, re.I):
        return None
    found = [m for m, rx in _MOVES if re.search(rx, title, re.I)]
    return found[0] if len(found) == 1 else None


_FRAC = {"¼": .25, "½": .5, "¾": .75}
_NUM = r"(\d{1,2}(?:\.\d{1,3})?)\s?([¼½¾])?"
_PCT = r"\s?(?:%|per ?cent|percent)"
_RANGE_RX = re.compile(_NUM + r"\s?%?\s?(?:-|–|to)\s?" + _NUM + _PCT, re.I)         # "3.75%-4%", "2.5% to 2.75%"
_TO_RX = re.compile(r"\b(?:to|at|hits?|of)\s" + _NUM + _PCT, re.I)                  # "raises key rate to 2.75%"
# "25 basis points", "50-basis-point", "25bps", "a quarter point", "quarter-percentage-point", "half a percentage point"
_BP_RX = re.compile(r"\b(25|50|75|100)[- ]?(?:basis[- ]points?|bps?)\b"
                    r"|\b(quarter|half)(?:[- ]of)?(?: an?)?[- ](?:percentage[- ])?point", re.I)
# which bank a headline is about: it must name the decision's bank and no other (the Fed's search also finds
# "Bank of Canada holds rate" headlines, which would otherwise count as a Fed hold)
_BANK_RX = {
    "us_rate": r"\b(fed|federal reserve|fomc|powell|warsh)\b",
    "ca_rate": r"\b(bank of canada|boc)\b",
    "m:ecb_dfr": r"\b(ecb|european central bank|lagarde)\b",
    "m:boe_rate": r"\b(bank of england|boe|bailey)\b",
    "m:jp_call": r"\b(bank of japan|boj|ueda)\b",
}
# what a decision's headline calls each bank, for the "<bank> raises rates" searches
_BANK_SEARCH = {"us_rate": "Fed", "ca_rate": '"Bank of Canada"', "m:ecb_dfr": "ECB", "m:boe_rate": '"Bank of England"',
                "m:jp_call": '"Bank of Japan"'}


def _headline_rate(title: str, prev: float, key: str | None = None) -> float | None:
    """The new policy rate a decision headline reports: "... raises key interest rate to 2.75%", a range's upper bound
    ("Fed cuts rates to 3.75%-4%"), or the previous rate moved by "25 basis points" / "a quarter point" in the
    headline's direction. A hold is the number it gives when that's close to the previous rate (the BoJ's previous is
    the call rate's monthly average, 1.23% against a 1.25% target), else the previous rate. The Fed is a range, so a
    lone number ("to 4.25%", AP's "to about 4.1%": lower bound or effective rate?) doesn't count for it.
    None for previews and anything unclear."""
    move = _rate_move(title)
    if move is None:
        return None
    if key in _BANK_RX and (not re.search(_BANK_RX[key], title, re.I)
                            or any(re.search(rx, title, re.I) for k, rx in _BANK_RX.items() if k != key)):
        return None
    num = lambda n, f: float(n) + _FRAC.get(f or "", 0)  # noqa: E731
    # a previous "rate" that's an average (BoJ call rate 1.23%) can't anchor a step or a hold: only stated numbers count
    clean = abs(prev * 20 - round(prev * 20)) < 1e-6
    # the ECB sets three rates and we track the deposit rate: its refinancing and lending rates are other numbers
    if key == "m:ecb_dfr" and re.search(r"refinanc|\brefi\b|marginal lending|lending (facility|rate)", title, re.I):
        return None
    bp = _BP_RX.search(title)
    step = (int(bp.group(1)) if bp.group(1) else 25 if bp.group(2).lower() == "quarter" else 50) / 100 if bp else None
    if m := _RANGE_RX.search(title):
        v = num(m.group(3), m.group(4))
    elif key != "us_rate" and (m := _TO_RX.search(title)):
        v = num(m.group(1), m.group(2))
    elif move == "hold" and clean:
        v = prev
    elif step and clean:
        v = prev + (step if move == "hike" else -step)
    else:
        return None
    if move == "hold":
        v = v if abs(v - prev) <= 0.15 else None
        return None if v is None else round(v, 2)
    # the number must agree with the headline's direction and step, and be a plausible move from the previous rate
    ok = {"hike": v > prev, "cut": v < prev}[move] and abs(v - prev) <= 1.0 and (not step or abs(abs(v - prev) - step) < 0.13)
    return round(v, 2) if ok else None


def _rate_from_news(e: dict, at: datetime) -> tuple[str, int] | None:
    """A rate decision's new rate on the day, before the official series has it (the day after): the value most of
    today's headlines report, when at least two agree and under a third say something else (BoC, Dec 9 2026:
    a dozen outlets with "to 2.75%" within 20 minutes of the 9:45 announcement). Returns ("2.75%", headline count)."""
    prev = _num(e.get("prev"))
    if prev is None:
        return None
    q = NEWS_QUERY.get(e.get("key") or "")
    query, words = q if q else (f'"{re.sub(r" rate decision$", "", e["name"], flags=re.I)}" rate',
                                (re.sub(r" rate decision$", "", e["name"], flags=re.I).lower(),))
    votes, seen = [], set()
    # an approximate time (the BoJ's announcement has no fixed hour) may be after the first reports of it
    start = at - timedelta(hours=2) if "approx" in e["name"].lower() else at
    # the release's own search finds stories about the decision, often without the number (the Fed, Dec 9 2026: 6
    # headlines, none with one); "Fed raises rates" and the like find the ones that report it ("to 4%-4.25%",
    # "by a quarter point"). Each headline must still name this bank and no other (_BANK_RX).
    queries = [query] + ([f"{_BANK_SEARCH[e['key']]} {v} rates" for v in ("raises", "cuts", "holds")]
                         if e.get("key") in _BANK_SEARCH else [])
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            feeds = list(pool.map(lambda q: _parse_feed(q, "", limit=40), queries))
        for i in (i for f in feeds for i in f):
            if not i["published"] or i["title"] in seen or not any(w in i["title"].lower() for w in words) \
                    and e.get("key") not in _BANK_RX:
                continue
            seen.add(i["title"])
            if not start <= datetime.fromisoformat(i["published"]) <= at + timedelta(hours=18):
                continue
            if (v := _headline_rate(i["title"], prev, e.get("key"))) is not None:
                votes.append(v)
    except Exception:
        return None
    if not votes:
        return None
    v, n = Counter(votes).most_common(1)[0]
    return (f"{v:.2f}%", n) if n >= 2 and n * 3 > len(votes) * 2 else None


def build_released_data() -> list[dict]:
    """Data releases and rate decisions from the last 3 days whose time has passed (high and medium impact), with the
    calendar's actual/previous (actual is empty until the source has the new print, and for the weekly feed)."""
    cal = fresh("calendar", 1800, build_calendar)  # current actual/previous, not a saved copy
    now = datetime.now(timezone.utc)
    start = (date.today() - timedelta(days=3)).isoformat()
    out = []
    for e in reversed(cal["events"]):
        if e["importance"] == "l" or e["date"] < start:
            continue
        at = _et_dt(e["date"], e["time"])
        if at > now:
            continue
        key = e.get("key")
        src = OFFICIAL.get(key or "") or (STATCAN_DAILY if e["country"] == "CA" else None) \
            or (FEED_OFFICIAL.get(e["country"]) if e.get("feed") else None)
        out.append({"kind": "data", "key": key if key in RELEASE_SERIES or key in FEED_KEYS or (key or "").startswith("m:") else None,
                    "date": e["date"], "time": e["time"], "at": at.isoformat(), "country": e["country"],
                    "name": e["name"], "importance": e["importance"], "unit": e.get("unit"),
                    "actual": e.get("actual"), "prev": e.get("prev"),
                    "forecast": e.get("forecast"), "feed": bool(e.get("feed")),
                    "forecastMore": e.get("forecastMore"), "vsFcst": e.get("vsFcst"), "good": e.get("good"),
                    "source": {"label": src[0], "url": src[1]} if src else None, "_e": e})
    with ThreadPoolExecutor(max_workers=8) as pool:
        for r, news in zip(out, pool.map(lambda r: _release_news(r["_e"], datetime.fromisoformat(r["at"])), out)):
            r["news"] = news
            del r["_e"]
        policy = [r for r in out if r["actual"] is None and (r["key"] in ("ca_rate", "us_rate") or (r["key"] or "").startswith("m:"))]
        for r, got in zip(policy, pool.map(lambda r: _rate_from_news(r, datetime.fromisoformat(r["at"])), policy)):
            r["move"] = _rate_move((r["news"] or {}).get("title"))
            if got:  # the new rate from today's headlines, until the official series has it tomorrow
                r["actual"], r["actualFrom"] = got[0], f"{got[1]} news headlines"
                a, p, f = _num(got[0]), _num(r["prev"]), _num(r.get("forecast"))
                r["move"] = "hike" if a > p else "cut" if a < p else "hold"
                if f is not None:
                    r["vsFcst"] = "inline" if a == f else ("above" if a > f else "below")
    return out


def _report_time(ts) -> str:
    """Before the open / after the close, from the report timestamp (ET)."""
    from zoneinfo import ZoneInfo
    t = pd.Timestamp(ts).tz_convert(ZoneInfo("America/Toronto"))
    return "Before open" if t.hour * 60 + t.minute < 570 else "After close" if t.hour >= 16 else "During session"


def build_released_earnings() -> list[dict]:
    """Earnings reported in the last 3 days: US companies from Yahoo's earnings calendar (one request; your stocks,
    the watch list, or $20B+ market cap), Canadian watch-list names one by one (Yahoo's calendar is US-only)."""
    from home import WATCH, _earnings_symbol
    from zoneinfo import ZoneInfo
    et = ZoneInfo("America/Toronto")
    start = date.today() - timedelta(days=3)
    held = {_earnings_symbol(h["symbol"]) for h in load_holdings() if h.get("type") == "Stocks"}
    names = dict(WATCH) | {_earnings_symbol(h["symbol"]): h["name"] for h in load_holdings() if h.get("type") == "Stocks"}
    out = []

    def row(sym, name, ts, est, eps, country):
        if eps is None or (isinstance(eps, float) and math.isnan(eps)):
            return
        d = pd.Timestamp(ts).tz_convert(et)
        if d.date() < start or d > pd.Timestamp.now(tz=et):
            return
        est = None if est is None or (isinstance(est, float) and math.isnan(est)) else float(est)
        out.append({"kind": "earn", "symbol": sym, "name": name, "country": country, "date": d.date().isoformat(),
                    "at": d.isoformat(), "when": _report_time(ts), "eps": float(eps), "est": est,
                    "surprise": None if est is None or not est else (float(eps) - est) / abs(est) * 100,
                    "held": sym in held})

    try:
        cal = yf.Calendars().get_earnings_calendar(market_cap=10e9, filter_most_active=False, limit=100,
                                                   start=start.isoformat(), end=(date.today() + timedelta(days=1)).isoformat())
        # US listings of the Canadian watch-list names report the same results; those come from the TSX side below
        # (T and L are AT&T and Loews in the US; Telus and Loblaw trade there as TU and LBLCF)
        ca_us = ({s.split(".")[0] for s in names if s.endswith(".TO")} - {"T", "L"}) \
            | {"CNI", "TU", "NTIOF", "ATDRY", "DLMAF", "CNSWF", "LBLCF"}
        for sym, r in cal.iterrows():
            if sym in ca_us:
                continue
            if sym in names or (r.get("Marketcap") or 0) >= 20e9:
                company = re.sub(r",? (Inc\.?|Corporation|Corp\.?|Co\.|Ltd\.?|plc|Holdings?|Group)\b.*$", "", str(r["Company"])).strip()
                row(sym, names.get(sym, company), r["Event Start Date"], r["EPS Estimate"], r["Reported EPS"], "US")
    except Exception:
        pass

    def ca(sym):
        try:
            df = yf.Ticker(sym).get_earnings_dates(limit=4)
            return [(ts, r["EPS Estimate"], r["Reported EPS"]) for ts, r in df.iterrows()]
        except Exception:
            return []
    ca_syms = [s for s in names if s.endswith(".TO")]
    with ThreadPoolExecutor(max_workers=8) as pool:
        for sym, rows in zip(ca_syms, pool.map(ca, ca_syms)):
            for ts, est, eps in rows:
                row(sym, names[sym], ts, est, eps, "CA")

    with ThreadPoolExecutor(max_workers=8) as pool:
        news = pool.map(lambda r: _headline(f'"{r["name"]}" earnings OR results OR profit',
                                            (r["name"].lower().split()[0], r["symbol"].split(".")[0].lower()),
                                            datetime.fromisoformat(r["at"]) - timedelta(hours=1), RESULT_WORDS), out)
        for r, n in zip(out, news):
            r["news"] = n
    return out


@app.get("/api/released")
def released():
    # keyed by the latest release that has come out, so a new one rebuilds at once instead of up to 15 minutes later
    try:
        now, start = datetime.now(timezone.utc), (date.today() - timedelta(days=3)).isoformat()
        out = [e for e in fresh("calendar", 1800, build_calendar)["events"]
               if e["importance"] != "l" and e["date"] >= start and _et_dt(e["date"], e["time"]) <= now]
        last = max((_et_dt(e["date"], e["time"]) for e in out), default=None)
        # for 6 hours after a rate decision, rebuild every 2 minutes: the headlines with its new rate come in over
        # the first 10-20 minutes (the FOMC, Dec 9 2026: a 2:01 build had none and was kept until 2:16)
        decision = any(e.get("key") in _BANK_SEARCH and now - _et_dt(e["date"], e["time"]) < timedelta(hours=6) for e in out)
    except Exception:
        last, decision = None, False
    data, s1 = saved(f"released-data:{last.isoformat() if last else ''}", 120 if decision else 900, build_released_data)
    earn, s2 = saved("released-earn", 1800, build_released_earnings)
    items = sorted(data + earn, key=lambda r: r["at"], reverse=True)
    return {"items": items, "asOf": datetime.now(timezone.utc).isoformat(), "stale": s1 or s2}


# ---------------------------------------------------------------- release history (the pop-up chart)
# value key -> (what the number is, suffix, decimals, scale, default chart: "bar" for changes, "line" for levels)
RELEASE_SERIES = {
    "us_nfp": ("Monthly change in nonfarm payrolls, thousands", "K", 0, 1, "bar"),
    "us_cpi": ("Consumer prices, % year over year", "%", 1, 1, "line"),
    "us_ppi": ("Producer prices (final demand), % year over year", "%", 1, 1, "line"),
    "us_gdp": ("Real GDP, % quarter over quarter, annualized", "%", 1, 1, "bar"),
    "us_pce": ("Core PCE prices, % year over year", "%", 1, 1, "line"),
    "us_retail": ("Retail sales, % month over month", "%", 1, 1, "bar"),
    "us_claims": ("Initial jobless claims, thousands (weekly)", "K", 0, 1e-3, "line"),
    "us_jolts": ("Job openings, millions", "M", 2, 1e-3, "line"),
    "us_umich": ("University of Michigan consumer sentiment (index)", "", 1, 1, "line"),
    "us_indpro": ("Industrial production, % month over month", "%", 1, 1, "bar"),
    "us_houst": ("Housing starts, millions (annual rate)", "M", 2, 1e-3, "line"),
    "us_rate": ("Fed funds target rate, upper bound", "%", 2, 1, "line"),
    "ca_unemp": ("Unemployment rate", "%", 1, 1, "line"),
    "ca_cpi": ("Consumer prices, % year over year", "%", 1, 1, "line"),
    "ca_gdp": ("Real GDP by industry, % month over month", "%", 1, 1, "bar"),
    "ca_rate": ("Bank of Canada overnight rate target", "%", 2, 1, "line"),
    "ca_trade": ("Merchandise trade balance, C$ billions (balance of payments basis)", "B", 1, 1e-3, "bar"),
    "ca_permits": ("Building permits, total value, % month over month", "%", 1, 1, "bar"),
    "ca_mfg": ("Manufacturing sales, % month over month", "%", 1, 1, "bar"),
    "ca_wholesale": ("Wholesale sales excl. petroleum and oilseed and grain, % month over month", "%", 1, 1, "bar"),
    "ca_retail": ("Retail sales, % month over month", "%", 1, 1, "bar"),
}
RELEASE_SOURCE = {**{k: "Statistics Canada" for k in STATCAN_VECTORS}, "ca_rate": "Bank of Canada"}
RELEASE_YEARS = {"2Y": 2, "5Y": 5, "10Y": 10, "MAX": 60}

# Euro-area, UK and Japanese releases from the weekly feed -> a history series. (feed country, title regex, key, what
# it is, suffix, decimals, default chart, source, ("m", macro catalogue id) | ("fred", series, units) | ("ons", CDID,
# dataset)). First match wins,
# so core before headline. Releases with no free history (PMIs, ZEW, Ifo, sentiment surveys) stay unclickable.
FEED_SERIES = [
    ("EU", r"(Final )?Core CPI( Flash Estimate)? y/y", "f:eu_core", "Core HICP (ex energy, food, alcohol, tobacco), % y/y", "%", 1, "line", "Eurostat via FRED", ("m", "eu_core")),
    ("EU", r"(Final )?CPI( Flash Estimate)? y/y", "f:eu_hicp", "HICP consumer prices, % y/y", "%", 1, "line", "Eurostat via FRED", ("m", "ez_hicp")),
    ("EU", r"(Final )?CPI( Flash Estimate)? m/m", "f:eu_hicp_mom", "HICP consumer prices, % m/m", "%", 2, "bar", "Eurostat via FRED", ("fred", "CP0000EZ19M086NEST", "pch")),
    ("EU", r"German (Prelim |Final )?CPI m/m", "f:de_cpi_mom", "Germany HICP, % m/m (tracks national CPI closely)", "%", 2, "bar", "Eurostat via FRED", ("fred", "CP0000DEM086NEST", "pch")),
    ("EU", r"Unemployment Rate", "f:eu_unemp", "Unemployment rate", "%", 1, "line", "ECB", ("m", "eu_unemp")),
    ("EU", r"(Prelim |Flash |Revised |Final )*GDP q/q", "f:eu_gdp", "Real GDP, % q/q (not annualized)", "%", 2, "bar", "Eurostat via FRED", ("fred", "CLVMNACSCAB1GQEA19", "pch")),
    ("UK", r"Core CPI y/y", "f:uk_core", "Core CPI (ex energy, food, alcohol, tobacco), % y/y", "%", 1, "line", "ONS", ("m", "uk_core")),
    ("UK", r"CPI y/y", "f:uk_cpi", "CPI consumer prices, % y/y", "%", 1, "line", "ONS", ("m", "uk_cpi")),
    ("UK", r"Unemployment Rate", "f:uk_unemp", "Unemployment rate", "%", 1, "line", "OECD via FRED", ("m", "uk_unemp")),
    ("UK", r"GDP m/m", "f:uk_gdp_mom", "Monthly real GDP, % m/m", "%", 1, "bar", "ONS", ("ons", "ecyx", "mgdp")),
    ("UK", r"(Prelim |Revised |Final )*GDP q/q", "f:uk_gdp", "Real GDP, % q/q (not annualized)", "%", 2, "bar", "OECD via FRED", ("fred", "NAEXKP01GBQ657S", "lin")),
    ("JP", r"National Core CPI y/y", "f:jp_core", "Core CPI (ex fresh food), % y/y", "%", 1, "line", "Statistics Japan via DBnomics", ("m", "jp_core")),
    ("JP", r"Unemployment Rate", "f:jp_unemp", "Unemployment rate", "%", 1, "line", "OECD via FRED", ("m", "jp_unemp")),
    ("JP", r"(Prelim |Final )*GDP q/q", "f:jp_gdp", "Real GDP, % q/q (not annualized)", "%", 2, "bar", "Cabinet Office via FRED", ("fred", "JPNRGDPEXP", "pch")),
]
FEED_KEYS = {f[2]: f for f in FEED_SERIES}


def _ons_gdp(code: str, dataset: str) -> pd.Series:
    """An ONS GDP time series (monthly), e.g. ECYX in MGDP = monthly GDP growth."""
    d = requests.get(f"https://www.ons.gov.uk/economy/grossdomesticproductgdp/timeseries/{code}/{dataset}/data",
                     headers={"User-Agent": "Mozilla/5.0"}, timeout=40).json()
    return pd.Series({pd.to_datetime(m["date"], format="%Y %b"): float(m["value"]) for m in d["months"] if m["value"]})


def _feed_key(country: str, title: str) -> str | None:
    return next((f[2] for f in FEED_SERIES if f[0] == country and re.fullmatch(f[1], title)), None)


def _steps(pts: list[tuple[str, float]]) -> list[tuple[str, float]]:
    """A daily policy rate -> its changes only, drawn as steps: the old rate up to the day before, then the new one."""
    out = pts[:1]
    for i in range(1, len(pts)):
        if pts[i][1] != pts[i - 1][1]:
            out += [pts[i - 1], pts[i]]
    if len(pts) > 1 and out[-1] != pts[-1]:
        out.append(pts[-1])
    return out


def build_release_history(key: str, rng: str) -> dict:
    years = RELEASE_YEARS[rng]
    start = date.today() - timedelta(days=int(years * 365.25) + 40)
    if key in FEED_KEYS:
        _, _, _, desc, suffix, dec, kind, src, spec = FEED_KEYS[key]
        if spec[0] in ("m", "ons"):
            s = macro_series(spec[1]).dropna() if spec[0] == "m" else _ons_gdp(spec[1], spec[2])
            s = s[s.index >= pd.Timestamp(start)]
            pts = [(t.date().isoformat(), float(v)) for t, v in s.items()]
        else:
            if not FRED_KEY:
                raise HTTPException(503, "Add FRED_API_KEY to .env to see this history.")
            obs = _fred("series/observations", series_id=spec[1], units=spec[2], sort_order="asc",
                        observation_start=start.isoformat())["observations"]
            pts = [(o["date"], float(o["value"])) for o in obs if o["value"] not in (".", "")]
    elif key.startswith("m:"):
        s = macro_series(key[2:]).dropna()
        s = s[s.index >= pd.Timestamp(start)]
        pts = [(t.date().isoformat(), float(v)) for t, v in s.items()]
        desc, suffix, dec, kind, src = "Policy rate", "%", 2, "line", "Central bank"
    else:
        desc, suffix, dec, scale, kind = RELEASE_SERIES[key]
        src = RELEASE_SOURCE.get(key, "FRED")
        if key in FRED_VALUES:
            if not FRED_KEY:
                raise HTTPException(503, "Add FRED_API_KEY to .env to see US history.")
            series, units, _ = FRED_VALUES[key]
            obs = _fred("series/observations", series_id=series, units=units, sort_order="asc",
                        observation_start=start.isoformat())["observations"]
            pts = [(o["date"], float(o["value"]) * scale) for o in obs if o["value"] not in (".", "")]
            if key == "us_rate":
                pts = _steps(pts)
        elif key == "ca_rate":
            obs = requests.get("https://www.bankofcanada.ca/valet/observations/V39079/json",
                               params={"start_date": start.isoformat()}, timeout=20).json()["observations"]
            pts = [(o["d"], float(o["V39079"]["v"])) for o in obs if o.get("V39079", {}).get("v")]
            pts = _steps(pts)
        else:  # Statistics Canada vectors
            vector = STATCAN_VECTORS[key]
            extra = 12 if key == "ca_cpi" else 0 if key in ("ca_unemp", "ca_trade") else 1  # y/y, a level, or m/m
            r = requests.post("https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods",
                              json=[{"vectorId": vector, "latestN": years * 12 + extra + 2}], timeout=30).json()
            raw = [(p["refPer"][:10], p["value"]) for p in r[0]["object"]["vectorDataPoint"] if p.get("value") is not None]
            if extra:
                pts = [(raw[i][0], (raw[i][1] / raw[i - extra][1] - 1) * 100) for i in range(extra, len(raw))]
            else:
                pts = [(t, v * scale) for t, v in raw]
        pts = [p for p in pts if p[0] >= start.isoformat()]
    return {"key": key, "desc": desc, "suffix": suffix, "dec": dec, "kind": kind, "source": src,
            "points": [{"t": t, "v": round(v, 4)} for t, v in pts]}


@app.get("/api/release-history")
def release_history(key: str, range: str = "5Y"):
    rng = range.upper()
    if rng not in RELEASE_YEARS or not (key in RELEASE_SERIES or key in FEED_KEYS or key.startswith("m:")):
        raise HTTPException(404, "No history for this release.")
    v, stale = saved(f"release-{key}-{rng}", 6 * 3600, lambda: build_release_history(key, rng))
    return {**v, "stale": stale}


# ---------------------------------------------------------------- Workspace: batch quotes and the indicator catalogue
@app.get("/api/quotes")
def quotes(symbols: str):
    syms = [s.strip() for s in symbols.split(",") if SYMBOL_RE.match(s.strip())][:40]
    with ThreadPoolExecutor(max_workers=12) as pool:
        qs = list(pool.map(lambda s: cquote(resolve(s)), syms))
    out = []
    for s, q in zip(syms, qs):
        row = {"symbol": s}
        if "price" in q:
            row.update(price=_clean(q["price"]), prev=_clean(q["prev"]), currency=q.get("currency"),
                       changePct=_clean((q["price"] / q["prev"] - 1) * 100) if q["prev"] else None,
                       change=_clean(q["price"] - q["prev"]) if q["prev"] else None)
        else:
            row["error"] = "no quote"
        out.append(row)
    return {"items": out}


RELEASE_NAMES = {"us_nfp": "US Nonfarm payrolls", "us_cpi": "US CPI", "us_ppi": "US PPI", "us_gdp": "US GDP",
                 "us_pce": "US Core PCE", "us_retail": "US Retail sales", "us_claims": "US Jobless claims",
                 "us_jolts": "US JOLTS job openings", "us_umich": "US Michigan sentiment",
                 "us_indpro": "US Industrial production", "us_houst": "US Housing starts", "us_rate": "Fed funds target",
                 "ca_unemp": "Canada Unemployment rate", "ca_cpi": "Canada CPI", "ca_gdp": "Canada GDP (monthly)",
                 "ca_rate": "Bank of Canada rate", "ca_trade": "Canada Trade balance",
                 "ca_permits": "Canada Building permits", "ca_mfg": "Canada Manufacturing sales",
                 "ca_wholesale": "Canada Wholesale sales", "ca_retail": "Canada Retail sales"}
FEED_NAMES = {"f:eu_core": "Euro area Core CPI", "f:eu_hicp": "Euro area CPI", "f:eu_hicp_mom": "Euro area CPI m/m",
              "f:de_cpi_mom": "Germany CPI m/m", "f:eu_unemp": "Euro area Unemployment", "f:eu_gdp": "Euro area GDP",
              "f:uk_core": "UK Core CPI", "f:uk_cpi": "UK CPI", "f:uk_unemp": "UK Unemployment",
              "f:uk_gdp_mom": "UK GDP m/m", "f:uk_gdp": "UK GDP q/q", "f:jp_core": "Japan Core CPI",
              "f:jp_unemp": "Japan Unemployment", "f:jp_gdp": "Japan GDP"}


@app.get("/api/ws/catalog")
def ws_catalog():
    """What the Workspace's indicator and data-point widgets can show: economic releases (history by print) and the
    Fixed income page's market and macro series (daily or monthly)."""
    from macro import I as MACRO, SECTIONS as MACRO_SECTIONS
    releases = [{"id": "r:" + k, "label": RELEASE_NAMES.get(k, k), "sub": v[0], "kind": v[4]} for k, v in RELEASE_SERIES.items()]
    releases += [{"id": "r:" + f[2], "label": FEED_NAMES.get(f[2], f[2]), "sub": f[3], "kind": f[6]} for f in FEED_SERIES]
    groups = [{"label": "Economic releases", "items": releases}]
    for sid, title, _ in MACRO_SECTIONS:
        items = [{"id": "m:" + i, "label": v["label"], "sub": v.get("sub", ""), "kind": "line"}
                 for i, v in MACRO.items() if v["section"] == sid]
        if items:
            groups.append({"label": title, "items": items})
    return {"groups": groups}


from home import router as home_router  # noqa: E402
from macro import prewarm as macro_prewarm, router as macro_router, series as macro_series  # noqa: E402  (after load_dotenv so it sees FRED_API_KEY)

from export import router as export_router  # noqa: E402
from options import prewarm as options_prewarm, router as options_router  # noqa: E402
from newsfeed import prewarm as newsfeed_prewarm, router as newsfeed_router  # noqa: E402
from reader import router as reader_router  # noqa: E402
from dcf import router as dcf_router  # noqa: E402
from screener import prewarm as screener_prewarm, router as screener_router  # noqa: E402
from instruments import prewarm as instr_prewarm, router as instr_router  # noqa: E402
from portfolio_ext import list_alerts, portfolio_attribution, router as portfolio_ext_router  # noqa: E402
from sec_filings import router as sec_filings_router  # noqa: E402
from crossasset import prewarm as crossasset_prewarm, router as crossasset_router  # noqa: E402
from global_macro import prewarm as global_prewarm, router as global_router  # noqa: E402
from chat import router as chat_router  # noqa: E402
from wealthsimple_sync import router as wealthsimple_router  # noqa: E402
from polymarket import prewarm as polymarket_prewarm, router as polymarket_router  # noqa: E402
from journal import router as journal_router  # noqa: E402
from income import router as income_router  # noqa: E402
from filing_changes import router as filing_changes_router  # noqa: E402
from thirteenf import prewarm as thirteenf_prewarm, router as thirteenf_router  # noqa: E402
from tearsheet import router as tearsheet_router  # noqa: E402
from earnings_hub import build as earnings_hub_build, router as earnings_hub_router  # noqa: E402
from valhist import router as valhist_router  # noqa: E402
from pfrisk import router as pfrisk_router  # noqa: E402
from notifications import router as notifications_router, start_background_checker  # noqa: E402

app.include_router(newsfeed_router)
app.include_router(reader_router)
app.include_router(home_router)
app.include_router(macro_router)
app.include_router(options_router)
app.include_router(export_router)
app.include_router(dcf_router)
app.include_router(screener_router)
app.include_router(instr_router)
app.include_router(portfolio_ext_router)
app.include_router(sec_filings_router)
app.include_router(crossasset_router)
app.include_router(global_router)
app.include_router(chat_router)
app.include_router(wealthsimple_router)
app.include_router(polymarket_router)
app.include_router(journal_router)
app.include_router(income_router)
app.include_router(filing_changes_router)
app.include_router(thirteenf_router)
app.include_router(tearsheet_router)
app.include_router(earnings_hub_router)
app.include_router(valhist_router)
app.include_router(pfrisk_router)
app.include_router(notifications_router)
_tw_prewarm = []
for _tw_mod_name in ("plumbing", "auctions", "lab", "credit", "sovereigns", "bond_quotes", "structurer"):
    try:
        _tw_mod = __import__(_tw_mod_name)
        if hasattr(_tw_mod, "router"):
            app.include_router(_tw_mod.router)
        if hasattr(_tw_mod, "prewarm"):
            _tw_prewarm.append(_tw_mod.prewarm)
    except ImportError:
        pass
start_background_checker()

_warm_lock = __import__("threading").Lock()
_last_warm = 0.0


def _warm_all(force: bool = False) -> bool:
    """Simultaneously prewarm every tab's data in parallel background threads.
    Disk-cached endpoints load instantly if fresh or refresh in the background; memory-cached endpoints
    (Fixed Income curves/Fed path, Options SPY, Portfolio history/attribution, Equities watchlist,
    top strip, and 10Y yield cards) populate concurrently so switching tabs is instant."""
    global _last_warm
    import threading
    from home import build_bignews, build_earnings

    now = time.monotonic()
    with _warm_lock:
        if not force and (now - _last_warm) < 30:
            return False
        _last_warm = now

    # 1. Disk-backed caches (each spawns its own background refresh thread if stale/missing)
    warm("calendar", 1800, build_calendar)
    warm("news", 300, build_news)
    warm("bignews", 600, build_bignews)
    warm("earnings", 6 * 3600, build_earnings)
    warm("released-data", 540, build_released_data)
    warm("released-earn", 540, build_released_earnings)
    warm("earnings-hub", 3 * 3600, earnings_hub_build)  # Equities > Earnings: ~10 s to build, so in the background
    screener_prewarm()
    crossasset_prewarm()
    global_prewarm()
    instr_prewarm()
    newsfeed_prewarm()
    polymarket_prewarm()
    thirteenf_prewarm()

    # 2. Module-level parallel warmers (Fixed Income + Curves + Oil Curve, Options Lab)
    macro_prewarm()
    options_prewarm("SPY")
    for _pw in _tw_prewarm:
        try:
            _pw()
        except Exception:
            pass

    # 3. Live / memory-cached tab data grabbed simultaneously
    def _safe(fn):
        try:
            fn()
        except Exception:
            pass

    def _run_mem():
        # Prime Yahoo's crumb once before fanning out 16 parallel yfinance calls (avoids simultaneous 401 retries)
        try:
            _ = yf.Ticker("SPY").fast_info.get("lastPrice")
        except Exception:
            pass
        held_syms = [
            GOLD_PROXY if h["symbol"] == "GOLD" else h["symbol"]
            for h in load_holdings()[:10]
        ]
        jobs = [
            get_strip,
            portfolio,
            lambda: portfolio_history("1Y", "All"),
            lambda: portfolio_attribution("All"),
            list_alerts,
            get_watchlist,
            lambda: quote("^TNX"),
            lambda: quote("CA10Y"),
            lambda: history("^TNX", "1Y"),
            lambda: history("CA10Y", "1Y"),
        ] + [lambda s=s: quote(s) for s in dict.fromkeys(held_syms)]
        with ThreadPoolExecutor(max_workers=min(16, len(jobs))) as pool:
            for j in jobs:
                pool.submit(_safe, j)

    threading.Thread(target=_run_mem, daemon=True, name="tabs-prewarm").start()
    return True


@app.post("/api/prewarm")
def trigger_prewarm():
    """Called by app.html on open so all tabs prewarm simultaneously even when the server was already running."""
    return {"ok": True, "triggered": _warm_all()}


def _process_memory() -> dict | None:
    """This process's working set and private bytes in MB (Windows; psutil isn't a dependency)."""
    try:
        import ctypes
        from ctypes import wintypes

        class PMC(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("PageFaultCount", wintypes.DWORD)] + [(n, ctypes.c_size_t) for n in (
                "PeakWorkingSetSize", "WorkingSetSize", "QuotaPeakPagedPoolUsage", "QuotaPagedPoolUsage",
                "QuotaPeakNonPagedPoolUsage", "QuotaNonPagedPoolUsage", "PagefileUsage", "PeakPagefileUsage", "PrivateUsage")]
        pmc = PMC()
        pmc.cb = ctypes.sizeof(PMC)
        k32 = ctypes.WinDLL("kernel32")  # its own instance: argtypes set here don't leak into other ctypes users
        k32.GetCurrentProcess.restype = wintypes.HANDLE
        k32.K32GetProcessMemoryInfo.argtypes = [wintypes.HANDLE, ctypes.POINTER(PMC), wintypes.DWORD]
        k32.K32GetProcessMemoryInfo.restype = wintypes.BOOL
        if not k32.K32GetProcessMemoryInfo(k32.GetCurrentProcess(), ctypes.byref(pmc), pmc.cb):
            return None
        mb = lambda b: round(b / 2 ** 20)  # noqa: E731
        return {"workingSetMB": mb(pmc.WorkingSetSize), "peakWorkingSetMB": mb(pmc.PeakWorkingSetSize),
                "privateMB": mb(pmc.PrivateUsage)}
    except Exception:
        return None


def _cache_report(detail: bool) -> dict:
    """Entries, rough size and hit rate of each in-memory cache (sizes: DataFrames exactly, disk-cache values by
    their JSON file, others not counted)."""
    import cache as dcache
    import macro as _macro

    def frame_mb(v):
        try:
            return v.memory_usage(deep=True).sum() / 2 ** 20 if hasattr(v, "memory_usage") else 0.0
        except Exception:
            return 0.0
    srv = sorted(((k, frame_mb(v)) for k, (_, v) in list(_cache.items())), key=lambda x: -x[1])

    def file_mb(k):
        try:
            return dcache._file(k).stat().st_size / 2 ** 20
        except OSError:
            return 0.0
    disk = sorted(((k, file_mb(k)) for k in list(dcache._mem)), key=lambda x: -x[1])
    hits, miss = CACHE_STATS["hit"], CACHE_STATS["miss"]
    s = dcache.STATS
    out = {
        "server": {"entries": len(srv), "framesMB": round(sum(m for _, m in srv), 1),
                   "hitRate": round(hits / (hits + miss), 3) if hits + miss else None, **CACHE_STATS},
        "saved": {"entries": len(disk), "jsonMB": round(sum(m for _, m in disk), 1),
                  "freshRate": round(s["fresh"] / max(1, s["fresh"] + s["stale"] + s["built"]), 3), **s},
        "macro": {"entries": len(_macro._cache)},
        "tidy": TIDY.get("last"),  # the last disk/memory housekeeping run (tidy_cache)
    }
    if detail:
        out["server"]["largest"] = [[k, round(m, 2)] for k, m in srv[:12]]
        out["saved"]["largest"] = [[k, round(m, 2)] for k, m in disk[:12]]
    return out


@app.get("/api/health")
def api_health(detail: bool = False):
    """Lightweight diagnostics for data-source caches and configuration. ?detail=1 lists the largest cache entries."""
    import cache as _cache
    import chat as _chat
    now = time.time()

    def _age(key: str):
        hit = _cache._get(key)
        return round(now - hit[0], 1) if hit else None

    return {
        "memory": _process_memory(),
        "caches": _cache_report(detail),
        "ok": True,
        "cacheDir": str(_cache.DIR),
        "keys": {"gemini": bool(_chat._key("GEMINI_API_KEY")), "fred": bool(os.environ.get("FRED_API_KEY"))},
        "cacheAgeSec": {
            "macro": _age("macro"),
            "screenerUS": _age("scr:us:stocks"),
            "polymarket": _age("polymarket-macro"),
            "news": _age("news"),
            "berkshire13f": _age("13f-fund-1067983"),
        },
    }


VALID_FLAGS = {"us", "ca", "gb", "eu", "de", "fr", "it", "es", "jp", "cn", "au", "kr", "in", "br", "mx", "ch", "se", "dk"}
_LOGO_SESS = requests.Session()
_LOGO_ADAPTER = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=32)
_LOGO_SESS.mount("https://", _LOGO_ADAPTER)
_LOGO_SESS.headers.update({"User-Agent": "MarketsDashboard/1.0"})


LOGO_VER = 6  # bump with ?v= in common.js and sw.js when _clean_logo changes, so old cleaned files are rebuilt
LOGO_DIR = f"logos-v{LOGO_VER}"


def _clean_logo(raw: bytes) -> bytes:
    """Make a logo's white backing transparent and trim margins. Colours are left alone: the page
    inverts logos that would vanish against the current theme (logoTone in common.js)."""
    if raw[:4] == b"<svg":
        return raw
    try:
        import io
        from collections import deque
        from PIL import Image

        im = Image.open(io.BytesIO(raw)).convert("RGBA")
        if max(im.size) > 96:
            im.thumbnail((96, 96), Image.Resampling.LANCZOS)
        w, h = im.size
        px = im.load()

        def is_white(x, y):
            r, g, b, a = px[x, y]
            return a > 180 and r > 224 and g > 224 and b > 224 and (max(r, g, b) - min(r, g, b)) < 22

        def flood(seeds):
            """White pixels connected to the seeds, and their bounding box."""
            seen, q = set(seeds), deque(seeds)
            while q:
                cx, cy = q.popleft()
                for nx, ny in ((cx + 1, cy), (cx - 1, cy), (cx, cy + 1), (cx, cy - 1)):
                    if 0 <= nx < w and 0 <= ny < h and (nx, ny) not in seen and is_white(nx, ny):
                        seen.add((nx, ny))
                        q.append((nx, ny))
            xs = [p[0] for p in seen]
            ys = [p[1] for p in seen]
            return seen, (min(xs), min(ys), max(xs), max(ys))

        # 1. An opaque white background: white reached from the image's edge, when white covers most of
        #    the edge (white artwork that merely touches the edge, like AbbVie's "a", is kept).
        border = [(x, y) for y in range(h) for x in range(w) if x in (0, w - 1) or y in (0, h - 1)]
        edge = [p for p in border if is_white(*p)]
        if len(edge) >= 0.5 * len(border):
            for p in flood(edge)[0]:
                px[p] = (255, 255, 255, 0)

        # 2. A white plate inside transparent corners. White next to transparency is only a plate when it
        #    spans nearly the whole logo and has coloured artwork on it; otherwise it is the artwork itself
        #    (Amazon's white "a", AbbVie's "a", the Visa wordmark).
        def has_artwork(comp, x0, y0, x1, y1):
            n = sum(1 for yy in range(y0, y1 + 1) for xx in range(x0, x1 + 1)
                    if (xx, yy) not in comp and px[xx, yy][3] > 180 and not is_white(xx, yy))
            return n >= 0.02 * (x1 - x0 + 1) * (y1 - y0 + 1)

        ob = im.getchannel("A").point(lambda a: 255 if a > 40 else 0).getbbox()
        if ob:
            ow, oh = ob[2] - ob[0], ob[3] - ob[1]
            done = set()
            for y in range(h):
                for x in range(w):
                    if (x, y) in done or not is_white(x, y):
                        continue
                    if not any(0 <= nx < w and 0 <= ny < h and px[nx, ny][3] < 40
                               for nx, ny in ((x + 1, y), (x - 1, y), (x, y + 1), (x, y - 1))):
                        continue
                    comp, (x0, y0, x1, y1) = flood([(x, y)])
                    done |= comp
                    if x1 - x0 + 1 >= 0.9 * ow and y1 - y0 + 1 >= 0.9 * oh and has_artwork(comp, x0, y0, x1, y1):
                        for p in comp:
                            px[p] = (255, 255, 255, 0)

        # 3. Trim transparent margins (by alpha: cleared pixels keep white RGB, which getbbox() counts)
        bbox = im.getchannel("A").point(lambda a: 255 if a > 8 else 0).getbbox()
        if bbox:
            im = im.crop(bbox)

        out = io.BytesIO()
        im.save(out, format="PNG", optimize=True)
        return out.getvalue()
    except Exception:
        return raw


def _fetch_logo_bytes(sym: str) -> bytes | None:
    import cache as _cache
    sym = re.sub(r"[^A-Za-z0-9.\-]", "", sym.strip().upper())[:18]
    if not sym:
        return None
    ldir = _cache.DIR / LOGO_DIR
    ldir.mkdir(parents=True, exist_ok=True)
    png = ldir / f"{sym}.png"
    miss = ldir / f"{sym}.miss"
    if png.is_file():
        return png.read_bytes()
    if miss.is_file() and (time.time() - miss.stat().st_mtime) < 7 * 86400:
        return None
    urls = [f"https://financialmodelingprep.com/image-stock/{sym}.png", f"https://assets.parqet.com/logos/symbol/{sym}?format=png"]
    if sym.endswith(".NE"):  # a Canadian depositary receipt (MU.NE) wears its US company's logo
        urls.append(f"https://financialmodelingprep.com/image-stock/{sym[:-3]}.png")
    for url in urls:
        try:
            r = _LOGO_SESS.get(url, timeout=2.5)
            if r.status_code == 200 and len(r.content) > 120 and r.content[:4] in (b"\x89PNG", b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1", b"RIFF", b"<svg"):
                cleaned = _clean_logo(r.content)
                png.write_bytes(cleaned)
                return cleaned
        except Exception:
            continue
    try:
        miss.write_text("0", encoding="utf-8")
    except OSError:
        pass
    return None


def warm_logos(symbols: list[str]) -> None:
    """Prefetch a batch of ticker logos into disk cache in parallel using keep-alive connections."""
    import cache as _cache
    import threading
    ldir = _cache.DIR / LOGO_DIR
    todo = []
    for s in symbols[:100]:
        sym = re.sub(r"[^A-Za-z0-9.\-]", "", str(s).strip().upper())[:18]
        if sym and not (ldir / f"{sym}.png").is_file() and not (ldir / f"{sym}.miss").is_file():
            todo.append(sym)
    if not todo:
        return

    def run():
        with ThreadPoolExecutor(max_workers=12) as pool:
            list(pool.map(_fetch_logo_bytes, todo))
    threading.Thread(target=run, daemon=True, name="warm-logos").start()


@app.get("/api/logo/{symbol}")
def api_logo(symbol: str, v: str = ""):
    """Disk-cached company logo proxy (FMP -> Parqet) with keep-alive connection pooling.
    Only the current ?v= may be cached: a page that is newer than this running server (static files
    changed, server not restarted yet) must not keep this server's old images under the new address."""
    from fastapi.responses import Response
    data = _fetch_logo_bytes(symbol)
    if not data:
        raise HTTPException(404, "No logo")
    ctype = "image/svg+xml" if data[:4] == b"<svg" else "image/png"
    cc = "public, max-age=86400" if v == str(LOGO_VER) else "no-store"
    return Response(data, media_type=ctype, headers={"Cache-Control": cc})


@app.get("/api/flag/{code}")
def api_flag(code: str):
    """Disk-cached country flag PNG proxy (FlagCDN) for sovereign bonds & macro rates."""
    from fastapi.responses import Response
    import cache as _cache
    cc = code.strip().lower()
    if cc == "uk":
        cc = "gb"
    if cc not in VALID_FLAGS:
        raise HTTPException(404, "Unknown flag")
    fdir = _cache.DIR / "flags"
    fdir.mkdir(parents=True, exist_ok=True)
    png = fdir / f"{cc}.png"
    if png.is_file():
        return Response(png.read_bytes(), media_type="image/png", headers={"Cache-Control": "public, max-age=2592000, immutable"})
    try:
        r = _LOGO_SESS.get(f"https://flagcdn.com/w80/{cc}.png", timeout=3)
        if r.status_code == 200 and len(r.content) > 100:
            png.write_bytes(r.content)
            return Response(r.content, media_type="image/png", headers={"Cache-Control": "public, max-age=2592000, immutable"})
    except Exception:
        pass
    raise HTTPException(404, "Flag unavailable")


def _keep_warm():
    """At startup, prewarm every tab simultaneously and keep hot data refreshed while active."""
    import threading

    _warm_all(force=True)

    def loop():
        tick = 0
        while True:
            time.sleep(240)
            tick += 1
            if time.monotonic() - _last_req < 900:
                try:
                    get_strip()
                    portfolio()
                    get_watchlist()
                except Exception:
                    pass
                warm("news", 300, build_news)
                polymarket_prewarm()
                if tick % 2 == 0:
                    warm("released-data", 540, build_released_data)
                    warm("released-earn", 540, build_released_earnings)
    threading.Thread(target=loop, daemon=True, name="released-warm").start()


def tidy_cache() -> dict:
    """Housekeeping for the disk cache, which had none: files that only ever accumulate are capped, folders of an
    older logo format are removed, and in-memory copies nobody has asked for in 2 h are dropped (read back from disk
    when next needed). Everything removed here is rebuilt from its source on demand."""
    import shutil

    import cache as _cache
    out = {"evicted": _cache.evict_idle()}
    try:
        for d in _cache.DIR.iterdir():  # logos/, logos-v5/…: superseded by LOGO_DIR
            if d.is_dir() and re.fullmatch(r"logos(-v\d+)?", d.name) and d.name != LOGO_DIR:
                shutil.rmtree(d, ignore_errors=True)
                out.setdefault("removedDirs", []).append(d.name)
    except OSError:
        pass
    rules = {"tts": (7, 100), "sec-pdf": (180, 400)}  # folder: (days since last use, MB cap); briefings ~4 MB a day
    for name, (days, mb) in rules.items():
        n, freed = _cache.prune_dir(_cache.DIR / name, days, mb)
        if n:
            out[name] = {"deleted": n, "freedMB": round(freed / 2 ** 20, 1)}
    n, _ = _cache.prune_dir(_cache.DIR, 1, None, "*.tmp")  # left by a write interrupted mid-way
    if n:
        out["tmp"] = n
    return out


def _tidy_loop():
    while True:
        try:
            TIDY["last"] = {"at": time.time(), **tidy_cache()}
        except Exception:
            pass
        time.sleep(6 * 3600)


TIDY: dict = {}


def _start_warming():
    threading.Timer(30, lambda: threading.Thread(target=_tidy_loop, daemon=True, name="cache-tidy").start()).start()
    if os.environ.get("GOODWILL_NO_PREWARM") == "1":  # a second dev copy (tests/dev_server.py) leaves warming to the app
        return
    threading.Timer(0.2, _keep_warm).start()


class VersionedStatic(StaticFiles):
    """Serves static/; every page's links to its own scripts and styles get ?v=<file's modified time>, so a changed
    file is a new address and a browser can't keep running an old cached copy. Pages are always sent fresh."""
    ASSET = re.compile(r'(src|href)="(\/?(?:[\w.\-]+\/)*[\w.\-]+\.(?:js|css))"')
    HEAD_OPEN = re.compile(r"<head>", re.IGNORECASE)
    # A stamped page is reused for 10 s: building it takes a dozen file reads on the event loop, and while the server
    # is busy elsewhere (a first SEC overview) each one waited its turn, so a page could take 100-300 ms. An edited
    # file shows on a reload once those seconds have passed.
    PAGE_TTL = 10.0
    _pages: dict[str, tuple[float, str]] = {}

    @staticmethod
    def _import_map() -> str:
        static_dir = ROOT / "static"
        imports = {}
        for f in sorted(static_dir.rglob("*.js")):
            rel = f.relative_to(static_dir).as_posix()
            imports[f"/{rel}"] = f"/{rel}?v={int(f.stat().st_mtime)}"
        return f'<script type="importmap">{json.dumps({"imports": imports}, separators=(",", ":"))}</script>'

    async def get_response(self, path, scope):
        if path in ("", ".") or path.endswith(".html") or "." not in path.rsplit("/", 1)[-1]:
            hit = self._pages.get(path)
            if hit and time.monotonic() - hit[0] < self.PAGE_TTL:
                return HTMLResponse(hit[1], headers={"Cache-Control": "no-cache"})
            try:
                full, st = self.lookup_path(path)
                if full and os.path.isdir(full):
                    full = os.path.join(full, "index.html")
                if full and os.path.isfile(full):
                    page = Path(full).read_text(encoding="utf-8")

                    def stamp(m):
                        f = ROOT / "static" / m.group(2).lstrip("/")
                        return f'{m.group(1)}="{m.group(2)}?v={int(f.stat().st_mtime)}"' if f.is_file() else m.group(0)
                    html = self.ASSET.sub(stamp, page)
                    imap = self._import_map()
                    html = self.HEAD_OPEN.sub(lambda m: f"{m.group(0)}\n{imap}", html, count=1)
                    self._pages[path] = (time.monotonic(), html)
                    return HTMLResponse(html, headers={"Cache-Control": "no-cache"})
            except Exception:
                pass
        resp = await super().get_response(path, scope)
        if b"v=" in (scope.get("query_string") or b"") and resp.status_code == 200:
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return resp


app.mount("/", VersionedStatic(directory=ROOT / "static", html=True), name="static")
