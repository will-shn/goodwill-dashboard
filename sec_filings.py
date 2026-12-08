"""SEC EDGAR filings (10-K, 10-Q, 8-K, Proxy, etc.), one-click downloads, Form 4 insider activity, and Next Earnings.

GET /api/sec/overview?symbol=AAPL     Next earnings date & consensus estimates + categorized SEC filings + Form 4 trades
GET /api/sec/download                 Streams a specific SEC EDGAR filing as a ready-to-open downloadable attachment
"""
from __future__ import annotations

import math
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from pathlib import Path
from urllib.parse import urlencode

import pandas as pd
import yfinance as yf
from fastapi import APIRouter, HTTPException
from fastapi.responses import Response

from cache import saved
from dcf import _cik, _sec, _sym

router = APIRouter(prefix="/api/sec")

DOC_RE = re.compile(r"^[A-Za-z0-9._\-]{1,140}$")
ACC_RE = re.compile(r"^[0-9\-]{18,22}$")

# Common 8-K item numbers -> readable descriptions
ITEMS_8K = {
    "1.01": "Material Agreement",
    "1.02": "Agreement Terminated",
    "2.01": "Acquisition / Disposition",
    "2.02": "Earnings Release",
    "2.03": "New Debt / Obligation",
    "2.05": "Restructuring / Exit Costs",
    "2.06": "Material Impairment",
    "3.02": "Unregistered Equity Sales",
    "4.01": "Auditor Change",
    "4.02": "Non-Reliance / Restatement",
    "5.02": "Officer / Director Change",
    "5.03": "Bylaw / Charter Amendment",
    "5.07": "Shareholder Vote Results",
    "7.01": "Reg FD Disclosure",
    "8.01": "Other Material Event",
}

TX_CODES = {
    "P": "Open-Market Buy",
    "S": "Open-Market Sale",
    "M": "Option Exercise",
    "A": "Grant / Award",
    "F": "Tax Withholding",
    "G": "Gift",
    "C": "Conversion",
}


def _clean(x):
    try:
        v = float(x)
    except (TypeError, ValueError):
        return None
    return round(v, 4) if math.isfinite(v) else None


def _next_earnings(sym: str) -> dict:
    """Extract next earnings release date, countdown, EPS/revenue consensus, and last reported EPS surprise."""
    out: dict = {
        "nextDate": None,
        "nextDateEnd": None,
        "daysUntil": None,
        "timing": None,
        "epsAvg": None,
        "epsLow": None,
        "epsHigh": None,
        "revAvg": None,
        "revLow": None,
        "revHigh": None,
        "lastDate": None,
        "lastActualEps": None,
        "lastEstimateEps": None,
        "lastSurprisePct": None,
    }
    today = date.today()
    tk = yf.Ticker(sym)

    # 1) Calendar dict from yfinance (has Earnings Date list + EPS/Revenue High/Low/Average)
    try:
        cal = tk.calendar
        if isinstance(cal, dict):
            edates = cal.get("Earnings Date") or []
            parsed_dates = []
            for d in edates:
                if hasattr(d, "isoformat"):
                    parsed_dates.append(d if isinstance(d, date) and not isinstance(d, datetime) else d.date())
                elif isinstance(d, str):
                    try:
                        parsed_dates.append(date.fromisoformat(d[:10]))
                    except ValueError:
                        pass
            future = [d for d in sorted(parsed_dates) if d >= today]
            if future:
                out["nextDate"] = future[0].isoformat()
                if len(future) > 1 and future[-1] != future[0]:
                    out["nextDateEnd"] = future[-1].isoformat()
                out["daysUntil"] = (future[0] - today).days
            out["epsAvg"] = _clean(cal.get("Earnings Average"))
            out["epsLow"] = _clean(cal.get("Earnings Low"))
            out["epsHigh"] = _clean(cal.get("Earnings High"))
            out["revAvg"] = _clean(cal.get("Revenue Average"))
            out["revLow"] = _clean(cal.get("Revenue Low"))
            out["revHigh"] = _clean(cal.get("Revenue High"))
    except Exception:
        pass

    # 2) Earnings dates table for exact timestamp (BMO/AMC hint) and last reported surprise
    try:
        ed = tk.get_earnings_dates(limit=10)
        if ed is not None and len(ed):
            for idx, row in ed.iterrows():
                ts = pd.Timestamp(idx)
                d_val = ts.tz_localize(None).date() if ts.tzinfo else ts.date()
                est = _clean(row.get("EPS Estimate"))
                act = _clean(row.get("Reported EPS"))
                surp = _clean(row.get("Surprise(%)"))
                if d_val >= today and act is None:
                    # Keep earliest upcoming date if calendar missed it, or enrich timing
                    if out["nextDate"] is None or d_val.isoformat() < out["nextDate"]:
                        out["nextDate"] = d_val.isoformat()
                        out["daysUntil"] = (d_val - today).days
                    if out["epsAvg"] is None and est is not None:
                        out["epsAvg"] = est
                    hr = ts.hour
                    if hr and (hr < 10):
                        out["timing"] = "Pre-market"
                    elif hr >= 16:
                        out["timing"] = "After close"
                elif d_val <= today and act is not None and out["lastDate"] is None:
                    out["lastDate"] = d_val.isoformat()
                    out["lastActualEps"] = act
                    out["lastEstimateEps"] = est
                    out["lastSurprisePct"] = surp
    except Exception:
        pass

    return out


