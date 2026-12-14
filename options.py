"""Options lab backend: listed option chains from Yahoo (US-listed names only), with implied volatility solved
here from bid/ask midpoints rather than taken from Yahoo, whose own figures go wild on stale or wide quotes.

Method, per expiry:
  * rate r: US Treasury curve (FRED) interpolated at the expiry, continuously compounded
  * forward F: from put-call parity at the strikes nearest spot, F = K + (C - P) / DF, median of several strikes.
    This bakes in dividends and borrow without needing a dividend forecast.
  * implied vol: Black-76 on (F, DF), out-of-the-money side (puts below F, calls above), by bisection.
    For American-style single-stock options this is the usual European approximation; early exercise
    mostly matters for deep in-the-money options, which the out-of-the-money convention avoids.
  * expected move: the at-the-money straddle price (what the market charges for the move to expiry).
Descriptive only; quotes are about 15 minutes delayed during the session.
"""
from __future__ import annotations

import json
import math
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
import yfinance as yf
from fastapi import APIRouter, HTTPException

from macro import US_CURVE, _fetch_tenors, _fred, cached

router = APIRouter(prefix="/api/options")
ET = ZoneInfo("America/New_York")
ROOT = Path(__file__).parent
IV_FILE = ROOT / "options_iv.json"  # daily at-the-money 30-day IV snapshots, so an IV history builds up over time
MONEYNESS = [0.80, 0.85, 0.90, 0.95, 1.00, 1.05, 1.10, 1.15, 1.20]
TENOR_YEARS = {"1M": 1 / 12, "3M": 0.25, "6M": 0.5, "1Y": 1, "2Y": 2, "3Y": 3, "5Y": 5, "7Y": 7, "10Y": 10}


def _f(x, d: int = 6):
    """JSON-safe float."""
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return round(x, d) if math.isfinite(x) else None


# ---------------------------------------------------------------- maths
def ncdf(x):
    """Standard normal CDF (Abramowitz-Stegun 7.1.26 erf, |error| < 1.5e-7), vectorized."""
    x = np.asarray(x, dtype=float)
    z = np.abs(x) / math.sqrt(2)
    t = 1 / (1 + 0.3275911 * z)
    poly = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))))
    erf = 1 - poly * np.exp(-z * z)
    return 0.5 * (1 + np.sign(x) * erf)


def black(F, K, T, DF, vol, call):
    F, K, T, DF, vol = (np.asarray(a, dtype=float) for a in (F, K, T, DF, vol))
    sd = np.maximum(vol * np.sqrt(T), 1e-12)
    d1 = (np.log(F / K) + 0.5 * sd * sd) / sd
    d2 = d1 - sd
    c = DF * (F * ncdf(d1) - K * ncdf(d2))
    p = DF * (K * ncdf(-d2) - F * ncdf(-d1))
    return np.where(call, c, p)


def implied_vol(price, F, K, T, DF, call):
    """Bisection between 0.01% and 500%; NaN where the price breaks no-arbitrage bounds."""
    price, K = np.asarray(price, dtype=float), np.asarray(K, dtype=float)
    call = np.broadcast_to(np.asarray(call, dtype=bool), K.shape)
    intrinsic = DF * np.where(call, np.maximum(F - K, 0), np.maximum(K - F, 0))
    upper = DF * np.where(call, F, K)
    ok = np.isfinite(price) & (price > intrinsic + 1e-9) & (price < upper)
    lo, hi = np.full(K.shape, 1e-4), np.full(K.shape, 5.0)
    for _ in range(64):
        mid = (lo + hi) / 2
        too_high = black(F, K, T, DF, mid, call) > price
        hi = np.where(too_high, mid, hi)
        lo = np.where(too_high, lo, mid)
    iv = (lo + hi) / 2
    return np.where(ok & (iv < 4.99), iv, np.nan)


