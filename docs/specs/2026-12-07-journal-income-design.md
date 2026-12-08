# Trade journal, dividend calendar and zero-sell rebalancer (design, approved 2026-12-07)

## Why
The user trades in Wealthsimple (TFSA, FHSA, RRSP) and wants to learn from their own trades: which setups win, whether
they exit well, and whether their thesis was right. They also want to plan dividend income and put new deposits to
work without selling.

## Goals
- Every Wealthsimple buy and sell, paired into round trips, with notes and review stats.
- Fills drawn on the advanced chart.
- A 12-month dividend calendar by account, after withholding tax.
- A per-account rebalancer that only buys.

## Non-goals / anti-goals
- No manual trade entry, no other brokers (user chose Wealthsimple only).
- Never place orders or move money. Suggestions only; the user trades in Wealthsimple.
- Don't touch `.env` or print the Wealthsimple session (`wealthsimple_session.json`).

## Decisions (user)
- Journal answers three questions: which setups win, did I exit well, was the thesis right.
- Source: Wealthsimple only.
- Placement: two new tabs on the Portfolio page, **Journal** and **Income & Rebalance**. No new nav link.
- Rebalancer targets are per account; fractional buys allowed where Wealthsimple allows them.

## Design
**Fills (`wealthsimple_sync.py`)**
- On sync, pull every activity with `ws.get_activities(account_id, load_all=True)` (today: latest 100 only) and save
  buys, sells and dividends to `wealthsimple_activities.json` (local only, like the other `wealthsimple_*` files). Keep `canonicalId`, account, security id, Yahoo symbol, date/time, side, quantity, price, amount, `fees`,
  `fxRate`, `realizedPnl`, and for dividends `withholdingTaxAmount`, `payableDate`, `recordDate`, `grossDividendRate`.
- Existing holdings lot logic stays as is.

**Journal (`journal.py`, router `/api/journal`; Portfolio tab `Journal`)**
- Round trips: per account and symbol, FIFO-pair sells against buys. A partial sell closes part of a trade.
- Notes per trade in `journal.json` (keyed by the opening fill's `canonicalId`): thesis, target, stop, tag, outcome
  note. Tags: Earnings, Core Long, Macro, plus user-added.
- Stats: win rate, average return and average holding time by tag; per closed trade the return since exit at 1W / 1M /
  3M, whether target or stop was touched first (daily highs/lows), and "left on the table" (best price within 3M of the
  exit vs exit price). A "Needs review" list: closed trades without an outcome note.
- Chart (`tchart.js`): buy/sell arrows at the fill price and date (new event source next to the E/D/M markers),
  dashed target/stop lines for open trades; clicking an arrow opens the trade's notes.

**Dividends (`Income & Rebalance` tab)**
- Received: from the saved dividend activities, net of withholding.
- Upcoming: `ws.get_security_dividend_details` (ex-date, pay date, frequency) with yfinance as fallback.
- Projection: next 12 months by month and by account = shares held × last regular payment × frequency, after
  withholding (15% on US-listed securities in TFSA/FHSA and non-registered; 0% on US-listed in the RRSP). Yield on
  cost per holding.

**Rebalancer (same tab)**
- Per-account target weights saved in `rebalance_targets.json`.
- Input: account and deposit amount. Buy-only allocation: fill the largest shortfalls against target first
  (water-filling), then size each buy. Fractional where the security allows it (check `allowedOrderSubtypes` from
  `FetchSecurityMarketData`; confirm this flag during the build), whole shares otherwise, leftover cash shown.
- Note when a buy needs CAD→USD conversion.

## Left to the builder
Tab layout and chart styles within the existing Portfolio page look; how to show multi-account trades in one list.

## Check
Sync, then compare the journal's realized P&L per closed trade with Wealthsimple's `realizedPnl`; arrows land on the
right bars; projection totals match a hand count for two holdings; rebalancer never suggests a sell and spends no more
than the deposit.
