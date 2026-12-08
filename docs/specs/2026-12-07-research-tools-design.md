# Research tools: filing "What changed?", 13F superinvestors, tear sheet (design, approved 2026-12-07)

## Why
Speed up the user's single-stock research: see what a company changed in its latest filing, see what large funds are
doing, and turn the Quote page into a one-slide pitch.

## Goals
- A "What changed?" button on the Filings tab: text redline + numbers table + Gemini summary.
- A Superinvestors view on the Equities page and a "Funds that hold this" card on Quote pages.
- A one-slide tear sheet with an editable AI bull/bear, as PPTX or PDF.

## Non-goals / anti-goals
- No paid data, no accounts.
- Don't send whole filings to Gemini: only changed paragraphs (accuracy and free-tier limits).
- Never present AI text as fact without the underlying change next to it.
- Keep SEC requests gentle (existing 0.15 s spacing and generic User-Agent).

## Decisions (user)
- Text compare: against the last filing of the **same form type** (10-Q vs previous 10-Q, 10-K vs last 10-K).
- Numbers compare: against the **previous quarter**, so a 10-K's derived Q4 is compared with Q3; plus same quarter
  last year.
- 13F: a view on the Equities page, not a nav page.
- Tear sheet thesis: Gemini drafts, the user edits, then export.

## Design
**What changed? (`sec_filings.py`, Filings tab in `filings.js`)**
- Extract Item 1A (Risk Factors) and Item 7 / Part I Item 2 (MD&A) from the filing HTML already fetched for PDFs;
  split into paragraphs; diff with `difflib` (paragraph match, then word-level marks). Show added / removed /
  changed paragraphs with highlights. In a 10-Q, Risk Factors is Part II Item 1A. If a section can't be found, say so
  rather than diffing the wrong text.
- Numbers from SEC XBRL company facts (as in `dcf.py`): revenue, gross profit, operating income, EBITDA (operating
  income + D&A), net income, diluted EPS, cash from operations, capex. Quarterly values; for a 10-K, Q4 = full year −
  nine-month YTD. Cash-flow items (CFO, capex, D&A) are year-to-date in every 10-Q, so each quarter = its YTD −
  the previous quarter's YTD. Columns: this quarter, previous quarter, change; same quarter last year, change.
- Gemini (`chat.py` models) summarizes only the changed paragraphs: new and dropped risks, guidance changes, tone.
  Cached per accession pair.
- Filing Q&A: the AI chat gets a tool to answer questions from the open filing's sections.

**13F superinvestors (`thirteenf.py`, Equities `?view=superinvestors`)**
- EDGAR 13F-HR information table XML per filer (CIK), latest and previous quarter. Preset filers: Berkshire Hathaway,
  Pershing Square, Duquesne Family Office, Coatue, and a few more; add any filer by name (EDGAR company search).
- Per fund: holdings, new / added / trimmed / exited, value and weight. Filing date shown (13Fs lag 45 days).
- CUSIP → ticker via OpenFIGI's free mapping API (confirm its no-key limits during the build), matched against the
  screener universe; cached permanently per CUSIP.
- Overlap panel: funds' positions in the user's holdings and watchlist.
- Quote page card "Funds that hold this": which tracked funds hold the stock and what they did last quarter.

**Tear sheet (`tearsheet.py`, Quote page button)**
- One slide (python-pptx, as `export.py`) in the user's house style (navy `2D5FA2` bands, Avenir Next LT Pro): price
  chart, key stats, LTM/NTM comps strip, valuation range chart (DCF, comps median range, analyst targets, 52-week
  range), bull and bear points.
- Gemini drafts bull/bear from the page's data; the user edits on screen; edits saved per ticker in localStorage.
- PDF via headless Edge, as `sec_filings.py` already does.

## Left to the builder
Redline styling, Superinvestors table layout, slide layout within the house style.

## Check
MSFT latest 10-K vs prior 10-K and its Q4-vs-Q3 numbers checked by hand against the filings; a 10-Q pair; Berkshire's
latest 13F totals match EDGAR; tear sheet opens in PowerPoint with editable text and renders as PDF.
