"""13F superinvestor tracker: parse EDGAR 13F-HR information tables, compare a fund's latest quarter with the one
before, and map CUSIPs to tickers with OpenFIGI (keyless: 25 requests a minute, up to 10 jobs a request).

This file so far holds the pure functions (tested in tests/test_research.py); the endpoints come next.
Values are in dollars (13F filings since January 2023 report dollars, not thousands).
"""
from __future__ import annotations

import json
import os
import re
import threading
import time
import xml.etree.ElementTree as ET
from pathlib import Path
from urllib.parse import quote

import requests
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

import cache
import dcf

# Verified on EDGAR 2026-12-07: each filed a 13F-HR for the quarter to 2026-09-30.
# Pershing Square's holdings are reported by Pershing Square Inc. since Q2 2026 (the old manager files 13F-NT).
PRESETS = [
    {"cik": 1067983, "name": "Berkshire Hathaway"},
    {"cik": 2026053, "name": "Pershing Square"},
    {"cik": 1536411, "name": "Duquesne Family Office"},
    {"cik": 1135730, "name": "Coatue Management"},
    {"cik": 1061768, "name": "Baupost Group"},
    {"cik": 1656456, "name": "Appaloosa"},
    {"cik": 1040273, "name": "Third Point"},
    {"cik": 1167483, "name": "Tiger Global"},
    {"cik": 1709323, "name": "Himalaya Capital"},
    {"cik": 1103804, "name": "Viking Global"},
    {"cik": 1061165, "name": "Lone Pine Capital"},
]


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].split(":")[-1]


def _child(el, name: str):
    for c in el.iter():
        if c is not el and _local(c.tag) == name:
            return c
    return None


def _text(el, name: str) -> str:
    c = _child(el, name)
    return (c.text or "").strip() if c is not None else ""


def _int(s: str) -> int:
    try:
        return int(float(s.replace(",", "")))
    except ValueError:
        return 0


def parse_info_table(xml: str) -> list[dict]:
    """Every row of a 13F information table (any namespace prefix)."""
    root = ET.fromstring(xml.encode("utf-8") if isinstance(xml, str) else xml)
    rows = []
    for el in root.iter():
        if _local(el.tag) != "infoTable":
            continue
        pc = _text(el, "putCall")
        rows.append({"name": _text(el, "nameOfIssuer"), "cls": _text(el, "titleOfClass"), "cusip": _text(el, "cusip").upper(),
                     "value": _int(_text(el, "value")), "shares": _int(_text(el, "sshPrnamt")),
                     "type": _text(el, "sshPrnamtType") or "SH", "putCall": pc.capitalize() if pc else None})
    return rows


def _tag(xml: str, name: str) -> str | None:
    m = re.search(rf"<(?:\w+:)?{name}>\s*(.*?)\s*</(?:\w+:)?{name}>", xml, re.S)
    return m.group(1) if m else None


def parse_cover(xml: str) -> dict:
    """Cover page facts of a 13F filing (primary_doc.xml): period, entry and value totals, amendment type, manager."""
    p = _tag(xml, "reportCalendarOrQuarter") or _tag(xml, "periodOfReport") or ""
    m = re.match(r"(\d\d)-(\d\d)-(\d{4})", p)
    amend = (_tag(xml, "isAmendment") or "").lower() == "true"
    mgr = re.search(r"<(?:\w+:)?filingManager>\s*<(?:\w+:)?name>(.*?)</", xml, re.S)
    return {"period": f"{m.group(3)}-{m.group(1)}-{m.group(2)}" if m else p,
            "entries": _int(_tag(xml, "tableEntryTotal") or "0"), "value": _int(_tag(xml, "tableValueTotal") or "0"),
            "amendment": amend, "amendmentType": (_tag(xml, "amendmentType") if amend else None),
            "manager": mgr.group(1).strip() if mgr else ""}


def apply_amendments(base: list[dict], amendments: list[tuple[str, list[dict]]]) -> list[dict]:
    """A RESTATEMENT amendment replaces the rows; NEW HOLDINGS (e.g. positions first kept confidential) adds to them."""
    rows = list(base)
    for kind, extra in amendments:
        rows = list(extra) if (kind or "").upper().startswith("RESTATEMENT") else rows + list(extra)
    return rows


