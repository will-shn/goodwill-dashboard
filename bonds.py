"""US Treasury securities for the bond screener: every outstanding bill, note, bond, TIPS and FRN.

Prices: TreasuryDirect FedInvest (the Treasury's own end-of-day buy/sell prices for every marketable security, free,
no account), fetched for the latest price date and the one before it, so yields have a one-day change. Issue details
(original term, original issue date, amount outstanding): TreasuryDirect's auction API (TA_WS). Yield to maturity,
duration, convexity and DV01 are computed here from the clean price (street convention, semiannual compounding,
actual/actual accrual; bills as bond-equivalent yield). TIPS yields are real yields; FRNs show their current rate.
"""
from __future__ import annotations

import calendar
import html
import json
import re
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import requests

UA = {"User-Agent": "Mozilla/5.0 (markets-dashboard)"}
FEDINVEST = "https://www.treasurydirect.gov/GA-FI/FedInvest/"
TA_WS = "https://www.treasurydirect.gov/TA_WS/securities/search"
TYPES = {"MARKET BASED BILL": "Bill", "MARKET BASED NOTE": "Note", "MARKET BASED BOND": "Bond", "TIPS": "TIPS",
         "MARKET BASED FRN": "FRN"}

# id -> (label, unit). Units as in screener.py, plus date (epoch ms) and bp (basis points).
FIELDS = {
    "price": ("Price", "price"),
    "ytm": ("Yield to maturity", "pct2"),
    "ytmChange": ("Yield change 1D", "bp"),
    "spreadToCurve": ("Rich / cheap vs curve", "bp"),
    "coupon": ("Coupon", "pct2"),
    "currentYield": ("Current yield", "pct2"),
    "years": ("Years to maturity", "num"),
    "maturity": ("Maturity", "date"),
    "duration": ("Modified duration", "num"),
    "convexity": ("Convexity", "num"),
    "dv01": ("DV01 per $1M", "int"),
    "accrued": ("Accrued interest", "price"),
    "outstanding": ("Amount outstanding", "money"),
    "issued": ("First issued", "date"),
    "priceChange": ("Price change 1D", "price"),
}


# ---------------------------------------------------------------- prices
def _prices_on(s: requests.Session, day: date | None):
    """FedInvest prices for a date (None: the form's default, the latest price date). Returns (date, rows)."""
    form = s.get(FEDINVEST + "selectSecurityPriceDate", timeout=30)
    form.raise_for_status()
    tok = re.search(r'name="_csrf" value="([^"]+)"', form.text).group(1)
    if day is None:
        day = date.fromisoformat(re.search(r'id="priceDate"[^>]*value="(\d{4}-\d\d-\d\d)"', form.text).group(1))
    r = s.post(FEDINVEST + "selectSecurityPriceDate", data={"priceDate": day.isoformat(), "_csrf": tok, "submit": "Show Prices"},
               timeout=30)
    r.raise_for_status()
    out = []
    for row in re.findall(r"<tr>(.*?)</tr>", r.text, re.S):
        c = [html.unescape(re.sub(r"<[^>]+>", "", x)).strip() for x in re.findall(r"<td[^>]*>(.*?)</td>", row, re.S)]
        if len(c) >= 8 and c[1] in TYPES:
            buy, sell, eod = (float(x or 0) for x in c[5:8])
            px = eod or ((buy + sell) / 2 if buy and sell else buy or sell)
            if px:
                out.append({"cusip": c[0], "type": TYPES[c[1]], "rate": float(c[2].rstrip("%") or 0),
                            "mat": datetime.strptime(c[3], "%m/%d/%Y").date(), "price": px})
    return day, out


