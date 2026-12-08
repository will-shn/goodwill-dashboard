# Command palette commands and instant startup (design, approved 2026-12-07)

## Why
The user wants the app to feel instant and keyboard-driven: open with numbers already on screen, and run any common
action from `Ctrl+K`.

## Goals
- `>` commands in the palette, with arguments.
- Every page opens instantly with its last data, then refreshes.

## Non-goals / anti-goals
- Never show old numbers without saying how old they are.
- Never serve stale JS/CSS after an edit (keep the `?v=<mtime>` scheme working).

## Decisions
- Accepted as proposed by the user.
- Startup approach (Claude's call): a service worker rather than a one-off Home snapshot, because it covers every
  page and every navigation, and also works while the server is still booting.

## Design
**Palette (`common.js` `initCommandPalette`)**
- Typing `>` switches to commands; arguments follow the command name. Commands: Export Excel / Export PowerPoint
  (current page), Export DCF model SYM, Sync Wealthsimple, Open DCF / Comps / Chart / Filings SYM, Tear sheet SYM,
  What changed SYM, Replay SYM, Alert SYM PRICE, Pop out, Toggle theme, Toggle privacy. Recent commands first
  (localStorage). Commands for features not built yet are added as those features land.

**Instant startup (`static/sw.js`)**
- Service worker on `127.0.0.1:8000`: HTML network-first with cache fallback; versioned `?v=` assets cache-first;
  selected `GET /api/*` responses stale-while-revalidate.
- When a page is drawn from cached data, an "as of 9:42" label shows until live data arrives; the existing
  `"stale": true` re-ask still works.
- `desktop.py` / `loading.html` open the app directly once the service worker is installed, so the cached app shows
  even while uvicorn starts. If that navigation fails (first run, no service worker yet), fall back to `loading.html`
  as today.
- No POST requests or exports are cached; local-only endpoints unaffected.

## Check
Cold start with the server stopped shows the last Home within ~100 ms and live data after boot; editing a JS file then
Ctrl+R serves the new file; each palette command works; no console errors.
