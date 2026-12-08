"""Valuation history: a stock's P/E, EV/EBITDA, EV/Sales, P/S, P/B and FCF yield week by week, against its own average.

Fundamentals are trailing twelve months at each reporting date, and each one only counts from the day it was filed, so
the multiple on any past week is what the market could have seen that week.
- SEC 10-K/10-Q filers: XBRL company facts (free, ~10 years). TTM = the annual figure, or the last four quarters, or
  last fiscal year + this year-to-date − last year's year-to-date (cash flow statements only report year-to-date).
  Share counts are split-adjusted with Yahoo's split history: a figure is on the share basis of the day it was filed.
- Everyone else (TSX, LSE, Europe, Asia, 40-F/20-F filers): Yahoo's annual statements, about four years.
Prices are weekly closes (split-adjusted, not dividend-adjusted) in the listing currency; fundamentals reported in
another currency are converted with the weekly exchange rate.
"""
from __future__ import annotations

import math
import statistics
from bisect import bisect_right
from datetime import date, timedelta

import pandas as pd
import yfinance as yf
from fastapi import APIRouter, HTTPException

from cache import saved

router = APIRouter(prefix="/api/valuation-history")

DUR = {  # TTM flows; the first concept a period has wins, so a company that renamed its revenue line stays one series
    "rev": ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet",
            "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueGoodsNet", "RevenuesNetOfInterestExpense"],
    "ni": ["NetIncomeLoss", "NetIncomeLossAvailableToCommonStockholdersBasic", "ProfitLoss"],
    "oi": ["OperatingIncomeLoss"],
    "da": ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization", "DepreciationAmortizationAndAccretionNet",
           "Depreciation"],
    "cfo": ["NetCashProvidedByUsedInOperatingActivities", "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"],
    "capex": ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"],
}
INST = {  # balance-sheet values on the period end
    "cash": ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents", "Cash"],
    "sti": ["ShortTermInvestments", "MarketableSecuritiesCurrent", "AvailableForSaleSecuritiesDebtSecuritiesCurrent"],
    "ltd": ["LongTermDebt"],
    "ltdNc": ["LongTermDebtNoncurrent", "LongTermDebtAndCapitalLeaseObligations", "ConvertibleNotesPayable",
              "ConvertibleDebtNoncurrent", "LongTermNotesPayable", "SeniorNotes"],
    "ltdCur": ["LongTermDebtCurrent", "LongTermDebtAndCapitalLeaseObligationsCurrent"],
    "cp": ["CommercialPaper"],
    "stb": ["ShortTermBorrowings"],
    "equity": ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"],
}
SHARES = ["WeightedAverageNumberOfDilutedSharesOutstanding", "WeightedAverageNumberOfShareOutstandingBasicAndDiluted",
          "WeightedAverageNumberOfSharesOutstandingBasic"]

# label, kind ("p" = price-based, "ev" = enterprise-value based, "yield" = %), and the level past which a multiple
# is "not meaningful" (earnings near zero), so one freak quarter doesn't wreck the average
MULTIPLES = {
    "pe": ("P/E", "p", 150), "evEbitda": ("EV/EBITDA", "ev", 100), "evSales": ("EV/Sales", "ev", 60),
    "ps": ("P/S", "p", 60), "pb": ("P/B", "p", 60), "fcfYield": ("FCF yield", "yield", None),
}
WINDOWS = {"5y": 5, "10y": 10}
FORMS = ("10-K", "10-Q", "10-KT", "10-QT", "8-K", "40-F", "20-F")  # 40-F/20-F: Canadian and foreign filers on US GAAP
FINANCIALS = {"Financial Services"}  # banks and insurers: debt is raw material, so EV and FCF multiples mean nothing
EV_KINDS = {"evEbitda", "evSales", "fcfYield"}
SUB100 = {"GBp": "GBP", "GBX": "GBP", "ZAc": "ZAR", "ILA": "ILS"}  # quoted in minor units