def _auctions():
    """Issue details per CUSIP from every auction of a security still outstanding."""
    r = requests.get(TA_WS, params={"format": "json", "dateFieldName": "maturityDate",
                                    "startDate": (date.today() - timedelta(days=7)).isoformat(), "endDate": "2100-12-31"},
                     headers=UA, timeout=60)
    r.raise_for_status()
    info = {}
    for a in sorted(r.json(), key=lambda a: a.get("issueDate") or ""):
        i = info.setdefault(a["cusip"], {})
        if a.get("reopening") != "Yes" and "term" not in i:  # the first auction names the original term
            i["term"] = a.get("securityTerm") or ""
        i["issued"] = a.get("originalIssueDate") or i.get("issued") or a.get("issueDate")
        if a.get("currentlyOutstanding"):
            i["outstanding"] = float(a["currentlyOutstanding"])
        i.setdefault("term", a.get("securityTerm") or "")
        i["cmb"] = a.get("cashManagementBill") == "Yes"
    return info


MSPD = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service/v1/debt/mspd/mspd_table_3_market"


def _outstanding() -> dict[str, float]:
    """Amount outstanding by CUSIP from the latest Monthly Statement of the Public Debt (fiscaldata, $ millions)."""
    last = requests.get(MSPD, params={"sort": "-record_date", "page[size]": 1}, headers=UA, timeout=60).json()["data"][0]["record_date"]
    r = requests.get(MSPD, params={"filter": f"record_date:eq:{last}", "page[size]": 5000}, headers=UA, timeout=60)
    r.raise_for_status()
    out = {}
    for x in r.json()["data"]:
        try:  # the first line of each security carries its total; reopenings show "null", tiny amounts "*"
            amt = float(x.get("outstanding_amt"))
        except (TypeError, ValueError):
            continue
        out[x["security_class2_desc"]] = max(out.get(x["security_class2_desc"], 0), amt * 1e6)
    return out


# ---------------------------------------------------------------- yield maths
def _add_months(d: date, n: int, eom: bool) -> date:
    y, m = divmod(d.month - 1 + n, 12)
    y, m = d.year + y, m + 1
    last = calendar.monthrange(y, m)[1]
    return date(y, m, last if eom else min(d.day, last))


def _coupon(clean: float, cpn: float, settle: date, mat: date):
    """Semiannual coupon security: (ytm %, accrued, modified duration, convexity, dirty price)."""
    eom = mat.day == calendar.monthrange(mat.year, mat.month)[1]
    nexts, k = [], 0
    while True:
        cd = _add_months(mat, -6 * k, eom)
        if cd <= settle:
            prev = cd
            break
        nexts.append(cd)
        k += 1
    nexts.reverse()
    c = cpn / 2
    period = (nexts[0] - prev).days
    w = (nexts[0] - settle).days / period
    accrued = c * (settle - prev).days / period
    dirty = clean + accrued
    flows = [(w + i, c + (100 if i == len(nexts) - 1 else 0)) for i in range(len(nexts))]
    pv = lambda y: sum(f / (1 + y / 2) ** t for t, f in flows)  # noqa: E731
    lo, hi = -0.2, 1.0
    for _ in range(100):  # bisection: pv falls as yield rises
        mid = (lo + hi) / 2
        if pv(mid) > dirty:
            lo = mid
        else:
            hi = mid
    y = (lo + hi) / 2
    r = 1 + y / 2
    mac = sum(t * f / r ** t for t, f in flows) / dirty / 2
    conv = sum(t * (t + 1) * f / r ** (t + 2) for t, f in flows) / dirty / 4
    return y * 100, accrued, mac / r, conv, dirty


def _bill(price: float, settle: date, mat: date):
    """Bill: bond-equivalent yield (the Treasury's investment rate formula), simple-interest duration."""
    days = (mat - settle).days
    if days <= 0:
        return None, None, None
    t = days / 365
    if days <= 182:
        y = (100 - price) / price / t
    else:
        a = t / 2 - 0.25
        y = (-t + 2 * (t * t / 4 - a * (1 - 100 / price)) ** 0.5) / (2 * a)
    return y * 100, t / (1 + y * t), 2 * t * t / (1 + y * t) ** 2