# ---------------------------------------------------------------- inputs
def rate_curve() -> list[tuple[float, float]]:
    """(years, continuously compounded rate) from the latest Treasury yields; falls back to the 13-week bill."""
    def load():
        pts = []
        # the tenors side by side (one FRED request each): ~0.5 s instead of ~4.5 s one after another
        for label, s in _fetch_tenors([p for p in US_CURVE if p[0] in TENOR_YEARS], _fred):
            if isinstance(s, Exception) or s is None:
                continue
            s = s.dropna()
            if len(s):
                pts.append((TENOR_YEARS[label], math.log1p(float(s.iloc[-1]) / 100)))
        if not pts:
            irx = float(yf.Ticker("^IRX").fast_info["last_price"])
            pts = [(0.25, math.log1p(irx / 100))]
        return sorted(pts)
    return cached("opt:rates", 3600, load)


def rate_at(T: float) -> float:
    pts = rate_curve()
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return float(np.interp(T, xs, ys))


def quote_time(now: datetime, sym: str) -> datetime:
    """When the quotes were struck. Stock and ETF options only trade in the regular session, so outside it their
    quotes are from the last 4 p.m. close (holidays aside); index options (SPX etc.) also trade overnight."""
    et = now.astimezone(ET)
    if sym.startswith("^"):
        return now
    if et.weekday() < 5 and (9, 30) <= (et.hour, et.minute) < (16, 0):
        return now
    d = et.date() if et.weekday() < 5 and et.hour >= 16 else et.date() - timedelta(days=1)
    while d.weekday() >= 5:
        d -= timedelta(days=1)
    return datetime(d.year, d.month, d.day, 16, tzinfo=ET)


def expiry_years(exp: str, now: datetime) -> float:
    close = datetime.fromisoformat(exp).replace(hour=16, tzinfo=ET)
    return max((close - now).total_seconds() / (365 * 86400), 1 / (365 * 24))


def _ticker_info(sym: str) -> dict:
    def load():
        t = yf.Ticker(sym)
        fi = t.fast_info
        spot, prev, ccy = None, float("nan"), None
        try:
            spot = float(fi["last_price"])
            ccy = fi.get("currency")
        except Exception:
            spot = None
        try:
            prev = float(fi["regular_market_previous_close"])
        except Exception:
            try:
                prev = float(fi["previous_close"])
            except Exception:
                prev = float("nan")
        if spot is None or not math.isfinite(spot) or spot <= 0:
            try:
                closes = t.history(period="5d")["Close"].dropna()
                if len(closes):
                    spot = float(closes.iloc[-1])
                    if (not math.isfinite(prev) or prev <= 0) and len(closes) >= 2:
                        prev = float(closes.iloc[-2])
            except Exception:
                pass
        if spot is None or not math.isfinite(spot) or spot <= 0:
            raise HTTPException(404, f"No price data for {sym} on Yahoo")
        out = {"spot": spot, "currency": ccy, "prev": prev if math.isfinite(prev) and prev > 0 else spot}
        try:
            info = t.info
        except Exception:
            info = {}
        out["name"] = info.get("longName") or info.get("shortName") or sym
        out["divYield"] = info.get("trailingAnnualDividendYield")
        out["quoteType"] = info.get("quoteType")
        earn = None
        try:
            cal = t.calendar or {}
            dates = [d for d in cal.get("Earnings Date", []) if d >= date.today()]
            earn = min(dates).isoformat() if dates else None
        except Exception:
            pass
        out["earnings"] = earn
        exps = list(t.options or [])
        if not exps:
            time.sleep(0.5)
            exps = list(yf.Ticker(sym).options or [])
        if not exps:
            raise HTTPException(404, f"No listed options for {sym} on Yahoo (US-listed names only)")
        out["expiries"] = exps
        return out
    return cached(f"opt:info:{sym}", 300, load)


def _raw_chain(sym: str, exp: str) -> pd.DataFrame:
    def load():
        oc = yf.Ticker(sym).option_chain(exp)
        cols = ["strike", "bid", "ask", "lastPrice", "lastTradeDate", "volume", "openInterest"]
        c = oc.calls[cols].rename(columns={k: "c_" + k for k in cols if k != "strike"})
        p = oc.puts[cols].rename(columns={k: "p_" + k for k in cols if k != "strike"})
        return c.merge(p, on="strike", how="outer").sort_values("strike").reset_index(drop=True)
    return cached(f"opt:chain:{sym}:{exp}", 300, load)