def _d(s) -> date:
    return date.fromisoformat(str(s)[:10])


def _days(f) -> int:
    return (_d(f["end"]) - _d(f["start"])).days


def _dedupe(facts: list[dict], duration: bool) -> dict:
    """One value per period (the latest filing's, which includes restatements), known from the first filing's date."""
    out = {}
    for f in facts:
        if f.get("val") is None or not f.get("filed") or not f.get("end") or (duration and not f.get("start")):
            continue
        if str(f.get("form", "")).split("/")[0] not in FORMS:
            continue
        k = (f.get("start"), f["end"]) if duration else f["end"]
        cur = out.get(k)
        if cur is None:
            out[k] = {"start": f.get("start"), "end": f["end"], "val": float(f["val"]), "filed": f["filed"], "first": f["filed"]}
        else:
            if f["filed"] >= cur["filed"]:
                cur.update(val=float(f["val"]), filed=f["filed"])
            cur["first"] = min(cur["first"], f["filed"])
    return out


def _merge(units_by_concept: list[list[dict]], duration: bool) -> dict:
    """Concepts in priority order: a period takes the first concept that reports it."""
    merged = {}
    for facts in reversed(units_by_concept):
        merged.update(_dedupe(facts, duration))
    return merged


def ttm(facts: dict, end: str) -> float | None:
    """Trailing twelve months ending on `end` from {(start, end): fact} duration facts."""
    e = _d(end)
    by_end = {}
    for (s, en), f in facts.items():
        by_end.setdefault(en, []).append(f)
    here = by_end.get(end, [])
    for f in here:  # an annual figure
        if 350 <= _days(f) <= 380:
            return f["val"]
    # four consecutive quarters
    q, cur_end = [], e
    for _ in range(4):
        hit = next((f for f in by_end.get(cur_end.isoformat(), []) if 80 <= _days(f) <= 100), None)
        if hit is None:
            hit = next((f for k, fs in by_end.items() if abs((_d(k) - cur_end).days) <= 3
                        for f in fs if 80 <= _days(f) <= 100), None)
        if hit is None:
            break
        q.append(hit["val"])
        cur_end = _d(hit["start"]) - timedelta(days=1)
    if len(q) == 4:
        return sum(q)
    # last fiscal year + this year-to-date − last year's year-to-date
    for ytd in sorted((f for f in here if 80 <= _days(f) <= 300), key=_days, reverse=True):
        fy_end = _d(ytd["start"]) - timedelta(days=1)
        fy = next((f for f in facts.values() if abs((_d(f["end"]) - fy_end).days) <= 7 and 350 <= _days(f) <= 380), None)
        prev = next((f for f in facts.values() if abs((_d(f["end"]) - (e - timedelta(days=364))).days) <= 10
                     and abs(_days(f) - _days(ytd)) <= 15), None)
        if fy and prev:
            return fy["val"] + ytd["val"] - prev["val"]
    return None


def split_factor(splits: list[tuple[str, float]], after: str) -> float:
    """How many of today's shares one share was worth on `after`: the product of splits since then."""
    out = 1.0
    for d, r in splits:
        if d > after and r and r > 0:
            out *= r
    return out


