# Research tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** "What changed?" for 10-K/10-Q filings (redline, numbers, AI summary, filing Q&A), a 13F superinvestor
tracker, and a one-slide tear sheet.

**Architecture:** Three new backend modules, each with pure functions tested without the network and thin FastAPI
endpoints: `filing_changes.py` (`/api/sec/changes*`), `thirteenf.py` (`/api/13f/*`), `tearsheet.py`
(`/api/tearsheet/*`). UI in `filings.js` (Filings tab), `equities.js` (`?view=superinvestors`), `quote.js`/`qextra.js`
(Funds card, Tear sheet button). Gemini via `chat._call_gemini_json` (gets an optional schema). SEC through
`dcf._sec` (0.15 s spacing, generic User-Agent).

**Tech Stack:** FastAPI, requests, difflib, xml.etree, python-pptx 1.0.2, headless Edge for PDF.

**Spec:** `docs/specs/2026-12-07-research-tools-design.md`

## Global Constraints
- No paid data, no accounts. Only changed paragraphs go to Gemini. AI points are shown next to the change they cite.
- Text compare: same form type (10-Q vs previous 10-Q, 10-K vs previous 10-K). Sections: Item 1A and Item 7 (10-K);
  Part II Item 1A and Part I Item 2 (10-Q). Missing section → say so, never diff the wrong text.
- Numbers: revenue, gross profit, operating income, EBITDA (OI + D&A), net income, diluted EPS, CFO, capex; this
  quarter vs previous quarter and vs same quarter last year; 10-K Q4 = FY − 9M; cash-flow items de-cumulated.
- 13F: EDGAR info table XML; preset filers + add by name; new/added/trimmed/exited; filing date shown; CUSIP → ticker
  via OpenFIGI (keyless: 25 req/min, ≤10 jobs per request, fall back to 5), cached permanently per CUSIP.
- Tear sheet: one 16:9 slide, navy `2D5FA2` bands, Avenir Next LT Pro; price chart, key stats, LTM/NTM comps strip,
  valuation range (DCF, comps, analyst targets, 52-week), bull/bear drafted by Gemini and edited by the user
  (localStorage per ticker); PPTX and PDF (headless Edge).

## Review Focus
1. A filing whose section headings sit in table cells or use "Item 1A —"/"ITEM 1A." variants; the TOC must not win.
2. A 10-Q whose Part II Item 1A only says "no material changes": a one-paragraph section, not "not found".
3. A company that switched revenue concepts between years: numbers must still fill from the other concept.
4. 13F rows split across several lines for one CUSIP (different managers/discretion) and put/call rows: sum shares,
   keep options out of the stock position.
5. OpenFIGI down or rate-limited: holdings still show (issuer name, CUSIP), tickers fill in later.

---

### Task 1: Filing sections, redline and quarterly numbers (pure) — `filing_changes.py`, `tests/test_research.py`
Produces `html_to_paragraphs(html) -> list[str]`, `extract_section(paras, form, key) -> list[str] | None`
(`key` = "risk" | "mdna"), `diff_paragraphs(old, new) -> {items, stats}`, `quarter_series(entries) -> {end: (val, derived)}`,
`numbers_table(facts, period_end) -> rows`. Tests: TOC skipped, "—" and table-cell headings, 10-Q one-paragraph risk,
added/removed/changed/moved/number-only classification with word segments, Q4 = FY − 9M, CFO de-cumulation,
concept switch, prev-quarter and year-ago matching with 52/53-week dates.

### Task 2: Endpoints, Filings-tab UI, AI summary, filing Q&A
`GET /api/sec/changes?symbol=&form=10-K|10-Q`, `GET /api/sec/changes/summary?symbol=&form=` (Gemini, cached per
accession pair), chat tool `read_filing`. "What changed?" buttons on the latest 10-K / 10-Q cards. Verify MSFT 10-K
pair (Q4 vs Q3 by hand from company facts) and a 10-Q pair.

### Task 3: 13F tracker — `thirteenf.py`, Equities view, Quote card
Pure: `parse_info_table(xml) -> rows`, `aggregate(rows)`, `compare(cur, prev)`, `figi_batches(cusips, size)`.
Endpoints `GET /api/13f/funds`, `GET /api/13f/fund/{cik}`, `GET /api/13f/search?q=`, `PUT /api/13f/funds`,
`GET /api/13f/holders?symbol=`, `GET /api/13f/overlap`. Verify Berkshire's latest totals equal EDGAR's cover page.

### Task 4: Tear sheet — `tearsheet.py`, Quote button + editor
`gather(sym)`, `POST /api/tearsheet/{sym}/thesis`, `POST /api/tearsheet/{sym}?fmt=pptx|pdf`. Tests: slide count 1,
editable text frames hold the bull/bear text, navy band colour, font name. Verify the PPTX reopens and the PDF renders.

### Task 5: Docs — README sections, HANDOFF "Done" entry, `.gitignore` for `thirteenf_funds.json`.
