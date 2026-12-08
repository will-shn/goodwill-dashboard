"""Screeners for stocks, ETFs and bonds (US Treasuries in bonds.py, bond ETFs here) in the US or Canadian market.

Stocks: the whole US (NYSE, Nasdaq, NYSE American, Arca, Cboe) or Canadian (TSX, TSXV, CSE) market.

The universe comes from Yahoo's own screener endpoint (the one yf.screen uses) with useRecordsResponse=true, which
returns sector, industry and ~80 fundamental fields per stock (LTM ratios, margins, growth, balance sheet, short
interest). Each market is pulled whole (US ~7,300 rows in ~30 requests of 250, Canada ~4,800 in ~20), kept for 15
minutes (stale-while-revalidate, on disk between runs), and filtered, sorted and paged here, so totals are exact and
the page answers at once.

Cleaned out of the universe: OTC listings (not pulled), Canadian Depositary Receipts (CDRs of US and foreign companies
listed on the TSX / Cboe Canada), and, unless asked for, preferred shares, warrants, rights and debentures.
"""
from __future__ import annotations

import csv
import io
import json
import math
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timezone
from pathlib import Path

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel
from yfinance.data import YfData

import bonds
import cache
from cache import saved, warm

router = APIRouter(prefix="/api/screener")
URL = "https://query1.finance.yahoo.com/v1/finance/screener"
TTL = 900
MARKETS = {
    "us": {"name": "United States", "exchanges": ["NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "BTS"], "currency": "USD"},
    "ca": {"name": "Canada", "exchanges": ["TOR", "VAN", "CNQ"], "currency": "CAD"},
    "uk": {"name": "United Kingdom", "exchanges": ["LSE"], "currency": "GBP", "limit": 2500},
    "eu": {"name": "Europe", "exchanges": ["GER", "PAR", "AMS", "MIL", "MCE", "EBS", "CPH", "STO"], "currency": "EUR", "limit": 2500},
    "jp": {"name": "Japan", "exchanges": ["JPX"], "currency": "JPY", "limit": 2500},
    "cn": {"name": "China & HK", "exchanges": ["HKG", "SHH", "SHZ"], "currency": "HKD/CNY", "limit": 2500},
}
EXCHANGE = {
    "NMS": "Nasdaq", "NGM": "Nasdaq", "NCM": "Nasdaq", "NYQ": "NYSE", "ASE": "NYSE American", "PCX": "NYSE Arca",
    "BTS": "Cboe", "TOR": "TSX", "VAN": "TSXV", "CNQ": "CSE",
    "LSE": "London", "GER": "Xetra", "PAR": "Paris", "AMS": "Amsterdam", "MIL": "Milan", "MCE": "Madrid",
    "EBS": "SIX Swiss", "CPH": "Copenhagen", "STO": "Stockholm",
    "JPX": "Tokyo", "HKG": "Hong Kong", "SHH": "Shanghai", "SHZ": "Shenzhen",
}

# id (record key) -> (label, unit, Yahoo request field). Units: price, pct (already in percent), money, vol, x, num, int.
FIELDS = {
    "regularMarketPrice": ("Price", "price", "intradayprice"),
    "regularMarketChangePercent": ("Change %", "pct", "percentchange"),
    "regularMarketVolume": ("Volume", "vol", "dayvolume"),
    "avgDailyVol3m": ("Avg volume (3M)", "vol", "avgdailyvol3m"),
    "relVolume": ("Relative volume", "x", None),
    "marketCap": ("Market cap", "money", "intradaymarketcap"),
    "fiftyTwoWeekChangePercent": ("52W change", "pct", "fiftytwowkpercentchange"),
    "fiftyTwoWeekHigh": ("52W high", "price", "fiftytwowkhigh"),
    "fiftyTwoWeekLow": ("52W low", "price", "fiftytwowklow"),
    "fromHigh": ("From 52W high", "pct", None),
    "fromLow": ("From 52W low", "pct", None),
    "beta": ("Beta (5Y)", "num", "beta"),
    # valuation
    "peRatioLtm": ("P/E", "x", "peratio.lasttwelvemonths"),
    "priceSalesRatioLtm": ("P/S", "x", "lastclosemarketcaptotalrevenue.lasttwelvemonths"),
    "priceBookRatioQuarterly": ("P/B", "x", "pricebookratio.quarterly"),
    "lastClosePriceTangibleBookValueLtm": ("P/TBV", "x", "lastclosepricetangiblebookvalue.lasttwelvemonths"),
    "lastCloseTevEbitdaLtm": ("EV/EBITDA", "x", "lastclosetevebitda.lasttwelvemonths"),
    "lastCloseTevEbitLtm": ("EV/EBIT", "x", "lastclosetevebit.lasttwelvemonths"),
    "lastCloseTevTotalRevenueLtm": ("EV/Revenue", "x", "lastclosetevtotalrevenue.lasttwelvemonths"),
    "fcfYield": ("FCF yield", "pct", None),
    "earningsYield": ("Earnings yield", "pct", None),
    # dividends
    "forwardDividendYieldPercent": ("Div yield (fwd)", "pct", "forward_dividend_yield"),
    "dividendYieldPercent": ("Div yield (TTM)", "pct", "dividendyield"),
    "forwardDividendPerShare": ("Div / share (fwd)", "price", "forward_dividend_per_share"),
    "dividendPerShareLtm": ("Div / share (TTM)", "price", "dividendpershare.lasttwelvemonths"),
    "payoutRatio": ("Payout ratio", "pct", None),
    "consecutiveYearsOfDividendGrowthCount": ("Years of div growth", "int", "consecutive_years_of_dividend_growth_count"),
    # profitability
    "grossProfitMarginPercentLtm": ("Gross margin", "pct", "grossprofitmargin.lasttwelvemonths"),
    "ebitdaMarginPercentLtm": ("EBITDA margin", "pct", "ebitdamargin.lasttwelvemonths"),
    "operatingMargin": ("Operating margin", "pct", None),
    "netIncomeMarginPercentLtm": ("Net margin", "pct", "netincomemargin.lasttwelvemonths"),
    "returnOnEquityPercentLtm": ("ROE", "pct", "returnonequity.lasttwelvemonths"),
    "returnOnAssetsPercentLtm": ("ROA", "pct", "returnonassets.lasttwelvemonths"),
    "returnOnTotalCapitalLtm": ("Return on capital", "pct", "returnontotalcapital.lasttwelvemonths"),
    # growth
    "totalRevenue1YrGrowthPercentLtm": ("Revenue growth (1Y)", "pct", "totalrevenues1yrgrowth.lasttwelvemonths"),
    "revenueGrowthPercentYoYQuarterly": ("Revenue growth (qtr YoY)", "pct", "quarterlyrevenuegrowth.quarterly"),
    "epsGrowthPercentLtm": ("EPS growth (1Y)", "pct", "epsgrowth.lasttwelvemonths"),
    "dilutedEps1YrGrowthPercentLtm": ("Diluted EPS growth", "pct", "dilutedeps1yrgrowth.lasttwelvemonths"),
    "netIncome1YrGrowthPercentLtm": ("Net income growth", "pct", "netincome1yrgrowth.lasttwelvemonths"),
    "ebitda1YrGrowthPercentLtm": ("EBITDA growth", "pct", "ebitda1yrgrowth.lasttwelvemonths"),
    "cashFromOperations1YrGrowthPercentLtm": ("Op. cash flow growth", "pct", "cashfromoperations1yrgrowth.lasttwelvemonths"),
    "leveredFreeCashFlow1YrGrowthPercentLtm": ("FCF growth", "pct", "leveredfreecashflow1yrgrowth.lasttwelvemonths"),
    # income statement (LTM)
    "totalRevenueLtm": ("Revenue", "money", "totalrevenues.lasttwelvemonths"),
    "grossProfitLtm": ("Gross profit", "money", "grossprofit.lasttwelvemonths"),
    "ebitdaLtm": ("EBITDA", "money", "ebitda.lasttwelvemonths"),
    "operatingIncomeLtm": ("Operating income", "money", "operatingincome.lasttwelvemonths"),
    "netIncomeIsLtm": ("Net income", "money", "netincomeis.lasttwelvemonths"),
    "netEpsDilutedLtm": ("EPS (diluted)", "price", "netepsdiluted.lasttwelvemonths"),
    # balance sheet
    "totalAssetsLtm": ("Total assets", "money", "totalassets.lasttwelvemonths"),
    "totalCashAndShortTermInvestmentsLtm": ("Cash & ST investments", "money", "totalcashandshortterminvestments.lasttwelvemonths"),
    "totalDebtLtm": ("Total debt", "money", "totaldebt.lasttwelvemonths"),
    "totalEquityLtm": ("Total equity", "money", "totalequity.lasttwelvemonths"),
    "bookValueShareLtm": ("Book value / share", "price", "bookvalueshare.lasttwelvemonths"),
    "currentRatioLtm": ("Current ratio", "num", "currentratio.lasttwelvemonths"),
    "quickRatioLtm": ("Quick ratio", "num", "quickratio.lasttwelvemonths"),
    "totalDebtEquityPercentLtm": ("Debt / equity", "pct", "totaldebtequity.lasttwelvemonths"),
    "longTermDebtEquityPercentLtm": ("LT debt / equity", "pct", "ltdebtequity.lasttwelvemonths"),
    "netDebtEbitdaLtm": ("Net debt / EBITDA", "x", "netdebtebitda.lasttwelvemonths"),
    "totalDebtEbitdaLtm": ("Debt / EBITDA", "x", "totaldebtebitda.lasttwelvemonths"),
    "ebitInterestExpenseLtm": ("Interest coverage (EBIT)", "x", "ebitinterestexpense.lasttwelvemonths"),
    "altmanZScoreLtm": ("Altman Z-score", "num", "altmanzscoreusingtheaveragestockinformationforaperiod.lasttwelvemonths"),
    # cash flow
    "cashFromOperationsLtm": ("Operating cash flow", "money", "cashfromoperations.lasttwelvemonths"),
    "capitalExpenditureLtm": ("Capex", "money", "capitalexpenditure.lasttwelvemonths"),
    "leveredFreeCashFlowLtm": ("Free cash flow", "money", "leveredfreecashflow.lasttwelvemonths"),
    "unleveredFreeCashFlowLtm": ("Unlevered FCF", "money", "unleveredfreecashflow.lasttwelvemonths"),
    # short interest
    "shortPercentageOfFloat": ("Short % of float", "pct", "short_percentage_of_float.value"),
    "daysToCoverShort": ("Days to cover", "num", "days_to_cover_short.value"),
    "shortInterest": ("Short interest (shares)", "vol", "short_interest.value"),
}
REQUEST = ["ticker", "companyshortname", "sector", "industry", "exchange"] + [f for _, _, f in FIELDS.values() if f]

# ETFs: the same endpoint with quoteType ETF. Yahoo refuses yield in the screener ("unauthorized"), so dividend yield,
# launch date and P/E come from the quote endpoint once a day (ETF_QUOTE below). Units as above, plus pct2 (percent
# shown to 2 decimals), rating (Morningstar stars 1-5) and risk (Morningstar risk 1 low - 5 high).
ETF_FIELDS = {
    "regularMarketPrice": ("Price", "price", "intradayprice"),
    "regularMarketChangePercent": ("Change %", "pct", "percentchange"),
    "regularMarketVolume": ("Volume", "vol", "dayvolume"),
    "avgDailyVol3m": ("Avg volume (3M)", "vol", "avgdailyvol3m"),
    "relVolume": ("Relative volume", "x", None),
    "dollarVolume": ("Avg $ volume (3M)", "money", None),
    "fundNetAssets": ("AUM", "money", "fundnetassets"),
    "netExpenseRatio": ("Expense ratio", "pct2", "annualreportnetexpenseratio"),
    "grossExpenseRatio": ("Gross expense ratio", "pct2", "annualreportgrossexpenseratio"),
    "dividendYield": ("Dividend yield", "pct", None),
    "trailingPE": ("P/E (holdings)", "x", None),
    "ageYears": ("Age (years)", "num", None),
    "turnoverRatio": ("Turnover", "pct", "turnoverratio"),
    "marketCapValueLong": ("Avg market cap of holdings", "money", "marketcapitalvaluelong"),
    # performance
    "trailing3mReturn": ("Return 3M", "pct", "trailing_3m_return"),
    "trailingYtdReturn": ("Return YTD", "pct", "trailing_ytd_return"),
    "fiftyTwoWeekChangePercent": ("Price change 1Y", "pct", "fiftytwowkpercentchange"),
    "annualReturnNavY1": ("NAV return 1Y", "pct", "annualreturnnavy1"),
    "annualReturnNavY3": ("NAV return 3Y (ann.)", "pct", "annualreturnnavy3"),
    "annualReturnNavY5": ("NAV return 5Y (ann.)", "pct", "annualreturnnavy5"),
    "annualReturnNavY1CategoryRank": ("Category rank 1Y (percentile)", "int", "annualreturnnavy1categoryrank"),
    "performanceRatingOverall": ("Morningstar rating", "rating", "performanceratingoverall"),
    "riskRatingOverall": ("Morningstar risk", "risk", "riskratingoverall"),
    # technicals
    "fiftyTwoWeekHigh": ("52W high", "price", "fiftytwowkhigh"),
    "fiftyTwoWeekLow": ("52W low", "price", "fiftytwowklow"),
    "fromHigh": ("From 52W high", "pct", None),
    "fromLow": ("From 52W low", "pct", None),
    "fiftyDayMovingAvg": ("50-day average", "price", "fiftydaymovingavg"),
    "twoHundredDayMovingAvg": ("200-day average", "price", "twohundreddaymovingavg"),
    "vs50d": ("vs 50-day average", "pct", None),
    "vs200d": ("vs 200-day average", "pct", None),
}
ETF_REQUEST = ["ticker", "companyshortname", "exchange", "categoryname", "fundfamilyname"] + [f for _, _, f in ETF_FIELDS.values() if f]
ETF_EXCHANGES = {"us": MARKETS["us"]["exchanges"], "ca": ["TOR", "NEO", "VAN", "CNQ"]}  # Canadian ETFs list on Cboe Canada too
EXCHANGE["NEO"] = "Cboe Canada"

_yf = YfData()


# ---------------------------------------------------------------- pulling a market
def _page(exchanges, offset, quote_type="EQUITY", request=None, sort="intradaymarketcap"):
    body = {"size": 250, "offset": offset, "sortField": sort, "sortType": "DESC", "quoteType": quote_type,
            # the same query EquityQuery("is-in", ...) builds; written out because yfinance's FundQuery rejects PCX/BTS
            "query": {"operator": "or", "operands": [{"operator": "eq", "operands": ["exchange", e]} for e in exchanges]},
            "userId": "", "userIdType": "guid", "includeFields": request or REQUEST}
    r = _yf.post(URL, data=json.dumps(body), params={"formatted": "false", "useRecordsResponse": "true",
                                                     "lang": "en-US", "region": "US"})
    r.raise_for_status()
    res = r.json()["finance"]["result"][0]
    return res["total"], res.get("records") or []


def _pull(market: str, etf: bool = False) -> list[dict]:
    ex = ETF_EXCHANGES.get(market, MARKETS[market]["exchanges"]) if etf else MARKETS[market]["exchanges"]
    args = ("ETF", ETF_REQUEST, "fundnetassets") if etf else ("EQUITY", REQUEST, "intradaymarketcap")
    total, first = _page(ex, 0, *args)
    cap = MARKETS[market].get("limit")
    target = min(total, cap) if cap else total
    rows = list(first)
    with ThreadPoolExecutor(max_workers=3) as pool:  # gentle: a few requests at a time
        for recs in pool.map(lambda o: _page(ex, o, *args)[1], range(250, target, 250)):
            rows += recs
    if len(rows) < target * 0.9:
        raise RuntimeError(f"screener pull for {market} came back short ({len(rows)} of {target})")
    seen, out = set(), []
    for r in rows:  # sorting by a moving market cap can repeat a row across pages
        if r.get("ticker") and r["ticker"] not in seen:
            seen.add(r["ticker"])
            out.append(r)
    return out


NOT_COMMON = re.compile(r"-(P[A-Z0-9-]*|WT[A-Z0-9-]*|WS|RT|R|DB[A-Z0-9-]*|U)(\.[A-Z]+)?$")


CDR_FILE = cache.DIR / "screener-cdr.json"


def _cdr_flags(tickers: list[str]) -> dict[str, bool]:
    """Which Canadian listings are CDRs. Yahoo's short name says so ("APPLE CDR (CAD HEDGED)"); the screener records
    don't carry it, so look it up in the quote endpoint once per ticker and keep the answers (re-checked weekly)."""
    try:
        saved_ = json.loads(CDR_FILE.read_text(encoding="utf-8"))
        flags = saved_["flags"] if time.time() - saved_["t"] < 7 * 86400 else {}
        t0 = saved_["t"] if flags else time.time()
    except (OSError, ValueError, KeyError):
        flags, t0 = {}, time.time()
    todo = [t for t in tickers if t not in flags]

    def look(chunk):
        r = _yf.get_raw_json("https://query1.finance.yahoo.com/v7/finance/quote",
                             params={"symbols": ",".join(chunk), "fields": "shortName,longName"})
        return {q["symbol"]: "CDR" in f"{q.get('shortName') or ''} {q.get('longName') or ''}".upper()
                for q in r["quoteResponse"]["result"]}
    if todo:
        with ThreadPoolExecutor(max_workers=3) as pool:
            for got in pool.map(look, [todo[i:i + 150] for i in range(0, len(todo), 150)]):
                flags.update(got)
        CDR_FILE.parent.mkdir(exist_ok=True)
        CDR_FILE.write_text(json.dumps({"t": t0, "flags": flags}), encoding="utf-8")
    return flags


def _enrich(rows: list[dict], market: str) -> list[dict]:
    cdr = _cdr_flags([r["ticker"] for r in rows]) if market == "ca" else {}
    out = []
    for r in rows:
        t, name = r["ticker"], r.get("companyName") or ""
        kind = "common"
        if NOT_COMMON.search(t):
            kind = "other"  # preferred shares, warrants, rights, debentures, USD units
        elif cdr.get(t) or "CDR" in name.upper():
            kind = "cdr"
        v = {k: r.get(k) for k in FIELDS if k in r}
        price, hi, lo = r.get("regularMarketPrice"), r.get("fiftyTwoWeekHigh"), r.get("fiftyTwoWeekLow")
        mcap, rev = r.get("marketCap"), r.get("totalRevenueLtm")
        div = lambda a, b: a / b if a is not None and b else None  # noqa: E731
        v["relVolume"] = div(r.get("regularMarketVolume"), r.get("avgDailyVol3m"))
        v["fromHigh"] = (div(price, hi) - 1) * 100 if div(price, hi) is not None else None
        v["fromLow"] = (div(price, lo) - 1) * 100 if div(price, lo) is not None else None
        # yields and payout use per-share or market values in the same currency; skip ADRs reporting in another currency
        v["fcfYield"] = div(r.get("leveredFreeCashFlowLtm"), mcap) * 100 if div(r.get("leveredFreeCashFlowLtm"), mcap) is not None else None
        v["earningsYield"] = 100 / r["peRatioLtm"] if r.get("peRatioLtm") else None
        v["payoutRatio"] = div(r.get("dividendPerShareLtm"), r.get("netEpsDilutedLtm"))
        v["payoutRatio"] = v["payoutRatio"] * 100 if v["payoutRatio"] is not None and r.get("netEpsDilutedLtm", 0) > 0 else None
        v["operatingMargin"] = div(r.get("operatingIncomeLtm"), rev) * 100 if div(r.get("operatingIncomeLtm"), rev) is not None and rev > 0 else None
        for k, x in list(v.items()):
            if isinstance(x, float) and not math.isfinite(x):
                v[k] = None
        out.append({"s": t, "n": name, "sec": r.get("sector") or "", "ind": r.get("industry") or "",
                    "ex": EXCHANGE.get(r.get("exchange"), r.get("exchange") or ""), "k": kind, "v": v})
    return out


def _build(market: str):
    return {"market": market, "asOf": datetime.now(timezone.utc).isoformat(), "rows": _enrich(_pull(market), market)}


ASSETS = ("stocks", "etfs", "ust", "bondetfs")


def universe(market: str, asset: str = "stocks"):
    if market not in MARKETS or asset not in ASSETS:
        raise HTTPException(400, "Unknown market")
    if asset == "ust":
        if market != "us":
            raise HTTPException(400, "Individual bonds are only available for US Treasuries")
        return saved("screener-ust", 3 * 3600, bonds.build)  # FedInvest posts one set of prices a day
    if asset == "bondetfs":
        return _bond_etfs(market)
    if asset == "etfs":
        return saved(f"screener-etf-{market}", TTL, lambda: _build_etf(market))
    return saved(f"screener-{market}", TTL, lambda: _build(market))


def prewarm():
    """Prewarm Stock, ETF, and US Treasury screener universes simultaneously."""
    warm("screener-us", TTL, lambda: _build("us"))
    warm("screener-ca", TTL, lambda: _build("ca"))
    warm("screener-etf-us", TTL, lambda: _build_etf("us"))
    warm("screener-etf-ca", TTL, lambda: _build_etf("ca"))
    warm("screener-ust", 3 * 3600, bonds.build)


# ---------------------------------------------------------------- ETFs
def _asset_class(cat: str, name: str = "") -> str:
    """Broad asset class from Morningstar's category (US and Canadian names). Funds Morningstar hasn't categorised (many
    Cboe Canada listings) are placed from their name where it's clear, otherwise "Unclassified"."""
    c = cat.lower()
    if not c:
        n = f" {name.upper()} "
        if any(w in n for w in (" 2X", " 3X", " 1.25X", " 1.5X", "-1X", " -2X", "INVERSE", " BEAR ", " BULL ", "SAVVYLONG",
                                "SAVVYSHORT", "LEVERAGED", " DAILY ", " ULTRA ", " ULTRASHORT ", " ULTRAPRO ")):
            return "Leveraged & inverse"
        if any(w in n for w in ("BITCOIN", "ETHER", "CRYPTO", "SOLANA", " XRP", "DIGITAL ASSET")):
            return "Crypto"
        if any(w in n for w in ("MONEY MARKET", "CASH", "HIGH INTEREST SAVINGS", "SAVINGS ACCOUNT", "T-BILL")):
            return "Money market"
        if any(w in n for w in ("COVERED CALL", "HIGH INCOME", "YIELD MAX", "HIGHSHARES", "ENHANCED", "PREMIUM YIELD",
                                "OPTION", "LONG/SHORT", "LONG SHORT", "ALTERNATIVE")):
            return "Alternative"
        if any(w in n for w in ("BOND", "FIXED INCOME", "TREASURY", "CREDIT", "MORTGAGE", "PREFERRED", " LOAN", "LADDERED",
                                "GOVERNMENT", "GOVT", "INVESTMENT GRADE", "FLOATING RATE", "CORE PLUS", "AAA", "TARGET MATURITY")):
            return "Fixed income"
        if any(w in n for w in ("BALANCED", "PORTFOLIO", "ALLOCATIO", "ASSET ALLOC")):
            return "Multi-asset"
        if any(w in n for w in ("GOLD BULLION", "SILVER BULLION", "COMMODIT", " OIL ")):
            return "Commodities"
        if any(w in n for w in ("REAL ESTATE", " REIT")):
            return "Real estate"
        if any(w in n for w in ("EQUITY", "EQUITIES", "DIVIDEND", " BANK", "STOCK", "S&P", "NASDAQ", " TSX", "MSCI", "GROWTH",
                                " VALUE", "TECH", "ARTIFICIAL", "ROBOTIC", "SEMICONDUCTOR", "ENERGY", "MATERIALS", "MINING",
                                "FINANCIAL", "HEALTH", "UTILIT", "INFRASTRUCTURE", "LOW VOL", "QUALITY", "MOMENTUM",
                                "INDUSTRIAL", "CONSUMER", "COMMUNICATION", "INNOVATION", " CAP ", "EQUAL WEIGHT", "DEFENSE",
                                "DOWNSIDE VOL", "MINIMUM VOL", " BANC")):
            return "Equity"
        return "Unclassified"
    if any(w in c for w in ("leveraged", "inverse", "trading--", "bear market")):
        return "Leveraged & inverse"
    if any(w in c for w in ("digital asset", "crypto", "bitcoin")):
        return "Crypto"
    if "money market" in c:
        return "Money market"
    if any(w in c for w in ("allocation", "balanced", "target-date", "tactical", "multi-asset", "retirement income")):
        return "Multi-asset"
    if "commodit" in c or c == "precious metals":
        return "Commodities"
    if c == "alternative energy":
        return "Equity"
    if any(w in c for w in ("bond", "fixed income", "muni ", "government", "treasury", "credit", "loan", "high yield",
                            "inflation", "mortgage", "securitized", "preferred", "convertible", "ultrashort", "short-term",
                            "intermediate", "long-term", "corporate", "emerging-markets local", "target maturity")):
        return "Fixed income"
    if any(w in c for w in ("real estate", "reit", "real property")):
        return "Real estate"
    if any(w in c for w in ("alternative", "options", "derivative", "long-short", "long/short", "market neutral",
                            "event driven", "macro", "multistrategy", "managed futures", "trend", "hedged",
                            "relative value", "defined outcome", "nontraditional", "currency")):
        return "Alternative"
    return "Equity"


ETF_QUOTE = cache.DIR / "screener-etfq.json"
NOT_PRIMARY_ETF = re.compile(r"-U\.(TO|NE|V|CN)$")  # Canadian ETFs' US-dollar trading line: same fund as the CAD line
FUND_WORDS = re.compile(r"\b(ETFS?|FUNDS?|PORTFOLIO|INDEX|TRUST|SHARES|YIELD|INCOME|CLASS|SERIES|BULLION|POOL|ETC|"
                        r"ACCOUNT|SAVINGS|COVERED|HEDGED|LEVERAGED|INVERSE|ISHARES|SPDR|BMO|VANGUARD|HARVEST|HAMILTON|"
                        r"PURPOSE|EVOLVE|GLOBAL X|HORIZONS|BROMPTON|NINEPOINT|MACKENZIE|FIDELITY|INVESCO|CI|TD|RBC|"
                        r"DESJARDINS|FRANKLIN|DYNAMIC|MIDDLEFIELD|ACCELERATE|AGF|CIBC|NATIONAL BANK|MANULIFE|SAVVY\w*)\b", re.I)
COMPANY = re.compile(r"\b(CORP|CORPORATION|INC|PBC|LTD|LIMITED|PLC|CO|SE|AG|NV|N\.V|SA|S\.A|HOLDINGS|COMPANY)\.?\s*$", re.I)


def _etf_quote(tickers: list[str]) -> dict[str, dict]:
    """Dividend yield, launch date and P/E per ETF from the quote endpoint (the screener won't give yield), kept a day."""
    try:
        saved_ = json.loads(ETF_QUOTE.read_text(encoding="utf-8"))
        got = saved_["q"] if time.time() - saved_["t"] < 86400 else {}
        t0 = saved_["t"] if got else time.time()
    except (OSError, ValueError, KeyError):
        got, t0 = {}, time.time()
    todo = [t for t in tickers if t not in got]

    def look(chunk):
        r = _yf.get_raw_json("https://query1.finance.yahoo.com/v7/finance/quote",
                             params={"symbols": ",".join(chunk),
                                     "fields": "shortName,longName,dividendYield,firstTradeDateMilliseconds,trailingPE,"
                                               "netExpenseRatio,netAssets,ytdReturn,trailingThreeMonthReturns"})
        out = {t: {} for t in chunk}  # remember misses too, so they aren't asked again today
        for q in r["quoteResponse"]["result"]:
            out[q["symbol"]] = {"y": q.get("dividendYield"), "f": q.get("firstTradeDateMilliseconds"),
                                "pe": q.get("trailingPE"), "n": q.get("longName"), "sn": q.get("shortName"),
                                "er": q.get("netExpenseRatio"), "aum": q.get("netAssets"), "ytd": q.get("ytdReturn"),
                                "r3m": q.get("trailingThreeMonthReturns")}
        return out
    if todo:
        with ThreadPoolExecutor(max_workers=3) as pool:
            for part in pool.map(look, [todo[i:i + 150] for i in range(0, len(todo), 150)]):
                got.update(part)
        ETF_QUOTE.parent.mkdir(exist_ok=True)
        ETF_QUOTE.write_text(json.dumps({"t": t0, "q": got}), encoding="utf-8")
    return got


def _build_etf(market: str):
    rows = _pull(market, etf=True)
    extra = _etf_quote([r["ticker"] for r in rows])
    # Yahoo files some CDRs as ETFs (ABBV.TO); they come with no Morningstar category
    cdr = _cdr_flags([r["ticker"] for r in rows if not r.get("morningstarCategoryName")]) if market == "ca" else {}
    now = time.time() * 1000
    div = lambda a, b: a / b if a is not None and b else None  # noqa: E731
    pct = lambda a, b: (a / b - 1) * 100 if a is not None and b else None  # noqa: E731
    out = []
    for r in rows:
        t = r["ticker"]
        q = extra.get(t) or {}
        v = {k: r.get(k) for k in ETF_FIELDS if k in r}
        price = r.get("regularMarketPrice")
        v["relVolume"] = div(r.get("regularMarketVolume"), r.get("avgDailyVol3m"))
        v["dollarVolume"] = r["avgDailyVol3m"] * price if r.get("avgDailyVol3m") is not None and price else None
        v["fromHigh"], v["fromLow"] = pct(price, r.get("fiftyTwoWeekHigh")), pct(price, r.get("fiftyTwoWeekLow"))
        v["vs50d"], v["vs200d"] = pct(price, r.get("fiftyDayMovingAvg")), pct(price, r.get("twoHundredDayMovingAvg"))
        v["marketCapValueLong"] = r["marketCapValueLong"] * 1e6 if r.get("marketCapValueLong") else None  # Yahoo gives $M
        v["dividendYield"] = q.get("y")
        v["trailingPE"] = q.get("pe")
        v["ageYears"] = (now - q["f"]) / (365.25 * 86400e3) if q.get("f") else None
        # the quote endpoint is right where the screener isn't: Canadian expense ratios come back 0 from the screener
        if q.get("er") is not None:
            v["netExpenseRatio"] = q["er"]
        if not v.get("grossExpenseRatio"):
            v["grossExpenseRatio"] = None
        # Yahoo's screener often sends 0 (not None) for missing Canadian AUM; fall back to quote netAssets, else None (—)
        if not v.get("fundNetAssets") or v["fundNetAssets"] <= 0:
            v["fundNetAssets"] = q.get("aum") if (q.get("aum") or 0) > 0 else None
        for k, qk in (("trailingYtdReturn", "ytd"), ("trailing3mReturn", "r3m")):
            if v.get(k) is None:
                v[k] = q.get(qk)
        for k, x in list(v.items()):
            if isinstance(x, float) and not math.isfinite(x):
                v[k] = None
        cat = r.get("morningstarCategoryName") or ""
        name = q.get("n") or r.get("companyName") or ""
        kind = "common"
        if NOT_PRIMARY_ETF.search(t):
            kind = "other"
        elif cdr.get(t) or "CDR" in f"{name} {q.get('sn') or ''}".upper():
            kind = "cdr"
        elif market == "ca" and not cat and COMPANY.search(name) and not FUND_WORDS.search(f"{name} {q.get('sn') or ''}"):
            kind = "cdr"  # Cboe Canada CDRs are named like the company ("AMPHENOL CORP") and carry no category
        out.append({"s": t, "n": name, "sec": _asset_class(cat, f"{name} {q.get('sn') or ''}"), "ind": cat,
                    "fam": r.get("fundFamilyName") or "", "ex": EXCHANGE.get(r.get("exchange"), r.get("exchange") or ""),
                    "k": kind, "v": v})
    return {"market": market, "asOf": datetime.now(timezone.utc).isoformat(), "rows": out}


# ---------------------------------------------------------------- bond ETFs
# The fixed-income and money-market part of the ETF universe, plus average maturity and the credit-rating mix from
# Yahoo's fund profile (quoteSummary topHoldings: one request per fund, so fetched in the background and kept a week).
# Yahoo's "duration" and "maturity" there are wrong (SHY 9.8 years, TLT 7.7, HYG duration 6.7), so they aren't used;
# the Morningstar category (short / intermediate / long) is the guide to rate sensitivity.
BOND_ETF_FIELDS = {k: ETF_FIELDS[k] for k in (
    "regularMarketPrice", "regularMarketChangePercent", "fundNetAssets", "netExpenseRatio", "dividendYield")}
BOND_ETF_FIELDS.update({
    "creditScore": ("Avg credit quality", "credit", None),
    "pctGovt": ("Government bonds %", "pct", None),
    "pctInvGrade": ("Investment grade %", "pct", None),
    "pctHighYield": ("High yield %", "pct", None),
})
BOND_ETF_FIELDS.update({k: ETF_FIELDS[k] for k in (
    "trailing3mReturn", "trailingYtdReturn", "fiftyTwoWeekChangePercent", "annualReturnNavY1", "annualReturnNavY3",
    "annualReturnNavY5", "annualReturnNavY1CategoryRank", "performanceRatingOverall", "riskRatingOverall", "ageYears",
    "avgDailyVol3m", "dollarVolume", "vs200d", "fromHigh")})
# Yahoo's rating buckets add up to the bond portfolio; "us_government" is a separate overlay: the share held in
# government bonds (any sovereign: EMB shows 88%). Treasuries sit in "aa" (the US is rated AA+).
RATING_SCORE = {"aaa": 1, "aa": 2, "a": 3, "bbb": 4, "bb": 5, "b": 6, "below_b": 7}
BOND_PROF = cache.DIR / "screener-bondprof.json"
_prof: dict | None = None
_prof_lock = threading.Lock()
_prof_job: threading.Thread | None = None


def _bond_sector(cat: str, name: str) -> str:
    c = (cat or name).lower()
    for words, sector in ((("money market", "ultrashort", "cash", "t-bill", "savings"), "Ultrashort & money market"),
                          (("muni",), "Municipal"), (("inflation",), "Inflation-protected"),
                          (("high yield", "high-yield"), "High yield"), (("loan", "floating rate"), "Loans & floating rate"),
                          (("preferred", "convertible"), "Preferred & convertibles"), (("target maturity",), "Target maturity"),
                          (("emerging", "global", "international", "world"), "Global & emerging"),
                          (("mortgage", "securitized"), "Mortgage & securitized"),
                          (("government", "treasury", "govt"), "Government"), (("corporate", "credit"), "Corporate")):
        if any(w in c for w in words):
            return sector
    return "Core & multisector" if cat else "Other"


def _profile(t: str) -> dict:
    try:
        j = _yf.get_raw_json(f"https://query2.finance.yahoo.com/v10/finance/quoteSummary/{t}", params={"modules": "topHoldings"})
        th = (j["quoteSummary"]["result"] or [{}])[0].get("topHoldings") or {}
    except Exception:  # noqa: BLE001 - a fund Yahoo has no profile for: remember the miss
        return {"at": time.time()}
    rat = {k: x.get("raw") for d in th.get("bondRatings") or [] for k, x in d.items() if isinstance(x, dict)}
    return {"at": time.time(), "m": ((th.get("bondHoldings") or {}).get("maturity") or {}).get("raw"), "r": rat}


def _save_profiles():
    BOND_PROF.parent.mkdir(exist_ok=True)
    with _prof_lock:
        text = json.dumps(_prof)
    BOND_PROF.write_text(text, encoding="utf-8")


def _fetch_profiles(todo: list[str]):
    with ThreadPoolExecutor(max_workers=4) as pool:
        for i, (t, p) in enumerate(zip(todo, pool.map(_profile, todo))):
            with _prof_lock:
                _prof[t] = p
            if i % 100 == 99:
                _save_profiles()
    _save_profiles()


def _bond_profiles(tickers: list[str]):
    """Cached profiles now; the missing or week-old ones are fetched in the background. -> (profiles, loading, have)."""
    global _prof, _prof_job
    with _prof_lock:
        if _prof is None:
            try:
                _prof = json.loads(BOND_PROF.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                _prof = {}
        now = time.time()
        todo = [t for t in tickers if now - (_prof.get(t) or {}).get("at", 0) > 7 * 86400]
        if todo and not (_prof_job and _prof_job.is_alive()):
            _prof_job = threading.Thread(target=_fetch_profiles, args=(todo,), daemon=True)
            _prof_job.start()
        missing = sum(1 for t in tickers if t not in _prof)
        return dict(_prof), bool(missing and _prof_job and _prof_job.is_alive()), len(tickers) - missing


def _credit(p: dict) -> dict:
    raw = p.get("r") or {}
    r = {k: x for k, x in raw.items() if k in RATING_SCORE and x and x > 0}
    tot = sum(r.values())
    gov = raw.get("us_government")
    if tot < 0.05:  # no rating mix (or nearly all cash / unrated)
        return {"creditScore": None, "pctGovt": None, "pctInvGrade": None, "pctHighYield": None}
    ig = sum(x for k, x in r.items() if RATING_SCORE[k] <= 4)
    return {"creditScore": sum(RATING_SCORE[k] * x for k, x in r.items()) / tot,
            "pctGovt": min(gov, 1) * 100 if gov is not None and gov >= 0 else None,
            "pctInvGrade": ig / tot * 100, "pctHighYield": (tot - ig) / tot * 100}


def _bond_etfs(market: str):
    data, stale = universe(market, "etfs")
    rows = [r for r in data["rows"] if r["sec"] in ("Fixed income", "Money market")]
    prof, loading, have = _bond_profiles([r["s"] for r in rows if r["k"] == "common"])
    out = []
    for r in rows:
        p = prof.get(r["s"]) or {}
        v = {k: r["v"].get(k) for k in BOND_ETF_FIELDS if k in r["v"]}
        v.update(_credit(p))
        out.append({**r, "sec": _bond_sector(r["ind"], r["n"]), "v": v})
    return {"market": market, "asOf": data["asOf"], "rows": out,
            "profiles": {"have": have, "of": sum(1 for r in rows if r["k"] == "common"), "loading": loading}}, stale


# ---------------------------------------------------------------- filtering
class Filter(BaseModel):
    f: str
    min: float | None = None
    max: float | None = None


class Screen(BaseModel):
    asset: str = "stocks"  # stocks | etfs
    market: str = "us"
    sectors: list[str] = []  # ETFs: asset classes
    industries: list[str] = []  # ETFs: Morningstar categories
    families: list[str] = []  # ETFs: issuers
    exchanges: list[str] = []
    filters: list[Filter] = []
    q: str = ""
    others: bool = False  # stocks: preferred shares, warrants, rights, debentures; ETFs: US-dollar lines of Canadian ETFs
    sort: str = "marketCap"
    asc: bool = False
    offset: int = 0
    size: int = 100
    cols: list[str] = []


def _fields(s: Screen) -> dict:
    return {"etfs": ETF_FIELDS, "ust": bonds.FIELDS, "bondetfs": BOND_ETF_FIELDS}.get(s.asset, FIELDS)


def _match(rows, s: Screen):
    fields = _fields(s)
    q = s.q.strip().lower()
    secs, inds, fams, exs = set(s.sectors), set(s.industries), set(s.families), set(s.exchanges)
    fl = [f for f in s.filters if f.f in fields and (f.min is not None or f.max is not None)]
    out = []
    for r in rows:
        if r["k"] == "cdr" or (r["k"] == "other" and not s.others):
            continue
        if secs and r["sec"] not in secs:
            continue
        if inds and r["ind"] not in inds:
            continue
        if fams and r.get("fam") not in fams:
            continue
        if exs and r["ex"] not in exs:
            continue
        if q and q not in r["s"].lower() and q not in r["n"].lower():
            continue
        ok = True
        for f in fl:
            x = r["v"].get(f.f)
            if x is None or (f.min is not None and x < f.min) or (f.max is not None and x > f.max):
                ok = False
                break
        if ok:
            out.append(r)
    key = s.sort
    if key in ("s", "n", "sec", "ind", "ex", "fam"):
        out.sort(key=lambda r: (r.get(key) or "").lower(), reverse=not s.asc)
    elif key in fields:
        have = [r for r in out if r["v"].get(key) is not None]
        have.sort(key=lambda r: r["v"][key], reverse=not s.asc)
        out = have + [r for r in out if r["v"].get(key) is None]  # blanks last either way
    return out


@router.get("/meta")
def meta():
    every = {**bonds.FIELDS, **BOND_ETF_FIELDS, **FIELDS, **ETF_FIELDS}
    return {"fields": {k: {"label": f[0], "unit": f[1]} for k, f in every.items()},
            "assets": {"stocks": list(FIELDS), "etfs": list(ETF_FIELDS), "ust": list(bonds.FIELDS),
                       "bondetfs": list(BOND_ETF_FIELDS)},
            "markets": {k: {"name": m["name"], "currency": m["currency"],
                            "exchanges": sorted({EXCHANGE[e] for e in m["exchanges"]}),
                            "etfExchanges": sorted({EXCHANGE[e] for e in ETF_EXCHANGES.get(k, m["exchanges"])})} for k, m in MARKETS.items()}}


@router.get("/bond/{cusip}")
def bond(cusip: str):
    """One US Treasury for the bond page: today's measures, cash flows, yield scenarios, its place on the curve and its
    auction history."""
    cusip = cusip.strip().upper()
    if not re.fullmatch(r"[0-9A-Z]{9}", cusip):
        raise HTTPException(400, "Not a CUSIP")
    data, stale = universe("us", "ust")
    if not any(r["s"] == cusip for r in data["rows"]):
        raise HTTPException(404, "Not an outstanding marketable Treasury with a price today")
    try:
        auctions, _ = saved(f"bond-auctions-{cusip}", 24 * 3600, lambda: bonds.auctions_for(cusip))
    except Exception:
        auctions = []
    return {**bonds.detail(cusip, data, auctions), "stale": stale}


@router.get("/bond/{cusip}/history")
def bond_history(cusip: str, range: str = "1M"):
    """Daily yield history of one Treasury, built from TreasuryDirect's daily price tables (fetched once per date)."""
    cusip = cusip.strip().upper()
    if not re.fullmatch(r"[0-9A-Z]{9}", cusip) or range not in bonds.HIST_RANGES:
        raise HTTPException(400, "Bad CUSIP or range")
    data, _ = universe("us", "ust")
    return bonds.history(cusip, range, date.fromisoformat(data["priceDate"]))


class LadderLeg(BaseModel):
    cusip: str
    face: float


class LadderRequest(BaseModel):
    items: list[LadderLeg]


@router.post("/bond/ladder")
def bond_ladder(body: LadderRequest):
    data, _ = universe("us", "ust")
    return bonds.ladder([{"cusip": i.cusip, "face": i.face} for i in body.items], data)


@router.post("/run")
def run(s: Screen):
    data, stale = universe(s.market, s.asset)
    fields = _fields(s)
    rows = _match(data["rows"], s)
    size = max(1, min(s.size, 500))
    page = rows[s.offset:s.offset + size]
    if s.asset != "ust" and page:
        try:
            import server as _srv
            _srv.warm_logos([r["s"] for r in rows[s.offset:s.offset + 100]])
        except Exception:
            pass
    cols = [c for c in s.cols if c in fields] or list(fields)
    industries, families = {}, set()
    for r in data["rows"]:
        if r["k"] == "common" and r["sec"]:
            industries.setdefault(r["sec"], set()).add(r["ind"])
        if r["k"] == "common" and r.get("fam"):
            families.add(r["fam"])
    return {"asOf": data["asOf"], "stale": stale, "total": len(rows), "offset": s.offset,
            "currency": MARKETS[s.market]["currency"],
            "info": {k: data[k] for k in ("priceDate", "prevDate", "profiles") if k in data},
            "universe": sum(1 for r in data["rows"] if r["k"] == "common"),
            "sectors": {k: sorted(x for x in v if x) for k, v in sorted(industries.items())},
            "families": sorted(families, key=str.lower),
            "rows": [{"s": r["s"], "n": r["n"], "sec": r["sec"], "ind": r["ind"], "fam": r.get("fam", ""), "ex": r["ex"],
                      "v": {c: r["v"].get(c) for c in cols}} for r in page]}


@router.post("/csv")
def to_csv(s: Screen):
    data, _ = universe(s.market, s.asset)
    fields = _fields(s)
    rows = _match(data["rows"], s)
    cols = [c for c in s.cols if c in fields] or list(fields)
    head = {"etfs": ["Symbol", "Name", "Asset class", "Category", "Issuer", "Exchange"],
            "bondetfs": ["Symbol", "Name", "Bond sector", "Category", "Issuer", "Exchange"],
            "ust": ["CUSIP", "Security", "Type", "Original term", "Status"]}.get(s.asset, ["Symbol", "Name", "Sector", "Industry", "Exchange"])
    keys = {"etfs": ["s", "n", "sec", "ind", "fam", "ex"], "bondetfs": ["s", "n", "sec", "ind", "fam", "ex"],
            "ust": ["s", "n", "sec", "ind", "fam"]}.get(s.asset, ["s", "n", "sec", "ind", "ex"])

    def val(c, x):
        if x is None:
            return ""
        if fields[c][1] == "date":
            return datetime.fromtimestamp(x / 1000, timezone.utc).date().isoformat()
        return x
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(head + [fields[c][0] + {"pct": " (%)", "pct2": " (%)", "bp": " (bp)"}.get(fields[c][1], "") for c in cols])
    for r in rows:
        w.writerow([r.get(k, "") for k in keys] + [val(c, r["v"].get(c)) for c in cols])
    name = f"screener_{ {'etfs': 'etf_', 'ust': 'treasuries_', 'bondetfs': 'bond_etf_'}.get(s.asset, '')}{s.market}.csv"
    return Response(buf.getvalue(), media_type="text/csv", headers={"Content-Disposition": f'attachment; filename="{name}"'})