def _mid(bid, ask):
    bid, ask = np.asarray(bid, dtype=float), np.asarray(ask, dtype=float)
    return np.where((bid > 0) & (ask > 0) & (ask >= bid), (bid + ask) / 2, np.nan)


# ---------------------------------------------------------------- one expiry
def analyse(sym: str, exp: str, spot: float, now: datetime, rows: bool = False, european: bool = False) -> dict | None:
    df = _raw_chain(sym, exp)
    if df.empty:
        return None
    T = expiry_years(exp, now)
    r = rate_at(T)
    DF = math.exp(-r * T)
    K = df["strike"].to_numpy(float)
    cm, pm = _mid(df["c_bid"], df["c_ask"]), _mid(df["p_bid"], df["p_ask"])
    n_mid = int(np.isfinite(cm).sum() + np.isfinite(pm).sum())
    # Outside market hours Yahoo blanks bid/ask on stock and ETF options: fall back to each option's last trade,
    # if it happened in the latest session (older prints would be priced off a different stock price)
    cutoff = pd.Timestamp(now) - pd.Timedelta(hours=20)
    def last(side):
        px_, when = df[f"{side}_lastPrice"].to_numpy(float), pd.to_datetime(df[f"{side}_lastTradeDate"], utc=True)
        return np.where((px_ > 0) & (when >= cutoff).to_numpy(), px_, np.nan)
    cl, pl = last("c"), last("p")
    cm, pm = np.where(np.isfinite(cm), cm, cl), np.where(np.isfinite(pm), pm, pl)
    n_last = int(np.isfinite(cm).sum() + np.isfinite(pm).sum()) - n_mid

    # forward from parity at the strikes nearest spot that have both quotes
    both = np.isfinite(cm) & np.isfinite(pm)
    idx = np.argsort(np.abs(K - spot))
    near = [i for i in idx if both[i]][:6]
    if near:
        F = float(np.median([K[i] + (cm[i] - pm[i]) / DF for i in near]))
        if not (0.5 * spot < F < 1.5 * spot):
            F = spot * math.exp(r * T)
    else:
        F = spot * math.exp(r * T)

    # parity regression across near-the-money strikes: C - P = DF * F - DF * K
    implied_r = implied_F = None
    band = both & (K > 0.85 * spot) & (K < 1.15 * spot)
    if european and band.sum() >= 4 and T > 14 / 365:  # meaningless for American-style options
        b, a = np.polyfit(K[band], (cm - pm)[band], 1)
        df_impl = -b
        if 0.5 < df_impl < 1.2:
            implied_r, implied_F = -math.log(df_impl) / T, a / df_impl

    iv_c = implied_vol(cm, F, K, T, DF, True)
    iv_p = implied_vol(pm, F, K, T, DF, False)
    otm = np.where(K < F, iv_p, iv_c)
    otm = np.where(np.isfinite(otm), otm, np.where(K < F, iv_c, iv_p))  # fall back to the other side
    good = np.isfinite(otm)

    def iv_at(m: float):
        """IV at strike = m x forward, linear in log-moneyness, only inside the quoted range."""
        if good.sum() < 2:
            return None
        x, y = np.log(K[good] / F), otm[good]
        k = math.log(m)
        return _f(np.interp(k, x, y)) if x[0] <= k <= x[-1] else None

    atm = iv_at(1.0)
    straddle = None
    if both.any():
        j = min((i for i in range(len(K)) if both[i]), key=lambda i: abs(K[i] - F))
        straddle = {"strike": _f(K[j], 4), "price": _f(cm[j] + pm[j], 4)}
    days = (date.fromisoformat(exp) - now.astimezone(ET).date()).days
    out = {
        "expiry": exp, "days": days, "T": _f(T), "rate": _f(r), "DF": _f(DF), "forward": _f(F, 4),
        "atmIV": atm, "iv": {f"{m:.2f}": iv_at(m) for m in MONEYNESS},
        "skew": _f(iv_at(0.9) - iv_at(1.1)) if iv_at(0.9) is not None and iv_at(1.1) is not None else None,
        "straddle": straddle,
        "move": _f(straddle["price"], 4) if straddle else None,
        "movePct": _f(straddle["price"] / spot * 100, 3) if straddle else None,
        "sigmaMove": _f(F * atm * math.sqrt(T), 4) if atm else None,
        "impliedRate": _f(implied_r), "impliedForward": _f(implied_F, 4),
        "impliedDiv": _f(r - math.log(F / spot) / T) if T > 30 / 365 else None,  # carry implied by the forward
        "quotes": int(good.sum()), "fromLast": n_last, "fromMid": n_mid,
    }
    if rows:
        out["rows"] = [
            {"K": _f(K[i], 4),
             "c": {"bid": _f(df["c_bid"][i], 4), "ask": _f(df["c_ask"][i], 4), "mid": _f(cm[i], 4), "last": _f(df["c_lastPrice"][i], 4),
                   "vol": _f(df["c_volume"][i], 0), "oi": _f(df["c_openInterest"][i], 0), "iv": _f(iv_c[i])},
             "p": {"bid": _f(df["p_bid"][i], 4), "ask": _f(df["p_ask"][i], 4), "mid": _f(pm[i], 4), "last": _f(df["p_lastPrice"][i], 4),
                   "vol": _f(df["p_volume"][i], 0), "oi": _f(df["p_openInterest"][i], 0), "iv": _f(iv_p[i])},
             "iv": _f(otm[i])}
            for i in range(len(K))]
    return out


