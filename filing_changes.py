"""What changed in a company's latest 10-K or 10-Q (Filings tab): a paragraph redline of Risk Factors and MD&A against
the previous filing of the same form, the quarter's key numbers against the previous quarter and a year ago (SEC XBRL
company facts), an AI summary of only the changed paragraphs, and filing Q&A for the chat.

GET /api/sec/changes?symbol=MSFT&form=10-K          redline + numbers (cached per accession pair)
GET /api/sec/changes/summary?symbol=MSFT&form=10-K  Gemini summary of the changed paragraphs (cached per pair)
"""
from __future__ import annotations

import html as htmllib
import re
from collections import defaultdict
from datetime import date
from difflib import SequenceMatcher
from itertools import combinations

# ================================================================ HTML → paragraphs → sections
_DROP = re.compile(r"(?is)<(script|style|head|ix:header)\b[^>]*>.*?</\1\s*>")
_BLOCK_END = re.compile(r"(?i)</?(p|div|tr|li|h[1-6]|table|section|center|blockquote)\b[^>]*>|<br\s*/?>|<hr\b[^>]*>")
_CELL_END = re.compile(r"(?i)</t[dh]\s*>")
_TAG = re.compile(r"<[^>]+>")


def html_to_paragraphs(html: str) -> list[str]:
    """Visible text of a filing, one entry per block element (paragraph, table row, list item)."""
    h = _DROP.sub(" ", html or "")
    h = _BLOCK_END.sub("\n", h)
    h = _CELL_END.sub(" ", h)
    h = _TAG.sub("", h)  # inline tags (span, b, ix:nonFraction) join text: some filings split words across spans
    t = htmllib.unescape(h).replace("\xa0", " ").replace("​", "")
    out = []
    for line in t.split("\n"):
        s = re.sub(r"\s+", " ", line).strip()
        if s:
            out.append(s)
    return out


_ITEM = re.compile(r"^item\s*(\d{1,2}[a-c]?)\s*[.:]?\s*[-–—:.]?\s*(.*)$", re.I)
# (item number, how the title starts) for each section, by form
SECTIONS = {
    ("10-K", "risk"): ("1a", "risk factors"),
    ("10-K", "mdna"): ("7", "management"),
    ("10-Q", "risk"): ("1a", "risk factors"),
    ("10-Q", "mdna"): ("2", "management"),
}
SECTION_TITLES = {"risk": "Risk factors", "mdna": "Management's discussion & analysis"}


def _heading(paras: list[str], i: int) -> tuple[str, str] | None:
    p = paras[i]
    if len(p) > 160:
        return None
    m = _ITEM.match(p)
    if not m:
        return None
    title = m.group(2).strip()
    if not title and i + 1 < len(paras) and len(paras[i + 1]) < 120:  # "Item 1A." and "Risk Factors" in separate blocks
        title = paras[i + 1]
    return m.group(1).lower(), title.lower().replace("’", "'")


def extract_section(paras: list[str], form: str, key: str) -> list[str] | None:
    """The paragraphs of one section (Risk Factors or MD&A), or None when it can't be found.

    The table of contents lists the same headings, so of every place the heading appears the one followed by the most
    text before the next Item heading wins. Page numbers and 'Table of Contents' lines are dropped."""
    num, title = SECTIONS[("10-Q" if form.startswith("10-Q") else "10-K", key)]
    heads = [(i, h) for i in range(len(paras)) if (h := _heading(paras, i))]
    best: list[str] | None = None
    best_len = 0
    for k, (i, (n, t)) in enumerate(heads):
        if n != num or not t.startswith(title):
            continue
        end = next((j for j, (n2, _) in heads[k + 1:] if n2 != num), len(paras))
        start = i + 1
        if start < len(paras) and paras[start].lower().replace("’", "'") == t:  # title was its own block
            start += 1
        body = [p for p in paras[start:end] if not re.fullmatch(r"(page\s*)?\d{1,3}|table of contents", p, re.I)]
        size = sum(len(p) for p in body)
        if size > best_len:
            best, best_len = body, size
    return best if best else None


# ================================================================ redline
MIN_WORDS = 8
_NUM = re.compile(r"\$?\d[\d,]*(?:\.\d+)?%?")


def _key(p: str) -> str:
    return re.sub(r"\s+", " ", p.lower().replace("’", "'")).strip()