def _form_category(form: str) -> str:
    f = form.upper()
    if f in ("10-K", "10-K/A", "20-F", "20-F/A", "40-F", "40-F/A"):
        return "annual"
    if f in ("10-Q", "10-Q/A"):
        return "quarterly"
    if f in ("8-K", "8-K/A", "6-K", "6-K/A"):
        return "current"
    if f in ("DEF 14A", "DEFA14A", "PRE 14A", "S-1", "S-3", "S-4", "SC 13D", "SC 13D/A", "SC 13G", "SC 13G/A", "13F-HR"):
        return "proxy"
    if f in ("4", "4/A", "3", "5"):
        return "insider"
    return "other"


def _xml_text(el: ET.Element | None, path: str) -> str:
    if el is None:
        return ""
    node = el.find(path)
    return (node.text or "").strip() if node is not None else ""


def _parse_form4(cik: int, acc: str, doc: str, filing_date: str) -> list[dict]:
    """Fetch and parse one Form 4 XML document (cached on disk by accession number)."""
    acc_clean = acc.replace("-", "")
    raw_doc = doc.split("/")[-1]
    if not DOC_RE.match(raw_doc) or not raw_doc.lower().endswith(".xml"):
        return []

    def load_one():
        url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_clean}/{raw_doc}"
        xml_str = _sec(url, timeout=20).text
        # Strip default XML namespaces if any
        xml_str = re.sub(r'\sxmlns="[^"]+"', "", xml_str, count=1)
        root = ET.fromstring(xml_str)

        owner_el = root.find("reportingOwner")
        owner = _xml_text(owner_el, "reportingOwnerId/rptOwnerName")
        # Convert "LAST FIRST" to cleaner title case when all-caps
        if owner.isupper():
            owner = owner.title()
        rel = owner_el.find("reportingOwnerRelationship") if owner_el is not None else None
        title = _xml_text(rel, "officerTitle")
        is_dir = _xml_text(rel, "isDirector") in ("1", "true", "True")
        is_ten = _xml_text(rel, "isTenPercentOwner") in ("1", "true", "True")
        role = title or ("10% Owner" if is_ten else "Director" if is_dir else "Insider")
        plan_10b5 = _xml_text(root, "aff10b5One").lower() in ("1", "true")

        sec_url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_clean}/{doc}"
        trades = []
        for tx in root.findall(".//nonDerivativeTransaction"):
            code = _xml_text(tx, "transactionCoding/transactionCode").upper()
            tx_date = _xml_text(tx, "transactionDate/value") or filing_date
            shares = _clean(_xml_text(tx, "transactionAmounts/transactionShares/value"))
            price = _clean(_xml_text(tx, "transactionAmounts/transactionPricePerShare/value"))
            acq_disp = _xml_text(tx, "transactionAmounts/transactionAcquiredDisposedCode/value").upper()
            after = _clean(_xml_text(tx, "postTransactionAmounts/sharesOwnedFollowingTransaction/value"))
            if not shares:
                continue
            val = round(shares * price, 2) if (shares and price) else None
            trades.append({
                "date": tx_date,
                "filingDate": filing_date,
                "owner": owner or "Insider",
                "role": role[:48],
                "code": code or acq_disp,
                "label": TX_CODES.get(code, "Disposition" if acq_disp == "D" else "Acquisition"),
                "acqDisp": acq_disp,
                "shares": shares,
                "price": price,
                "value": val,
                "sharesAfter": after,
                "plan10b5": plan_10b5,
                "secUrl": sec_url,
            })
        return trades

    try:
        res, _ = saved(f"f4-{acc_clean}", 30 * 86400, load_one)
        return res
    except Exception:
        return []


