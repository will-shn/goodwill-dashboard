# Markets dashboard

A personal markets dashboard: holdings across accounts, a market strip, US and Canadian macro calendar, and regional news. FastAPI backend, plain HTML/CSS/JS frontend.

## Run

```powershell
.\.venv\Scripts\python.exe -m uvicorn server:app --port 8000
```

Then open http://localhost:8000.

**Speed:** the slow endpoints (Just released, calendar, big news, earnings, headlines, the fixed-income summary) are
saved in `cache/` (`cache.py`). They answer at once from the last copy, even right after a restart, and refresh in the
background; a response with `"stale": true` makes the page ask again a few seconds later. The server warms them at
startup and rebuilds Just released every 10 minutes. The app opens `127.0.0.1` rather than `localhost`, which on
Windows costs ~0.2 s per connection (IPv6 is tried first). Pages link to `file.js?v=<modified time>`, so a changed
file is never served from an old browser cache.

**As an app:** the "Markets" Start menu shortcut (pin it to the taskbar) runs `launch.ps1`, which starts the server in
the background if it isn't already running and opens the dashboard in its own Edge window (separate profile in
`%LOCALAPPDATA%\MarketsDashboard`). Closing the window stops the server it started. Server output goes to
`server.log` / `server.out.log`. The icon is `static/app.ico` (the pages use `static/icon.png`).

First time on a new machine: `python -m venv .venv` then `.\.venv\Scripts\python.exe -m pip install -r requirements.txt`.

## Sharing (Tailscale Funnel)

`start.ps1` runs the server on this PC only (127.0.0.1:8000). `tailscale funnel --bg 8000` relays it to a public
`https://<pc-name>.<tailnet>.ts.net` link that anyone can open, while this PC is on and the server is running.
`tailscale funnel reset` turns the link off.

A Windows logon task, "Markets dashboard", runs `start.ps1 -Log` hidden 30 s after you sign in (output in
`server.log`; it keeps running on battery and restarts up to 5 times if it crashes). After changing Python code,
restart it so the shared copy picks the change up (static files are served fresh without a restart):

```powershell
powershell -ExecutionPolicy Bypass -File restart.ps1
```

Remove it with `Unregister-ScheduledTask "Markets dashboard"` (then stop the Python process on port 8000 or sign out). The Claude preview runs a separate dev copy on port 8001.

Visitors are read-only: anything that arrives through a proxy (public host name or forwarding headers) can't change
the watchlist or indicator bar (the server answers 403), and the pages hide the edit controls. Editing works only at
http://localhost:8000 on this PC.

## Setup

- **FRED key** (US calendar): copy `.env.example` to `.env` and paste your key after `FRED_API_KEY=`. `.env` is git-ignored.
- **Holdings**: edit `holdings.json` when you buy or sell (`quantity`, `cost` = total book cost, optional `bought` = purchase date so the performance chart starts there, optional `exposure` = the currency a fund really moves with, e.g. `USD` for unhedged VFV). The current file is a model $1M CAD portfolio (XIC 750K / VFV 250K, bought at the Dec 31, 2025 close); the previous holdings are in `holdings.previous.json`.
- **Canadian dates and FOMC**: add each month's dates to `calendar_manual.json`. Canadian lines find their data by
  name (`CA_NAME_KEYS` in `server.py`: Labour Force Survey, CPI, GDP by industry, Merchandise trade, Building permits,
  Manufacturing sales, Wholesale trade, Retail trade), so a new month's line needs no `key`.

## Data sources

| Panel | Source | Freshness |
|---|---|---|
| Prices, charts | Yahoo Finance (`yfinance`) | Polled every 15 s while markets are open |
| CA 10Y, BoC rate | Bank of Canada Valet API | Daily |
| CA CPI, jobs, GDP | Statistics Canada WDS API | On release |
| US releases and values | FRED API | On release |
| News | Google News RSS, one search per region | Every 5 min |
| Financial statements | Yahoo Finance (`yfinance`), annual (4–5 years) and quarterly (5 quarters) | Cached 12 h |
| Segments, debt maturities, leases | SEC EDGAR XBRL (US filers: 10-K / 20-F / 40-F), no key | Cached 24 h |

Gold is priced from COMEX gold futures (GC=F) × USD/CAD, so it differs slightly from a broker's spot price.

## Fixed income (`/rates.html`) and FX & Commodities (`/cc.html`)

Both tabs share `macro.js`; `<body data-page>` decides which sections load.