def _segs(a: str, b: str) -> list[dict]:
    wa, wb = a.split(), b.split()
    out: list[dict] = []
    sm = SequenceMatcher(None, [w.lower() for w in wa], [w.lower() for w in wb], autojunk=False)
    for op, i1, i2, j1, j2 in sm.get_opcodes():
        if op == "equal":
            out.append({"op": "eq", "text": " ".join(wb[j1:j2])})
            continue
        if i2 > i1:
            out.append({"op": "del", "text": " ".join(wa[i1:i2])})
        if j2 > j1:
            out.append({"op": "ins", "text": " ".join(wb[j1:j2])})
    return out


def diff_paragraphs(old: list[str], new: list[str]) -> dict:
    """Paragraph redline: unchanged, added, removed, changed (with word marks) and moved (counted as unchanged).

    Changed paragraphs whose only edits are numbers (amounts, percentages, years) are flagged numbersOnly."""
    a = [p for p in old if len(p.split()) >= MIN_WORDS]
    b = [p for p in new if len(p.split()) >= MIN_WORDS]
    ka, kb = [_key(p) for p in a], [_key(p) for p in b]
    wa, wb = [set(k.split()) for k in ka], [set(k.split()) for k in kb]
    same = 0
    olds: list[tuple[float, int]] = []  # (position in the new text, old index) of every paragraph not matched in place
    news: list[int] = []
    for op, i1, i2, j1, j2 in SequenceMatcher(None, ka, kb, autojunk=False).get_opcodes():
        if op == "equal":
            same += i2 - i1
        else:
            olds.extend((j1 - 0.5, i) for i in range(i1, i2))
            news.extend(range(j1, j2))
    # a paragraph that only moved is unchanged
    left: dict[str, list[tuple[float, int]]] = defaultdict(list)
    for o in olds:
        left[ka[o[1]]].append(o)
    rest = []
    for j in news:
        if left.get(kb[j]):
            olds.remove(left[kb[j]].pop(0))
            same += 1
        else:
            rest.append(j)
    # pair the rest by similarity anywhere in the section (a reworded paragraph may also have moved)
    added: list[tuple[float, int]] = []
    changed: list[tuple[float, int, int]] = []
    for j in rest:
        best, best_r = None, 0.5
        for o in olds:
            i = o[1]
            inter = len(wa[i] & wb[j])
            if not inter or inter / len(wa[i] | wb[j]) < 0.3:
                continue
            r = SequenceMatcher(None, ka[i].split(), kb[j].split(), autojunk=False).ratio()
            if r > best_r:
                best, best_r = o, r
        if best is None:
            added.append((j, j))
        else:
            olds.remove(best)
            changed.append((j, best[1], j))
    removed = olds
    items: list[tuple[float, dict]] = []
    for pos, j in added:
        items.append((pos, {"kind": "added", "text": b[j]}))
    for pos, i in removed:
        items.append((pos, {"kind": "removed", "text": a[i]}))
    n_only = 0
    for pos, i, j in changed:
        num_only = _NUM.sub("#", ka[i]) == _NUM.sub("#", kb[j])
        n_only += num_only
        items.append((pos, {"kind": "changed", "text": b[j], "old": a[i], "segs": _segs(a[i], b[j]), "numbersOnly": num_only}))
    items.sort(key=lambda x: x[0])
    out = [dict(it, id=k) for k, (_, it) in enumerate(items)]
    return {"items": out, "stats": {"added": len(added), "removed": len(removed), "changed": len(changed),
                                    "numbersOnly": n_only, "same": same}}


def compare_sections(prev: dict, cur: dict, form: str) -> list[dict]:
    """Redline each section of two filings. Item ids run on across sections, so an AI point can cite one change."""
    sections, next_id = [], 0
    for k in ("risk", "mdna"):
        a, b = prev.get(k), cur.get(k)
        s = {"key": k, "title": SECTION_TITLES[k], "found": {"cur": b is not None, "prev": a is not None}}
        if a is None or b is None:
            which = " and ".join(w for w, x in (("latest", b), ("previous", a)) if x is None)
            s.update(items=[], stats=None, note=f"Couldn't find this section in the {which} {form}, so it isn't compared.")
        else:
            d = diff_paragraphs(a, b)
            for it in d["items"]:
                it["id"] += next_id
            next_id += len(d["items"])
            s.update(d, paragraphs={"cur": len(b), "prev": len(a)})
        sections.append(s)
    return sections


