# Comps with LTM + NTM, linked to the DCF — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Peer comps with LTM and NTM figures and multiples, Min–Max stats and an implied valuation, on the Quote
page and in the Excel export, with the DCF's exit multiple switchable between peer median LTM, NTM or typed.

**Architecture:** `dcf.py` computes every figure and multiple itself (not Yahoo's precomputed multiples) so the page and
Excel use the same numbers; NTM comes from Yahoo consensus blended by fiscal-year timing. `xlsx_model.py` rebuilds the
comps sheet as live formulas in the user's Lockheed layout and returns the two median cells that the DCF sheet links
to. `dcf.js` mirrors the switch so `compute()` matches the workbook.

**Tech Stack:** Python 3.12, FastAPI, yfinance, openpyxl; plain JS; Excel through COM (PowerShell) for recalculation.

**Spec:** `docs/specs/2026-12-07-comps-ltm-ntm-design.md`

## Global Constraints

- Not a git repo: skip every commit step; the user commits only if they ask.
- No new dependencies. Tests are plain-assert scripts run with the venv Python (no pytest):
  `& "$env:LOCALAPPDATA\MarketsDashboard\venv\Scripts\python.exe" tests\test_comps.py`
- Never read or print `.env` or `wealthsimple_session.json`.
- `cache.saved(key, ttl, build)` returns `(data, stale)`, JSON only (no DataFrames).
- `compute()` in `static/dcf.js` and `xlsx_model.py` must stay in step.
- House style for the workbook: existing helpers `_put`, `_band`, `_inbox`, colours BLUE (input), BLACK (formula), GREEN
  (link to another sheet), fonts via `_font` (Avenir Next LT Pro).
- NM rule (page and Excel identical): a multiple is NM when its denominator is missing or ≤ 0, or the result exceeds the
  cap — EV/Revenue 40, EV/EBITDA 90, P/E 100 (LTM and NTM alike). NM values are excluded from stats.
- P/E = Market Cap ÷ Net Income (LTM or NTM), as in the user's Lockheed example.
- NTM EBITDA = NTM revenue × LTM EBITDA margin (LTM EBITDA ÷ LTM revenue), flagged `ebitdaNtmDerived: true` and
  labelled "derived" wherever shown.
- Stats are over peers only (target excluded): min, 25th (`QUARTILE.INC`), mean, median, 75th, max.
- Python changes need a server restart before checking the page (HANDOFF "Running and restarting"); static files need
  Ctrl+R. `.claude/launch.json` starts the server on port 8000.

## Review Focus

1. A loss-making peer (negative EBITDA or net income) → that multiple is NM on page and in Excel, and stats ignore it.
2. A peer with no analyst estimates (small caps, many TSX names) → its NTM figures are NM; LTM still works.
3. Estimates in a different currency from the row's market (e.g. a TSX listing reporting in USD) → converted with the
   Yahoo FX close, or NM if no rate; never mixed.
4. A company just past its fiscal year end but not yet reported → NTM uses the next fiscal year (weight 0 on FY1).
5. The selected peer median is NM (no numeric peers) → the DCF falls back to the typed multiple on page and in Excel.

---

### Task 1: Stats and NTM blending helpers

**Files:**
- Modify: `dcf.py` (new helpers above `_comps_row`)
- Test: `tests/test_comps.py` (create; a `__main__` block runs every `test_*` function and prints PASS/FAIL)

**Interfaces:**
- Produces: `comps_stats(values: list[float | None]) -> dict[str, float | None]` with keys
  `min, q1, mean, median, q3, max` (None for all when no numeric values; matches Excel `QUARTILE.INC`).
- Produces: `ntm_blend(fy1: float | None, fy2: float | None, fy1_end: date, today: date) -> float | None`:
  `w = clamp((fy1_end - today).days / 365, 0, 1)`; `w*fy1 + (1-w)*fy2`; if one side is None use the other only when
  its weight is 1, else None.

- [ ] **Step 1: Write failing tests**
  - `test_stats_quartile_inc`: `comps_stats([14.2, 13.1, 17.9, 18.8, 15.7])` → min 13.1, q1 14.2, median 15.7,
    mean 15.94, q3 17.9, max 18.8 (the Lockheed EV/EBITDA column).
  - `test_stats_ignores_none`: `comps_stats([None, 10.0, None, 20.0])` → median 15.0, q1 12.5.
  - `test_stats_empty`: `comps_stats([None])` → every key None.
  - `test_ntm_blend_lmt`: fy1 81.419, fy2 87.270, fy1_end 2026-12-31, today 2026-12-07 → ≈ 86.885 (w = 24/365).
  - `test_ntm_blend_past_year_end` (Review Focus 4): fy1_end 2026-12-31, today 2027-01-20 → equals fy2.
  - `test_ntm_blend_missing_fy2`: fy2 None, w < 1 → None.
- [ ] **Step 2: Run** `tests\test_comps.py` — expect FAIL (names not defined).
- [ ] **Step 3: Implement both helpers in `dcf.py`** (`statistics.quantiles(..., n=4, method="inclusive")` matches
  QUARTILE.INC; handle 1 value: every stat = that value).
- [ ] **Step 4: Run** — expect all PASS.

### Task 2: NTM estimates per ticker

**Files:**
- Modify: `dcf.py`
- Test: `tests/test_comps.py`

**Interfaces:**
- Consumes: `ntm_blend` (Task 1).
- Produces: `_ntm_from_tables(rev: list[dict], eps: list[dict], last_fy_end: date | None, today: date,
  row_ccy: str, fx: float | None) -> dict` where `rev`/`eps` are rows `{"period": "0y"|"+1y", "avg": float,
  "currency": str}`; returns `{"revenueNtm": float|None, "epsNtm": float|None, "fy1End": "YYYY-MM-DD"|None}`.
  FY1 end = `last_fy_end + 1 year`. If an estimate's currency ≠ `row_ccy`, multiply by `fx`; if `fx` is None → None.
- Produces: `ntm_estimates(sym: str, row_ccy: str) -> dict` (same keys), cached `saved(f"ntm-{sym}", 6*3600, …)`;
  reads `yf.Ticker(sym).revenue_estimate`, `.earnings_estimate`, `.info["lastFiscalYearEnd"]` (epoch; fallback
  `nextFiscalYearEnd − 1 year`); FX from `yf.Ticker(f"{est_ccy}{row_ccy}=X")` last close. Any failure → all None
  (Review Focus 2). Never raises.

- [ ] **Step 1: Write failing tests**
  - `test_ntm_tables_lmt`: rev 0y 81,419,093,060 / +1y 87,269,612,650 USD, eps 30.618 / 33.296, last_fy_end
    2025-12-31, today 2026-12-07, row_ccy USD → revenueNtm ≈ 86.885e9, epsNtm ≈ 33.120, fy1End "2026-12-31".
  - `test_ntm_tables_fx` (Review Focus 3): same tables in USD, row_ccy CAD, fx 1.40 → revenueNtm ≈ 1.40 × 86.885e9.
  - `test_ntm_tables_fx_missing`: row_ccy CAD, fx None → revenueNtm None, epsNtm None.
  - `test_ntm_tables_empty`: `rev=[]`, `eps=[]` → all None.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement `_ntm_from_tables` and `ntm_estimates`.**
- [ ] **Step 4: Run** — expect PASS. Then run `ntm_estimates("LMT", "USD")` once from the venv and confirm revenueNtm is
  between FY26 and FY27 consensus.

### Task 3: Comps rows, multiples and stats from `comps()`

**Files:**
- Modify: `dcf.py:625-754` (`_comps_row`, `comps`)
- Test: `tests/test_comps.py`

**Interfaces:**
- Consumes: `comps_stats`, `ntm_estimates`.
- Produces: `MULTS = ("evSales", "evSalesNtm", "evEbitda", "evEbitdaNtm", "pe", "peNtm")` and
  `CAPS = {"evSales": 40, "evEbitda": 90, "pe": 100}` (NTM keys use the LTM cap).
- Produces: `_comps_row(r: dict, ntm: dict, ccy: str) -> dict` with keys `symbol, name, sector, industry, currency,
  price, shares, marketCap, debt, cash, ev, netDebt, revenue, revenueNtm, ebitda, ebitdaNtm, ebitdaNtmDerived,
  netIncome, netIncomeNtm, eps, epsNtm`, the six `MULTS`, and the existing `revGrowth, ebitdaMargin, netMargin, roe,
  fcfYield`. Dollar values in raw units (not $M). `shares = marketCap / price`; `marketCap = price × shares`;
  `ev = marketCap + debt − cash`; `netIncomeNtm = epsNtm × shares`; multiples per the NM rule (None when NM).
- Produces: `comps(symbol: str, peers: str = "") -> dict` adds `stats: {mult: comps_stats(...)}` and
  `impliedGrid: {mult: {stat: price | None}}`, where implied price = `(stat × target metric − netDebt) / shares` for EV
  multiples and `stat × target net income / shares` for P/E; None when ≤ 0. Keeps `available, stale, market, currency,
  target, peers, median, mean, implied` (now `median[k] = stats[k]["median"]`, `implied` = median row of
  `impliedGrid`) so `filings.js` and `chat.py` keep working. NTM fetched for target + peers in a
  `ThreadPoolExecutor(6)`; `currency` per row = the market currency of the universe it came from.

- [ ] **Step 1: Write failing tests** (fixture rows shaped like the screener: `{"s", "n", "sec", "ind", "v": {...}}`)
  - `test_row_gd`: GD price 341.50, marketCap 92,143.5e6, debt 9,030e6, cash 4,390e6, revenue 56,520e6, ebitda
    6,820e6, netIncome 3,980e6 → ev 96,783.5e6, evSales ≈ 1.71, evEbitda ≈ 14.19, pe ≈ 23.15 (Lockheed example row).
  - `test_row_ntm_derived`: same row with ntm revenueNtm 59,000e6, epsNtm 15.60 → ebitdaNtm = 59,000e6 × 6,820/56,520,
    ebitdaNtmDerived True, netIncomeNtm = 15.60 × shares.
  - `test_row_loss_maker_nm` (Review Focus 1): ebitda −50e6, netIncome −80e6 → evEbitda None, pe None, evSales numeric.
  - `test_row_cap_nm`: evEbitda would be 120 → None.
  - `test_row_no_estimates` (Review Focus 2): ntm all None → every `*Ntm` multiple None, LTM ones numeric.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Rewrite `_comps_row` and extend `comps()` as in Interfaces.**
- [ ] **Step 4: Run** — expect PASS. Then call `comps("MSFT")` from the venv: 10 peers, `stats["evEbitdaNtm"]["median"]`
  numeric, `implied` still has `evSales`/`evEbitda`/`pe`.

### Task 4: Excel comps sheet in the Lockheed layout

**Files:**
- Modify: `xlsx_model.py:1120-1214` (`_comps_sheet`), `xlsx_model.py:540-556` (build order)
- Create: `tests/recalc_xlsx.ps1` (opens a workbook in Excel via COM, `CalculateFull`, prints the given cells' values
  and the count of error cells per sheet, closes without saving)
- Test: `tests/test_comps.py`

**Interfaces:**
- Consumes: the `comps()` dict from Task 3.
- Produces: `_comps_sheet(ws, fin: dict, comps: dict) -> dict` returning
  `{"ltm": "'<T>_Comps'!$S$<median row>", "ntm": "'<T>_Comps'!$T$<median row>"}`; `build_workbook` calls it **before**
  `_dcf_sheet` and passes the result on (Task 5).
- Produces: `tests/recalc_xlsx.ps1 -Path <xlsx> -Cells "<Sheet>!<A1>", ...`; output lines `Sheet!A1 = value` and
  `errors <Sheet> = n`.

Layout (row 5 navy band "Comparable Companies Analysis"; header rows 6–7; "Multiples" band over Q:V on row 6):
`B Company, C Ticker, D Ccy, E Share Price, F Shares Out (M), G Market Cap, H Total Debt, I Cash, J Enterprise Value,
K LTM Revenue, L NTM Revenue, M LTM EBITDA, N NTM EBITDA (derived), O LTM Net Income, P NTM Net Income,
Q EV/Rev LTM, R EV/Rev NTM, S EV/EBITDA LTM, T EV/EBITDA NTM, U P/E LTM, V P/E NTM`. Peers from row 8; blank row; six
stat rows (Minimum, 25th Percentile, Mean, Median, 75th Percentile, Maximum) with `IFERROR(<fn>(Q8:Q<last>),"NM")`;
blank row; target row (bold, pale blue). Then navy band "Implied Valuation" with the six stat rows × Q:V implied share
prices; then the boxed "Implied Share Price" block (Net Income [LTM] → Median P/E [LTM] → Implied Equity Value → Shares
Outstanding → Implied Share Price → Current Share Price → Implied Upside). Inputs blue, written **unrounded**
(`value / 1e6`; number formats do the rounding to $M 1 dp, price 2 dp) so Excel's medians equal the page's exactly;
G = `E*F`, J = `G+H-I`, multiples e.g. `=IF(AND(ISNUMBER(M8),M8>0,J8/M8<=90),J8/M8,"NM")`. A footnote under the table:
"NTM = consensus blended by fiscal-year timing (Yahoo). NTM EBITDA derived as NTM revenue × LTM EBITDA margin."

- [ ] **Step 1: Write failing test** `test_comps_sheet_layout`: build a workbook with
  `build_workbook(fin, {"available": False}, a, comps_data=fixture)` where `fin` is `cache/dcf-fin-MSFT.json`'s
  data and `a` a minimal assumptions dict (copy the shape from `dcf.js` defaults); open with openpyxl and assert
  `G8 == "=E8*F8"`, `J8 == "=G8+H8-I8"`, the Median row's S cell starts with `=IFERROR(MEDIAN(S8:`, the target row
  label is the company name, and the returned refs point at the Median row's S and T cells.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Rewrite `_comps_sheet` and move its call before `_dcf_sheet`.**
- [ ] **Step 4: Run** — expect PASS.
- [ ] **Step 5: Write `tests/recalc_xlsx.ps1`, export MSFT through `POST /api/dcf/export` (restarted server), run it** —
  expect `errors MSFT_Comps = 0` and the Median S value equal to `comps("MSFT")["stats"]["evEbitda"]["median"]` to 0.01.

### Task 5: DCF exit multiple switch in the workbook

**Files:**
- Modify: `dcf.py:612-622` (`Assumptions`), `dcf.py:757-768` (`_workbook`), `xlsx_model.py:639-694` (`_dcf_sheet`)
- Test: `tests/test_comps.py`

**Interfaces:**
- Consumes: refs dict from Task 4.
- Produces: `Assumptions.peers: str = ""`; `a["tv"]["source"]` ∈ {1, 2, 3} (default 1) and `a["tv"]["multiple"]` = the
  typed multiple. `_workbook` calls `comps(sym, peers=a.peers)`.
- Produces: `_dcf_sheet(ws, fin, a, g, H, nm, comps_refs: dict | None)`. With refs: row 16 becomes
  `C16 "Exit Multiple Source (1 = Peer Median LTM, 2 = NTM, 3 = Typed):"`, `F16 "1 / 2 / 3"`, `G16` input box =
  source, `H16` input box = typed multiple (MULT format); `G13` (black formula) =
  `=IF(ISNUMBER(CHOOSE($G$16,<ltm>,<ntm>,$H$16)),CHOOSE($G$16,<ltm>,<ntm>,$H$16),$H$16)` (Review Focus 5). Without refs:
  G13 stays the typed input box, row 16 stays empty. No other row moves.

- [ ] **Step 1: Write failing tests**
  - `test_dcf_link_formula`: workbook with comps fixture → `MSFT_DCF!G13` contains `CHOOSE($G$16,` and both refs,
    `G16 == 1`, `H16 ==` the typed multiple, and the formula starts with `=IF(ISNUMBER(` and ends with `,$H$16)`
    (Review Focus 5 fallback).
  - `test_dcf_no_comps`: `comps_data=None` → `G13` is a number, `G16` empty.
  - `test_assumptions_peers_default`: `Assumptions(**minimal)` has `peers == ""`.
- [ ] **Step 2: Run** — expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** — expect PASS. Then export MSFT with source 1, 2 and 3 and run `recalc_xlsx.ps1` on
  `MSFT_DCF!G13, MSFT_DCF!G27` — 0 errors on every sheet; G13 equals LTM median / NTM median / typed respectively.

### Task 6: Page DCF tab follows the same switch

**Files:**
- Modify: `static/dcf.js` (defaults ~line 87, `compute()` ~103-195, `tvForm` ~347, `exportXlsx` ~458, AI action ~549)

**Interfaces:**
- Consumes: `/api/dcf/comps?symbol=&peers=` (Task 3) with peers from `localStorage["comps:peers:" + sym]`.
- Produces: `multipleFor(a, comps) -> number` = `{1: comps.median.evEbitda, 2: comps.median.evEbitdaNtm, 3:
  a.tv.multiple}[a.tv.source ?? 1]`, falling back to `a.tv.multiple` when that median is null (Review Focus 5).
  `compute(a)` uses it wherever `a.tv.multiple` is used today (`tvX`, `xCols`). `F.comps` holds the fetched comps.
  The export body adds `peers` (the saved peer string). AI action `tv_multiple` also sets `a.tv.source = 3`.
- UI: under "Exit EV / EBITDA" in `tvForm`, a three-button switch "Peer LTM · Peer NTM · Typed" (same style as
  `tvMethod`), showing the median in use; the typed field is editable only on Typed.

- [ ] **Step 1: Implement.**
- [ ] **Step 2: Verify in the running app** (restart server, Ctrl+R): MSFT Valuation (DCF) tab, exit-multiple method,
  each switch position; note the page's value per share, export, recalc with `recalc_xlsx.ps1` → `MSFT_DCF!G27`
  equals the page to the cent for all three. No console errors.

### Task 7: Comps tab on the Quote page

**Files:**
- Modify: `static/filings.js:279-354` (`renderCompsPane`), `static/style.css` (append to the comps section only)

**Interfaces:**
- Consumes: `comps()` dict from Task 3 (`peers`, `target`, `stats`, `impliedGrid`).

- [ ] **Step 1: Implement**: table columns Ticker, Company, Price, Mkt Cap, EV, then EV/Rev, EV/EBITDA, P/E each with
  LTM | NTM sub-columns, then Rev Growth, EBITDA Margin; NM shown as "NM"; Min, 25th, Mean, Median, 75th, Max rows;
  target row; implied price tiles for the LTM and NTM medians of each multiple; footnote matching the Excel one; a
  currency label per row when peers mix currencies.
- [ ] **Step 2: Verify in the running app**: MSFT and ENB.TO Comps tabs; edit peers to add a loss-maker and a TSX name
  to an MSFT list → NM shows and stats change; page medians equal the Excel Median row (Task 4 recalc). No console
  errors.

### Task 8: Final check and docs

**Files:**
- Modify: `README.md` (Financials & DCF section: comps sheet, NTM method, exit multiple switch), `HANDOFF.md` (a "Done"
  entry under Next steps, and the GoodWill / `desktop.py` / Wealthsimple sync facts missing from "What it is")

- [ ] **Step 1: Run** `tests\test_comps.py` — all PASS.
- [ ] **Step 2: ENB.TO end to end**: export, recalc → 0 errors; CAD shown; NTM present or NM where Yahoo has none.
- [ ] **Step 3: Update README and HANDOFF.**
