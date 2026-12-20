"""Macro / FICC dashboard data.

Organised the way a FICC desk reads the cycle: growth -> inflation -> labour -> central banks
-> the curve -> FX, credit, commodities, risk.

Sources (all free): FRED (needs FRED_API_KEY), Yahoo Finance (prices, futures), Bank of Canada Valet,
ECB Data Portal (euro-area AAA curve), Statistics Canada WDS.
"""
from __future__ import annotations

import csv
import io
import json
import math
import os
import threading
import time
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import requests
import yfinance as yf
from cache import saved
from cache import _get as _disk_hit
from fastapi import APIRouter, HTTPException

router = APIRouter(prefix="/api/macro")
HISTORY_YEARS = 6
START = lambda: date.today() - timedelta(days=365 * HISTORY_YEARS)  # noqa: E731

_cache: dict[str, tuple[float, object]] = {}
_locks: defaultdict[str, threading.Lock] = defaultdict(threading.Lock)


def _disk_get(key: str):
    """The last saved copy of a disk-cached value (any age), or None."""
    hit = _disk_hit(key)
    return hit[1] if hit else None


def cached(key, ttl, fn):
    """TTL cache; a per-key lock stops parallel requests fetching the same thing twice. Errors aren't cached."""
    hit = _cache.get(key)
    if hit and time.time() - hit[0] < ttl:
        return hit[1]
    with _locks[key]:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < ttl:
            return hit[1]
        value = fn()
        _cache[key] = (time.time(), value)
        return value


def fred_key() -> str:
    return os.getenv("FRED_API_KEY", "").strip()


# ---------------------------------------------------------------- source fetchers -> pd.Series(date -> float)
def _fred(series_id: str, units: str = "lin") -> pd.Series:
    def load():
        r = requests.get("https://api.stlouisfed.org/fred/series/observations", timeout=30, params=dict(
            series_id=series_id, units=units, api_key=fred_key(), file_type="json",
            observation_start=START().isoformat()))
        r.raise_for_status()
        obs = r.json()["observations"]
        return pd.Series({pd.Timestamp(o["date"]): float(o["value"]) for o in obs if o["value"] not in (".", "")})
    return cached(f"fred:{series_id}:{units}", 3600, load)


def _valet(series: str) -> pd.Series:
    def load():
        obs = requests.get(f"https://www.bankofcanada.ca/valet/observations/{series}/json",
                           params={"start_date": START().isoformat()}, timeout=30).json()["observations"]
        return pd.Series({pd.Timestamp(o["d"]): float(o[series]["v"]) for o in obs
                          if o.get(series) and o[series].get("v") not in (None, "")})
    return cached(f"valet:{series}", 3600, load)


ECB_TENORS = ["SR_3M", "SR_1Y", "SR_2Y", "SR_5Y", "SR_10Y", "SR_30Y"]


def _ecb_all() -> dict[str, pd.Series]:
    def load():
        key = "YC/B.U2.EUR.4F.G_N_A.SV_C_YM." + "+".join(ECB_TENORS)
        text = ""
        for _ in range(3):  # the ECB portal intermittently answers 503
            r = requests.get(f"https://data-api.ecb.europa.eu/service/data/{key}",
                             # dataonly: without it each row repeats the series' titles and notes (5 MB, not 0.9 MB)
                             params={"format": "csvdata", "detail": "dataonly", "startPeriod": START().isoformat()},
                             timeout=90)
            if r.ok and r.text.startswith("KEY,"):
                text = r.text
                break
            time.sleep(2)
        if not text:
            raise RuntimeError("ECB data portal unavailable")
        out: dict[str, dict] = {t: {} for t in ECB_TENORS}
        for row in csv.DictReader(io.StringIO(text)):
            tenor = row["KEY"].rsplit(".", 1)[-1]
            if tenor in out and row["OBS_VALUE"]:
                out[tenor][row["TIME_PERIOD"]] = float(row["OBS_VALUE"])
        return out

    def get():
        # On disk (refreshed in the background once 6 h old): the ECB portal is slow and often answers 503, and the
        # first Rates page after a restart used to wait 5-25 s for it (the euro curve and the US-euro spread).
        raw = saved("macro:ecb-curve", 6 * 3600, load)[0]
        return {t: pd.Series({pd.Timestamp(d): v for d, v in pts.items()}, dtype=float).sort_index()
                for t, pts in raw.items()}
    return cached("ecb:curve", 600, get)  # end-of-day curve; re-read from the disk copy every 10 min


def _ecb(tenor: str) -> pd.Series:
    return _ecb_all()[tenor]


def _statcan(vector: int, transform: str | None = None) -> pd.Series:
    def load():
        r = requests.post("https://www150.statcan.gc.ca/t1/wds/rest/getDataFromVectorsAndLatestNPeriods",
                          json=[{"vectorId": vector, "latestN": 12 * HISTORY_YEARS + 13}], timeout=30).json()
        pts = r[0]["object"]["vectorDataPoint"]
        return pd.Series({pd.Timestamp(p["refPer"]): float(p["value"]) for p in pts if p["value"] is not None})
    s = cached(f"statcan:{vector}", 3600, load).sort_index()
    if transform == "yoy":
        return ((s / s.shift(12) - 1) * 100).dropna()
    if transform == "mom":
        return ((s / s.shift(1) - 1) * 100).dropna()
    return s


def _yahoo_batch(symbols: tuple[str, ...]) -> dict[str, pd.Series]:
    def load():
        df = yf.download(list(symbols), start=START().isoformat(), interval="1d", progress=False,
                         group_by="ticker", threads=True, auto_adjust=False)
        out = {}
        for s in symbols:
            try:
                c = df[s]["Close"].dropna()
                c.index = pd.to_datetime(c.index).tz_localize(None).normalize()
                out[s] = c.astype(float)
            except Exception:
                out[s] = pd.Series(dtype=float)
        return out
    return cached("yahoo:" + ",".join(symbols), 300, load)


UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"}


def _boe(code: str) -> pd.Series:
    """Bank of England database (Bank Rate, gilt par yields), daily."""
    def load():
        r = requests.get("https://www.bankofengland.co.uk/boeapps/database/_iadb-fromshowcolumns.asp", headers=UA, timeout=40,
                         params={"csv.x": "yes", "Datefrom": START().strftime("%d/%b/%Y"), "Dateto": "now", "SeriesCodes": code,
                                 "CSVF": "TN", "UsingCodes": "Y", "VPD": "Y", "VFD": "N"})
        if not r.text.startswith("DATE,"):
            raise RuntimeError("Bank of England database unavailable")
        rows = list(csv.reader(io.StringIO(r.text)))[1:]
        return pd.Series({pd.to_datetime(d, format="%d %b %Y"): float(v) for d, v in rows if v})
    return cached(f"boe:{code}", 3600, load)


def _mof_all() -> pd.DataFrame:
    """Japan Ministry of Finance JGB yield curve (1Y-40Y), daily: history file + current month."""
    def load():
        base = "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/"
        frames = []
        for url in (base + "historical/jgbcme_all.csv", base + "jgbcme.csv"):
            text = requests.get(url, headers=UA, timeout=60).content.decode("utf-8", "replace")
            df = pd.read_csv(io.StringIO(text), skiprows=1, na_values=["-"])
            df["Date"] = pd.to_datetime(df["Date"], format="%Y/%m/%d", errors="coerce")
            frames.append(df.dropna(subset=["Date"]).set_index("Date"))
        df = pd.concat(frames)
        df = df[~df.index.duplicated(keep="last")].sort_index()
        return df[df.index >= pd.Timestamp(START())].apply(pd.to_numeric, errors="coerce")
    return cached("mof:jgb", 3 * 3600, load)


def _mof(tenor: str) -> pd.Series:
    return _mof_all()[tenor].dropna()