def sec_periods(facts: dict, splits: list[tuple[str, float]]) -> list[dict]:
    """TTM fundamentals at each reporting date, from SEC company facts (USD), with split-adjusted diluted shares."""
    g = facts.get("us-gaap", {})

    def units(concept, unit="USD"):
        return g.get(concept, {}).get("units", {}).get(unit, [])

    dur = {k: _merge([units(c) for c in cs], True) for k, cs in DUR.items()}
    inst = {k: _merge([units(c) for c in cs], False) for k, cs in INST.items()}
    shares = _merge([units(c, "shares") for c in SHARES], True)
    sh_by_end = {}
    for f in shares.values():  # the shortest period ending that day: the quarter's weighted count, not the year's
        cur = sh_by_end.get(f["end"])
        if cur is None or _days(f) < _days(cur):
            sh_by_end[f["end"]] = f
    ends = sorted({f["end"] for f in dur["rev"].values()} | {f["end"] for f in dur["ni"].values()})
    out, last_sh = [], None
    for end in ends:
        known = [f["first"] for d in (dur["rev"], dur["ni"]) for f in d.values() if f["end"] == end]
        if not known:
            continue
        row = {"end": end, "eff": min(known)}
        for k in DUR:
            row[k] = ttm(dur[k], end)
        for k in INST:
            f = inst[k].get(end)
            row[k] = f["val"] if f else None
        sh = sh_by_end.get(end)
        if sh:
            row["shares"] = sh["val"] * split_factor(splits, sh["filed"])
            last_sh = (end, row["shares"])
        elif out and last_sh and (_d(end) - _d(last_sh[0])).days <= 730:  # a filing without the count: carry it
            row["shares"] = last_sh[1]
        else:
            row["shares"] = None
        out.append(_derive(row))
    return [r for r in out if r["shares"]]


def _derive(r: dict) -> dict:
    """EBITDA, free cash flow, cash and debt from the raw lines."""
    r["ebitda"] = r["oi"] + r["da"] if r.get("oi") is not None and r.get("da") is not None else None
    r["fcf"] = r["cfo"] - abs(r["capex"]) if r.get("cfo") is not None and r.get("capex") is not None else None
    r["cashTotal"] = (r.get("cash") or 0) + (r.get("sti") or 0) if r.get("cash") is not None else None
    if r.get("ltd") is not None:
        debt = r["ltd"]
    elif r.get("ltdNc") is not None or r.get("ltdCur") is not None:
        debt = (r.get("ltdNc") or 0) + (r.get("ltdCur") or 0)
    else:
        debt = None
    if debt is not None or r.get("cp") is not None or r.get("stb") is not None:
        debt = (debt or 0) + (r.get("cp") or 0) + (r.get("stb") or 0)
    r["debt"] = debt
    return r


def _ycol(df: pd.DataFrame, col, *names):
    for n in names:
        if n in df.index:
            v = df.at[n, col]
            if v is not None and not (isinstance(v, float) and math.isnan(v)):
                return float(v)
    return None


def yahoo_periods(t: yf.Ticker, now_shares: float | None) -> list[dict]:
    """Annual TTM rows from Yahoo's statements (~4 years), known 90 days after the year end."""
    inc, bal, cf = t.income_stmt, t.balance_sheet, t.cashflow
    if inc is None or inc.empty:
        return []
    out = []
    for col in inc.columns:
        end = pd.Timestamp(col).date()
        row = {"end": end.isoformat(), "eff": (end + timedelta(days=90)).isoformat(),
               "rev": _ycol(inc, col, "Total Revenue", "Operating Revenue"),
               "ni": _ycol(inc, col, "Net Income Common Stockholders", "Net Income"),
               "ebitda": _ycol(inc, col, "EBITDA", "Normalized EBITDA"),
               "shares": _ycol(inc, col, "Diluted Average Shares", "Basic Average Shares")}
        if bal is not None and col in bal.columns:
            row["cashTotal"] = _ycol(bal, col, "Cash Cash Equivalents And Short Term Investments", "Cash And Cash Equivalents")
            row["debt"] = _ycol(bal, col, "Total Debt")
            row["equity"] = _ycol(bal, col, "Common Stock Equity", "Stockholders Equity")
        if cf is not None and col in cf.columns:
            row["fcf"] = _ycol(cf, col, "Free Cash Flow")
        out.append(row)
    return [r for r in sorted(out, key=lambda r: r["end"]) if r.get("shares") or now_shares]


