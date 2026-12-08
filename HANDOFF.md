# Handoff: Markets dashboard

Read this file first in a new session, then `README.md`. The README is the full feature reference. This file adds how to work on the project, what's fragile, and what comes next.

## What it is

A personal markets dashboard that runs on this PC. The backend is FastAPI with uvicorn, in Python. The frontend is plain HTML, CSS and JS with no framework and no build step. It's served at http://127.0.0.1:8000 and opened as its own Edge app window called "Markets".

- **Folder:** `C:\Users\willi\dev\finance-dashboard` (moved out of OneDrive on Dec 8 2026; the old OneDrive copy is kept only until the user deletes it). The Start menu and taskbar shortcuts point here.
- **Git:** a local repository on `main`, with no remote. Commit when the user asks, and push only if they add a remote and ask. `.gitignore` keeps out credentials (`.env`, `wealthsimple_*`), personal portfolio data (holdings, watchlist, alerts, strip, journal), collected data and caches (`options_iv.json`, `fedpath_history.json`, `feed_cache.json`) and logs. Note these personal and collected files now have no cloud backup.
- **venv:** `launch.ps1` prefers a fast local Python 3.12 venv outside OneDrive at `%LOCALAPPDATA%\MarketsDashboard\venv` (2.2s cold boot), falling back to `.venv`. Install packages into `%LOCALAPPDATA%\MarketsDashboard\venv\Scripts\python.exe -m pip install ...` (and `.venv` if keeping both in sync).
- **`.env`** holds `FRED_API_KEY`, `GEMINI_API_KEY` (free tier Google AI Studio), and optional `ANTHROPIC_API_KEY`. It's git-ignored. **Never read or print it.**
- **Portfolio:** `holdings.json` started as a model $1M CAD portfolio (XIC/VFV). The Portfolio page can now sync the user's real Wealthsimple accounts into it (`wealthsimple_sync.py`, ws-api 0.41.1; read-only, never places orders); the previous file is backed up to `holdings.backup.json`. The login session lives in `wealthsimple_session.json` (git-ignored). **Never read or print it.**
- **App name and window:** the app is branded **GoodWill**. Besides the Edge app window, `desktop.py` is a frameless pywebview 6.2.1 / WebView2 shell (pythonnet 3.2.1, AppUserModelID `GoodWill.Dashboard`, storage in `%LOCALAPPDATA%\MarketsDashboard\webview2`); it starts uvicorn itself if port 8000 is free. Start-menu shortcuts: `Markets.lnk` and `GoodWill.lnk`.

## Pages

