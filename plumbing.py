"""Funding, Liquidity, Plumbing, Rate Volatility & CFTC Rates COT Positioning.

All sources 100% free:
  - NY Fed Markets Data API (markets.newyorkfed.org)
  - FRED (SOFR, EFFR, OBFR, IORB, RRPONTSYAWARD, WALCL, WTREGEN, RRPONTSYD, WRESBAL)
  - Yahoo Finance (^MOVE, ^VIX, TLT realized vol)
  - CFTC Socrata Open Data (2Y/5Y/10Y/30Y Treasury & 3M SOFR futures COT)
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
import math

import numpy as np
import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter

from cache import saved
from macro import _fred, fred_key

router = APIRouter(prefix="/api/plumbing")
UA = {"User-Agent": "Mozilla/5.0 (T-Will)"}

RATES_COT = [
    ("042601", "US 2Y T-Note", "ZT=F"),
    ("044601", "US 5Y T-Note", "ZF=F"),
    ("043602", "US 10Y T-Note", "ZN=F"),
    ("020601", "US 30Y T-Bond", "ZB=F"),
    ("134741", "SOFR 3-Month", "SR3=F"),
]


def _f(x, d: int = 2):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return round(v, d) if math.isfinite(v) else None


def _nyfed_rates() -> dict[str, dict]:
    out = {}
    try:
        r = requests.get("https://markets.newyorkfed.org/api/rates/all/latest.json", headers=UA, timeout=15)
        if r.ok:
            for row in r.json().get("refRates", []):
                t = row.get("type")
                if t:
                    out[t] = {
                        "rate": _f(row.get("percentRate"), 2),
                        "date": row.get("effectiveDate"),
                        "volBillions": _f(row.get("volumeInBillions"), 1),
                        "p25": _f(row.get("percentPercentile25"), 2),
                        "p75": _f(row.get("percentPercentile75"), 2),
                    }
    except Exception:
        pass
    return out


def _cftc_rates() -> list[dict]:
    codes = [c for c, _, _ in RATES_COT]
    where = " OR ".join(f"cftc_contract_market_code='{c}'" for c in codes)
    cutoff = (date.today() - timedelta(days=365 * 3)).isoformat()
    try:
        r = requests.get(
            "https://publicreporting.cftc.gov/resource/gpe5-46if.json",
            params={
                "$where": f"({where}) AND report_date_as_yyyy_mm_dd >= '{cutoff}'",
                "$order": "report_date_as_yyyy_mm_dd ASC",
                "$limit": 5000,
            },
            headers=UA,
            timeout=25,
        )
        r.raise_for_status()
        rows = r.json()
    except Exception:
        return []

    by_code: dict[str, list] = {}
    for x in rows:
        by_code.setdefault(x.get("cftc_contract_market_code", ""), []).append(x)

    out = []
    for code, name, sym in RATES_COT:
        series = by_code.get(code, [])
        if not series:
            continue
        hist = []
        for x in series:
            try:
                am_l = float(x.get("asset_mgr_positions_long") or 0)
                am_s = float(x.get("asset_mgr_positions_short") or 0)
                lf_l = float(x.get("lev_money_positions_long") or 0)
                lf_s = float(x.get("lev_money_positions_short") or 0)
                oi = float(x.get("open_interest_all") or 1)
                hist.append({
                    "t": (x.get("report_date_as_yyyy_mm_dd") or "")[:10],
                    "amNet": am_l - am_s,
                    "lfNet": lf_l - lf_s,
                    "amPctOi": (am_l - am_s) / oi * 100.0,
                    "lfPctOi": (lf_l - lf_s) / oi * 100.0,
                    "oi": oi,
                })
            except Exception:
                continue
        if not hist:
            continue
        last = hist[-1]
        lf_vals = [h["lfPctOi"] for h in hist]
        am_vals = [h["amPctOi"] for h in hist]
        lf_pct = round(sum(1 for v in lf_vals if v <= last["lfPctOi"]) / len(lf_vals) * 100.0, 1)
        am_pct = round(sum(1 for v in am_vals if v <= last["amPctOi"]) / len(am_vals) * 100.0, 1)
        out.append({
            "code": code,
            "name": name,
            "symbol": sym,
            "asOf": last["t"],
            "levMoneyNet": int(last["lfNet"]),
            "levMoneyPctOi": _f(last["lfPctOi"], 1),
            "levMoney3yPct": lf_pct,
            "assetMgrNet": int(last["amNet"]),
            "assetMgrPctOi": _f(last["amPctOi"], 1),
            "assetMgr3yPct": am_pct,
            "openInterest": int(last["oi"]),
        })
    return out


def _rate_vol() -> dict:
    out = {"move": None, "moveChg": None, "vix": None, "tltVol30d": None}
    try:
        df = yf.download(["^MOVE", "^VIX", "TLT"], period="6mo", interval="1d", progress=False, auto_adjust=True, threads=True)["Close"]
        if "^MOVE" in df:
            s = df["^MOVE"].dropna()
            if len(s):
                out["move"] = _f(s.iloc[-1], 2)
                if len(s) >= 2:
                    out["moveChg"] = _f(s.iloc[-1] - s.iloc[-2], 2)
        if "^VIX" in df:
            s = df["^VIX"].dropna()
            if len(s):
                out["vix"] = _f(s.iloc[-1], 2)
        if "TLT" in df:
            s = df["TLT"].dropna()
            if len(s) > 31:
                rets = np.log(s / s.shift(1)).dropna()
                out["tltVol30d"] = _f(rets.iloc[-30:].std() * math.sqrt(252) * 100.0, 2)
    except Exception:
        pass
    return out


def _build_plumbing() -> dict:
    fred_ids = ["SOFR", "EFFR", "OBFR", "IORB", "RRPONTSYAWARD", "WALCL", "WTREGEN", "RRPONTSYD", "WRESBAL"]
    with ThreadPoolExecutor(max_workers=12) as pool:
        nyfed_f = pool.submit(_nyfed_rates)
        cot_f = pool.submit(_cftc_rates)
        vol_f = pool.submit(_rate_vol)
        fred_f = {sid: pool.submit(_fred, sid) for sid in fred_ids} if fred_key() else {}

    nyfed = nyfed_f.result()
    cot = cot_f.result()
    vol = vol_f.result()
    fs = {}
    for sid, fut in fred_f.items():
        try:
            fs[sid] = fut.result()
        except Exception:
            fs[sid] = pd.Series(dtype=float)

    # Policy corridor
    sofr_s, effr_s = fs.get("SOFR", pd.Series(dtype=float)), fs.get("EFFR", pd.Series(dtype=float))
    iorb_s, rrp_award_s = fs.get("IORB", pd.Series(dtype=float)), fs.get("RRPONTSYAWARD", pd.Series(dtype=float))
    corridor_df = pd.DataFrame({
        "sofr": sofr_s,
        "effr": effr_s,
        "iorb": iorb_s,
        "rrpAward": rrp_award_s,
    }).ffill().dropna(how="all").iloc[-500:]
    corridor_series = [
        {
            "t": idx.date().isoformat(),
            "sofr": _f(r.sofr, 2),
            "effr": _f(r.effr, 2),
            "iorb": _f(r.iorb, 2),
            "rrpAward": _f(r.rrpAward, 2),
        }
        for idx, r in corridor_df.iterrows()
    ]

    sofr_now = nyfed.get("SOFR", {}).get("rate") or (_f(sofr_s.iloc[-1], 2) if len(sofr_s) else None)
    effr_now = nyfed.get("EFFR", {}).get("rate") or (_f(effr_s.iloc[-1], 2) if len(effr_s) else None)
    obfr_now = nyfed.get("OBFR", {}).get("rate") or (_f(fs["OBFR"].iloc[-1], 2) if len(fs.get("OBFR", [])) else None)
    iorb_now = _f(iorb_s.iloc[-1], 2) if len(iorb_s) else None
    rrp_award_now = _f(rrp_award_s.iloc[-1], 2) if len(rrp_award_s) else None

    # Fed Balance Sheet & Net Liquidity:
    # WALCL, WTREGEN, WRESBAL are in $ Millions -> / 1e6 = $ Trillions
    # RRPONTSYD is in $ Billions -> / 1e3 = $ Trillions
    walcl = fs.get("WALCL", pd.Series(dtype=float)) / 1e6
    tga = fs.get("WTREGEN", pd.Series(dtype=float)) / 1e6
    reserves = fs.get("WRESBAL", pd.Series(dtype=float)) / 1e6
    rrp = fs.get("RRPONTSYD", pd.Series(dtype=float)) / 1e3

    liq_df = pd.DataFrame({"walcl": walcl, "tga": tga, "rrp": rrp, "reserves": reserves}).ffill().dropna(subset=["walcl", "tga", "rrp"])
    liq_df["netLiq"] = liq_df["walcl"] - liq_df["tga"] - liq_df["rrp"]
    liq_df = liq_df.iloc[-260:]
    liq_series = [
        {
            "t": idx.date().isoformat(),
            "walcl": _f(r.walcl, 3),
            "tga": _f(r.tga, 3),
            "rrp": _f(r.rrp, 3),
            "reserves": _f(r.reserves, 3),
            "netLiq": _f(r.netLiq, 3),
        }
        for idx, r in liq_df.iterrows()
    ]
    liq_now = liq_series[-1] if liq_series else {}
    liq_1m = liq_series[-5] if len(liq_series) >= 5 else liq_now

    return {
        "asOf": liq_now.get("t") or date.today().isoformat(),
        "corridor": {
            "sofr": sofr_now,
            "effr": effr_now,
            "obfr": obfr_now,
            "iorb": iorb_now,
            "rrpAward": rrp_award_now,
            "sofrMinusIorbBp": _f((sofr_now - iorb_now) * 100, 1) if sofr_now is not None and iorb_now is not None else None,
            "sofrMinusEffrBp": _f((sofr_now - effr_now) * 100, 1) if sofr_now is not None and effr_now is not None else None,
            "nyfed": nyfed,
            "series": corridor_series,
        },
        "liquidity": {
            "walclT": liq_now.get("walcl"),
            "tgaT": liq_now.get("tga"),
            "rrpT": liq_now.get("rrp"),
            "reservesT": liq_now.get("reserves"),
            "netLiqT": liq_now.get("netLiq"),
            "netLiqChg1mB": _f((liq_now.get("netLiq", 0) - liq_1m.get("netLiq", 0)) * 1000, 1) if liq_now and liq_1m else None,
            "series": liq_series,
        },
        "vol": vol,
        "cot": cot,
    }


@router.get("/overview")
def get_plumbing_overview():
    data, stale = saved("plumbing-overview", 1800, _build_plumbing)
    return {**data, "stale": stale}


def prewarm() -> None:
    from cache import warm
    warm("plumbing-overview", 1800, _build_plumbing)
