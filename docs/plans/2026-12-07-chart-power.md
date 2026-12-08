# Chart power features Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Custom formulas, bar replay with paper trades, anchored VWAP, a right-click menu and hotkeys in the Quote
page's advanced chart.

**Architecture:** Pure logic (formula parser and evaluator, bar alignment, AVWAP, replay slicing, paper-trade engine)
lives in a new `static/tchart-ext.js` that works both in the browser (`window.TCX`) and in Node (`module.exports`),
so `tests/test_chart.js` can run it with plain `node`. `static/tchart.js` wires it into the canvas chart; `quote.js`
and `common.js` learn that a formula is a valid "symbol".

**Tech Stack:** plain JS, canvas, Node 24 for tests (no packages).

**Spec:** `docs/specs/2026-12-07-chart-power-design.md`

## Global Constraints
- No real orders from replay. No charting library. Hotkeys never fire while an input, select or textarea has focus.
- Formulas: symbols, numbers, `+ - * /`, brackets. A hyphen directly between letters stays part of the symbol;
  subtraction between symbols needs spaces. Plain `A/B` keeps OHLC (o/o, h/h, l/l, c/c); anything else is a close line.
  No volume. Bars aligned by timestamp (only times in every leg; by day for daily bars).
- Formula results are saved like a symbol (`tc:cmp:` / `tc:draw:` keyed by the formula text).
- Replay: bars after the cursor hidden, including from indicators; `→` step, `Space` play/pause, speed 1–10 bars/s;
  Buy/Sell/Close fill at the next bar's open; size in shares or dollars; sessions in `tc:replay:v1`.
- AVWAP = Σ(typical × volume) / Σ volume from the anchor bar, ±1σ/±2σ optional; hidden without volume (with a note);
  several anchors per symbol, colour editable, removable, saved per symbol.
- Menu: Add alert at $X (existing `/api/alerts`), Horizontal line at $X, Copy price, Anchor VWAP here, Start replay
  here, Reset view. Hotkeys: `F`, `Alt+H`, `Alt+T`, `Alt+F`, `Alt+V`, and `→`/`Space` in replay.

## Review Focus
1. A formula leg that Yahoo can't find: the chart must say which symbol failed, not spin or throw.
2. A formula whose divisor is zero on some bar (e.g. a spread through zero then divided): drop that bar, no `Infinity`.
3. Replay on an intraday interval, then switching interval or symbol: replay must end cleanly, no stale slice.
4. AVWAP anchored on a bar before the loaded history after an interval change: anchor by time, skip if out of range.
5. `Space`/`→` while the page scrolls or a popup input has focus: no hijack outside replay or inside inputs.

---

### Task 1: Pure logic in `static/tchart-ext.js`

**Files:** Create `static/tchart-ext.js`, `tests/test_chart.js`.

**Interfaces (Produces):**
- `tokenize(text) -> [{k:"num"|"sym"|"op"|"(" |")", v}]`, `parseFormula(text) -> {ast, symbols, ratio}` (throws
  `Error` with a readable message), `isFormula(text) -> bool`.
- `alignBars(legs: {SYM: bars}, order: [SYM], intraday) -> {t, legs: {SYM: {o,h,l,c}}}`.
- `evalFormula(parsed, aligned) -> {t,o,h,l,c,v}` (non-finite bars dropped).
- `async formulaBars(text, interval, fetchBars(sym, iv)) -> /api/bars-shaped object` with `formula: true`, `ratio`.
  A failing leg rejects with `Error("No bars for SYM")`.
- `avwap(d, i0) -> {v, u1, l1, u2, l2}` (null before the anchor and while volume is 0).
- `sliceBars(d, n) -> d'` (every per-bar array cut to `n`).
- Paper engine: `rpNew(start)`, `rpOrder(st, side, size)`, `rpStep(st, d)`, `rpStats(st, lastClose)`.

- [ ] Write tests: tokenizer hyphen rule (`BTC-USD`, `BRK-B`, `CL=F - GC=F`, `XLY-1`), precedence
  (`2*RB=F*42+HO=F*42-3*CL=F`), brackets and unary minus, errors (`(A`, `A +`, empty), ratio detection
  (`GC=F/SI=F` true, `2*A/B` false), alignment intersection (intraday exact, daily by day across time zones),
  NVDA/AMD OHLC ratio on three bars, crack spread hand value, divide-by-zero bar dropped, failing leg message,
  AVWAP 5-bar hand calc with σ, sliceBars, paper buy fills at next open, dollars sizing, close and win rate.
- [ ] Run `node tests/test_chart.js` → FAIL (module missing).
- [ ] Implement; run → PASS.

### Task 2: Formulas in the chart and Quote page
**Files:** `static/tchart.js`, `static/quote.js`, `static/quote.html`, `static/common.js`.
- `barsFor(symbol, iv)` in tchart.js: formula → `TCX.formulaBars`, else `/api/bars`; used by `loadBars`, `loadCmp`,
  the live refresh and split panes.
- Quote page: a formula skips `/api/quote`; header shows the formula, type "Formula", only the Chart tab.
- Header search: Enter on a formula goes straight to the formula's quote page; the dropdown shows the hint.
- Verify: `quote.html?s=NVDA/AMD#chart` candles equal hand ratios on three dates; crack spread line; no console errors.

### Task 3: Replay + paper trades
**Files:** `static/tchart.js`, `static/style.css`.
- Toolbar Replay button → "click a bar to start"; replay bar under the top bar: step, play/pause, speed 1–10,
  Buy, Sell, Close, size input with shares/$ toggle, P&L, Exit (saves session to `tc:replay:v1`, shows summary).
- `D` = `TCX.sliceBars(FULL, cursor+1)` then `calcAll()`; live refresh and interval change end replay.
- Verify: RSI/SMA last value equals the full-data value at the cursor bar, not later; buy fills at next open.

### Task 4: Anchored VWAP
**Files:** `static/tchart.js`.
- Tool `avwap` in the toolbar (one click anchors by time); anchors in `tc:avwap:SYM` as `{t, color, bands}`; legend
  rows to toggle bands, change colour, remove. No volume → note in the legend.
- Verify: values equal the hand calc for 5 bars from the anchor.

### Task 5: Right-click menu + hotkeys
**Files:** `static/tchart.js`, `static/style.css`.
- `contextmenu` on the main pane → menu with the six items; alert POSTs `/api/alerts` (`>=` above last, `<=` below).
- Hotkeys in the document keydown, skipped in inputs.
- Verify: each item and hotkey in the browser.

### Task 6: Docs
README chart section + HANDOFF "Done" entry.
