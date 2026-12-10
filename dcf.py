"""Financials & DCF for one stock (equities only).

GET  /api/dcf/financials?symbol=MSFT  full income statement, balance sheet and cash flow from Yahoo (annual and
                                      quarterly), the standardized lines the model forecasts from, and market inputs
GET  /api/dcf/sec?symbol=MSFT         from SEC EDGAR (US filers): revenue by segment / product / geography and
                                      segment operating income out of the latest 10-K XBRL, plus the debt maturity
                                      schedule, lease liabilities and debt carrying value from the XBRL company facts
POST /api/dcf/export                  the model as an Excel workbook with live formulas (see _workbook)

SEC asks every client to send a name and contact in the User-Agent. This uses a generic placeholder (no personal
details); SEC allows up to 10 requests a second, and every answer here is cached on disk for a day.
"""
from __future__ import annotations

import math
import re
import statistics
import threading
import time
import xml.etree.ElementTree as ET
from datetime import date, datetime

import pandas as pd
import requests
import yfinance as yf
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

from cache import drop, saved

router = APIRouter(prefix="/api/dcf")
SEC_UA = {"User-Agent": "MarketsDashboard admin@example.com"}
SYM_RE = re.compile(r"^[A-Za-z0-9.\-^=]{1,20}$")
FINANCIAL_SECTORS = {"Financial Services"}  # banks, insurers, brokers: a free-cash-flow DCF doesn't fit them


def _sym(symbol: str) -> str:
    s = (symbol or "").strip().upper()
    if not SYM_RE.match(s):
        raise HTTPException(400, "Bad symbol")
    return s


def _f(x):
    try:
        x = float(x)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(x) or math.isinf(x) else x


# ---------------------------------------------------------------- statement layouts
# (Yahoo row, label, indent, bold). Rows Yahoo doesn't report for a company are skipped; rows it reports that
# aren't listed here go at the end under "Other reported lines". Values are sent in raw units (the page shows $M).
H = "__h"  # section heading
IS_LAYOUT = [
    (H, "Revenue", 0, True),
    ("Total Revenue", "Total revenue", 0, True), ("Operating Revenue", "Operating revenue", 1, False),
    ("Cost Of Revenue", "Cost of revenue", 0, False),
    ("Gross Profit", "Gross profit", 0, True),
    (H, "Operating expenses", 0, True),
    ("Research And Development", "Research & development", 1, False),
    ("Selling General And Administration", "Selling, general & administrative", 1, False),
    ("Selling And Marketing Expense", "Selling & marketing", 2, False),
    ("General And Administrative Expense", "General & administrative", 2, False),
    ("Depreciation Amortization Depletion Income Statement", "Depreciation & amortization", 1, False),
    ("Other Operating Expenses", "Other operating expenses", 1, False),
    ("Operating Expense", "Total operating expenses", 0, True),
    ("Operating Income", "Operating income", 0, True),
    (H, "Non-operating", 0, True),
    ("Interest Income Non Operating", "Interest income", 1, False),
    ("Interest Expense Non Operating", "Interest expense", 1, False),
    ("Net Non Operating Interest Income Expense", "Net interest income (expense)", 1, False),
    ("Gain On Sale Of Security", "Gain on sale of securities", 1, False),
    ("Special Income Charges", "Special income (charges)", 1, False),
    ("Write Off", "Write-offs", 1, False),
    ("Other Non Operating Income Expenses", "Other non-operating income (expense)", 1, False),
    ("Other Income Expense", "Total other income (expense)", 0, False),
    ("Pretax Income", "Pre-tax income", 0, True),
    ("Tax Provision", "Income tax provision", 0, False),
    ("Net Income Continuous Operations", "Net income from continuing operations", 0, False),
    ("Net Income Discontinuous Operations", "Discontinued operations", 0, False),
    ("Minority Interests", "Minority interests", 0, False),
    ("Net Income", "Net income", 0, True),
    ("Preferred Stock Dividends", "Preferred dividends", 1, False),
    ("Net Income Common Stockholders", "Net income to common", 0, True),
    (H, "Per share", 0, True),
    ("Basic EPS", "Basic EPS", 1, False), ("Diluted EPS", "Diluted EPS", 1, False),
    ("Basic Average Shares", "Basic average shares", 1, False), ("Diluted Average Shares", "Diluted average shares", 1, False),
    (H, "Supplemental", 0, True),
    ("EBITDA", "EBITDA", 1, False), ("EBIT", "EBIT", 1, False), ("Normalized EBITDA", "Normalized EBITDA", 1, False),
    ("Reconciled Depreciation", "Depreciation (reconciled)", 1, False),
    ("Interest Expense", "Interest expense (total)", 1, False), ("Interest Income", "Interest income (total)", 1, False),
    ("Total Unusual Items", "Unusual items", 1, False), ("Normalized Income", "Normalized net income", 1, False),
    ("Tax Rate For Calcs", "Tax rate used by Yahoo", 1, False),
]
BS_LAYOUT = [
    (H, "Current assets", 0, True),
    ("Cash And Cash Equivalents", "Cash & equivalents", 1, False),
    ("Other Short Term Investments", "Short-term investments", 1, False),
    ("Cash Cash Equivalents And Short Term Investments", "Cash & short-term investments", 1, True),
    ("Receivables", "Receivables", 1, False), ("Accounts Receivable", "Accounts receivable", 2, False),
    ("Other Receivables", "Other receivables", 2, False),
    ("Inventory", "Inventory", 1, False), ("Prepaid Assets", "Prepaid assets", 1, False),
    ("Restricted Cash", "Restricted cash", 1, False),
    ("Other Current Assets", "Other current assets", 1, False),
    ("Current Assets", "Total current assets", 0, True),
    (H, "Non-current assets", 0, True),
    ("Gross PPE", "Gross PP&E", 1, False), ("Accumulated Depreciation", "Accumulated depreciation", 1, False),
    ("Net PPE", "Net PP&E", 1, True),
    ("Goodwill", "Goodwill", 1, False), ("Other Intangible Assets", "Other intangibles", 1, False),
    ("Goodwill And Other Intangible Assets", "Goodwill & intangibles", 1, True),
    ("Investments And Advances", "Investments & advances", 1, False),
    ("Non Current Deferred Assets", "Deferred assets", 1, False),
    ("Other Non Current Assets", "Other non-current assets", 1, False),
    ("Total Non Current Assets", "Total non-current assets", 0, True),
    ("Total Assets", "Total assets", 0, True),
    (H, "Current liabilities", 0, True),
    ("Accounts Payable", "Accounts payable", 1, False), ("Payables", "Payables", 1, False),
    ("Payables And Accrued Expenses", "Payables & accrued expenses", 1, False),
    ("Current Accrued Expenses", "Accrued expenses", 1, False),
    ("Income Tax Payable", "Income tax payable", 1, False),
    ("Current Debt", "Short-term debt & current portion", 1, False),
    ("Commercial Paper", "Commercial paper", 2, False),
    ("Current Capital Lease Obligation", "Current lease obligations", 1, False),
    ("Current Deferred Revenue", "Deferred revenue (current)", 1, False),
    ("Other Current Liabilities", "Other current liabilities", 1, False),
    ("Current Liabilities", "Total current liabilities", 0, True),
    (H, "Non-current liabilities", 0, True),
    ("Long Term Debt", "Long-term debt", 1, False),
    ("Long Term Capital Lease Obligation", "Long-term lease obligations", 1, False),
    ("Non Current Deferred Revenue", "Deferred revenue (non-current)", 1, False),
    ("Non Current Deferred Taxes Liabilities", "Deferred tax liabilities", 1, False),
    ("Other Non Current Liabilities", "Other non-current liabilities", 1, False),
    ("Total Non Current Liabilities Net Minority Interest", "Total non-current liabilities", 0, True),
    ("Total Liabilities Net Minority Interest", "Total liabilities", 0, True),
    (H, "Equity", 0, True),
    ("Common Stock", "Common stock & paid-in capital", 1, False), ("Capital Stock", "Capital stock", 1, False),
    ("Additional Paid In Capital", "Additional paid-in capital", 1, False),
    ("Retained Earnings", "Retained earnings", 1, False),
    ("Gains Losses Not Affecting Retained Earnings", "Accumulated other comprehensive income", 1, False),
    ("Treasury Stock", "Treasury stock", 1, False),
    ("Stockholders Equity", "Shareholders' equity", 0, True),
    ("Minority Interest", "Minority interest", 1, False),
    ("Total Equity Gross Minority Interest", "Total equity", 0, True),
    (H, "Supplemental", 0, True),
    ("Total Debt", "Total debt (Yahoo)", 1, False), ("Net Debt", "Net debt (Yahoo)", 1, False),
    ("Capital Lease Obligations", "Lease obligations (Yahoo)", 1, False),
    ("Working Capital", "Working capital", 1, False), ("Invested Capital", "Invested capital", 1, False),
    ("Tangible Book Value", "Tangible book value", 1, False),
    ("Ordinary Shares Number", "Shares outstanding", 1, False), ("Treasury Shares Number", "Treasury shares", 1, False),
]
CF_LAYOUT = [
    (H, "Operating activities", 0, True),
    ("Net Income From Continuing Operations", "Net income", 1, False),
    ("Depreciation And Amortization", "Depreciation & amortization", 1, False),
    ("Deferred Tax", "Deferred taxes", 1, False),
    ("Stock Based Compensation", "Stock-based compensation", 1, False),
    ("Asset Impairment Charge", "Impairments", 1, False),
    ("Operating Gains Losses", "Gains / losses", 1, False),
    ("Other Non Cash Items", "Other non-cash items", 1, False),
    ("Change In Receivables", "Change in receivables", 2, False),
    ("Change In Inventory", "Change in inventory", 2, False),
    ("Change In Payables And Accrued Expense", "Change in payables & accrued", 2, False),
    ("Change In Other Current Assets", "Change in other current assets", 2, False),
    ("Change In Other Current Liabilities", "Change in other current liabilities", 2, False),
    ("Change In Other Working Capital", "Change in other working capital", 2, False),
    ("Change In Working Capital", "Change in working capital", 1, True),
    ("Operating Cash Flow", "Cash from operations", 0, True),
    (H, "Investing activities", 0, True),
    ("Capital Expenditure", "Capital expenditure", 1, False),
    ("Purchase Of Business", "Acquisitions", 1, False),
    ("Purchase Of Investment", "Purchases of investments", 1, False),
    ("Sale Of Investment", "Sales of investments", 1, False),
    ("Net Other Investing Changes", "Other investing", 1, False),
    ("Investing Cash Flow", "Cash from investing", 0, True),
    (H, "Financing activities", 0, True),
    ("Issuance Of Debt", "Debt issued", 1, False), ("Repayment Of Debt", "Debt repaid", 1, False),
    ("Net Issuance Payments Of Debt", "Net debt issued (repaid)", 1, True),
    ("Issuance Of Capital Stock", "Stock issued", 1, False),
    ("Repurchase Of Capital Stock", "Share buybacks", 1, False),
    ("Cash Dividends Paid", "Dividends paid", 1, False),
    ("Net Other Financing Charges", "Other financing", 1, False),
    ("Financing Cash Flow", "Cash from financing", 0, True),
    (H, "Cash", 0, True),
    ("Effect Of Exchange Rate Changes", "FX effect", 1, False),
    ("Changes In Cash", "Net change in cash", 0, True),
    ("Beginning Cash Position", "Beginning cash", 1, False), ("End Cash Position", "Ending cash", 1, True),
    (H, "Supplemental", 0, True),
    ("Free Cash Flow", "Free cash flow (CFO − capex)", 1, True),
    ("Interest Paid Supplemental Data", "Interest paid", 1, False),
    ("Income Tax Paid Supplemental Data", "Income taxes paid", 1, False),
]
UNITS = {"Basic EPS": "ps", "Diluted EPS": "ps", "Tax Rate For Calcs": "pct", "Basic Average Shares": "sh",
         "Diluted Average Shares": "sh", "Ordinary Shares Number": "sh", "Treasury Shares Number": "sh"}