def _build_overview(sym: str) -> dict:
    tk = yf.Ticker(sym)
    try:
        info = tk.info or {}
    except Exception:
        info = {}
    company_name = info.get("shortName") or info.get("longName") or sym
    earnings = _next_earnings(sym)

    hit = _cik(sym, company_name)
    if not hit:
        return {
            "symbol": sym,
            "name": company_name,
            "secAvailable": False,
            "secReason": f"{company_name} does not file with the US SEC (or files only on SEDAR+ / local exchange).",
            "earnings": earnings,
            "latest": {},
            "filings": [],
            "insiders": {"trades": [], "summary": None},
        }

    cik, sec_title = hit
    sub = _sec(f"https://data.sec.gov/submissions/CIK{cik:010d}.json").json()
    rec = sub.get("filings", {}).get("recent", {})
    forms = rec.get("form", [])
    accs = rec.get("accessionNumber", [])
    f_dates = rec.get("filingDate", [])
    r_dates = rec.get("reportDate", [])
    docs = rec.get("primaryDocument", [])
    descs = rec.get("primaryDocDescription", [])
    items_list = rec.get("items", [])
    sizes = rec.get("size", [])

    filings = []
    latest: dict[str, dict] = {}
    form4_candidates: list[tuple[str, str, str]] = []

    ticker_clean = sym.split(".")[0]
    for i, form in enumerate(forms):
        cat = _form_category(form)
        acc = accs[i] if i < len(accs) else ""
        doc = docs[i] if i < len(docs) else ""
        f_date = f_dates[i] if i < len(f_dates) else ""
        r_date = r_dates[i] if i < len(r_dates) else ""
        if not acc or not doc:
            continue
        acc_clean = acc.replace("-", "")
        raw_doc = doc.split("/")[-1]
        if form == "4" and len(form4_candidates) < 14:
            form4_candidates.append((acc, doc, f_date))

        if cat == "other":
            continue
        # Keep up to 90 non-insider filings + 20 Form 4 rows in the main table
        if cat == "insider" and sum(1 for x in filings if x["category"] == "insider") >= 20:
            continue
        if len(filings) >= 100:
            continue

        raw_items = items_list[i] if i < len(items_list) else []
        if isinstance(raw_items, str):
            raw_items = [x.strip() for x in raw_items.split(",") if x.strip()]
        item_tags = [f"Item {it}: {ITEMS_8K[it]}" if it in ITEMS_8K else f"Item {it}" for it in (raw_items or [])]
        is_earnings_8k = "2.02" in (raw_items or [])

        ext = raw_doc.rsplit(".", 1)[-1].lower() if "." in raw_doc else "htm"
        is_html = ext in ("htm", "html")
        dl_ext = "pdf" if is_html else ext
        dl_name = f"{ticker_clean}_{form.replace(' ', '-').replace('/', '-')}_{r_date or f_date}.{dl_ext}"
        dl_qs = urlencode({"cik": cik, "acc": acc, "doc": raw_doc, "name": dl_name, "fmt": dl_ext})
        sec_url = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_clean}/{doc}"

        entry = {
            "form": form,
            "category": cat,
            "filingDate": f_date,
            "reportDate": r_date or None,
            "description": (descs[i] if i < len(descs) else "") or form,
            "items": item_tags,
            "isEarningsRelease": is_earnings_8k,
            "sizeKb": round((sizes[i] or 0) / 1024) if i < len(sizes) and sizes[i] else None,
            "downloadUrl": f"/api/sec/download?{dl_qs}",
            "secUrl": sec_url,
            "fileName": dl_name,
        }
        filings.append(entry)

        # Populate Featured Latest cards (first hit per bucket since filings are newest-first)
        if cat == "annual" and not form.endswith("/A") and "annual" not in latest:
            latest["annual"] = entry
        elif cat == "quarterly" and not form.endswith("/A") and "quarterly" not in latest:
            latest["quarterly"] = entry
        elif is_earnings_8k and "earnings8k" not in latest:
            latest["earnings8k"] = entry
        elif cat == "current" and "current" not in latest:
            latest["current"] = entry
        elif form == "DEF 14A" and "proxy" not in latest:
            latest["proxy"] = entry

    # Parse recent Form 4 XMLs
    all_trades: list[dict] = []
    for acc, doc, f_date in form4_candidates:
        all_trades.extend(_parse_form4(cik, acc, doc, f_date))
    all_trades.sort(key=lambda t: (t["date"], t["filingDate"]), reverse=True)

    # Compute 180-day open-market buy/sell summary
    cutoff_180 = (date.today() - timedelta(days=180)).isoformat()
    recent_p = [t for t in all_trades if t["code"] == "P" and t["date"] >= cutoff_180]
    recent_s = [t for t in all_trades if t["code"] == "S" and t["date"] >= cutoff_180]
    distinct_buyers = len({t["owner"] for t in recent_p})
    summary = {
        "windowDays": 180,
        "buyCount": len(recent_p),
        "buyValue": round(sum(t["value"] or 0 for t in recent_p), 2),
        "distinctBuyers": distinct_buyers,
        "clusterBuy": distinct_buyers >= 2,
        "sellCount": len(recent_s),
        "sellValue": round(sum(t["value"] or 0 for t in recent_s), 2),
    }

    return {
        "symbol": sym,
        "name": company_name,
        "cik": f"{cik:010d}",
        "secEntity": sec_title,
        "fiscalYearEnd": sub.get("fiscalYearEnd"),
        "secAvailable": True,
        "edgarPage": f"https://www.sec.gov/edgar/browse/?CIK={cik:010d}",
        "earnings": earnings,
        "latest": latest,
        "filings": filings,
        "insiders": {"trades": all_trades[:50], "summary": summary},
    }