# ================================================================ quarterly numbers (XBRL company facts)
def _d(s: str) -> date:
    return date.fromisoformat(s)


def quarter_series(entries: list[dict]) -> dict[str, tuple[float, bool]]:
    """{period end: (value, derived)} for every quarter the facts give or imply.

    Reported 3-month values are used as they are; a quarter that is only implied by two year-to-date values with the
    same start (Q4 = full year − nine months; cash-flow Q2 = six months − three months) is derived. Restated values:
    the newest filing wins."""
    by: dict[tuple[str, str], dict] = {}
    for e in entries:
        if not e.get("start") or e.get("val") is None:
            continue
        k = (e["start"], e["end"])
        if k not in by or (e.get("filed") or "") >= (by[k].get("filed") or ""):
            by[k] = e
    q: dict[str, tuple[float, bool]] = {}
    for (s, e), x in by.items():
        if 80 <= (_d(e) - _d(s)).days <= 100:
            q[e] = (x["val"], False)
    groups: dict[str, list[tuple[str, float]]] = defaultdict(list)
    for (s, e), x in by.items():
        groups[s].append((e, x["val"]))
    for lst in groups.values():
        lst.sort()
        for (e1, v1), (e2, v2) in combinations(lst, 2):
            if e2 not in q and 80 <= (_d(e2) - _d(e1)).days <= 100:
                q[e2] = (v2 - v1, True)
    return q


REV = ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet",
       "RevenueFromContractWithCustomerIncludingAssessedTax", "Revenue"]
DA = ["DepreciationDepletionAndAmortization", "DepreciationAndAmortization", "DepreciationAmortizationAndAccretionNet",
      "Depreciation"]
