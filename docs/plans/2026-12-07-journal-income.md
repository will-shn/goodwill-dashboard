# Trade journal, dividends and rebalancer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans (native, chosen by the user). Steps use
> checkbox (`- [ ]`) syntax.

**Goal:** Wealthsimple fills become a reviewable trade journal (also drawn on the advanced chart), plus a 12-month
dividend calendar and a buy-only rebalancer per account, on two new Portfolio tabs.

**Architecture:** Sync saves every buy/sell/dividend to `wealthsimple_activities.json`. `journal.py` (router
`/api/journal`) pairs fills into FIFO round trips, keeps notes in `journal.json`, and reviews closed trades against daily
bars. `income.py` (router `/api/income`) projects dividends and plans buy-only deposits. `static/journal.js` renders the
Journal and Income & Rebalance tabs; `tchart.js` draws fills.

**Tech Stack:** FastAPI, ws-api 0.41.1, yfinance 1.8.0, plain JS. Tests: plain-assert scripts with the venv python.

**Spec:** `docs/specs/2026-12-07-journal-income-design.md`

## Global Constraints
- Never place orders or move money; suggestions only. Never read or print `.env` or `wealthsimple_session.json`.
- Wealthsimple only; no manual trade entry.
- Withholding: 15% on US-listed securities in TFSA / FHSA / non-registered; 0% on US-listed in the RRSP.
- New local files: `wealthsimple_activities.json`, `journal.json`, `rebalance_targets.json` (personal data, git-ignored).
- Default tags: Earnings, Core Long, Macro, plus user-added.

## Review Focus
1. A sell larger than the open FIFO quantity (activities that start mid-position) must not crash or go negative:
   unmatched sell quantity is dropped from the journal with a flag.
2. Partial sells: one buy closed by two sells gives two closed trades sharing the opening id (and notes).
3. Rebalancer never suggests a sell, never spends more than the deposit, whole shares when not fractional.
4. Dividend projection for a holding Yahoo has no dividends for = 0, not an error; ETFs listed in Canada get 0%
   withholding even in a TFSA.
5. An account with no targets: the rebalancer says so instead of inventing weights.

## Tasks

### Task 1: Save activities on sync (`wealthsimple_sync.py`)
- `normalize_activity(a: dict, account_id: str) -> dict | None`: keeps DIY/MANAGED/CRYPTO/NEW_ISSUE buys and sells
  and DIVIDEND; returns `{id, account, securityId, date, time, side: buy|sell|dividend, qty, price, amount, currency,
  fees, fxRate, realizedPnl, withholding, payableDate, recordDate, grossRate}`; price = amount / qty.
- `account_kind(acct: dict) -> str` in TFSA / FHSA / RRSP / RESP / NONREG / CRYPTO / CASH (from id and
  `unifiedAccountType`).
- `_save_activities(ws, accounts, securities)` writes `{asOf, accounts: {id: {name, kind}}, securities: {secId:
  {symbol, ticker, currency, fractional, divFrequency, events}}, activities: [...]}`; called at the end of
  `_sync_with_client` inside try/except. Symbols for closed positions from `get_security_market_data`.
- Tests (`tests/test_journal.py`): `test_normalize_buy_sell_dividend`, `test_normalize_ignores_deposits`,
  `test_account_kind`.

### Task 2: Round trips, notes and stats (`journal.py`)
- `round_trips(fills: list[dict]) -> list[dict]` FIFO per (account, symbol). Trade: `{id, account, symbol, side:
  long, status: open|closed, openDate, closeDate, qty, entry, exit, pnl, ret, days, wsPnl, fills}`.
- `tag_stats(trades, notes) -> list[{tag, n, wins, winRate, avgRet, avgDays}]` over closed trades.
- `review(trade, note, bars) -> {since1w, since1m, since3m, firstHit: target|stop|neither|None, leftOnTable}`.
- Notes: `journal.json` `{notes: {id: {thesis, target, stop, tag, outcome}}, tags: [...]}`.
- Endpoints: `GET /api/journal`, `PUT /api/journal/notes/{id}`, `POST /api/journal/tags`,
  `GET /api/journal/fills?symbol=`.
- Tests: FIFO with a partial sell, oversell flagged, P&L equals Wealthsimple's realizedPnl on a single-buy trade,
  tag stats, review first-hit and left-on-table on synthetic bars.

### Task 3: Dividends and rebalancer (`income.py`)
- `withholding_rate(kind, symbol, currency) -> float`.
- `project(holdings, divinfo, kinds, today) -> {months: [{month, byAccount, total}], rows: [...]}`.
- `plan_buys(positions, targets, deposit, fx_usdcad) -> {buys, spent, leftover, notes}` (water-filling).
- Endpoints: `GET /api/income`, `GET/PUT /api/income/targets`, `POST /api/income/plan`.
- Tests: withholding rules, projection hand count for two holdings, water-filling (largest shortfall first, no sells,
  spends ≤ deposit, whole shares when not fractional), no targets.

### Task 4: Portfolio tabs (`portfolio.html`, `static/journal.js`, `style.css`)
- Tab bar `Overview | Journal | Income & Rebalance` (hash `#journal`, `#income`), reusing `.q-tabs`.
- Journal: stats by tag, Needs review, open and closed trades with review columns; a notes editor.
- Income & Rebalance: received, upcoming, 12-month projection by month and account, yield on cost; targets editor
  and the buy plan.

### Task 5: Fills on the chart (`tchart.js`)
- Load `/api/journal/fills?symbol=`; draw buy/sell arrows at fill price and date; dashed target/stop for open trades;
  click an arrow → popup with the trade's notes and a link to the Journal tab.

### Task 6: Verify and document
- Real sync through the dev server; compare P&L with realizedPnl; arrows on the right bars; README and HANDOFF.
