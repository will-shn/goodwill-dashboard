"""Cross-asset regimes, CFTC COT positioning, US Net Liquidity & NY Fed/Treasury plumbing,
IMF Sovereign Macroeconomic Scorecard, BIS Real Effective Exchange Rates (REER), and Crypto Market Pulse.

All sources are 100% free with no new API keys or accounts required:
  - CFTC Socrata Open Data (publicreporting.cftc.gov)
  - Federal Reserve Bank of New York Markets API (markets.newyorkfed.org)
  - US Treasury Fiscal Data API (api.fiscaldata.treasury.gov) + FRED (existing key)
  - IMF World Economic Outlook via DBnomics (api.db.nomics.world)
  - Bank for International Settlements SDMX v2 API (stats.bis.org)
  - CoinGecko Global + Alternative.me Fear & Greed + DeFiLlama Stablecoins
  - Yahoo Finance (yfinance) for cross-asset return correlations
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import math

import numpy as np
import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter, HTTPException

from cache import saved, warm
from macro import _fred, fred_key

router = APIRouter(prefix="/api/cross")
UA = {"User-Agent": "Mozilla/5.0"}


def _f(x, d: int = 2):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return round(v, d) if math.isfinite(v) else None


# ---------------------------------------------------------------- 1. Cross-Asset Correlation Matrix
CORR_ASSETS = [
    ("SPY", "S&P 500", "Equities"),
    ("QQQ", "Nasdaq 100", "Equities"),
    ("XIC.TO", "Canada TSX", "Equities"),
    ("TLT", "US 20Y+ Treasuries", "Rates"),
    ("HYG", "US High Yield", "Credit"),
    ("GC=F", "Gold", "Commodities"),
    ("CL=F", "WTI Crude", "Commodities"),
    ("DX-Y.NYB", "US Dollar (DXY)", "FX"),
    ("CAD=X", "USD/CAD", "FX"),
    ("BTC-USD", "Bitcoin", "Crypto"),
]


def _build_correlations() -> dict:
    syms = [s for s, _, _ in CORR_ASSETS]
    df = yf.download(syms, period="2y", interval="1d", progress=False, auto_adjust=True, group_by="column", threads=True)["Close"]
    df.index = pd.to_datetime(df.index).tz_localize(None).normalize()
    df = df[~df.index.duplicated(keep="last")].sort_index().ffill()
    # Keep business days so weekend crypto ticks don't create flat 0-return rows for traditional assets
    df = df[df.index.dayofweek < 5].dropna(how="all")
    rets = np.log(df / df.shift(1)).dropna(how="all")

    matrices: dict[str, list[list[float | None]]] = {}
    for label, win in (("30D", 30), ("90D", 90), ("1Y", 252)):
        sub = rets.iloc[-win:]
        cmat = sub.corr()
        mat = []
        for s1, _, _ in CORR_ASSETS:
            row = []
            for s2, _, _ in CORR_ASSETS:
                val = cmat.loc[s1, s2] if (s1 in cmat.index and s2 in cmat.columns) else None
                row.append(_f(val, 2))
            mat.append(row)
        matrices[label] = mat

    # Rolling 60-day regime correlations
    roll_pairs = {}
    for key, a, b in (("spx_tlt", "SPY", "TLT"), ("spx_dxy", "SPY", "DX-Y.NYB"), ("spx_gold", "SPY", "GC=F"), ("oil_cad", "CL=F", "CAD=X")):
        if a in rets and b in rets:
            rc = rets[a].rolling(60).corr(rets[b]).dropna()
            roll_pairs[key] = [{"t": idx.date().isoformat(), "v": _f(v, 3)} for idx, v in rc.items()]

    return {
        "asOf": df.index[-1].date().isoformat() if len(df) else date.today().isoformat(),
        "assets": [{"symbol": s, "label": lbl, "group": grp} for s, lbl, grp in CORR_ASSETS],
        "matrices": matrices,
        "regimes": roll_pairs,
    }


@router.get("/correlations")
def get_correlations():
    data, stale = saved("cross-corr", 1800, _build_correlations)
    return {**data, "stale": stale}


# ---------------------------------------------------------------- 2. CFTC Commitment of Traders (COT)
# (code, name, group, matching_yahoo_symbols)
COT_CONTRACTS = [
    ("13874A", "S&P 500 E-Mini", "Equities", ["ES=F", "^GSPC", "SPY"]),
    ("20974+", "Nasdaq-100", "Equities", ["NQ=F", "^IXIC", "QQQ"]),
    ("042601", "US 2Y T-Note", "Rates", ["ZT=F", "^IRX"]),
    ("044601", "US 5Y T-Note", "Rates", ["ZF=F", "^FVX"]),
    ("043602", "US 10Y T-Note", "Rates", ["ZN=F", "^TNX"]),
    ("020601", "US 30Y T-Bond", "Rates", ["ZB=F", "^TYX"]),
    ("134741", "SOFR 3-Month", "Rates", ["SR3=F"]),
    ("099741", "Euro FX (EUR)", "FX", ["EURUSD=X", "6E=F"]),
    ("090741", "Canadian Dollar (CAD)", "FX", ["CAD=X", "USDCAD=X", "6C=F"]),
    ("097741", "Japanese Yen (JPY)", "FX", ["JPY=X", "USDJPY=X", "6J=F"]),
    ("096742", "British Pound (GBP)", "FX", ["GBPUSD=X", "6B=F"]),
    ("092741", "Swiss Franc (CHF)", "FX", ["CHF=X", "USDCHF=X"]),
    ("232741", "Australian Dollar (AUD)", "FX", ["AUDUSD=X", "6A=F"]),
    ("095741", "Mexican Peso (MXN)", "FX", ["MXN=X", "USDMXN=X"]),
    ("088691", "Gold (COMEX)", "Commodities", ["GC=F", "GOLD"]),
    ("084691", "Silver (COMEX)", "Commodities", ["SI=F"]),
    ("085692", "Copper (COMEX)", "Commodities", ["HG=F"]),
    ("067651", "WTI Crude Oil (NYMEX)", "Commodities", ["CL=F"]),
    ("023651", "Natural Gas (NYMEX)", "Commodities", ["NG=F"]),
]


def _build_cot() -> dict:
    codes = ",".join(f"'{c}'" for c, _, _, _ in COT_CONTRACTS)
    cutoff = (date.today() - timedelta(days=365 * 3 + 30)).isoformat()
    r = requests.get(
        "https://publicreporting.cftc.gov/resource/6dca-aqww.json",
        params={
            "$select": "cftc_contract_market_code,report_date_as_yyyy_mm_dd,open_interest_all,"
                       "noncomm_positions_long_all,noncomm_positions_short_all,"
                       "comm_positions_long_all,comm_positions_short_all",
            "$where": f"cftc_contract_market_code in ({codes}) AND report_date_as_yyyy_mm_dd >= '{cutoff}'",
            "$order": "report_date_as_yyyy_mm_dd ASC",
            "$limit": 5000,
        },
        headers=UA,
        timeout=25,
    )
    r.raise_for_status()
    raw = r.json()

    by_code: dict[str, list[dict]] = {}
    for item in raw:
        c = item.get("cftc_contract_market_code")
        dt = str(item.get("report_date_as_yyyy_mm_dd", ""))[:10]
        oi = _f(item.get("open_interest_all"), 0)
        nl = _f(item.get("noncomm_positions_long_all"), 0)
        ns = _f(item.get("noncomm_positions_short_all"), 0)
        cl = _f(item.get("comm_positions_long_all"), 0)
        cs = _f(item.get("comm_positions_short_all"), 0)
        if not c or not dt or not oi or oi <= 0 or nl is None or ns is None:
            continue
        net = nl - ns
        comm_net = (cl - cs) if (cl is not None and cs is not None) else None
        pct_oi = net / oi * 100.0
        by_code.setdefault(c, []).append({
            "date": dt,
            "oi": int(oi),
            "netSpec": int(net),
            "netComm": int(comm_net) if comm_net is not None else None,
            "pctOi": round(pct_oi, 2),
        })

    contracts = []
    report_date = None
    for code, label, grp, syms in COT_CONTRACTS:
        pts = by_code.get(code, [])
        if not pts:
            continue
        # Deduplicate dates if any
        dedup = {p["date"]: p for p in pts}
        pts = [dedup[k] for k in sorted(dedup)]
        last = pts[-1]
        prev = pts[-2] if len(pts) > 1 else last
        if report_date is None or last["date"] > report_date:
            report_date = last["date"]
        pct_vals = [p["pctOi"] for p in pts]
        pctile = round(sum(1 for v in pct_vals if v <= last["pctOi"]) / len(pct_vals) * 100.0, 1)
        crowd = "Crowded Long" if pctile >= 85 else ("Crowded Short" if pctile <= 15 else "Neutral")
        contracts.append({
            "code": code,
            "name": label,
            "group": grp,
            "symbols": syms,
            "reportDate": last["date"],
            "openInterest": last["oi"],
            "netSpec": last["netSpec"],
            "chg1w": last["netSpec"] - prev["netSpec"],
            "netComm": last["netComm"],
            "pctOi": last["pctOi"],
            "percentile3y": pctile,
            "signal": crowd,
            "series": [{"t": p["date"], "net": p["netSpec"], "pctOi": p["pctOi"]} for p in pts[-156:]],
        })

    return {"reportDate": report_date, "contracts": contracts}


@router.get("/cot")
def get_cot(symbol: str = ""):
    data, stale = saved("cross-cot", 6 * 3600, _build_cot)
    if symbol:
        s = symbol.strip().upper()
        hit = next((c for c in data.get("contracts", []) if s in c.get("symbols", [])), None)
        return {"reportDate": data.get("reportDate"), "contract": hit, "stale": stale}
    return {**data, "stale": stale}


# ---------------------------------------------------------------- 3. US Liquidity & Funding Plumbing
def _build_liquidity() -> dict:
    out: dict = {"plumbing": {}, "series": []}

    def fetch_sofr():
        return requests.get("https://markets.newyorkfed.org/api/rates/secured/sofr/last/5.json", headers=UA, timeout=15).json()

    def fetch_effr():
        return requests.get("https://markets.newyorkfed.org/api/rates/unsecured/effr/last/5.json", headers=UA, timeout=15).json()

    def fetch_rrp():
        start = (date.today() - timedelta(days=45)).isoformat()
        return requests.get(f"https://markets.newyorkfed.org/api/rp/reverserepo/propositions/search.json?startDate={start}", headers=UA, timeout=15).json()

    def fetch_tga():
        return requests.get("https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/accounting/dts/operating_cash_balance?sort=-record_date&page[size]=15", headers=UA, timeout=15).json()

    def fetch_debt():
        return requests.get("https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=5", headers=UA, timeout=15).json()

    with ThreadPoolExecutor(max_workers=5) as pool:
        f_sofr = pool.submit(fetch_sofr)
        f_effr = pool.submit(fetch_effr)
        f_rrp = pool.submit(fetch_rrp)
        f_tga = pool.submit(fetch_tga)
        f_debt = pool.submit(fetch_debt)

    plumb: dict = {}
    try:
        sr = f_sofr.result().get("refRates", [])
        if sr:
            plumb["sofr"] = _f(sr[0].get("percentRate"), 2)
            plumb["sofrVolB"] = _f(sr[0].get("volumeInBillions"), 0)
            plumb["sofrDate"] = sr[0].get("effectiveDate")
    except Exception:
        pass
    try:
        er = f_effr.result().get("refRates", [])
        if er:
            plumb["effr"] = _f(er[0].get("percentRate"), 2)
            plumb["effrVolB"] = _f(er[0].get("volumeInBillions"), 0)
    except Exception:
        pass
    if plumb.get("sofr") is not None and plumb.get("effr") is not None:
        plumb["sofrEffrBp"] = round((plumb["sofr"] - plumb["effr"]) * 100, 1)

    try:
        ops = f_rrp.result().get("repo", {}).get("operations", [])
        if ops:
            ops_sorted = sorted(ops, key=lambda x: x.get("operationDate", ""), reverse=True)
            amt = _f(ops_sorted[0].get("totalAmtAccepted"), 0)
            plumb["onRrpB"] = round(amt / 1e9, 2) if amt is not None else None
            plumb["onRrpDate"] = ops_sorted[0].get("operationDate")
    except Exception:
        pass

    try:
        tga_rows = f_tga.result().get("data", [])
        for r in tga_rows:
            if "TGA" in str(r.get("account_type", "")):
                bal_m = _f(r.get("close_today_bal")) or _f(r.get("open_today_bal"))
                if bal_m is not None:
                    plumb["tgaB"] = round(bal_m / 1000.0, 1)
                    plumb["tgaDate"] = r.get("record_date")
                    break
    except Exception:
        pass

    try:
        d_rows = f_debt.result().get("data", [])
        if d_rows:
            tot = _f(d_rows[0].get("tot_pub_debt_out_amt"), 0)
            pub = _f(d_rows[0].get("debt_held_public_amt"), 0)
            plumb["usDebtT"] = round(tot / 1e12, 2) if tot else None
            plumb["usPublicDebtT"] = round(pub / 1e12, 2) if pub else None
            plumb["debtDate"] = d_rows[0].get("record_date")
    except Exception:
        pass

    out["plumbing"] = plumb

    # Net Liquidity time series (3 years weekly): Fed Assets (WALCL, $M) - TGA (WTREGEN, $M or $B) - ON RRP (RRPONTSYD, $B)
    if fred_key():
        try:
            with ThreadPoolExecutor(max_workers=4) as pool:
                f_walcl = pool.submit(_fred, "WALCL")      # $ Millions, weekly Wed
                f_tga_s = pool.submit(_fred, "WTREGEN")    # $ Millions/Billions, weekly Wed
                f_rrp_s = pool.submit(_fred, "RRPONTSYD")  # $ Billions, daily
                f_spx = pool.submit(lambda: yf.Ticker("^GSPC").history(period="3y", interval="1d")["Close"])
            walcl_t = f_walcl.result() / 1e6     # -> $ Trillions
            wtregen_raw = f_tga_s.result()
            # WTREGEN on FRED is in $ Billions (or $ Millions before 2021 — check scale)
            tga_t = wtregen_raw / (1e6 if wtregen_raw.iloc[-1] > 10000 else 1e3)
            rrp_t = f_rrp_s.result() / 1e3       # -> $ Trillions
            spx = f_spx.result()
            spx.index = pd.to_datetime(spx.index).tz_localize(None).normalize()

            comb = pd.DataFrame({"fed": walcl_t, "tga": tga_t, "rrp": rrp_t, "spx": spx}).sort_index().ffill().dropna()
            # Resample weekly so chart is crisp
            wk = comb.resample("W-WED").last().dropna().iloc[-156:]
            wk["netLiq"] = wk["fed"] - wk["tga"] - wk["rrp"]
            if len(wk):
                plumb["fedAssetsT"] = round(float(wk["fed"].iloc[-1]), 2)
                plumb["netLiquidityT"] = round(float(wk["netLiq"].iloc[-1]), 2)
                plumb["netLiqChg4wB"] = round(float(wk["netLiq"].iloc[-1] - wk["netLiq"].iloc[-5]) * 1000, 0) if len(wk) >= 5 else None
            out["series"] = [
                {
                    "t": idx.date().isoformat(),
                    "netLiq": round(float(row["netLiq"]), 3),
                    "fed": round(float(row["fed"]), 3),
                    "tga": round(float(row["tga"]), 3),
                    "rrp": round(float(row["rrp"]), 3),
                    "spx": round(float(row["spx"]), 1),
                }
                for idx, row in wk.iterrows()
            ]
        except Exception:
            pass

    return out


@router.get("/liquidity")
def get_liquidity():
    data, stale = saved("cross-liq", 2 * 3600, _build_liquidity)
    return {**data, "stale": stale}


# ---------------------------------------------------------------- 4. Global Sovereign Scorecard (IMF WEO via DBnomics)
SOV_COUNTRIES = [
    ("USA", "United States", "USD"),
    ("CAN", "Canada", "CAD"),
    ("DEU", "Germany (Euro area)", "EUR"),
    ("FRA", "France (Euro area)", "EUR"),
    ("GBR", "United Kingdom", "GBP"),
    ("JPN", "Japan", "JPY"),
    ("CHN", "China", "CNY"),
    ("IND", "India", "INR"),
    ("AUS", "Australia", "AUD"),
    ("CHE", "Switzerland", "CHF"),
]
WEO_INDS = {
    "gdp": "NGDP_RPCH",       # Real GDP growth %
    "cpi": "PCPIPCH",         # Inflation, average consumer prices %
    "debt": "GGXWDG_NGDP",    # General govt gross debt % GDP
    "ca": "BCA_NGDPD",        # Current account balance % GDP
    "unemp": "LUR",           # Unemployment rate %
}


def _fetch_weo_indicator(ind_code: str) -> dict[str, dict[str, float]]:
    isos = "+".join(c for c, _, _ in SOV_COUNTRIES)
    # Try latest WEO vintages in order
    for vintage in ("WEO:2025-04", "WEO:2024-10"):
        url = f"https://api.db.nomics.world/v22/series/IMF/{vintage}/{isos}.{ind_code}?observations=1&limit=50"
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


def _build_sovereign() -> dict:
    cur_yr = str(date.today().year)
    nxt_yr = str(date.today().year + 1)
    with ThreadPoolExecutor(max_workers=5) as pool:
        futs = {k: pool.submit(_fetch_weo_indicator, code) for k, code in WEO_INDS.items()}
    res = {k: f.result() for k, f in futs.items()}

    def pick(table: dict, iso: str, yr: str):
        d = table.get(iso, {})
        if yr in d:
            return d[yr]
        # Fallback to closest recent year
        for fallback in (str(int(yr) - 1), "2026", "2025"):
            if fallback in d:
                return d[fallback]
        return None

    rows = []
    for iso, name, ccy in SOV_COUNTRIES:
        rows.append({
            "iso": iso,
            "country": name,
            "currency": ccy,
            "gdpCur": pick(res["gdp"], iso, cur_yr),
            "gdpNext": pick(res["gdp"], iso, nxt_yr),
            "cpiCur": pick(res["cpi"], iso, cur_yr),
            "cpiNext": pick(res["cpi"], iso, nxt_yr),
            "unemp": pick(res["unemp"], iso, cur_yr),
            "debtGdp": pick(res["debt"], iso, cur_yr),
            "currAcctGdp": pick(res["ca"], iso, cur_yr),
        })
    return {"year": cur_yr, "nextYear": nxt_yr, "source": "IMF World Economic Outlook (via DBnomics)", "rows": rows}


@router.get("/sovereign")
def get_sovereign():
    data, stale = saved("cross-sov", 12 * 3600, _build_sovereign)
    return {**data, "stale": stale}


# ---------------------------------------------------------------- 5. BIS Real Effective Exchange Rates (REER)
REER_AREAS = {
    "US": ("USD", "US Dollar"),
    "CA": ("CAD", "Canadian Dollar"),
    "XM": ("EUR", "Euro"),
    "JP": ("JPY", "Japanese Yen"),
    "GB": ("GBP", "British Pound"),
    "CH": ("CHF", "Swiss Franc"),
    "AU": ("AUD", "Australian Dollar"),
    "CN": ("CNY", "Chinese Renminbi"),
}


def _build_reer() -> dict:
    codes = "+".join(REER_AREAS.keys())
    url = f"https://stats.bis.org/api/v2/data/dataflow/BIS/WS_EER/1.0/M.R.B.{codes}?lastNObservations=120&format=sdmx-json"
    r = requests.get(url, headers=UA, timeout=20)
    r.raise_for_status()
    j = r.json()["data"]
    ds = j["dataSets"][0]["series"]
    ser_dims = j["structure"]["dimensions"]["series"]
    obs_dims = j["structure"]["dimensions"]["observation"][0]["values"]
    dates = [v["id"] for v in obs_dims]

    ref_idx = next(i for i, d in enumerate(ser_dims) if d["id"] == "REF_AREA")
    ref_vals = [v["id"] for v in ser_dims[ref_idx]["values"]]

    currencies = []
    as_of = dates[-1] if dates else None
    for skey, sbody in ds.items():
        parts = [int(x) for x in skey.split(":")]
        area = ref_vals[parts[ref_idx]]
        if area not in REER_AREAS:
            continue
        ccy, name = REER_AREAS[area]
        obs = sbody.get("observations", {})
        pts = []
        for idx_str, val_arr in sorted(obs.items(), key=lambda kv: int(kv[0])):
            idx_i = int(idx_str)
            v = _f(val_arr[0], 2)
            if v is not None and idx_i < len(dates):
                pts.append({"t": dates[idx_i], "v": v})
        if not pts:
            continue
        vals = [p["v"] for p in pts]
        cur = vals[-1]
        avg10y = sum(vals) / len(vals)
        dev_pct = (cur / avg10y - 1.0) * 100.0
        yr_ago = vals[-13] if len(vals) >= 13 else vals[0]
        chg_1y = (cur / yr_ago - 1.0) * 100.0
        currencies.append({
            "currency": ccy,
            "name": name,
            "reer": cur,
            "avg10y": round(avg10y, 2),
            "vsAvg10yPct": round(dev_pct, 1),
            "chg1yPct": round(chg_1y, 1),
            "valuation": "Rich" if dev_pct >= 8 else ("Cheap" if dev_pct <= -8 else "Near fair"),
            "series": pts,
        })

    currencies.sort(key=lambda x: x["vsAvg10yPct"], reverse=True)
    return {"asOf": as_of, "currencies": currencies}


@router.get("/reer")
def get_reer():
    data, stale = saved("cross-reer", 24 * 3600, _build_reer)
    return {**data, "stale": stale}


# ---------------------------------------------------------------- 6. Crypto Market Pulse (CoinGecko + Fear & Greed + DeFiLlama)
def _build_crypto_pulse() -> dict:
    def fetch_cg():
        return requests.get("https://api.coingecko.com/api/v3/global", headers=UA, timeout=15).json()

    def fetch_fng():
        return requests.get("https://api.alternative.me/fng/?limit=90", headers=UA, timeout=15).json()

    def fetch_stable():
        return requests.get("https://stablecoins.llama.fi/stablecoincharts/all", headers=UA, timeout=20).json()

    with ThreadPoolExecutor(max_workers=3) as pool:
        f_cg = pool.submit(fetch_cg)
        f_fng = pool.submit(fetch_fng)
        f_st = pool.submit(fetch_stable)

    global_info: dict = {}
    try:
        gd = f_cg.result().get("data", {})
        mcap_usd = _f(gd.get("total_market_cap", {}).get("usd"), 0)
        vol_usd = _f(gd.get("total_volume", {}).get("usd"), 0)
        pct_mcap = gd.get("market_cap_percentage", {})
        global_info = {
            "totalMcapUsd": mcap_usd,
            "totalVol24hUsd": vol_usd,
            "mcapChg24hPct": _f(gd.get("market_cap_change_percentage_24h_usd"), 2),
            "btcDomPct": _f(pct_mcap.get("btc"), 1),
            "ethDomPct": _f(pct_mcap.get("eth"), 1),
            "solDomPct": _f(pct_mcap.get("sol"), 1),
            "activeCoins": gd.get("active_cryptocurrencies"),
        }
    except Exception:
        pass

    fng: dict = {"score": None, "label": None, "series": []}
    try:
        fd = f_fng.result().get("data", [])
        if fd:
            fng["score"] = int(fd[0]["value"])
            fng["label"] = fd[0].get("value_classification")
            pts = []
            for item in reversed(fd):
                ts = int(item["timestamp"])
                dt = datetime.utcfromtimestamp(ts).strftime("%Y-%m-%d")
                pts.append({"t": dt, "v": int(item["value"])})
            fng["series"] = pts
    except Exception:
        pass

    stables: dict = {"totalUsd": None, "chg30dPct": None, "series": []}
    try:
        sd = f_st.result()
        if isinstance(sd, list) and sd:
            tail = sd[-365:]
            pts = []
            for item in tail[::3] + ([tail[-1]] if tail[-1] not in tail[::3] else []):
                ts = int(item["date"])
                val = _f((item.get("totalCirculatingUSD") or {}).get("peggedUSD"), 0)
                if val:
                    pts.append({"t": datetime.utcfromtimestamp(ts).strftime("%Y-%m-%d"), "b": round(val / 1e9, 2)})
            if pts:
                cur_b = pts[-1]["b"]
                m30_b = _f((sd[-31].get("totalCirculatingUSD") or {}).get("peggedUSD"), 0) if len(sd) > 31 else None
                stables["totalB"] = cur_b
                stables["chg30dPct"] = round((cur_b / (m30_b / 1e9) - 1) * 100, 2) if m30_b else None
                stables["series"] = pts
    except Exception:
        pass

    return {"global": global_info, "fearGreed": fng, "stablecoins": stables}


@router.get("/crypto-pulse")
def get_crypto_pulse():
    data, stale = saved("cross-crypto", 900, _build_crypto_pulse)
    return {**data, "stale": stale}


def prewarm():
    """Prewarm all Cross-Asset & FX/Crypto Pulse datasets simultaneously."""
    warm("cross-corr", 1800, _build_correlations)
    warm("cross-liq", 2 * 3600, _build_liquidity)
    warm("cross-cot", 6 * 3600, _build_cot)
    warm("cross-sov", 12 * 3600, _build_sovereign)
    warm("cross-reer", 24 * 3600, _build_reer)
    warm("cross-crypto", 900, _build_crypto_pulse)
