# Frontend restructure: from shared globals to ES modules (brief for Gemini)

You are taking over a refactor of the GoodWill markets dashboard frontend. Read this whole brief before you change
anything. The goal is **no visible change at all**: every page must look and behave exactly as it does now. What
changes is how the JavaScript is organised.

Project folder: `C:\Users\willi\dev\finance-dashboard` (a local git repository, branch `main`, no remote).
Also read `HANDOFF.md`; it records how the app works and why many details are the way they are.

## Ground rules (from the owner; not negotiable)

- **Never open, print or copy `.env` or `wealthsimple_session.json`.** They hold API keys and a live brokerage
  session. Don't touch the other gitignored personal files either (holdings, watchlist, alerts, journal).
- **Work on a branch:** `git switch -c refactor/frontend-modules`. Commit at the end of each phase, with the
  phase in the message. Never commit to `main`, never merge, never push. The owner reviews and merges.
- **No build step, no bundler, no npm packages, no TypeScript.** Browsers load native ES modules directly. Keep it
  that way.
- **No paid APIs or accounts.** Don't change the backend beyond what Phase 1 needs in `server.py`.
- **No unrequested cleanup.** Don't rename things, reformat files, "improve" logic, or fix unrelated bugs you notice
  along the way. Note them in your final report instead. A move is a move: the code that lands in a new file should
  match the old code except for `import`/`export` lines and the explicit `window.` hooks listed below.
- **Don't break the design language.** Don't touch `style.css` unless a moved file needs a path change.
- **Verify every phase in the running app** (see "How to verify"), and run the tests. Never say something works
  without having checked it.

## How the frontend works today

- `static/` holds about 30 plain scripts loaded with classic `<script src>` tags at the end of each page's `<body>`.
  Every page loads `common.js` first, then its own scripts:

  | Page | Scripts, in order |
  |---|---|
  | index.html | common, home |
  | portfolio.html | common, portfolio, pfrisk, journal |
  | equities.html | common, equities, mkt, thirteenf, earnhub |
  | quote.html | common, dcf, valhist, filings, tchart-ext, tchart, mkt, qextra, tearsheet, quote |
  | rates.html | common, macro, qcard |
  | cc.html | common, macro, cc, mkt |
  | curves.html | common, curves |
  | screener / options / news / workspace / crossasset / bond / polymarket.html | common + the script of the same name |
  | app.html, loading.html, dcf.html, macro.html | inline scripts only (shell, splash and redirects); leave them alone |

- **All classic scripts share one global scope.** Any top-level `function`, `const` or `let` in one script is
  visible to every later script on the same page. Page scripts call `common.js` helpers by bare name (`$`, `esc`,
  `num`, `getJSON`, `initHeader`, `registerChart`, `REDUCED` and many more). Pages that load several scripts also
  call each other's functions (for example `mkt.js` is shared by three pages, and quote.html's scripts call into
  `tchart.js` and `dcf.js`).
- **Hooks set on `window` on purpose.** Other scripts, the AI assistant drawer and the desktop shell reach these
  through `window`. They must stay on `window` with the same names:
  `onSubViewChange, BriefPlayer, syncNav, popOutWindow, openTearSheet, loadRiskLab, initEarnView, consumeAiAction,
  askAi, ValHist, TChart, TCX, ScreenerPanel, OptionsPanel, FinPanel, FilingsPanel, CurvePanel`.
- **Cache-busting (`server.py`, `class VersionedStatic`).** When the server sends a page, it rewrites
  `src="x.js"`/`href="x.css"` to `x.js?v=<file modified time>`, and serves `?v=` files with an immutable one-year
  cache. Stamped pages are memoised for 10 s (`PAGE_TTL`), so after editing a file, wait 10 s before reloading.
  **Two limits matter here:**
  1. The regex is `(src|href)="([\w.\-]+\.(?:js|css))"`, which only matches flat file names. `lib/format.js` would
     not be stamped.
  2. A module's own `import` lines are inside the JavaScript, so the server never sees them. Unstamped imports would
     be cached by the browser and by the service worker (`static/sw.js`, which serves `?v=` assets cache-first), so
     an edited shared module would keep running its old copy. **Phase 1 exists to solve this.**