- **Fixed income:** two market cards at the top (`qcard.js`, same layout as Home's index card): US 10-year (^TNX)
  and Canada 10-year (CA10Y) by default. **Change** on either card swaps it to a quick pick (US 5Y/10Y/30Y/13-week,
  Canada 10Y, TLT, IEF, XBB), any on-the-run Treasury bill/note/bond, or anything found by search (Yahoo symbols plus
  Treasuries by CUSIP, maturity year or coupon). Each card keeps its own choice and range in `localStorage`
  (`fiCardA`, `fiCardB`). A Treasury's chart is its daily yield from TreasuryDirect FedInvest prices
  (`/api/screener/bond/{cusip}/history`, 5D–1Y): one table per business day, fetched once in the background and
  kept in `cache/fedinvest/`, so the first 1Y view takes a few minutes and the card notes how many days are left.
  Then: cycle read by region (US, Canada, euro area/ECB, UK/BoE, Japan/BoJ; toggle any mix) → yield curves (US, Canada, euro AAA; today vs 1M/1Y with bear/bull steepening/flattening
  labels; click a curve to open it in the curve analyzer) → Fed path from fed funds futures and key spreads (with a
  5-year range bar) → tiles for central banks, growth, inflation, labour, rates, the euro area/UK/Japan, sovereign spreads and credit.
  Each region's cycle read applies the same rules: OECD leading indicator for growth (Chicago Fed index for the US), core
  inflation vs 2%, a Sahm-style unemployment rule, short yield minus the policy rate, the past month's curve move, and
  credit spreads where free data exists. UK policy pricing uses the 5Y gilt (no free daily 2Y).
- **FX & Commodities:** "FX vs its drivers" (any two series on two axes, with presets such as USD/CAD vs the US−Canada 2Y
  gap or gold vs real yields; shows level and weekly-change correlation and the typical sensitivity), the oil futures
  curve, one-month movers, and tiles for FX, commodities and risk.
- **Curve analyzer** (`/curves.html`, `?c=US|CA|EU`, `?s=<preset>`): overlay any mix of curves and dates (presets or
  a custom date) as yields or as bp change vs today; build spreads (A − B) and butterflies (2 × body − wings) from
  any curve and tenor, including cross-country legs, with z-score and percentile over the chosen window; and a
  tenor-by-tenor spread matrix (level, 1M change or 2-year z-score; click a cell to chart it). Built from
  `/api/macro/curvepanel`, which returns ~6 years of daily yields per curve. Your spreads and overlay choices are saved
  in the browser.

`/macro.html` redirects to the Fixed income tab. Code is in `macro.py` (`/api/macro`, `/api/macro/series`,
`/api/macro/curves`, `/api/macro/curvepanel`, `/api/macro/fedpath`, `/api/macro/oilcurve`). To add an indicator, add one
`add(...)` line to its catalogue. Data comes from FRED, Bank of Canada Valet, Statistics Canada, the ECB Data Portal and
Yahoo Finance. Not covered because there's no free source: PMIs/ISM, swap rates and spreads, cross-currency basis, FX
option vols, surprise indices, term-premium estimates, daily EGB yields.

## Pages

| Page | URL | What's on it |
|---|---|---|
| Home | `/` | The big news (left), what's coming up and headlines (middle), a chart of any ticker (right), portfolio glance |
| Portfolio | `/portfolio.html` (`#journal`, `#income`) | Overview: holdings, performance of your current mix vs S&P 500 and TSX, risk (volatility, drawdown, beta), exposure, concentration, today's contributors, and the **Risk lab** (Sharpe/Sortino, up/down capture, share of risk vs weight per holding, correlation heatmap, rolling beta; `pfrisk.py`, `/api/portfolio/risk`). Journal and Income & Rebalance tabs (see below) |
| Equities | `/equities.html` (`?view=market`, `?view=earnings`, `?view=superinvestors`) | Editable watchlist (saved in `watchlist.json`), chart and stats, economic calendar, regional news; **Earnings hub** (`?view=earnings`, `earnings_hub.py`): next 6 weeks of reports for your holdings, watchlist and large caps with the options-implied move vs the usual move, beat rate, past reactions, "Just reported", and an .ics export |
| Screener | `/screener.html` (`#etfs`, `#treasuries`, `#bond-etfs`) | Stock, ETF and bond screeners (US Treasuries, US and Canadian bond ETFs): filters, preset screens, column sets, CSV export |
| Options | `/options.html` | Options lab: volatility smile, term structure and surface (grid or 3D), expected moves, implied vs realized vol, put-call parity, strategy builder |
| Fixed income | `/rates.html` | Cycle read, curves, Fed path, key spreads, rates and credit indicators |
| Curve analyzer | `/curves.html` | Curve overlays, spread/butterfly builder, spread matrix |
| FX & Commodities | `/cc.html` | FX vs drivers, oil curve, movers, FX/commodity/risk indicators |
| Quote | `/quote.html?s=SYMBOL` | Any ticker: chart, stats, technicals, news; **Chart** tab (`#chart`) with the advanced chart |
| Treasury | `/bond.html?cusip=CUSIP` | One US Treasury, opened from the screener's Treasuries list: yield, price, risk, curve position, scenarios, cash flows, auctions |
| Financials & DCF | Tabs on `/quote.html?s=SYMBOL` (`#financials`, `#segments`, `#dcf`) | Stocks only: full statements, segments and debt, a driver-based 3-statement forecast and DCF, Excel export with live formulas. Old `/dcf.html?s=` links redirect |
| News | `/news.html` | Headlines filtered by country/region and topic (asset class, commodity, sector, earnings/M&A/IPOs) |
| Workspace | `/workspace.html` | Build your own pages from movable, resizable panels |

**The big news** (`home.py`, `/api/bignews`): Google News groups each top business story with related articles from other
outlets. Stories rank higher when more outlets cover them, when they sit near the top of the US and Canadian business
feeds, and when they lead both; separate clusters about the same event are merged when their headlines share key names.

**Earnings** (`/api/earnings`): next report dates and EPS estimates from Yahoo for your stocks plus ~75 large US and
Canadian companies (edit `WATCH` in `home.py`).

**Just released** (`/api/released`, Home, above Coming up): the last 3 days of data releases and reported earnings,
newest first, filtered by the same region chips. Data: actual vs previous, a link to the official release (`OFFICIAL`
in `server.py`; StatCan's The Daily for Canada) and the first news story published after it. Earnings: reported EPS vs
the estimate (US from Yahoo's earnings calendar: your stocks, `WATCH`, or $20B+; Canadian `WATCH` names one by one),
beat/miss at ±1%, the first story about the results, and the quote page.

**Actual vs previous** (calendar, Coming up, Just released): FRED and StatCan say when their latest value was published,
so a print is an event's actual once it was published on or after the event's day; series that can't say (policy
rates) fall back to "the event passed and the data was fetched at least an hour later".

**Consensus** (`CONSENSUS` in `server.py`): US and Canadian releases (jobs, claims, JOLTS, CPI, PPI, core PCE, GDP,
retail sales, UMich, industrial production, housing starts, Fed and BoC decisions; Canada's merchandise trade balance,
building permits, manufacturing, wholesale and retail sales, from StatCan's `STATCAN_VECTORS`) get the consensus
forecast from the same weekly feed (current week only), plus the report's other expected numbers (unemployment rate, wages, core CPI…).
Once out, Just released and Coming up show the print vs the forecast with Above/Below, green when that's good news
(more jobs, lower unemployment), grey where neither (inflation, rates). A headline is only compared when its units
match our print; Canadian CPI's consensus is m/m, so it's shown as "also expected".

**Release history pop-up**: click any US/Canadian release or policy decision in Coming up, Just released or the
Equities calendar to chart its history (2Y / 5Y / 10Y / Max), as a line or bars (the choice is remembered per
release; changes like payrolls and GDP default to bars). `/api/release-history?key=&range=`, from FRED, Statistics
Canada and the Bank of Canada (`RELEASE_SERIES` in `server.py`), cached 6 hours. Euro-area, UK and Japanese releases
from the weekly feed are matched by title (`FEED_SERIES`): CPI and core CPI, euro and German HICP m/m, unemployment,
GDP q/q, UK monthly GDP (ONS). Releases with no free history (PMIs, ZEW, Ifo, sentiment surveys) stay unclickable;
add a line to `FEED_SERIES` to cover another.

**Export** (header button, every page except Options; `export.py`, `POST /api/export`): every chart on screen,
including an open pop-up, as **Excel** (a contents sheet, then one sheet per chart with the data and a native Excel
chart) or **PowerPoint** (one slide per chart, native and editable). FX vs drivers goes on two scales: a right-hand
axis in Excel, two stacked charts in PowerPoint. Pages register their charts with `registerChart` in `common.js`;
Fixed income tile sparklines aren't included (open a tile to export its full chart).

**News** (`newsfeed.py`, `/api/newsfeed?geo=&topic=&q=&hours=`): a pool of ~50 Google News searches (one per
country, region and topic), refreshed every 15 minutes. Each headline is tagged with what its search was for plus the
countries and topics its title mentions (`COUNTRIES` and `TOPICS` patterns), so filters pick from the pool: places
match any chosen place, topics any chosen topic, and both must match when both are set. Choosing a place and a topic
also runs a combined search for each pair (Japan AND bonds), kept 15 minutes, so narrow filters still fill up. Click a
tag on a story to filter by it. Filters are remembered in the browser.

**Reader** (`reader.py`, overlay in `common.js`): clicking a headline (Home, Equities, News, Workspace, quote pages)
opens it in a tab inside the app instead of a browser. Tabs stay open across pages until closed (the "Reader · n"
button reopens them; middle-click a tab to close it). Google News links are redirects that can't be followed without
Google's private API, so the server looks the headline up in Bing News' public RSS search and reads the best copy: the
same outlet first, otherwise a syndicated copy (MSN, Yahoo…, shown as "read via"), skipping copies dated more than 10
days back (older stories with similar headlines). Text comes from trafilatura; articles are cached 12 hours. Paywalled
or bot-blocking sites give a preview or nothing, and the reader says so. Export: Word (`POST /api/reader/export`,
python-docx), PDF (the print dialog's "Save as PDF") or Markdown. "Open original" and every other outside link open in
your default browser (`POST /api/reader/open`, only from this computer) rather than the Markets window's own Edge
profile. Ctrl-click still opens links the usual way.

**Big news outlets**: click a big-news story to list every outlet covering it, each marked Free, Metered or Paywall
(the outlet's usual policy, from `PAYWALL`/`METERED` in `reader.py`), free first, with Read here and open-in-browser.

**Workspace** (`workspace.js`): pages of panels on a 12-column grid. Drag a panel by its title bar, resize it from the
bottom-right corner (panels below move out of the way and everything packs upward), ⚙ for its settings, ✕ to remove
(with Undo). Panels: price chart (any symbol, range buttons; "linked" charts follow clicks in quote monitors), quote
monitor, news feed (same filters as News), economic indicator (any release from the pop-up, or any of the Fixed income
page's ~115 series, line or bar), data point (a price or an indicator in large type with a sparkline), economic
calendar, yield curve (US, Canada, euro area: now vs 1M and 1Y ago) and notes. "+ Page" adds a page (blank or the
starter layout); double-click a page tab to rename, reset or delete it. Lock layout stops accidental drags. Layouts
are saved in the browser (localStorage `ws:v1`), so the Markets window and another browser each keep their own.
Export on this page saves its charts like any other page. New endpoints: `/api/quotes?symbols=` (batch quotes) and
`/api/ws/catalog` (the indicator list).

**Top bar**: click the pencil to edit. Drag tiles to reorder, × to remove, click a name to rename, search to add any
ticker, Reset for the defaults. Saved in `strip.json` (shared by Home and Portfolio).

**Economic calendar** (`/api/calendar`): US releases from FRED, Canadian releases and Fed/BoC decisions from
`calendar_manual.json`, ECB/BoE/BoJ decisions from their official 2026–27 schedules (also in that file), and euro-area,
UK and Japanese data for the current week from a free weekly feed (with consensus forecasts). Five region toggles on the
Equities page and on Home; the choice is shared.

**Extra data sources** for the euro area, UK and Japan: Bank of England database (Bank Rate, gilt par yields), Japan
Ministry of Finance (JGB curve), ONS (UK CPI), ECB Data Portal (euro unemployment), FRED (OECD leading indicators, euro
HICP, UK/Japan unemployment) and DBnomics (Statistics Japan CPI). The curve analyzer also covers UK gilts and JGBs.

## Markets and instrument pages (`mkt.js`, `qextra.js`; backend `instruments.py`, `/api/instr/*`)

- **FX & Commodities page** now opens with: a **Currencies** table (majors, crosses, emerging; price, 3-month
  sparkline, 1D 1W 1M YTD 1Y, 52-week range; click a column to sort), a **currency converter**, **currency strength**
  (each currency's average move against the other majors over 1D, 1W or 1M), a **cross-rate matrix** shaded by today's
  change, a **Commodities** table (25 front-month futures: energy, metals, grains, softs, livestock) and a **Crypto**
  table. Every row, cross rate, tile and one-month mover opens the instrument's own quote page (`/api/instr/markets`,
  cached 5 minutes).
- **Quote page extras**, by kind:
  - FX pair: converter (swap direction), the two currencies and central banks, pip size and value, related pairs.
  - Futures: contract specs (exchange, size, unit, tick, value of one contract), the **futures curve** for the next 12
    listed months against a week ago with a contango / backwardation label, related commodities.
  - Crypto: related coins.
  - Everything: **seasonality**, monthly returns by calendar year for up to 15 years (bp for yields), with each
    month's average and how often it was up.
  - Stocks: **analyst ratings** (consensus, buy/hold/sell split and its last 4 months), **12-month price target**
    range, **earnings** (estimate vs actual for the last 8 quarters, next report and estimates), **upgrades and
    downgrades**, **ownership** (insiders, institutions, top holders) and **peers** (largest companies in the same
    industry, from the screener). Cached 6 hours per stock.
- **Equities page**, below the watchlist: a **market heatmap** of the largest 100 / 300 / 600 US or Canadian
  companies grouped by sector and sized by market cap, coloured by today's change, 52-week change or distance from
  the 52-week high; **market movers** (gainers, losers, most active by dollar volume, unusual volume, near highs;
  companies worth $2B+ US or $500M+ Canada); **sectors today** (market-cap weighted) and advance/decline breadth. From
  the screener universe, so prices refresh every 15 minutes.

## Advanced chart (Chart tab on the Quote page: `tchart.js`, bars from `/api/bars`)

Every Quote page (stocks, ETFs, indices, yields, FX, crypto) has a **Chart** tab (`quote.html?s=AAPL#chart`); the
Summary chart's **Advanced chart ›** link opens it. A canvas chart in the style of TradingView:

- **Intervals:** 1m, 5m, 15m, 30m, 1H, 1D, 1W, 1M. Ranges at the bottom (1D, 5D, 1M, 3M, 6M, YTD, 1Y, 5Y, All) pick a
  matching interval and fit the view. History: 7 days of 1m bars, 60 days of 5–30m, 2 years of 1H, all of daily and up.
  Split-adjusted, not dividend-adjusted. Intraday and daily bars refresh every 20 s while the market is open.
- **Chart types:** candles, hollow candles, Heikin Ashi, OHLC bars, line, area, baseline. Volume under the price.
- **Scales:** linear, log, percent; drag the price axis to stretch it, double-click it (or **auto**) to fit again.
- **Navigation:** wheel or pinch to zoom around the cursor, drag to pan, drag a pane's top edge to resize the panes.
- **Compare:** add up to 6 symbols (search box); the chart switches to % change from the first bar in view.
- **Indicators (24), each with editable settings, colour, hide and remove:** on the price: SMA, EMA, WMA, Bollinger
  Bands, Keltner Channels, Donchian Channels, Ichimoku Cloud, Parabolic SAR, Supertrend, VWAP (session, with optional
  bands; intraday only), Volume with average. In panes: RSI, MACD, Stochastic, Stochastic RSI, ATR, ADX/DMI, CCI,
  Williams %R, OBV, MFI, Rate of Change, Chaikin Money Flow, Aroon. All computed in the browser.
- **Drawing tools** (left toolbar): trend line, ray, horizontal line (with price tag), vertical line, rectangle,
  Fibonacci retracement, measure (price change, %, bars and time), text note; magnet snaps to open/high/low/close.
  Click-click or click-drag to draw; click a drawing to select it, drag its handles or body, Delete removes it,
  Esc cancels. Hide all / remove all buttons.
- **Full screen** button (browser full screen; falls back to filling the window).
- **Custom formulas:** type one into the header search or the Compare box: symbols, numbers, `+ - * /` and brackets,
  e.g. `GC=F/SI=F`, `XLY/XLP`, `^GSPTSE/^GSPC`, `2*RB=F*42+HO=F*42-3*CL=F` (crack spread). It opens
  `quote.html?s=<formula>#chart` (Chart tab only). Each leg's bars come from `/api/bars` and are lined up by time
  (by day for daily bars, so New York, UTC-crypto and Tokyo bars meet on the same date; only dates in every leg). A
  plain `A/B` keeps candles (o/o, h/h, l/l, c/c); any other formula is a line of closes. No volume. A hyphen with a
  letter on each side is part of a symbol (`BTC-USD`, `BRK-B`), so subtraction needs spaces (`CL=F - GC=F`).
  Indicators, drawings, compare and export work on the result; it's saved like a symbol.
- **Bar replay + paper trades:** **Replay**, then click a bar (or right-click → Start replay here). Bars after the
  cursor are hidden, indicators included. `→` steps a bar, `Space` plays/pauses at 1–10 bars a second. Buy / Sell /
  Close fill at the **next bar's open**, sized in shares or dollars (whole units); shorts allowed. The bar shows the
  position, open and total P&L, closed trades and win rate; arrows mark fills and a dashed line the entry. **Exit**
  shows the summary (trades, win rate, return = closed P&L over their cost) and keeps the last 50 sessions in
  `tc:replay:v1`. Paper only: nothing reaches a broker. Changing interval or symbol ends the replay.
- **Anchored VWAP** (tool under Text, or `Alt+V`): click a bar to anchor; several per symbol. Σ(typical price ×
  volume) / Σ volume from the anchor bar; the legend's σ button cycles bands off → ±1σ → ±1σ and ±2σ; colour, hide and
  remove there too. Anchors are kept by date, so they follow interval changes; a note shows when the anchor is before
  the loaded bars or the series has no volume (yields, formulas).
- **Right-click menu** on the price pane: Add alert at $X (`/api/alerts`; ≥ above the last price, ≤ below), Horizontal
  line at $X, Copy price, Anchor VWAP here, Start replay here, Reset view.
- **Hotkeys:** `F` full screen, `Alt+H` horizontal line, `Alt+T` trend line, `Alt+F` Fibonacci, `Alt+V` anchored
  VWAP; in replay `→` and `Space`. Ignored while typing in any box.
- **Saved in the browser:** interval, type, scale, range and indicators (`tc:v1`, shared by all symbols); comparisons,
  drawings and AVWAP anchors per symbol or formula (`tc:cmp:SYM`, `tc:draw:SYM`, `tc:avwap:SYM`). The pure logic
  (formula parser, alignment, AVWAP, replay and paper fills) is `static/tchart-ext.js`, tested by
  `node tests/test_chart.js`.

## Treasury page (`/bond.html?cusip=`, `bond.js`, backend `bonds.detail` via `/api/screener/bond/{cusip}`)

Opened by clicking a row in the screener's Treasuries list (or a dot on its curve chart, or a nearby maturity).

- **Header:** yield (bond-equivalent for bills, real for TIPS, current rate for FRNs) with the 1-day change in bp,
  clean price in decimals and 32nds, maturity.
- **Key figures:** coupon, current yield, clean / accrued / full price, modified duration, convexity, DV01, next
  coupon, amount outstanding, first issued. **Issue:** series, dated and issue dates, payment frequency,
  strippability, FRN spread, reference CPI for TIPS.
- **Where it sits on the curve:** every priced issue of the same kind (nominal, TIPS or FRN) by yield and years to
  maturity, on-the-run issues joined up; click any dot to open it.
- **Price and yield:** the price at each yield with the duration tangent, and a scenario table for ±10 to ±200 bp
  (full repricing). **Holding calculator:** a face amount gives the cost with accrued, income, the value of 1 bp
  and a **cash-flow schedule** with present values. Not for FRNs (the coupon floats).
- **Auction history** from TreasuryDirect: original issue and every reopening, with high yield, bid-to-cover,
  allotted at high, and indirect / direct / dealer shares. Cached a day per CUSIP (`cache/bond-auctions-*.json`).

## Trade journal, dividends and rebalancer (Portfolio tabs: `journal.js`, backend `journal.py`, `income.py`)

Read-only: nothing here places orders or moves money; suggestions are for you to act on in Wealthsimple.

- **Data:** each Wealthsimple sync now also saves every buy, sell and dividend in each investment account to
  `wealthsimple_activities.json` (git-ignored), with account types (TFSA / FHSA / RRSP / RESP / non-registered, from
  Wealthsimple's account type, not the nickname), each security's Yahoo symbol, Wealthsimple's fractional-share flag
  (`allowedOrderSubtypes`), dividend frequency and declared ex / pay dates. A US stock bought from a CAD account is
  reported in CAD; fills are converted to the security's own currency with Wealthsimple's FX rate. Until the first sync
  with this version, the journal uses the lots saved in `holdings.json` (open positions only).
- **Journal** (`GET /api/journal`): fills paired into round trips, first-in first-out per account and symbol (a partial
  sell closes part of a trade; sells with no earlier buy in the history are left out and counted). Notes per trade in
  `journal.json` (thesis, target, stop, tag, outcome; tags Earnings, Core Long, Macro plus your own), shared by every
  part of a trade. **Which setups win**: win rate, average return, holding time and P&L by tag. **Did I exit well**:
  price 1W / 1M / 3M after the exit and "left on table" (best high within 3 months after selling). **Was the thesis
  right**: which of target or stop daily highs / lows touched first, and a Needs review list of closed trades with no
  outcome note. "WS P&L" is Wealthsimple's own realized P&L (average cost), next to the journal's FIFO figure.
  `?trade=<id>#journal` opens a trade's notes.
- **Chart:** with Events on, the advanced chart draws your buys (green, pointing up) and sells (red) at the fill price
  and time, and dashed Target / Stop lines for open trades; click an arrow for the trade's notes
  (`GET /api/journal/fills?symbol=`).
- **Income** (`GET /api/income`): next 12 months of dividends by month and account (shares × latest regular dividend ×
  payments a year, specials ignored), after withholding: 15% on US-listed stocks in a TFSA, FHSA, RESP or non-registered
  account, 0% in an RRSP, 0% on Canadian-listed securities. Upcoming (declared dates when Wealthsimple has them, else
  estimated from the dividend history), received (after a sync), yield on cost. Physical gold and crypto are left out.
- **Rebalance with a deposit** (`POST /api/income/plan`): per-account target weights (`rebalance_targets.json`,
  `GET/PUT /api/income/targets`). Buy-only water-filling: every underweight target is topped up toward the same gap,
  largest shortfalls first; then fractional shares where Wealthsimple allows them (or you already hold fractions),
  whole shares otherwise, with leftover cash shown and a note when USD needs converting.

## Financials & DCF (tabs on the Quote page: `dcf.js`, backend in `dcf.py` and `xlsx_model.py`)

A stock's Quote page has a horizontal tab bar under the price: **Summary | Chart | Financials | Segments & Debt | Valuation
(DCF)**, with the Excel export button on the right. The tab is kept in the URL hash (`quote.html?s=MSFT#dcf`), and the
Equities detail panel's **Financials ›** link opens `#financials`. ETFs, indices, funds and other non-stocks get no tab
bar. The data loads the first time a financial tab is opened. `dcf.js` is wrapped in a function so its names don't clash
with `quote.js`; `quote.js` drives it through `window.FinPanel.show(symbol, tab)`.

- **Valuation history** (Valuation tab, `valhist.py`, `/api/valuation-history`): P/E, EV/EBITDA, EV/Sales, P/S, P/B and
  FCF yield week by week over 5 or 10 years against the stock's own average ±1σ, with its percentile and the price at the
  average multiple. Trailing-twelve-month figures from SEC company facts, each counted from its filing date (10-K/10-Q/40-F
  filers), or Yahoo's annual statements (~4 years) for other listings.
- **Financials**: every line Yahoo reports in the income statement, balance sheet and cash flow, annual and quarterly,
  in a standard order ($M; lines outside the layout are listed at the end).
- **Segments & debt**: from SEC EDGAR. Revenue by business segment, product/service and geography, segment operating
  income and margins (parsed from the XBRL in the latest two annual filings, with the company's own labels from
  `MetaLinks.json`), plus the debt maturity schedule, finance/operating lease liabilities and debt carrying value (XBRL
  company facts). Tick lines to build revenue from them. Works for US filers and for Canadian listings whose company
  also files with the SEC under the same name (ENB.TO yes; T.TO is TELUS, not AT&T, so no).
- **Valuation (DCF)**: 5-year forecast. Drivers default to last year's ratios (capex fades to its 3-year average, revenue
  growth fades from the 3-year CAGR to 4%); blue cells are editable and saved per ticker in localStorage (`dcf:v1:SYM`,
  reset when a new fiscal year appears). Revenue comes from the growth driver or the segment/product lines you ticked.
  The balance sheet balances by construction (history uses "other" plugs that tie to reported totals; forecast cash is
  the plug from the projected cash flow). WACC from CAPM (risk-free: FRED US 10Y, or Bank of Canada 10Y for CAD
  reporters; beta from Yahoo; ERP default 4.23%). Terminal value by perpetuity growth, exit EV/EBITDA, or their average;
  mid-year convention and a stub first year from the valuation date. Two sensitivity grids. The exit multiple comes
  from **Peer LTM** (default), **Peer NTM** or **Typed**: the peer medians are the Comps tab's (same peer list, and it
  follows peer edits); when the chosen median is NM it falls back to the typed value.
- **Comps** (`GET /api/dcf/comps?symbol=&peers=`, `filings.js`): up to 10 industry peers from the screener universe
  (or your own list, saved as `comps:peers:SYM`). EV/Revenue, EV/EBITDA and P/E, each **LTM | NTM**, with Minimum,
  25th, Mean, Median, 75th and Maximum over the peers (QUARTILE.INC, same as Excel), and implied share prices at each
  median. NTM revenue and EPS are Yahoo's consensus for this fiscal year and next, weighted by how much of this year is
  left; NTM EBITDA is derived (NTM revenue × LTM EBITDA margin); NTM net income = NTM EPS × shares (estimates cached 6 h
  per ticker). A multiple is NM when its denominator is ≤ 0 or missing, it's negative, or it's above 40x revenue /
  90x EBITDA / 100x earnings; NM values are left out of the stats. Peers from both markets can be mixed: each row
  stays in its own trading currency (a Ccy column appears), and statements reported in another currency (SHOP.TO
  reports in USD) are converted at Yahoo's FX close first, so multiples are like for like.

Yahoo stopped sending a "Total Revenue" income-statement row in late 2026 (only "Operating Revenue"); the model and the
Excel links fall back to it, so a stock with either row works.

**Export model to Excel** (`POST /api/dcf/export`) writes the same model with live formulas: Cover, `{T}_Model`
(drivers, IS, BS, projected CF, balance check), `{T}_DCF` (FCF projections with history, discounting, both terminal value
methods side by side, EV-to-equity bridge, two WACC sensitivity grids), WACC, `{T}_Comps`, `{T}_Rev_Build`, `{T}_Segments`,
`{T}_Debt`, and `{T}_IS/_BS/_CF` with every reported line (the Model's history links to them). `{T}_Comps` is laid out
like the user's own comps template: price, shares, market cap, debt, cash and EV, then Revenue, EBITDA and Net Income
and the three multiples each as LTM | NTM, the six stat rows, the target row, an implied-price grid (each stat × each
multiple) and an Implied Share Price box. Market cap, EV, the multiples and stats are formulas, so editing a peer's
inputs updates everything. On `{T}_DCF`, G13 (Terminal EV / EBITDA) is `CHOOSE(G16, peer median LTM, peer median NTM,
H16)`: G16 is the source (1 / 2 / 3, from the page) and H16 the typed multiple; an NM median falls back to H16. `{T}` is the ticker without its
exchange suffix (ENB.TO → ENB). The formatting copies the user's own MSFT operating model: Avenir Next LT Pro 11, no
gridlines, 70% zoom, an "x" in column A at each section, navy `2D5FA2` bands with white bold text, grey `D9D9D9`
sub-headers, labels in column C and units in D, years from column E as `"FY"yy` with a Historical / Projected band,
yellow `FFFF99` input boxes, pale-blue answer boxes, and the source's number formats. Blue = hard code / input,
black = formula, green = link to another sheet. `compute()` in `dcf.js` mirrors the workbook's formulas, so the page and
Excel give the same value; change both together.

Limits: no free source for management guidance, precedent transactions or companies that only file on SEDAR+;
segment-level margins aren't forecast (consolidated margins only); share count is held flat; SBC isn't added back to FCF.
Banks and insurers get a warning: a free-cash-flow DCF doesn't fit them.

## Stock screener (`/screener.html`, backend in `screener.py`)

The server pulls the whole market from Yahoo's screener endpoint (`/v1/finance/screener` with `useRecordsResponse`,
250 rows a request, a few in parallel). It pulls the US listed exchanges (NYSE, Nasdaq, NYSE American, Arca, BATS) or
Canada (TSX, TSX Venture, CSE), about 70 fields each. The result is cached for 15 minutes in `cache/screener-{us,ca}.json`
(stale-while-revalidate), and filtering, sorting and paging happen locally, so match counts are exact.

- **Excluded by default:**
  - Preferreds, warrants, rights, units and debentures, matched by ticker suffix.
  - Canadian CDRs, flagged from Yahoo's short name ("… CDR (CAD HEDGED)"). The flags are cached in
    `cache/screener-cdr.json` and re-checked weekly.

  Cboe Canada (NEO) isn't pulled because it is mostly CDRs.
- **Filters:**
  - Pinned pills: sector, industry, exchange, market cap, price, change %, P/E, forward dividend yield, revenue growth,
    ROE.
  - Any other field through **+ Filter**.
  - Each range takes typed values (`500M`, `10B`) or one-click ranges.
  - **Screens ▾** offers 14 presets: large caps, gainers/losers, unusual volume, near 52-week high, high dividend
    yield, dividend growers, value, fast growers and more.
- **Columns:** sets for Overview, Performance, Valuation, Dividends, Profitability, Growth, Income statement, Balance
  sheet, Cash flow and Short interest. Any field you filter on is added as a column. Click a header to sort.
- **Rows:**
  - Clicking a row opens the Quote page.
  - **Fin** opens its Financials tab.
  - **+** adds the stock to the Equities watchlist.
- **Export CSV** saves every match with the current columns.
- **State:** saved in localStorage (`scr:v1`).
- **Limits:**
  - Technicals (RSI, moving averages) aren't screenable: Yahoo doesn't offer them as fields.
  - Yahoo's equity list includes some closed-end funds and ADRs.
  - Yahoo returns no data for some fields on small caps.
- **GOOG and GOOGL** both appear: they are Alphabet's two share classes (C without votes, A with), listed separately.
  The same goes for BRK-A/BRK-B and FOX/FOXA.

### ETF screener (Stocks / ETFs switch, `screener.html#etfs`)

**Data:**
- **Universe:** the same Yahoo endpoint with `quoteType: ETF`.
  - US: about 5,650 ETFs.
  - Canada: about 2,950, including Cboe Canada, where many Canadian ETFs list.
  - Cached 15 minutes in `cache/screener-etf-{us,ca}.json`.
- **From the screener:** AUM, expense ratios, 3M/YTD and 1/3/5-year NAV returns, 1-year category rank, Morningstar
  rating and risk, Morningstar category, issuer, turnover, average market cap of holdings, and 50/200-day averages.
- **From Yahoo quotes, once a day** (`cache/screener-etfq.json`): dividend yield (trailing 12 months), launch date
  (age), holdings' P/E, and Canadian expense ratios. Yahoo refuses yield in the screener, and its screener gives 0% for
  Canadian expense ratios.
- **Computed:** average dollar volume, relative volume, distance from the 52-week high/low and from the 50/200-day
  averages.

**Asset class** (Equity, Fixed income, Multi-asset, Commodities, Real estate, Alternative, Crypto, Money market,
Leveraged & inverse) is mapped from the Morningstar category. A fund with no category is placed from its name, or shown
as "Unclassified": about 30 in the US and about 280 in Canada, mostly Cboe Canada listings with cut-off names.

**Excluded in Canada:**
- CDRs, which Yahoo files as ETFs too. They are caught by "CDR" in the name, or by a company-style name ("AMPHENOL
  CORP") with no category.
- The US-dollar trading lines of Canadian ETFs (`-U.TO`).

**On the page:**
- **Pills:** Asset class, Category, Issuer, Exchange, AUM, Expense ratio, Dividend yield, Return YTD, Change %.
- **Column tabs:** Overview, Performance, Fees & yield, Ratings, Liquidity, Technicals, Holdings.
- **15 presets:** largest, cheapest (under 0.10%), high yield (over 5%), bond ETFs, top YTD, best 5-year, gainers and
  losers, Morningstar 5 stars, most traded, above the 200-day average, leveraged & inverse, covered call & income,
  new launches.
- **State:** each asset keeps its own filters in localStorage (`scr:v1` for stocks, `scr:etf:v1` for ETFs). The
  market is shared.

**Limits:**
- NAV returns and ratings exist only for funds Morningstar covers: about 30% of US ETFs and about 20% of Canadian ones.
- No fund flows, holdings counts or top holdings in the screener (no free bulk source).

### Bond screener (Bonds switch: Treasuries | Bond ETFs)

**Treasuries** (`#treasuries`, `bonds.py`, US only): every outstanding bill, note, bond, TIPS and FRN, about 465.
- **Prices:** TreasuryDirect FedInvest end-of-day prices, the mid of buy and sell (clean). Two price dates are fetched,
  the latest and the one before, for the daily change. The form needs the CSRF token from its own page, so `bonds.py`
  loads the form first.
- **Issue details:** original term and first issue date from TreasuryDirect's auction API (TA_WS).
- **Amount outstanding:** from the Monthly Statement of the Public Debt (fiscaldata `mspd_table_3_market`, $ millions;
  some lines show `*`).
- **Computed in `bonds.py`:**
  - Yield to maturity: street convention, semiannual, actual/actual accrual. Bills use the bond-equivalent yield, TIPS
    give a real yield, and FRNs show their current rate.
  - Current yield, accrued interest, modified duration, convexity, DV01 per $1M, and the 1-day changes in yield (bp)
    and price.
  - The yield change is left out under 30 days to maturity, where it is noise.
- **"On the run":** the newest first issue of each type and term, if issued in the last 13 months.
- **Cache:** `cache/screener-ust.json`, 3 hours.
- **Page:**
  - Pills: Type, Original term, Status, Years to maturity, Yield, Coupon, Duration, Amount outstanding.
  - Column tabs: Overview, Risk, Income, Today, Issue.
  - 10 presets: on-the-run benchmarks, T-bills, TIPS, highest yields, short term, deep discount, long duration, biggest
    moves, largest issues.
  - Rows are CUSIPs. Clicking one opens its Treasury page (below).

**Bond ETFs** (`#bond-etfs`, US and Canada):
- **Universe:** the Fixed income and Money market part of the ETF universe. US about 1,030; Canada about 570.
- **Bond sector:** derived from the Morningstar category: Government, Corporate, High yield, Municipal,
  Inflation-protected, Mortgage & securitized, Loans, Preferred & convertibles, Global & emerging, Target maturity,
  Ultrashort & money market, Core & multisector.
- **Credit data:**
  - Comes from Yahoo's fund profile (`quoteSummary` topHoldings `bondRatings`, one request per fund). It's fetched in a
    background thread, about 25 s for the US list, and kept a week in `cache/screener-bondprof.json`. The page polls
    while it loads.
  - **Avg credit quality** is the weighted average of the rating buckets (AAA = 1 … CCC and below = 7), shown as a
    letter with notches.
  - **Investment grade %** and **High yield %** come from the same buckets.
  - **Government bonds %** comes from Yahoo's separate `us_government` overlay. Despite the name, it covers any
    sovereign: EMB shows 88%.
- **Page:** Credit and Fees & yield tabs, plus 11 presets (cheapest, highest yield at investment grade, high yield,
  government, ultrashort & money market, municipal, inflation-protected, best 5-year, 5 stars…).

**Limits:**
- Yahoo's fund **duration and average maturity** figures are wrong (SHY shows 9.8 years, TLT 7.7, HYG duration 6.7),
  so they aren't shown. Use the Morningstar category (short / intermediate / long) instead.
- **Not covered:** individual corporate and municipal bonds (FINRA TRACE needs an account) and individual Government of
  Canada bonds (no free per-bond prices). The Treasuries button is disabled in Canada.

## Options lab (`/options.html`, backend in `options.py`)

Option chains come from Yahoo (US-listed names only: Canadian options trade on the Montréal Exchange, which isn't covered).
Implied vol is solved here rather than taken from Yahoo: each expiry's forward comes from put-call parity at the strikes
nearest spot (so dividends are built in), rates from the FRED Treasury curve, then Black-76 on the out-of-the-money side
from bid/ask midpoints. Outside market hours Yahoo blanks bid/ask on stock and ETF options, so the lab falls back to each
option's last trade from the latest session and says so; SPX keeps live quotes overnight.

- **Expected move** = the at-the-money straddle; the 1σ range uses at-the-money IV.
- **Implied vs realized**: realized = close-to-close, annualized. Yahoo has no IV history, so each load saves that day's
  30-day at-the-money IV to `options_iv.json` and the chart fills in over time.
- **Put-call parity**: forward, implied carry (≈ dividend yield + borrow) and, for European index options during market
  hours, the market's own interest rate.
- **Strategy builder**: presets (spreads, straddles, condors, butterflies, calendars, covered calls, collars, and for SPY
  a hedge sized to your VFV holding), editable legs at mid prices, payoff at expiry / halfway / today, max profit and loss,
  breakevens, risk-neutral chance of profit, net Greeks, and a price-by-date P&L grid.
- 3D surface uses Plotly, loaded from cdn.plot.ly only when you open the 3D view.

| Endpoint | Returns |
|---|---|
| `/api/options/surface?symbol=` | spot, every expiry's forward, rate, ATM IV, IV at 80–120% strikes, skew, straddle, parity results |
| `/api/options/chain?symbol=&expiry=` | one expiry strike by strike: bid/ask/mid/last, volume, open interest, call/put IV |
| `/api/options/vol?symbol=` | realized vs implied at 2W–1Y, rolling 1-month realized, saved IV history |