def _measures(p: dict, settle: date) -> dict:
    mat, px, cpn = p["mat"], p["price"], p["rate"]
    v = {"price": px, "coupon": cpn if p["type"] != "Bill" else None, "years": (mat - settle).days / 365.25}
    if p["type"] == "Bill":
        v["ytm"], v["duration"], v["convexity"] = _bill(px, settle, mat)
        v["accrued"], dirty = 0.0, px
    elif p["type"] == "FRN":  # floats weekly off the 13-week bill: price stays near par, the rate is the yield
        v["ytm"], v["duration"], v["convexity"], v["accrued"], dirty = cpn, None, None, None, px
    else:
        v["ytm"], v["accrued"], v["duration"], v["convexity"], dirty = _coupon(px, cpn, settle, mat)
    v["currentYield"] = cpn / px * 100 if cpn and px else None
    v["dv01"] = v["duration"] * dirty / 100 * 1e6 * 1e-4 if v.get("duration") is not None else None
    return v


def _name(p: dict) -> str:
    m = p["mat"].strftime("%b %d, %Y")
    return f"Bill · {m}" if p["type"] == "Bill" else f"{p['type']} {p['rate']:.3f}% · {m}"


def build() -> dict:
    s = requests.Session()
    s.headers.update(UA)
    day, rows = _prices_on(s, None)
    prev_rows = []
    for back in range(1, 8):  # the price date before: skip weekends and holidays
        _, prev_rows = _prices_on(s, day - timedelta(days=back))
        if prev_rows:
            break
    prev_day = day - timedelta(days=back)
    if len(rows) < 300:
        raise RuntimeError(f"FedInvest returned only {len(rows)} prices for {day}")
    info = _auctions()
    try:
        amounts = _outstanding()
    except (requests.RequestException, ValueError, KeyError, IndexError):
        amounts = {}
    prev = {p["cusip"]: p for p in prev_rows}
    out = []
    for p in rows:
        if p["mat"] <= day:
            continue
        v = _measures(p, day)
        q = prev.get(p["cusip"])
        if q and q["mat"] > prev_day:
            w = _measures(q, prev_day)
            # under a month to maturity a tick in price swings the yield tens of bp: leave the change out
            if v.get("ytm") is not None and w.get("ytm") is not None and (p["mat"] - day).days >= 30:
                v["ytmChange"] = (v["ytm"] - w["ytm"]) * 100
            v["priceChange"] = v["price"] - w["price"]
        i = info.get(p["cusip"], {})
        v["outstanding"] = amounts.get(p["cusip"]) or i.get("outstanding") or None  # 0: not reported yet
        v["maturity"] = datetime(p["mat"].year, p["mat"].month, p["mat"].day, tzinfo=timezone.utc).timestamp() * 1000
        iss = i.get("issued")
        v["issued"] = datetime.fromisoformat(iss[:10]).replace(tzinfo=timezone.utc).timestamp() * 1000 if iss else None
        term = re.sub(r"\s+", " ", i.get("term") or "")
        if i.get("cmb"):
            term = "Cash management bill"
        out.append({"s": p["cusip"], "n": _name(p), "sec": p["type"], "ind": term, "fam": "", "ex": "", "k": "common",
                    "v": v, "_iss": iss or ""})
    # on the run: the most recently first-issued security of each type and original term, if that term is still
    # auctioned (first issued within 13 months; the 20-year TIPS, last sold in 2009, has none)
    newest, cutoff = {}, (day - timedelta(days=400)).isoformat()
    for r in out:
        key = (r["sec"], r["ind"])
        if r["ind"] and r["_iss"] >= cutoff and r["_iss"] > newest.get(key, ""):
            newest[key] = r["_iss"]
    for r in out:
        r["fam"] = "On the run" if r["ind"] and r["ind"] != "Cash management bill" and r["_iss"] == newest.get((r["sec"], r["ind"])) else "Off the run"
        del r["_iss"]
    fit_par_curve(out)
    return {"market": "us", "asOf": datetime.now(timezone.utc).isoformat(), "priceDate": day.isoformat(),
            "prevDate": prev_day.isoformat(), "rows": out}