def aggregate(rows: list[dict]) -> dict:
    """One position per CUSIP (rows split by manager or discretion are summed). Put/call rows stay out of the stock
    positions and are totalled by kind; the overall total and entry count match the cover page."""
    pos: dict[str, dict] = {}
    options = {"Put": 0, "Call": 0}
    for r in rows:
        if r.get("putCall"):
            options[r["putCall"]] = options.get(r["putCall"], 0) + r["value"]
            continue
        p = pos.setdefault(r["cusip"], {"cusip": r["cusip"], "name": r["name"], "cls": r["cls"], "type": r["type"], "value": 0, "shares": 0})
        p["value"] += r["value"]
        p["shares"] += r["shares"]
    return {"positions": pos, "entries": len(rows), "total": sum(r["value"] for r in rows),
            "stockTotal": sum(p["value"] for p in pos.values()), "options": options}


def compare(cur: dict, prev: dict) -> list[dict]:
    """Each position this quarter against last: new / added / trimmed / same / exited, with share change and weights
    (weight = share of the fund's stock positions, options excluded). Sorted by value, exited positions last."""
    out = []
    ct, pt = cur["stockTotal"] or 1, prev["stockTotal"] or 1
    for c in set(cur["positions"]) | set(prev["positions"]):
        a, b = cur["positions"].get(c), prev["positions"].get(c)
        ref = a or b
        sh, psh = (a or {}).get("shares", 0), (b or {}).get("shares", 0)
        val, pval = (a or {}).get("value", 0), (b or {}).get("value", 0)
        status = "new" if not b else "exited" if not a else "added" if sh > psh else "trimmed" if sh < psh else "same"
        out.append({"cusip": c, "name": ref["name"], "cls": ref["cls"], "type": ref["type"],
                    "value": val, "shares": sh, "prevValue": pval, "prevShares": psh,
                    "weight": val / ct * 100, "prevWeight": pval / pt * 100,
                    "shareChg": (sh / psh - 1) * 100 if sh and psh else None, "status": status})
    out.sort(key=lambda r: (r["status"] == "exited", -(r["prevValue"] if r["status"] == "exited" else r["value"])))
    return out


def figi_batches(cusips: list[str], size: int = 10) -> list[list[dict]]:
    jobs = [{"idType": "ID_CUSIP", "idValue": c} for c in cusips]
    return [jobs[i:i + size] for i in range(0, len(jobs), size)]


def pick_ticker(data: list[dict]) -> str | None:
    """The US composite listing's ticker from an OpenFIGI answer, in Yahoo form (BRK/B -> BRK-B)."""
    if not data:
        return None
    best = (next((d for d in data if d.get("exchCode") == "US"), None)
            or next((d for d in data if d.get("marketSector") == "Equity"), None) or data[0])
    t = (best.get("ticker") or "").strip()
    return t.replace("/", "-") or None


# ---------- Persistence: tracked funds & permanent CUSIP -> ticker cache

ROOT = Path(__file__).parent
FUNDS_FILE = ROOT / "thirteenf_funds.json"
CUSIP_CACHE_FILE = cache.DIR / "13f-cusip-map.json"

_cusip_lock = threading.Lock()
_cusip_map: dict[str, str] | None = None
_figi_lock = threading.Lock()
_figi_queued: set[str] = set()
_figi_running = False


def load_funds() -> list[dict]:
    try:
        data = json.loads(FUNDS_FILE.read_text(encoding="utf-8"))
        if isinstance(data, list) and data:
            return [{"cik": int(f["cik"]), "name": str(f["name"]).strip()} for f in data if f.get("cik") and f.get("name")]
    except (OSError, ValueError, TypeError, KeyError):
        pass
    return [dict(p) for p in PRESETS]