def _ons(code: str, dataset: str = "mm23") -> pd.Series:
    """UK Office for National Statistics time series (monthly)."""
    def load():
        d = requests.get(f"https://www.ons.gov.uk/economy/inflationandpriceindices/timeseries/{code}/{dataset}/data",
                         headers=UA, timeout=40).json()
        return pd.Series({pd.to_datetime(m["date"], format="%Y %b"): float(m["value"]) for m in d["months"] if m["value"]})
    return cached(f"ons:{code}", 3 * 3600, load)


def _dbnomics(path: str, transform: str | None = None) -> pd.Series:
    """DBnomics mirror of official statistics (used for Statistics Japan CPI, which has no keyless API)."""
    def load():
        d = requests.get(f"https://api.db.nomics.world/v22/series/{path}", params={"observations": 1}, headers=UA,
                         timeout=60).json()["series"]["docs"][0]
        return pd.Series({pd.Timestamp(t): float(v) for t, v in zip(d["period"], d["value"]) if v not in (None, "NA")})
    s = cached(f"dbn:{path}", 6 * 3600, load).sort_index()
    if transform == "yoy":
        s = ((s / s.shift(12) - 1) * 100).dropna()
    return s[s.index >= pd.Timestamp(START())]


def _ecbs(key: str) -> pd.Series:
    """One series from the ECB data portal, e.g. euro-area unemployment."""
    def load():
        text = ""
        for _ in range(3):  # the portal intermittently answers 503 (as _ecb_all allows for)
            r = requests.get(f"https://data-api.ecb.europa.eu/service/data/{key}", headers=UA, timeout=60,
                             params={"format": "csvdata", "detail": "dataonly", "startPeriod": START().isoformat()[:7]})
            if r.ok and r.text.startswith("KEY,"):
                text = r.text
                break
            time.sleep(2)
        if not text:
            raise RuntimeError("ECB data portal unavailable")
        return pd.Series({pd.Timestamp(row["TIME_PERIOD"]): float(row["OBS_VALUE"])
                          for row in csv.DictReader(io.StringIO(text)) if row["OBS_VALUE"]})
    return cached(f"ecbs:{key}", 6 * 3600, load)


# ---------------------------------------------------------------- indicator catalogue
# src: ("fred", id, units) | ("yahoo", sym) | ("valet", id) | ("ecb", tenor) | ("statcan", vector, transform)
#      | ("derived", fn, [ids])
# unit: "%", "bp", "K", "" (price/index) ; chg: how changes are shown: bp | pp | pct | abs
def diff_bp(a, b):
    return lambda s: (s[a] - s[b]) * 100


def sahm_of(u):
    """Sahm-style indicator: 3-month average unemployment minus its low over the past 12 months (pp)."""
    def fn(s):
        avg = s[u].rolling(3).mean()
        return avg - avg.rolling(12).min()
    return fn


CLI_W = {"de_cli": 0.36, "fr_cli": 0.26, "it_cli": 0.20, "es_cli": 0.18}  # rough GDP weights of the big four


I = {}


def add(section, id_, label, src, unit="%", chg="bp", sub="", dec=2, scale=1.0, freq="D", note=None):
    I[id_] = dict(id=id_, section=section, label=label, src=src, unit=unit, chg=chg, sub=sub, dec=dec,
                  scale=scale, freq=freq, note=note)


# Central banks and the front end (STIRT)
S = "cb"
add(S, "fed_upper", "Fed funds target (upper)", ("fred", "DFEDTARU"), sub="US · policy rate")
add(S, "effr", "Effective fed funds", ("fred", "EFFR"), sub="US · overnight")
add(S, "sofr", "SOFR", ("fred", "SOFR"), sub="US · secured overnight (OIS leg)")
add(S, "boc", "Bank of Canada policy rate", ("valet", "V39079"), sub="Canada · policy rate")
add(S, "corra", "CORRA", ("valet", "AVG.INTWO"), sub="Canada · overnight repo")
add(S, "ecb_dfr", "ECB deposit facility", ("fred", "ECBDFR"), sub="Euro area · policy rate")
add(S, "estr", "€STR", ("fred", "ECBESTRVOLWGTTRMDMNRT"), sub="Euro area · overnight")
add(S, "sonia", "SONIA", ("fred", "IUDSOIA"), sub="UK · overnight")
add(S, "boe_rate", "Bank of England Bank Rate", ("boe", "IUDBEDR"), sub="UK · policy rate")
add(S, "jp_call", "Japan call rate", ("fred", "IRSTCI01JPM156N"), sub="Japan · overnight, the BoJ's policy target", freq="M")
add(S, "us_2y_ff", "US 2Y minus fed funds", ("derived", lambda s: (s["us2"] - (s["fed_upper"] + s["fed_lower"]) / 2) * 100,
    ["us2", "fed_upper", "fed_lower"]), unit="bp", sub="Hikes (+) or cuts (−) priced", dec=0)
add(S, "ca_2y_boc", "Canada 2Y minus BoC rate", ("derived", diff_bp("ca2", "boc"), ["ca2", "boc"]),
    unit="bp", sub="Hikes (+) or cuts (−) priced", dec=0)
add(S, "tbill3m", "US 3M T-bill", ("fred", "DTB3"), sub="US · bill yield")
add("hidden", "fed_lower", "Fed funds target (lower)", ("fred", "DFEDTARL"))