@router.get("/overview")
def sec_overview(symbol: str):
    sym = _sym(symbol)
    data, stale = saved(f"sec-ov-{sym}", 6 * 3600, lambda: _build_overview(sym))
    return {**data, "stale": stale}


import cache as _cache
PDF_CACHE_DIR = _cache.DIR / "sec-pdf"
_pdf_q: queue.Queue[tuple[int, str, str]] = queue.Queue()
_pdf_queued: set[str] = set()
_pdf_q_lock = threading.Lock()
_pdf_worker_started = False


def _pdf_cache_path(acc_clean: str, doc: str) -> Path:
    return PDF_CACHE_DIR / f"{acc_clean}_{re.sub(r'[^A-Za-z0-9._-]', '_', doc)}.pdf"


def _used(p: Path) -> Path:
    """Mark a cached PDF as just used: server.py's cache tidy deletes the least recently used ones past a size cap."""
    try:
        os.utime(p)
    except OSError:
        pass
    return p


def _ensure_pdf(cik: int, acc: str, doc: str) -> bytes | None:
    """Fetch SEC HTML and convert to cached PDF if not already on disk."""
    acc_clean = acc.replace("-", "")
    pdf_cache = _pdf_cache_path(acc_clean, doc)
    if pdf_cache.is_file() and pdf_cache.stat().st_size > 500:
        return _used(pdf_cache).read_bytes()
    base_dir = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_clean}/"
    r = _sec(base_dir + doc, timeout=45)
    text = r.text
    head_inject = '<style>@page{margin:0.45in}body{max-width:100%!important}</style>'
    if "<head" in text.lower():
        text = re.sub(r"(<head[^>]*>)", rf"\1{head_inject}", text, count=1, flags=re.I)
    else:
        text = head_inject + text
    pdf_bytes = _html_to_pdf(text.encode("utf-8"))
    if pdf_bytes:
        try:
            PDF_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            pdf_cache.write_bytes(pdf_bytes)
        except OSError:
            pass
    return pdf_bytes