def fit_par_curve(rows: list[dict]) -> None:
    """Compute spreadToCurve (bps) for nominal Bills/Notes/Bonds against on-the-run / bucket median curve."""
    pts_by_bucket: dict[float, list[float]] = {}
    for r in rows:
        if r["sec"] not in ("Bill", "Note", "Bond"):
            continue
        yr, ytm = r["v"].get("years"), r["v"].get("ytm")
        if yr is None or ytm is None:
            continue
        if r["fam"] == "On the run":
            pts_by_bucket.setdefault(round(yr, 2), []).append(ytm)
    if len(pts_by_bucket) < 3:
        for r in rows:
            if r["sec"] in ("Bill", "Note", "Bond") and r["v"].get("years") is not None and r["v"].get("ytm") is not None:
                pts_by_bucket.setdefault(round(r["v"]["years"] * 2) / 2, []).append(r["v"]["ytm"])
    curve = sorted((yr, sum(ys) / len(ys)) for yr, ys in pts_by_bucket.items())
    if len(curve) < 2:
        return
    for r in rows:
        if r["sec"] not in ("Bill", "Note", "Bond"):
            continue
        yr, ytm = r["v"].get("years"), r["v"].get("ytm")
        if yr is None or ytm is None:
            continue
        if yr <= curve[0][0]:
            fit = curve[0][1]
        elif yr >= curve[-1][0]:
            fit = curve[-1][1]
        else:
            fit = curve[-1][1]
            for (x0, y0), (x1, y1) in zip(curve, curve[1:]):
                if x0 <= yr <= x1:
                    fit = y0 if x1 == x0 else y0 + (yr - x0) / (x1 - x0) * (y1 - y0)
                    break
        r["v"]["spreadToCurve"] = round((ytm - fit) * 100.0, 1)


# ---------------------------------------------------------------- one security (the bond page)
def auctions_for(cusip: str) -> list[dict]:
    """Every auction of one security (the original issue and its reopenings), oldest first, from TreasuryDirect."""
    r = requests.get(TA_WS, params={"cusip": cusip, "format": "json"}, headers=UA, timeout=30)
    r.raise_for_status()
    return sorted(r.json(), key=lambda a: a.get("issueDate") or "")


