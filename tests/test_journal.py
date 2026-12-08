"""Tests for the trade journal, dividend projection and buy-only rebalancer.

Run with the app's venv Python from the project folder:
    & "$env:LOCALAPPDATA\\MarketsDashboard\\venv\\Scripts\\python.exe" tests\\test_journal.py
"""
from __future__ import annotations

import math
import sys
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import wealthsimple_sync as wss  # noqa: E402


def close(a, b, tol=1e-6):
    return a is not None and b is not None and math.isclose(a, b, rel_tol=tol, abs_tol=tol)


def ws_act(**kw):
    """A Wealthsimple activity as ws-api returns it (strings for numbers, ISO times)."""
    base = {"accountId": "tfsa-abc", "canonicalId": "act-1", "securityId": "sec-AAPL", "type": "DIY_BUY",
            "subType": "MARKET_ORDER", "status": "FILLED", "occurredAt": "2026-03-02T15:31:02.000000+00:00",
            "assetQuantity": "2.0", "amount": "400.00", "currency": "USD", "fees": None, "fxRate": "1.36",
            "realizedPnl": None, "withholdingTaxAmount": None, "payableDate": None, "recordDate": None,
            "grossDividendRate": None, "amountSign": "negative"}
    base.update(kw)
    return base


# ---------------------------------------------------------------- Task 1: activities saved on sync
def test_normalize_buy_sell_dividend():
    b = wss.normalize_activity(ws_act(), "tfsa-abc")
    assert b["side"] == "buy" and b["id"] == "act-1" and b["account"] == "tfsa-abc", b
    assert b["date"] == "2026-03-02" and b["time"] == "15:31", b
    assert close(b["qty"], 2.0) and close(b["price"], 200.0) and close(b["amount"], 400.0), b
    assert close(b["fxRate"], 1.36) and b["fees"] == 0.0 and b["currency"] == "USD", b

    s = wss.normalize_activity(ws_act(canonicalId="act-2", type="DIY_SELL", subType="LIMIT_ORDER", assetQuantity="1",
                                      amount="250", realizedPnl="50.0", fees="0.5", amountSign="positive"), "tfsa-abc")
    assert s["side"] == "sell" and close(s["price"], 250.0) and close(s["realizedPnl"], 50.0) and close(s["fees"], 0.5), s

    d = wss.normalize_activity(ws_act(canonicalId="act-3", type="DIVIDEND", subType=None, assetQuantity="10",
                                      amount="2.13", withholdingTaxAmount="0.37", grossDividendRate="0.25",
                                      payableDate="2026-05-15", recordDate="2026-05-11"), "tfsa-abc")
    assert d["side"] == "dividend" and close(d["amount"], 2.13) and close(d["withholding"], 0.37), d
    assert d["payableDate"] == "2026-05-15" and close(d["grossRate"], 0.25), d

    m = wss.normalize_activity(ws_act(canonicalId="act-4", type="MANAGED_BUY", subType=None), "tfsa-abc")
    assert m["side"] == "buy", m
    c = wss.normalize_activity(ws_act(canonicalId="act-5", type="CRYPTO_SELL", subType="MARKET_ORDER"), "tfsa-abc")
    assert c["side"] == "sell", c


def test_normalize_ignores_deposits_and_unfilled():
    assert wss.normalize_activity(ws_act(type="DEPOSIT", subType="E_TRANSFER", securityId=None), "x") is None
    assert wss.normalize_activity(ws_act(type="INTEREST"), "x") is None
    assert wss.normalize_activity(ws_act(assetQuantity=None), "x") is None  # an order not filled yet ("TBD")
    assert wss.normalize_activity(ws_act(assetQuantity="0"), "x") is None


def test_account_kind():
    assert wss.account_kind({"id": "tfsa-dM5p8cA", "unifiedAccountType": "SELF_DIRECTED_TFSA"}) == "TFSA"
    assert wss.account_kind({"id": "rrsp-x1"}) == "RRSP"
    assert wss.account_kind({"id": "fhsa-x1"}) == "FHSA"
    assert wss.account_kind({"id": "non-registered-x"}) == "NONREG"
    assert wss.account_kind({"id": "x", "unifiedAccountType": "SELF_DIRECTED_NON_REGISTERED"}) == "NONREG"
    assert wss.account_kind({"id": "non-registered-crypto-x", "unifiedAccountType": "SELF_DIRECTED_CRYPTO"}) == "CRYPTO"
    assert wss.account_kind({"id": "ca-cash-msb-x", "unifiedAccountType": "CASH"}) == "CASH"