CORE_KEYS = (
    "Total Revenue", "Operating Revenue", "Net Income",
    "Total Assets", "Stockholders Equity", "Common Stock Equity",
    "Operating Cash Flow", "End Cash Position", "Changes In Cash",
)


def _total_liabilities(bal: pd.DataFrame, col) -> float | None:
    v = _get(bal, col, "Total Liabilities Net Minority Interest", "Total Liabilities")
    if v is not None:
        return v
    cl = _get(bal, col, "Current Liabilities")
    ncl = _get(bal, col, "Total Non Current Liabilities Net Minority Interest")
    if cl is not None and ncl is not None:
        return cl + ncl
    ta = _get(bal, col, "Total Assets")
    eq = _get(bal, col, "Total Equity Gross Minority Interest", "Stockholders Equity", "Common Stock Equity")
    if ta is not None and eq is not None:
        return ta - eq
    return None


def _with_total_liabilities(df: pd.DataFrame) -> pd.DataFrame:
    if df is None or df.empty:
        return df
    vals = [_total_liabilities(df, c) for c in df.columns]
    if any(v is not None for v in vals):
        df = df.copy()
        df.loc["Total Liabilities Net Minority Interest"] = vals
    return df


def _statement(df: pd.DataFrame, layout) -> dict:
    if df is None or df.empty:
        return {"cols": [], "rows": []}
    if layout is BS_LAYOUT:
        df = _with_total_liabilities(df)
    df = df.loc[:, sorted(df.columns)]  # oldest -> newest
    # Drop Yahoo's trailing stub columns (e.g. a 6th old quarter with only 2-4 stray cells and no core totals)
    anchors = [k for k in CORE_KEYS if k in df.index]
    keep_cols = [
        c for c in df.columns
        if df[c].notna().sum() >= 8 and (not anchors or df.loc[anchors, c].notna().any())
    ]
    df = df.loc[:, keep_cols]
    cols = [c.date().isoformat() for c in df.columns]
    rows, used = [], set()

    def add(key, label, indent, bold):
        vals = [_f(v) for v in df.loc[key].tolist()]
        if any(v is not None for v in vals):
            rows.append({"key": key, "label": label, "indent": indent, "bold": bold, "unit": UNITS.get(key, "m"), "vals": vals})
    for key, label, indent, bold in layout:
        if key == H:
            rows.append({"head": label})
        elif key in df.index:
            used.add(key)
            add(key, label, indent, bold)
    rest = [k for k in reversed(df.index.tolist()) if k not in used]
    if rest:
        rows.append({"head": "Other reported lines"})
        for k in rest:
            add(k, k, 1, False)
    # drop headings with nothing under them
    rows = [r for i, r in enumerate(rows) if "head" not in r or (i + 1 < len(rows) and "head" not in rows[i + 1])]
    return {"cols": cols, "rows": rows}


