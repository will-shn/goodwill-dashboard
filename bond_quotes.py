"""Global Sovereign Country Quotes & Individual Corporate/Sovereign Bond Quotes.

100% free data sources:
  - Onvista public bond snapshot API (live multi-venue bid/ask/last, YTM, duration,
    convexity, BPV, benchmark spread, coupon schedule, issuance, performance)
  - OpenFIGI API (Bloomberg FIGI, ticker, market sector, exchange)
  - GLEIF API (official Legal Entity Identifier / LEI, domicile)
  - FRED / macro.py (live US Treasury curve for G-spread interpolation)
  - bonds.py (US Treasury Fiscal Data + TreasuryDirect for the US Country Quote Page)
  - Yahoo Finance (corporate issuer sector, industry, market cap, logo ticker)
"""
from __future__ import annotations

import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone

import requests
import yfinance as yf
from fastapi import APIRouter, HTTPException

import bonds as us_bonds
from cache import saved
from macro import _fred, fred_key

router = APIRouter()

UA = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}
ISIN_RE = re.compile(r"^[A-Z]{2}[A-Z0-9]{9}[0-9]$")

# ------------------------------------------------------------------ Ratings & Curated Universe
# Sovereign credit ratings (Moody's / S&P / Fitch) — updated cleanly in one place.
SOVEREIGN_RATINGS: dict[str, dict] = {
    # North America
    "US": {"name": "United States", "official": "United States of America", "group": "DM", "ccy": "USD", "bench": "vs OTR Curve",
           "moodys": "Aa1", "moodysOut": "Stable", "sp": "AA+", "spOut": "Stable", "fitch": "AA+", "fitchOut": "Stable"},
    "CA": {"name": "Canada", "official": "Government of Canada", "group": "DM", "ccy": "CAD", "bench": "vs UST",
           "moodys": "Aaa", "moodysOut": "Stable", "sp": "AAA", "spOut": "Stable", "fitch": "AA+", "fitchOut": "Stable"},
    # Europe
    "DE": {"name": "Germany", "official": "Federal Republic of Germany", "group": "DM", "ccy": "EUR", "bench": "vs Bund",
           "moodys": "Aaa", "moodysOut": "Stable", "sp": "AAA", "spOut": "Stable", "fitch": "AAA", "fitchOut": "Stable"},
    "FR": {"name": "France", "official": "French Republic", "group": "DM", "ccy": "EUR", "bench": "vs Bund",
           "moodys": "Aa3", "moodysOut": "Stable", "sp": "AA-", "spOut": "Stable", "fitch": "AA-", "fitchOut": "Negative"},
    "IT": {"name": "Italy", "official": "Italian Republic", "group": "DM", "ccy": "EUR", "bench": "vs Bund",
           "moodys": "Baa3", "moodysOut": "Stable", "sp": "BBB+", "spOut": "Stable", "fitch": "BBB", "fitchOut": "Positive"},
    "ES": {"name": "Spain", "official": "Kingdom of Spain", "group": "DM", "ccy": "EUR", "bench": "vs Bund",
           "moodys": "Baa1", "moodysOut": "Positive", "sp": "A", "spOut": "Stable", "fitch": "A-", "fitchOut": "Stable"},
    "GB": {"name": "United Kingdom", "official": "United Kingdom of Great Britain", "group": "DM", "ccy": "GBP", "bench": "vs Gilt",
           "moodys": "Aa3", "moodysOut": "Stable", "sp": "AA", "spOut": "Stable", "fitch": "AA-", "fitchOut": "Stable"},
    "CH": {"name": "Switzerland", "official": "Swiss Confederation", "group": "DM", "ccy": "CHF", "bench": "vs Swiss",
           "moodys": "Aaa", "moodysOut": "Stable", "sp": "AAA", "spOut": "Stable", "fitch": "AAA", "fitchOut": "Stable"},
    "PL": {"name": "Poland", "official": "Republic of Poland", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "A2", "moodysOut": "Stable", "sp": "A-", "spOut": "Stable", "fitch": "A-", "fitchOut": "Stable"},
    "TR": {"name": "Turkey", "official": "Republic of Türkiye", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "B1", "moodysOut": "Positive", "sp": "BB-", "spOut": "Stable", "fitch": "BB-", "fitchOut": "Stable"},
    # Asia-Pacific
    "JP": {"name": "Japan", "official": "Government of Japan", "group": "DM", "ccy": "JPY", "bench": "vs UST",
           "moodys": "A1", "moodysOut": "Stable", "sp": "A+", "spOut": "Stable", "fitch": "A", "fitchOut": "Stable"},
    "AU": {"name": "Australia", "official": "Commonwealth of Australia", "group": "DM", "ccy": "AUD", "bench": "vs ACGB",
           "moodys": "Aaa", "moodysOut": "Stable", "sp": "AAA", "spOut": "Stable", "fitch": "AAA", "fitchOut": "Stable"},
    "KR": {"name": "South Korea", "official": "Republic of Korea", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Aa2", "moodysOut": "Stable", "sp": "AA", "spOut": "Stable", "fitch": "AA-", "fitchOut": "Stable"},
    "IN": {"name": "India", "official": "Republic of India", "group": "EM", "ccy": "INR", "bench": "vs UST",
           "moodys": "Baa3", "moodysOut": "Stable", "sp": "BBB-", "spOut": "Positive", "fitch": "BBB-", "fitchOut": "Stable"},
    "CN": {"name": "China", "official": "People's Republic of China", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "A1", "moodysOut": "Negative", "sp": "A+", "spOut": "Stable", "fitch": "A+", "fitchOut": "Negative"},
    # LatAm
    "MX": {"name": "Mexico", "official": "United Mexican States", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Baa2", "moodysOut": "Negative", "sp": "BBB", "spOut": "Stable", "fitch": "BBB-", "fitchOut": "Stable"},
    "BR": {"name": "Brazil", "official": "Federative Republic of Brazil", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Ba1", "moodysOut": "Positive", "sp": "BB", "spOut": "Stable", "fitch": "BB", "fitchOut": "Stable"},
    "CO": {"name": "Colombia", "official": "Republic of Colombia", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Baa2", "moodysOut": "Negative", "sp": "BB+", "spOut": "Negative", "fitch": "BB+", "fitchOut": "Negative"},
    "AR": {"name": "Argentina", "official": "The Republic of Argentina", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Caa1", "moodysOut": "Positive", "sp": "CCC+", "spOut": "Stable", "fitch": "CCC+", "fitchOut": "Stable"},
    # Africa
    "ZA": {"name": "South Africa", "official": "Republic of South Africa", "group": "EM", "ccy": "USD", "bench": "vs UST",
           "moodys": "Ba2", "moodysOut": "Stable", "sp": "BB-", "spOut": "Positive", "fitch": "BB-", "fitchOut": "Stable"},
}

SOVEREIGN_ISINS: dict[str, list[str]] = {
    "AR": ["US040114HX11", "US040114HS26", "US040114HT09", "US040114HU71", "US040114HV54", "US040114HW38"],
    "BR": ["US105756BZ27", "US105756CB40", "US105756CC23", "US105756CE88", "US105756BV13", "US105756BW95"],
    "MX": ["US91087BAH33", "US91087BAM28", "US91087BAN01", "US91087BAS97"],
    "TR": ["US900123CT57", "US900123CY43", "US900123DD96", "US900123DG28", "US900123DJ66"],
    "CO": ["US195325DL65", "US195325DP79", "US195325DR36", "US195325DS19"],
    "ZA": ["US836205AW44", "US836205BA15", "US836205AY00", "US836205BB97"],
    "DE": ["DE0001102440", "DE0001102507", "DE0001102580", "DE000BU2Z023", "DE0001102481", "DE0001102572"],
    "FR": ["FR0013407236", "FR0013516549", "FR0014007L00", "FR001400L834"],
    "IT": ["IT0005403396", "IT0005436693", "IT0005494239", "IT0005518128"],
    "ES": ["ES0000012F76", "ES0000012G34", "ES0000012H41", "ES0000012I32", "ES0000012K61", "ES0000012L78"],
    "GB": ["GB00BJMHB534", "GB00BL68HH02", "GB00BM8Z2S21"],
    "CH": ["CH0224397007", "CH0224397171", "CH0344958498", "CH0440081393", "CH0557778310"],
    "PL": ["US731011AV42", "US731011AW25", "XS2586944147"],
    "AU": ["AU000XCLWAX7", "AU0000018442", "AU0000087454", "AU0000101792"],
    "KR": ["US50064FAQ72"],
    "CN": ["US16955EAF79"],
    "IN": [],
}

# Corporate issuer metadata (ticker for logo + ratings + sector fallback)
CORP_ISSUERS: dict[str, dict] = {
    "MSFT": {"name": "Microsoft Corporation", "sector": "Technology", "industry": "Software — Infrastructure", "cc": "US",
             "moodys": "Aaa", "sp": "AAA", "fitch": "WD", "grade": "IG"},
    "AAPL": {"name": "Apple Inc.", "sector": "Technology", "industry": "Consumer Electronics", "cc": "US",
             "moodys": "Aaa", "sp": "AA+", "fitch": "—", "grade": "IG"},
    "NVDA": {"name": "NVIDIA Corporation", "sector": "Technology", "industry": "Semiconductors", "cc": "US",
             "moodys": "Aa3", "sp": "AA-", "fitch": "—", "grade": "IG"},
    "GOOGL": {"name": "Alphabet Inc.", "sector": "Communication Services", "industry": "Internet Content & Info", "cc": "US",
              "moodys": "Aa2", "sp": "AA+", "fitch": "—", "grade": "IG"},
    "JPM": {"name": "JPMorgan Chase & Co.", "sector": "Financial Services", "industry": "Banks — Diversified", "cc": "US",
            "moodys": "A1", "sp": "A-", "fitch": "AA-", "grade": "IG"},
    "BAC": {"name": "Bank of America Corp.", "sector": "Financial Services", "industry": "Banks — Diversified", "cc": "US",
            "moodys": "A1", "sp": "A-", "fitch": "AA-", "grade": "IG"},
    "XOM": {"name": "Exxon Mobil Corporation", "sector": "Energy", "industry": "Oil & Gas Integrated", "cc": "US",
            "moodys": "Aa2", "sp": "AA-", "fitch": "—", "grade": "IG"},
    "ORCL": {"name": "Oracle Corporation", "sector": "Technology", "industry": "Software — Infrastructure", "cc": "US",
             "moodys": "Baa2", "sp": "BBB", "fitch": "BBB", "grade": "IG"},
    "T": {"name": "AT&T Inc.", "sector": "Communication Services", "industry": "Telecom Services", "cc": "US",
          "moodys": "Baa2", "sp": "BBB", "fitch": "BBB+", "grade": "IG"},
    "F": {"name": "Ford Motor Company", "sector": "Consumer Cyclical", "industry": "Auto Manufacturers", "cc": "US",
          "moodys": "Ba1", "sp": "BBB-", "fitch": "BBB-", "grade": "HY"},
    "PEMEX": {"name": "Petróleos Mexicanos (Pemex)", "sector": "Energy", "industry": "Oil & Gas Integrated", "cc": "MX",
              "moodys": "B3", "sp": "BBB", "fitch": "B+", "grade": "HY"},
    "PBR": {"name": "Petrobras Global Finance", "sector": "Energy", "industry": "Oil & Gas Integrated", "cc": "BR",
            "moodys": "Ba1", "sp": "BB", "fitch": "BB", "grade": "HY"},
}

# Verified live corporate bond ISINs -> equity ticker key
CORPORATE_ISINS: list[tuple[str, str]] = [
    ("US594918BY93", "MSFT"),
    ("US594918CC64", "MSFT"),
    ("US594918CD48", "MSFT"),
    ("US037833DN70", "AAPL"),
    ("US037833EC07", "AAPL"),
    ("US67066GAF19", "NVDA"),
    ("US02079KAC18", "GOOGL"),
    ("US02079KAF49", "GOOGL"),
    ("US46647PBV76", "JPM"),
    ("US06051GHD43", "BAC"),
    ("US30231GBH48", "XOM"),
    ("US68389XCE31", "ORCL"),
    ("US00206RDQ20", "T"),
    ("US00206RKG64", "T"),
    ("US345370CR99", "F"),
    ("US345370DA55", "F"),
    ("US71654QDE98", "PEMEX"),
    ("US71654QDF63", "PEMEX"),
    ("US71647NBH17", "PBR"),
    ("US71647NBL29", "PBR"),
]

_ISIN_TO_TICKER: dict[str, str] = {isin: tk for isin, tk in CORPORATE_ISINS}
_ISIN_TO_COUNTRY: dict[str, str] = {isin: cc for cc, ls in SOVEREIGN_ISINS.items() for isin in ls}

# German -> English translations for Onvista enums
_COUPON_PERIOD_EN = {
    "6 Monate": "Semiannually",
    "12 Monate": "Annually",
    "1 Jahr": "Annually",
    "3 Monate": "Quarterly",
    "1 Monat": "Monthly",
    "Nullkupon": "Zero Coupon",
}
_COUPON_TYPE_EN = {
    "Fest": "Fixed: Plain Vanilla",
    "Variabel": "Floating Rate",
    "Nullkupon": "Zero Coupon",
    "Stufenzins": "Step-Up Fixed",
}
_BOND_TYPE_EN = {
    "Anleihe": "Note / Bond",
    "Staatsanleihe": "Sovereign Bond",
    "Unternehmensanleihe": "Corporate Bond",
    "Nullkuponanleihe": "Zero-Coupon Bond",
    "Wandelanleihe": "Convertible Bond",
}
_ISSUER_TYPE_EN = {
    "Unternehmen": "Corporate",
    "Staat": "Sovereign",
    "Bank": "Financial / Bank",
    "Supranational": "Supranational",
}


# ------------------------------------------------------------------ Helpers & Bond Math
def _f(x, d: int = 4):
    try:
        v = float(x)
        return round(v, d) if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _date_iso(s) -> str | None:
    if not s:
        return None
    s = str(s).strip()
    return s[:10] if len(s) >= 10 and s[4] == "-" else None


def _years_to(mat_iso: str | None) -> float | None:
    if not mat_iso:
        return None
    try:
        d = date.fromisoformat(mat_iso)
        yrs = (d - date.today()).days / 365.25
        return round(max(0.01, yrs), 3)
    except ValueError:
        return None


def _solve_bond_math(clean_price: float, coupon_pct: float, years: float, freq: int = 2) -> dict:
    """Compute YTM (%), Macaulay duration, Modified duration, Convexity, and DV01 when API omits them."""
    if clean_price is None or clean_price <= 0 or years is None or years <= 0:
        return {}
    freq = max(1, int(freq or 2))
    c = (coupon_pct or 0.0) / freq
    n = max(1, int(round(years * freq)))
    # Build fractional period schedule from today to maturity
    rem = years * freq - math.floor(years * freq)
    t0 = rem if rem > 0.05 else 1.0
    times = [t0 + k for k in range(n)]
    if times and times[-1] > years * freq + 0.5:
        times = times[:-1] or [years * freq]

    def price_at(y: float) -> float:
        r = y / freq
        if r <= -0.95:
            return 1e9
        pv = 0.0
        for i, t in enumerate(times):
            cf = c + (100.0 if i == len(times) - 1 else 0.0)
            pv += cf / ((1.0 + r) ** t)
        return pv

    # Bisection for YTM between -5% and 80%
    lo, hi = -0.05, 0.80
    for _ in range(60):
        mid = 0.5 * (lo + hi)
        if price_at(mid) > clean_price:
            lo = mid
        else:
            hi = mid
    ytm = 0.5 * (lo + hi)
    r = ytm / freq
    pv_total = 0.0
    mac_num = 0.0
    conv_num = 0.0
    for i, t in enumerate(times):
        cf = c + (100.0 if i == len(times) - 1 else 0.0)
        pv = cf / ((1.0 + r) ** t)
        pv_total += pv
        t_yr = t / freq
        mac_num += t_yr * pv
        conv_num += (t_yr * (t_yr + 1.0 / freq)) * pv
    if pv_total <= 0:
        return {}
    mac_dur = mac_num / pv_total
    mod_dur = mac_dur / (1.0 + r)
    conv = conv_num / (pv_total * (1.0 + r) ** 2)
    dv01 = pv_total * mod_dur * 0.0001
    return {
        "ytm": round(ytm * 100, 3),
        "macDur": round(mac_dur, 3),
        "modDur": round(mod_dur, 3),
        "convexity": round(conv, 2),
        "dv01": round(dv01, 5),
    }


def _ust_curve() -> list[tuple[float, float]]:
    """Live US Treasury constant-maturity curve from FRED (years -> yield %)."""
    def load():
        pts = []
        if not fred_key():
            return pts
        series = [
            (0.25, "DGS3MO"), (0.5, "DGS6MO"), (1.0, "DGS1"), (2.0, "DGS2"),
            (3.0, "DGS3"), (5.0, "DGS5"), (7.0, "DGS7"), (10.0, "DGS10"),
            (20.0, "DGS20"), (30.0, "DGS30"),
        ]
        for yr, sid in series:
            try:
                s = _fred(sid, 15)
                if not s.empty:
                    v = _f(s.iloc[-1], 3)
                    if v is not None:
                        pts.append((yr, v))
            except Exception:
                pass
        return pts

    pts, _ = saved("bq:ust_curve", 1800, load)
    return pts or []


def _interp_ust(years: float | None) -> float | None:
    if years is None:
        return None
    pts = _ust_curve()
    if not pts:
        return None
    if years <= pts[0][0]:
        return pts[0][1]
    if years >= pts[-1][0]:
        return pts[-1][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x0 <= years <= x1:
            t = (years - x0) / max(1e-6, x1 - x0)
            return round(y0 + t * (y1 - y0), 3)
    return pts[-1][1]


# ------------------------------------------------------------------ External Fetchers
def _onvista_snapshot(isin: str) -> dict | None:
    isin = isin.strip().upper()
    if not ISIN_RE.match(isin):
        return None

    def load():
        try:
            r = requests.get(
                f"https://api.onvista.de/api/v1/bonds/ISIN:{isin}/snapshot",
                headers=UA,
                timeout=12,
            )
            return r.json() if r.ok else None
        except Exception:
            return None

    val, _ = saved(f"bq:ov:{isin}", 900, load)
    return val


def _openfigi(isin: str) -> dict:
    isin = isin.strip().upper()

    def load():
        try:
            r = requests.post(
                "https://api.openfigi.com/v3/mapping",
                json=[{"idType": "ID_ISIN", "idValue": isin}],
                headers={"Content-Type": "application/json", **UA},
                timeout=10,
            )
            if not r.ok:
                return {}
            arr = r.json()
            if arr and isinstance(arr, list) and arr[0].get("data"):
                d = arr[0]["data"][0]
                return {
                    "figi": d.get("figi"),
                    "ticker": d.get("ticker"),
                    "name": d.get("name"),
                    "exchCode": d.get("exchCode"),
                    "marketSector": d.get("marketSector"),
                    "securityType": d.get("securityType"),
                    "securityDescription": d.get("securityDescription"),
                }
        except Exception:
            pass
        return {}

    val, _ = saved(f"bq:figi:{isin}", 86400, load)
    return val or {}


def _gleif_lei(issuer_name: str, country_code: str | None = None) -> dict:
    if not issuer_name:
        return {}
    clean = re.sub(r"\b(DL-Notes|EO-Notes|Bonds|Notes|Corp\.?|Inc\.?|LLC|AG|SE|PLC)\b.*", "", issuer_name, flags=re.I).strip(" ,.-")
    if len(clean) < 3:
        clean = issuer_name.strip()
    cc = (country_code or "").upper()

    def load():
        try:
            params = {"filter[entity.legalName]": clean, "page[size]": 5}
            if len(cc) == 2:
                params["filter[entity.legalAddress.country]"] = cc
            r = requests.get(
                "https://api.gleif.org/api/v1/lei-records",
                params=params,
                headers=UA,
                timeout=8,
            )
            data = (r.json() or {}).get("data") or [] if r.ok else []
            if not data and len(cc) == 2:
                r = requests.get("https://api.gleif.org/api/v1/lei-records", params={"filter[entity.legalName]": clean, "page[size]": 3}, headers=UA, timeout=8)
                data = (r.json() or {}).get("data") or [] if r.ok else []
            if not data:
                return {}
            # Prefer shortest legal name (parent holding/corp rather than regional subsidiary)
            rec = min(data, key=lambda x: len(((x.get("attributes") or {}).get("entity") or {}).get("legalName", {}).get("name") or "z" * 99))
            attrs = rec.get("attributes") or {}
            ent = attrs.get("entity") or {}
            addr = ent.get("legalAddress") or {}
            return {
                "lei": rec.get("id"),
                "legalName": (ent.get("legalName") or {}).get("name"),
                "jurisdiction": ent.get("jurisdiction"),
                "country": addr.get("country"),
                "city": addr.get("city"),
            }
        except Exception:
            return {}

    val, _ = saved(f"bq:lei2:{clean.lower()[:40]}:{cc}", 7 * 86400, load)
    return val or {}


def _yf_issuer_meta(ticker: str) -> dict:
    if not ticker or ticker in ("PEMEX",):
        return {}

    def load():
        try:
            info = yf.Ticker(ticker).info or {}
            return {
                "longName": info.get("longName") or info.get("shortName"),
                "sector": info.get("sector"),
                "industry": info.get("industry"),
                "country": info.get("country"),
                "website": info.get("website"),
                "marketCap": info.get("marketCap"),
                "summary": (info.get("longBusinessSummary") or "")[:420],
            }
        except Exception:
            return {}

    val, _ = saved(f"bq:yf:{ticker}", 86400, load)
    return val or {}


def _guess_equity_ticker(isin: str, issuer_name: str, figi_ticker: str | None) -> str | None:
    if isin in _ISIN_TO_TICKER:
        return _ISIN_TO_TICKER[isin]
    if figi_ticker:
        head = figi_ticker.split()[0].upper()
        if head in CORP_ISSUERS:
            return head
        if re.match(r"^[A-Z]{1,5}$", head) and isin not in _ISIN_TO_COUNTRY:
            return head
    low = (issuer_name or "").lower()
    for tk, meta in CORP_ISSUERS.items():
        if meta["name"].split()[0].lower() in low:
            return tk
    return None


def _parse_bond_summary(isin: str, raw: dict | None, country_hint: str | None = None) -> dict | None:
    if not raw or not isinstance(raw, dict):
        return None
    inst = raw.get("instrument") or {}
    q = raw.get("quote") or {}
    det = raw.get("bondsDetails") or {}
    base = raw.get("bondsBaseData") or {}
    fig = raw.get("bondsFigures") or {}
    iss = raw.get("bondsIssuer") or {}
    perf = raw.get("cnPerformance") or {}

    last = _f(q.get("last"), 3)
    bid = _f(q.get("bid"), 3)
    ask = _f(q.get("ask"), 3)
    price = last or (round((bid + ask) / 2, 3) if bid and ask else bid or ask)
    coupon = _f(det.get("coupon"), 3)
    mat = _date_iso(base.get("datetimeMaturity") or base.get("datetimeRedemption"))
    years = _years_to(mat)
    ccy = det.get("isoCurrency") or q.get("isoCurrency") or "USD"

    period_raw = base.get("nameCouponPeriod") or ""
    freq = 1 if ("12" in period_raw or "Jahr" in period_raw) else 4 if "3" in period_raw else 2

    ytm = _f(fig.get("yieldToMaturity"), 3)
    mod_dur = _f(fig.get("modifyDuration"), 3)
    mac_dur = _f(fig.get("macaulayDuration"), 3)
    conv = _f(fig.get("convexity"), 2)
    dv01 = _f(fig.get("basePointValue"), 5)
    accrued = _f(fig.get("accruedInterest"), 4)

    # Fill missing analytics via our Python bond solver
    if price is not None and years is not None and (ytm is None or mod_dur is None):
        calc = _solve_bond_math(price, coupon or 0.0, years, freq)
        ytm = ytm if ytm is not None else calc.get("ytm")
        mod_dur = mod_dur if mod_dur is not None else calc.get("modDur")
        mac_dur = mac_dur if mac_dur is not None else calc.get("macDur")
        conv = conv if conv is not None else calc.get("convexity")
        dv01 = dv01 if dv01 is not None else calc.get("dv01")

    # G-Spread in bps (prefer Onvista spread * 100, else live FRED UST interpolation for USD bonds)
    g_spread = None
    bench_name = fig.get("nameSpreadBenchmark")
    if fig.get("spread") is not None:
        sp_val = _f(fig.get("spread"), 4)
        if sp_val is not None:
            g_spread = round(sp_val * 100, 1)
    if g_spread is None and ccy == "USD" and ytm is not None and years is not None:
        ust = _interp_ust(years)
        if ust is not None:
            g_spread = round((ytm - ust) * 100, 1)
            bench_name = bench_name or f"UST {round(years, 1)}Y ({ust:.2f}%)"

    outst = _f(base.get("volumeEmission"), 0)
    cusip = isin[2:11] if isin[:2] in ("US", "CA") else None
    tk = _ISIN_TO_TICKER.get(isin)
    is_sov = (country_hint is not None) or (isin in _ISIN_TO_COUNTRY) or (iss.get("idTypeIssuer") == 1)
    cc = country_hint or _ISIN_TO_COUNTRY.get(isin) or (iss.get("isoCountry") or "").upper() or isin[:2]

    # Clean short label (e.g. "ARGENT 2030", "MSFT 3.30% 27")
    short_name = det.get("shortName") or inst.get("name") or isin
    return {
        "isin": isin,
        "cusip": cusip,
        "wkn": inst.get("wkn"),
        "name": inst.get("name") or short_name,
        "shortName": short_name,
        "issuer": iss.get("name") or (CORP_ISSUERS.get(tk, {}).get("name") if tk else ""),
        "equityTicker": tk if tk not in ("PEMEX",) else None,
        "countryCode": cc,
        "isSovereign": is_sov,
        "currency": ccy,
        "coupon": coupon,
        "maturity": mat,
        "years": years,
        "price": price,
        "bid": bid,
        "ask": ask,
        "changePct": _f(q.get("performancePct"), 2) or _f(perf.get("performanceRelD1"), 2),
        "perf1Y": _f(perf.get("performanceRelW52"), 2) or _f(q.get("performance1YearPct"), 2),
        "ytm": ytm,
        "currentYield": _f(fig.get("currentYield"), 3),
        "modDur": mod_dur,
        "macDur": mac_dur,
        "convexity": conv,
        "dv01": dv01,
        "accrued": accrued,
        "gSpread": g_spread,
        "benchmark": bench_name,
        "outstanding": outst,
        "callable": bool(base.get("callable")),
        "grade": CORP_ISSUERS.get(tk, {}).get("grade") if tk else ("IG" if cc in ("US", "DE", "FR", "GB", "CA") else "EM"),
        "rating": (
            (CORP_ISSUERS[tk]["sp"] if tk in CORP_ISSUERS else None)
            or (SOVEREIGN_RATINGS[cc]["sp"] if cc in SOVEREIGN_RATINGS else None)
            or "—"
        ),
        "sector": CORP_ISSUERS.get(tk, {}).get("sector") if tk else "Sovereign",
        "asOf": _date_iso(q.get("datetimeLast") or fig.get("datetimeCalculation")),
    }


# ------------------------------------------------------------------ Country Quote Endpoints
@router.get("/api/sovereigns/countries")
def list_countries():
    out = []
    for code, meta in SOVEREIGN_RATINGS.items():
        out.append({
            "code": code,
            "name": meta["name"],
            "official": meta["official"],
            "group": meta["group"],
            "currency": meta["ccy"],
            "moodys": meta["moodys"],
            "sp": meta["sp"],
            "fitch": meta["fitch"],
            "bondCount": len(SOVEREIGN_ISINS.get(code, [])) if code != "US" else None,
        })
    return {"countries": out}


def _build_us_country() -> dict:
    meta = SOVEREIGN_RATINGS["US"]
    from screener import universe
    uni, _ = universe("us", "ust")
    rows = uni.get("rows") or []
    items = []
    wall_map: dict[int, dict] = {}
    for r in rows:
        v = r.get("v") or {}
        mat_ms = v.get("maturity")
        mat = datetime.fromtimestamp(mat_ms / 1000, tz=timezone.utc).date().isoformat() if mat_ms else None
        ytm = _f(v.get("ytm"), 3)
        dur = _f(v.get("duration"), 3)
        px = _f(v.get("price"), 3)
        outst = _f(v.get("outstanding"), 0)
        if not mat or ytm is None:
            continue
        yr = int(mat[:4])
        amt = outst or 0.0
        if amt > 0:
            w = wall_map.setdefault(yr, {"year": yr, "principal": 0.0, "count": 0, "bonds": []})
            w["principal"] += amt
            w["count"] += 1
            if len(w["bonds"]) < 6:
                w["bonds"].append({"cusip": r.get("s"), "name": r.get("n"), "principal": amt, "maturity": mat})
        items.append({
            "isin": None,
            "cusip": r.get("s"),
            "name": r.get("n"),
            "shortName": r.get("n"),
            "type": r.get("sec"),
            "coupon": _f(v.get("coupon"), 3),
            "maturity": mat,
            "years": _f(v.get("years"), 2),
            "price": px,
            "ytm": ytm,
            "modDur": dur,
            "gSpread": _f(v.get("spreadToCurve"), 1),
            "outstanding": outst,
            "currency": "USD",
            "otr": r.get("fam") == "On the run",
        })

    # For scatter & table, prioritize OTR + representative benchmark issues (up to 60) so the page stays crisp
    otrs = [b for b in items if b["otr"]]
    others = [b for b in items if not b["otr"] and b.get("type") in ("Note", "Bond") and b.get("modDur")]
    step = max(1, len(others) // 40)
    shown = otrs + others[::step][:40]
    shown.sort(key=lambda x: x.get("years") or 99)

    ytms = [b for b in items if b.get("ytm") is not None]
    lo_b = min(ytms, key=lambda x: x["ytm"]) if ytms else None
    hi_b = max(ytms, key=lambda x: x["ytm"]) if ytms else None
    sprs = [b["gSpread"] for b in items if b.get("gSpread") is not None]
    tot_outst = sum(b.get("outstanding") or 0 for b in items)
    mats = sorted({int(b["maturity"][:4]) for b in items if b.get("maturity")})
    wall = [
        {"year": y, "principal": round(v["principal"] / 1e9, 2), "count": v["count"], "bonds": v["bonds"]}
        for y, v in sorted(wall_map.items())
    ]

    return {
        "code": "US",
        "name": meta["name"],
        "officialName": meta["official"],
        "group": meta["group"],
        "currency": "USD",
        "benchmarkLabel": "vs OTR Curve",
        "ratings": meta,
        "asOf": uni.get("asOf"),
        "kpis": {
            "ytwMin": lo_b["ytm"] if lo_b else None,
            "ytwMax": hi_b["ytm"] if hi_b else None,
            "ytwLowBond": lo_b["shortName"] if lo_b else None,
            "ytwHighBond": hi_b["shortName"] if hi_b else None,
            "spreadMin": round(min(sprs), 1) if sprs else 0.0,
            "spreadMax": round(max(sprs), 1) if sprs else 0.0,
            "totalOutstanding": tot_outst,
            "bondCount": len(items),
            "maturityMin": mats[0] if mats else None,
            "maturityMax": mats[-1] if mats else None,
        },
        "bonds": shown,
        "maturityWall": wall,
        "source": "US Treasury Fiscal Data & TreasuryDirect FedInvest",
    }


def _build_curve_country(code: str) -> dict:
    """Country quote page backed by official central-bank / MoF benchmark curves (Canada GoC, Japan JGB)."""
    from macro import curves as macro_curves
    meta = SOVEREIGN_RATINGS[code]
    all_c = macro_curves() or {}
    c = all_c.get(code) or {}
    rows = c.get("rows") or []
    tenor_yrs = {"O/N": 0.08, "1M": 0.08, "3M": 0.25, "6M": 0.5, "1Y": 1.0, "2Y": 2.0,
                 "3Y": 3.0, "5Y": 5.0, "7Y": 7.0, "10Y": 10.0, "20Y": 20.0, "30Y": 30.0, "Long": 30.0}
    today = date.today()
    items = []
    as_of = None
    for r in rows:
        lbl = r.get("tenor") or r.get("label") or ""
        yrs = _f(r.get("years"), 2) or tenor_yrs.get(lbl)
        ytm = _f(r.get("now"), 3)
        if yrs is None or ytm is None:
            continue
        as_of = as_of or r.get("date")
        mat_d = date(today.year + max(0, int(round(yrs))), today.month, min(today.day, 28)).isoformat()
        calc = _solve_bond_math(100.0, ytm, max(0.08, yrs), 2)
        ust = _interp_ust(yrs)
        g_spr = round((ytm - ust) * 100, 1) if ust is not None else None
        items.append({
            "isin": None,
            "cusip": None,
            "name": f"{meta['name']} {lbl} Benchmark",
            "shortName": f"{code} {lbl}",
            "coupon": ytm,
            "maturity": mat_d,
            "years": yrs,
            "price": 100.0,
            "ytm": ytm,
            "modDur": calc.get("modDur") or round(yrs * 0.9, 2),
            "gSpread": g_spr,
            "outstanding": None,
            "currency": meta["ccy"],
        })
    items.sort(key=lambda x: x.get("years") or 99)
    ytms = [b for b in items if b.get("ytm") is not None]
    lo_b = min(ytms, key=lambda x: x["ytm"]) if ytms else None
    hi_b = max(ytms, key=lambda x: x["ytm"]) if ytms else None
    sprs = [b["gSpread"] for b in items if b.get("gSpread") is not None]
    mats = sorted({int(b["maturity"][:4]) for b in items if b.get("maturity")})
    return {
        "code": code,
        "name": meta["name"],
        "officialName": meta["official"],
        "group": meta["group"],
        "currency": meta["ccy"],
        "benchmarkLabel": meta["bench"],
        "ratings": meta,
        "asOf": as_of or today.isoformat(),
        "kpis": {
            "ytwMin": lo_b["ytm"] if lo_b else None,
            "ytwMax": hi_b["ytm"] if hi_b else None,
            "ytwLowBond": lo_b["shortName"] if lo_b else None,
            "ytwHighBond": hi_b["shortName"] if hi_b else None,
            "spreadMin": round(min(sprs), 1) if sprs else None,
            "spreadMax": round(max(sprs), 1) if sprs else None,
            "totalOutstanding": None,
            "bondCount": len(items),
            "maturityMin": mats[0] if mats else None,
            "maturityMax": mats[-1] if mats else None,
        },
        "bonds": items,
        "maturityWall": [],
        "source": "Bank of Canada Valet & FRED UST" if code == "CA" else "Japan Ministry of Finance & FRED UST",
    }


def _build_country(code: str) -> dict:
    code = code.upper()
    if code == "US":
        return _build_us_country()
    if code in ("CA", "JP"):
        return _build_curve_country(code)
    meta = SOVEREIGN_RATINGS.get(code)
    isins = SOVEREIGN_ISINS.get(code)
    if not meta or isins is None:
        raise HTTPException(404, f"Unknown country code: {code}")

    with ThreadPoolExecutor(max_workers=6) as ex:
        raws = list(ex.map(_onvista_snapshot, isins)) if isins else []

    items = []
    for isin, raw in zip(isins, raws):
        row = _parse_bond_summary(isin, raw, country_hint=code)
        if row and row.get("price") is not None:
            items.append(row)
    # Fallback to sovereign 10Y benchmark from sovereigns.py if no live ISINs are available (e.g. India)
    if not items:
        try:
            from sovereigns import overview as sov_overview
            ov = sov_overview() or {}
            row10 = next((c for c in (ov.get("countries") or []) if c.get("code") == code), None)
            if row10 and row10.get("y10") is not None:
                y10 = _f(row10["y10"], 3)
                calc = _solve_bond_math(100.0, y10, 10.0, 2)
                ust = _interp_ust(10.0)
                mat_d = date(date.today().year + 10, date.today().month, min(date.today().day, 28)).isoformat()
                items.append({
                    "isin": None, "cusip": None,
                    "name": f"{meta['name']} 10Y Sovereign Benchmark",
                    "shortName": f"{code} 10Y",
                    "coupon": y10, "maturity": mat_d, "years": 10.0,
                    "price": 100.0, "ytm": y10,
                    "modDur": calc.get("modDur") or 8.2,
                    "gSpread": round((y10 - ust) * 100, 1) if ust is not None else None,
                    "outstanding": None, "currency": meta["ccy"],
                    "asOf": ov.get("asOf"),
                })
        except Exception:
            pass
    items.sort(key=lambda x: x.get("years") or 99)

    ytms = [b for b in items if b.get("ytm") is not None]
    lo_b = min(ytms, key=lambda x: x["ytm"]) if ytms else None
    hi_b = max(ytms, key=lambda x: x["ytm"]) if ytms else None
    sprs = [b["gSpread"] for b in items if b.get("gSpread") is not None]
    tot_outst = sum(b.get("outstanding") or 0 for b in items)
    mats = sorted({int(b["maturity"][:4]) for b in items if b.get("maturity")})

    wall_map: dict[int, dict] = {}
    for b in items:
        if not b.get("maturity"):
            continue
        yr = int(b["maturity"][:4])
        amt = b.get("outstanding") or 0.0
        w = wall_map.setdefault(yr, {"year": yr, "principal": 0.0, "count": 0, "bonds": []})
        w["principal"] += amt
        w["count"] += 1
        w["bonds"].append({
            "isin": b["isin"],
            "name": b["shortName"],
            "principal": round(amt / 1e9, 2),
            "maturity": b["maturity"],
        })
    wall = [
        {"year": y, "principal": round(v["principal"] / 1e9, 2), "count": v["count"], "bonds": v["bonds"]}
        for y, v in sorted(wall_map.items())
    ]

    as_of = next((b["asOf"] for b in items if b.get("asOf")), date.today().isoformat())
    return {
        "code": code,
        "name": meta["name"],
        "officialName": meta["official"],
        "group": meta["group"],
        "currency": meta["ccy"],
        "benchmarkLabel": meta["bench"],
        "ratings": meta,
        "asOf": as_of,
        "kpis": {
            "ytwMin": lo_b["ytm"] if lo_b else None,
            "ytwMax": hi_b["ytm"] if hi_b else None,
            "ytwLowBond": lo_b["shortName"] if lo_b else None,
            "ytwHighBond": hi_b["shortName"] if hi_b else None,
            "spreadMin": round(min(sprs), 1) if sprs else None,
            "spreadMax": round(max(sprs), 1) if sprs else None,
            "totalOutstanding": tot_outst,
            "bondCount": len(items),
            "maturityMin": mats[0] if mats else None,
            "maturityMax": mats[-1] if mats else None,
        },
        "bonds": items,
        "maturityWall": wall,
        "source": "Onvista / Börse Frankfurt & FRED UST Curve",
    }


@router.get("/api/sovereigns/country/{code}")
def country_quote(code: str):
    code = code.strip().upper()
    if code not in SOVEREIGN_RATINGS:
        raise HTTPException(404, f"Country '{code}' not tracked")
    data, stale = saved(f"bq:country:{code}", 900, lambda: _build_country(code))
    return {**data, "stale": stale}


# ------------------------------------------------------------------ Individual ISIN Bond Quote
def _build_history_from_perf(perf: dict, quote: dict, coupon: float, mat_iso: str | None, freq: int, live_ytm: float | None = None) -> list[dict]:
    """Build a chronological Price & YTM anchor history from Onvista's cnPerformance horizons."""
    pts: dict[str, float] = {}
    pairs = [
        ("dateY5Last", "lastPriceY5"),
        ("dateY3Last", "lastPriceY3"),
        ("dateW52Last", "lastPriceW52"),
        ("dateM6Last", "lastPriceM6"),
        ("dateM3Last", "lastPriceM3"),
        ("dateW4Last", "lastPriceW4"),
        ("dateW1Last", "lastPriceW1"),
        ("dateCyLast", "lastPriceCy"),
        ("dateY5High", "highPriceY5"),
        ("dateY5Low", "lowPriceY5"),
        ("dateY3High", "highPriceY3"),
        ("dateY3Low", "lowPriceY3"),
        ("dateW52High", "highPriceW52"),
        ("dateW52Low", "lowPriceW52"),
        ("dateM6High", "highPriceM6"),
        ("dateM6Low", "lowPriceM6"),
        ("dateM3High", "highPriceM3"),
        ("dateM3Low", "lowPriceM3"),
        ("dateM1High", "highPriceM1"),
        ("dateM1Low", "lowPriceM1"),
        ("dateW1High", "highPriceW1"),
        ("dateW1Low", "lowPriceW1"),
    ]
    for dk, pk in pairs:
        d = _date_iso(perf.get(dk))
        p = _f(perf.get(pk), 3)
        if d and p is not None and p > 0:
            pts[d] = p

    today_d = _date_iso(quote.get("datetimeLast")) or date.today().isoformat()
    last_p = _f(quote.get("last") or quote.get("bid"), 3)
    if last_p:
        pts[today_d] = last_p

    out = []
    mat_d = date.fromisoformat(mat_iso) if mat_iso else None
    # Anchor offset for step-up / amortizing bonds where flat-coupon solver differs from live ISMA YTM
    ytm_offset = 0.0
    if live_ytm is not None and last_p and mat_d:
        try:
            yrs_now = max(0.05, (mat_d - date.fromisoformat(today_d)).days / 365.25)
            solved_now = _solve_bond_math(last_p, coupon or 0.0, yrs_now, freq).get("ytm")
            if solved_now is not None:
                ytm_offset = live_ytm - solved_now
        except Exception:
            pass
    for d in sorted(pts):
        p = pts[d]
        ytm_pt = None
        if d == today_d and live_ytm is not None:
            ytm_pt = live_ytm
        elif mat_d:
            try:
                yrs_at = max(0.05, (mat_d - date.fromisoformat(d)).days / 365.25)
                s_ytm = _solve_bond_math(p, coupon or 0.0, yrs_at, freq).get("ytm")
                if s_ytm is not None:
                    ytm_pt = round(s_ytm + ytm_offset, 3)
            except Exception:
                pass
        out.append({"d": d, "p": p, "ytm": ytm_pt})
    return out


def _build_isin_quote(isin: str) -> dict:
    isin = isin.strip().upper()
    if not ISIN_RE.match(isin):
        raise HTTPException(400, f"Invalid ISIN: {isin}")

    raw = _onvista_snapshot(isin)
    if not raw or not raw.get("instrument"):
        raise HTTPException(404, f"Bond ISIN {isin} not found on Onvista")

    summary = _parse_bond_summary(isin, raw)
    inst = raw.get("instrument") or {}
    q = raw.get("quote") or {}
    qlist = (raw.get("quoteList") or {}).get("list") or []
    det = raw.get("bondsDetails") or {}
    base = raw.get("bondsBaseData") or {}
    fig = raw.get("bondsFigures") or {}
    iss = raw.get("bondsIssuer") or {}
    perf = raw.get("cnPerformance") or {}
    clist = (raw.get("bondsCouponList") or {}).get("list") or []

    # Parallel enrichment: OpenFIGI + GLEIF LEI + Yahoo Finance issuer metadata
    issuer_name = iss.get("name") or summary["issuer"] or ""
    with ThreadPoolExecutor(max_workers=3) as ex:
        f_figi = ex.submit(_openfigi, isin)
        f_lei = ex.submit(_gleif_lei, issuer_name, summary["countryCode"])
        figi_info = f_figi.result()
        eq_tk = _guess_equity_ticker(isin, issuer_name, figi_info.get("ticker"))
        f_yf = ex.submit(_yf_issuer_meta, eq_tk) if (eq_tk and not summary["isSovereign"]) else None
        lei_info = f_lei.result()
        yf_info = f_yf.result() if f_yf else {}

    period_raw = base.get("nameCouponPeriod") or ""
    freq_label = _COUPON_PERIOD_EN.get(period_raw, period_raw or "Semiannually")
    freq_n = 1 if freq_label == "Annually" else 4 if freq_label == "Quarterly" else 2
    coupon_type = _COUPON_TYPE_EN.get(det.get("nameTypeCoupon") or "", det.get("nameTypeCoupon") or "Fixed")
    bond_type = _BOND_TYPE_EN.get(det.get("nameTypeBond") or "", det.get("nameTypeBond") or "Note")
    issuer_type = _ISSUER_TYPE_EN.get(iss.get("nameTypeIssuer") or "", "Sovereign" if summary["isSovereign"] else "Corporate")

    price = summary["price"]
    accrued = summary["accrued"]
    dirty_price = round(price + accrued, 4) if (price is not None and accrued is not None) else None
    prev_close = _f(q.get("previousLast"), 3)
    chg_abs = round(price - prev_close, 3) if (price is not None and prev_close is not None) else None

    # Venues table (multi-exchange quotes)
    venues = []
    seen_ex = set()
    for vq in [q] + list(qlist):
        mkt = vq.get("market") or {}
        ex_name = mkt.get("nameExchange") or mkt.get("name")
        if not ex_name or ex_name in seen_ex:
            continue
        seen_ex.add(ex_name)
        venues.append({
            "exchange": ex_name,
            "code": mkt.get("codeExchange"),
            "last": _f(vq.get("last"), 3),
            "bid": _f(vq.get("bid"), 3),
            "ask": _f(vq.get("ask"), 3),
            "volBid": _f(vq.get("volumeBid"), 0),
            "volAsk": _f(vq.get("volumeAsk"), 0),
            "asOf": _date_iso(vq.get("datetimeLast")),
        })

    # Ratings (from sovereign table or corporate issuer table)
    cc = summary["countryCode"]
    if summary["isSovereign"] and cc in SOVEREIGN_RATINGS:
        sr = SOVEREIGN_RATINGS[cc]
        ratings = {
            "moodys": sr["moodys"], "moodysOut": sr["moodysOut"],
            "sp": sr["sp"], "spOut": sr["spOut"],
            "fitch": sr["fitch"], "fitchOut": sr["fitchOut"],
        }
    elif eq_tk and eq_tk in CORP_ISSUERS:
        cr = CORP_ISSUERS[eq_tk]
        ratings = {
            "moodys": cr["moodys"], "moodysOut": "Stable",
            "sp": cr["sp"], "spOut": "Stable",
            "fitch": cr["fitch"], "fitchOut": "",
        }
    else:
        ratings = {"moodys": "—", "sp": "—", "fitch": "—"}

    # Coupon schedule (keep upcoming + recent 4)
    today_iso = date.today().isoformat()
    coupons = []
    for c in clist:
        ed = _date_iso(c.get("datetimeEndCoupon"))
        sd = _date_iso(c.get("datetimeStartCoupon"))
        if ed:
            coupons.append({
                "start": sd,
                "end": ed,
                "rate": _f(c.get("coupon"), 3),
                "future": ed >= today_iso,
            })

    # Peer bonds from same issuer or same country
    peers = []
    if summary["isSovereign"] and cc in SOVEREIGN_ISINS:
        peers = [{"isin": p, "label": p} for p in SOVEREIGN_ISINS[cc] if p != isin]
    elif eq_tk:
        peers = [{"isin": p, "label": p} for p, tk in CORPORATE_ISINS if tk == eq_tk and p != isin]

    history = _build_history_from_perf(perf, q, summary["coupon"] or 0.0, summary["maturity"], freq_n, summary.get("ytm"))

    # First & final coupon dates
    first_cpn = coupons[0]["end"] if coupons else None
    final_cpn = coupons[-1]["end"] if coupons else summary["maturity"]

    return {
        "isin": isin,
        "cusip": summary["cusip"],
        "wkn": inst.get("wkn"),
        "figi": figi_info.get("figi"),
        "bbgTicker": figi_info.get("ticker") or summary["shortName"],
        "equityTicker": eq_tk if (not summary["isSovereign"] and eq_tk not in ("PEMEX",)) else None,
        "countryCode": cc,
        "isSovereign": summary["isSovereign"],
        "name": inst.get("name") or summary["name"],
        "shortName": summary["shortName"],
        "currency": summary["currency"],
        "exchange": (q.get("market") or {}).get("nameExchange") or "Frankfurt / gettex",
        "asOf": summary["asOf"],
        "quote": {
            "last": price,
            "bid": summary["bid"],
            "ask": summary["ask"],
            "open": _f(q.get("open"), 3),
            "high": _f(q.get("high"), 3),
            "low": _f(q.get("low"), 3),
            "prevClose": prev_close,
            "change": chg_abs,
            "changePct": summary["changePct"],
            "high1Y": _f(q.get("highPrice1Year") or perf.get("highPriceW52"), 3),
            "low1Y": _f(q.get("lowPrice1Year") or perf.get("lowPriceW52"), 3),
            "volBid": _f(q.get("volumeBid"), 0),
            "volAsk": _f(q.get("volumeAsk"), 0),
            "venues": venues,
        },
        "analytics": {
            "ytm": summary["ytm"],
            "currentYield": summary["currentYield"],
            "accrued": accrued,
            "dirtyPrice": dirty_price,
            "modDur": summary["modDur"],
            "macDur": summary["macDur"],
            "convexity": summary["convexity"],
            "dv01": summary["dv01"],
            "gSpread": summary["gSpread"],
            "benchmarkName": summary["benchmark"],
            "years": summary["years"],
            "yieldMethod": fig.get("nameYieldMethod") or "ISMA",
        },
        # Refinitiv / Bloomberg 3-column Bond Information structure
        "principalCoupon": {
            "maturityDate": summary["maturity"],
            "redemptionPrice": _f(base.get("redemptionPrice"), 2) or 100.0,
            "callable": bool(base.get("callable")),
            "perpetual": bool(base.get("perpetual")),
            "inDefault": bool(base.get("inDefault")),
            "currency": summary["currency"],
            "couponType": coupon_type,
            "couponFrequency": freq_label,
            "coupon": summary["coupon"],
            "nextPayDate": _date_iso(base.get("datetimeNextCoupon")),
            "nextCouponAmt": _f(base.get("nextCouponProRataTemporis"), 3),
            "datedDate": _date_iso(base.get("datetimeStartCalculationInterest")),
            "firstCoupon": first_cpn,
            "finalCoupon": final_cpn,
            "amountOutstanding": _f(base.get("volumeEmission"), 0),
            "parValue": _f(det.get("nominal"), 2) or 1000.0,
            "floatingRate": "Floating" in coupon_type,
        },
        "conventions": {
            "dayCount": base.get("nameTypeInterestRate") or "30 / 360",
            "settlement": "Trade + 2 Business Days" if summary["currency"] != "USD" else "Trade + 1 Business Days",
            "instrumentType": bond_type,
            "marketSector": figi_info.get("marketSector") or ("Govt" if summary["isSovereign"] else "Corp"),
            "securityType": figi_info.get("securityType") or "GLOBAL",
            "seniority": "Sovereign" if summary["isSovereign"] else "Senior Unsecured",
        },
        "issuance": {
            "issueDate": _date_iso(base.get("datetimeEmission")),
            "issuePrice": _f(base.get("priceEmission"), 3),
            "issueVolume": _f(base.get("volumeEmission"), 0),
            "issueCurrency": base.get("isoCurrencyCapital") or summary["currency"],
            "countryOfRisk": iss.get("nameCountry") or (SOVEREIGN_RATINGS.get(cc, {}).get("name") if cc else cc),
            "countryOfIssue": iss.get("isoCountry") or cc,
            "marketOfIssue": figi_info.get("securityType") or "Global",
        },
        "obligor": {
            "name": yf_info.get("longName") or lei_info.get("legalName") or issuer_name,
            "issuerType": issuer_type,
            "domicile": yf_info.get("country") or lei_info.get("country") or iss.get("nameCountry") or cc,
            "jurisdiction": lei_info.get("jurisdiction") or cc,
            "lei": lei_info.get("lei"),
            "sector": yf_info.get("sector") or (CORP_ISSUERS.get(eq_tk, {}).get("sector") if eq_tk else ("Government" if summary["isSovereign"] else None)),
            "industry": yf_info.get("industry") or (CORP_ISSUERS.get(eq_tk, {}).get("industry") if eq_tk else ("Sovereign Debt" if summary["isSovereign"] else None)),
            "marketCap": yf_info.get("marketCap"),
            "summary": yf_info.get("summary"),
            "ratings": ratings,
        },
        "performance": {
            "1D": _f(perf.get("performanceRelD1"), 2),
            "1W": _f(perf.get("performanceRelW1"), 2),
            "1M": _f(perf.get("performanceRelW4"), 2),
            "3M": _f(perf.get("performanceRelM3"), 2),
            "6M": _f(perf.get("performanceRelM6"), 2),
            "YTD": _f(perf.get("performanceRelCy"), 2),
            "1Y": _f(perf.get("performanceRelW52"), 2),
            "3Y": _f(perf.get("performanceRelY3"), 2),
            "5Y": _f(perf.get("performanceRelY5"), 2),
            "vola1M": _f(perf.get("volaM1"), 2),
            "vola1Y": _f(perf.get("volaY1"), 2),
        },
        "history": history,
        "coupons": coupons,
        "peers": peers,
        "source": "Onvista / Börse Frankfurt · OpenFIGI · GLEIF · FRED",
    }


@router.get("/api/bonds/isin/{isin}")
def isin_quote(isin: str):
    isin = isin.strip().upper()
    if not ISIN_RE.match(isin):
        raise HTTPException(400, "Invalid ISIN format (expected 12 chars like US594918BY93)")
    data, stale = saved(f"bq:isin:{isin}", 900, lambda: _build_isin_quote(isin))
    return {**data, "stale": stale}


@router.get("/api/bonds/corporates")
def corporate_bond_universe():
    """Curated live universe of corporate & sovereign Eurobonds for the Bond Screener."""
    def load():
        targets = [(isin, None) for isin, _ in CORPORATE_ISINS]
        # Add top sovereign benchmarks (2 per country) so screener can filter Corp vs Sovereign too
        for cc, ls in SOVEREIGN_ISINS.items():
            for isin in ls[:2]:
                targets.append((isin, cc))

        def fetch_one(pair):
            isin, cc = pair
            raw = _onvista_snapshot(isin)
            return _parse_bond_summary(isin, raw, country_hint=cc)

        with ThreadPoolExecutor(max_workers=8) as ex:
            rows = [r for r in ex.map(fetch_one, targets) if r and r.get("price") is not None]
        rows.sort(key=lambda x: (x["isSovereign"], x.get("issuer") or "", x.get("years") or 99))
        return {"rows": rows, "count": len(rows), "asOf": date.today().isoformat()}

    data, stale = saved("bq:corp_universe", 900, load)
    return {**data, "stale": stale}


def prewarm() -> None:
    import threading
    def _run():
        try:
            _ust_curve()
        except Exception:
            pass
        try:
            corporate_bond_universe()
        except Exception:
            pass
    threading.Thread(target=_run, daemon=True, name="bq-prewarm").start()