# Growth — North America
S = "growth"
add(S, "us_gdp", "US real GDP", ("fred", "A191RL1Q225SBEA"), sub="q/q annualized", chg="pp", dec=1, freq="Q")
add(S, "cfnai", "Chicago Fed activity index", ("fred", "CFNAIMA3"), unit="", chg="abs", sub="3-mo avg · 0 = trend growth", freq="M")
add(S, "us_cli", "US leading indicator", ("fred", "USALOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "us_retail", "US retail sales", ("fred", "RSAFS", "pch"), sub="m/m", chg="pp", dec=1, freq="M")
add(S, "us_indpro", "US industrial production", ("fred", "INDPRO", "pc1"), sub="y/y", chg="pp", dec=1, freq="M")
add(S, "us_durables", "US durable goods orders", ("fred", "DGORDER", "pch"), sub="m/m", chg="pp", dec=1, freq="M")
add(S, "us_houst", "US housing starts", ("fred", "HOUST"), unit="K", chg="pct", sub="SAAR", dec=0, freq="M")
add(S, "us_umcsent", "US consumer sentiment", ("fred", "UMCSENT"), unit="", chg="abs", sub="Univ. of Michigan", dec=1, freq="M")
add(S, "ca_gdp", "Canada real GDP", ("statcan", 65201210, "mom"), sub="m/m", chg="pp", dec=1, freq="M")
add(S, "ca_cli", "Canada leading indicator", ("fred", "CANLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")

# Growth — Europe
S = "growth_eu"
add(S, "eu_gdp", "Euro area real GDP", ("fred", "CLVMEURSCAB1GQEA19", "pc1"), sub="y/y", chg="pp", dec=1, freq="Q")
add(S, "de_gdp", "Germany real GDP", ("fred", "CLVMNACSCAB1GQDE", "pc1"), sub="y/y", chg="pp", dec=1, freq="Q")
add(S, "eu_cli_g", "Euro area leading indicator", ("derived", lambda s: s["eu_cli"], ["eu_cli"]), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "de_cli_g", "Germany leading indicator", ("derived", lambda s: s["de_cli"], ["de_cli"]), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "fr_cli_g", "France leading indicator", ("derived", lambda s: s["fr_cli"], ["fr_cli"]), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "uk_cli_g", "UK leading indicator", ("derived", lambda s: s["uk_cli"], ["uk_cli"]), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")

# Growth — Asia-Pacific
S = "growth_apac"
add(S, "jp_gdp", "Japan real GDP", ("fred", "JPNRGDPEXP", "pc1"), sub="y/y", chg="pp", dec=1, freq="Q")
add(S, "jp_cli_g", "Japan leading indicator", ("derived", lambda s: s["jp_cli"], ["jp_cli"]), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "kr_cli", "South Korea leading indicator", ("fred", "KORLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "au_cli", "Australia leading indicator", ("fred", "AUSLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")

# Growth — Emerging Markets
S = "growth_em"
add(S, "cn_cli", "China leading indicator", ("fred", "CHNLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "in_cli", "India leading indicator", ("fred", "INDLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "br_cli", "Brazil leading indicator", ("fred", "BRALOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "mx_cli", "Mexico leading indicator", ("fred", "MEXLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")

# Inflation
S = "inflation"
add(S, "us_cpi", "US CPI", ("fred", "CPIAUCSL", "pc1"), sub="headline y/y", chg="pp", dec=1, freq="M")
add(S, "us_core_cpi", "US core CPI", ("fred", "CPILFESL", "pc1"), sub="ex food and energy, y/y", chg="pp", dec=1, freq="M")
add(S, "us_core_cpi_mom", "US core CPI", ("fred", "CPILFESL", "pch"), sub="m/m (what the US market trades)", chg="pp", dec=2, freq="M")
add(S, "us_core_pce", "US core PCE", ("fred", "PCEPILFE", "pc1"), sub="y/y · the Fed's target measure", chg="pp", dec=1, freq="M")
add(S, "us_ppi", "US PPI final demand", ("fred", "PPIFIS", "pc1"), sub="y/y", chg="pp", dec=1, freq="M")
add(S, "be10", "US 10Y breakeven", ("fred", "T10YIE"), sub="market inflation expectation")
add(S, "fwd5y5y", "US 5y5y forward inflation", ("fred", "T5YIFR"), sub="long-run expectation")
add(S, "ca_cpi", "Canada CPI", ("statcan", 41690973, "yoy"), sub="headline y/y", chg="pp", dec=1, freq="M")
add(S, "ca_trim", "Canada CPI-trim", ("valet", "CPI_TRIM"), sub="BoC core measure, y/y", chg="pp", dec=1, freq="M")
add(S, "ca_median", "Canada CPI-median", ("valet", "CPI_MEDIAN"), sub="BoC core measure, y/y", chg="pp", dec=1, freq="M")
add(S, "ez_hicp", "Euro area HICP", ("fred", "CP0000EZ19M086NEST", "pc1"), sub="y/y", chg="pp", dec=1, freq="M")

# Labour
S = "labour"
add(S, "nfp", "US nonfarm payrolls", ("fred", "PAYEMS", "chg"), unit="K", chg="abs", sub="monthly change", dec=0, freq="M")
add(S, "unrate", "US unemployment rate", ("fred", "UNRATE"), chg="pp", dec=1, freq="M")
add(S, "ahe", "US average hourly earnings", ("fred", "CES0500000003", "pc1"), sub="wage growth y/y", chg="pp", dec=1, freq="M")
add(S, "civpart", "US participation rate", ("fred", "CIVPART"), chg="pp", dec=1, freq="M")
add(S, "claims", "US initial jobless claims", ("fred", "ICSA"), unit="K", chg="pct", sub="weekly", dec=0, scale=0.001, freq="W")
add(S, "jolts", "US job openings (JOLTS)", ("fred", "JTSJOL"), unit="M", chg="pct", dec=2, scale=0.001, freq="M")
add(S, "sahm", "Sahm rule indicator", ("fred", "SAHMREALTIME"), unit="", chg="abs", sub="≥ 0.5 has signalled recessions", dec=2, freq="M")
add(S, "ca_unemp", "Canada unemployment rate", ("statcan", 2062815), chg="pp", dec=1, freq="M")
add(S, "ca_sahm", "Canada Sahm-style indicator", ("derived", sahm_of("ca_unemp"), ["ca_unemp"]), unit="", chg="abs", dec=2, freq="M",
    sub="3-mo avg unemployment minus 12-mo low")

# Rates and the curve
S = "rates"
add(S, "us2", "US 2Y Treasury", ("fred", "DGS2"))
add(S, "us5", "US 5Y Treasury", ("fred", "DGS5"))
add(S, "us10", "US 10Y Treasury", ("fred", "DGS10"))
add(S, "us30", "US 30Y Treasury", ("fred", "DGS30"))
add(S, "us_2s10s", "US 2s10s", ("fred", "T10Y2Y"), unit="bp", scale=100, dec=0, sub="slope (PC2 proxy)")
add("hidden", "us2y", "US 2Y Treasury", ("fred", "DGS2"))
add("hidden", "us5y", "US 5Y Treasury", ("fred", "DGS5"))
add("hidden", "us10y", "US 10Y Treasury", ("fred", "DGS10"))
add("hidden", "us30y", "US 30Y Treasury", ("fred", "DGS30"))
add("hidden", "tips5y", "US 5Y real yield (TIPS)", ("fred", "DFII5"))
add("hidden", "tips10y", "US 10Y real yield (TIPS)", ("fred", "DFII10"))
add("hidden", "tips30y", "US 30Y real yield (TIPS)", ("fred", "DFII30"))
add("hidden", "be5", "US 5Y breakeven", ("fred", "T5YIE"))
add("hidden", "de10y", "Euro AAA 10Y (Bund)", ("ecb", "SR_10Y"))
add("hidden", "uk10y", "UK 10Y gilt", ("boe", "IUDMNPY"))
add("hidden", "jp10y", "Japan 10Y JGB", ("mof", "10Y"))
add("hidden", "hy_oas", "US high yield OAS", ("fred", "BAMLH0A0HYM2"), unit="bp", scale=100, dec=0)
add("hidden", "ig_oas", "US investment grade OAS", ("fred", "BAMLC0A0CM"), unit="bp", scale=100, dec=0)
add(S, "us_3m10y", "US 3m10y", ("fred", "T10Y3M"), unit="bp", scale=100, dec=0, sub="classic recession signal")
add(S, "us_5s30s", "US 5s30s", ("derived", diff_bp("us30", "us5"), ["us30", "us5"]), unit="bp", dec=0, sub="long-end slope")
add(S, "us_fly", "US 2s5s10s butterfly", ("derived", lambda s: (2 * s["us5"] - s["us2"] - s["us10"]) * 100, ["us5", "us2", "us10"]),
    unit="bp", dec=0, sub="2×5Y − 2Y − 10Y (curvature, PC3)")
add(S, "us_real10", "US 10Y real yield (TIPS)", ("fred", "DFII10"), sub="nominal − breakeven")
add(S, "ca2", "Canada 2Y", ("valet", "BD.CDN.2YR.DQ.YLD"))
add(S, "ca5", "Canada 5Y", ("valet", "BD.CDN.5YR.DQ.YLD"))
add(S, "ca10", "Canada 10Y", ("valet", "BD.CDN.10YR.DQ.YLD"))
add(S, "ca_2s10s", "Canada 2s10s", ("derived", diff_bp("ca10", "ca2"), ["ca10", "ca2"]), unit="bp", dec=0)
add(S, "ca_us_2y", "Canada − US 2Y", ("derived", diff_bp("ca2", "us2"), ["ca2", "us2"]), unit="bp", dec=0, sub="policy divergence")
add(S, "ca_us_10y", "Canada − US 10Y", ("derived", diff_bp("ca10", "us10"), ["ca10", "us10"]), unit="bp", dec=0)
add(S, "eur10", "Euro AAA 10Y", ("ecb", "SR_10Y"), sub="ECB AAA curve (≈ Bunds)")
add(S, "us_eur_10y", "US − euro AAA 10Y", ("derived", diff_bp("us10", "eur10"), ["us10", "eur10"]), unit="bp", dec=0)
add("intl", "eur2", "Euro AAA 2Y", ("ecb", "SR_2Y"), sub="ECB AAA curve (≈ Schatz)")
add("hidden", "eu_us_2y", "Euro AAA − US 2Y", ("derived", diff_bp("eur2", "us2"), ["eur2", "us2"]), unit="bp", dec=0)
add("hidden", "us_ca_2y", "US − Canada 2Y", ("derived", diff_bp("us2", "ca2"), ["us2", "ca2"]), unit="bp", dec=0)

# Euro area, UK and Japan (feeds the ECB / BoE / BoJ rows of the cycle read)
S = "intl"
for cid, sid in [("de_cli", "DEULOLITOAASTSAM"), ("fr_cli", "FRALOLITOAASTSAM"), ("it_cli", "ITALOLITOAASTSAM"), ("es_cli", "ESPLOLITOAASTSAM")]:
    add("hidden", cid, cid, ("fred", sid), unit="", chg="abs", freq="M")
add(S, "eu_cli", "Euro area leading indicator", ("derived", lambda s: sum(s[k] * w for k, w in CLI_W.items()), list(CLI_W)),
    unit="", chg="abs", sub="OECD CLI, DE/FR/IT/ES weighted · 100 = trend", freq="M")
add(S, "eu_core", "Euro area core HICP", ("fred", "TOTNRGFOODEA20MI15XM", "pc1"), sub="ex energy, food, alcohol, tobacco · y/y",
    chg="pp", dec=1, freq="M")
add(S, "eu_unemp", "Euro area unemployment", ("ecbs", "LFSI/M.I9.S.UNEHRT.TOTAL0.15_74.T"), chg="pp", dec=1, freq="M")
add(S, "eu_sahm", "Euro area Sahm-style indicator", ("derived", sahm_of("eu_unemp"), ["eu_unemp"]), unit="", chg="abs", dec=2, freq="M",
    sub="3-mo avg unemployment minus 12-mo low")
add(S, "eu_2y_dfr", "Euro AAA 2Y minus ECB deposit rate", ("derived", diff_bp("eur2", "ecb_dfr"), ["eur2", "ecb_dfr"]), unit="bp", dec=0,
    sub="Hikes (+) or cuts (−) priced")
add(S, "eu_2s10s", "Euro AAA 2s10s", ("derived", diff_bp("eur10", "eur2"), ["eur10", "eur2"]), unit="bp", dec=0)
add(S, "uk_cli", "UK leading indicator", ("fred", "GBRLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "uk_cpi", "UK CPI", ("ons", "d7g7"), sub="headline y/y", chg="pp", dec=1, freq="M")
add(S, "uk_core", "UK core CPI", ("ons", "dko8"), sub="ex energy, food, alcohol, tobacco · y/y", chg="pp", dec=1, freq="M")
add(S, "uk_unemp", "UK unemployment", ("fred", "LRHUTTTTGBM156S"), chg="pp", dec=1, freq="M")
add(S, "uk_sahm", "UK Sahm-style indicator", ("derived", sahm_of("uk_unemp"), ["uk_unemp"]), unit="", chg="abs", dec=2, freq="M",
    sub="3-mo avg unemployment minus 12-mo low")
add(S, "uk5", "UK 5Y gilt", ("boe", "IUDSNPY"), sub="BoE par yield")
add(S, "uk10", "UK 10Y gilt", ("boe", "IUDMNPY"), sub="BoE par yield")
add(S, "uk20", "UK 20Y gilt", ("boe", "IUDLNPY"), sub="BoE par yield")
add(S, "uk_5y_bank", "UK 5Y gilt minus Bank Rate", ("derived", diff_bp("uk5", "boe_rate"), ["uk5", "boe_rate"]), unit="bp", dec=0,
    sub="Hikes (+) or cuts (−) priced (no free 2Y gilt series)")
add(S, "uk_5s20s", "Gilt 5s20s", ("derived", diff_bp("uk20", "uk5"), ["uk20", "uk5"]), unit="bp", dec=0)
add(S, "jp_cli", "Japan leading indicator", ("fred", "JPNLOLITOAASTSAM"), unit="", chg="abs", sub="OECD CLI · 100 = trend", freq="M")
add(S, "jp_core", "Japan core CPI", ("dbn", "STATJP/CPIm/733", "yoy"), sub="ex fresh food · y/y (BoJ's main gauge)", chg="pp", dec=1, freq="M")
add(S, "jp_unemp", "Japan unemployment", ("fred", "LRHUTTTTJPM156S"), chg="pp", dec=1, freq="M")
add(S, "jp_sahm", "Japan Sahm-style indicator", ("derived", sahm_of("jp_unemp"), ["jp_unemp"]), unit="", chg="abs", dec=2, freq="M",
    sub="3-mo avg unemployment minus 12-mo low")
add(S, "jp2", "Japan 2Y JGB", ("mof", "2Y"), sub="Ministry of Finance")
add(S, "jgb10", "Japan 10Y JGB", ("mof", "10Y"), sub="Ministry of Finance, daily")
add(S, "jp_2y_call", "Japan 2Y minus call rate", ("derived", diff_bp("jp2", "jp_call"), ["jp2", "jp_call"]), unit="bp", dec=0,
    sub="Hikes (+) or cuts (−) priced")
add(S, "jp_2s10s", "JGB 2s10s", ("derived", diff_bp("jgb10", "jp2"), ["jgb10", "jp2"]), unit="bp", dec=0)

# Sovereign spreads (OECD monthly averages)
S = "sovereign"
add(S, "de10", "Germany 10Y", ("fred", "IRLTLT01DEM156N"), sub="monthly avg", freq="M")
add(S, "fr10", "France 10Y", ("fred", "IRLTLT01FRM156N"), sub="monthly avg", freq="M")
add(S, "it10", "Italy 10Y", ("fred", "IRLTLT01ITM156N"), sub="monthly avg", freq="M")
add(S, "gb10", "UK 10Y", ("fred", "IRLTLT01GBM156N"), sub="monthly avg", freq="M")
add(S, "jp10", "Japan 10Y", ("fred", "IRLTLT01JPM156N"), sub="monthly avg", freq="M")
add(S, "btp_bund", "BTP − Bund", ("derived", diff_bp("it10", "de10"), ["it10", "de10"]), unit="bp", dec=0, freq="M")
add(S, "oat_bund", "OAT − Bund", ("derived", diff_bp("fr10", "de10"), ["fr10", "de10"]), unit="bp", dec=0, freq="M")
add(S, "gilt_bund", "Gilt − Bund", ("derived", diff_bp("gb10", "de10"), ["gb10", "de10"]), unit="bp", dec=0, freq="M")

# FX
S = "fx"
for id_, label, sym, dec in [("dxy", "US dollar index (DXY)", "DX-Y.NYB", 2), ("eurusd", "EUR/USD", "EURUSD=X", 4),
                             ("usdjpy", "USD/JPY", "JPY=X", 2), ("gbpusd", "GBP/USD", "GBPUSD=X", 4),
                             ("usdcad", "USD/CAD", "CAD=X", 4), ("audusd", "AUD/USD", "AUDUSD=X", 4),
                             ("usdcny", "USD/CNY", "CNY=X", 4), ("usdmxn", "USD/MXN", "MXN=X", 3)]:
    add(S, id_, label, ("yahoo", sym), unit="", chg="pct", dec=dec)

# Credit (ICE BofA option-adjusted spreads)
S = "credit"
add(S, "us_ig", "US investment grade OAS", ("fred", "BAMLC0A0CM"), unit="bp", scale=100, dec=0)
add(S, "us_bbb", "US BBB OAS", ("fred", "BAMLC0A4CBBB"), unit="bp", scale=100, dec=0, sub="lowest IG rung")
add(S, "us_hy", "US high yield OAS", ("fred", "BAMLH0A0HYM2"), unit="bp", scale=100, dec=0)
add(S, "us_ccc", "US CCC & lower OAS", ("fred", "BAMLH0A3HYC"), unit="bp", scale=100, dec=0, sub="distress gauge")
add(S, "eu_hy", "Euro high yield OAS", ("fred", "BAMLHE00EHYIOAS"), unit="bp", scale=100, dec=0)

# Commodities
S = "commod"
for id_, label, sym, sub in [("wti", "WTI crude", "CL=F", "US benchmark, $/bbl"), ("brent", "Brent crude", "BZ=F", "Global benchmark, $/bbl"),
                             ("natgas", "US natural gas", "NG=F", "Henry Hub, $/MMBtu"), ("ttf", "Dutch TTF gas", "TTF=F", "Europe, €/MWh"),
                             ("gold", "Gold", "GC=F", "$/oz · safe haven"), ("silver", "Silver", "SI=F", "$/oz"),
                             ("copper", "Copper", "HG=F", "$/lb · growth proxy")]:
    add(S, id_, label, ("yahoo", sym), unit="", chg="pct", sub=sub)
add(S, "brent_wti", "Brent − WTI", ("derived", lambda s: s["brent"] - s["wti"], ["brent", "wti"]), unit="", chg="abs", sub="$/bbl")
add(S, "cu_au", "Copper/gold ratio", ("derived", lambda s: s["copper"] / s["gold"] * 1000, ["copper", "gold"]),
    unit="", chg="pct", dec=3, sub="×1000 · tracks growth and long yields")

# Risk sentiment
S = "risk"
add(S, "vix", "VIX", ("yahoo", "^VIX"), unit="", chg="abs", sub="S&P 500 implied vol")
add(S, "move", "MOVE index", ("yahoo", "^MOVE"), unit="", chg="abs", sub="Treasury implied vol")
add(S, "spx", "S&P 500", ("yahoo", "^GSPC"), unit="", chg="pct")
add(S, "tsx", "S&P/TSX", ("yahoo", "^GSPTSE"), unit="", chg="pct")
add(S, "sx5e", "Euro Stoxx 50", ("yahoo", "^STOXX50E"), unit="", chg="pct")
add(S, "n225", "Nikkei 225", ("yahoo", "^N225"), unit="", chg="pct")

SECTIONS = [
    ("cb", "Central banks and the front end", "Policy rates, overnight benchmarks and what two-year yields say is priced."),
    ("growth", "North America", "US and Canadian output, consumption, housing, sentiment, and leading indicators."),
    ("growth_eu", "Europe", "Euro area, Germany, France, and UK real GDP and OECD leading indicators."),
    ("growth_apac", "Asia-Pacific", "Japan, South Korea, and Australia real output and OECD leading indicators."),
    ("growth_em", "Emerging Markets", "China, India, Brazil, and Mexico OECD composite leading indicators (100 = trend)."),
    ("inflation", "Inflation", "Most developed-market central banks target 2%."),
    ("labour", "Labour", "Lags growth but sets confidence in the cycle; wages drive long-run inflation."),
    ("rates", "Rates and the curve", "Level, slope (2s10s) and curvature (butterflies)."),
    ("intl", "Euro area, UK and Japan", "Growth, inflation, jobs, policy pricing and curves behind the ECB, Bank of England and Bank of Japan."),
    ("sovereign", "Sovereign spreads", "OECD monthly averages; daily EGB yields aren't free."),
    ("fx", "FX", "Driven by rate differentials, risk sentiment and flows."),
    ("credit", "Credit", "ICE BofA option-adjusted spreads over Treasuries."),
    ("commod", "Commodities", "Energy feeds inflation and the front end; copper and gold read growth and risk."),
    ("risk", "Risk sentiment", "Equity and rates volatility, major equity indices."),
]
YAHOO_SYMBOLS = tuple(sorted({v["src"][1] for v in I.values() if v["src"][0] == "yahoo"}))


def series(id_: str) -> pd.Series:
    spec = I[id_]
    kind = spec["src"][0]
    if kind == "fred":
        s = _fred(spec["src"][1], spec["src"][2] if len(spec["src"]) > 2 else "lin")
    elif kind == "yahoo":
        s = _yahoo_batch(YAHOO_SYMBOLS).get(spec["src"][1], pd.Series(dtype=float))
    elif kind == "valet":
        s = _valet(spec["src"][1])
    elif kind == "ecb":
        s = _ecb(spec["src"][1])
    elif kind == "statcan":
        s = _statcan(spec["src"][1], spec["src"][2] if len(spec["src"]) > 2 else None)
    elif kind == "boe":
        s = _boe(spec["src"][1])
    elif kind == "mof":
        s = _mof(spec["src"][1])
    elif kind == "ons":
        s = _ons(spec["src"][1])
    elif kind == "dbn":
        s = _dbnomics(spec["src"][1], spec["src"][2] if len(spec["src"]) > 2 else None)
    elif kind == "ecbs":
        s = _ecbs(spec["src"][1])
    else:  # derived: align inputs, carry step series (policy rates) forward, keep the first input's dates
        fn, deps = spec["src"][1], spec["src"][2]
        if len(deps) > 1:  # inputs side by side (one upstream request each, cached per input): a spread or a fly
            with ThreadPoolExecutor(max_workers=len(deps)) as pool:  # waited for each in turn before
                parts = dict(zip(deps, pool.map(series, deps)))
        else:
            parts = {d: series(d) for d in deps}
        df = pd.concat(parts, axis=1).sort_index().ffill()
        df = df[df.index.isin(parts[deps[0]].index)].dropna()
        s = fn(df) if len(df) else pd.Series(dtype=float)
    s = s.sort_index().dropna() * spec["scale"]
    return s[~s.index.duplicated(keep="last")]


def _clean(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


def _change(spec, last, prev):
    if prev is None:
        return None
    if spec["chg"] == "pct":
        return (last / prev - 1) * 100 if prev else None
    if spec["chg"] == "bp" and spec["unit"] == "%":
        return (last - prev) * 100
    return last - prev  # bp-valued series, pp, abs


def summarize(id_: str) -> dict:
    spec = I[id_]
    base = {k: spec[k] for k in ("id", "label", "sub", "unit", "chg", "dec", "freq", "note")}
    if spec["src"][0] == "yahoo":
        base["sym"] = spec["src"][1]  # the page links these to their quote page
    try:
        s = series(id_)
    except Exception as exc:
        return {**base, "error": str(exc)[:120]}
    if s.empty:
        return {**base, "error": "no data"}
    t, last = s.index[-1], s.iloc[-1]
    changes = {}
    for label, days in (("1W", 7), ("1M", 30), ("3M", 91), ("1Y", 365)):
        prior = s[s.index <= t - timedelta(days=days)]
        changes[label] = _clean(_change(spec, last, prior.iloc[-1])) if len(prior) else None
    window = 365 if spec["freq"] in ("D", "W") else 365 * 3
    spark = s[s.index >= t - timedelta(days=window)]
    step = max(1, len(spark) // 90)
    spark = pd.concat([spark.iloc[::step], spark.iloc[-1:]]).loc[lambda x: ~x.index.duplicated()]
    return {**base, "value": _clean(last), "date": t.date().isoformat(), "changes": changes,
            "spark": [_clean(v) for v in spark.values]}


@router.get("")
def macro():
    if not fred_key():
        raise HTTPException(400, "Add FRED_API_KEY to .env")

    def build():
        _yahoo_batch(YAHOO_SYMBOLS)  # one batched download before the parallel fan-out
        ids = [i for i, v in I.items() if v["section"] != "hidden"]
        with ThreadPoolExecutor(max_workers=10) as pool:
            items = dict(zip(ids, pool.map(summarize, ids)))
        return {"sections": [{"id": sid, "title": title, "blurb": blurb,
                              "items": [items[i] for i in ids if I[i]["section"] == sid]}
                             for sid, title, blurb in SECTIONS],
                "gaps": "Not available from free sources: PMIs/ISM, swap rates and swap spreads, cross-currency basis, "
                        "FX option vols and risk reversals, data-surprise indices, term-premium estimates, daily EGB yields."}
    v, stale = saved("macro:summary", 300, build)
    for sec in v["sections"]:  # copies cached before items carried their Yahoo symbol
        for it in sec["items"]:
            spec = I.get(it["id"])
            if spec and spec["src"][0] == "yahoo":
                it["sym"] = spec["src"][1]
    return {**v, "stale": stale}


@router.get("/series")
def macro_series(id: str, range: str = "1Y"):  # range: 1M 6M 1Y 2Y 5Y, or MAX for everything
    if id not in I:
        raise HTTPException(404, "unknown indicator")
    s = series(id)
    days = {"1M": 31, "6M": 183, "1Y": 365, "2Y": 730, "5Y": 1826}.get(range)
    if days:
        s = s[s.index >= s.index[-1] - timedelta(days=days)]
    spec = I[id]
    return {"id": id, "label": spec["label"], "unit": spec["unit"], "dec": spec["dec"],
            "points": [{"t": t.date().isoformat(), "c": _clean(v)} for t, v in s.items()]}


# ---------------------------------------------------------------- curves
US_CURVE = [("1M", "DGS1MO"), ("3M", "DGS3MO"), ("6M", "DGS6MO"), ("1Y", "DGS1"), ("2Y", "DGS2"), ("3Y", "DGS3"),
            ("5Y", "DGS5"), ("7Y", "DGS7"), ("10Y", "DGS10"), ("20Y", "DGS20"), ("30Y", "DGS30")]
CA_CURVE = [("O/N", "AVG.INTWO"), ("2Y", "BD.CDN.2YR.DQ.YLD"), ("3Y", "BD.CDN.3YR.DQ.YLD"), ("5Y", "BD.CDN.5YR.DQ.YLD"),
            ("7Y", "BD.CDN.7YR.DQ.YLD"), ("10Y", "BD.CDN.10YR.DQ.YLD"), ("Long", "BD.CDN.LONG.DQ.YLD")]
EU_CURVE = [("3M", "SR_3M"), ("1Y", "SR_1Y"), ("2Y", "SR_2Y"), ("5Y", "SR_5Y"), ("10Y", "SR_10Y"), ("30Y", "SR_30Y")]


def _asof(s: pd.Series, days: int):
    p = s[s.index <= s.index[-1] - timedelta(days=days)]
    return _clean(p.iloc[-1]) if len(p) else None


def curve_regime(d2, d10):
    """Classify a curve move from the change in 2Y and 10Y yields (bp)."""
    if d2 is None or d10 is None:
        return None
    if abs(d2) < 3 and abs(d10) < 3:
        return "Little changed"
    if d2 >= 0 and d10 >= 0:
        return "Bear flattening" if d2 > d10 else "Bear steepening"
    if d2 <= 0 and d10 <= 0:
        return "Bull steepening" if abs(d2) > abs(d10) else "Bull flattening"
    return "Steepening twist" if d10 > d2 else "Flattening twist"


def _fetch_tenors(points, fetch, workers: int = 6):
    """[(tenor, series or the exception it raised)] for every tenor of a curve, fetched at once: FRED and BoC Valet
    serve one series per request, so the US curve's 11 round trips in a row were the slowest call on the Rates page."""
    def one(p):
        try:
            return fetch(p[1])
        except Exception as exc:  # noqa: BLE001 — reported to the caller per tenor
            return exc
    with ThreadPoolExecutor(max_workers=max(1, min(workers, len(points)))) as pool:
        return [(t, s) for (t, _), s in zip(points, pool.map(one, points))]


def _curve(points, fetch):
    rows, errors = [], []
    for tenor, s in _fetch_tenors(points, fetch):
        if isinstance(s, Exception):
            errors.append(s)  # one tenor's failure no longer blanks the whole curve
            continue
        if s.empty:
            continue
        rows.append({"tenor": tenor, "now": _clean(s.iloc[-1]), "w1": _asof(s, 7), "m1": _asof(s, 30),
                     "y1": _asof(s, 365), "date": s.index[-1].date().isoformat()})
    if not rows and errors:
        raise errors[0]
    by = {r["tenor"]: r for r in rows}
    out = {"rows": rows, "moves": {}}
    long = "10Y"
    if "2Y" in by and long in by:
        for k, label in (("w1", "1W"), ("m1", "1M"), ("y1", "1Y")):
            a, b = by["2Y"], by[long]
            if a[k] is not None and b[k] is not None:
                d2, d10 = (a["now"] - a[k]) * 100, (b["now"] - b[k]) * 100
                out["moves"][label] = {"d2": d2, "d10": d10, "regime": curve_regime(d2, d10)}
    return out


@router.get("/curves")
def curves():
    def build():
        def safe(points, fetch):
            try:
                return _curve(points, fetch)
            except Exception as exc:
                return {"rows": [], "moves": {}, "error": str(exc)[:120]}
        with ThreadPoolExecutor(max_workers=3) as pool:
            us_f = pool.submit(safe, US_CURVE, _fred)
            ca_f = pool.submit(safe, CA_CURVE, _valet)
            eu_f = pool.submit(safe, EU_CURVE, _ecb)
        out = {"US": {"name": "US Treasuries", **us_f.result()},
               "CA": {"name": "Government of Canada", **ca_f.result()},
               "EU": {"name": "Euro area AAA (ECB)", **eu_f.result()}}
        prev = _disk_get("macro:curves")  # a source that failed this time keeps its last good curve
        for k, v in out.items():
            if not v.get("rows") and prev and (prev.get(k) or {}).get("rows"):
                out[k] = {**prev[k], "stale": True}
        return out
    # On disk, so the first Rates page after a restart draws at once (refreshed in the background) instead of
    # waiting ~5 s for FRED, the Bank of Canada and the ECB.
    return saved("macro:curves", 900, build)[0]


# ---------------------------------------------------------------- futures strips
MONTH_CODES = "FGHJKMNQUVXZ"


def _contracts(root: str, suffix: str, n: int, start_offset: int = 0):
    today = date.today()
    out = []
    for k in range(start_offset, start_offset + n):
        m = (today.month - 1 + k) % 12
        y = today.year + (today.month - 1 + k) // 12
        out.append((f"{root}{MONTH_CODES[m]}{str(y)[2:]}.{suffix}", date(y, m + 1, 1)))
    return out


def _strip(root, suffix, n, start_offset=0):
    contracts = _contracts(root, suffix, n, start_offset)
    syms = [c[0] for c in contracts]
    df = yf.download(syms, period="10d", interval="1d", progress=False, group_by="ticker", threads=True, auto_adjust=False)
    rows = []
    for sym, month in contracts:
        try:
            c = df[sym]["Close"].dropna()
        except Exception:
            continue
        if len(c):
            rows.append({"symbol": sym, "month": month.isoformat(), "price": _clean(c.iloc[-1]),
                         "prev": _clean(c.iloc[-6]) if len(c) > 5 else None})
    return rows


FEDPATH_HIST_FILE = Path(__file__).parent / "fedpath_history.json"


def _save_fedpath_snapshot(cur_effr, path: list[dict]) -> None:
    if not path:
        return
    try:
        hist = json.loads(FEDPATH_HIST_FILE.read_text(encoding="utf-8")) if FEDPATH_HIST_FILE.exists() else {}
    except Exception:
        hist = {}
    today = date.today().isoformat()
    hist[today] = {"effr": cur_effr, "months": {p["month"][:7]: p["rate"] for p in path if p.get("rate") is not None}}
    # Keep last 120 daily snapshots
    if len(hist) > 120:
        for k in sorted(hist)[:-120]:
            hist.pop(k, None)
    try:
        FEDPATH_HIST_FILE.write_text(json.dumps(hist, indent=2) + "\n", encoding="utf-8")
    except Exception:
        pass


@router.get("/fedpath")
def fedpath():
    """Fed funds futures (ZQ): implied average fed funds rate per month = 100 − price."""
    def build():
        rows = _strip("ZQ", "CBT", 14)
        effr = _fred("EFFR")
        cur = _clean(effr.iloc[-1])
        path = [{"month": r["month"], "rate": _clean(100 - r["price"]),
                 "weekAgo": _clean(100 - r["prev"]) if r["prev"] else None} for r in rows]
        _save_fedpath_snapshot(cur, path)
        return {"effr": cur, "effrDate": effr.index[-1].date().isoformat(), "path": path}
    return cached("macro:fedpath", 600, build)


@router.get("/fedpath/history")
def fedpath_history():
    """Upcoming FOMC/BoC meeting dates with implied ZQ rate + daily snapshot history of market pricing."""
    fp_data = fedpath()
    effr = fp_data.get("effr")
    by_ym = {p["month"][:7]: p["rate"] for p in fp_data.get("path", []) if p.get("rate") is not None}

    meetings = []
    try:
        cal = json.loads((Path(__file__).parent / "calendar_manual.json").read_text(encoding="utf-8"))
        today_str = date.today().isoformat()
        for ev in cal.get("events", []):
            dt = ev.get("date", "")
            title = ev.get("name") or ev.get("title", "")
            if dt >= today_str and ("FOMC" in title or "Bank of Canada" in title):
                ym = dt[:7]
                imp = by_ym.get(ym)
                bp_chg = round((imp - effr) * 100, 1) if (imp is not None and effr is not None and "FOMC" in title) else None
                prob_cut25 = round(max(0.0, min(100.0, (-bp_chg / 25.0) * 100.0)), 1) if bp_chg is not None else None
                meetings.append({
                    "date": dt, "title": title, "country": ev.get("country", ""),
                    "impliedRate": imp if "FOMC" in title else None,
                    "impliedBp": bp_chg, "probCut25": prob_cut25,
                })
    except Exception:
        pass

    try:
        hist = json.loads(FEDPATH_HIST_FILE.read_text(encoding="utf-8")) if FEDPATH_HIST_FILE.exists() else {}
    except Exception:
        hist = {}
    snapshots = [{"date": d, **v} for d, v in sorted(hist.items())]
    return {"effr": effr, "meetings": meetings[:10], "snapshots": snapshots}


@router.get("/oilcurve")
def oilcurve():
    def build():
        return {"WTI": _strip("CL", "NYM", 13, 1), "Brent": _strip("BZ", "NYM", 13, 2)}
    return cached("macro:oil", 900, build)


def prewarm():
    """Fetch Fixed Income, Curve Analyzer, and Oil Curve datasets simultaneously in the background."""
    def _safe(fn):
        try:
            fn()
        except Exception:
            pass

    def run():
        jobs = [oilcurve]
        if fred_key():
            jobs.extend([
                curves,
                macro,
                fedpath,
                lambda: curvepanel("US"),
                lambda: curvepanel("CA"),
                lambda: curvelab("US"),
                lambda: curvelab("CA"),
            ])
        with ThreadPoolExecutor(max_workers=len(jobs)) as pool:
            for j in jobs:
                pool.submit(_safe, j)
    threading.Thread(target=run, daemon=True, name="macro-prewarm").start()


# ---------------------------------------------------------------- curve analyzer: full daily history per curve
JP_CURVE = [(t, t) for t in ("1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "15Y", "20Y", "30Y", "40Y")]
UK_CURVE = [("O/N", "sonia"), ("5Y", "IUDSNPY"), ("10Y", "IUDMNPY"), ("20Y", "IUDLNPY")]
_uk = lambda sid: _fred("IUDSOIA") if sid == "sonia" else _boe(sid)  # noqa: E731
CURVES = {"US": ("US Treasuries", US_CURVE, _fred), "CA": ("Government of Canada", CA_CURVE, _valet),
          "EU": ("Euro area AAA (ECB)", EU_CURVE, _ecb), "UK": ("UK gilts (BoE par yields)", UK_CURVE, _uk),
          "JP": ("Japan JGBs (Ministry of Finance)", JP_CURVE, _mof)}
TENOR_YEARS = {"O/N": 1 / 365, "1M": 1 / 12, "3M": 0.25, "6M": 0.5, "1Y": 1, "2Y": 2, "3Y": 3, "5Y": 5, "7Y": 7,
               "10Y": 10, "15Y": 15, "20Y": 20, "30Y": 30, "40Y": 40, "Long": 30}  # BoC "Long" is its long-term (~30-year) benchmark


@router.get("/curvepanel")
def curvepanel(curve: str):
    """Every tenor of one curve, aligned by date (yields in %). The page builds curves, spreads and stats from it."""
    if curve not in CURVES:
        raise HTTPException(404, "unknown curve")
    name, points, fetch = CURVES[curve]

    def build():
        cols = {t: s for t, s in _fetch_tenors(points, fetch) if not isinstance(s, Exception) and len(s)}
        if not cols:
            raise HTTPException(503, "curve data unavailable")
        df = pd.DataFrame(cols).sort_index()
        df = df[~df.index.duplicated(keep="last")].ffill(limit=5).dropna(how="all")
        rows = [[None if pd.isna(v) else round(float(v), 4) for v in row] for row in df.itertuples(index=False)]
        return {"curve": curve, "name": name, "tenors": [{"label": t, "years": TENOR_YEARS[t]} for t in df.columns],
                "dates": [d.date().isoformat() for d in df.index], "values": rows}
    return cached(f"panel:{curve}", 900, build)


def _interp_yield(pts: list[tuple[float, float]], target_yr: float) -> float | None:
    if not pts:
        return None
    pts = sorted(pts, key=lambda x: x[0])
    if target_yr <= pts[0][0]:
        return pts[0][1]
    if target_yr >= pts[-1][0]:
        return pts[-1][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x0 <= target_yr <= x1:
            if x1 == x0:
                return y0
            w = (target_yr - x0) / (x1 - x0)
            return y0 + w * (y1 - y0)
    return None


def _bootstrap_spot(par_grid: list[tuple[float, float]]) -> list[tuple[float, float]]:
    """Bootstrap semiannual spot (zero) rates (%) from a par yield grid [(years, pct)]."""
    max_t = max(t for t, _ in par_grid)
    dfs: dict[float, float] = {}
    spots: list[tuple[float, float]] = []
    for t, y in par_grid:
        if t < 0.5:
            z = y / 100.0
            dfs[t] = 1.0 / (1.0 + z * t)
            spots.append((t, round(y, 4)))
    steps = [round(0.5 * k, 2) for k in range(1, int(round(max_t * 2)) + 1)]
    for t in steps:
        py = _interp_yield(par_grid, t)
        if py is None:
            continue
        c = (py / 100.0) / 2.0
        pv_cpns = 0.0
        n = int(round(t * 2))
        for k in range(1, n):
            tk = round(0.5 * k, 2)
            dfk = dfs.get(tk)
            if dfk is None:
                dfk = math.exp(-((_interp_yield(par_grid, tk) or py) / 100.0) * tk)
            pv_cpns += c * dfk
        df_t = max(1e-6, (1.0 - pv_cpns) / (1.0 + c))
        dfs[t] = df_t
        spot_rate = 2.0 * (df_t ** (-1.0 / (2.0 * t)) - 1.0) * 100.0
        if any(abs(t - pt) < 1e-6 for pt, _ in par_grid):
            spots.append((t, round(spot_rate, 4)))
    return sorted(spots, key=lambda x: x[0])


def _par_mod_dur(ytm_pct: float, years: float) -> float:
    if years <= 0.5:
        return years / (1.0 + (ytm_pct / 100.0) * years)
    y = max(1e-5, ytm_pct / 100.0) / 2.0
    n = max(1, int(round(years * 2)))
    return (1.0 - (1.0 + y) ** (-n)) / (2.0 * y)


def _implied_fwd(spot_pts: list[tuple[float, float]], t_start: float, t_len: float) -> float | None:
    s1 = _interp_yield(spot_pts, t_start)
    s2 = _interp_yield(spot_pts, t_start + t_len)
    if s1 is None or s2 is None:
        return None
    r1, r2 = s1 / 100.0, s2 / 100.0
    num_f = (1.0 + r2 / 2.0) ** (2.0 * (t_start + t_len))
    den_f = (1.0 + r1 / 2.0) ** (2.0 * t_start)
    if den_f <= 0 or num_f <= 0:
        return None
    fwd = 2.0 * ((num_f / den_f) ** (1.0 / (2.0 * t_len)) - 1.0) * 100.0
    return round(fwd, 4)


@router.get("/curvelab")
def curvelab(country: str = "US"):
    """Spot curve, implied forwards, carry & roll-down table, and curve move decomposition."""
    country = country.upper()
    if country not in CURVES:
        raise HTTPException(404, "unknown curve")

    def build():
        panel = curvepanel(country)
        dates = panel["dates"]
        tenors = panel["tenors"]
        vals = panel["values"]
        if not dates:
            raise HTTPException(503, "empty curve")

        def pts_at(idx: int) -> list[tuple[float, float]]:
            out = []
            for j, t in enumerate(tenors):
                v = None
                for k in range(idx, max(-1, idx - 6), -1):
                    if vals[k][j] is not None:
                        v = vals[k][j]
                        break
                if v is not None:
                    out.append((float(t["years"]), float(v)))
            return sorted(out, key=lambda x: x[0])

        def idx_offset(days: int) -> int:
            target = (date.fromisoformat(dates[-1]) - timedelta(days=days)).isoformat()
            ans = 0
            for i, d in enumerate(dates):
                if d <= target:
                    ans = i
            return ans

        idx_now = len(dates) - 1
        idx_1d = max(0, idx_now - 1)
        idx_1w = idx_offset(7)
        idx_1m = idx_offset(30)
        idx_3m = idx_offset(91)
        idx_1y = idx_offset(365)
        ytd_target = f"{date.fromisoformat(dates[-1]).year - 1}-12-31"
        idx_ytd = 0
        for i, d in enumerate(dates):
            if d <= ytd_target:
                idx_ytd = i

        par_now = pts_at(idx_now)
        par_1m = pts_at(idx_1m)
        par_1y = pts_at(idx_1y)
        spot_now = _bootstrap_spot(par_now)
        spot_1m = _bootstrap_spot(par_1m)
        spot_1y = _bootstrap_spot(par_1y)

        max_yr = par_now[-1][0] if par_now else 30.0
        std_yrs = [y for y in (0.25, 0.5, 1, 2, 3, 5, 7, 10, 15, 20, 30) if y <= max_yr + 0.01]
        curves_grid = []
        for yr in std_yrs:
            lbl = "3M" if yr == 0.25 else "6M" if yr == 0.5 else f"{int(yr)}Y"
            curves_grid.append({
                "label": lbl,
                "years": yr,
                "par": round(_interp_yield(par_now, yr), 4) if _interp_yield(par_now, yr) is not None else None,
                "spot": round(_interp_yield(spot_now, yr), 4) if _interp_yield(spot_now, yr) is not None else None,
                "fwd1y": _implied_fwd(spot_now, yr, 1.0) if yr + 1.0 <= max_yr else None,
            })

        fwd_specs = [("1y1y", 1, 1), ("2y1y", 2, 1), ("5y5y", 5, 5), ("10y10y", 10, 10)]
        forwards = []
        for lbl, t0, tl in fwd_specs:
            if t0 + tl > max_yr + 0.01:
                continue
            v_now = _implied_fwd(spot_now, t0, tl)
            v_1m = _implied_fwd(spot_1m, t0, tl)
            v_1y = _implied_fwd(spot_1y, t0, tl)
            forwards.append({
                "label": lbl,
                "rate": round(v_now, 3) if v_now is not None else None,
                "chg1mBp": round((v_now - v_1m) * 100, 1) if v_now is not None and v_1m is not None else None,
                "chg1yBp": round((v_now - v_1y) * 100, 1) if v_now is not None and v_1y is not None else None,
            })

        fund_map = {"US": "sofr", "CA": "corra", "EU": "estr", "UK": "sonia", "JP": "jp_call"}
        fund_rate = None
        try:
            fs = series(fund_map[country])
            if len(fs):
                fund_rate = float(fs.iloc[-1])
        except Exception:
            pass
        if fund_rate is None:
            fund_rate = _interp_yield(par_now, 0.25) or (par_now[0][1] if par_now else 0.0)

        carry_tenors = [y for y in (2, 3, 5, 7, 10, 20, 30) if y <= max_yr + 0.01]
        carry_roll = []
        for yr in carry_tenors:
            y_t = _interp_yield(par_now, yr)
            if y_t is None:
                continue
            row = {"tenor": f"{yr}Y", "years": yr, "yield": round(y_t, 3), "modDur": round(_par_mod_dur(y_t, yr), 2), "horizons": {}}
            for h_lbl, h_yr in (("3M", 0.25), ("6M", 0.5), ("12M", 1.0)):
                y_rolled = _interp_yield(par_now, max(0.25, yr - h_yr))
                dur_after = _par_mod_dur(y_rolled or y_t, max(0.25, yr - h_yr))
                carry_bp = (y_t - fund_rate) * h_yr * 100.0
                roll_bp = ((y_t - y_rolled) * dur_after * 100.0) if y_rolled is not None else 0.0
                tot_bp = carry_bp + roll_bp
                be_bp = tot_bp / max(0.1, dur_after)
                row["horizons"][h_lbl] = {
                    "carryBp": round(carry_bp, 1),
                    "rollBp": round(roll_bp, 1),
                    "totalBp": round(tot_bp, 1),
                    "retPct": round(tot_bp / 100.0, 2),
                    "breakevenBp": round(be_bp, 1),
                }
            carry_roll.append(row)

        def decomp_since(idx0: int) -> dict:
            p0 = pts_at(idx0)
            y2_0, y5_0, y10_0, y30_0 = (_interp_yield(p0, x) for x in (2, 5, 10, min(30, max_yr)))
            y2_1, y5_1, y10_1, y30_1 = (_interp_yield(par_now, x) for x in (2, 5, 10, min(30, max_yr)))
            diffs = [(y1 - y0) * 100.0 for y0, y1 in ((y2_0, y2_1), (y5_0, y5_1), (y10_0, y10_1), (y30_0, y30_1)) if y0 is not None and y1 is not None]
            lvl = round(sum(diffs) / len(diffs), 1) if diffs else None
            d2 = (y2_1 - y2_0) * 100.0 if y2_0 is not None and y2_1 is not None else None
            d5 = (y5_1 - y5_0) * 100.0 if y5_0 is not None and y5_1 is not None else None
            d10 = (y10_1 - y10_0) * 100.0 if y10_0 is not None and y10_1 is not None else None
            d30 = (y30_1 - y30_0) * 100.0 if y30_0 is not None and y30_1 is not None else None
            s210 = round(d10 - d2, 1) if d10 is not None and d2 is not None else None
            s530 = round(d30 - d5, 1) if d30 is not None and d5 is not None else None
            fly = round(2 * d5 - d2 - d10, 1) if None not in (d2, d5, d10) else None
            reg = "Little changed"
            if d2 is not None and d10 is not None and (abs(d2) >= 3 or abs(d10) >= 3):
                if d2 >= 0 and d10 >= 0:
                    reg = "Bear flattening" if d2 > d10 else "Bear steepening"
                elif d2 <= 0 and d10 <= 0:
                    reg = "Bull steepening" if abs(d2) > abs(d10) else "Bull flattening"
                else:
                    reg = "Steepening twist" if d10 > d2 else "Flattening twist"
            return {"levelBp": lvl, "slope2s10sBp": s210, "slope5s30sBp": s530, "curvature2s5s10sBp": fly, "regime": reg}

        decomposition = {
            "1D": decomp_since(idx_1d),
            "1W": decomp_since(idx_1w),
            "1M": decomp_since(idx_1m),
            "3M": decomp_since(idx_3m),
            "YTD": decomp_since(idx_ytd),
            "1Y": decomp_since(idx_1y),
        }
        return {
            "country": country,
            "name": panel["name"],
            "asOf": dates[-1],
            "fundingRate": round(fund_rate, 3),
            "grid": curves_grid,
            "forwards": forwards,
            "carryRoll": carry_roll,
            "decomposition": decomposition,
        }

    return cached(f"curvelab:{country}", 900, build)