def save_funds(funds: list[dict]) -> list[dict]:
    out, seen = [], set()
    for f in funds:
        cik = int(f["cik"])
        name = str(f["name"]).strip()
        if cik > 0 and name and cik not in seen:
            seen.add(cik)
            out.append({"cik": cik, "name": name})
    tmp = FUNDS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(out, indent=2), encoding="utf-8")
    os.replace(tmp, FUNDS_FILE)
    return out


def get_cusip_map() -> dict[str, str]:
    global _cusip_map
    with _cusip_lock:
        if _cusip_map is None:
            try:
                _cusip_map = json.loads(CUSIP_CACHE_FILE.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                _cusip_map = {}
        return dict(_cusip_map)


def _save_cusip_updates(updates: dict[str, str]):
    global _cusip_map
    with _cusip_lock:
        if _cusip_map is None:
            _cusip_map = {}
        _cusip_map.update(updates)
        try:
            CUSIP_CACHE_FILE.parent.mkdir(exist_ok=True)
            tmp = CUSIP_CACHE_FILE.with_suffix(".tmp")
            tmp.write_text(json.dumps(_cusip_map), encoding="utf-8")
            os.replace(tmp, CUSIP_CACHE_FILE)
        except OSError:
            pass


def _post_figi(batch: list[dict]) -> list[dict] | None:
    try:
        r = requests.post("https://api.openfigi.com/v3/mapping", json=batch, timeout=15)
        if r.status_code == 429:
            wait = float(r.headers.get("Retry-After") or 10)
            time.sleep(min(wait, 30))
            r = requests.post("https://api.openfigi.com/v3/mapping", json=batch, timeout=15)
        if r.status_code in (400, 413) and len(batch) > 5:
            res = []
            for sub in (batch[:5], batch[5:]):
                part = _post_figi(sub)
                if part is None:
                    return None
                res.extend(part)
                time.sleep(2.5)
            return res
        if r.status_code != 200:
            return None
        return r.json()
    except Exception:
        return None


def _figi_worker():
    global _figi_running
    try:
        while True:
            with _figi_lock:
                cmap = get_cusip_map()
                todo = sorted(c for c in _figi_queued if c and c not in cmap)
                _figi_queued.clear()
                if not todo:
                    _figi_running = False
                    return
            for batch in figi_batches(todo, 10):
                res = _post_figi(batch)
                if res and len(res) == len(batch):
                    updates = {}
                    for job, item in zip(batch, res):
                        cusip = job["idValue"]
                        if "data" in item:
                            updates[cusip] = pick_ticker(item["data"]) or ""
                        elif "warning" in item:
                            updates[cusip] = ""
                    if updates:
                        _save_cusip_updates(updates)
                time.sleep(2.5)  # OpenFIGI keyless limit: 25 req/min
    finally:
        with _figi_lock:
            _figi_running = False


def ensure_cusips_bg(cusips: list[str]):
    global _figi_running
    cmap = get_cusip_map()
    missing = [c for c in cusips if c and c not in cmap]
    if not missing:
        return
    with _figi_lock:
        _figi_queued.update(missing)
        if _figi_running:
            return
        _figi_running = True
    threading.Thread(target=_figi_worker, daemon=True, name="openfigi-13f").start()


# ---------- EDGAR fetching (cached per accession permanently, submissions 6h)

def _submissions(cik: int) -> dict:
    def fetch():
        r = dcf._sec(f"https://data.sec.gov/submissions/CIK{cik:010d}.json", timeout=25)
        r.raise_for_status()
        return r.json()
    return cache.fresh(f"13f-sub-{cik}", 6 * 3600, fetch)


def _find_two_quarters(sub: dict) -> list[list[dict]]:
    recent = (sub.get("filings") or {}).get("recent") or {}
    forms = recent.get("form") or []
    accs = recent.get("accessionNumber") or []
    fdates = recent.get("filingDate") or []
    rdates = recent.get("reportDate") or []
    pdocs = recent.get("primaryDocument") or []
    by_period: dict[str, list[dict]] = {}
    for form, acc, fd, rd, pd in zip(forms, accs, fdates, rdates, pdocs):
        if form not in ("13F-HR", "13F-HR/A") or not rd:
            continue
        by_period.setdefault(rd, []).append({"form": form, "acc": acc, "filingDate": fd, "reportDate": rd, "primaryDoc": pd})
    periods = sorted(by_period.keys(), reverse=True)[:2]
    groups = []
    for p in periods:
        grp = sorted(by_period[p], key=lambda x: (x["filingDate"], x["form"] != "13F-HR", x["acc"]))
        groups.append(grp)
    return groups


def _fetch_filing(cik: int, acc: str, primary_doc: str, filing_date: str) -> dict:
    acc_nodash = acc.replace("-", "")
    disk_file = cache.DIR / f"13f-acc-{cik}-{acc_nodash}.json"
    try:
        return json.loads(disk_file.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        pass

    base_url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_nodash}"
    idx_resp = dcf._sec(f"{base_url}/index.json", timeout=25)
    idx_resp.raise_for_status()
    items = (idx_resp.json().get("directory") or {}).get("item") or []
    names = [it.get("name", "") for it in items if it.get("name")]

    pdoc_name = primary_doc.rsplit("/", 1)[-1] if primary_doc else ""
    cover_name = next((n for n in names if n.lower() == pdoc_name.lower() and n.lower().endswith(".xml")), None)
    if not cover_name:
        cover_name = next((n for n in names if n.lower() == "primary_doc.xml"), None)

    xml_candidates = [
        n for n in names
        if n.lower().endswith(".xml")
        and n != cover_name
        and n.lower() != "filingsummary.xml"
        and not re.match(r"^R\d+\.xml$", n, re.I)
    ]
    xml_candidates.sort(key=lambda n: (0 if "info" in n.lower() else 1, n.lower()))

    cover = {"period": "", "entries": 0, "value": 0, "amendment": False, "amendmentType": None, "manager": ""}
    if cover_name:
        cr = dcf._sec(f"{base_url}/{cover_name}", timeout=25)
        if cr.status_code == 200:
            cover = parse_cover(cr.text)

    rows = []
    for cname in xml_candidates:
        ir = dcf._sec(f"{base_url}/{cname}", timeout=30)
        if ir.status_code == 200 and "infoTable" in ir.text:
            rows = parse_info_table(ir.text)
            if rows:
                break

    out = {"accession": acc, "filingDate": filing_date, "cover": cover, "rows": rows}
    try:
        disk_file.parent.mkdir(exist_ok=True)
        tmp = disk_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(out), encoding="utf-8")
        os.replace(tmp, disk_file)
    except OSError:
        pass
    return out