def _num(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def _day(x):
    return (x or "")[:10] or None


def _schedule(cpn: float, settle: date, mat: date):
    """Remaining semiannual coupon dates: ([(date, coupon, principal, periods from settle)], previous coupon date)."""
    eom = mat.day == calendar.monthrange(mat.year, mat.month)[1]
    nexts, k = [], 0
    while True:
        cd = _add_months(mat, -6 * k, eom)
        if cd <= settle:
            prev = cd
            break
        nexts.append(cd)
        k += 1
    nexts.reverse()
    w = (nexts[0] - settle).days / (nexts[0] - prev).days
    return [(d, cpn / 2, 100.0 if i == len(nexts) - 1 else 0.0, w + i) for i, d in enumerate(nexts)], prev


def _price_at(kind: str, y: float, flows, accrued: float, days: int) -> float:
    """Clean price per 100 at yield y (decimal): street convention for coupons, the bond-equivalent formula for bills."""
    if kind == "Bill":
        t = days / 365
        return 100 / (1 + t * y) if days <= 182 else 100 / (1 + t * y + (t / 2 - 0.25) * y * y)
    return sum((c + p) / (1 + y / 2) ** t for _, c, p, t in flows) - accrued


def detail(cusip: str, uni: dict, auctions: list[dict]) -> dict:
    row = next((r for r in uni["rows"] if r["s"] == cusip), None)
    if row is None:
        raise KeyError(cusip)
    v, kind = row["v"], row["sec"]
    settle = date.fromisoformat(uni["priceDate"])
    mat = datetime.fromtimestamp(v["maturity"] / 1000, timezone.utc).date()
    days = (mat - settle).days
    out = {"cusip": cusip, "name": row["n"], "type": kind, "term": row["ind"], "status": row["fam"], "v": v,
           "priceDate": uni["priceDate"], "prevDate": uni.get("prevDate"), "maturityDate": mat.isoformat()}

    # cash flows, scenarios and the price/yield curve (fixed-rate securities only)
    flows, prev = [], None
    if kind in ("Note", "Bond", "TIPS") and v.get("coupon") is not None and v.get("ytm") is not None:
        flows, prev = _schedule(v["coupon"], settle, mat)
    elif kind == "Bill":
        flows = [(mat, 0.0, 100.0, None)]
    if flows and v.get("ytm") is not None:
        y0, acc = v["ytm"] / 100, v.get("accrued") or 0.0
        p0 = _price_at(kind, y0, flows, acc, days)
        disc = (lambda t: 1 / (1 + y0 / 2) ** t) if kind != "Bill" else (lambda t: p0 / 100)
        out["flows"] = [{"date": d.isoformat(), "coupon": c, "principal": p,
                         "pv": (c + p) * disc(t if t is not None else 0)} for d, c, p, t in flows]
        out["nextCoupon"] = flows[0][0].isoformat() if kind != "Bill" else None
        out["lastCoupon"] = prev.isoformat() if prev else None
        out["dirty"] = v["price"] + acc
        out["scenarios"] = [{"bp": bp, "ytm": v["ytm"] + bp / 100, "price": _price_at(kind, y0 + bp / 1e4, flows, acc, days)}
                            for bp in (-200, -100, -50, -25, -10, 10, 25, 50, 100, 200) if y0 + bp / 1e4 > -0.05]
        lo, hi = max(-0.5, v["ytm"] - 4), v["ytm"] + 4
        out["pyCurve"] = [{"ytm": lo + i * (hi - lo) / 80, "price": _price_at(kind, (lo + i * (hi - lo) / 80) / 100, flows, acc, days)}
                          for i in range(81)]

    # where it sits: the curve of its own kind (nominal, TIPS or FRN)
    group = (lambda r: r["sec"] == "TIPS") if kind == "TIPS" else (lambda r: r["sec"] == "FRN") if kind == "FRN" \
        else (lambda r: r["sec"] in ("Bill", "Note", "Bond"))
    peers = [r for r in uni["rows"] if group(r) and r["v"].get("ytm") is not None and r["v"].get("years") is not None]
    out["curve"] = [{"s": r["s"], "n": r["n"], "sec": r["sec"], "years": r["v"]["years"], "ytm": r["v"]["ytm"],
                     "otr": r["fam"] == "On the run"} for r in peers]
    near = sorted((r for r in peers if r["s"] != cusip), key=lambda r: abs(r["v"]["years"] - v["years"]))[:8]
    out["nearby"] = [{"s": r["s"], "n": r["n"], "sec": r["sec"], "years": r["v"]["years"], "ytm": r["v"]["ytm"],
                      "ytmChange": r["v"].get("ytmChange"), "price": r["v"]["price"], "coupon": r["v"].get("coupon"),
                      "otr": r["fam"] == "On the run"} for r in sorted(near, key=lambda r: r["v"]["years"])]

    # issue facts and auction history (TreasuryDirect)
    first = next((a for a in auctions if a.get("reopening") != "Yes"), auctions[0] if auctions else {})
    last = auctions[-1] if auctions else {}
    out["issue"] = {k: val for k, val in {
        "series": last.get("series"), "description": last.get("securityDescription"),
        "originalTerm": last.get("originalSecurityTerm") or first.get("securityTerm"),
        "datedDate": _day(last.get("originalDatedDate") or first.get("datedDate")),
        "originalIssueDate": _day(last.get("originalIssueDate") or first.get("issueDate")),
        "frequency": last.get("frequencyOfInterestPayments"),
        "firstInterestPaymentDate": _day(first.get("firstInterestPaymentDate")),
        "strippable": last.get("strippable"), "corpusCusip": last.get("corpusCusip"),
        "callable": last.get("callable"), "cashManagementBill": last.get("cashManagementBill"),
        "refCpiOnDatedDate": _num(last.get("refCpiOnDatedDate")), "spread": _num(first.get("spread")),
        "frnIndex": last.get("floatingRate") == "Yes" and "13-week bill high rate" or None,
        "minimum": _num(last.get("minimumToIssueAmount")),
    }.items() if val not in (None, "")}

    def share(a, k):
        comp = sum(_num(a.get(f"{x}CompetitiveParAwarded")) or 0 for x in ("indirectBidders", "directBidders", "primaryDealers"))
        x = _num(a.get(f"{k}CompetitiveParAwarded"))
        return x / comp * 100 if comp and x is not None else None
    out["auctions"] = [{
        "auctionDate": _day(a.get("auctionDate") or a.get("competitiveAuctionCloseDate")), "issueDate": _day(a.get("issueDate")),
        "term": a.get("securityTerm"), "reopening": a.get("reopening") == "Yes",
        "offering": _num(a.get("offeringAmount")), "accepted": _num(a.get("totalAccepted")) or _num(a.get("grandTotalParAwarded")),
        "lowYield": _num(a.get("lowYield")) or _num(a.get("lowRate")), "medianYield": _num(a.get("medianYield")) or _num(a.get("medianRate")),
        "highYield": _num(a.get("highYield")), "highRate": _num(a.get("investmentRate")), "highDiscount": _num(a.get("highRate")),
        "highMargin": _num(a.get("highDiscountMargin")), "price": _num(a.get("highPrice")) or _num(a.get("pricePer100")),
        "bidToCover": _num(a.get("bidToCoverRatio")), "allottedAtHigh": _num(a.get("allottedAtHighYieldPercentage") or a.get("allottedAtHighRatePercentage")
                                                                           or a.get("allottedAtHighDiscountMarginPercentage")),
        "indirect": share(a, "indirectBidders"), "direct": share(a, "directBidders"), "dealers": share(a, "primaryDealers"),
    } for a in reversed(auctions)]
    return out


# ---------------------------------------------------------------- yield history for one security (Fixed income cards)
# FedInvest serves one table per date with every security in it, so each past date is fetched once and kept on disk
# (cache/fedinvest/YYYY-MM-DD.json, {} for a holiday); any CUSIP's history is then read from those tables. Missing
# dates are fetched in one background thread, newest first, a few a second.
import cache as _cache
HIST_DIR = _cache.DIR / "fedinvest"
HIST_RANGES = {"5D": 7, "1M": 31, "6M": 183, "YTD": None, "1Y": 366}
_tables: dict[str, dict] = {}
_want: set[date] = set()
_hist_lock = threading.Lock()
_hist_thread = None


def _table(d: date):
    k = d.isoformat()
    if k not in _tables:
        f = HIST_DIR / f"{k}.json"
        if not f.exists():
            return None
        try:
            _tables[k] = json.loads(f.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
    return _tables[k]


def _fetch_tables():
    global _hist_thread
    s = requests.Session()
    s.headers.update(UA)
    HIST_DIR.mkdir(parents=True, exist_ok=True)
    fails = 0
    while True:
        with _hist_lock:
            if not _want or fails >= 5:
                _want.clear()
                _hist_thread = None
                return
            d = max(_want)
            _want.discard(d)
        if (HIST_DIR / f"{d.isoformat()}.json").exists():
            continue
        try:
            _, rows = _prices_on(s, d)
        except Exception:  # noqa: BLE001  try again later; stop after repeated failures
            fails += 1
            with _hist_lock:
                _want.add(d)
            time.sleep(3)
            continue
        fails = 0
        table = {r["cusip"]: [r["type"], r["rate"], r["mat"].isoformat(), r["price"]] for r in rows}
        (HIST_DIR / f"{d.isoformat()}.json").write_text(json.dumps(table), encoding="utf-8")
        _tables[d.isoformat()] = table
        time.sleep(0.3)


def history(cusip: str, rng: str, last: date) -> dict:
    """Daily yield (and price) of one security over a range ending at the latest price date."""
    global _hist_thread
    span = HIST_RANGES[rng]
    start = date(last.year, 1, 1) if span is None else last - timedelta(days=span)
    days = [start + timedelta(days=i) for i in range((last - start).days + 1)]
    days = [d for d in days if d.weekday() < 5]
    missing = [d for d in days if _table(d) is None]
    if missing:
        with _hist_lock:
            _want.update(missing)
            if _hist_thread is None:
                _hist_thread = threading.Thread(target=_fetch_tables, daemon=True, name="fedinvest-history")
                _hist_thread.start()
    pts = []
    for d in days:
        t = _table(d)
        r = t.get(cusip) if t else None
        if not r:
            continue
        p = {"cusip": cusip, "type": r[0], "rate": r[1], "mat": date.fromisoformat(r[2]), "price": r[3]}
        if p["mat"] <= d:
            continue
        v = _measures(p, d)
        if v.get("ytm") is not None:
            pts.append({"t": d.isoformat(), "c": round(v["ytm"], 4), "p": round(p["price"], 6)})
    return {"cusip": cusip, "range": rng, "points": pts, "loading": len(missing), "days": len(days)}


def ladder(items: list[dict], uni: dict) -> dict:
    """Compute portfolio metrics and merged cash flows for a ladder of US Treasuries ({cusip, face})."""
    by_cusip = {r["s"]: r for r in uni.get("rows", [])}
    total_face = 0.0
    total_mkt = 0.0
    w_ytm_num = 0.0
    w_dur = 0.0
    w_conv = 0.0
    total_dv01 = 0.0
    annual_income = 0.0
    cf_by_date: dict[str, dict] = {}
    legs = []

    for it in items:
        cusip = str(it.get("cusip", "")).strip().upper()
        face = float(it.get("face", 0) or 0)
        if face <= 0 or cusip not in by_cusip:
            continue
        d = detail(cusip, uni, [])
        v = d["v"]
        dirty = d.get("dirty") or (v["price"] + (v.get("accrued") or 0.0))
        mkt = face * dirty / 100.0
        dur = v.get("duration") or 0.0
        conv = v.get("convexity") or 0.0
        ytm = v.get("ytm") or 0.0
        dv01 = (v.get("dv01") or 0.0) * (face / 1_000_000.0)
        cpn = v.get("coupon") or 0.0

        total_face += face
        total_mkt += mkt
        w_ytm_num += mkt * dur * ytm if dur > 0 else mkt * ytm
        w_dur += mkt * dur
        w_conv += mkt * conv
        total_dv01 += dv01
        annual_income += face * (cpn / 100.0)

        for f in d.get("flows", []):
            dt = f["date"]
            amt = (f["coupon"] + f["principal"]) * (face / 100.0)
            entry = cf_by_date.setdefault(dt, {"date": dt, "coupon": 0.0, "principal": 0.0, "total": 0.0})
            entry["coupon"] += f["coupon"] * (face / 100.0)
            entry["principal"] += f["principal"] * (face / 100.0)
            entry["total"] += amt

        legs.append({
            "cusip": cusip, "name": d["name"], "type": d["type"], "maturityDate": d["maturityDate"],
            "years": v.get("years"), "face": round(face, 2), "marketValue": round(mkt, 2),
            "ytm": ytm, "coupon": cpn, "duration": dur, "dv01": round(dv01, 2),
        })

    ytm_den = w_dur if w_dur > 0 else total_mkt
    cashflows = [
        {"date": dt, "coupon": round(x["coupon"], 2), "principal": round(x["principal"], 2), "total": round(x["total"], 2)}
        for dt, x in sorted(cf_by_date.items())
    ]
    return {
        "priceDate": uni.get("priceDate"),
        "legs": legs,
        "summary": {
            "count": len(legs),
            "totalFace": round(total_face, 2),
            "totalMarketValue": round(total_mkt, 2),
            "ytm": round(w_ytm_num / ytm_den, 3) if ytm_den else None,
            "duration": round(w_dur / total_mkt, 2) if total_mkt else None,
            "convexity": round(w_conv / total_mkt, 1) if total_mkt else None,
            "dv01": round(total_dv01, 2),
            "annualIncome": round(annual_income, 2),
        },
        "cashflows": cashflows,
    }