def test_to_security_currency():
    # a US stock bought from a CAD account: Wealthsimple reports CAD amounts and the FX rate it used
    a = wss.normalize_activity(ws_act(currency="CAD", amount="279.00", assetQuantity="1", fxRate="1.395", fees="0",
                                      realizedPnl=None), "tfsa-abc")
    wss.to_security_currency(a, "USD")
    assert close(a["price"], 200.0) and close(a["amount"], 200.0) and a["currency"] == "USD", a
    b = wss.normalize_activity(ws_act(currency="CAD", fxRate="0.7168", amount="279.00", assetQuantity="1"), "x")
    wss.to_security_currency(b, "USD")  # the rate quoted the other way round
    assert close(b["price"], 199.99, tol=1e-3), b
    c = wss.normalize_activity(ws_act(currency="CAD", fxRate=None, amount="279.00", assetQuantity="1"), "x")
    wss.to_security_currency(c, "USD")
    assert c["currency"] == "CAD" and c.get("fxUnknown") is True, c  # left as reported, flagged
    d = wss.normalize_activity(ws_act(currency="USD"), "x")
    wss.to_security_currency(d, "USD")
    assert close(d["price"], 200.0) and "fxUnknown" not in d


def test_fractional_flag():
    assert wss.fractional_allowed({"allowedOrderSubtypes": ["MARKET", "LIMIT", "FRACTIONAL"]}) is True
    assert wss.fractional_allowed({"allowedOrderSubtypes": ["MARKET", "LIMIT"]}) is False
    assert wss.fractional_allowed({}) is None  # unknown: the rebalancer then buys whole shares


# ---------------------------------------------------------------- Task 2: round trips, stats, review
import journal  # noqa: E402


def fill(id, side, date, qty, price, fees=0.0, pnl=None, sym="AAPL", acct="tfsa-abc", time="15:00"):
    return {"id": id, "account": acct, "symbol": sym, "side": side, "date": date, "time": time, "qty": qty,
            "price": price, "amount": qty * price, "fees": fees, "realizedPnl": pnl, "currency": "USD"}


def test_round_trips_fifo_partial():
    fills = [fill("b1", "buy", "2026-01-05", 10, 100.0), fill("b2", "buy", "2026-02-02", 10, 120.0),
             fill("s1", "sell", "2026-03-02", 4, 130.0), fill("s2", "sell", "2026-04-01", 10, 90.0)]
    t = journal.round_trips(fills)
    closed = [x for x in t if x["status"] == "closed"]
    opened = [x for x in t if x["status"] == "open"]
    # s1 closes 4 of b1; s2 closes the other 6 of b1 and 4 of b2; 6 of b2 stay open
    assert [(c["id"], c["qty"]) for c in closed] == [("b1", 4), ("b1", 6), ("b2", 4)], closed
    assert close(closed[0]["pnl"], 120.0) and close(closed[0]["ret"], 0.30), closed[0]
    assert close(closed[1]["pnl"], -60.0) and close(closed[2]["pnl"], -120.0), closed
    assert closed[0]["days"] == 56 and closed[0]["closeDate"] == "2026-03-02", closed[0]
    assert len(opened) == 1 and opened[0]["id"] == "b2" and close(opened[0]["qty"], 6) and close(opened[0]["entry"], 120.0)
    assert len({c["key"] for c in t}) == len(t)  # row keys are unique even when two rows share an opening id


def test_round_trips_fees_and_ws_pnl():
    fills = [fill("b1", "buy", "2026-01-05", 10, 100.0, fees=1.0), fill("s1", "sell", "2026-03-02", 10, 110.0, fees=1.0, pnl=98.0)]
    c = journal.round_trips(fills)[0]
    assert close(c["pnl"], 98.0) and close(c["wsPnl"], 98.0), c  # one buy, one sell: FIFO = Wealthsimple's ACB P&L


def test_round_trips_oversell_flagged():
    # the activity history starts mid-position: a sell bigger than what we saw bought
    fills = [fill("b1", "buy", "2026-01-05", 2, 100.0), fill("s1", "sell", "2026-03-02", 5, 110.0)]
    t = journal.round_trips(fills)
    assert [(x["id"], x["qty"], x["status"]) for x in t] == [("b1", 2, "closed")], t
    un = journal.round_trips(fills, unmatched := [])
    assert unmatched and close(unmatched[0]["qty"], 3) and unmatched[0]["id"] == "s1", unmatched


def test_round_trips_separate_accounts_and_symbols():
    fills = [fill("b1", "buy", "2026-01-05", 1, 10.0, acct="A"), fill("s1", "sell", "2026-01-09", 1, 12.0, acct="B"),
             fill("b2", "buy", "2026-01-05", 1, 10.0, sym="MSFT"), fill("s2", "sell", "2026-01-06", 1, 11.0, sym="MSFT")]
    t = journal.round_trips(fills)
    assert sorted((x["id"], x["status"]) for x in t) == [("b1", "open"), ("b2", "closed")], t