- **`common.js` (2,610 lines)** is already divided into sections by `// ----------` comments: formatting; hiding
  values; theme; market hours; ticker search; motion helpers; header wiring; line chart; chart registry; axis
  ticks; release history chart; release pop-up; tagged headlines; Reader; outlet picker; Export; the top strip;
  calendar regions; alerts; command palette; AI assistant drawer; Morning Brief player. These are the seams to split
  along.
- **Tests (`tests/run_all.py`)**:
  - `tests/js_globals.js` parses every page's scripts as one shared global scope. It fails on a name declared
    twice, on a call to something nothing declares, and on a read of an out-of-scope variable. It currently assumes
    classic scripts only, so it has to learn about modules (Phase 2).
  - `tests/test_chart.js` loads `static/tchart-ext.js` with Node's `require()`. Keep that file's CommonJS/UMD
    export working (or change the test to dynamic `import()` in the same commit).

## The approach: three phases

Each phase leaves the app fully working and gets its own commit.

### Phase 1: module plumbing (no code moves)

1. **Import map.** In `VersionedStatic`, when stamping a page, insert into `<head>` (before any script) a
   `<script type="importmap">` that maps every `.js` file under `static/` (subfolders included) to its stamped URL,
   for example `{"imports": {"/lib/format.js": "/lib/format.js?v=1765200000", ...}}`. Build the map from the files
   on disk each time the page is built; the existing 10 s memo already caches the result. Modules must then import
   only by absolute path (`import {esc} from "/lib/format.js"`), so every import goes through the map and gets a
   `?v=` URL.
2. **Stamp subfolder paths in tags.** Widen the `ASSET` regex so `src="lib/x.js"` and `src="/lib/x.js"` are
   stamped too. Keep the existing flat-name behaviour.
3. **Defer the page scripts.** Add `defer` to every classic `<script src>` on the pages in the table above.
   Deferred classic scripts and module scripts run in document order once parsing finishes, which is what lets a
   module run before the classic scripts that depend on it (Phase 2). The scripts are already at the end of
   `<body>`, so the DOM is just as ready as before. Check for any code that relied on running mid-parse (unlikely).
4. Add a test in `tests/test_backend.py` that requests a page and checks that the import map is present and that
   its URLs carry `?v=`.

Commit: "Phase 1: import map and deferred page scripts".

### Phase 2: split `common.js` into modules, with a bridge

1. Create `static/lib/` and move each section of `common.js` into a module there, grouping small neighbouring
   sections. A reasonable split:
   - `format.js`: formatting, hiding values, market hours
   - `theme.js`
   - `motion.js`: motion helpers, `initSegs`, pane transitions, prefetch and quote warm-up
   - `header.js`: ticker search, nav, header wiring, window controls, clock
   - `charts.js`: line chart, chart registry, axis ticks, release chart and pop-up
   - `news.js`: tagged headlines, Reader, outlet picker
   - `export.js`
   - `strip.js`
   - `alerts.js`
   - `palette.js`: command palette
   - `assistant.js`: AI drawer
   - `brief.js`: Morning Brief player

   Each module `export`s its names and `import`s what it uses from the others (absolute paths). Watch for circular
   imports between header, charts and assistant. If one appears, move the shared helper down into `format.js` or
   `motion.js`; don't restructure logic.
2. Create `static/lib/bridge.js`. It imports everything the old `common.js` declared at top level and assigns each
   name to `window`, so page scripts that are still classic keep finding them as globals. Keep the list explicit, one
   line per name, not a loop over `Object.entries` of a namespace import, so the lint can read it.
3. Replace `<script src="common.js">` on every page with `<script type="module" src="/lib/bridge.js"></script>`,
   placed before the page's deferred scripts. Delete `common.js` only when every name in it has a home.