def fix_share_basis(rows: list[dict], splits: list[tuple[str, float]], now_shares: float | None) -> list[dict]:
    """Yahoo's statement share counts may or may not be split-adjusted: take whichever reading is nearer today's count."""
    for r in rows:
        raw = r.get("shares")
        if not raw:
            r["shares"] = now_shares
            continue
        adj = raw * split_factor(splits, r["end"])
        if now_shares and adj != raw:
            r["shares"] = min((raw, adj), key=lambda v: abs(math.log(v / now_shares)))
    return rows


def _weekly(sym: str, years: int = 11) -> pd.Series:
    h = yf.Ticker(sym).history(period=f"{years}y", interval="1wk", auto_adjust=False)
    if h is None or h.empty:
        return pd.Series(dtype=float)
    s = h["Close"].dropna()
    s.index = [pd.Timestamp(i).date() for i in s.index]
    return s[~pd.Index(s.index).duplicated(keep="last")]


def multiples(prices: pd.Series, periods: list[dict], fx: pd.Series | None = None) -> dict:
    """Week-by-week multiples, each week using the latest fundamentals filed by then."""
    periods = sorted((p for p in periods if p.get("eff")), key=lambda p: p["eff"])
    effs = [p["eff"] for p in periods]
    fx_idx = list(fx.index) if fx is not None and len(fx) else []
    out = {"dates": [], **{k: [] for k in MULTIPLES}}
    for d, px in prices.items():
        i = bisect_right(effs, d.isoformat()) - 1
        if i < 0 or not px or px != px:
            continue
        p = periods[i]
        rate = 1.0
        if fx_idx:
            j = bisect_right(fx_idx, d) - 1
            rate = float(fx.iloc[max(j, 0)])
        mcap = px * p["shares"]
        nd = ((p.get("debt") or 0) - (p.get("cashTotal") or 0)) * rate
        ev = mcap + nd if p.get("debt") is not None or p.get("cashTotal") is not None else None

        def ratio(num, den, cap):
            if num is None or den is None or den <= 0:
                return None
            v = num / den
            return round(v, 2) if cap is None or v <= cap else None

        f = lambda k: p[k] * rate if p.get(k) is not None else None  # noqa: E731
        vals = {"pe": ratio(mcap, f("ni"), MULTIPLES["pe"][2]),
                "evEbitda": ratio(ev, f("ebitda"), MULTIPLES["evEbitda"][2]),
                "evSales": ratio(ev, f("rev"), MULTIPLES["evSales"][2]),
                "ps": ratio(mcap, f("rev"), MULTIPLES["ps"][2]),
                "pb": ratio(mcap, f("equity"), MULTIPLES["pb"][2]),
                "fcfYield": round(f("fcf") / mcap * 100, 2) if f("fcf") is not None and mcap > 0 else None}
        out["dates"].append(d.isoformat())
        for k, v in vals.items():
            out[k].append(v)
    return out


def stats(values: list, dates: list[str], years: int, today: date) -> dict | None:
    """Mean, ±1σ, median, and where today's value sits, over the last `years` years."""
    start = (today - timedelta(days=round(365.25 * years))).isoformat()
    xs = [v for v, d in zip(values, dates) if v is not None and d >= start]
    if len(xs) < 12 or values[-1] is None:
        return None
    cur, mean = values[-1], statistics.fmean(xs)
    sd = statistics.pstdev(xs)
    below = sum(1 for x in xs if x < cur)
    return {"n": len(xs), "current": cur, "mean": round(mean, 2), "sd": round(sd, 2), "median": round(statistics.median(xs), 2),
            "lo": round(mean - sd, 2), "hi": round(mean + sd, 2), "min": min(xs), "max": max(xs),
            "pct": round(below / len(xs) * 100), "z": round((cur - mean) / sd, 2) if sd else 0.0,
            "from": next(d for v, d in zip(values, dates) if v is not None and d >= start)}