def pick_expiries(all_exp: list[str], today: date, limit: int = 22) -> list[str]:
    """Every expiry in the next ~6 weeks (capped), then roughly one a month out to two years."""
    exps = [e for e in all_exp if 0 <= (date.fromisoformat(e) - today).days <= 730]
    near = [e for e in exps if (date.fromisoformat(e) - today).days <= 45][:8]
    out, months = list(near), {e[:7] for e in near}
    for e in exps:
        if e not in out and e[:7] not in months:
            out.append(e)
            months.add(e[:7])
    return sorted(out)[:limit]


def _resolve(symbol: str) -> str:
    s = symbol.strip().upper()
    return {"SPX": "^SPX", "NDX": "^NDX", "RUT": "^RUT", "VIX": "^VIX"}.get(s, s)


def _atm_at(term: list[dict], days: float) -> float | None:
    """At-the-money IV at a given horizon, interpolating total variance (sigma^2 * T) between expiries."""
    pts = [(t["T"], t["atmIV"]) for t in term if t["atmIV"] and t["T"]]
    if not pts:
        return None
    T = days / 365
    Ts, w = [p[0] for p in pts], [p[1] ** 2 * p[0] for p in pts]
    if T <= Ts[0]:
        return pts[0][1]
    if T >= Ts[-1]:
        return pts[-1][1]
    return math.sqrt(float(np.interp(T, Ts, w)) / T)


def _record_iv(sym: str, iv30: float | None):
    if iv30 is None:
        return
    try:
        data = json.loads(IV_FILE.read_text(encoding="utf-8")) if IV_FILE.exists() else {}
        today = datetime.now(ET).date().isoformat()
        hist = data.setdefault(sym, {})
        hist[today] = round(iv30, 5)
        cutoff = (date.today() - timedelta(days=800)).isoformat()
        data[sym] = {d: v for d, v in sorted(hist.items()) if d >= cutoff}
        IV_FILE.write_text(json.dumps(data), encoding="utf-8")
    except Exception:
        pass