def _get(df: pd.DataFrame, col, *keys, default=None):
    for k in keys:
        if k in df.index:
            v = _f(df.at[k, col])
            if v is not None:
                return v
    return default


def _base(t: yf.Ticker) -> dict:
    """The standardized lines the model forecasts, for each annual period where all three statements exist.
    Plugs ("other ...") make every subtotal tie to Yahoo's reported totals, so the historical balance sheet
    balances by construction. Values in $M, shares in millions."""
    inc, bal, cf = t.income_stmt, t.balance_sheet, t.cashflow
    if inc is None or inc.empty or bal is None or bal.empty or cf is None or cf.empty:
        return {"years": [], "lines": {}, "missing": ["statements"]}
    cols = sorted(set(inc.columns) & set(bal.columns) & set(cf.columns))
    cols = [c for c in cols if _get(inc, c, "Total Revenue", "Operating Revenue") is not None and _get(bal, c, "Total Assets") is not None]
    M = 1e6
    out = {k: [] for k in ("rev", "cogs", "rnd", "sga", "ebit", "da", "sbc", "int_exp", "int_inc", "pretax", "tax",
                           "ni", "shares", "cash", "ar", "inv", "ca", "ppe", "gwi", "ta", "ap", "debt_st", "cl",
                           "debt_lt", "tl", "capex", "acq", "div", "buy", "cfo", "fcf")}
    missing = set()

    def need(name, v, default=0.0):
        if v is None:
            missing.add(name)
            return default
        return v
    for c in cols:
        rev = need("revenue", _get(inc, c, "Total Revenue", "Operating Revenue"))
        out["rev"].append(rev / M)
        cogs_raw = _get(inc, c, "Cost Of Revenue", "Reconciled Cost Of Revenue")
        if cogs_raw is None:
            gp_raw = _get(inc, c, "Gross Profit")
            if gp_raw is not None and rev:
                cogs_raw = rev - gp_raw
        out["cogs"].append(need("cost of revenue", cogs_raw) / M)
        out["rnd"].append((_get(inc, c, "Research And Development") or 0) / M)
        out["sga"].append((_get(inc, c, "Selling General And Administration") or 0) / M)
        ebit_raw = _get(inc, c, "Operating Income", "Total Operating Income As Reported", "EBIT")
        out["ebit"].append(need("operating income", ebit_raw) / M)
        out["da"].append(need("D&A", _get(cf, c, "Depreciation And Amortization", "Depreciation Amortization Depletion")) / M)
        out["sbc"].append((_get(cf, c, "Stock Based Compensation") or 0) / M)
        int_exp_raw = abs(_get(inc, c, "Interest Expense Non Operating", "Interest Expense") or 0)
        int_inc_raw = _get(inc, c, "Interest Income Non Operating", "Interest Income") or 0
        out["int_exp"].append(int_exp_raw / M)
        out["int_inc"].append(int_inc_raw / M)
        pretax_raw = _get(inc, c, "Pretax Income")
        if pretax_raw is None and ebit_raw is not None:
            pretax_raw = ebit_raw + int_inc_raw - int_exp_raw
        out["pretax"].append(need("pre-tax income", pretax_raw) / M)
        out["tax"].append((_get(inc, c, "Tax Provision") or 0) / M)
        out["ni"].append(need("net income", _get(inc, c, "Net Income Common Stockholders", "Net Income")) / M)
        out["shares"].append((_get(inc, c, "Diluted Average Shares", "Basic Average Shares") or 0) / M)
        out["cash"].append((_get(bal, c, "Cash Cash Equivalents And Short Term Investments", "Cash And Cash Equivalents") or 0) / M)
        out["ar"].append((_get(bal, c, "Receivables", "Accounts Receivable") or 0) / M)
        out["inv"].append((_get(bal, c, "Inventory") or 0) / M)
        out["ta"].append(_get(bal, c, "Total Assets") / M)
        out["ca"].append((_get(bal, c, "Current Assets") or 0) / M)
        out["ppe"].append((_get(bal, c, "Net PPE") or 0) / M)
        gwi = _get(bal, c, "Goodwill And Other Intangible Assets")
        if gwi is None:
            gwi = (_get(bal, c, "Goodwill") or 0) + (_get(bal, c, "Other Intangible Assets") or 0)
        out["gwi"].append(gwi / M)
        out["ap"].append((_get(bal, c, "Accounts Payable", "Payables") or 0) / M)
        out["debt_st"].append((_get(bal, c, "Current Debt") or 0) / M)
        out["cl"].append((_get(bal, c, "Current Liabilities") or 0) / M)
        out["debt_lt"].append((_get(bal, c, "Long Term Debt") or 0) / M)
        out["tl"].append(need("total liabilities", _total_liabilities(bal, c)) / M)
        capex_raw = abs(_get(cf, c, "Capital Expenditure", "Purchase Of PPE") or 0)
        out["capex"].append(capex_raw / M)
        out["acq"].append(abs(min(0, _get(cf, c, "Purchase Of Business", "Net Business Purchase And Sale") or 0)) / M)
        out["div"].append(abs(_get(cf, c, "Cash Dividends Paid", "Common Stock Dividend Paid") or 0) / M)
        out["buy"].append(abs(_get(cf, c, "Repurchase Of Capital Stock", "Common Stock Payments") or 0) / M)
        cfo_raw = _get(cf, c, "Operating Cash Flow")
        fcf_raw = _get(cf, c, "Free Cash Flow")
        if cfo_raw is None and fcf_raw is not None:
            cfo_raw = fcf_raw + capex_raw
        if fcf_raw is None and cfo_raw is not None:
            fcf_raw = cfo_raw - capex_raw
        out["cfo"].append((cfo_raw or 0) / M)
        out["fcf"].append((fcf_raw or 0) / M)
    if any(v == 0 for v in out["ca"]) or any(v == 0 for v in out["cl"]):
        missing.add("current assets / liabilities (no classified balance sheet)")
    return {"years": [c.date().isoformat() for c in cols], "lines": out, "missing": sorted(missing)}


def _rf(currency: str) -> dict:
    """Risk-free rate: the latest 10-year government yield for the reporting currency (FRED for USD, Bank of
    Canada for CAD); other currencies fall back to the US 10Y."""
    from macro import series
    sid, name = ("ca10", "Canada 10Y (Bank of Canada)") if currency == "CAD" else ("us10", "US 10Y Treasury (FRED)")
    try:
        s = series(sid).dropna()
        return {"value": round(float(s.iloc[-1]) / 100, 5), "source": name, "date": s.index[-1].date().isoformat()}
    except Exception:
        return {"value": None, "source": name, "date": None}