def _pdf_worker():
    while True:
        cik, acc, doc = _pdf_q.get()
        key = f"{acc}:{doc}"
        try:
            _ensure_pdf(cik, acc, doc)
        except Exception:
            pass
        finally:
            with _pdf_q_lock:
                _pdf_queued.discard(key)
            _pdf_q.task_done()


def _enqueue_pdf(cik: int, acc: str, doc: str) -> None:
    global _pdf_worker_started
    ext = doc.rsplit(".", 1)[-1].lower() if "." in doc else ""
    if ext not in ("htm", "html"):
        return
    acc_clean = acc.replace("-", "")
    if _pdf_cache_path(acc_clean, doc).is_file():
        return
    key = f"{acc}:{doc}"
    with _pdf_q_lock:
        if key in _pdf_queued:
            return
        _pdf_queued.add(key)
        if not _pdf_worker_started:
            _pdf_worker_started = True
            threading.Thread(target=_pdf_worker, daemon=True, name="sec-pdf-prewarm").start()
    _pdf_q.put((cik, acc, doc))


@router.get("/prewarm")
def sec_prewarm(symbol: str):
    """Queue the latest featured filings (10-Q, 8-K, 10-K, Proxy) for background PDF rendering. Answers at once: the
    page doesn't read the answer, and the overview it needs can take ~10 s on a first visit, which held a browser
    connection and a server thread all that time."""
    sym = _sym(symbol)
    threading.Thread(target=_prewarm, args=(sym,), daemon=True, name="sec-prewarm").start()
    return {"queued": True}


def _prewarm(sym: str) -> int:
    try:
        data, _ = saved(f"sec-ov-{sym}", 6 * 3600, lambda: _build_overview(sym))
    except Exception:
        return 0
    if not data.get("secAvailable") or not data.get("cik"):
        return 0
    cik_int = int(data["cik"])
    lat = data.get("latest") or {}
    queued = 0
    # Warm smaller/faster ones first (8-K -> 10-Q -> 10-K -> Proxy) so they're ready fastest
    for k in ("earnings8k", "current", "quarterly", "annual", "proxy"):
        f = lat.get(k)
        if not f or not f.get("downloadUrl"):
            continue
        from urllib.parse import parse_qs, urlsplit
        qs = parse_qs(urlsplit(f["downloadUrl"]).query)
        acc = (qs.get("acc") or [""])[0]
        doc = (qs.get("doc") or [""])[0]
        if acc and doc:
            _enqueue_pdf(cik_int, acc, doc)
            queued += 1
    return queued


def _find_browser() -> str | None:
    candidates = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Google\Chrome\Application\chrome.exe"),
        os.path.expandvars(r"%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"),
    ]
    for p in candidates:
        if p and os.path.isfile(p):
            return p
    return shutil.which("msedge") or shutil.which("chrome")