# ---------------------------------------------------------------- endpoints
@router.get("/surface")
def surface(symbol: str):
    sym = _resolve(symbol)

    def load():
        info = _ticker_info(sym)
        if not info["expiries"]:
            raise HTTPException(404, f"No listed options for {symbol} on Yahoo (US-listed names only)")
        real_now = datetime.now(timezone.utc)
        now = quote_time(real_now, sym)
        exps = pick_expiries(info["expiries"], now.astimezone(ET).date())
        spot, euro = info["spot"], sym.startswith("^")
        with ThreadPoolExecutor(max_workers=6) as pool:
            term = [t for t in pool.map(lambda e: _safe(analyse, sym, e, spot, now, european=euro), exps) if t]
        if not term:
            raise HTTPException(503, "Option quotes unavailable right now")
        iv30 = _atm_at(term, 30)
        implied_spot = term[0]["forward"] * math.exp(-(term[0]["rate"] or 0) * term[0]["T"])
        et = real_now.astimezone(ET)
        in_session = et.weekday() < 5 and (9, 30) <= (et.hour, et.minute) < (16, 0)
        if euro:
            for t in term:
                # index options trade overnight while the index doesn't: measure carry from the options' own spot
                if t["T"] > 30 / 365:
                    t["impliedDiv"] = _f(t["rate"] - math.log(t["forward"] / implied_spot) / t["T"])
                # the box-spread rate needs every strike quoted at the same moment: regular session only
                if not in_session:
                    t["impliedRate"] = None
        n_last, n_mid = sum(t["fromLast"] for t in term), sum(t["fromMid"] for t in term)
        _record_iv(sym, iv30)
        return {"symbol": symbol.upper(), "yahoo": sym, "name": info["name"], "spot": _f(spot, 4), "prev": _f(info["prev"], 4),
                "currency": info["currency"], "earnings": info["earnings"], "divYield": _f(info["divYield"]),
                "quoteType": info["quoteType"], "expiries": info["expiries"], "term": term,
                "iv30": _f(iv30), "rates": [{"T": _f(t), "r": _f(r)} for t, r in rate_curve()],
                "moneyness": MONEYNESS, "asOf": real_now.isoformat(), "quotedAt": now.isoformat(), "european": euro,
                "lastShare": _f(n_last / (n_last + n_mid), 3) if n_last + n_mid else None,
                # the nearest forward, discounted back: where the options market puts the price now (index options
                # trade overnight, so this can differ from the last close)
                "impliedSpot": _f(implied_spot, 4), "inSession": in_session}
    return cached(f"opt:surface:{sym}", 300, load)


def _safe(fn, *a, **k):
    try:
        return fn(*a, **k)
    except Exception:
        return None


@router.get("/chain")
def chain(symbol: str, expiry: str):
    sym = _resolve(symbol)
    info = _ticker_info(sym)
    if expiry not in info["expiries"]:
        raise HTTPException(404, "unknown expiry")
    out = analyse(sym, expiry, info["spot"], quote_time(datetime.now(timezone.utc), sym), rows=True, european=sym.startswith("^"))
    if not out:
        raise HTTPException(503, "Option quotes unavailable right now")
    return {"symbol": symbol.upper(), "spot": _f(info["spot"], 4), **out}


@router.get("/vol")
def vol(symbol: str):
    """Realized volatility over standard windows next to implied vol at matching horizons, plus history."""
    sym = _resolve(symbol)

    def load():
        closes = yf.Ticker(sym).history(period="2y", interval="1d")["Close"].dropna()
        if len(closes) < 60:
            raise HTTPException(404, "not enough price history")
        lr = np.log(closes / closes.shift()).dropna()
        surf = surface(symbol)
        windows = [("2W", 10, 14), ("1M", 21, 30), ("3M", 63, 91), ("6M", 126, 182), ("1Y", 252, 365)]
        rows = []
        for label, n, days in windows:
            rv = float(lr.iloc[-n:].std() * math.sqrt(252)) if len(lr) >= n else None
            iv = _atm_at(surf["term"], days)
            rows.append({"label": label, "rv": _f(rv), "iv": _f(iv),
                         "ratio": _f(iv / rv) if iv and rv else None, "spread": _f(iv - rv) if iv and rv else None})
        rv21 = (lr.rolling(21).std() * math.sqrt(252)).dropna().iloc[-252:]
        try:
            hist = json.loads(IV_FILE.read_text(encoding="utf-8")).get(sym, {}) if IV_FILE.exists() else {}
        except Exception:
            hist = {}
        # where today's 1M RV sits in its own 2-year history
        rv_all = (lr.rolling(21).std() * math.sqrt(252)).dropna()
        pctile = float((rv_all <= rv_all.iloc[-1]).mean() * 100) if len(rv_all) else None
        return {"symbol": symbol.upper(), "windows": rows, "iv30": surf["iv30"], "rvPercentile": _f(pctile, 1),
                "rv21": [{"t": t.date().isoformat(), "v": _f(v)} for t, v in rv21.items()],
                "ivHistory": [{"t": d, "v": v} for d, v in sorted(hist.items())]}
    return cached(f"opt:vol:{sym}", 600, load)


