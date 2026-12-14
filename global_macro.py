"""Global Macro Atlas & Regional Comps (/global.html, /api/global/*).

Zero-key public data sources:
  - OECD SDMX (CLI, Business/Consumer Confidence, 10Y Government Bond Yields)
  - BIS SDMX v2 (Central Bank Policy Rates, 10Y Real Effective Exchange Rates)
  - Eurostat SDMX JSON-stat (Monthly YoY HICP inflation)
  - IMF World Economic Outlook via DBnomics (GDP, CPI, Unemployment, Debt, Fiscal, Current Account)
  - World Bank v2 (GDP USD, FX Reserves in import months, Working-age population %, Trade % GDP)
  - Yahoo Finance (Country equity ETF returns: 1M, YTD, 1Y)
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date
import math

import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter

from cache import saved, warm

router = APIRouter(prefix="/api/global", tags=["global"])
UA = {"User-Agent": "GoodWill/1.0", "Accept": "application/json"}

REGIONS = ["North America", "Europe", "Asia-Pacific", "LATAM", "EMEA"]

COUNTRIES = [
    # North America
    {"iso3": "USA", "iso2": "US", "name": "United States", "region": "North America", "group": "DM", "bis_cb": "US", "etf": "SPY", "ccy": "USD"},
    {"iso3": "CAN", "iso2": "CA", "name": "Canada", "region": "North America", "group": "DM", "bis_cb": "CA", "etf": "EWC", "ccy": "CAD"},
    # Europe
    {"iso3": "DEU", "iso2": "DE", "name": "Germany", "region": "Europe", "group": "DM", "bis_cb": "XM", "etf": "EWG", "ccy": "EUR"},
    {"iso3": "FRA", "iso2": "FR", "name": "France", "region": "Europe", "group": "DM", "bis_cb": "XM", "etf": "EWQ", "ccy": "EUR"},
    {"iso3": "ITA", "iso2": "IT", "name": "Italy", "region": "Europe", "group": "DM", "bis_cb": "XM", "etf": "EWI", "ccy": "EUR"},
    {"iso3": "ESP", "iso2": "ES", "name": "Spain", "region": "Europe", "group": "DM", "bis_cb": "XM", "etf": "EWP", "ccy": "EUR"},
    {"iso3": "NLD", "iso2": "NL", "name": "Netherlands", "region": "Europe", "group": "DM", "bis_cb": "XM", "etf": "EWN", "ccy": "EUR"},
    {"iso3": "GBR", "iso2": "GB", "name": "United Kingdom", "region": "Europe", "group": "DM", "bis_cb": "GB", "etf": "EWU", "ccy": "GBP"},
    {"iso3": "CHE", "iso2": "CH", "name": "Switzerland", "region": "Europe", "group": "DM", "bis_cb": "CH", "etf": "EWL", "ccy": "CHF"},
    {"iso3": "SWE", "iso2": "SE", "name": "Sweden", "region": "Europe", "group": "DM", "bis_cb": "SE", "etf": "EWD", "ccy": "SEK"},
    {"iso3": "NOR", "iso2": "NO", "name": "Norway", "region": "Europe", "group": "DM", "bis_cb": "NO", "etf": "ENOR", "ccy": "NOK"},
    {"iso3": "POL", "iso2": "PL", "name": "Poland", "region": "Europe", "group": "EM", "bis_cb": "PL", "etf": "EPOL", "ccy": "PLN"},
    # Asia-Pacific
    {"iso3": "JPN", "iso2": "JP", "name": "Japan", "region": "Asia-Pacific", "group": "DM", "bis_cb": "JP", "etf": "EWJ", "ccy": "JPY"},
    {"iso3": "AUS", "iso2": "AU", "name": "Australia", "region": "Asia-Pacific", "group": "DM", "bis_cb": "AU", "etf": "EWA", "ccy": "AUD"},
    {"iso3": "NZL", "iso2": "NZ", "name": "New Zealand", "region": "Asia-Pacific", "group": "DM", "bis_cb": "NZ", "etf": "ENZL", "ccy": "NZD"},
    {"iso3": "KOR", "iso2": "KR", "name": "South Korea", "region": "Asia-Pacific", "group": "DM", "bis_cb": "KR", "etf": "EWY", "ccy": "KRW"},
    {"iso3": "CHN", "iso2": "CN", "name": "China", "region": "Asia-Pacific", "group": "EM", "bis_cb": "CN", "etf": "MCHI", "ccy": "CNY"},
    {"iso3": "IND", "iso2": "IN", "name": "India", "region": "Asia-Pacific", "group": "EM", "bis_cb": "IN", "etf": "INDA", "ccy": "INR"},
    {"iso3": "IDN", "iso2": "ID", "name": "Indonesia", "region": "Asia-Pacific", "group": "EM", "bis_cb": "ID", "etf": "EIDO", "ccy": "IDR"},
    # LATAM
    {"iso3": "BRA", "iso2": "BR", "name": "Brazil", "region": "LATAM", "group": "EM", "bis_cb": "BR", "etf": "EWZ", "ccy": "BRL"},
    {"iso3": "MEX", "iso2": "MX", "name": "Mexico", "region": "LATAM", "group": "EM", "bis_cb": "MX", "etf": "EWW", "ccy": "MXN"},
    {"iso3": "CHL", "iso2": "CL", "name": "Chile", "region": "LATAM", "group": "EM", "bis_cb": "CL", "etf": "ECH", "ccy": "CLP"},
    {"iso3": "COL", "iso2": "CO", "name": "Colombia", "region": "LATAM", "group": "EM", "bis_cb": "CO", "etf": "COLO", "ccy": "COP"},
    # EMEA
    {"iso3": "ZAF", "iso2": "ZA", "name": "South Africa", "region": "EMEA", "group": "EM", "bis_cb": "ZA", "etf": "EZA", "ccy": "ZAR"},
    {"iso3": "TUR", "iso2": "TR", "name": "Turkey", "region": "EMEA", "group": "EM", "bis_cb": "TR", "etf": "TUR", "ccy": "TRY"},
]

ISO3_SET = {c["iso3"] for c in COUNTRIES}
ISO2_TO_ISO3 = {c["iso2"]: c["iso3"] for c in COUNTRIES}

WEO_INDS = {
    "gdp": "NGDP_RPCH",
    "cpi": "PCPIPCH",
    "unemp": "LUR",
    "debt": "GGXWDG_NGDP",
    "fiscal": "GGXCNL_NGDP",
    "ca": "BCA_NGDPD",
    "gdppc": "NGDPDPC",
}

WB_INDS = {
    "gdpUsd": "NY.GDP.MKTP.CD",
    "fxResMonths": "FI.RES.TOTL.MO",
    "workingAgePct": "SP.POP.1564.TO.ZS",
    "tradeGdpPct": "NE.TRD.GNFS.ZS",
}

STATS_FIELDS = [
    "cli", "cli3m", "cli6m", "bci", "bci3m", "cci",
    "gdpCur", "gdpNext", "cpiLive", "unemp",
    "policyRate", "realRate", "y10", "termSpread",
    "debtGdp", "fiscalBal", "currAcctGdp", "fxResMonths",
    "workingAgePct", "tradeGdpPct", "gdpUsdT", "gdppcK",
    "reerVs10yPct", "etf1m", "etfYtd", "etf1y",
]


def _f(x, d: int = 2):
    """Parse finite float rounded to d decimals, else None."""
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return round(v, d) if math.isfinite(v) else None


def classify_phase(level: float | None, mom: float | None) -> str | None:
    """Classify cycle quadrant from indicator level (around 100) and momentum."""
    if level is None or mom is None:
        return None
    if level >= 100.0:
        return "Expansion" if mom >= 0.0 else "Slowdown"
    return "Recovery" if mom >= 0.0 else "Contraction"


def _quantile_inc(sorted_vals: list[float], q: float) -> float:
    """Linear-interpolated inclusive quantile matching Excel QUARTILE.INC."""
    n = len(sorted_vals)
    if n == 1:
        return sorted_vals[0]
    pos = q * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    frac = pos - lo
    return sorted_vals[lo] + (sorted_vals[hi] - sorted_vals[lo]) * frac


def compute_comps_stats(rows: list[dict], fields: list[str]) -> dict[str, dict[str, float | int | None]]:
    """Compute Min, 25th, Mean, Median, 75th, Max across rows for each field."""
    out: dict[str, dict[str, float | int | None]] = {}
    for fld in fields:
        vals = sorted(v for r in rows if (v := _f(r.get(fld), 4)) is not None)
        if not vals:
            out[fld] = {"n": 0, "min": None, "p25": None, "mean": None, "median": None, "p75": None, "max": None}
            continue
        out[fld] = {
            "n": len(vals),
            "min": round(vals[0], 2),
            "p25": round(_quantile_inc(vals, 0.25), 2),
            "mean": round(sum(vals) / len(vals), 2),
            "median": round(_quantile_inc(vals, 0.50), 2),
            "p75": round(_quantile_inc(vals, 0.75), 2),
            "max": round(vals[-1], 2),
        }
    return out


# ---------------------------------------------------------------- Upstream Parsers & Fetchers

def _parse_oecd_sdmx(j: dict, valid_areas: set[str] | None = None) -> dict[str, dict[str, list[dict]]]:
    """Parse OECD SDMX-JSON (dimensionAtObservation=AllDimensions) into {measure: {iso3: [{t, v}]}}."""
    dims = j.get("structure", {}).get("dimensions", {}).get("observation", [])
    datasets = j.get("dataSets", [])
    if not dims or not datasets:
        return {}
    obs = datasets[0].get("observations", {})

    dim_idx = {d["id"]: i for i, d in enumerate(dims)}
    ref_i = dim_idx.get("REF_AREA")
    time_i = dim_idx.get("TIME_PERIOD")
    meas_i = dim_idx.get("MEASURE")
    if ref_i is None or time_i is None:
        return {}

    ref_vals = [v["id"] for v in dims[ref_i]["values"]]
    time_vals = [v["id"] for v in dims[time_i]["values"]]
    meas_vals = [v["id"] for v in dims[meas_i]["values"]] if meas_i is not None else ["VAL"]

    grouped: dict[str, dict[str, list[dict]]] = {}
    for key, arr in obs.items():
        if not arr or arr[0] is None:
            continue
        val = _f(arr[0], 3)
        if val is None:
            continue
        parts = [int(p) for p in key.split(":")]
        area = ref_vals[parts[ref_i]]
        if valid_areas and area not in valid_areas:
            continue
        period = time_vals[parts[time_i]]
        meas = meas_vals[parts[meas_i]] if meas_i is not None else "VAL"
        grouped.setdefault(meas, {}).setdefault(area, []).append({"t": period, "v": val})

    for meas_map in grouped.values():
        for pts in meas_map.values():
            pts.sort(key=lambda x: x["t"])
    return grouped


def _fetch_oecd_cli() -> dict[str, dict]:
    url = (
        "https://sdmx.oecd.org/public/rest/data/"
        "OECD.SDD.STES,DSD_STES@DF_CLI,4.1/.M.LI...AA...H"
        "?startPeriod=2023-06&dimensionAtObservation=AllDimensions"
    )
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    parsed = _parse_oecd_sdmx(r.json(), ISO3_SET)
    cli_map = parsed.get("LI", {})
    out: dict[str, dict] = {}
    for iso3, pts in cli_map.items():
        if not pts:
            continue
        cur = pts[-1]["v"]
        m3 = round(cur - pts[-4]["v"], 3) if len(pts) >= 4 else None
        m6 = round(cur - pts[-7]["v"], 3) if len(pts) >= 7 else None
        out[iso3] = {
            "cli": round(cur, 2),
            "cli3m": round(m3, 2) if m3 is not None else None,
            "cli6m": round(m6, 2) if m6 is not None else None,
            "cliAsOf": pts[-1]["t"],
            "cliSeries": pts[-24:],
        }
    return out


def _fetch_oecd_conf() -> dict[str, dict]:
    url = (
        "https://sdmx.oecd.org/public/rest/data/"
        "OECD.SDD.STES,DSD_STES@DF_CLI,4.1/.M.BCICP+CCICP...AA...H"
        "?startPeriod=2023-06&dimensionAtObservation=AllDimensions"
    )
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    parsed = _parse_oecd_sdmx(r.json(), ISO3_SET)
    bci_map = parsed.get("BCICP", {})
    cci_map = parsed.get("CCICP", {})
    out: dict[str, dict] = {}
    for iso3 in ISO3_SET:
        b_pts = bci_map.get(iso3, [])
        c_pts = cci_map.get(iso3, [])
        if not b_pts and not c_pts:
            continue
        entry: dict = {}
        if b_pts:
            cur_b = b_pts[-1]["v"]
            entry["bci"] = round(cur_b, 2)
            entry["bci3m"] = round(cur_b - b_pts[-4]["v"], 2) if len(b_pts) >= 4 else None
            entry["bci6m"] = round(cur_b - b_pts[-7]["v"], 2) if len(b_pts) >= 7 else None
            entry["bciAsOf"] = b_pts[-1]["t"]
            entry["bciSeries"] = b_pts[-24:]
        if c_pts:
            entry["cci"] = round(c_pts[-1]["v"], 2)
        out[iso3] = entry
    return out


def _fetch_oecd_10y() -> dict[str, dict]:
    url = (
        "https://sdmx.oecd.org/public/rest/data/"
        "OECD.SDD.STES,DSD_STES@DF_FINMARK,4.0/.M.IRLT.PA....."
        "?startPeriod=2025-01&dimensionAtObservation=AllDimensions"
    )
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    parsed = _parse_oecd_sdmx(r.json(), ISO3_SET)
    irlt = parsed.get("IRLT", {})
    out: dict[str, dict] = {}
    for iso3, pts in irlt.items():
        if pts:
            out[iso3] = {"y10": round(pts[-1]["v"], 2), "y10AsOf": pts[-1]["t"]}
    return out


def _parse_bis_sdmx(j: dict) -> dict[str, list[dict]]:
    """Parse BIS SDMX-JSON v2 into {ref_area: [{t, v}]}."""
    data = j.get("data", j)
    datasets = data.get("dataSets", [])
    struct = data.get("structure", {})
    if not datasets or not struct:
        return {}
    ds = datasets[0].get("series", {})
    ser_dims = struct.get("dimensions", {}).get("series", [])
    obs_dims = struct.get("dimensions", {}).get("observation", [])
    if not ser_dims or not obs_dims:
        return {}

    ref_idx = next((i for i, d in enumerate(ser_dims) if d["id"] == "REF_AREA"), None)
    if ref_idx is None:
        return {}
    ref_vals = [v["id"] for v in ser_dims[ref_idx]["values"]]
    dates = [v["id"] for v in obs_dims[0]["values"]]

    out: dict[str, list[dict]] = {}
    for skey, sbody in ds.items():
        parts = [int(p) for p in skey.split(":")]
        area = ref_vals[parts[ref_idx]]
        obs = sbody.get("observations", {})
        pts = []
        for idx_str, arr in sorted(obs.items(), key=lambda kv: int(kv[0])):
            idx_i = int(idx_str)
            v = _f(arr[0], 3) if arr else None
            if v is not None and idx_i < len(dates):
                pts.append({"t": dates[idx_i], "v": v})
        if pts:
            out[area] = pts
    return out


def _fetch_bis_cbpol() -> dict[str, dict]:
    codes = "+".join(sorted({c["bis_cb"] for c in COUNTRIES}))
    url = f"https://stats.bis.org/api/v2/data/dataflow/BIS/WS_CBPOL/1.0/M.{codes}?lastNObservations=3&format=sdmx-json"
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    parsed = _parse_bis_sdmx(r.json())
    return {
        area: {"policyRate": round(pts[-1]["v"], 2), "policyAsOf": pts[-1]["t"]}
        for area, pts in parsed.items()
        if pts
    }


def _fetch_bis_reer() -> dict[str, dict]:
    codes = "+".join(c["iso2"] for c in COUNTRIES)
    url = f"https://stats.bis.org/api/v2/data/dataflow/BIS/WS_EER/1.0/M.R.B.{codes}?lastNObservations=120&format=sdmx-json"
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    parsed = _parse_bis_sdmx(r.json())
    out: dict[str, dict] = {}
    for iso2, pts in parsed.items():
        iso3 = ISO2_TO_ISO3.get(iso2)
        if not iso3 or not pts:
            continue
        vals = [p["v"] for p in pts]
        cur = vals[-1]
        avg10y = sum(vals) / len(vals)
        dev = (cur / avg10y - 1.0) * 100.0
        out[iso3] = {
            "reer": round(cur, 1),
            "reerAvg10y": round(avg10y, 1),
            "reerVs10yPct": round(dev, 1),
            "reerValuation": "Rich" if dev >= 8.0 else ("Cheap" if dev <= -8.0 else "Near fair"),
            "reerSeries": [{"t": p["t"], "v": round(p["v"], 2)} for p in pts[-24:]],
        }
    return out


def _parse_eurostat_hicp(j: dict) -> dict[str, dict]:
    """Parse Eurostat JSON-stat response into {iso3: {hicpYoy, hicpAsOf}}."""
    dims = j.get("dimension", {})
    ids = j.get("id", [])
    sizes = j.get("size", [])
    vals = j.get("value", {})
    if not dims or "geo" not in dims or "time" not in dims or not vals:
        return {}

    geo_cat = dims["geo"]["category"]["index"]
    time_cat = dims["time"]["category"]["index"]
    time_rev = {idx: label for label, idx in time_cat.items()}
    n_time = sizes[ids.index("time")]

    out: dict[str, dict] = {}
    for geo_code, g_idx in geo_cat.items():
        iso3 = ISO2_TO_ISO3.get(geo_code)
        if not iso3:
            continue
        best_t = None
        best_v = None
        for t_idx in range(n_time - 1, -1, -1):
            flat_key = str(g_idx * n_time + t_idx)
            if flat_key in vals and vals[flat_key] is not None:
                v = _f(vals[flat_key], 2)
                if v is not None:
                    best_t = time_rev.get(t_idx)
                    best_v = v
                    break
        if best_v is not None:
            out[iso3] = {"hicpYoy": best_v, "hicpAsOf": best_t}
    return out


def _fetch_eurostat_hicp() -> dict[str, dict]:
    eu_codes = "+".join(c["iso2"] for c in COUNTRIES if c["region"] == "Europe" and c["iso2"] not in ("GB", "CH"))
    url = f"https://ec.europa.eu/eurostat/api/dissemination/sdmx/2.1/data/prc_hicp_manr/M.RCH_A.CP00.{eu_codes}?startPeriod=2025-06&format=JSON"
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    return _parse_eurostat_hicp(r.json())


def _fetch_weo_ind(ind_code: str) -> dict[str, dict[str, float]]:
    isos = "+".join(c["iso3"] for c in COUNTRIES)
    for vintage in ("WEO:2025-04", "WEO:2024-10"):
        url = f"https://api.db.nomics.world/v22/series/IMF/{vintage}/{isos}.{ind_code}?observations=1&limit=100"
        r = requests.get(url, headers=UA, timeout=20)
        if r.ok:
            docs = r.json().get("series", {}).get("docs", [])
            if docs:
                out: dict[str, dict[str, float]] = {}
                for d in docs:
                    iso = d.get("dimensions", {}).get("weo-country") or d.get("series_code", "").split(".")[0]
                    periods = d.get("period", [])
                    vals = d.get("value", [])
                    out[iso] = {str(p): _f(v, 2) for p, v in zip(periods, vals) if _f(v, 2) is not None}
                return out
    return {}


def _parse_wb(payload: list) -> dict[str, float]:
    """Parse World Bank v2 JSON [meta, rows] keeping most recent non-null value per ISO3."""
    if not isinstance(payload, list) or len(payload) < 2 or not isinstance(payload[1], list):
        return {}
    by_iso: dict[str, tuple[int, float]] = {}
    for row in payload[1]:
        iso3 = row.get("countryiso3code")
        val = _f(row.get("value"), 4)
        yr_str = row.get("date")
        if not iso3 or val is None or not yr_str:
            continue
        try:
            yr = int(yr_str)
        except ValueError:
            continue
        prev = by_iso.get(iso3)
        if prev is None or yr > prev[0]:
            by_iso[iso3] = (yr, val)
    return {iso: val for iso, (_, val) in by_iso.items()}


def _fetch_wb_ind(ind_code: str) -> dict[str, float]:
    isos = ";".join(c["iso3"] for c in COUNTRIES)
    url = f"https://api.worldbank.org/v2/country/{isos}/indicator/{ind_code}?format=json&mrv=5&per_page=200"
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    return _parse_wb(r.json())


def _fetch_etfs() -> dict[str, dict]:
    syms = [c["etf"] for c in COUNTRIES]
    df = yf.download(syms, period="15mo", interval="1d", progress=False, auto_adjust=True, group_by="column", threads=True)["Close"]
    if isinstance(df, pd.Series):
        df = df.to_frame(name=syms[0])
    df.index = pd.to_datetime(df.index).tz_localize(None).normalize()
    df = df[~df.index.duplicated(keep="last")].sort_index()
    yr_start = pd.Timestamp(date(date.today().year, 1, 1))

    out: dict[str, dict] = {}
    for sym in syms:
        if sym not in df.columns:
            continue
        s = df[sym].dropna()
        if len(s) < 2:
            continue
        last = float(s.iloc[-1])
        m1_idx = max(0, len(s) - 22)
        y1_idx = max(0, len(s) - 253)
        ytd_s = s[s.index < yr_start]
        ytd_base = float(ytd_s.iloc[-1]) if len(ytd_s) else float(s.iloc[0])
        out[sym] = {
            "etfPrice": round(last, 2),
            "etf1m": round((last / float(s.iloc[m1_idx]) - 1.0) * 100.0, 1) if float(s.iloc[m1_idx]) else None,
            "etfYtd": round((last / ytd_base - 1.0) * 100.0, 1) if ytd_base else None,
            "etf1y": round((last / float(s.iloc[y1_idx]) - 1.0) * 100.0, 1) if len(s) >= 200 and float(s.iloc[y1_idx]) else None,
        }
    return out


def _safe(fn, *args, default=None):
    """Run fetcher safely without leaking URLs/keys in exceptions."""
    try:
        return fn(*args)
    except Exception:
        return {} if default is None else default


def _build_atlas() -> dict:
    cur_yr = str(date.today().year)
    nxt_yr = str(date.today().year + 1)

    with ThreadPoolExecutor(max_workers=12) as pool:
        f_cli = pool.submit(_safe, _fetch_oecd_cli)
        f_conf = pool.submit(_safe, _fetch_oecd_conf)
        f_10y = pool.submit(_safe, _fetch_oecd_10y)
        f_cb = pool.submit(_safe, _fetch_bis_cbpol)
        f_reer = pool.submit(_safe, _fetch_bis_reer)
        f_hicp = pool.submit(_safe, _fetch_eurostat_hicp)
        f_etf = pool.submit(_safe, _fetch_etfs)
        f_weo = {k: pool.submit(_safe, _fetch_weo_ind, code) for k, code in WEO_INDS.items()}
        f_wb = {k: pool.submit(_safe, _fetch_wb_ind, code) for k, code in WB_INDS.items()}

    cli_data = f_cli.result()
    conf_data = f_conf.result()
    y10_data = f_10y.result()
    cb_data = f_cb.result()
    reer_data = f_reer.result()
    hicp_data = f_hicp.result()
    etf_data = f_etf.result()
    weo = {k: f.result() for k, f in f_weo.items()}
    wb = {k: f.result() for k, f in f_wb.items()}

    def pick_weo(table: dict, iso3: str, yr: str):
        d = table.get(iso3, {})
        if yr in d:
            return d[yr]
        for fb in (str(int(yr) - 1), "2025", "2024"):
            if fb in d:
                return d[fb]
        return None

    rows: list[dict] = []
    latest_dates: list[str] = []

    for meta in COUNTRIES:
        iso3 = meta["iso3"]
        c = dict(meta)

        # OECD CLI / BCI / CCI / 10Y
        cli_info = cli_data.get(iso3, {})
        conf_info = conf_data.get(iso3, {})
        y10_info = y10_data.get(iso3, {})
        c.update(cli_info)
        c.update(conf_info)
        c.update(y10_info)
        if c.get("cliAsOf"):
            latest_dates.append(c["cliAsOf"])

        # Cycle phase from CLI, falling back to BCI
        c["phase"] = classify_phase(c.get("cli"), c.get("cli3m")) or classify_phase(c.get("bci"), c.get("bci3m"))
        c["phaseBci"] = classify_phase(c.get("bci"), c.get("bci3m"))

        # BIS Policy Rate & REER
        c.update(cb_data.get(meta["bis_cb"], {}))
        c.update(reer_data.get(iso3, {}))

        # Eurostat HICP
        c.update(hicp_data.get(iso3, {}))

        # IMF WEO
        c["gdpCur"] = pick_weo(weo["gdp"], iso3, cur_yr)
        c["gdpNext"] = pick_weo(weo["gdp"], iso3, nxt_yr)
        c["cpiCur"] = pick_weo(weo["cpi"], iso3, cur_yr)
        c["cpiNext"] = pick_weo(weo["cpi"], iso3, nxt_yr)
        c["unemp"] = pick_weo(weo["unemp"], iso3, cur_yr)
        c["debtGdp"] = pick_weo(weo["debt"], iso3, cur_yr)
        c["fiscalBal"] = pick_weo(weo["fiscal"], iso3, cur_yr)
        c["currAcctGdp"] = pick_weo(weo["ca"], iso3, cur_yr)
        gdppc = pick_weo(weo["gdppc"], iso3, cur_yr)
        c["gdppcK"] = round(gdppc / 1000.0, 1) if gdppc is not None else None

        # World Bank Structural
        gdp_usd = wb["gdpUsd"].get(iso3)
        c["gdpUsdT"] = round(gdp_usd / 1e12, 2) if gdp_usd is not None else None
        fx_m = wb["fxResMonths"].get(iso3)
        c["fxResMonths"] = round(fx_m, 1) if fx_m is not None else None
        wa = wb["workingAgePct"].get(iso3)
        c["workingAgePct"] = round(wa, 1) if wa is not None else None
        trd = wb["tradeGdpPct"].get(iso3)
        c["tradeGdpPct"] = round(trd, 1) if trd is not None else None

        # Country ETF
        c.update(etf_data.get(meta["etf"], {}))

        # Derived metrics
        cpi_live = c.get("hicpYoy") if c.get("hicpYoy") is not None else c.get("cpiCur")
        c["cpiLive"] = round(cpi_live, 2) if cpi_live is not None else None
        c["cpiSource"] = "Eurostat HICP" if c.get("hicpYoy") is not None else "IMF WEO"

        pol = c.get("policyRate")
        c["realRate"] = round(pol - c["cpiLive"], 2) if (pol is not None and c["cpiLive"] is not None) else None
        y10 = c.get("y10")
        c["termSpread"] = round(y10 - pol, 2) if (y10 is not None and pol is not None) else None

        rows.append(c)

    # Regional Comps Summary (medians across each region + DM / EM / All)
    reg_fields = [
        "cli", "bci", "gdpCur", "cpiLive", "unemp",
        "policyRate", "realRate", "y10", "debtGdp",
        "fiscalBal", "currAcctGdp", "reerVs10yPct", "etfYtd",
    ]
    regional_summary = []
    for label, pred in (
        [("North America", lambda r: r["region"] == "North America")]
        + [("Europe", lambda r: r["region"] == "Europe")]
        + [("Asia-Pacific", lambda r: r["region"] == "Asia-Pacific")]
        + [("LATAM", lambda r: r["region"] == "LATAM")]
        + [("EMEA", lambda r: r["region"] == "EMEA")]
        + [("Developed (DM)", lambda r: r["group"] == "DM")]
        + [("Emerging (EM)", lambda r: r["group"] == "EM")]
        + [("All Economies", lambda r: True)]
    ):
        sub = [r for r in rows if pred(r)]
        st = compute_comps_stats(sub, reg_fields)
        regional_summary.append({
            "label": label,
            "count": len(sub),
            "kind": "tier" if label in ("Developed (DM)", "Emerging (EM)", "All Economies") else "region",
            "medians": {k: st[k]["median"] for k in reg_fields},
        })

    as_of = max(latest_dates) if latest_dates else date.today().isoformat()[:7]
    return {
        "asOf": as_of,
        "year": cur_yr,
        "nextYear": nxt_yr,
        "regions": REGIONS,
        "countries": rows,
        "regionalSummary": regional_summary,
        "sources": [
            "OECD SDMX (CLI, BCI/CCI, 10Y Yields)",
            "BIS SDMX (Policy Rates, 10Y REER)",
            "Eurostat (HICP Inflation)",
            "IMF WEO via DBnomics",
            "World Bank v2",
            "Yahoo Finance (Country ETFs)",
        ],
    }


@router.get("/atlas")
def get_atlas():
    """Return Global Macro Atlas dataset (cached 6h, stale-while-revalidate)."""
    data, stale = saved("global-atlas", 6 * 3600, _build_atlas)
    return {**data, "stale": stale}


def prewarm():
    """Prewarm Global Macro Atlas cache in background."""
    warm("global-atlas", 6 * 3600, _build_atlas)