def cdr_financials(data: dict, under: str, uinfo: dict) -> dict:
    """A Canadian depositary receipt (MU.NE) models its company: the US share's beta, EV/EBITDA and share count, with
    the shares counted in CDRs (÷ the CDR/share price ratio) so equity = price × shares is the company's and every
    per-share value is per CDR. CDRs are currency-hedged, so the ratio carries no exchange rate. Yahoo's own figures
    for a CDR count CDR units (MU.NE: 6.6B "shares") and its beta comes from days of trading."""
    upx = _f(uinfo.get("currentPrice") or uinfo.get("regularMarketPrice"))
    ush = _f(uinfo.get("sharesOutstanding"))
    if not upx or not ush or not data.get("price"):
        return data
    ratio = data["price"] / upx
    keep = lambda k, uk: _f(uinfo[uk]) if uinfo.get(uk) is not None else data.get(k)  # noqa: E731
    return {**data, "sharesOut": ush / ratio, "marketCap": _f(uinfo.get("marketCap")),
            "beta": keep("beta", "beta"), "evEbitda": keep("evEbitda", "enterpriseToEbitda"),
            "cdr": {"under": under, "ratio": round(ratio, 6), "underShares": ush, "underPrice": upx}}


def build_financials(sym: str) -> dict:
    t = yf.Ticker(sym)
    info = t.info or {}
    if info.get("quoteType") != "EQUITY":
        return {"symbol": sym, "equity": False, "quoteType": info.get("quoteType"),
                "name": info.get("longName") or info.get("shortName") or sym}
    fin_ccy = info.get("financialCurrency") or info.get("currency")
    data = {
        "symbol": sym, "equity": True,
        "name": info.get("longName") or info.get("shortName") or sym,
        "quoteType": "EQUITY", "exchange": info.get("fullExchangeName") or info.get("exchange"),
        "currency": info.get("currency"), "financialCurrency": fin_ccy,
        "sector": info.get("sector"), "industry": info.get("industry"),
        "price": _f(info.get("currentPrice") or info.get("regularMarketPrice")),
        "sharesOut": _f(info.get("sharesOutstanding")), "marketCap": _f(info.get("marketCap")),
        "beta": _f(info.get("beta")), "evEbitda": _f(info.get("enterpriseToEbitda")),
        "financialSector": info.get("sector") in FINANCIAL_SECTORS,
        "annual": {"income": _statement(t.income_stmt, IS_LAYOUT), "balance": _statement(t.balance_sheet, BS_LAYOUT),
                   "cashflow": _statement(t.cashflow, CF_LAYOUT)},
        "quarterly": {"income": _statement(t.quarterly_income_stmt, IS_LAYOUT),
                      "balance": _statement(t.quarterly_balance_sheet, BS_LAYOUT),
                      "cashflow": _statement(t.quarterly_cashflow, CF_LAYOUT)},
        "base": _base(t),
        "rf": _rf(fin_ccy),
        "asOf": datetime.now().isoformat(timespec="minutes"),
    }
    bal = t.balance_sheet
    if bal is not None and not bal.empty:
        c = max(bal.columns)
        data["bridge"] = {"minority": (_get(bal, c, "Minority Interest") or 0) / 1e6,
                          "leases": (_get(bal, c, "Capital Lease Obligations") or 0) / 1e6}
    if sym.endswith(".NE"):  # a CDR: value the company, per CDR
        try:
            data = cdr_financials(data, sym[:-3], yf.Ticker(sym[:-3]).info or {})
        except Exception:
            pass
    return data


@router.get("/financials")
def financials(symbol: str):
    sym = _sym(symbol)
    try:
        d, stale = saved(f"dcf-fin-{sym}", 12 * 3600, lambda: build_financials(sym))
    except Exception as e:
        raise HTTPException(502, f"Couldn't load financials for {sym}: {e}")
    if d.get("equity") and not d.get("base", {}).get("years"):
        drop(f"dcf-fin-{sym}")  # don't keep an empty pull for 12 hours
    return {**d, "stale": stale}


# ---------------------------------------------------------------- SEC EDGAR
_sec_lock = threading.Lock()
_sec_last = [0.0]


def _sec(url: str, timeout=40) -> requests.Response:
    with _sec_lock:  # stay well under SEC's 10 requests/second
        wait = 0.15 - (time.time() - _sec_last[0])
        if wait > 0:
            time.sleep(wait)
        _sec_last[0] = time.time()
    r = requests.get(url, headers=SEC_UA, timeout=timeout)
    r.raise_for_status()
    return r


def _tickers() -> dict:
    v, _ = saved("sec-tickers", 7 * 86400, lambda: {
        x["ticker"].upper(): [x["cik_str"], x["title"]] for x in _sec("https://www.sec.gov/files/company_tickers.json").json().values()})
    return v


def _word(s: str) -> str:
    return re.sub(r"[^a-z0-9]", "", (s or "").lower().split()[0] if s else "")


def _cik(sym: str, name: str) -> tuple[int, str] | None:
    tk = _tickers()
    if "." not in sym and sym in tk:
        return tk[sym][0], tk[sym][1]
    base = sym.split(".")[0].replace("-", "")
    for cand in (base, sym.split(".")[0]):
        hit = tk.get(cand)
        # a listing elsewhere (RY.TO) only counts if the SEC filer has the same name: T.TO is TELUS, not AT&T
        if hit and _word(hit[1]) == _word(name):
            return hit[0], hit[1]
    return None


AXES = {"StatementBusinessSegmentsAxis": "segment", "SegmentsAxis": "segment",
        "ProductOrServiceAxis": "product", "StatementGeographicalAxis": "geography", "GeographicalAreasAxis": "geography"}
REV_CONCEPTS = ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet",
                "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenue", "RevenueFromContractsWithCustomers"]
OI_CONCEPTS = ["OperatingIncomeLoss", "ProfitLossFromOperatingActivities"]
NS = {"xbrli": "http://www.xbrl.org/2003/instance", "xbrldi": "http://xbrl.org/2006/xbrldi",
      "link": "http://www.xbrl.org/2003/linkbase", "xlink": "http://www.w3.org/1999/xlink"}


def _humanize(member: str) -> str:
    s = re.sub(r"Member$", "", member)
    s = re.sub(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])", " ", s)
    return s.replace("Three Six Five", "365").strip()