def _quarter_data(cik: int, group: list[dict]) -> dict:
    filings = [_fetch_filing(cik, f["acc"], f["primaryDoc"], f["filingDate"]) for f in group]
    base_rows = filings[0]["rows"]
    amendments = [(f["cover"].get("amendmentType") or "", f["rows"]) for f in filings[1:]]
    rows = apply_amendments(base_rows, amendments)
    latest = filings[-1]
    return {
        "period": latest["cover"].get("period") or group[-1]["reportDate"],
        "filingDate": latest["filingDate"],
        "cover": latest["cover"],
        "agg": aggregate(rows),
    }


def build_fund(cik: int, name: str | None = None) -> dict:
    sub = _submissions(cik)
    groups = _find_two_quarters(sub)
    if not groups:
        raise HTTPException(404, f"No 13F-HR filings found for CIK {cik}")
    cur = _quarter_data(cik, groups[0])
    prev = _quarter_data(cik, groups[1]) if len(groups) > 1 else {
        "period": None, "filingDate": None,
        "agg": {"positions": {}, "entries": 0, "total": 0, "stockTotal": 0, "options": {}},
    }
    positions = compare(cur["agg"], prev["agg"])
    ensure_cusips_bg([p["cusip"] for p in positions])
    fund_name = name or next((f["name"] for f in load_funds() if f["cik"] == cik), None) or cur["cover"].get("manager") or sub.get("name") or str(cik)
    return {
        "cik": cik,
        "name": fund_name,
        "manager": cur["cover"].get("manager") or sub.get("name") or fund_name,
        "period": cur["period"],
        "prevPeriod": prev["period"],
        "filingDate": cur["filingDate"],
        "prevFilingDate": prev["filingDate"],
        "entries": cur["agg"]["entries"],
        "total": cur["agg"]["total"],
        "stockTotal": cur["agg"]["stockTotal"],
        "prevStockTotal": prev["agg"]["stockTotal"],
        "options": cur["agg"]["options"],
        "positions": positions,
        "cover": cur["cover"],
    }


