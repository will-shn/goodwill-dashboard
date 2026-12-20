"""Global Sovereigns & Emerging Markets Fixed Income.

100% free sources:
  - FRED / OECD long-term 10Y yields & CPI
  - Bank of Canada Valet, ECB Data Portal, Bank of England, Japan MoF (via macro.py)
  - BIS SDMX v2 (policy rates WS_CBPOL & 10Y REER WS_EER)
  - DBnomics IMF WEO (Debt/GDP, Fiscal Balance, Current Account, Real GDP, CPI)
  - Yahoo Finance (EM Hard vs Local debt ETFs)
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date
import math

import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter

from cache import saved
from macro import _fred, fred_key

router = APIRouter(prefix="/api/sovereigns")
UA = {"User-Agent": "Mozilla/5.0 (T-Will)"}

SOVEREIGNS = [
    ("US", "United States", "DM", "USD", "DGS10", "EFFR", "USA"),
    ("CA", "Canada", "DM", "CAD", "IRLTLT01CAM156N", "IRSTCI01CAM156N", "CAN"),
    ("DE", "Germany", "DM", "EUR", "IRLTLT01DEM156N", "ECBDFR", "DEU"),
    ("FR", "France", "DM", "EUR", "IRLTLT01FRM156N", "ECBDFR", "FRA"),
    ("IT", "Italy", "DM", "EUR", "IRLTLT01ITM156N", "ECBDFR", "ITA"),
    ("ES", "Spain", "DM", "EUR", "IRLTLT01ESM156N", "ECBDFR", "ESP"),
    ("GB", "United Kingdom", "DM", "GBP", "IRLTLT01GBM156N", "IUDSOIA", "GBR"),
    ("JP", "Japan", "DM", "JPY", "IRLTLT01JPM156N", "IRSTCI01JPM156N", "JPN"),
    ("AU", "Australia", "DM", "AUD", "IRLTLT01AUM156N", "IRSTCI01AUM156N", "AUS"),
    ("CH", "Switzerland", "DM", "CHF", "IRLTLT01CHM156N", "IRSTCI01CHM156N", "CHE"),
    ("KR", "South Korea", "EM", "KRW", "IRLTLT01KRM156N", "IRSTCI01KRM156N", "KOR"),
    ("PL", "Poland", "EM", "PLN", "IRLTLT01PLM156N", "IRSTCI01PLM156N", "POL"),
    ("MX", "Mexico", "EM", "MXN", "IRLTLT01MXM156N", "IRSTCI01MXM156N", "MEX"),
    ("ZA", "South Africa", "EM", "ZAR", "IRLTLT01ZAM156N", "IRSTCI01ZAM156N", "ZAF"),
    ("IN", "India", "EM", "INR", "INDIRLTLT01STM", "IRSTCI01INM156N", "IND"),
    ("BR", "Brazil", "EM", "BRL", None, None, "BRA"),
    ("CN", "China", "EM", "CNY", None, None, "CHN"),
]

EM_ETFS = [
    ("EMB", "iShares JPM USD EM Bond", "Hard (USD)"),
    ("VWOB", "Vanguard EM Govt Bond", "Hard (USD)"),
    ("PCY", "Invesco EM Sovereign Debt", "Hard (USD)"),
    ("EMLC", "VanEck JPM EM Local Bond", "Local CCY"),
    ("LEMB", "iShares JPM EM Local Bond", "Local CCY"),
    ("CEMB", "iShares JPM EM Corporate", "EM Corp"),
]


def _f(x, d: int = 2):
    try:
        v = float(x)
        return round(v, d) if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _bis_policy() -> dict[str, float]:
    """Latest central bank policy rates from BIS SDMX."""
    out = {}
    try:
        r = requests.get(
            "https://stats.bis.org/api/v2/data/dataflow/BIS/WS_CBPOL/1.0/M.US+CA+XM+GB+JP+AU+CH+KR+PL+MX+ZA+IN+BR+CN",
            params={"startPeriod": "2025-01", "format": "csv"},
            headers=UA,
            timeout=20,
        )
        if not r.ok:
            return out
        import csv
        import io
        for row in csv.DictReader(io.StringIO(r.text)):
            area = row.get("REF_AREA")
            val = _f(row.get("OBS_VALUE"), 2)
            if area and val is not None:
                out[area] = val
    except Exception:
        pass
    if "XM" in out:
        for eu in ("DE", "FR", "IT", "ES"):
            out.setdefault(eu, out["XM"])
    return out


def _bis_reer() -> dict[str, dict]:
    """10Y Real Effective Exchange Rate (REER) z-score & percentile from BIS SDMX."""
    out = {}
    try:
        r = requests.get(
            "https://stats.bis.org/api/v2/data/dataflow/BIS/WS_EER/1.0/M.R.B.US+CA+XM+GB+JP+AU+CH+KR+PL+MX+ZA+IN+BR+CN",
            params={"startPeriod": "2016-01", "format": "csv"},
            headers=UA,
            timeout=25,
        )
        if not r.ok:
            return out
        import csv
        import io
        by_area: dict[str, list[float]] = {}
        for row in csv.DictReader(io.StringIO(r.text)):
            area = row.get("REF_AREA")
            val = _f(row.get("OBS_VALUE"), 2)
            if area and val is not None:
                by_area.setdefault(area, []).append(val)
        for area, vals in by_area.items():
            if len(vals) < 12:
                continue
            now = vals[-1]
            mean = sum(vals) / len(vals)
            sd = (sum((v - mean) ** 2 for v in vals) / len(vals)) ** 0.5 or 1.0
            pct = round(sum(1 for v in vals if v <= now) / len(vals) * 100.0, 1)
            out[area] = {"reer": now, "z": _f((now - mean) / sd, 2), "pct10y": pct}
    except Exception:
        pass
    if "XM" in out:
        for eu in ("DE", "FR", "IT", "ES"):
            out.setdefault(eu, out["XM"])
    return out


def _imf_weo() -> dict[str, dict]:
    """IMF WEO fiscal & macro scorecard via DBnomics."""
    indicators = {
        "debtGdp": "GGXWDG_NGDP",
        "fiscalBal": "GGXCNL_NGDP",
        "gdpGrowth": "NGDP_RPCH",
        "cpi": "PCPIPCH",
        "caGdp": "BCA_NGDPD",
    }
    isos = [iso for _, _, _, _, _, _, iso in SOVEREIGNS]
    out: dict[str, dict] = {iso: {} for iso in isos}
    cur_yr = str(date.today().year)

    def fetch_ind(key: str, code: str):
        iso_str = "+".join(isos)
        for vintage in ("WEO:2025-04", "WEO:2024-10"):
            try:
                r = requests.get(
                    f"https://api.db.nomics.world/v22/series/IMF/{vintage}/{iso_str}.{code}",
                    params={"observations": 1, "limit": 50},
                    headers=UA,
                    timeout=20,
                )
                if not r.ok:
                    continue
                docs = r.json().get("series", {}).get("docs", [])
                if not docs:
                    continue
                for doc in docs:
                    iso = (doc.get("dimensions") or {}).get("weo-country") or (doc.get("series_code") or "").split(".")[0]
                    if iso not in out:
                        continue
                    periods = doc.get("period") or []
                    values = doc.get("value") or []
                    val = None
                    for p, v in zip(periods, values):
                        if str(p) == cur_yr and isinstance(v, (int, float)):
                            val = float(v)
                            break
                    if val is None:
                        for v in reversed(values):
                            if isinstance(v, (int, float)):
                                val = float(v)
                                break
                    if val is not None:
                        out[iso][key] = round(val, 1)
                return
            except Exception:
                pass

    with ThreadPoolExecutor(max_workers=5) as pool:
        for k, code in indicators.items():
            pool.submit(fetch_ind, k, code)
    return out


def _em_etfs() -> dict:
    syms = [s for s, _, _ in EM_ETFS]
    try:
        df = yf.download(syms, period="1y", interval="1d", progress=False, auto_adjust=True, threads=True)["Close"].ffill()
    except Exception:
        return {"rows": [], "series": []}

    rows = []
    norm = pd.DataFrame(index=df.index)
    for sym, name, kind in EM_ETFS:
        if sym not in df:
            continue
        s = df[sym].dropna()
        if len(s) < 5:
            continue
        norm[sym] = (s / s.iloc[0] - 1.0) * 100.0
        r1m = _f((s.iloc[-1] / s.iloc[-min(22, len(s))] - 1.0) * 100.0, 2)
        r1y = _f((s.iloc[-1] / s.iloc[0] - 1.0) * 100.0, 2)
        rows.append({"symbol": sym, "name": name, "kind": kind, "price": _f(s.iloc[-1], 2), "r1m": r1m, "r1y": r1y})

    norm = norm.dropna(how="all").iloc[::max(1, len(norm) // 180)]
    series = [{"t": idx.date().isoformat(), **{c: _f(norm.loc[idx, c], 2) for c in norm.columns}} for idx in norm.index]
    return {"rows": rows, "series": series}


def _build_sovereigns() -> dict:
    fred_ids = sorted({sid for _, _, _, _, yid, pid, _ in SOVEREIGNS for sid in (yid, pid) if sid})
    with ThreadPoolExecutor(max_workers=12) as pool:
        bis_pol_f = pool.submit(_bis_policy)
        bis_reer_f = pool.submit(_bis_reer)
        weo_f = pool.submit(_imf_weo)
        em_f = pool.submit(_em_etfs)
        fred_f = {sid: pool.submit(_fred, sid) for sid in fred_ids} if fred_key() else {}

    bis_pol = bis_pol_f.result()
    bis_reer = bis_reer_f.result()
    weo = weo_f.result()
    em = em_f.result()
    fs = {}
    for sid, fut in fred_f.items():
        try:
            fs[sid] = fut.result()
        except Exception:
            fs[sid] = pd.Series(dtype=float)

    countries = []
    for code, name, grp, ccy, yid, pid, iso in SOVEREIGNS:
        ys = fs.get(yid, pd.Series(dtype=float)).dropna() if yid else pd.Series(dtype=float)
        ps = fs.get(pid, pd.Series(dtype=float)).dropna() if pid else pd.Series(dtype=float)
        y10 = _f(ys.iloc[-1], 2) if len(ys) else None
        y10_1m = _f(ys.iloc[-min(len(ys), 22)], 2) if len(ys) else None
        short_r = bis_pol.get(code)
        if short_r is None and len(ps):
            short_r = _f(ps.iloc[-1], 2)
        w = weo.get(iso, {})
        cpi = w.get("cpi")
        real10 = _f(y10 - cpi, 2) if y10 is not None and cpi is not None else None
        reer = bis_reer.get(code, {})
        countries.append({
            "code": code, "name": name, "group": grp, "ccy": ccy,
            "y10": y10, "y10Chg1mBp": _f((y10 - y10_1m) * 100.0, 0) if y10 is not None and y10_1m is not None else None,
            "policyRate": short_r, "cpi": cpi, "real10": real10,
            "debtGdp": w.get("debtGdp"), "fiscalBal": w.get("fiscalBal"),
            "gdpGrowth": w.get("gdpGrowth"), "caGdp": w.get("caGdp"),
            "reer": reer.get("reer"), "reerZ": reer.get("z"), "reerPct": reer.get("pct10y"),
        })

    # FX-hedged yield pickup vs USD and CAD
    by_c = {c["code"]: c for c in countries}
    for base_key, base_code in (("pickupUsd", "US"), ("pickupCad", "CA")):
        bc = by_c.get(base_code, {})
        b10, bs = bc.get("y10"), bc.get("policyRate")
        for c in countries:
            if c["y10"] is not None and c["policyRate"] is not None and b10 is not None and bs is not None:
                hedged = c["y10"] + (bs - c["policyRate"])
                c[base_key] = {
                    "hedgedYield": round(hedged, 2),
                    "pickupBp": round((hedged - b10) * 100.0, 0),
                }
            else:
                c[base_key] = None

    spreads = []
    for lbl, a, b in (("Italy − Bund (BTP)", "IT", "DE"), ("France − Bund (OAT)", "FR", "DE"),
                      ("Spain − Bund", "ES", "DE"), ("Canada − US 10Y", "CA", "US"),
                      ("UK − US 10Y", "GB", "US"), ("US − Japan 10Y", "US", "JP")):
        ca, cb = by_c.get(a, {}), by_c.get(b, {})
        if ca.get("y10") is not None and cb.get("y10") is not None:
            spreads.append({"label": lbl, "bp": round((ca["y10"] - cb["y10"]) * 100.0, 0)})

    return {
        "asOf": date.today().isoformat(),
        "countries": countries,
        "spreads": spreads,
        "em": em,
    }


@router.get("/overview")
def get_sovereigns_overview():
    data, stale = saved("sovereigns-overview", 3600, _build_sovereigns)
    return {**data, "stale": stale}


def prewarm() -> None:
    from cache import warm
    warm("sovereigns-overview", 3600, _build_sovereigns)
