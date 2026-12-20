"""Corporate Credit & Spreads: ICE BofA OAS tiers, compression spreads, Credit ETF attribution, NFCI & SLOOS.

All sources 100% free:
  - FRED ICE BofA OAS & Effective Yield indices (reported in %, converted to bp via * 100)
  - FRED Financial Conditions (NFCI, STLFSI4) & SLOOS (DRTSCILM)
  - Yahoo Finance (yfinance) for Credit ETFs & Treasury duration proxies
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date
import math
import statistics

import pandas as pd
import yfinance as yf
from fastapi import APIRouter

from cache import saved
from macro import _fred, fred_key

router = APIRouter(prefix="/api/credit")

OAS_SERIES = [
    ("ig", "US IG Master", "BAMLC0A0CM"),
    ("hy", "US High Yield", "BAMLH0A0HYM2"),
    ("aaa", "US AAA", "BAMLC0A1CAA"),
    ("aa", "US AA", "BAMLC0A2CAA"),
    ("a", "US Single-A", "BAMLC0A3CA"),
    ("bbb", "US BBB", "BAMLC0A4CBBB"),
    ("bb", "US BB", "BAMLH0A1HYBB"),
    ("b", "US Single-B", "BAMLH0A2HYB"),
    ("ccc", "US CCC & Lower", "BAMLH0A3HYC"),
    ("eu_hy", "Euro High Yield", "BAMLHE00EHYIOAS"),
]

CREDIT_ETFS = [
    ("LQD", "iShares IG Corp Bond", "US IG", "IEF"),
    ("VCIT", "Vanguard Interm. Corp", "US IG", "IEI"),
    ("VCSH", "Vanguard Short Corp", "US IG", "SHY"),
    ("HYG", "iShares High Yield", "US HY", "IEI"),
    ("JNK", "SPDR High Yield", "US HY", "IEI"),
    ("SJNK", "SPDR Short-Term HY", "US HY", "SHY"),
    ("BKLN", "Invesco Senior Loan", "Loans", "SHY"),
    ("JAAA", "Janus AAA CLO", "CLO", "SHY"),
    ("EMB", "iShares JPM EM USD Bond", "EM Sov", "IEF"),
    ("VWOB", "Vanguard EM Govt Bond", "EM Sov", "IEF"),
    ("XBB.TO", "iShares Canada Universe", "CA Agg", "IEF"),
    ("XCB.TO", "iShares Canada Corp", "CA IG", "IEI"),
    ("ZAG.TO", "BMO Aggregate Bond", "CA Agg", "IEF"),
]


def _f(x, d: int = 1):
    try:
        v = float(x)
        return round(v, d) if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _etf_attribution() -> list[dict]:
    syms = [s for s, _, _, _ in CREDIT_ETFS] + ["SHY", "IEI", "IEF", "TLT"]
    try:
        df = yf.download(sorted(set(syms)), period="2y", interval="1d", progress=False, auto_adjust=True, threads=True)["Close"]
        df = df.ffill()
    except Exception:
        return []

    def ret_over(s: pd.Series, days: int | None):
        s = s.dropna()
        if len(s) < 2:
            return None
        if days is None:
            yr_start = pd.Timestamp(date(date.today().year, 1, 1), tz=s.index.tz)
            sub = s[s.index < yr_start]
            base = float(sub.iloc[-1]) if len(sub) else float(s.iloc[0])
        else:
            tgt = s.index[-1] - pd.Timedelta(days=days)
            sub = s[s.index <= tgt]
            base = float(sub.iloc[-1]) if len(sub) else float(s.iloc[0])
        return _f((float(s.iloc[-1]) / base - 1.0) * 100.0, 2) if base else None

    out = []
    for sym, name, sector, proxy in CREDIT_ETFS:
        if sym not in df or proxy not in df:
            continue
        es, ps = df[sym].dropna(), df[proxy].dropna()
        if len(es) < 5:
            continue
        r1m, r3m, rytd, r1y = (ret_over(es, d) for d in (30, 91, None, 365))
        p1m, p3m, pytd, p1y = (ret_over(ps, d) for d in (30, 91, None, 365))
        out.append({
            "symbol": sym,
            "name": name,
            "sector": sector,
            "proxy": proxy,
            "price": _f(es.iloc[-1], 2),
            "r1m": r1m, "ex1m": _f(r1m - p1m, 2) if r1m is not None and p1m is not None else None,
            "r3m": r3m, "ex3m": _f(r3m - p3m, 2) if r3m is not None and p3m is not None else None,
            "rytd": rytd, "exYtd": _f(rytd - pytd, 2) if rytd is not None and pytd is not None else None,
            "r1y": r1y, "ex1y": _f(r1y - p1y, 2) if r1y is not None and p1y is not None else None,
        })
    return out


def _build_credit() -> dict:
    fred_ids = [sid for _, _, sid in OAS_SERIES] + ["BAMLC0A0CMEY", "BAMLH0A0HYM2EY", "NFCI", "STLFSI4", "DRTSCILM"]
    with ThreadPoolExecutor(max_workers=12) as pool:
        etf_f = pool.submit(_etf_attribution)
        fred_f = {sid: pool.submit(_fred, sid) for sid in fred_ids} if fred_key() else {}

    fs = {}
    for sid, fut in fred_f.items():
        try:
            fs[sid] = fut.result()
        except Exception:
            fs[sid] = pd.Series(dtype=float)

    tiers = []
    oas_map = {}
    for key, label, sid in OAS_SERIES:
        # ICE BofA OAS on FRED is in %, multiply by 100 to get basis points (bp)
        s = fs.get(sid, pd.Series(dtype=float)) * 100.0
        s = s.dropna()
        oas_map[key] = s
        if not len(s):
            continue
        now = float(s.iloc[-1])
        w5 = s.iloc[-1260:]
        mean5 = float(w5.mean())
        sd5 = float(w5.std()) or 1.0
        pct5 = round(float((w5 <= now).mean() * 100.0), 1)
        def _chg(days):
            sub = s[s.index <= s.index[-1] - pd.Timedelta(days=days)]
            return _f(now - float(sub.iloc[-1]), 1) if len(sub) else None
        tiers.append({
            "key": key,
            "label": label,
            "oasBp": _f(now, 0),
            "chg1wBp": _chg(7),
            "chg1mBp": _chg(30),
            "chg1yBp": _chg(365),
            "min5y": _f(w5.min(), 0),
            "max5y": _f(w5.max(), 0),
            "mean5y": _f(mean5, 0),
            "pct5y": pct5,
            "z5y": _f((now - mean5) / sd5, 2),
        })

    # History chart (5Y aligned IG, BBB, HY, CCC)
    hist_df = pd.DataFrame({
        "ig": oas_map.get("ig", pd.Series(dtype=float)),
        "bbb": oas_map.get("bbb", pd.Series(dtype=float)),
        "hy": oas_map.get("hy", pd.Series(dtype=float)),
        "ccc": oas_map.get("ccc", pd.Series(dtype=float)),
    }).ffill().dropna(how="all").iloc[-1260:]
    history = [
        {"t": idx.date().isoformat(), "ig": _f(r.ig, 0), "bbb": _f(r.bbb, 0), "hy": _f(r.hy, 0), "ccc": _f(r.ccc, 0)}
        for idx, r in hist_df.iterrows()
    ]

    ig_now = next((t["oasBp"] for t in tiers if t["key"] == "ig"), None)
    hy_now = next((t["oasBp"] for t in tiers if t["key"] == "hy"), None)
    hy_chg1w = next((t["chg1wBp"] for t in tiers if t["key"] == "hy"), None)
    bbb_now = next((t["oasBp"] for t in tiers if t["key"] == "bbb"), None)
    a_now = next((t["oasBp"] for t in tiers if t["key"] == "a"), None)
    bb_now = next((t["oasBp"] for t in tiers if t["key"] == "bb"), None)
    ccc_now = next((t["oasBp"] for t in tiers if t["key"] == "ccc"), None)

    ig_ey = _f(fs["BAMLC0A0CMEY"].iloc[-1], 2) if len(fs.get("BAMLC0A0CMEY", [])) else None
    hy_ey = _f(fs["BAMLH0A0HYM2EY"].iloc[-1], 2) if len(fs.get("BAMLH0A0HYM2EY", [])) else None
    nfci = _f(fs["NFCI"].iloc[-1], 2) if len(fs.get("NFCI", [])) else None
    sloos = _f(fs["DRTSCILM"].iloc[-1], 1) if len(fs.get("DRTSCILM", [])) else None

    cond_df = pd.DataFrame({
        "nfci": fs.get("NFCI", pd.Series(dtype=float)),
        "stlfsi": fs.get("STLFSI4", pd.Series(dtype=float)),
    }).ffill().dropna(how="all").iloc[-260:]
    conditions = [{"t": idx.date().isoformat(), "nfci": _f(r.nfci, 2), "stlfsi": _f(r.stlfsi, 2)} for idx, r in cond_df.iterrows()]

    return {
        "asOf": history[-1]["t"] if history else date.today().isoformat(),
        "summary": {
            "igOas": ig_now,
            "hyOas": hy_now,
            "hyChg1wBp": hy_chg1w,
            "hyMinusIg": _f(hy_now - ig_now, 0) if hy_now is not None and ig_now is not None else None,
            "cccMinusBb": _f(ccc_now - bb_now, 0) if ccc_now is not None and bb_now is not None else None,
            "bbbMinusA": _f(bbb_now - a_now, 0) if bbb_now is not None and a_now is not None else None,
            "igYield": ig_ey,
            "hyYield": hy_ey,
            "nfci": nfci,
            "sloosPct": sloos,
        },
        "tiers": tiers,
        "history": history,
        "etfs": etf_f.result(),
        "conditions": conditions,
    }


@router.get("/overview")
def get_credit_overview():
    data, stale = saved("credit-overview", 1800, _build_credit)
    return {**data, "stale": stale}


def prewarm() -> None:
    from cache import warm
    warm("credit-overview", 1800, _build_credit)