def test_tag_stats():
    trades = [{"id": "a", "status": "closed", "pnl": 10, "ret": 0.10, "days": 10},
              {"id": "b", "status": "closed", "pnl": -5, "ret": -0.05, "days": 20},
              {"id": "c", "status": "closed", "pnl": 3, "ret": 0.03, "days": 30},
              {"id": "d", "status": "open", "pnl": None, "ret": None, "days": 5}]
    notes = {"a": {"tag": "Earnings"}, "b": {"tag": "Earnings"}}
    s = {r["tag"]: r for r in journal.tag_stats(trades, notes)}
    assert s["Earnings"]["n"] == 2 and close(s["Earnings"]["winRate"], 0.5) and close(s["Earnings"]["avgRet"], 0.025)
    assert s["Untagged"]["n"] == 1 and close(s["All"]["avgDays"], 20.0) and s["All"]["n"] == 3, s


def test_review_first_hit_and_left_on_table():
    bars = [("2026-01-05", 101, 99, 100), ("2026-01-06", 104, 98, 103), ("2026-01-07", 111, 100, 110),
            ("2026-01-08", 112, 105, 108), ("2026-01-15", 115, 107, 114), ("2026-02-09", 109, 100, 105),
            ("2026-04-10", 96, 90, 92)]
    t = {"status": "closed", "openDate": "2026-01-05", "closeDate": "2026-01-08", "exit": 108.0, "entry": 100.0}
    r = journal.review(t, {"target": 110, "stop": 97}, bars)
    assert r["firstHit"] == "target", r                    # high 111 on 01-07 before any low <= 97
    assert close(r["leftOnTable"], 115 / 108 - 1), r        # best high within 3 months after exit
    assert close(r["since1w"], 114 / 108 - 1), r            # first close on or after exit + 7 days (01-15)
    assert close(r["since1m"], 105 / 108 - 1) and close(r["since3m"], 92 / 108 - 1), r
    assert journal.review(t, {"target": 130, "stop": 98}, bars)["firstHit"] == "stop"   # low 98 on 01-06
    assert journal.review(t, {}, bars)["firstHit"] is None
    open_t = {"status": "open", "openDate": "2026-01-05", "closeDate": None, "exit": None, "entry": 100.0}
    r2 = journal.review(open_t, {"target": 200, "stop": 50}, bars)
    assert r2["firstHit"] == "neither" and r2["leftOnTable"] is None and r2["since1w"] is None, r2


def test_fills_from_holdings_fallback():
    doc = {"holdings": [{"symbol": "XEQT.TO", "account": "Tuition", "currency": "CAD",
                         "lots": [{"id": "x1", "type": "buy", "date": "2026-11-12", "quantity": 3, "price": 40.0, "fees": 0}]},
                        {"symbol": "ZEB.TO", "account": "Non-Reg", "currency": "CAD"}]}
    f = journal.fills_from_holdings(doc)
    assert f == [{"id": "x1", "account": "Tuition", "symbol": "XEQT.TO", "side": "buy", "date": "2026-11-12", "time": "",
                  "qty": 3, "price": 40.0, "amount": 120.0, "fees": 0, "realizedPnl": None, "currency": "CAD"}], f


# ---------------------------------------------------------------- Task 3: dividends and rebalancer
import income  # noqa: E402
from datetime import date  # noqa: E402


def test_withholding_rate():
    assert income.withholding_rate("TFSA", "AAPL", "USD") == 0.15
    assert income.withholding_rate("FHSA", "AAPL", "USD") == 0.15
    assert income.withholding_rate("NONREG", "AAPL", "USD") == 0.15
    assert income.withholding_rate("RRSP", "AAPL", "USD") == 0.0
    assert income.withholding_rate("TFSA", "VFV.TO", "CAD") == 0.0   # Canadian-listed, even if it holds US stocks
    assert income.withholding_rate("TFSA", "MU.NE", "CAD") == 0.0
    assert income.withholding_rate(None, "AAPL", "USD") == 0.15      # account type unknown: assume taxable


def test_regular_payment_ignores_special():
    assert close(income.regular_payment([0.20, 0.20, 0.21, 0.21, 1.50]), 0.21)  # a special dividend at the end
    assert close(income.regular_payment([0.20, 0.22]), 0.22)
    assert income.regular_payment([]) is None