def _with_tickers(fund_data: dict) -> dict:
    cmap = get_cusip_map()
    positions = []
    pending = False
    for p in fund_data.get("positions", []):
        c = p["cusip"]
        if c not in cmap:
            pending = True
        t = cmap.get(c) or None
        positions.append({**p, "ticker": t})
    if pending:
        ensure_cusips_bg([p["cusip"] for p in fund_data.get("positions", []) if p["cusip"] not in cmap])
    out = dict(fund_data)
    out["positions"] = positions
    out["mappingPending"] = pending
    return out


# ---------- Endpoints

router = APIRouter(prefix="/api/13f", tags=["13f"])


class FundsPayload(BaseModel):
    funds: list[dict]


@router.get("/funds")
def api_funds():
    funds = load_funds()
    out = []
    for f in funds:
        cik = f["cik"]
        hit = cache._get(f"13f-fund-{cik}")
        if hit:
            d = _with_tickers(hit[1])
            top = [
                {"cusip": p["cusip"], "ticker": p["ticker"], "name": p["name"], "weight": p["weight"], "status": p["status"]}
                for p in d["positions"][:5] if p["status"] != "exited"
            ]
            out.append({
                "cik": cik, "name": f["name"], "loaded": True, "stale": time.time() - hit[0] >= 6 * 3600,
                "period": d["period"], "filingDate": d["filingDate"],
                "stockTotal": d["stockTotal"], "total": d["total"],
                "positionsCount": sum(1 for p in d["positions"] if p["status"] != "exited"),
                "topHoldings": top,
            })
        else:
            cache.warm(f"13f-fund-{cik}", 6 * 3600, lambda c=cik, n=f["name"]: build_fund(c, n))
            out.append({"cik": cik, "name": f["name"], "loaded": False})
    return {"funds": out}


@router.put("/funds")
def api_put_funds(body: FundsPayload):
    saved_list = save_funds(body.funds)
    return {"funds": saved_list}


@router.get("/fund/{cik}")
def api_fund(cik: int):
    try:
        d, stale = cache.saved(f"13f-fund-{cik}", 6 * 3600, lambda: build_fund(cik))
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(502, f"Failed to load 13F for CIK {cik}: {e}")
    out = _with_tickers(d)
    out["stale"] = stale
    return out


@router.get("/search")
def api_search(q: str = ""):
    q = q.strip()
    if len(q) < 2:
        return {"results": []}
    try:
        r = dcf._sec(f"https://efts.sec.gov/LATEST/search-index?entityName={quote(q)}&forms=13F-HR", timeout=15)
        r.raise_for_status()
        hits = (r.json().get("hits") or {}).get("hits") or []
    except Exception as e:
        raise HTTPException(502, f"EDGAR search failed: {e}")
    results, seen = [], set()
    for h in hits:
        src = h.get("_source") or {}
        ciks = src.get("ciks") or []
        names = src.get("display_names") or []
        if not ciks:
            continue
        try:
            cik = int(ciks[0])
        except (TypeError, ValueError):
            continue
        if cik in seen:
            continue
        seen.add(cik)
        raw_name = names[0] if names else str(cik)
        clean_name = re.sub(r"\s*\(CIK\s+\d+\)\s*$", "", raw_name).strip()
        results.append({"cik": cik, "name": clean_name})
        if len(results) >= 15:
            break
    return {"results": results}


def _match_ticker(pos_ticker: str | None, target: str) -> bool:
    if not pos_ticker:
        return False
    pt = pos_ticker.upper()
    tg = target.upper()
    return pt == tg or pt.replace("-", ".") == tg or pt == tg.replace(".", "-")