@router.get("/earnings-moves")
def earnings_moves(symbol: str):
    """Compare current ATM straddle implied move against actual 1-day post-earnings moves over the last 8 quarters."""
    sym = _resolve(symbol)

    def load():
        tk = yf.Ticker(sym)
        hist = tk.history(period="3y", interval="1d", auto_adjust=False)["Close"].dropna()
        hist.index = pd.to_datetime(hist.index).tz_localize(None).normalize()
        ed = tk.get_earnings_dates(limit=12)
        rows = []
        if ed is not None and len(ed) and len(hist) > 5:
            today_ts = pd.Timestamp(date.today())
            for dt_idx, r in ed.iterrows():
                ts = pd.Timestamp(dt_idx).tz_localize(None)
                d_day = ts.normalize()
                if d_day >= today_ts:
                    continue
                # If reported after market close (>= 16:00), reaction is next trading day; otherwise same trading day
                after_close = ts.hour >= 16 or (ts.hour == 0 and ts.minute == 0)
                if after_close:
                    after = hist.index[hist.index > d_day]
                    before = hist.index[hist.index <= d_day]
                else:
                    after = hist.index[hist.index >= d_day]
                    before = hist.index[hist.index < d_day]
                if not len(after) or not len(before):
                    continue
                p0 = float(hist.loc[before[-1]])
                p1 = float(hist.loc[after[0]])
                mv = (p1 / p0 - 1) * 100 if p0 else None
                est = r.get("EPS Estimate")
                act = r.get("Reported EPS")
                rows.append({
                    "date": d_day.date().isoformat(),
                    "movePct": _f(mv, 2),
                    "absMovePct": _f(abs(mv), 2) if mv is not None else None,
                    "epsEstimate": _f(est, 2) if pd.notna(est) else None,
                    "reportedEps": _f(act, 2) if pd.notna(act) else None,
                })
                if len(rows) >= 8:
                    break
        abs_moves = [x["absMovePct"] for x in rows if x["absMovePct"] is not None]
        surf = surface(symbol)
        near = next((t for t in surf.get("term", []) if t.get("straddlePct") is not None), None)
        return {
            "symbol": symbol.upper(),
            "impliedMovePct": near["straddlePct"] if near else None,
            "impliedExpiry": near["expiry"] if near else None,
            "avgAbsMovePct": _f(float(np.mean(abs_moves)), 2) if abs_moves else None,
            "medianAbsMovePct": _f(float(np.median(abs_moves)), 2) if abs_moves else None,
            "quarters": rows,
        }
    return cached(f"opt:emoves:{sym}", 3600, load)


def prewarm(symbol: str = "SPY"):
    """Prewarm default Options Lab symbol (surface, realized/implied vol, earnings moves) in parallel."""
    import threading

    def _safe(fn):
        try:
            fn()
        except Exception:
            pass

    def run():
        with ThreadPoolExecutor(max_workers=3) as pool:
            pool.submit(_safe, lambda: surface(symbol))
            pool.submit(_safe, lambda: vol(symbol))
            pool.submit(_safe, lambda: earnings_moves(symbol))

    threading.Thread(target=run, daemon=True, name="options-prewarm").start()