def test_projection_hand_count():
    holdings = [{"symbol": "XEQT.TO", "account": "TFSA", "currency": "CAD", "quantity": 100, "cost": 3000.0},
                {"symbol": "AAPL", "account": "TFSA", "currency": "USD", "quantity": 10, "cost": 2000.0},
                {"symbol": "GOLD", "account": "TFSA", "currency": "CAD", "quantity": 5, "cost": 100.0}]
    div = {"XEQT.TO": {"perShare": 0.20, "freq": 4, "lastEx": "2026-12-20", "payOffset": 0},
           "AAPL": {"perShare": 0.26, "freq": 4, "lastEx": "2026-11-10", "payOffset": 0}}
    p = income.project(holdings, div, {"TFSA": "TFSA"}, date(2026, 12, 7), fx_usdcad=1.40)
    rows = {r["symbol"]: r for r in p["rows"]}
    assert close(rows["XEQT.TO"]["next12Net"], 80.0), rows["XEQT.TO"]            # 4 payments x 100 x 0.20
    assert close(rows["AAPL"]["next12Net"], 8.84) and close(rows["AAPL"]["next12Cad"], 12.376), rows["AAPL"]
    assert close(rows["AAPL"]["withholding"], 0.15) and close(rows["AAPL"]["yieldOnCost"], 4 * 0.26 * 10 / 2000)
    assert rows["GOLD"]["next12Net"] == 0 and rows["GOLD"]["perShare"] is None    # no dividends: 0, not an error
    assert close(p["total"], 92.376), p["total"]
    months = {m["month"]: m for m in p["months"]}
    assert len(p["months"]) == 12 and p["months"][0]["month"] == "2026-12", [m["month"] for m in p["months"]]
    assert close(months["2026-12"]["total"], 20.0) and close(months["2027-02"]["total"], 3.094), months
    assert close(months["2027-02"]["byAccount"]["TFSA"], 3.094)


def test_plan_water_filling():
    pos = [{"symbol": "A", "value": 600, "price": 1, "currency": "CAD", "fractional": True},
           {"symbol": "B", "value": 300, "price": 1, "currency": "CAD", "fractional": True},
           {"symbol": "C", "value": 100, "price": 1, "currency": "CAD", "fractional": True}]
    p = income.plan_buys(pos, {"A": 50, "B": 30, "C": 20}, 100, fx_usdcad=1.4)
    buys = {b["symbol"]: b for b in p["buys"]}
    assert "A" not in buys and close(buys["C"]["qty"], 95) and close(buys["B"]["qty"], 5), p   # largest shortfall first
    assert close(p["spent"], 100) and close(p["leftover"], 0), p
    assert all(b["qty"] > 0 for b in p["buys"])  # never a sell


def test_plan_whole_shares_and_usd():
    pos = [{"symbol": "A", "value": 600, "price": 1, "currency": "CAD", "fractional": True},
           {"symbol": "B", "value": 300, "price": 1, "currency": "CAD", "fractional": True},
           {"symbol": "C", "value": 100, "price": 40, "currency": "CAD", "fractional": False}]
    p = income.plan_buys(pos, {"A": 50, "B": 30, "C": 20}, 100, fx_usdcad=1.4)
    buys = {b["symbol"]: b for b in p["buys"]}
    assert buys["C"]["qty"] == 2 and close(buys["B"]["qty"], 5), p
    assert p["spent"] <= 100 + 1e-9 and close(p["spent"] + p["leftover"], 100), p
    usd = income.plan_buys([{"symbol": "U", "value": 0, "price": 10, "currency": "USD", "fractional": False}],
                           {"U": 100}, 100, fx_usdcad=1.4)
    assert usd["buys"][0]["qty"] == 7 and close(usd["buys"][0]["costCad"], 98.0), usd   # 10 USD = 14 CAD a share
    assert any("USD" in n for n in usd["notes"]), usd


def test_plan_more_deposit_than_shortfall():
    pos = [{"symbol": "A", "value": 500, "price": 1, "currency": "CAD", "fractional": True},
           {"symbol": "B", "value": 500, "price": 1, "currency": "CAD", "fractional": True}]
    p = income.plan_buys(pos, {"A": 60, "B": 40}, 1000, fx_usdcad=1.4)
    buys = {b["symbol"]: b for b in p["buys"]}
    # T = 2000: A target 1200 (short 700), B 800 (short 300): exactly the deposit
    assert close(buys["A"]["qty"], 700) and close(buys["B"]["qty"], 300), p


def test_plan_no_targets():
    p = income.plan_buys([{"symbol": "A", "value": 1, "price": 1, "currency": "CAD", "fractional": True}], {}, 100, 1.4)
    assert p["buys"] == [] and p["error"], p


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception:
            failed += 1
            print(f"FAIL {name}")
            traceback.print_exc(limit=2)
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)
