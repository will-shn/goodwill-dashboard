# Comps with LTM + NTM, linked to the DCF (design, approved 2026-12-07)

## Why
The user values stocks with a DCF and peer comps. The Excel export's comps sheet should look like their own
comps template (Lockheed Martin example), show LTM and NTM figures, and feed the DCF's exit multiple.

## Goals
- `{T}_Comps` sheet laid out like the user's Lockheed example, with LTM and NTM side by side.
- The DCF sheet's Terminal EV / EBITDA Multiple can come from the comps.
- Page and Excel agree: the Quote page's Comps tab and DCF tab show the same numbers as the workbook.

## Non-goals
- Paid estimate data, or anything that needs an account.
- Changing peer selection logic (auto peers stay as they are).

## Decisions (user)
- **NTM EBITDA** = consensus NTM revenue × the company's LTM EBITDA margin, labelled "derived".
- **DCF link:** a switch cell next to G13: 1 = peer median LTM EV/EBITDA, 2 = peer median NTM, 3 = typed value.
  Default 1.
- **Layout:** one table, LTM | NTM columns side by side for each figure and multiple.

## Design
**Data (`dcf.py` `comps()` / `_comps_row`)**
- Per company: price, diluted shares, total debt, cash, LTM revenue / EBITDA / net income / EPS (already from the
  screener universe).
- NTM revenue and NTM EPS: yfinance `revenue_estimate` and `earnings_estimate`, rows `0y` and `+1y`, blended by the
  fraction of the current fiscal year still to come (from Yahoo's fiscal year end dates). NTM net income = NTM EPS ×
  diluted shares. NTM EBITDA = NTM revenue × LTM EBITDA margin.
- Estimates fetched in parallel, cached 6 h per ticker (`cache.saved`, JSON only).
- The export request carries the page's custom peer list (`comps:peers:SYM` in localStorage) so Excel uses the same
  peers.

**Excel (`xlsx_model.py` `_comps_sheet`)**
- Columns: Company, Ticker, Share Price, Shares Out, Market Cap, Total Debt, Cash, Enterprise Value, then Revenue,
  EBITDA, Net Income (LTM | NTM each), then EV/Revenue, EV/EBITDA, P/E (LTM | NTM each).
- Inputs blue; Market Cap (= price × shares), EV (= cap + debt − cash) and all multiples are formulas.
- Stats over peers only: Minimum, 25th Percentile, Mean, Median, 75th Percentile, Maximum (`QUARTILE.INC` etc.).
  Negative or missing multiples show "NM" and are excluded.
- Target row, then an Implied Valuation grid (each stat × each multiple → implied share price), then the Implied
  Share Price box: LTM net income × median P/E → implied equity value → ÷ diluted shares → implied price vs current
  → implied upside.
- Existing house style (Avenir Next LT Pro, navy bands, blue inputs / black formulas / green links).

**DCF sheet (`_dcf_sheet`)**
- G13 becomes `=CHOOSE(source, comps LTM median, comps NTM median, typed)`, falling back to typed when the chosen
  median is NM. The source (1/2/3) and the typed multiple go in row 16 (G16, H16), the spacer row above Current
  Equity Value, so no other row of the template moves (Claude's call). Without a comps sheet G13 stays the typed
  input as today.

**Page**
- Valuation (DCF) tab gets the same LTM / NTM / Typed exit-multiple switch so `compute()` in `dcf.js` stays in step
  with the workbook.
- Comps tab gets the LTM / NTM columns and the Min–Max stats (Claude's call).
- Mixed-currency peers: each row stays in its own currency with a currency column; multiples are currency-neutral
  (Claude's call).

## Check
MSFT and ENB.TO: workbook recalculated in Excel via COM with 0 errors, page and Excel give the same DCF value for each
switch setting, NTM figures match a hand calculation from Yahoo's estimates.