def _html_to_pdf(html_bytes: bytes) -> bytes | None:
    """Render an SEC HTML filing to PDF using headless Microsoft Edge (installed on Windows)."""
    browser = _find_browser()
    if not browser:
        return None
    tmp_dir = Path(tempfile.mkdtemp(prefix="secpdf_"))
    try:
        in_html = tmp_dir / "filing.html"
        out_pdf = tmp_dir / "filing.pdf"
        prof_dir = tmp_dir / "prof"
        in_html.write_bytes(html_bytes)
        cmd = [
            browser,
            "--headless=new",
            "--disable-gpu",
            "--no-first-run",
            "--no-default-browser-check",
            "--no-pdf-header-footer",
            f"--user-data-dir={prof_dir}",
            f"--print-to-pdf={out_pdf}",
            in_html.as_uri(),
        ]
        subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=90, check=False)
        if out_pdf.is_file() and out_pdf.stat().st_size > 500:
            return out_pdf.read_bytes()
        return None
    except Exception:
        return None
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


@router.get("/download")
def sec_download(cik: int, acc: str, doc: str, name: str = "", fmt: str = "pdf"):
    """Fetch a primary SEC EDGAR document and serve it as a ready-to-open PDF (or raw file if non-HTML)."""
    if cik <= 0 or not ACC_RE.match(acc) or not DOC_RE.match(doc):
        raise HTTPException(400, "Invalid filing reference")
    acc_clean = acc.replace("-", "")
    ext = doc.rsplit(".", 1)[-1].lower() if "." in doc else "htm"
    want_pdf = fmt.lower() == "pdf" and ext in ("htm", "html")

    # Serve cached PDF immediately if already converted
    pdf_cache = PDF_CACHE_DIR / f"{acc_clean}_{re.sub(r'[^A-Za-z0-9._-]', '_', doc)}.pdf"
    if want_pdf and pdf_cache.is_file() and pdf_cache.stat().st_size > 500:
        safe_name = re.sub(r"[^A-Za-z0-9._\-]", "_", name or doc)[:120]
        if not safe_name.lower().endswith(".pdf"):
            safe_name = safe_name.rsplit(".", 1)[0] + ".pdf"
        return Response(
            content=_used(pdf_cache).read_bytes(),
            media_type="application/pdf",
            headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
        )

    base_dir = f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_clean}/"
    url = base_dir + doc
    try:
        r = _sec(url, timeout=45)
    except Exception as exc:
        raise HTTPException(502, f"SEC EDGAR download failed: {exc}")

    content = r.content
    media = r.headers.get("Content-Type", "application/octet-stream").split(";")[0].strip()

    # Inject <base href="..."> and print CSS so SEC tables/images render cleanly in PDF or offline HTML
    if ext in ("htm", "html") or "html" in media:
        media = "text/html; charset=utf-8"
        text = r.text
        head_inject = f'<base href="{base_dir}"><style>@page{{margin:0.45in}}body{{max-width:100%!important}}</style>'
        if "<head" in text.lower():
            text = re.sub(r"(<head[^>]*>)", rf"\1{head_inject}", text, count=1, flags=re.I)
        else:
            text = head_inject + text
        content = text.encode("utf-8")

        if want_pdf:
            # For PDF rendering, omit <base href="https://www.sec.gov/..."> so headless Edge doesn't stall
            # fetching remote SEC images without SEC's custom User-Agent.
            pdf_html = re.sub(r"<base\s+href=[^>]+>", "", text, count=1, flags=re.I).encode("utf-8")
            pdf_bytes = _html_to_pdf(pdf_html)
            if pdf_bytes:
                try:
                    PDF_CACHE_DIR.mkdir(parents=True, exist_ok=True)
                    pdf_cache.write_bytes(pdf_bytes)
                except OSError:
                    pass
                safe_name = re.sub(r"[^A-Za-z0-9._\-]", "_", name or doc)[:120]
                if not safe_name.lower().endswith(".pdf"):
                    safe_name = safe_name.rsplit(".", 1)[0] + ".pdf"
                return Response(
                    content=pdf_bytes,
                    media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
                )

    safe_name = re.sub(r"[^A-Za-z0-9._\-]", "_", name or doc)[:120]
    if not safe_name.lower().endswith(f".{ext}"):
        safe_name = safe_name.rsplit(".", 1)[0] + f".{ext}"
    return Response(
        content=content,
        media_type=media,
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )
