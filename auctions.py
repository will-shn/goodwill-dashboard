"""US Treasury Auctions & Supply Monitor.

Sources (100% free, no API key):
  - TreasuryDirect TA_WS API (upcoming & recent competitive auction results)
  - Screener / FiscalData MSPD priced UST universe (maturity wall & WAM)
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import math
import statistics

import requests
from fastapi import APIRouter

from cache import saved

router = APIRouter(prefix="/api/auctions")
UA = {"User-Agent": "Mozilla/5.0 (T-Will)"}
TA_UPCOMING = "https://www.treasurydirect.gov/TA_WS/securities/upcoming"
TA_AUCTIONED = "https://www.treasurydirect.gov/TA_WS/securities/auctioned"
TA_SEARCH = "https://www.treasurydirect.gov/TA_WS/securities/search"


def _f(x):
    try:
        v = float(x)
        return v if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def _grade(z: float | None) -> str:
    if z is None:
        return "C"
    if z >= 0.85:
        return "A"
    if z >= 0.25:
        return "B"
    if z >= -0.35:
        return "C"
    if z >= -0.95:
        return "D"
    return "F"


def _fetch_upcoming() -> list[dict]:
    try:
        r = requests.get(TA_UPCOMING, params={"format": "json"}, headers=UA, timeout=20)
        r.raise_for_status()
        out = []
        for a in r.json():
            out.append({
                "cusip": a.get("cusip") or "",
                "securityType": a.get("securityType") or "",
                "securityTerm": a.get("securityTerm") or "",
                "announcementDate": (a.get("announcementDate") or "")[:10],
                "auctionDate": (a.get("recordDate") or a.get("issueDate") or "")[:10],
                "issueDate": (a.get("issueDate") or "")[:10],
                "offeringAmount": _f(a.get("offeringAmount")),
                "reopening": a.get("reopening") == "Yes",
            })
        out.sort(key=lambda x: x["auctionDate"] or "9999")
        return out[:25]
    except Exception:
        return []


def _fetch_recent() -> list[dict]:
    start = (date.today() - timedelta(days=365)).isoformat()
    rows = []
    try:
        r = requests.get(
            TA_SEARCH,
            params={"format": "json", "dateFieldName": "issueDate", "startDate": start, "endDate": date.today().isoformat()},
            headers=UA,
            timeout=30,
        )
        r.raise_for_status()
        rows = r.json()
    except Exception:
        try:
            r = requests.get(TA_AUCTIONED, params={"format": "json"}, headers=UA, timeout=25)
            r.raise_for_status()
            rows = r.json()
        except Exception:
            rows = []

    parsed = []
    for a in rows:
        btc = _f(a.get("bidToCoverRatio"))
        if btc is None:
            continue
        ind = _f(a.get("indirectBiddersCompetitiveParAwarded")) or _f(a.get("indirectBidderAccepted")) or 0.0
        dir_b = _f(a.get("directBiddersCompetitiveParAwarded")) or _f(a.get("directBidderAccepted")) or 0.0
        dlr = _f(a.get("primaryDealersCompetitiveParAwarded")) or _f(a.get("primaryDealerAccepted")) or 0.0
        comp = _f(a.get("competitiveAccepted")) or (ind + dir_b + dlr)
        if not comp or comp <= 0:
            continue
        hy = _f(a.get("highYield")) or _f(a.get("investmentRate")) or _f(a.get("highInvestmentRate")) or _f(a.get("highRate")) or _f(a.get("highDiscountRate"))
        auc_dt = (a.get("recordDate") or a.get("competitiveAuctionCloseDate") or a.get("issueDate") or "")[:10]
        parsed.append({
            "cusip": a.get("cusip") or "",
            "securityType": a.get("securityType") or a.get("type") or "",
            "securityTerm": a.get("securityTerm") or "",
            "auctionDate": auc_dt,
            "issueDate": (a.get("issueDate") or "")[:10],
            "offeringAmount": _f(a.get("totalAccepted")) or _f(a.get("offeringAmount")) or comp,
            "highYield": round(hy, 3) if hy is not None else None,
            "bidToCover": round(btc, 2),
            "indirectPct": round(ind / comp * 100.0, 1),
            "directPct": round(dir_b / comp * 100.0, 1),
            "dealerPct": round(dlr / comp * 100.0, 1),
            "reopening": a.get("reopening") == "Yes",
        })

    # Sort oldest first per term to compute yield change vs prior & z-score grade
    by_term: dict[str, list[dict]] = {}
    for p in sorted(parsed, key=lambda x: x["auctionDate"]):
        key = f"{p['securityType']}:{p['securityTerm']}"
        by_term.setdefault(key, []).append(p)

    for key, grp in by_term.items():
        for i, item in enumerate(grp):
            if i > 0 and item["highYield"] is not None and grp[i - 1]["highYield"] is not None:
                item["yieldChgBp"] = round((item["highYield"] - grp[i - 1]["highYield"]) * 100.0, 1)
            else:
                item["yieldChgBp"] = None
            hist = grp[max(0, i - 12):i]
            if len(hist) >= 3:
                def _z(val, arr):
                    sd = statistics.pstdev(arr)
                    return (val - statistics.mean(arr)) / sd if sd > 1e-6 else 0.0
                zb = _z(item["bidToCover"], [h["bidToCover"] for h in hist])
                zi = _z(item["indirectPct"], [h["indirectPct"] for h in hist])
                zd = _z(item["dealerPct"], [h["dealerPct"] for h in hist])
                item["grade"] = _grade(0.4 * zb + 0.4 * zi - 0.2 * zd)
            else:
                item["grade"] = "B" if item["bidToCover"] >= 2.5 else "C"

    parsed.sort(key=lambda x: x["auctionDate"], reverse=True)
    return parsed


def _supply_wall() -> dict:
    try:
        from screener import universe
        ust, _ = universe("us", "ust")
        rows = ust.get("rows", [])
    except Exception:
        rows = []

    tot_out = 0.0
    w_yr = 0.0
    by_type: dict[str, float] = {}
    by_year: dict[str, float] = {}
    buckets = {"<1Y": 0.0, "1-3Y": 0.0, "3-5Y": 0.0, "5-10Y": 0.0, "10-20Y": 0.0, "20Y+": 0.0}

    for r in rows:
        v = r.get("v", {})
        out = v.get("outstanding")
        yr = v.get("years")
        mat_ms = v.get("maturity")
        if not out or out <= 0 or yr is None:
            continue
        tot_out += out
        w_yr += out * yr
        sec = r.get("sec", "Other")
        by_type[sec] = by_type.get(sec, 0.0) + out

        if mat_ms:
            y_str = str(datetime.fromtimestamp(mat_ms / 1000).year)
            lbl = y_str if int(y_str) < 2036 else "2036+"
            by_year[lbl] = by_year.get(lbl, 0.0) + out

        if yr < 1:
            buckets["<1Y"] += out
        elif yr < 3:
            buckets["1-3Y"] += out
        elif yr < 5:
            buckets["3-5Y"] += out
        elif yr < 10:
            buckets["5-10Y"] += out
        elif yr < 20:
            buckets["10-20Y"] += out
        else:
            buckets["20Y+"] += out

    wam = round(w_yr / tot_out, 2) if tot_out > 0 else None
    bill_share = round(by_type.get("Bill", 0.0) / tot_out * 100.0, 1) if tot_out > 0 else None
    return {
        "totalTrillions": round(tot_out / 1e12, 2) if tot_out > 0 else None,
        "wamYears": wam,
        "billSharePct": bill_share,
        "byType": [{"type": k, "trillions": round(v / 1e12, 2), "pct": round(v / tot_out * 100, 1)} for k, v in sorted(by_type.items(), key=lambda x: -x[1])] if tot_out > 0 else [],
        "byYear": [{"year": k, "billions": round(v / 1e9, 1)} for k, v in sorted(by_year.items())],
        "byBucket": [{"bucket": k, "trillions": round(v / 1e12, 2), "pct": round(v / tot_out * 100, 1) if tot_out > 0 else 0} for k, v in buckets.items()],
    }


def _build_auctions() -> dict:
    with ThreadPoolExecutor(max_workers=3) as pool:
        up_f = pool.submit(_fetch_upcoming)
        rec_f = pool.submit(_fetch_recent)
        sup_f = pool.submit(_supply_wall)
    upcoming = up_f.result()
    recent = rec_f.result()
    supply = sup_f.result()

    # Build term history series for Notes/Bonds/TIPS
    term_hist: dict[str, list[dict]] = {}
    for a in sorted(recent, key=lambda x: x["auctionDate"]):
        if a["securityType"] in ("Note", "Bond", "TIPS"):
            term_hist.setdefault(f"{a['securityTerm']} {a['securityType']}", []).append(a)

    notes_bonds = [a for a in recent if a["securityType"] in ("Note", "Bond", "TIPS")][:12]
    avg_btc = round(sum(a["bidToCover"] for a in notes_bonds) / len(notes_bonds), 2) if notes_bonds else None
    avg_ind = round(sum(a["indirectPct"] for a in notes_bonds) / len(notes_bonds), 1) if notes_bonds else None
    next_nb = next((u for u in upcoming if u["securityType"] in ("Note", "Bond", "TIPS")), upcoming[0] if upcoming else None)

    return {
        "asOf": date.today().isoformat(),
        "summary": {
            "nextAuction": next_nb,
            "avgBidToCover": avg_btc,
            "avgIndirectPct": avg_ind,
            "totalDebtT": supply.get("totalTrillions"),
            "wamYears": supply.get("wamYears"),
            "billSharePct": supply.get("billSharePct"),
        },
        "upcoming": upcoming,
        "recent": recent[:60],
        "termHistory": term_hist,
        "supply": supply,
    }


@router.get("/overview")
def get_auctions_overview():
    data, stale = saved("auctions-overview", 1800, _build_auctions)
    return {**data, "stale": stale}


def prewarm() -> None:
    from cache import warm
    warm("auctions-overview", 1800, _build_auctions)