| Page | File(s) | Backend |
|---|---|---|
| App Shell | `app.html` (outer frame opened by `launch.ps1` / `loading.html`) | Holds persistent zero-cut `BriefPlayer` `<audio>` + floating mini-player while inner pages navigate in `#appFrame` |
| Home | `index.html`, `home.js` | `home.py` (`/api/bignews`, `/api/earnings`), `server.py` (`/api/news`, `/api/calendar`, `/api/released`), `chat.py` (`/api/chat/brief`, `/api/chat/tts`) |
| Portfolio | `portfolio.html/.js`, `pfrisk.js` (Risk lab card) | `server.py` (`/api/portfolio`, `/api/portfolio/history`), `pfrisk.py` (`/api/portfolio/risk`), `portfolio_ext.py` (`/api/portfolio/attribution`, `/lots`, `/simulate`, `/api/alerts`) |
| Equities | `equities.html/.js`, `earnhub.js` (`?view=earnings`), `thirteenf.js` (`?view=superinvestors`) | `server.py` (`/api/watchlist`, `/api/history`, `/api/symbol-news`), `earnings_hub.py` (`/api/earnings-hub`), `thirteenf.py` (`/api/13f/*`) |
| Screener (stocks, ETFs `#etfs`, bonds `#treasuries` / `#bond-etfs` + Treasury Ladder; US/CA/UK/EU/JP/CN) | `screener.html/.js` | `screener.py` (`/api/screener/meta`, `/run`, `/csv`, `/bond/ladder`), `bonds.py` (Treasuries & `ladder()`) |
| Options lab | `options.html/.js` | `options.py` (`/api/options/*`, `/api/options/earnings-moves`) |
| Macro & Rates (`rates.html`) | `rates.html` + `macro.js` + `qcard.js` (Overview, Global Growth 4 regions, Inflation, Labour, Central Banks, Prediction Markets) | `macro.py` (`/api/macro*`, `/api/macro/fedpath/history`), `polymarket.py` (`/api/polymarket/*`), `screener.py` |
| Polymarket Analyzer | `polymarket.html/.js?slug=` | `polymarket.py` (`/api/polymarket/event`, `/history`, `/search`) |
| Curve analyzer | `curves.html/.js` | `macro.py` (`/api/macro/curvepanel`) |
| FX & Commodities | `cc.html` + `macro.js` + `cc.js` | `macro.py`, `crossasset.py` (`/api/cross/reer`, `/api/cross/crypto-pulse`) |
| Cross-Asset | `crossasset.html`, `crossasset.js` | `crossasset.py` (`/api/cross/correlations`, `/liquidity`, `/cot`, `/sovereign`) |
| Quote | `quote.html/.js?s=SYM`; Chart `#chart` (`tchart.js`); Comps `#comps` & Filings `#filings` (`filings.js`); Tear sheet (`tearsheet.js`) | `server.py` (`/api/quote`, `/api/search`, `/api/bars`), `sec_filings.py`, `filing_changes.py` (`/api/sec/changes*`), `dcf.py`, `thirteenf.py` (`/api/13f/holders`), `tearsheet.py` (`/api/tearsheet/*`), `portfolio_ext.py` |
| Treasury | `bond.html/.js?cusip=` (from the screener's Treasuries rows) | `screener.py` (`/api/screener/bond/{cusip}`), `bonds.py` (`detail`, `auctions_for`) |
| Financials & DCF | tabs on `quote.html?s=SYM#financials` / `#segments` / `#dcf` (stocks only), code in `dcf.js`; Valuation history card in `#dcf` (`valhist.js`); `dcf.html` only redirects | `dcf.py` (`/api/dcf/*`), `valhist.py` (`/api/valuation-history`), `xlsx_model.py` (Excel export incl. `{T}_Comps` sheet) |
| News | `news.html/.js` | `newsfeed.py` (`/api/newsfeed`) |
| Workspace | `workspace.html/.js` | `server.py` (`/api/quotes`, `/api/ws/catalog`) and the endpoints above |

All files above are in `static/`. Top nav is built dynamically by `buildNav()` in `common.js`: **Home | Portfolio | Markets ▾ | Macro & Rates ▾ | Research ▾ | News | Workspace**.

### Shared pieces

**`static/common.js`**
- `initHeader` builds the header, top-right frameless window controls (`#winCtrls`), and status line; compact `.icon-btn` icons for Privacy, Export, Alerts bell, AI Chat sparkle, and Light/Dark theme; global `Ctrl+R` / `F5` reload handling; shared formatting globals `num`, `pct`, `cls`, `compact`, `fmtD`, `fmtVol`.
- `initAlerts()` — rounded frosted-glass Alerts & Notifications modal with **Price & Level Alerts** and **Recent Notifications** tabs (`/api/alerts`, `/api/notifications`), Pause toasts toggle, and click-to-open rows.
- `initCommandPalette()` — global `Ctrl+K` quick-switcher across tickers, CUSIPs, pages, and `>` parameterized commands (recent-first in `localStorage`).
- `initExport()` — multiselect chart picker popover (with All/None toggles and spring animations) posting selected charts to `POST /api/export`.
- `initSegs()` / `initPaneTransitions()` / `initHoverPrefetch()` — sliding pill/underline indicators on `.seg`/`.subnav`/`.q-tabs`, GPU pane/card entrance transitions, and 65ms nav hover prefetching.
- `initStrip()` — paints `/api/strip` immediately from `sessionStorage` across tab switches and refreshes silently.
- `initChat()` — Apple-style frosted-glass AI Chat drawer (`Ctrl+J`, `chat.py`) with Markdown/table rendering, collapsible tool-status pills, `read_filing` Q&A tool, and live UI action execution.
- `initBriefPlayer()` — proxies `window.BriefPlayer` to `window.top.BriefPlayer` when inside `app.html` (zero-cut audio across page navigations) or renders a standalone floating mini-player fallback.
- `relModalEl()` / `openRelease()` — Coming Up / calendar release history popup with **Full chart ›** (`/quote.html?s=m:<id>`) and **Macro & Rates ›** links.
- Article reader overlay (`openArticle`, `rd*`), `openExternal(url)`, `popOutWindow(url, kind, title)`, and big-news outlet picker (`openOutlets`).

**Other shared files**
- **`static/style.css`** holds all styles + centralized z-index tokens (`--z-top: 40`, `--z-dropdown: 60`, `--z-modal: 90`, `--z-palette: 100`).
- **`static/sw.js`** — Service Worker (`gw-v2`): cache-first for `?v=` assets & Google Fonts, network-first with cache fallback for HTML, stale-while-revalidate for read-only `GET /api/*` (sets `X-GW-Cached` → `"as of HH:MM"`).
- **`cache.py`**:
  - Disk cache lives **outside OneDrive** at `%LOCALAPPDATA%\MarketsDashboard\cache` (fast local I/O, compact JSON without `jsonable_encoder` overhead unless needed).
  - `saved(key, ttl, build)`, `warm`, `fresh`, `drop(key)`.
- **`notifications.py`** — 60s background checker for price/yield alerts, holdings earnings (day-before + reported EPS), and big market moves (`^GSPC`, `^GSPTSE`, `^TNX`, `CAD=X`); exposes `/api/notifications*`.
- **`desktop.py`** — frameless pywebview shell with WinForms `NotifyIcon` tray (`✕` hides to tray, `--tray` starts hidden, single-instance IPC on `127.0.0.1:47891`), balloon-tip notifications (click opens target page), and `JsApi.pop_out(url, kind, title)` with remembered window bounds.
- **`export.py`** builds the xlsx and pptx chart exports.

### Features added in the last session

**News tab (`newsfeed.py`)**
- Filters by region or country, and by topic:
  - asset class;
  - commodities;
  - sectors;
  - earnings, M&A and IPOs.
- Filters can be combined.
- The data comes from Google News RSS. The prewarmed pool is cached for 15 minutes, and combined searches are cached in memory.
- Filters are saved in localStorage.

**Workspace tab (`workspace.js`)**
- A Bloomberg-style page builder on a 12-column grid.
- Panel types: chart, quotes, news, indicator, stat, calendar, curve and note.
- Panels can be dragged and resized.
- Other features: several pages (tabs), lock, undo, and linked charts.
- Layouts are saved in localStorage `ws:v1`.

**Article reader (`reader.py`)**
- Clicking a headline opens the article inside the app, as a tab named after the article.
- The text is extracted with trafilatura.
- Paywalled stories fall back to a free copy of the same story found through Bing News RSS.
- Export to md, pdf (print) and docx (`POST /api/reader/export`).
- Up to 12 reader tabs, saved in localStorage.

**Big news outlet picker**
- Clicking a Home big-news headline lists every outlet covering that story, each tagged Free, Metered or Paywall.
- The tags come from the `PAYWALL`/`METERED` lists in `reader.py`.

**Open original**
- `POST /api/reader/open` (accepts local requests only) opens the article in the default browser with `os.startfile`.
- It then brings that browser window to the front with Win32 calls (`_raise_browser`). Otherwise the tab opens hidden behind the Markets window.
- Tested end to end.

## Running and restarting

- **Start:** the Start menu shortcut `Markets.lnk` runs `launch.ps1`. It starts the server if needed and opens the Edge app window, using its own profile in `%LOCALAPPDATA%\MarketsDashboard\edge`.
- **After changing static files (JS/CSS/HTML):** press Ctrl+R in the window. Files are served as `?v=<mtime>`; a page's stamps are reused for 10 s, so reload once that has passed.
- **After changing Python code:** restart the server.
  ```powershell
  Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'launch\.ps1|MarketsDashboard|uvicorn server:app' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
  Start-Process "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Markets.lnk"
  ```
- If a cached result is bad, delete its file in `cache/` (for example `cache/bignews.json`) before restarting.
- **Claude preview:** the built-in browser preview uses a separate dev copy on port 8001 (`.claude/launch.json`).
- **Logs:** `server.log` and `server.out.log`.
- **Tests:** `.venv\Scripts\python.exe tests/run_all.py` runs 7 suites: the five Python suites, `test_chart.js`, and `js_globals.js` (a lint that loads each page's scripts into one global scope and fails on redeclared globals, undeclared reads and assignments; it caught the blank analyst card). Add `--live` to also smoke-test the running server.
- **Performance:** `tests/perf_probe.py` times cold and warm API calls against a running server; `/api/health?detail=1` reports cache hit rates, process memory and the last cache tidy.

## Data sources

| Source | Used for |
|---|---|
| Yahoo Finance (`yfinance`) | Prices, `info`, history, option chains, earnings dates |
| FRED (key in `.env`) | US data |
| Bank of Canada Valet, Statistics Canada WDS, ECB Data Portal | Canadian and euro-area data |
| Google News RSS | News |
| Bing News RSS | Finding other copies of an article for the reader |
| SEC EDGAR (no key) | Segments, debt maturities, leases (`dcf.py`); 10-K/10-Q/8-K/DEF 14A PDF downloads & Form 4 XML (`sec_filings.py`); 10-K/10-Q redline & XBRL quarterly numbers (`filing_changes.py`); 13F-HR XML holdings & entity search (`thirteenf.py`). Generic User-Agent, 0.15 s spacing |
| OpenFIGI (no key, 25 req/min) | Background CUSIP → ticker mapping for 13F holdings, cached permanently in `%LOCALAPPDATA%\MarketsDashboard\cache\13f-cusip-map.json` (`thirteenf.py`) |
| Polymarket Gamma & CLOB APIs (no key) | Macro/geopolitical prediction odds + multi-outcome probability history (`polymarket.py`) |
| CFTC Socrata API (no key) | 19-contract weekly COT positioning & 3Y crowdedness percentiles (`crossasset.py`) |
| DBnomics (`IMF/WEO:2025-04`, no key) | 10-country IMF WEO sovereign scorecard (`crossasset.py` — `imf.org` DataMapper returns Akamai 403) |
| BIS SDMX, CoinGecko, Alternative.me, DeFiLlama (no key) | 10Y Real Effective Exchange Rates (REER), Crypto Pulse, Fear & Greed, DeFi TVL (`crossasset.py`) |
| Gemini Interactions API (free tier, key in `.env`) | Embedded AI Market Assistant (`gemini-4-hydrogen`, `gemini-3.8/3.7/3.6-flash`, `gemini-3.5-flash-lite`), Daily Morning Brief, and TTS Voice Briefing (`gemini-3.8-flash-lite-tts` / `gemini-3.8-flash-tts`) via `chat.py` |

There is no paid data. `yfinance` is the main source for fundamentals, which matters for the screener and the DCF.

## Key issues and gotchas

**News fetching**
- Google News RSS returns nothing when hit in bursts. Fixes already in place:
  - `_feed` retries;
  - empty results are never cached (`drop`);
  - the newsfeed prewarm is throttled to 3 workers.

  Keep any new news fetching gentle.
- **Don't call Google's private `batchexecute` API.** The auto-mode classifier denied it. Bing News RSS (`format=rss`, real URL in the `url=` parameter) is the approved workaround.

**Article reader**
- MSN copies of articles extract to 0 words, so they're tried last.
- Copies dated more than 10 days before the story are skipped, because they were the wrong article.
- PDF export (print through a hidden iframe) hasn't been tested by hand.

**Workspace naming clashes**
- Global function names in `workspace.js` can collide with `common.js`. That happened with `compact`, which is now named `pack`.
- Class names like `wg-stat` and `wg-note` collided with layout classes.
- Form-field names collided with form builtins.
- **Check `common.js` before naming anything.**

**Responsive layout**
- Use `matchMedia` rather than `innerWidth`, which is wrong under viewport emulation.

**Edge windows**
- The user's normal Edge windows may hold many duplicate article tabs from testing "Open original". Mention it; don't close them.

**Upstream data quirks (found Dec 8 2026; not ours to fix)**
- FRED latency is spiky (0.5–5 s a request) and the ECB data portal intermittently answers 503 (`_ecbs` and the ECB curve retry). Cold end-to-end timings swing with them.
- FRED and Gemini error messages quote the request URL, which contains the API key. Never print or return `str(exc)` from those calls: `chat._safe_err` blanks `key=` / `api_key=` values, and scripts should print only the exception's type.
- Yahoo `Ticker.calendar` "Earnings Average" can be wrong (LULU 1.03 vs 2.21); the Earnings hub reads the EPS estimate from `get_earnings_dates` instead.
- Yahoo has only a day or two of history for Canadian depositary receipts (MU.NE): its daily, weekly and monthly series can hold only today's bar, while 1D/5D intraday is real. `server._pf_closes` extends a CDR back with its US share times the CDR/share ratio (`cdr_backfill`); the quote page's daily series (chart, performance, technicals), its 5Y/Max ranges and the Advanced chart's bars do the same with `cdr_extend`, and the quote's `note` says from when. CDRs are currency-hedged, so no FX; checked within 0.5% of MU.NE's real closes (Dec 2026). Yahoo's company figures for MU.NE are the CDR's own and don't match MU's (P/E 11.8 vs 9.0, a C$203B "market cap" from 6.6B CDR units), so a CDR's Key stats come from its US share (`cdr_stats`): market cap (USD), shares, P/E, beta and yield as they are, EPS, dividend and the 52-week range × today's CDR/share price ratio. Open, day range and volume stay the CDR's. The Valuation tab does the same: the DCF (`dcf.cdr_financials`) uses the US share's beta and EV/EBITDA and counts its shares in CDRs (÷ the ratio), so equity is the company's and every value is per CDR (MU.NE 37.86 = MU's 868.79 × 0.0436); valuation history (`valhist.cdr_view`) is the US share's, with Price at average × the live ratio; comps (`dcf.cdr_comps`) are the US share's, left per US share in USD with the ratio stated. A DCF whose comps can't load now says "typed (no peer comps)" instead of "peers loading…" forever.
- Parqet's logo CDN answers 403 now; FMP serves the wrong logo for SHEL.L. CDRs (`.NE`) use their US company's logo.
- `holdings.json` types are "Canadian equity", "US equity", "Fixed income", "Commodities", not "Stocks".
- Gemini's Interactions API streams a function call's arguments as `{"type": "arguments_delta", "arguments": "<json text>"}` after `step.start`, and ends steps with `step.stop` / `interaction.completed`. `chat._stream_gemini_once` handles both shapes; `test_gemini_stream_keeps_streamed_tool_arguments` replays a recorded stream.
- Canada's secondary releases: `STATCAN_VECTORS` in `server.py`. Wholesale uses The Daily's headline, sales excluding petroleum and oilseed and grain; the weekly feed's "Wholesale Sales m/m" consensus wasn't checked against a release yet (first one Dec 15 2026). The trade balance's previous is StatCan's revised figure, so it can differ from the feed's (Sep 2026: 5.7B vs 5.4B).

**Quote freshness and quote-page speed (Dec 8 2026)**
- Yahoo's TSX quotes are real time ("Free Realtime Quote"). `.info` is cached 10 minutes (`server._info`, 60 s in pre/post market), so the quote's last-trade time, session (REGULAR/PRE/POST/CLOSED) and day high/low/volume come from the chart metadata `_quote` already gets with the price (`_session_state`; when it can't tell, such as a session with no trade yet, `.info`'s `marketState` is kept). That fixed "Live · 10:23" at 10:32.
- `/api/quote` fetches `.info`, the price, the daily bars and the portfolio side by side: a first visit was their sum (0.75–1.5 s), now ~0.5 s, most of it Yahoo's `.info`.
- `sw.js`: `/api/quote` and `/api/history` (LIVE_API) come from the saved copy only while it is under 10 s old, else the network, with the copy as the fallback. Before, they were stale-while-revalidate: a page opened with the last visit's prices (hours old when the market was shut) and each 15 s poll got the previous poll's answer. An identical live request already on its way is shared (INFLIGHT), because Chrome otherwise makes the second wait for the first in its HTTP cache and then asks the server again.
- Hover warm-up (`common.js` `warmQuote` / `initQuoteWarm`): resting 65 ms on any link to a quote page (a screener row counts through its symbol link) or pressing it requests the quote and the 1M chart with `X-GW-Warm`; the worker doesn't cancel those when the page goes, and the opened page takes their answer. 65 ms is instant.page's threshold. Lists whose rows open quotes by script opt in with `data-qwarm` on the container and `data-s` on each row: `mkRowClicks` (mkt.js) sets it, so the movers, FX/commodity/crypto tables, earnings tables and quote peers are covered; the watchlist's `#wRows` has it in equities.html (a click charts the row, a double-click opens the quote).
- Measured in a headless Edge with its own profile (screener → quote, cold symbols, click 1 s after returning to the screener): click → price on screen 0.84–1.79 s before; 0.54–0.73 s now without a hover, 0.37–0.59 s after a 200 ms hover (Yahoo outliers aside). The built-in Claude browser pane stalls every click-started navigation 0.7–1.9 s on its own, so don't time clicks there.
- Pages: `VersionedStatic` reuses a stamped page for 10 s (it was a dozen file reads on the event loop, 100–230 ms while the server was busy), so an edited JS/CSS file shows on Ctrl+R once 10 s have passed. Page time under load went from 20–230 ms to a 5 ms median.
- `/api/sec/prewarm` answers at once and queues the filing PDFs in a thread (it held the request ~10 s for the overview). The quote page asks for it only after 8 s on the page (`filings.js`), since each request queues 4–5 headless-Edge PDF renders.
- Not used: Speculation Rules prerender. Chrome's documentation covers top-level page navigations, the desktop shell shows pages inside an iframe, and it wasn't tested there.

**Subnav animation and curve analyzer full screen (Dec 8 2026)**
- `initSegs` (common.js): subnav bars get a second, softer pill (`.seg-hov`) that follows the pointer. The thumb moves down a row when the bar wraps; before, the thumb for Credit sat on the first row. When a subnav link leaves the page (nothing called preventDefault, as with Curve Analyzer), the thumb's position goes to sessionStorage `subnavFrom:<id>` for 4 s, and the next page starts the thumb there and slides it. That starts at once, not in a requestAnimationFrame, which never runs in a hidden pane.
- curves.html/js: a "Full screen" button on the overlay card (`#cvCard`) and the spreads section (`#spreads`) makes it `.cv-fs` (fixed, z 950 like tchart's, with the `.tc-backdrop`) and shows an `.cv-adv` options panel. Overlay options: maturity axis (sqrt/linear/log), straight or smooth lines (monotone cubic, `pathD`), value labels, markers, axis from zero. Spreads options: level or change since start, 5/20-day moving average, mean/±1σ/±2σ bands, and a custom From/To window, which also feeds the table's stats. The options are saved (`cvAdv`, `spAdv`) but apply only in full screen (`cvA()`/`spA()`). Esc leaves.

**Sharing**
- Tailscale Funnel sharing is **OFF**.
- If it's ever on, visitors are read-only: proxied requests get a 403 on edits.

## How the user likes to work

- Wants things fast; doesn't like slow, drawn-out work.
- Doesn't want cleanup or refactors they didn't ask for.
- Wants changes checked in the running app, not just claimed to work.
- Won't make accounts. Claude can't create them for the user either.
- Never put copyrighted article text into files or replies beyond short quotes. The reader extracts at runtime, which is fine.

## Next steps

### Done: Frontend ES module restructure (`refactor/frontend-modules`, December 8, 2026)
Moved the entire frontend from shared classic-script globals to native ES modules with no build step, no bundler, and no visible UI change.

- **Import map & cache-busting (`server.py`, `VersionedStatic`):**
  - Every served HTML page gets `<script type="importmap">{"imports": {"/...js": "/...js?v=<mtime>", ...}}</script>` injected at the top of `<head>` (memoised for 10 s with the page). All module imports use absolute paths (`/lib/...`, `/mkt.js`, etc.) so every import resolves through the map and receives a `?v=` immutable cache-busted URL.
  - `VersionedStatic.ASSET` stamps flat, relative-subfolder, and leading-slash `.js`/`.css` tags.
- **Shared library (`static/lib/`):**
  - Replaced `static/common.js` with 12 acyclic ES modules under `static/lib/`: `format.js`, `motion.js`, `theme.js`, `export.js`, `charts.js`, `news.js`, `strip.js`, `alerts.js`, `palette.js`, `assistant.js`, `brief.js`, `header.js`.
  - Temporary `static/lib/bridge.js` was removed once all 14 pages converted to ES modules.
- **Page modules (`static/*.js`, `static/*.html`):**
  - All 14 app pages (`index`, `portfolio`, `equities`, `quote`, `rates`, `cc`, `curves`, `screener`, `options`, `news`, `workspace`, `crossasset`, `bond`, `polymarket`) now load `<script type="module" src="/...js">`. Only the inline-only shell/splash/redirect pages (`app.html`, `loading.html`, `dcf.html`, `macro.html`) remain untouched.
  - All `window.*` hooks (`onSubViewChange`, `BriefPlayer`, `syncNav`, `popOutWindow`, `openTearSheet`, `loadRiskLab`, `initEarnView`, `consumeAiAction`, `askAi`, `ValHist`, `TChart`, `TCX`, `ScreenerPanel`, `OptionsPanel`, `FinPanel`, `FilingsPanel`, `CurvePanel`, plus `logoTone` for inline `<img onload="logoTone(this)">`) are preserved explicitly on `window`.
  - `tests/js_globals.js` now parses ES modules (`sourceType: "module"`), verifies every import resolves to a real export, and checks all 39 modules across the pages. `tests/test_chart.js` dynamically `import()`s `static/tchart-ext.js`.

### Done: Overnight audit, performance pass, Earnings hub, Valuation history, Risk lab, AI tools (December 8, 2026)
Verified in the dev preview (dark and light) and with `tests/run_all.py`: **7/7 suites** (backend 37/37, frontend 25/25, comps 28/28, journal 19/19, research 21/21, chart 5/5, globals lint 28 scripts).

**Bugs fixed**
- AI assistant: every tool call ran with empty arguments (Gemini streams arguments as `arguments_delta` text, which the parser ignored), so symbol tools answered "No symbol provided". Fixed in `_stream_gemini_once`, with a regression test.
- AI assistant: tool and provider errors were passed on as `str(exc)`, which for FRED/Gemini includes the API key in the URL. Now redacted (`_safe_err`).
- Quote › Summary: the analyst card was blank for every stock (`qextra.js` passed an undefined `sym` to the 13F holders loader).
- Screener: `ScreenerPanel.applyAction` threw (declared outside the IIFE that defines it). Curve analyzer: AI actions threw (`cvPersist` was block-scoped inside `init`).
- Portfolio Performance backtest: MU.NE had one day of Yahoo history, so the position counted as zero until the last day and then jumped (1Y return showed −2.8% instead of −5.5%). Fixed by `cdr_backfill`.
- Earnings hub never flagged holdings as held (looked for type "Stocks"). Portfolio cash line now shows its currency.
- Notifications: the earnings check called Yahoo for every holding every minute (~10k calls a day), also in the dev and test copies. Now cached (6 h; 30 min on report day) and off when `GOODWILL_NO_PREWARM=1`.

**Performance (component timings, before → after)**
- US Treasury curve: ~5.5 s sequential → ~1.5 s parallel, and disk-backed (26 ms after a restart). Macro derived series fetch their inputs in parallel.
- ECB curve: 5 MB download in 2.5–25 s → 0.86 MB (`detail=dataonly`) in ~1 s, disk-backed with a stale fallback.
- Options risk-free curve: 4.5 s → 1.3 s; SPY volatility cold 6.3 s → 3.6 s.
- Stock analysis build: AAPL 2.2–3.9 s → 0.9–2.1 s; ETFs 2.8 s → 0.6 s (analyst modules skipped for funds; rating-story links reused from the last copy).
- Cache housekeeping (`server.tidy_cache`, every 6 h): idle in-memory copies dropped after 2 h; `tts` kept 7 days / 100 MB; `sec-pdf` 180 days since last use / 400 MB; old `logos`/`logos-vN` folders and stale `*.tmp` removed.

**Features**
- **Earnings hub** (Markets › Equities › Earnings, `/equities.html?view=earnings`): next 6 weeks for holdings, watchlist and large caps; options-implied move for the report alone (variance split between the expiries around it) vs the stock's usual move; beat rate and last 8 reactions; "Just reported" with surprise and reaction; .ics export.
- **Valuation history** (Quote › Valuation (DCF), card under the valuation summary): P/E, EV/EBITDA, EV/Sales, P/S, P/B, FCF yield weekly over 5Y/10Y with the average ±1σ band, percentile, z-score and the price at the average multiple. SEC company facts for 10-K/10-Q/40-F filers (TTM per filing date, split-adjusted shares, rebased to the quoted line for ADRs and class B shares); Yahoo annual statements otherwise (~4 years). EV and FCF multiples are hidden for banks and insurers.
- **Risk lab** (Portfolio, under Exposure): Sharpe and Sortino vs CORRA, up/down capture vs S&P 500 and S&P/TSX, each holding's share of risk next to its weight (flags holdings carrying ≥1.5× their weight in risk), correlation heatmap, diversification ratio, rolling 3-month beta. Follows the Performance window and account.
- **AI assistant tools:** `get_earnings_hub`, `get_valuation_history`, `get_portfolio_risk`; `navigate_to` knows `earnings` and `superinvestors`.

### Done: Research Tools, Desktop Shell, Instant Startup, Polymarket Analyzer, Global Growth & Polish (December 2026)
Completed the remaining roadmap and follow-up upgrades across backend and frontend, verified with `tests/run_all.py` (**5/5 suites, 97/97 checks pass**):

- **13F Superinvestors Tracker (`thirteenf.py`, `static/thirteenf.js`, `equities.html`, `qextra.js`):**
  - EDGAR fetch layer (latest 2 quarters, `13F-HR` + `13F-HR/A` amendments, permanent per-accession cache), background OpenFIGI CUSIP → ticker worker (25 req/min paced, permanent cache), endpoints `/api/13f/{funds,fund/{cik},search,holders,overlap}`.
  - Equities `?view=superinvestors` with 11 verified presets (Berkshire verified exact: 89 entries / $304,196,581,325; Pershing Square tracks CIK `2026053`; Greenlight & Scion dropped), EDGAR search to add funds (`thirteenf_funds.json`, gitignored), holdings search + status filters, chunked 100-row rendering, portfolio/watchlist overlap, and Quote page "Funds that hold this (13F)" card.
- **One-Slide Tear Sheet (`tearsheet.py`, `static/tearsheet.js`, `quote.html`):**
  - `POST /api/tearsheet/{sym}/thesis` (Gemini bull/bear draft, `chat._key("GEMINI_API_KEY")`) + `POST /api/tearsheet/{sym}?fmt=pptx|pdf` (16:9 slide, `#2D5FA2` navy bands, `Avenir Next LT Pro`, editable bull/bear frames, headless Edge PDF). Quote page button + modal with `localStorage` persistence.
- **Desktop Shell, Tray, Toasts & Pop-Outs (`desktop.py`, `notifications.py`, `launch.ps1`, `make-shortcut.ps1`):**
  - WinForms `NotifyIcon` tray (`✕` hides to tray, `--tray` starts hidden, single-instance IPC port `47891`), `make-shortcut.ps1` Startup shortcut (`launch.ps1 -Tray`), 60s background notification checker (price/yield alerts, holdings earnings, big moves), click-to-open notifications, and `JsApi.pop_out(url, kind, title)` with remembered bounds + `BroadcastChannel("gw_symbol")` follow-symbol toggle.
- **Command Palette `>` Commands & Instant Startup (`static/common.js`, `static/sw.js`):**
  - `Ctrl+K` `>` mode with parameterized actions & recent-first history; Service Worker `gw-v2` caching `?v=` assets, Google Fonts, HTML fallback, and stale-while-revalidate `/api/*` (`as of HH:MM`).
- **Polymarket Analyzer (`polymarket.py`, `static/polymarket.html`, `static/polymarket.js`, `macro.js`):**
  - Clicking any Prediction Markets card opens `/polymarket.html?slug=...` with multi-outcome CLOB probability history (`1D`/`1W`/`1M`/`ALL`), interactive toggles, outcomes table (24h/7d `pp`, implied odds, bid/ask, volume), resolution rules, pop-out, and event search. Also fixed the `PM_DATA` TDZ crash on direct `?view=polymarket` reloads.
- **Global Growth (4 Regions) & International Screener (`macro.py`, `macro.js`, `screener.py`, `screener.html`):**
  - Expanded Growth into **North America (10)**, **Europe (6)**, **Asia-Pacific (4)**, and **Emerging Markets (4)** (24/24 FRED/StatCan series verified live).
  - Added **UK (LSE)**, **Europe (Xetra/Paris/Amsterdam/Milan/Madrid/SIX/Copenhagen/Stockholm)**, **Japan (Tokyo)**, and **China & HK (HKG/SHH/SHZ)** to the Screener (capped at top 2,500 by market cap for ~2–3s pulls).
- **Macro Quote Overhaul & Custom Date Range (`quote.js`, `quote.html`, `qextra.js`):**
  - Replaced equity overlays (`SMA 20/50/200/Bollinger`) and equity technicals (RSI/MACD/Golden Cross/Seasonality) on `m:*` macro pages with context-aware macro overlays (`3-mo/12-mo/4-qtr/50D/200D MA`, `Long-run avg`, `±1σ band`, automatic target/trend/inversion baselines), **Release & Forecast** card (linked to `/api/calendar`), and **Macro Regime & Distribution** (Z-score, recent 6 prints, connected tools).
  - Central bank rates & macro series default to **`5Y`**; added **Custom** (`From / To / Apply`) date-range picker on all Quote pages; added **Full chart ›** and **Macro & Rates ›** links inside the "Coming up" release popup.
- **Bug Fixes, UI Polish & Performance:**
  - Fixed NVDA missing `Total Liabilities Net Minority Interest` (`_total_liabilities` fallback in `dcf.py`) + additional `_base()` fallbacks (`Cost Of Revenue`, `Pretax Income`, `CFO`/`FCF`) + Gemini 503 1-retry in `chat.py`.
  - Fixed `LEU` CAD cost-basis bug in `holdings.json` (`$67.41 USD`) and `wealthsimple_sync.py`; decoupled physical `GOLD` from Barrick (`GC=F` links in `portfolio.js`, excluded from 13F overlap).
  - Fixed Reader modal clipped under `.top` (z-index token scale), bold top-right window controls on 1920×1200, `Ctrl+R`/`F5` reload, multiselect chart export popover, sliding `.subnav`/`.q-tabs` indicators & pane transitions, and top nav reorganized to `Home | Portfolio | Markets | Macro & Rates | Research | News | Workspace`.
  - Performance: moved `cache/` out of OneDrive to `%LOCALAPPDATA%\MarketsDashboard\cache`, fast JSON serialization, `GZipMiddleware`, immutable Cache-Control on `?v=` assets, Yahoo crumb pre-priming, expanded prewarming (13F + top 10 holdings + 4-min active refresh), `sessionStorage` top strip, nav hover prefetching, and `/api/health`.
  - Logos, Flags & Header Polish: added `/api/logo/{symbol}` (FMP → Parqet, Pillow flood-fill background removal, prefetched/cached in `%LOCALAPPDATA%\MarketsDashboard\cache\logos`, versioned `?v=3` + `sw.js` `gw-v7` cache-busting) and `/api/flag/{code}` (FlagCDN, cached in `cache\flags`) across Portfolio, Screener, 13F, Quote, and Bond pages; fixed `/api/quote` caching transient empty `.info` dicts for 10 min (added `fast_info`/`daily_df` fallback so symbols like `XEQT.TO` never 404); replaced Reader pill with circular book `.icon-btn` + badge and added a live `tabular-nums` clock left of the market-status dot.
  - Automated checks: `tests/test_frontend.py` + `tests/run_all.py` (all 5 suites in one command).

**Still pending user action:**
- Run `make-shortcut.ps1` once to register the Windows Startup tray shortcut; sign in to Wealthsimple when ready to verify live journal activities sync.

### Done: Financials & DCF (December 2026)
See the README section. Verified in the running app: MSFT, ENB.TO (SEC data, CAD risk-free) and SPY (refused as an ETF);
the page's value per share matched Excel's recalculated workbook exactly ($226.88 for MSFT on defaults), 0 formula
errors, balance check zero in every year. **`compute()` in `dcf.js` and `xlsx_model.py` must stay in step.**

Then (same month) the user asked for two changes, both done and checked:
- The Excel export follows their own `Microsoft_Operating_Model_3Statement.xlsx` as closely as possible (font Avenir Next
  LT Pro, colours, layout, widths, number formats; see the README). Checked by recalculating in Excel through COM:
  0 errors, $226.88 for MSFT (same as the page), balance check 0; ENB.TO also 0 errors.
- Financials moved onto the Quote page as horizontal tabs (Summary | Financials | Segments & Debt | Valuation (DCF)),
  like Yahoo's quote sub-pages. `dcf.js` is an IIFE exposing `window.FinPanel`. Checked on MSFT, ENB.TO (and the old
  `dcf.html` redirect) and SPY (no tabs).

Possible follow-ups the user hasn't asked for yet: segment-level margins (SEC gives segment operating income), shares
falling with buybacks, quarterly / LTM model.

### Done: Comps with LTM + NTM, linked to the DCF (December 2026)
Spec `docs/specs/2026-12-07-comps-ltm-ntm-design.md`, plan `docs/plans/2026-12-07-comps-ltm-ntm.md`; see the README.
`{T}_Comps` sheet laid out like the user's Lockheed Martin comps template (LTM | NTM side by side), feeding the DCF's
G13 exit multiple through a 1/2/3 switch in G16 (H16 = typed). The Comps tab and the DCF tab's "Exit multiple from"
switch use the same numbers. Tests: `tests/test_comps.py` (plain asserts, run with the venv python; 27 pass), which
rebuild the user's Lockheed example (median EV/EBITDA 15.65x, P/E 23.15x, implied upside 4.0%) and check stats
against Excel's QUARTILE. `tests/recalc_xlsx.ps1 -Path x.xlsx -Cells "S!A1,..."` recalculates a workbook in Excel
via COM and counts error cells per sheet. `tests/dev_server.py` runs the port-8001 dev copy without prewarming.
Checked in the running app: MSFT and ENB.TO page value = Excel G27 for all three switch settings (MSFT $1,211.17 /
$1,086.02 / $533.81 on exit-multiple method; ENB.TO $83.12 / $76.19 / $91.17), 0 error cells on every sheet; custom
peers with a loss-maker (RIVN → NM) and a TSX name (SHOP.TO, CAD column) recompute stats and move the DCF multiple.
Also fixed on the way: Yahoo stopped sending "Total Revenue" (only "Operating Revenue"), which had broken every DCF.
Gotchas: Excel `AND()` evaluates every argument, so the sheet guards divisions with nested IFs; MIN/MAX of all-text
ranges return 0, so stats check `COUNT()=0` first; openpyxl needs plain `QUARTILE` (QUARTILE.INC needs `_xlfn.`).

### Done: Trade journal, dividend calendar, buy-only rebalancer (December 2026)
Spec `docs/specs/2026-12-07-journal-income-design.md`, plan `docs/plans/2026-12-07-journal-income.md`; README section
"Trade journal, dividends and rebalancer". Tests `tests/test_journal.py` (19, plain asserts). Checked in the running
app with the fallback data (holdings.json lots): Journal tab, notes editor, chart arrow on the right bar with Target /
Stop lines and click-through notes, dividend projection (hand count ZHY.TO 48.5437 × 0.06 × 12 = $34.95), rebalancer
(Tuition 50/50 targets, $500 → all ZHY.TO, spent exactly $500, no sells). **Not yet checked against a live sync:** the
Wealthsimple session had expired, so `wealthsimple_activities.json` doesn't exist yet. After the user signs in and
syncs, check: activity count, journal P&L vs "WS P&L" on single-buy trades, received dividends, account kinds.
Pre-existing issue seen: the sync stores LEU's cost in CAD while labelling it USD (bookValue currency), so the Overview
and the fallback journal show LEU's return too low; fills from the new activities file are converted properly.
`.claude/launch.json` in the parent folder (`Personal Projects`) also has `dashboard-dev`; preview tools read that one.

### Done: Chart formulas, bar replay, anchored VWAP, right-click menu, hotkeys (December 2026)
Spec `docs/specs/2026-12-07-chart-power-design.md`, plan `docs/plans/2026-12-07-chart-power.md`; README "Advanced
chart". Pure logic in `static/tchart-ext.js` (works in the browser as `window.TCX` and in Node); tests
`node tests/test_chart.js` (25, plain asserts, no packages). Checked in the running app: NVDA/AMD candles equal hand
ratios on three dates; crack spread = hand value; replay from 2026-08-05 keeps SMA 50 = hand mean and RSI ends at the
cursor; a paper buy filled at the next open (221.53) and the close at the next open after that (+35.30 = hand);
AVWAP equals the hand Σ(tp·v)/Σv on 5 bars; every menu item and hotkey; nothing fires while typing. The header search
(common.js, every page) detects formulas with a light regex; the Quote page does the full parse. A test alert made
from the menu was deleted again.

### Done: Stock screener (December 2026)

See the README section.

**How it works:**
- `screener.py` pulls the whole market from Yahoo's screener POST endpoint. It goes through
  `yfinance.data.YfData().post(URL, data=json.dumps(body), params={...})`; `body=` returns None.
- The request uses `useRecordsResponse` and `includeFields`, which return fundamentals in `records`. Percent fields
  come in percent units.
- Pull times: US about 7,300 rows in about 3 s; Canada about 4,700 rows in about 2 s.
- Filtering happens locally. The client only ever sends a filter spec.

**CDRs:** a ratio check against the US twin's price failed. The working signal is "CDR" in the Yahoo quote short name.

**Checked in the running app:**
- Both markets load. Canada is topped by RY, TD and SHOP, with no CDRs.
- The High dividend yield preset gives 283 matches; adding P/E 5–12 brings it to 89.
- Sorting, infinite scroll and the CSV export (89 rows) work.
- A row click opens the Quote page.
- No console errors.
- The **+** (watchlist) button wasn't clicked, so the real watchlist stays untouched.

### Done: ETF screener (December 2026)

The user asked for it under the Screener tab. It's a Stocks / ETFs switch on the same page (`screener.html#etfs`). See
the README section.

**How it works:**
- `screener.py` has an `ETF_FIELDS` table and `_build_etf`. `_page` builds the exchange query by hand, because
  yfinance's `FundQuery` rejects PCX/BTS.
- Yahoo answers "unauthorized" for yield fields in the screener, so yield and launch date come from a daily quote lookup
  (`_etf_quote`).
- In `screener.js`, the `STOCKS` and `ETFS` objects hold each asset's column sets, pills, quick ranges and presets.
  `C` points at the current one.

**Checked in the running app:**
- US: 5,656 ETFs, topped by VTI, VOO, IVV, SPY. Canada: 2,954, topped by XIC, VFV, FMPB, XEF, XEQT.
- Presets work, along with the issuer list (530 US issuers), the star ratings, the ETF CSV, and switching back to
  Stocks (its own filters kept).
- No console errors.

The user also asked why GOOG and GOOGL both show: they are separate share classes. They were left in.

### Done: Bond screener (December 2026)

The page has a **Bonds** switch with two views, **Treasuries** and **Bond ETFs**. See the README section.

**How it works:**
- `bonds.py` gets Treasury prices from TreasuryDirect FedInvest. It is an HTML form, so `bonds.py` GETs the form for
  its CSRF token, then POSTs the date.
- Issue details come from TA_WS, and amounts outstanding from fiscaldata's MSPD.
- Yields, duration, convexity and DV01 are computed in `bonds.py`. Checked: the 10-year note yields 5.01% at 99.95
  (duration 7.7), the 30-year bond 5.36%. The total outstanding comes to $31.9T.
- Bond ETF credit mix comes from Yahoo quoteSummary topHoldings, fetched in a background thread (`_bond_profiles`).
  Yahoo's fund duration and maturity there are wrong, so they're not used.
- In `screener.js`, the `UST` config has `href` (rows open `bond.html?cusip=`) and `watch: false` (no + button);
  `UST` and `BONDETFS` have `exchange: false`, a `group` function and `inverse` colouring (yields up = red).

**Checked in the running app:**
- 465 Treasuries, of which 14 are on the run; the presets, the Today tab colours and the CSV (465 rows) work.
- Bond ETFs: 1,034 US and 570 Canada, with credit filters (the investment-grade high-yield preset gives 242 matches)
  and a high-yield list.
- Choosing Canada switches to Bond ETFs and disables Treasuries.
- No console errors.

### Done: Advanced chart and Treasury page (December 2026)

User asked for a TradingView-style technical chart on the quote page with a full-screen button and many indicators,
and for Treasuries in the screener to open. See the README sections "Advanced chart" and "Treasury page".

- **Chart:** `static/tchart.js` (one `TChart` object; `TChart.show(symbol, {exchange, dec, rate})` from `showQTab`).
  Canvas, no library. Bars from `/api/bars?symbol=&interval=` in `server.py` (`BAR_PERIODS`; `auto_adjust=False`;
  today's daily bar patched in from `daily_df`; CA10Y from the Bank of Canada, resampled for 1W/1M). Indicators in
  the `IND` table: add one by giving `name`, `kind` (overlay | pane | volume), `params` and `calc(d, p, colour)`
  returning `{lines, fills, hist, dots, levels, band, fixed, fmt, note}`.
- The Quote tab bar now shows for every instrument; the stock-only tabs hide themselves (`QTABS` values).
- **Treasury page:** `bonds.detail()` builds everything from the cached screener universe plus TA_WS auctions for the
  CUSIP. Bill auction rates are `investmentRate` / `highRate` (not `highInvestmentRate`). Bill pricing in scenarios
  inverts the bond-equivalent formula: `100 / (1 + t·y + (t/2 − 0.25)·y²)` past 182 days.
- **Checked in the running app:** AAPL daily (11,588 bars) with 8 indicators, 5D/15m with BTC-USD compared, all
  7 chart types, log and % scales, wheel zoom, pane resize, every drawing tool (drawn, saved, selected, deleted),
  full screen; ^TNX (bp change, no-volume note) and BTC-USD 1D/5m. Treasury pages for a note (10-year: 5.007% at
  99.9453, duration 7.74, matching the screener), a bill, a bond, TIPS and an FRN; rows in the screener open them.
  Not checked: the real browser full-screen API from a physical click (scripted clicks fall back to the window
  overlay), and light mode.

### Done: Fixed income market cards (December 2026)

User asked for the 10-year on the Fixed income tab, laid out like Home's S&P 500 card, with a way to switch to another
index or Treasury. `static/qcard.js`: `quoteCard(el, storageKey, defaultSymbol)` runs for every `[data-qcard]`
element. A 9-character CUSIP starting 912 is treated as a Treasury (data from `/api/screener/bond/{cusip}`), anything
else as a Yahoo symbol (`/api/quote`, `/api/history`).

- **Treasury history:** `bonds.history(cusip, range)`. FedInvest serves one date per request, so a background thread
  (`_fetch_tables`) fetches missing business days newest first, 0.3 s apart, into `cache/fedinvest/YYYY-MM-DD.json`
  (shared by every CUSIP). While it runs the response has `loading` (days left); the card polls every 5 s and labels
  its change pill "since <first day>" until the range is complete.
- Yahoo sends 0 for a closed index's day range; the card hides 0 ranges.
- **Checked in the running app:** ^TNX and CA10Y by default; picker quick list with the 9 on-the-run Treasuries;
  10Y note 91282CRX1 (5.007%, price 99.945, duration 7.74, link to its Treasury page); search "2036" (Treasuries)
  and "hyg" (ETF); HYG 6M and 1Y; history filling with the note and poll; choice kept after reload. Not checked:
  light mode.

### Done: FX, commodity and crypto pages; TradingView / Yahoo-style extras (December 2026)

User asked for commodities and currency pairs to open a viewing page like stocks and bonds, and for the whole site to
be fleshed out towards TradingView, Wealthsimple and Yahoo Finance. See README "Markets and instrument pages".

- `instruments.py` (router `/api/instr`): `markets` (one `yf.download` of ~60 symbols, `saved` 5 min), `info`
  (FX pair parsing `fx_pair`, futures root `fut_root`, contract table `FUT`, curve via `macro._contracts` up to 24
  months tried, 12 kept, cached 15 min), `seasonality` (daily max history resampled to month-ends, `saved` 24 h),
  `analysis` (yfinance targets, recommendations, `get_earnings_dates`, calendar, estimates, upgrades, holders, peers
  from `screener.universe`, `saved` 6 h), `equities` (heatmap and movers from the screener universe).
- FX quote pages, cross-rate links and the converter use Yahoo's symbols: `EURUSD=X` style, or `CAD=X` for USD/CAD.
- `macro.py` items priced from Yahoo carry `sym` (added on read too, so old disk caches have it); on the FX &
  Commodities page those tiles and movers open `/quote.html?s=sym`, and every series pop-up has "Open full page".
- `mkt.js` is shared (tables, converter, cross rates, strength, heatmap, movers); `qextra.js` is the quote page's
  extra cards, started by `QX.render` from `quote.js` after the first quote.
- **Checked in the running app:** FX page tables (8 majors, 25 commodities, 14 coins), sorting, converter, cross rates,
  strength, Gold tile → GC=F page (contract, curve in contango, related metals, 16 years of seasonality); USD/CAD
  page (converter both ways, pair facts, related pairs); AAPL (ratings 38 analysts, target, earnings beat 8 of 8,
  estimates, rating changes, ownership, 8 peers); Equities heatmap (US and Canada, all three colourings, movers tabs,
  sectors, breadth); APIs for BTC-USD, CL=F (backwardation) and ^TNX seasonality in bp. Not checked: light mode.
- Not built: price alerts, a portfolio-level dividend calendar, and options flow (no free source).

### 1. Bond follow-ups (not asked for)

- Individual corporates and munis have no free source (FINRA TRACE needs an account). Individual Government of Canada
  bonds have no free per-bond prices.
- A Treasury yield-curve chart from the screener's own on-the-run yields.

Findings from the original research:
- **ETFs (done; original notes):** `FundQuery` only filters category, exchange, ratings and price, but results carry AUM (`netAssets`),
  expense ratio, yield and NAV returns. Pull the whole US/Canada ETF list once a day and filter locally. Fund flows
  and UCITS: no free data. Focus / niche / region: only approximated from Yahoo's category.
- **Bonds:** individual corporates and munis have no free source (FINRA TRACE needs an account). US Treasuries work
  from TreasuryDirect's free daily prices by CUSIP; bond ETFs as a stand-in for credit.
- Rows should link to `quote.html?s=` (and `quote.html?s=SYM#financials` for stocks).

---

### Done: Portfolio Analytics, Chart Splits, Fixed Income/Options, Cold-Start, Free APIs & Embedded AI Assistant (December 2026)

**Portfolio, Alerts & Risk (`portfolio_ext.py`, `portfolio.html/.js`, `common.js`):**
- Added `/api/portfolio/attribution` (price vs. USD/CAD FX return, dividends, FIFO lots), `/api/portfolio/lots` (`POST`/`DELETE`), `/api/portfolio/simulate` (what-if & rebalance simulator), `/api/alerts` (CRUD + live evaluation for price, 1D %, and yield/CUSIP thresholds), and `/api/events` (Earnings/Dividend/Macro chart markers).
- Gotcha: `cache.saved(key, ttl, build)` returns `(data, stale)` and JSON-serializes to `cache/*.json` — unwrap `[0]` and never pass pandas DataFrames to `saved()` (use in-memory TTL dict `_CLOSES_CACHE`).

**Advanced Chart & Workspace (`tchart.js`, `workspace.html/.js`):**
- Added Earnings (`E`), Dividend (`D`), Macro (`M`) event markers with hover tooltips, indicator templates (`tc:tpls:v1`), `1×1` / `2×1` / `2×2` synced split layouts, and `TChart.applyAction(act)` for AI chart control.
- Added Watchlist/Screener preset panel (using exact `screener.py` keys: `regularMarketPrice`, `regularMarketChangePercent`, `peRatioLtm`, `forwardDividendYieldPercent`, `totalRevenue1YrGrowthPercentLtm`) and JSON layout Export/Import in Workspace.

**Fixed Income & Options Lab (`bonds.py`, `screener.py`, `macro.py`, `options.py`):**
- Added Treasury Ladder Builder (`bonds.ladder()`, `POST /api/screener/bond/ladder`) on Screener.
- Added daily `fedpath_history.json` snapshots (`/api/macro/fedpath/history`) and FOMC/BoC meeting tracker table on Fixed Income (`rates.html`).
- Added Earnings IV vs. 8Q historical move comparison (`GET /api/options/earnings-moves`) and strategy Save / Compare B / Export JSON on Options Lab.

**Cold-Start, Battery & Reliability (`launch.ps1`, `loading.html`, `server.py`, `reader.py`, `dcf.py`, `screener.py`):**
- Lazy-imported `trafilatura` in `reader.py`, deferred `macro_prewarm()` / `_keep_warm()` to FastAPI startup timer, gated background `released` refresh on recent request activity, paused hidden-tab polling.
- Created local Python 3.12 venv at `%LOCALAPPDATA%\MarketsDashboard\venv` (outside OneDrive), pre-compiled `AppId.dll`, and added `static/loading.html` splash so cold boot to first HTTP `200` is ~2.2s.
- Fixed Sunday Faireconomy weekly rollover in `_feed_data()` (`server.py`) by merging with last 14 days of `feed_cache.json`.
- Tightened `_statement()` in `dcf.py` (`notna().sum() >= 8` + core anchor check) to drop mostly-empty Yahoo stub columns; fixed Canadian ETF `AUM == 0` fallback in `screener.py`; attached Bing News RSS links to Analyst Upgrades & Downgrades (`instruments.py`, `qextra.js`).

**SEC Filings PDFs, Insiders, Peer Comps & Cross-Asset (`sec_filings.py`, `filings.js`, `dcf.py`, `xlsx_model.py`, `crossasset.py`, `crossasset.html/.js`, `cc.html/.js`):**
- Added `#filings` tab & Summary strip (`#qEarnBar`) with Next Earnings countdown/consensus, headless Edge PDF conversion (`cache/sec-pdf/`, strips `<base href>` so Edge doesn't stall on SEC images), background PDF prewarm (`GET /api/sec/prewarm`), non-blocking inline blob downloads, and Form 4 XML insider trades + 180-day cluster-buy signal.
- Added `#comps` Peer Comps tab (`GET /api/dcf/comps`) + live-formula `{T}_Comps` sheet in `xlsx_model.py`.
- Added top-level **Cross-Asset** tab (`crossasset.html/.js`): 10-asset Correlation Matrix + 60D regime chart, US Net Liquidity (`WALCL − TGA − ON RRP`) vs. S&P 500 + NY Fed/Treasury plumbing, 19-contract CFTC COT positioning (also on FX/Futures Quote pages), and 10-country IMF WEO Sovereign Scorecard. Added 10Y BIS REER and Crypto Pulse to `cc.html`.

**Embedded AI Market Assistant, Morning Brief & Zero-Cut Voice Briefing (`chat.py`, `app.html`, `common.js`, `home.js`, `style.css`):**
- **AI Chat Drawer (`Ctrl+J`):** Apple-style frosted-glass floating sheet with spring animations, Markdown/table rendering, collapsible tool pills, and toned-down slate-blue palette (`--accent: #5b8ec9` dark / `#2e659e` light, reserving green/red strictly for market moves).
- **Gemini Interactions API (`chat.py`):** Uses `v1/interactions?alt=sse` with `Step[]` (`user_input` / `model_output`), `store: True` + `previous_interaction_id` (preserves `thought_signature` on thinking models), UTF-8 decoding (`r.encoding = "utf-8"`), 503 auto-retry with automatic `gemini-4-hydrogen` → `gemini-3.8-flash` fallback, and all free-tier models in the dropdown (`gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.7-flash`, `gemini-3.6-flash`, `gemini-3.5-flash-lite`).
- **Live AI Tools:** 7 backend data tools (`get_macro_liquidity`, `get_cftc_cot`, `get_ticker_snapshot`, `get_sec_and_insiders`, `get_peer_comps`, `get_portfolio`, `get_cross_asset`) + 4 live UI action tools (`update_chart`, `update_comps_peers`, `navigate_to`, `create_price_alert`).
- **Morning Market Brief + Zero-Cut Voice Briefing:** Collapsible Home card (`GET /api/chat/brief`, cached daily in `cache/morning-brief-YYYY-MM-DD.json`) divided into 6 fixed sections (**Canadian Rates**, **US Rates**, **Canadian Equities**, **US Equities**, **Europe**, **Iran**) gathered in parallel (`12` quotes + `2` Bing RSS feeds + macro/liquidity) and synthesized via `gemini-3.5-flash-lite` structured JSON output. Background-prewarmed TTS via `POST /api/chat/tts` (`gemini-3.8-flash-lite-tts` with `gemini-3.8-flash-tts` fallback, cached WAV served seekably via `GET /api/chat/tts/cached/{key}`). Outer app shell `static/app.html` keeps `<audio>` and the floating mini-player (`↺10`, Play/Pause, `10↻`, Speed, scrubber, Close) alive with **0ms cut** across every tab, equity quote, and news click.

**Possible next ideas discussed (not yet requested):**
- Chat directly with any SEC 10-K / 10-Q PDF from the Filings tab.
- AI `update_dcf` tool to drive DCF assumptions/scenarios live from chat.
- AI `run_screener` tool to run stock/ETF/bond screener queries from chat.