4. **Watch out for two things:**
   - Modules are always strict mode: an assignment to an undeclared variable now throws.
   - A `let` that page scripts reassign (rather than just read) can't be bridged by value: a page script assigning
     `window.x = ...` won't update the module's binding. Search the page scripts for assignments to `common.js`
     names. For any you find, give the module a small setter and use it, or keep that one value on `window`.
5. Teach `tests/js_globals.js` about modules:
   - treat names assigned in `bridge.js` as page globals;
   - parse `lib/*.js` as modules (`sourceType: "module"`) and check each module's imports resolve to real exports;
   - keep every existing check for the classic page scripts.

Commit: "Phase 2: common.js split into lib/ modules behind a window bridge".

### Phase 3: page scripts become modules, one at a time

For one page script at a time:
1. Change its tag to `type="module"`.
2. Add `import` lines for everything it uses from `lib/`.
3. Make the names it shares with other scripts on its page explicit `export`s and `import`s.
4. Keep the `window` hooks listed above as explicit `window.X = ...` lines.

Start with the small, single-page ones to prove the pattern (`news.js`, `pfrisk.js`, `polymarket.js`, `bond.js`).
Then do the pages whose scripts call each other (equities, portfolio, rates, cc). Do quote.html (10 scripts,
`tchart.js` at 2,100 lines) last. Commit after each page, or each small group of pages.

When no classic script still reads a bridged name, remove that name from `bridge.js`. When the bridge is empty,
delete it.

It's fine to stop after any page. A half-converted app is a valid state because the bridge keeps it working. If
something gets hard (circular imports in `quote.html`, timing between `tchart.js` and `tchart-ext.js`), stop
there, commit what works, and describe the problem in your report rather than forcing it.

## How to verify (every phase)

1. `.venv\Scripts\python.exe tests\run_all.py` must report 7/7 suites passed (more if you add suites).
2. Run a second server on port 8001 so the owner's app on 8000 keeps running:
   `%LOCALAPPDATA%\MarketsDashboard\venv\Scripts\python.exe tests\dev_server.py`. Don't stop or restart the
   server on port 8000.
3. In a browser, open every page on port 8001 and check:
   - The console shows no new errors. Two errors already appear in the Claude browser pane and can be ignored: "An
     unknown error occurred when fetching the script" (the service worker) and a view-transition "Page already
     revealed".
   - Pages to open: `/`, `/portfolio.html`, `/equities.html`, `/equities.html?view=market`,
     `/equities.html?view=earnings`, `/equities.html?view=superinvestors`, `/quote.html?s=AAPL`,
     `/quote.html?s=SHOP.TO`, `/rates.html`, `/rates.html?view=cb`, `/curves.html`, `/cc.html?view=fx`,
     `/cc.html?view=commodities`, `/cc.html?view=crypto`, `/crossasset.html`, `/screener.html`, `/options.html`,
     `/news.html`, `/workspace.html`, `/bond.html`, `/polymarket.html`.
4. Try the shared features on at least three pages:
   - the ticker search (`/` key);
   - the command palette (Ctrl+K);
   - the AI drawer (Ctrl+J) opening;
   - theme toggle;
   - hide values;
   - Export charts menu;
   - alerts bell;
   - a news article opening in the Reader;
   - sliding tab pills (subnav and segmented controls);
   - the curve analyzer's Full screen button;
   - quote page range buttons and the advanced chart.
5. Check cache-busting is real: edit a `lib/` module (add a harmless comment), wait 10 s, reload, and confirm in
   the Network panel that it was fetched with a new `?v=`.

## What to hand back

A short report:
- which phases and which pages are done;
- the commits on the branch;
- what you verified and how;
- anything you didn't finish and why;
- any bugs you noticed but deliberately didn't fix.

Also add a dated section to `HANDOFF.md` describing the new structure: where the modules live, the import map,
the bridge and what's still classic. Commit it with the last phase you finish.