METRICS = [
    ("revenue", "Revenue", REV),
    ("grossProfit", "Gross profit", ["GrossProfit"]),
    ("operatingIncome", "Operating income", ["OperatingIncomeLoss"]),
    ("ebitda", "EBITDA (operating income + D&A)", None),
    ("netIncome", "Net income", ["NetIncomeLoss", "ProfitLoss"]),
    ("eps", "Diluted EPS", ["EarningsPerShareDiluted"]),
    ("cfo", "Cash from operations", ["NetCashProvidedByUsedInOperatingActivities",
                                     "NetCashProvidedByUsedInOperatingActivitiesContinuingOperations"]),
    ("capex", "Capital expenditures", ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"]),
]


def _series(g: dict, concepts: list[str]) -> dict[str, tuple[float, bool]]:
    out: dict[str, tuple[float, bool]] = {}
    for c in concepts:  # earlier concepts win; later ones fill periods the company reported under another name
        units = (g.get(c) or {}).get("units") or {}
        entries = units.get("USD") or units.get("USD/shares") or next(iter(units.values()), [])
        for end, v in quarter_series(entries).items():
            out.setdefault(end, v)
    return out


def _pick(series: dict, target: date, lo: int, hi: int, ideal: int):
    best = None
    for end, v in series.items():
        d = (target - _d(end)).days
        if lo <= d <= hi and (best is None or abs(d - ideal) < best[0]):
            best = (abs(d - ideal), v)
    return best[1] if best else None


def _chg(cur, prev):
    if cur is None or prev is None or prev == 0:
        return None
    return (cur - prev) / abs(prev)


def numbers_table(facts: dict, period_end: str) -> list[dict]:
    """Rows of this quarter, the previous quarter and the same quarter a year earlier, with changes."""
    g = facts.get("us-gaap") or {}
    t = _d(period_end)
    windows = {"cur": (-7, 7, 0), "prev": (75, 105, 91), "yoy": (358, 372, 364)}
    got: dict[str, dict] = {}
    for key, _, concepts in METRICS:
        if concepts:
            s = _series(g, concepts)
            got[key] = {w: _pick(s, t, *windows[w]) for w in windows}
    da = _series(g, DA)
    got["ebitda"] = {}
    for w in windows:
        oi, dd = got["operatingIncome"][w], _pick(da, t, *windows[w])
        got["ebitda"][w] = (oi[0] + dd[0], oi[1] or dd[1]) if oi and dd else None
    rows = []
    for key, label, _ in METRICS:
        v = {w: (got[key][w][0] if got[key][w] else None) for w in windows}
        rows.append({"key": key, "label": label, **v, "chgPrev": _chg(v["cur"], v["prev"]), "chgYoy": _chg(v["cur"], v["yoy"]),
                     "derived": {w: bool(got[key][w] and got[key][w][1]) for w in windows},
                     "unit": "eps" if key == "eps" else "usd"})
    return rows


# ================================================================ endpoints
import os  # noqa: E402

from fastapi import APIRouter, HTTPException  # noqa: E402

from cache import saved  # noqa: E402
from dcf import _cik, _sec, _sym  # noqa: E402

router = APIRouter(prefix="/api/sec")
YEAR = 365 * 86400


def _filer(sym: str) -> int:
    hit = _cik(sym, "")
    if not hit:
        raise HTTPException(404, f"{sym} has no 10-K / 10-Q filings on SEC EDGAR (foreign and Canadian-only filers don't).")
    return hit[0]


def _filings_of(cik: int, form: str) -> list[dict]:
    """Original (not amended) filings of one form, newest first."""
    def build():
        r = _sec(f"https://data.sec.gov/submissions/CIK{cik:010d}.json").json()["filings"]["recent"]
        return [{"acc": r["accessionNumber"][i], "doc": r["primaryDocument"][i], "filed": r["filingDate"][i],
                 "period": r["reportDate"][i], "form": f} for i, f in enumerate(r["form"]) if f == form]
    v, _ = saved(f"secforms-{cik}-{form}", 6 * 3600, build)
    for f in v:
        f["url"] = f"https://www.sec.gov/Archives/edgar/data/{cik}/{f['acc'].replace('-', '')}/{f['doc']}"
    return v


def filing_sections(cik: int, f: dict) -> dict:
    """Risk Factors and MD&A paragraphs of one filing (cached for good: a filing never changes)."""
    def build():
        html = _sec(f["url"], timeout=90).text
        paras = html_to_paragraphs(html)
        return {k: extract_section(paras, f["form"], k) for k in ("risk", "mdna")}
    v, _ = saved(f"secsect-{f['acc']}", 10 * YEAR, build)
    return v


def _numbers(cik: int, period: str) -> list[dict]:
    def build():
        facts = _sec(f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik:010d}.json", timeout=90).json().get("facts", {})
        return numbers_table(facts, period)
    v, _ = saved(f"secnums-{cik}-{period}", 7 * 86400, build)
    return v


def _pair(symbol: str, form: str) -> tuple[str, int, str, list[dict]]:
    sym = _sym(symbol)
    form = "10-Q" if form.upper().startswith("10-Q") else "10-K"
    cik = _filer(sym)
    fl = _filings_of(cik, form)
    if len(fl) < 2:
        raise HTTPException(404, f"{sym} has fewer than two {form} filings on EDGAR to compare.")
    return sym, cik, form, fl


@router.get("/changes")
def sec_changes(symbol: str, form: str = "10-K"):
    sym, cik, form, fl = _pair(symbol, form)
    cur, prev = fl[0], fl[1]

    def build():
        sections = compare_sections(filing_sections(cik, prev), filing_sections(cik, cur), form)
        try:
            nums = _numbers(cik, cur["period"])
        except Exception as e:  # noqa: BLE001 - the redline still stands without the numbers
            nums, s_err = [], str(e)
        else:
            s_err = None
        return {"sections": sections, "numbers": nums, "numbersError": s_err}

    v, _ = saved(f"secchg-{cur['acc']}-{prev['acc']}", 30 * 86400, build)
    keep = ("acc", "filed", "period", "url", "form")
    return {"symbol": sym, "cik": cik, "form": form, "cur": {k: cur[k] for k in keep}, "prev": {k: prev[k] for k in keep}, **v}


SUMMARY_SCHEMA = {
    "type": "object",
    "properties": {
        "points": {"type": "array", "items": {"type": "object", "properties": {
            "kind": {"type": "string", "enum": ["new risk", "dropped risk", "changed risk", "guidance", "results", "tone", "other"]},
            "text": {"type": "string"},
            "refs": {"type": "array", "items": {"type": "integer"}}},
            "required": ["kind", "text", "refs"]}},
        "tone": {"type": "string"},
    },
    "required": ["points", "tone"],
}
SUMMARY_SYS = (
    "You compare two SEC filings of the same company for an equity analyst. You only see the paragraphs that changed, "
    "each tagged with an id like [#12], its section and whether it was ADDED, REMOVED or CHANGED (with the old text). "
    "Return JSON: up to 8 points about new risks, dropped risks, materially changed risks, guidance or outlook changes "
    "and notable result drivers, each one sentence, each citing the ids it is based on in refs (only ids you were "
    "given). Then one sentence on how the tone changed. Do not invent anything that isn't in the paragraphs; ignore "
    "edits that only update numbers or dates."
)


def _changed_text(d: dict, cap: int = 14000) -> tuple[str, set[int]]:
    """The changed paragraphs for Gemini, taken a paragraph per section in turn so a long Risk Factors section can't
    crowd MD&A (where guidance lives) out of the budget. Number-only edits are left out."""
    per: list[list[tuple[int, str]]] = []
    for s in d["sections"]:
        lines = []
        for it in s.get("items") or []:
            if it.get("numbersOnly"):
                continue
            if it["kind"] == "changed":
                t = f"[#{it['id']}] ({s['title']}, CHANGED) NEW: {it['text'][:900]} | WAS: {it['old'][:600]}"
            else:
                t = f"[#{it['id']}] ({s['title']}, {it['kind'].upper()}) {it['text'][:900]}"
            lines.append((it["id"], t))
        per.append(lines)
    chosen: list[list[str]] = [[] for _ in per]
    ids, left, pos = set(), cap, [0] * len(per)
    while any(p < len(lines) for p, lines in zip(pos, per)):
        for k, lines in enumerate(per):
            if pos[k] >= len(lines):
                continue
            i, t = lines[pos[k]]
            if len(t) > left:
                pos[k] = len(lines)  # this section is full; keep its paragraphs in order rather than skip ahead
                continue
            chosen[k].append(t)
            ids.add(i)
            left -= len(t)
            pos[k] += 1
    return "\n".join(t for c in chosen for t in c), ids


@router.get("/changes/summary")
def sec_changes_summary(symbol: str, form: str = "10-K"):
    d = sec_changes(symbol, form)
    key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not key:
        raise HTTPException(400, "GEMINI_API_KEY is not set in .env")
    text, ids = _changed_text(d)
    if not text:
        return {"points": [], "tone": "No changes beyond updated numbers.", "model": None}

    def build():
        from chat import _call_gemini_json
        prompt = (f"{d['symbol']} {d['form']} filed {d['cur']['filed']} (period {d['cur']['period']}) compared with the "
                  f"{d['form']} filed {d['prev']['filed']}. Changed paragraphs:\n\n{text}")
        out, model = _call_gemini_json(key, prompt, SUMMARY_SYS, schema=SUMMARY_SCHEMA, what="the summary", timeout=45)
        pts = []
        for p in out.get("points") or []:  # every point must point at a change the reader can see
            refs = [r for r in (p.get("refs") or []) if isinstance(r, int) and r in ids]
            if refs and p.get("text"):
                pts.append({"kind": p.get("kind") or "other", "text": str(p["text"]), "refs": refs})
        return {"points": pts, "tone": str(out.get("tone") or ""), "model": model}

    v, _ = saved(f"secchgsum2-{d['cur']['acc']}-{d['prev']['acc']}", 10 * YEAR, build)
    return v


# ================================================================ filing Q&A (chat tool)
_STOP = set("the a an of to and or in on for with by is are was were be been it its this that what which how does do did "
            "about from as at any their they our we company filing say says said".split())


def answer_context(symbol: str, form: str, question: str, k: int = 12) -> dict:
    """The paragraphs of the latest 10-K or 10-Q's Risk Factors and MD&A that best match a question."""
    sym, cik, form, fl = _pair(symbol, form)
    f = fl[0]
    secs = filing_sections(cik, f)
    words = [w for w in re.findall(r"[a-z0-9]+", (question or "").lower()) if w not in _STOP and len(w) > 2]
    scored = []
    for key, paras in secs.items():
        for p in paras or []:
            low = p.lower()
            score = sum(low.count(w) for w in words)
            if score and len(p.split()) >= MIN_WORDS:
                scored.append((score, SECTION_TITLES[key], p))
    scored.sort(key=lambda x: -x[0])
    return {"symbol": sym, "form": form, "filed": f["filed"], "period": f["period"], "url": f["url"],
            "found": {k: v is not None for k, v in secs.items()},
            "paragraphs": [{"section": s, "text": p[:1200]} for _, s, p in scored[:k]]}