@router.get("/holders")
def api_holders(symbol: str):
    sym = symbol.strip().upper()
    funds = load_funds()
    cmap = get_cusip_map()
    holders = []
    pending = 0
    for f in funds:
        cik = f["cik"]
        hit = cache._get(f"13f-fund-{cik}")
        if not hit:
            cache.warm(f"13f-fund-{cik}", 6 * 3600, lambda c=cik, n=f["name"]: build_fund(c, n))
            pending += 1
            continue
        d = hit[1]
        for p in d.get("positions", []):
            t = cmap.get(p["cusip"])
            if _match_ticker(t, sym):
                holders.append({
                    "cik": cik, "name": f["name"],
                    "period": d["period"], "filingDate": d["filingDate"],
                    "shares": p["shares"], "prevShares": p["prevShares"],
                    "value": p["value"], "weight": p["weight"],
                    "shareChg": p["shareChg"], "status": p["status"],
                })
                break
    holders.sort(key=lambda h: (h["status"] == "exited", -h["value"]))
    return {"symbol": sym, "holders": holders, "pending": pending}


@router.get("/overlap")
def api_overlap():
    user_syms: dict[str, dict] = {}
    try:
        hdata = json.loads((ROOT / "holdings.json").read_text(encoding="utf-8"))
        for row in hdata.get("holdings") or []:
            s = (row.get("symbol") or "").strip().upper()
            if s and s != "GOLD" and row.get("type") != "Commodities" and not s.startswith("^"):
                user_syms.setdefault(s, {"symbol": s, "inHoldings": False, "inWatchlist": False})["inHoldings"] = True
    except (OSError, ValueError):
        pass
    try:
        wdata = json.loads((ROOT / "watchlist.json").read_text(encoding="utf-8"))
        for row in wdata.get("items") or []:
            s = (row.get("symbol") or "").strip().upper()
            if s and not s.startswith("^"):
                user_syms.setdefault(s, {"symbol": s, "inHoldings": False, "inWatchlist": False})["inWatchlist"] = True
    except (OSError, ValueError):
        pass

    funds = load_funds()
    cmap = get_cusip_map()
    by_sym: dict[str, dict] = {}
    pending = 0
    for f in funds:
        cik = f["cik"]
        hit = cache._get(f"13f-fund-{cik}")
        if not hit:
            cache.warm(f"13f-fund-{cik}", 6 * 3600, lambda c=cik, n=f["name"]: build_fund(c, n))
            pending += 1
            continue
        d = hit[1]
        for p in d.get("positions", []):
            t = cmap.get(p["cusip"])
            if not t:
                continue
            tu = t.upper()
            match_key = tu if tu in user_syms else next((k for k in user_syms if _match_ticker(tu, k)), None)
            if not match_key:
                continue
            entry = by_sym.setdefault(match_key, {
                "symbol": match_key,
                "name": p["name"],
                "inHoldings": user_syms[match_key]["inHoldings"],
                "inWatchlist": user_syms[match_key]["inWatchlist"],
                "holders": [],
            })
            entry["holders"].append({
                "cik": cik, "name": f["name"], "status": p["status"],
                "weight": p["weight"], "value": p["value"], "shareChg": p["shareChg"],
            })
    items = sorted(by_sym.values(), key=lambda x: (-len(x["holders"]), -sum(h["value"] for h in x["holders"])))
    return {"items": items, "pending": pending}


def prewarm():
    """Gently warm all tracked 13F funds in a single background thread (respects SEC 0.15s spacing)."""
    def run():
        for f in load_funds():
            cik, name = f["cik"], f["name"]
            hit = cache._get(f"13f-fund-{cik}")
            if hit and time.time() - hit[0] < 6 * 3600:
                continue
            try:
                cache.saved(f"13f-fund-{cik}", 6 * 3600, lambda c=cik, n=name: build_fund(c, n))
            except Exception:
                pass
            time.sleep(0.25)
    threading.Thread(target=run, daemon=True, name="prewarm-13f").start()