def implied_price(kind: str, mult: float, cur: float, price: float, mcap_now: float, net_debt_now: float) -> float | None:
    """The share price at which today's fundamentals would trade at `mult` instead of `cur`."""
    if not cur or not mult or not price:
        return None
    if kind == "p":
        return price * mult / cur
    if kind == "yield":
        return price * cur / mult if mult > 0 and cur > 0 else None
    ev_now = mcap_now + net_debt_now  # EV multiple: hold the fundamental and net debt, move the equity
    equity = ev_now * mult / cur - net_debt_now
    return price * equity / mcap_now if mcap_now and equity > 0 else None


def _info(t: yf.Ticker) -> dict:
    try:
        return t.info or {}
    except Exception:
        return {}


def build_fundamentals(sym: str) -> dict:
    """The slow, rarely changing part (filings, splits, currencies), cached for a day."""
    from dcf import _cik, _sec  # SEC client with its rate limit and the ticker → CIK map
    t = yf.Ticker(sym)
    info = _info(t)
    if info.get("quoteType") not in (None, "EQUITY"):
        return {"available": False, "reason": "Valuation history is for stocks."}
    try:
        splits = [(pd.Timestamp(i).date().isoformat(), float(r)) for i, r in t.splits.items()]
    except Exception:
        splits = []
    # shares in units of the quoted line: Yahoo's market cap ÷ price (ADRs, B shares, multi-class companies all
    # work out); its market cap is in pounds while LSE prices are in pence
    px = info.get("currentPrice") or info.get("regularMarketPrice")
    if info.get("marketCap") and px:
        now_shares = info["marketCap"] / (px / (100 if info.get("currency") in SUB100 else 1))
    else:
        now_shares = info.get("impliedSharesOutstanding") or info.get("sharesOutstanding")
    name = info.get("longName") or info.get("shortName") or sym
    hit = None
    try:
        hit = _cik(sym, name)
    except Exception:
        pass
    periods, source, fin_ccy = [], None, None
    if hit:
        try:
            facts = _sec(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{hit[0]:010d}.json", timeout=90).json().get("facts", {})
            periods = sec_periods(facts, splits)
            # usable only if it reaches the last year or so (Berkshire stopped tagging its share count in 2015)
            recent = max((p["end"] for p in periods), default="") >= (date.today() - timedelta(days=400)).isoformat()
            if len(periods) >= 4 and recent:
                source, fin_ccy = "SEC EDGAR 10-K/10-Q filings", "USD"
        except Exception:
            periods = []
    if not source:
        periods = fix_share_basis(yahoo_periods(t, now_shares), splits, now_shares)
        source, fin_ccy = "Yahoo annual statements", info.get("financialCurrency") or info.get("currency")
    if len(periods) < 2:
        return {"available": False, "reason": f"Not enough reported financials for {sym} to build a history."}
    return {"available": True, "source": source, "finCcy": fin_ccy, "name": name, "periods": rebase_shares(periods, now_shares),
            "sector": info.get("sector"), "pxCcy": info.get("currency")}


def rebase_shares(periods: list[dict], now_shares: float | None) -> list[dict]:
    """Put reported share counts in units of the quoted line. A filing counts ordinary or class-A shares; the price may be
    an ADR (TSM: 5 shares), a class-B share (BRK-B: 1/1500 of an A) and so on. A gap of more than 1.5x between the latest
    filing and today's count can't be buybacks, so every period is scaled by it."""
    last = max((p for p in periods if p.get("shares")), key=lambda p: p["eff"], default=None)
    if not last or not now_shares:
        return periods
    k = now_shares / last["shares"]
    if 1 / 1.5 <= k <= 1.5:
        return periods
    return [{**p, "shares": p["shares"] * k if p.get("shares") else None} for p in periods]


def build(sym: str, today: date | None = None) -> dict:
    today = today or date.today()
    fund, stale = saved(f"valhist-{sym}", 24 * 3600, lambda: build_fundamentals(sym))
    if not fund.get("available"):
        return {**fund, "symbol": sym}
    prices = _weekly(sym)
    if prices.empty:
        return {"available": False, "symbol": sym, "reason": "No price history."}
    px_ccy = fund.get("pxCcy") or fund["finCcy"]
    if px_ccy in SUB100:
        prices, px_ccy = prices / 100, SUB100[px_ccy]
    fx = None
    if fund["finCcy"] and px_ccy and fund["finCcy"] != px_ccy:
        fx = _weekly(f"{fund['finCcy']}{px_ccy}=X")
        if fx.empty:
            return {"available": False, "symbol": sym, "reason": f"No {fund['finCcy']}/{px_ccy} exchange rate."}
    m = multiples(prices, fund["periods"], fx)
    if not m["dates"]:
        return {"available": False, "symbol": sym, "reason": "No overlap between prices and filings."}
    last = sorted(fund["periods"], key=lambda p: p["eff"])[-1]
    rate = float(fx.iloc[-1]) if fx is not None else 1.0
    price = float(prices.iloc[-1])
    mcap = price * last["shares"]
    net_debt = ((last.get("debt") or 0) - (last.get("cashTotal") or 0)) * rate
    out = {}
    for k, (label, kind, _cap) in MULTIPLES.items():
        vals = m[k]
        if sum(v is not None for v in vals) < 12 or (fund.get("sector") in FINANCIALS and k in EV_KINDS):
            continue
        st = {w: stats(vals, m["dates"], y, today) for w, y in WINDOWS.items()}
        for s in st.values():
            if s:
                s["impliedAtMean"] = implied_price(kind, s["mean"], s["current"], price, mcap, net_debt)
        out[k] = {"label": label, "kind": kind, "values": vals, "stats": st}
    if not out:
        return {"available": False, "symbol": sym, "reason": "Too few meaningful multiples (losses or missing lines)."}
    return {"available": True, "symbol": sym, "name": fund["name"], "source": fund["source"], "currency": px_ccy,
            "finCcy": fund["finCcy"], "price": round(price, 4), "dates": m["dates"], "multiples": out,
            "lastPeriod": last["end"], "lastFiled": last["eff"], "stale": stale}


def cdr_view(res: dict, sym: str, price: float, ccy: str | None, ratio: float | None = None) -> dict:
    """The US share's history shown for its Canadian depositary receipt (MU.NE: Yahoo has days of CDR prices). The
    multiples are the company's as they are; prices are per CDR, times the CDR/share price ratio (both live when
    given; the history's last weekly close can be a day old)."""
    k = ratio or price / res["price"]
    mult = {key: {**m, "stats": {w: {**s, "impliedAtMean": s["impliedAtMean"] * k if s.get("impliedAtMean") is not None
                                                           else None} if s else s
                                 for w, s in m["stats"].items()}}
            for key, m in res["multiples"].items()}
    return {**res, "symbol": sym, "price": round(price, 4), "currency": ccy or res.get("currency"), "multiples": mult,
            "cdr": {"under": res["symbol"], "ratio": round(k, 6)}}


@router.get("")
def valuation_history(symbol: str):
    sym = (symbol or "").strip().upper()
    if not sym or len(sym) > 20:
        raise HTTPException(400, "symbol required")
    try:
        if sym.endswith(".NE"):
            import server  # the running app (lazy: server imports this module)
            res, q, qu = build(sym[:-3]), server.cquote(sym), server.cquote(sym[:-3])
            if res.get("available") and q.get("price") and res.get("price"):
                live = float(q["price"]) / float(qu["price"]) if qu.get("price") else None
                return cdr_view(res, sym, float(q["price"]), q.get("currency"), live)
            return {**res, "symbol": sym}
        return build(sym)
    except HTTPException:
        raise
    except Exception as e:  # upstream hiccups become a message, not a 500
        return {"available": False, "symbol": sym, "reason": f"Couldn't build the history ({type(e).__name__})."}