def _labels(cik: int, acc: str, files: list[str]) -> dict:
    """Member name -> the company's own label ("Microsoft 365 Commercial products and cloud services"). Inline XBRL
    filings carry them in MetaLinks.json; older ones in a *_lab.xml linkbase."""
    if "MetaLinks.json" in files:
        meta = _sec(f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc}/MetaLinks.json").json()
        out = {}
        for inst in meta.get("instance", {}).values():
            for name, t in inst.get("tag", {}).items():
                short = name.split("_", 1)[-1]
                if short.endswith("Member"):
                    roles = ((t.get("lang") or {}).get("en-us") or {}).get("role") or {}
                    text = roles.get("terseLabel") or roles.get("label")
                    if text:
                        out[short] = re.sub(r"\s*\[Member\]$", "", text)
        if out:
            return out
    lab = next((f for f in files if f.endswith("_lab.xml")), None)
    if not lab:
        return {}
    root = ET.fromstring(_sec(f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc}/{lab}").content)
    loc, arcs, res = {}, [], {}
    for el in root.iter():
        tag = el.tag.split("}")[-1]
        if tag == "loc":
            href = el.get(f"{{{NS['xlink']}}}href", "")
            loc[el.get(f"{{{NS['xlink']}}}label")] = href.split("#")[-1]
        elif tag == "labelArc":
            arcs.append((el.get(f"{{{NS['xlink']}}}from"), el.get(f"{{{NS['xlink']}}}to")))
        elif tag == "label":
            role = el.get(f"{{{NS['xlink']}}}role", "")
            res.setdefault(el.get(f"{{{NS['xlink']}}}label"), {})[role.rsplit("/", 1)[-1]] = (el.text or "").strip()
    out = {}
    for frm, to in arcs:
        concept = loc.get(frm, "")
        roles = res.get(to, {})
        text = roles.get("terseLabel") or roles.get("label")
        if concept and text:
            name = concept.split("_", 1)[-1] if "_" in concept else concept
            if name.endswith("Member") and (name not in out or roles.get("terseLabel")):
                out[name] = re.sub(r"\s*\[Member\]$", "", text)
    return out


def _instance(cik: int, acc: str) -> tuple[bytes, list[str]]:
    idx = _sec(f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc}/index.json").json()
    files = [x["name"] for x in idx["directory"]["item"]]
    inst = next((f for f in files if f.endswith("_htm.xml")), None) or next(
        (f for f in files if f.endswith(".xml") and f != "FilingSummary.xml"
         and not re.search(r"_(cal|def|lab|pre)\.xml$", f)), None)
    if not inst:
        raise ValueError("no XBRL instance in the filing")
    return _sec(f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc}/{inst}", timeout=90).content, files


def _parse_segments(content: bytes) -> dict:
    """{(kind, concept, axis_kind, member): {end_date: value}} for one-year facts with one reporting axis."""
    root = ET.fromstring(content)
    ctx = {}
    for c in root.findall("xbrli:context", NS):
        dims = [(e.get("dimension").split(":")[-1], (e.text or "").split(":")[-1])
                for e in c.findall(".//xbrldi:explicitMember", NS)]
        dims = [d for d in dims if not (d[0] == "ConsolidationItemsAxis" and d[1] == "OperatingSegmentsMember")]
        if len(dims) != 1 or dims[0][0] not in AXES or c.findall(".//xbrldi:typedMember", NS):
            continue
        p = c.find("xbrli:period", NS)
        s, e = p.find("xbrli:startDate", NS), p.find("xbrli:endDate", NS)
        if s is None or e is None:
            continue
        days = (date.fromisoformat(e.text[:10]) - date.fromisoformat(s.text[:10])).days
        if 330 <= days <= 380:
            ctx[c.get("id")] = (AXES[dims[0][0]], dims[0][1], e.text[:10])
    out: dict = {}
    for el in root:
        concept = el.tag.split("}")[-1]
        kind = "rev" if concept in REV_CONCEPTS else "oi" if concept in OI_CONCEPTS else None
        if not kind or el.get("contextRef") not in ctx or el.text is None:
            continue
        axis, member, end = ctx[el.get("contextRef")]
        try:
            out.setdefault((kind, concept, axis, member), {})[end] = float(el.text)
        except ValueError:
            pass
    return out


DEBT_TAGS = {
    "y1": "LongTermDebtMaturitiesRepaymentsOfPrincipalInNextTwelveMonths",
    "y2": "LongTermDebtMaturitiesRepaymentsOfPrincipalInYearTwo",
    "y3": "LongTermDebtMaturitiesRepaymentsOfPrincipalInYearThree",
    "y4": "LongTermDebtMaturitiesRepaymentsOfPrincipalInYearFour",
    "y5": "LongTermDebtMaturitiesRepaymentsOfPrincipalInYearFive",
    "after": "LongTermDebtMaturitiesRepaymentsOfPrincipalAfterYearFive",
    "financeLeases": "FinanceLeaseLiability", "operatingLeases": "OperatingLeaseLiability",
    "longTermDebt": "LongTermDebt", "commercialPaper": "CommercialPaper", "shortTermBorrowings": "ShortTermBorrowings",
}


DEBT_AXES = ("DebtInstrumentAxis", "LongtermDebtTypeAxis", "ShortTermDebtTypeAxis")
DEBT_FIELDS = {  # field: concepts, first found wins
    "carrying": ("DebtInstrumentCarryingAmount", "LongTermDebt", "LongTermDebtAndCapitalLeaseObligations",
                 "LongTermDebtNoncurrent", "ShortTermBorrowings", "CommercialPaper"),
    "face": ("DebtInstrumentFaceAmount",),
    "coupon": ("DebtInstrumentInterestRateStatedPercentage", "LongtermDebtWeightedAverageInterestRate",
               "DebtWeightedAverageInterestRate", "ShortTermDebtWeightedAverageInterestRate"),
    "effective": ("DebtInstrumentInterestRateEffectivePercentage",),
    "maturity": ("DebtInstrumentMaturityDate", "DebtInstrumentMaturityYear", "DebtInstrumentMaturityYearRangeEnd"),
}


def _parse_debt_instruments(content: bytes, period_end: str, labels: dict) -> list[dict]:
    """The notes, loans and programs the 10-K tags one by one (a debt-instrument axis and nothing else): coupon, face
    amount, carrying value at the year end and maturity, as far as the company tags them. Coverage varies a lot:
    some filers tag every note, others only groups (by currency or issue) or nothing. Amounts in $ M, newest maturity last."""
    root = ET.fromstring(content)
    end = date.fromisoformat(period_end)
    ctx = {}
    for c in root.findall("xbrli:context", NS):
        dims = [(e.get("dimension").split(":")[-1], (e.text or "").split(":")[-1])
                for e in c.findall(".//xbrldi:explicitMember", NS)]
        if len(dims) != 1 or dims[0][0] not in DEBT_AXES or c.findall(".//xbrldi:typedMember", NS):
            continue
        p = c.find("xbrli:period", NS)
        t = p.find("xbrli:instant", NS)
        if t is None:
            t = p.find("xbrli:endDate", NS)
        when = date.fromisoformat(t.text[:10]) if t is not None else None
        if when is None or abs((when - end).days) > 10:  # this year end only (not last year's balances)
            continue
        ctx[c.get("id")] = dims[0][1]
    raw: dict = {}
    for el in root:
        member = ctx.get(el.get("contextRef"))
        if member is None or el.text is None:
            continue
        raw.setdefault(member, {})[el.tag.split("}")[-1]] = el.text.strip()
    out = []
    for member, facts in raw.items():
        row = {"member": member, "name": labels.get(member) or re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", member[:-6] if member.endswith("Member") else member)}
        for field, concepts in DEBT_FIELDS.items():
            v = next((facts[c] for c in concepts if c in facts), None)
            if v is None:
                continue
            try:
                row[field] = v[:10] if field == "maturity" and "-" in v else (
                    int(float(v)) if field == "maturity" else float(v) / (1e6 if field in ("carrying", "face") else 1))
            except ValueError:
                pass
        mat = row.get("maturity")
        if isinstance(mat, str) and mat < period_end or isinstance(mat, int) and mat < end.year:
            continue  # repaid before the year end
        if row.get("carrying") or row.get("face"):
            out.append(row)
    # a filer that tags its notes one by one may also tag a subtotal ("Senior notes and other borrowings") with no
    # coupon or maturity: leave those out so the list doesn't count the same debt twice
    if sum(1 for r in out if r.get("maturity")) >= 3:
        out = [r for r in out if r.get("maturity") or r.get("coupon")]
    key = lambda r: str(r.get("maturity") or "9999")  # noqa: E731
    return sorted(out, key=key)


def _debt(cik: int, period_end: str) -> dict:
    facts = _sec(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json", timeout=90).json().get("facts", {})
    g = facts.get("us-gaap", {})
    out = {}
    for k, tag in DEBT_TAGS.items():
        units = (g.get(tag) or {}).get("units", {})
        vals = [x for u in units.values() for x in u if x.get("end") == period_end and x.get("form", "").startswith(("10-K", "20-F", "40-F"))]
        if vals:
            out[k] = vals[-1]["val"] / 1e6
    return out


def build_sec(sym: str) -> dict:
    fin = financials(sym)
    if not fin.get("equity"):
        return {"available": False, "reason": "Not a stock."}
    hit = _cik(sym, fin.get("name", ""))
    if not hit:
        return {"available": False, "reason": "No SEC filer for this listing (SEC data covers companies that file with the SEC)."}
    cik, title = hit
    sub = _sec(f"https://data.sec.gov/submissions/CIK{cik:010d}.json").json()
    r = sub["filings"]["recent"]
    annual = [i for i, f in enumerate(r["form"]) if f in ("10-K", "20-F", "40-F")][:2]
    if not annual:
        return {"available": False, "reason": f"{title} has no 10-K / 20-F / 40-F on EDGAR."}
    facts: dict = {}
    labels: dict = {}
    filings = []
    latest = None  # the newest filing's XBRL, for its debt instruments
    for n, i in enumerate(annual):
        acc = r["accessionNumber"][i].replace("-", "")
        try:
            content, files = _instance(cik, acc)
        except Exception:
            continue
        for k, v in _parse_segments(content).items():
            for end, val in v.items():
                facts.setdefault(k, {}).setdefault(end, val)  # newest filing wins (restated values)
        if n == 0:
            latest = content
            try:
                labels = _labels(cik, acc, files)
            except Exception:
                labels = {}
        filings.append({"form": r["form"][i], "filed": r["filingDate"][i], "period": r["reportDate"][i],
                        "url": f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc}/{r['primaryDocument'][i]}"})
    if not filings:
        return {"available": False, "reason": "Couldn't read the XBRL data in the latest annual filings."}

    # one revenue concept per axis: the one tagged most
    axes = {}
    for axis in ("segment", "product", "geography"):
        best = None
        for concept in REV_CONCEPTS:
            n = sum(len(v) for (k, c, a, m), v in facts.items() if k == "rev" and c == concept and a == axis)
            if n and (best is None or n > best[1]):
                best = (concept, n)
        if not best:
            continue
        rows = [{"member": m, "label": labels.get(m) or _humanize(m), "vals": v}
                for (k, c, a, m), v in facts.items() if k == "rev" and c == best[0] and a == axis]
        rows.sort(key=lambda x: -(x["vals"].get(max(x["vals"]), 0)))
        axes[axis] = {"concept": best[0], "rows": rows}
    oi = [{"member": m, "label": labels.get(m) or _humanize(m), "vals": v}
          for (k, c, a, m), v in facts.items() if k == "oi" and a == "segment"]
    oi.sort(key=lambda x: -(x["vals"].get(max(x["vals"]), 0)))
    years = sorted({e for ax in axes.values() for row in ax["rows"] for e in row["vals"]} | {e for row in oi for e in row["vals"]})
    for ax in list(axes.values()) + [{"rows": oi}]:
        for row in ax["rows"]:
            row["vals"] = {e: v / 1e6 for e, v in row["vals"].items()}
    try:
        debt = _debt(cik, filings[0]["period"])
    except Exception:
        debt = {}
    try:
        if latest is not None and filings[0]["period"] == r["reportDate"][annual[0]]:
            debt["instruments"] = _parse_debt_instruments(latest, filings[0]["period"], labels)
    except Exception:
        pass
    return {"available": True, "cik": cik, "company": title, "filings": filings, "years": years,
            "axes": axes, "segmentOI": oi, "debt": debt, "periodEnd": filings[0]["period"]}


@router.get("/sec")
def sec(symbol: str):
    sym = _sym(symbol)
    try:
        d, stale = saved(f"dcf-sec-{sym}", 86400, lambda: build_sec(sym))
    except requests.RequestException as e:
        return {"available": False, "reason": f"SEC EDGAR didn't answer ({e.__class__.__name__}). Try again shortly."}
    except Exception as e:
        drop(f"dcf-sec-{sym}")
        return {"available": False, "reason": f"Couldn't read SEC data: {e}"}
    return {**d, "stale": stale}


# ---------------------------------------------------------------- Excel export
class Line(BaseModel):
    axis: str
    member: str


class Assumptions(BaseModel):
    symbol: str
    drivers: dict[str, list[float]]
    lineGrowth: dict[str, list[float]] = Field(default_factory=dict)
    lines: list[Line] = Field(default_factory=list)
    wacc: dict[str, float | str | None]
    tv: dict[str, float | str]
    midyear: bool = True
    bridge: dict[str, float]
    valDate: str
    peers: str = ""  # the Comps tab's custom peer list, so the workbook uses the same peers as the page


STAT_KEYS = ("min", "q1", "mean", "median", "q3", "max")


def comps_stats(values: list[float | None]) -> dict[str, float | None]:
    """Min, 25th, mean, median, 75th and max of the numeric values, matching Excel's QUARTILE.INC."""
    v = sorted(x for x in values if x is not None and math.isfinite(x))
    if not v:
        return {k: None for k in STAT_KEYS}
    if len(v) == 1:
        return {k: v[0] for k in STAT_KEYS}
    q1, med, q3 = statistics.quantiles(v, n=4, method="inclusive")
    return {"min": v[0], "q1": q1, "mean": sum(v) / len(v), "median": med, "q3": q3, "max": v[-1]}


def ntm_blend(fy1: float | None, fy2: float | None, fy1_end: date, today: date) -> float | None:
    """Next-twelve-months figure: this fiscal year and next, weighted by how much of this year is still to come."""
    w = min(max((fy1_end - today).days / 365.0, 0.0), 1.0)
    if fy1 is not None and fy2 is not None:
        return w * fy1 + (1 - w) * fy2
    if fy1 is not None and w >= 1.0:
        return fy1
    if fy2 is not None and w <= 0.0:
        return fy2
    return None


def _next_year(d: date) -> date:
    try:
        return d.replace(year=d.year + 1)
    except ValueError:  # Feb 29
        return d.replace(year=d.year + 1, day=28)


def _ntm_from_tables(rev: list[dict], eps: list[dict], last_fy_end: date | None, today: date,
                     row_ccy: str, fx: float | None) -> dict:
    """NTM revenue and EPS from Yahoo's annual consensus rows ('0y' = this fiscal year, '+1y' = next)."""
    out = {"revenueNtm": None, "epsNtm": None, "fy1End": None}
    if last_fy_end is None:
        return out
    fy1_end = _next_year(last_fy_end)
    out["fy1End"] = fy1_end.isoformat()

    def blend(rows: list[dict]) -> float | None:
        by = {r.get("period"): r for r in rows or []}
        vals = []
        for p in ("0y", "+1y"):
            r = by.get(p) or {}
            v = _f(r.get("avg"))
            if v is not None and (r.get("currency") or row_ccy).upper() != row_ccy.upper():
                v = v * fx if fx else None
            vals.append(v)
        return ntm_blend(vals[0], vals[1], fy1_end, today)

    out["revenueNtm"] = blend(rev)
    out["epsNtm"] = blend(eps)
    return out


def _est_rows(df) -> list[dict]:
    if df is None or getattr(df, "empty", True):
        return []
    rows = []
    for period, r in df.iterrows():
        rows.append({"period": str(period), "avg": _f(r.get("avg")), "currency": str(r.get("currency") or "")})
    return rows


def _fx_rate(src: str, dst: str) -> float | None:
    try:
        h = yf.Ticker(f"{src}{dst}=X").history(period="5d")
        return _f(h["Close"].dropna().iloc[-1]) if not h.empty else None
    except Exception:
        return None


NTM_EMPTY = {"revenueNtm": None, "epsNtm": None, "fy1End": None, "finCcy": None, "fxFin": None}


def _build_ntm(sym: str, row_ccy: str) -> dict:
    """NTM consensus plus the company's reporting currency and the rate into the trading currency.

    Yahoo's screener gives a company's LTM financials in its reporting currency (SHOP.TO reports in USD) but its
    price and market cap in the trading currency, so the comps convert the financials with fxFin.

    Yahoo errors (or an empty info dict, which is how a refused request often looks) raise instead of returning
    blanks, so cache.saved doesn't keep a failed pull for 6 hours."""
    row_ccy = row_ccy.upper()
    out = dict(NTM_EMPTY)
    t = yf.Ticker(sym)
    info = t.info or {}
    if not info.get("quoteType") and not info.get("financialCurrency"):
        raise RuntimeError(f"Yahoo returned no company info for {sym}")
    fin_ccy = str(info.get("financialCurrency") or row_ccy).upper()
    out["finCcy"] = fin_ccy
    fx_cache: dict[str, float | None] = {row_ccy: 1.0}

    def rate(ccy: str) -> float | None:
        if ccy not in fx_cache:
            fx_cache[ccy] = _fx_rate(ccy, row_ccy)
        return fx_cache[ccy]

    out["fxFin"] = rate(fin_ccy)
    if out["fxFin"] is None:  # can't convert this company's statements: retry next time rather than cache NM
        raise RuntimeError(f"No {fin_ccy}/{row_ccy} rate from Yahoo")
    rev, eps = _est_rows(t.revenue_estimate), _est_rows(t.earnings_estimate)
    last = info.get("lastFiscalYearEnd")
    if last:
        last_fy_end = datetime.utcfromtimestamp(int(last)).date()
    elif info.get("nextFiscalYearEnd"):
        nxt = datetime.utcfromtimestamp(int(info["nextFiscalYearEnd"])).date()
        last_fy_end = nxt.replace(year=nxt.year - 1)
    else:
        last_fy_end = None
    if (rev or eps) and last_fy_end:
        ccys = {(r.get("currency") or row_ccy).upper() for r in rev + eps if r.get("avg") is not None}
        other = next((c for c in ccys if c != row_ccy), None)
        fx = rate(other) if other else None
        out.update(_ntm_from_tables(rev, eps, last_fy_end, date.today(), row_ccy, fx))
    return out


def ntm_estimates(sym: str, row_ccy: str) -> dict:
    """Consensus NTM revenue and EPS for one ticker in the row's currency, plus finCcy / fxFin (cached 6 h)."""
    try:
        d, _ = saved(f"ntm-{sym}-{row_ccy}", 6 * 3600, lambda: _build_ntm(sym, row_ccy))
        return {**NTM_EMPTY, **d}
    except Exception:
        return dict(NTM_EMPTY)


MULTS = ("evSales", "evSalesNtm", "evEbitda", "evEbitdaNtm", "pe", "peNtm")
CAPS = {"evSales": 40.0, "evEbitda": 90.0, "pe": 100.0}
MULT_BASE = {"evSales": "revenue", "evSalesNtm": "revenueNtm", "evEbitda": "ebitda", "evEbitdaNtm": "ebitdaNtm",
             "pe": "netIncome", "peNtm": "netIncomeNtm"}
OP_KEYS = ("fcfYield", "revGrowth", "ebitdaMargin", "netMargin", "roe")


def _multiple(num: float | None, den: float | None, cap: float) -> float | None:
    """A trading multiple, or None (shown as NM) when the denominator isn't positive or the result is out of range.

    The Excel comps sheet applies the same rule with IF(AND(ISNUMBER(den), den>0, num/den>0, num/den<=cap), ...)."""
    if num is None or den is None or den <= 0:
        return None
    m = num / den
    return m if 0 < m <= cap else None


def _comps_row(r: dict, ntm: dict, ccy: str) -> dict:
    """One company's comps line: figures in the trading currency `ccy` and multiples computed from them.

    Multiples are computed here rather than taken from Yahoo so the page and the Excel sheet use the same numbers.
    LTM financials come in the reporting currency (ntm['finCcy']) and are converted with ntm['fxFin']."""
    v = r.get("v", {})
    fin_ccy = (ntm.get("finCcy") or ccy).upper()
    fx = 1.0 if fin_ccy == ccy.upper() else ntm.get("fxFin")

    def fin(key: str, default=None):
        x = _f(v.get(key))
        if x is None:
            x = default
        return None if (x is None or fx is None) else x * fx

    px = _f(v.get("regularMarketPrice"))
    mcap = _f(v.get("marketCap"))
    shares = (mcap / px) if (mcap and px and px > 0) else None
    debt, cash = fin("totalDebtLtm", 0.0), fin("totalCashAndShortTermInvestmentsLtm", 0.0)
    ev = (mcap + debt - cash) if (mcap is not None and debt is not None and cash is not None) else None
    revenue, ebitda, ni = fin("totalRevenueLtm"), fin("ebitdaLtm"), fin("netIncomeIsLtm")
    rev_ntm, eps_ntm = ntm.get("revenueNtm"), ntm.get("epsNtm")
    ebitda_ntm = (rev_ntm * ebitda / revenue) if (rev_ntm is not None and ebitda is not None and revenue) else None
    ni_ntm = (eps_ntm * shares) if (eps_ntm is not None and shares) else None
    row = {
        "symbol": r["s"],
        "name": r.get("n") or r["s"],
        "sector": r.get("sec") or "",
        "industry": r.get("ind") or "",
        "currency": ccy.upper(),
        "reportingCurrency": fin_ccy,
        "price": px,
        "shares": shares,
        "marketCap": mcap,
        "debt": debt,
        "cash": cash,
        "ev": ev,
        "netDebt": (debt - cash) if (debt is not None and cash is not None) else None,
        "revenue": revenue,
        "revenueNtm": rev_ntm,
        "ebitda": ebitda,
        "ebitdaNtm": ebitda_ntm,
        "ebitdaNtmDerived": True,
        "netIncome": ni,
        "netIncomeNtm": ni_ntm,
        "eps": fin("netEpsDilutedLtm"),
        "epsNtm": eps_ntm,
        "fy1End": ntm.get("fy1End"),
    }
    for k in MULTS:
        num = row["marketCap"] if k.startswith("pe") else row["ev"]
        row[k] = _multiple(num, row[MULT_BASE[k]], CAPS[k.replace("Ntm", "")])
    for k, src in (("fcfYield", "fcfYield"), ("revGrowth", "totalRevenue1YrGrowthPercentLtm"),
                   ("ebitdaMargin", "ebitdaMarginPercentLtm"), ("netMargin", "netIncomeMarginPercentLtm"),
                   ("roe", "returnOnEquityPercentLtm")):
        row[k] = _f(v.get(src))
    return row


def implied_price(target: dict, mult: str, multiple: float | None) -> float | None:
    """Target share price implied by a peer multiple (EV multiples bridge through net debt); None if not meaningful."""
    metric, shares = target.get(MULT_BASE[mult]), target.get("shares")
    if multiple is None or metric is None or metric <= 0 or not shares:
        return None
    if mult.startswith("pe"):
        eq = multiple * metric
    else:
        if target.get("netDebt") is None:
            return None
        eq = multiple * metric - target["netDebt"]
    return eq / shares if eq > 0 else None


def cdr_comps(res: dict, sym: str, ratio: float | None = None) -> dict:
    """Comps of a CDR's company, labelled with the CDR/share price ratio so the page can say how a value per US
    share maps to one CDR. The figures stay per US share (USD): the table and its peers are all in one currency."""
    if ratio is None:
        try:
            import server  # the running app (lazy: server imports this module)
            a, b = server.cquote(sym).get("price"), server.cquote(sym[:-3]).get("price")
            ratio = float(a) / float(b) if a and b else None
        except Exception:
            ratio = None
    return {**res, "cdr": {"symbol": sym, "under": res["target"]["symbol"], "ratio": round(ratio, 6) if ratio else None}}


@router.get("/comps")
def comps(symbol: str, peers: str = ""):
    """Industry peer comps from the screener universe: LTM and NTM figures and multiples, peer stats (min, 25th,
    mean, median, 75th, max) and the target's implied share price at each stat."""
    import screener
    from concurrent.futures import ThreadPoolExecutor
    sym = _sym(symbol)
    if sym.endswith(".NE"):  # a Canadian depositary receipt isn't in the screener: its company's comps, per US share
        res = comps(sym[:-3], peers)
        return cdr_comps(res, sym) if res.get("available") else {**res, "symbol": sym}
    mkt = "ca" if sym.endswith((".TO", ".V", ".CN")) else "us"
    uni, stale = screener.universe(mkt, "stocks")
    rows = [r for r in uni.get("rows", []) if r.get("k") == "common"]
    by_sym = {r["s"].upper(): r for r in rows}

    target_raw = by_sym.get(sym)
    # Cross-check US universe if not found in primary market
    if not target_raw and mkt == "ca":
        uni_us, _ = screener.universe("us", "stocks")
        for r in uni_us.get("rows", []):
            if r["s"].upper() == sym:
                target_raw = r
                rows = [x for x in uni_us.get("rows", []) if x.get("k") == "common"]
                by_sym = {x["s"].upper(): x for x in rows}
                mkt = "us"
                break

    if not target_raw:
        return {"available": False, "symbol": sym, "reason": f"{sym} was not found in the stock screener universe."}

    other_mkt = "ca" if mkt == "us" else "us"
    ccy_of = {sym: screener.MARKETS[mkt]["currency"]}
    custom_syms = [s.strip().upper() for s in peers.split(",") if s.strip()] if peers else []
    if custom_syms:
        # Allow cross-market peer additions too
        other_uni, _ = screener.universe(other_mkt, "stocks")
        other_by = {r["s"].upper(): r for r in other_uni.get("rows", []) if r.get("k") == "common"}
        peer_raws = []
        for s in custom_syms:
            if s == sym:
                continue
            if s in by_sym:
                peer_raws.append(by_sym[s])
                ccy_of[s] = screener.MARKETS[mkt]["currency"]
            elif s in other_by:
                peer_raws.append(other_by[s])
                ccy_of[s] = screener.MARKETS[other_mkt]["currency"]
        peer_raws = peer_raws[:15]
    else:
        t_v = target_raw.get("v", {})
        ind, sec_name, t_mcap = target_raw.get("ind"), target_raw.get("sec"), _f(t_v.get("marketCap")) or 1.0
        same_ind = [r for r in rows if r["s"].upper() != sym and r.get("ind") == ind and r.get("v", {}).get("marketCap")]
        if len(same_ind) < 4 and sec_name:
            same_ind = [r for r in rows if r["s"].upper() != sym and r.get("sec") == sec_name and r.get("v", {}).get("marketCap")]
        same_ind.sort(key=lambda r: abs(math.log10(max(r["v"]["marketCap"], 1e6)) - math.log10(max(t_mcap, 1e6))))
        peer_raws = same_ind[:10]
        for p in peer_raws:
            ccy_of[p["s"].upper()] = screener.MARKETS[mkt]["currency"]

    raws = [target_raw] + peer_raws
    with ThreadPoolExecutor(6) as pool:
        ntms = list(pool.map(lambda r: ntm_estimates(r["s"].upper(), ccy_of[r["s"].upper()]), raws))
    built = [_comps_row(r, n, ccy_of[r["s"].upper()]) for r, n in zip(raws, ntms)]
    target, peer_rows = built[0], built[1:]

    stats = {k: comps_stats([p[k] for p in peer_rows]) for k in MULTS}
    median = {k: stats[k]["median"] for k in MULTS}
    mean = {k: stats[k]["mean"] for k in MULTS}
    for k in OP_KEYS:
        st = comps_stats([p.get(k) for p in peer_rows])
        median[k], mean[k] = st["median"], st["mean"]
    grid = {k: {s: implied_price(target, k, stats[k][s]) for s in STAT_KEYS} for k in MULTS}
    implied = {k: grid[k]["median"] for k in MULTS if grid[k]["median"] is not None}

    return {
        "available": True,
        "stale": stale,
        "market": mkt,
        "currency": screener.MARKETS[mkt]["currency"],
        "target": target,
        "peers": peer_rows,
        "stats": stats,
        "median": median,
        "mean": mean,
        "impliedGrid": grid,
        "implied": implied,
        "ntmNote": "NTM = consensus blended by fiscal-year timing (Yahoo). NTM EBITDA derived as NTM revenue × LTM EBITDA margin.",
    }


def _street(sym: str) -> dict:
    """52-week range and analyst price targets (Yahoo), for the workbook's football field."""
    info = yf.Ticker(sym).info or {}
    out = {k: _f(info.get(src)) for k, src in (("lo52", "fiftyTwoWeekLow"), ("hi52", "fiftyTwoWeekHigh"),
                                                ("tLow", "targetLowPrice"), ("tMean", "targetMeanPrice"),
                                                ("tHigh", "targetHighPrice"), ("analysts", "numberOfAnalystOpinions"))}
    return {k: v for k, v in out.items() if v}


def _workbook(a: Assumptions) -> bytes:
    from xlsx_model import build_workbook
    sym = _sym(a.symbol)
    fin, _ = saved(f"dcf-fin-{sym}", 12 * 3600, lambda: build_financials(sym))
    if not fin.get("equity"):
        raise HTTPException(400, "Financials & DCF export is for stocks only.")
    sec_data = sec(sym)
    try:
        comps_data = comps(sym, peers=a.peers)
    except Exception:
        comps_data = None
    try:
        street, _ = saved(f"dcf-street-{sym}", 3600, lambda: _street(sym))
    except Exception:
        street = {}
    return build_workbook({**fin, "street": street}, sec_data, a.model_dump(), comps_data=comps_data)


@router.post("/export")
def export(a: Assumptions):
    data = _workbook(a)
    name = f"{_sym(a.symbol)}_Model_{date.today().isoformat()}.xlsx"
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
