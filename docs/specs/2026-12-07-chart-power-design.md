# Advanced chart power features (design, approved 2026-12-07)

## Why
Move the Quote page's advanced chart (`static/tchart.js`) closer to TradingView for the user's own analysis and
practice: relative-value charts, practising setups without seeing the future, anchored VWAP, and faster controls.

## Goals
Custom formulas, bar replay with paper trading, anchored VWAP, right-click menu and hotkeys.

## Non-goals / anti-goals
- No real orders from replay.
- No charting library: keep the canvas chart.
- Hotkeys must never fire while typing in an input.

## Decisions (user)
- **Formulas:** full arithmetic, not just ratios.
- **Replay:** with paper trades.
- The rest as proposed (accepted): anchored VWAP with several anchors and optional bands; right-click menu; hotkeys.

## Design
**Formulas**
- Typed into the chart search or the Compare box: symbols, numbers, `+ - * /`, brackets. Examples: `GC=F/SI=F`,
  `XLY/XLP`, `^GSPTSE/^GSPC`, `2*RB=F*42+HO=F*42-3*CL=F`.
- The browser fetches `/api/bars` for each symbol, aligns bars by timestamp (only times present in every leg), and
  evaluates the formula. A plain `A/B` keeps OHLC candles (o/o, h/h, l/l, c/c, as TradingView does); any other formula
  is a line from closes. No volume.
- Hyphens: Yahoo symbols contain `-` (BTC-USD, BRK-B), so a hyphen directly between letters stays part of the
  symbol; subtraction between two symbols needs spaces (`CL=F - GC=F`). Shown as a hint under the search box
  (Claude's call).
- Indicators, drawings, compare and export work on the result. Saved like a symbol (`tc:cmp:` / `tc:draw:` keyed by
  the formula text).

**Replay + paper trades**
- Start from a toolbar button (then click a bar) or "Start replay here". Bars after the cursor are hidden, including
  from indicators.
- Step (`→`), play/pause (`Space`), speed 1–10 bars per second.
- Buy / Sell / Close fill at the **next bar's open**. Size in shares or dollars. Running P&L, open position line.
- End of session: trades, win rate, return; sessions saved in localStorage (`tc:replay:v1`).

**Anchored VWAP**
- Toolbar tool: click a bar to anchor. Several anchors per symbol, each with optional ±1σ / ±2σ bands; editable colour,
  removable. Saved per symbol like drawings. VWAP = Σ(typical price × volume) / Σ volume from the anchor bar; hidden
  for series without volume (yields, formulas) with a note.

**Right-click menu**: Add alert at $X (existing alerts API), Horizontal line at $X, Copy price, Anchor VWAP here,
Start replay here, Reset view.

**Hotkeys**: `F` full screen, `Alt+H` horizontal line, `Alt+T` trend line, `Alt+F` Fibonacci, `Alt+V` anchored VWAP;
in replay `→` step, `Space` play/pause. Ignored while an input, select or textarea has focus.

## Left to the builder
Toolbar icons and replay control layout, in the chart's current style.

## Check
NVDA/AMD candles match a hand calculation on three dates; crack spread line; replay hides the future from RSI and
moving averages; a paper buy fills at the next open; AVWAP matches a hand calculation on 5 bars; every hotkey and menu
item works; no console errors.
