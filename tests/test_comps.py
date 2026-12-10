"""Tests for peer comps (LTM + NTM) and the DCF exit-multiple link.

Run with the app's venv Python from the project folder:
    & "$env:LOCALAPPDATA\\MarketsDashboard\\venv\\Scripts\\python.exe" tests\\test_comps.py
"""
from __future__ import annotations

import math
import sys
import traceback
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import dcf  # noqa: E402


def close(a, b, tol=1e-3):
    return a is not None and b is not None and math.isclose(a, b, rel_tol=tol, abs_tol=tol)


# ---------------------------------------------------------------- Task 1: stats and NTM blend
def test_stats_quartile_inc():
    s = dcf.comps_stats([14.2, 13.1, 17.9, 18.8, 15.7])
    assert close(s["min"], 13.1) and close(s["max"], 18.8), s
    assert close(s["q1"], 14.2) and close(s["q3"], 17.9), s
    assert close(s["median"], 15.7) and close(s["mean"], 15.94), s


def test_stats_ignores_none():
    s = dcf.comps_stats([None, 10.0, None, 20.0])
    assert close(s["median"], 15.0) and close(s["q1"], 12.5), s


def test_stats_empty():
    s = dcf.comps_stats([None])
    assert all(s[k] is None for k in ("min", "q1", "mean", "median", "q3", "max")), s


def test_stats_single_value():
    s = dcf.comps_stats([7.5])
    assert all(close(s[k], 7.5) for k in ("min", "q1", "mean", "median", "q3", "max")), s


def test_ntm_blend_lmt():
    v = dcf.ntm_blend(81.419, 87.270, date(2026, 12, 31), date(2026, 12, 7))
    assert close(v, 86.885), v


def test_ntm_blend_past_year_end():
    v = dcf.ntm_blend(81.419, 87.270, date(2026, 12, 31), date(2027, 1, 20))
    assert close(v, 87.270), v


def test_ntm_blend_missing_fy2():
    assert dcf.ntm_blend(81.419, None, date(2026, 12, 31), date(2026, 12, 7)) is None


# ---------------------------------------------------------------- Task 2: NTM estimates
LMT_REV = [{"period": "0y", "avg": 81_419_093_060.0, "currency": "USD"},
           {"period": "+1y", "avg": 87_269_612_650.0, "currency": "USD"}]
LMT_EPS = [{"period": "0y", "avg": 30.61807, "currency": "USD"},
           {"period": "+1y", "avg": 33.29566, "currency": "USD"}]


def test_ntm_tables_lmt():
    d = dcf._ntm_from_tables(LMT_REV, LMT_EPS, date(2025, 12, 31), date(2026, 12, 7), "USD", None)
    assert close(d["revenueNtm"], 86.885e9), d
    assert close(d["epsNtm"], 33.120), d
    assert d["fy1End"] == "2026-12-31", d


def test_ntm_tables_fx():
    d = dcf._ntm_from_tables(LMT_REV, LMT_EPS, date(2025, 12, 31), date(2026, 12, 7), "CAD", 1.40)
    assert close(d["revenueNtm"], 1.40 * 86.885e9), d
    assert close(d["epsNtm"], 1.40 * 33.120), d


def test_ntm_tables_fx_missing():
    d = dcf._ntm_from_tables(LMT_REV, LMT_EPS, date(2025, 12, 31), date(2026, 12, 7), "CAD", None)
    assert d["revenueNtm"] is None and d["epsNtm"] is None, d


def test_ntm_tables_empty():
    d = dcf._ntm_from_tables([], [], date(2025, 12, 31), date(2026, 12, 7), "USD", None)
    assert d["revenueNtm"] is None and d["epsNtm"] is None, d


# ---------------------------------------------------------------- Task 3: rows, multiples, stats
def gd_raw(**over):
    v = {"regularMarketPrice": 341.50, "marketCap": 92_143.5e6, "totalDebtLtm": 9_030e6,
         "totalCashAndShortTermInvestmentsLtm": 4_390e6, "totalRevenueLtm": 56_520e6, "ebitdaLtm": 6_820e6,
         "netIncomeIsLtm": 3_980e6, "netEpsDilutedLtm": 14.75}
    v.update(over)
    return {"s": "GD", "n": "General Dynamics", "sec": "Industrials", "ind": "Aerospace & Defense", "v": v}


NO_NTM = dict(dcf.NTM_EMPTY)


def test_row_gd():
    r = dcf._comps_row(gd_raw(), NO_NTM, "USD")
    assert close(r["ev"], 96_783.5e6), r["ev"]
    assert close(r["shares"], 92_143.5e6 / 341.50), r["shares"]
    assert close(r["evSales"], 1.7124) and close(r["evEbitda"], 14.191) and close(r["pe"], 23.152), r
    assert r["currency"] == "USD"


def test_row_ntm_derived():
    ntm = {**NO_NTM, "revenueNtm": 59_000e6, "epsNtm": 15.60}
    r = dcf._comps_row(gd_raw(), ntm, "USD")
    assert close(r["ebitdaNtm"], 59_000e6 * 6_820 / 56_520), r["ebitdaNtm"]
    assert r["ebitdaNtmDerived"] is True
    assert close(r["netIncomeNtm"], 15.60 * r["shares"]), r["netIncomeNtm"]
    assert close(r["peNtm"], r["marketCap"] / r["netIncomeNtm"]), r["peNtm"]
    assert close(r["evEbitdaNtm"], r["ev"] / r["ebitdaNtm"]), r["evEbitdaNtm"]


def test_row_loss_maker_nm():
    r = dcf._comps_row(gd_raw(ebitdaLtm=-50e6, netIncomeIsLtm=-80e6), NO_NTM, "USD")
    assert r["evEbitda"] is None and r["pe"] is None, r
    assert r["evSales"] is not None


def test_row_cap_nm():
    r = dcf._comps_row(gd_raw(ebitdaLtm=96_783.5e6 / 120), NO_NTM, "USD")
    assert r["evEbitda"] is None, r["evEbitda"]


def test_row_no_estimates():
    r = dcf._comps_row(gd_raw(), NO_NTM, "USD")
    assert all(r[k] is None for k in ("evSalesNtm", "evEbitdaNtm", "peNtm")), r
    assert all(r[k] is not None for k in ("evSales", "evEbitda", "pe")), r


def test_row_reporting_currency_converted():
    # SHOP.TO: price and market cap in CAD, financials reported in USD
    raw = {"s": "SHOP.TO", "n": "Shopify", "sec": "Technology", "ind": "Software", "v": {
        "regularMarketPrice": 201.59, "marketCap": 259_350e6, "totalDebtLtm": 188e6,
        "totalCashAndShortTermInvestmentsLtm": 4_727e6, "totalRevenueLtm": 14_167e6, "ebitdaLtm": 2_588e6,
        "netIncomeIsLtm": 2_126e6, "netEpsDilutedLtm": 1.6334}}
    r = dcf._comps_row(raw, {**NO_NTM, "finCcy": "USD", "fxFin": 1.40}, "CAD")
    assert close(r["revenue"], 14_167e6 * 1.40) and close(r["cash"], 4_727e6 * 1.40), r
    assert close(r["pe"], 259_350e6 / (2_126e6 * 1.40)), r["pe"]
    assert r["currency"] == "CAD"


def test_row_reporting_currency_unknown_rate():
    raw = gd_raw()
    r = dcf._comps_row(raw, {**NO_NTM, "finCcy": "EUR", "fxFin": None}, "USD")
    assert r["revenue"] is None and r["evSales"] is None and r["pe"] is None, r


def test_row_negative_ev_nm():
    # cash-rich company: EV below zero gives a negative multiple, shown as NM
    r = dcf._comps_row(gd_raw(totalCashAndShortTermInvestmentsLtm=200_000e6), NO_NTM, "USD")
    assert r["evSales"] is None and r["evEbitda"] is None, r


def test_implied_price_ev_and_pe():
    t = dcf._comps_row(gd_raw(), {**NO_NTM, "revenueNtm": 59_000e6, "epsNtm": 15.60}, "USD")
    px = dcf.implied_price(t, "evEbitda", 15.0)
    assert close(px, (15.0 * 6_820e6 - (9_030e6 - 4_390e6)) / t["shares"]), px
    px = dcf.implied_price(t, "peNtm", 20.0)
    assert close(px, 20.0 * t["netIncomeNtm"] / t["shares"]), px
    assert dcf.implied_price(t, "pe", None) is None
    loss = dcf._comps_row(gd_raw(ebitdaLtm=-5e6), NO_NTM, "USD")
    assert dcf.implied_price(loss, "evEbitda", 15.0) is None


# ---------------------------------------------------------------- Task 4: Excel comps sheet
# The user's Lockheed Martin example: price, shares (M), debt, cash, revenue, EBITDA, net income ($M)
LMT_EXAMPLE = {
    "GD": ("General Dynamics", 341.50, 269.8, 9_030, 4_390, 56_520, 6_820, 3_980),
    "NOC": ("Northrop Grumman", 563.00, 142.1, 17_400, 3_740, 43_590, 7_130, 4_100),
    "RTX": ("RTX Corporation", 190.17, 1_349.4, 38_870, 9_170, 95_990, 15_960, 8_400),
    "LHX": ("L3Harris Technologies", 260.23, 186.2, 11_000, 1_520, 22_930, 3_080, 1_950),
    "HII": ("Huntington Ingalls", 316.88, 39.4, 2_930, 387, 13_530, 960, 693),
    "LMT": ("Lockheed Martin", 627.11, 231.0, 20_500, 5_960, 79_120, 9_860, 6_510),
}


def example_row(sym, ntm=None):
    name, px, sh, debt, cash, rev, ebitda, ni = LMT_EXAMPLE[sym]
    raw = {"s": sym, "n": name, "sec": "Industrials", "ind": "Aerospace & Defense", "v": {
        "regularMarketPrice": px, "marketCap": px * sh * 1e6, "totalDebtLtm": debt * 1e6,
        "totalCashAndShortTermInvestmentsLtm": cash * 1e6, "totalRevenueLtm": rev * 1e6, "ebitdaLtm": ebitda * 1e6,
        "netIncomeIsLtm": ni * 1e6}}
    return dcf._comps_row(raw, ntm or NO_NTM, "USD")


def example_comps():
    peers = [example_row(s, {**NO_NTM, "revenueNtm": LMT_EXAMPLE[s][5] * 1.05e6, "epsNtm": None})
             for s in ("GD", "NOC", "RTX", "LHX", "HII")]
    target = example_row("LMT", {**NO_NTM, "revenueNtm": 81_000e6, "epsNtm": 29.0})
    stats = {k: dcf.comps_stats([p[k] for p in peers]) for k in dcf.MULTS}
    return {"available": True, "currency": "USD", "market": "us", "target": target, "peers": peers, "stats": stats,
            "median": {k: stats[k]["median"] for k in dcf.MULTS}, "mean": {k: stats[k]["mean"] for k in dcf.MULTS},
            "impliedGrid": {k: {s: dcf.implied_price(target, k, stats[k][s]) for s in dcf.STAT_KEYS} for k in dcf.MULTS},
            "implied": {}}


def minimal_assumptions(**tv):
    return dcf.Assumptions(
        symbol="MSFT", drivers={}, valDate="2026-12-07",
        wacc={"rf": 0.045, "rfSource": "test", "beta": 1.0, "erp": 0.0423, "kdPre": 0.05, "tax": 0.18, "wd": None},
        tv={"method": "exit", "g": 0.025, "multiple": 12.0, **tv},
        bridge={"debt": 50_000.0, "leases": 0.0, "minority": 0.0, "cash": 80_000.0, "shares": 7_430.0, "price": 480.0},
    ).model_dump()


def build_example_workbook(comps_data, **tv):
    import io
    import json
    from openpyxl import load_workbook
    import xlsx_model
    fin = json.loads((ROOT / "tests" / "fixtures" / "fin-MSFT.json").read_text(encoding="utf-8"))["v"]
    raw = xlsx_model.build_workbook(fin, {"available": False}, minimal_assumptions(**tv), comps_data=comps_data)
    return raw, load_workbook(io.BytesIO(raw))


def find_row(ws, col, text):
    for r in range(1, ws.max_row + 1):
        if ws[f"{col}{r}"].value == text:
            return r
    raise AssertionError(f"{text!r} not found in column {col}")


def test_comps_sheet_layout():
    _, wb = build_example_workbook(example_comps())
    ws = wb["MSFT_Comps"]
    assert ws["G8"].value == "=E8*F8", ws["G8"].value
    assert ws["J8"].value == '=IF(AND(ISNUMBER(G8),ISNUMBER(H8),ISNUMBER(I8)),G8+H8-I8,"NM")', ws["J8"].value
    # the division sits behind the checks (Excel's AND evaluates every argument)
    assert ws["V8"].value == '=IF(AND(ISNUMBER(G8),N(P8)>0),IF(AND(G8/P8>0,G8/P8<=100),G8/P8,"NM"),"NM")', ws["V8"].value
    med = find_row(ws, "B", "Median")
    assert str(ws[f"S{med}"].value).startswith("=IF(COUNT(S8:S12)=0,\"NM\",MEDIAN(S8:S12)"), ws[f"S{med}"].value
    assert find_row(ws, "B", "Lockheed Martin") > med
    for label in ("Minimum", "25th Percentile", "Mean", "75th Percentile", "Maximum", "Implied Valuation",
                  "Implied Share Price", "Implied Upside"):
        find_row(ws, "B", label)


def test_comps_sheet_refs():
    import xlsx_model
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.title = "MSFT_Comps"
    fin = {"name": "Microsoft Corporation", "financialCurrency": "USD"}
    refs = xlsx_model._comps_sheet(ws, fin, example_comps())
    med = find_row(ws, "B", "Median")
    assert refs["ltm"] == f"'MSFT_Comps'!$S${med}" and refs["ntm"] == f"'MSFT_Comps'!$T${med}", refs
    assert all(ws[f"B{r}"].value == k for k, r in refs["iv"].items()) and refs["iv"]["Minimum"] > med, refs


# ---------------------------------------------------------------- Task 5: DCF exit multiple switch
def test_dcf_link_formula():
    _, wb = build_example_workbook(example_comps(), source=1, multiple=12.0)
    ws = wb["MSFT_DCF"]
    f = ws["G13"].value
    ltm, ntm = "'MSFT_Comps'!$S$", "'MSFT_Comps'!$T$"
    assert isinstance(f, str) and f.startswith("=IF(ISNUMBER(CHOOSE($G$16,") and f.endswith(",$H$16)"), f
    assert ltm in f and ntm in f, f
    assert ws["G16"].value == 1 and ws["H16"].value == 12.0, (ws["G16"].value, ws["H16"].value)


def test_dcf_link_source_kept():
    _, wb = build_example_workbook(example_comps(), source=2, multiple=9.5)
    ws = wb["MSFT_DCF"]
    assert ws["G16"].value == 2 and ws["H16"].value == 9.5, (ws["G16"].value, ws["H16"].value)


def test_dcf_no_comps():
    _, wb = build_example_workbook(None, source=1, multiple=12.0)
    ws = wb["MSFT_DCF"]
    assert ws["G13"].value == 12.0 and ws["G16"].value is None, (ws["G13"].value, ws["G16"].value)


def test_assumptions_peers_default():
    a = minimal_assumptions()
    assert a["peers"] == "", a.get("peers")


# ---------------------------------------------------------------- debt schedule
def test_debt_schedule_rolls_forward_and_drives_interest():
    """Opening debt - the 10-K's principal due that fiscal year (never more than is owed) + new issuance = closing
    debt; interest is the rate on the average balance, and closing debt, repayments and issuance feed the statements."""
    _, wb = build_example_workbook(None)
    ws = wb["MSFT_Model"]
    rows = {k: find_row(ws, "C", label) for k, label in (
        ("open", "Opening Debt (Short- & Long-Term):"), ("repay", "(-) Scheduled Principal Repayments:"),
        ("issue", "(+) New Debt Issuance:"), ("close", "Closing Debt:"), ("avg", "Average Debt:"),
        ("int", "Interest Expense (Average Debt x Rate):"), ("int_exp", "Interest Expense:"), ("lt", "Long-Term Debt:"),
        ("st", "Short-Term Debt & Current Portion:"), ("cf", "Net Debt Issuance (Repayment):"),
        ("issue_in", "New Debt Issuance:"), ("kd", "Interest Rate on Debt (Average Balance):"))}
    c = next(col for col in "EFGHIJKLMNOP" if ws[f"{col}{rows['open']}"].value)  # first forecast column
    p = chr(ord(c) - 1)
    r = {k: ws[f"{c}{n}"].value for k, n in rows.items()}
    assert r["open"] == f"={p}{rows['st']}+{p}{rows['lt']}"
    assert r["repay"] == 0  # no SEC filing: nothing scheduled
    assert r["issue"] == f"={c}{rows['issue_in']}"
    assert r["close"] == f"=SUM({c}{rows['open']}:{c}{rows['issue']})"
    assert r["avg"] == f"=AVERAGE({c}{rows['open']},{c}{rows['close']})" and r["int"] == f"={c}{rows['avg']}*{c}{rows['kd']}"
    assert r["int_exp"] == f"={c}{rows['int']}" and r["lt"] == f"={c}{rows['close']}-{c}{rows['st']}"
    assert r["cf"] == f"={c}{rows['repay']}+{c}{rows['issue']}"

    # with the 10-K's maturity table, each forecast year repays the principal due in that fiscal year
    import xlsx_model
    from openpyxl import Workbook
    dws = Workbook().active
    dws.title = "MSFT_Debt"
    due = xlsx_model._debt_sheet(dws, {"name": "Microsoft"}, {"periodEnd": "2026-06-30",
                                                               "debt": {"y1": 2000.0, "y3": 500.0, "after": 40000.0}})
    assert due == {2027: "'MSFT_Debt'!$E$7", 2029: "'MSFT_Debt'!$E$8"}, due
    assert dws["E7"].value == 2000.0 and dws["E8"].value == 500.0


def test_summary_and_checks_sheets():
    """Football field: each method's low-high share price (DCF grids, comps 25th-75th, 52-week, analyst targets) and
    a floating bar chart; a Checks sheet flags imbalance, negative cash or debt and growth >= WACC; the Cover shows
    the overall result."""
    import io
    import json
    from openpyxl import load_workbook
    import xlsx_model
    fin = json.loads((ROOT / "tests" / "fixtures" / "fin-MSFT.json").read_text(encoding="utf-8"))["v"]
    fin["street"] = {"lo52": 380.0, "hi52": 520.0, "tLow": 400.0, "tMean": 600.0, "tHigh": 700.0, "analysts": 50}
    wb = load_workbook(io.BytesIO(xlsx_model.build_workbook(fin, {"available": False}, minimal_assumptions(),
                                                            comps_data=example_comps())))
    assert wb.sheetnames[:3] == ["Cover", "MSFT_Summary", "Checks"], wb.sheetnames
    ws = wb["MSFT_Summary"]
    perp = find_row(ws, "B", "DCF - Perpetuity Growth")
    assert ws[f"C{perp}"].value == "=MIN('MSFT_DCF'!$G$62:$I$64)" and ws[f"D{perp}"].value == "=MAX('MSFT_DCF'!$G$62:$I$64)"
    pe = find_row(ws, "B", "Comps - P / E (LTM)")
    assert "'MSFT_Comps'!$U$" in ws[f"C{pe}"].value and "QUARTILE" not in ws[f"C{pe}"].value
    wk = find_row(ws, "B", "52-Week Trading Range")
    assert (ws[f"C{wk}"].value, ws[f"D{wk}"].value) == (380.0, 520.0)
    t = find_row(ws, "B", "Analyst Price Targets")
    assert (ws[f"C{t}"].value, ws[f"D{t}"].value) == (400.0, 700.0) and "50 analysts" in ws[f"G{t}"].value
    assert len(ws._charts) == 1 and ws._charts[0].grouping == "stacked"
    ck = wb["Checks"]
    assert ck["C5"].value.startswith('=IF(COUNTIF(E8:E13,"FLAG")=0,"All OK"')
    labels = [ck[f"B{r}"].value for r in range(8, 14)]
    assert labels[:4] == ["Balance sheet balances (every year)", "Cash stays positive (forecast)",
                          "Debt stays positive (forecast)", "Terminal growth below WACC"], labels
    assert ck["C11"].value == "='MSFT_DCF'!$G$11-'MSFT_DCF'!$G$12"
    assert any(wb["Cover"][f"J{r}"].value == "='Checks'!$C$5" for r in range(14, 40))


def test_debt_instruments_from_the_10k():
    """Each note the 10-K tags on a debt-instrument axis at the year end: coupon, face, carrying value, maturity.
    Notes repaid before the year end and last year's balances are left out."""
    xml = b"""<xbrl xmlns="http://www.xbrl.org/2003/instance" xmlns:xbrli="http://www.xbrl.org/2003/instance"
      xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:us-gaap="http://fasb.org/us-gaap/2025">
      <xbrli:context id="a"><xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="us-gaap:DebtInstrumentAxis">x:Notes2030Member</xbrldi:explicitMember></xbrli:segment></xbrli:entity><xbrli:period><xbrli:instant>2026-05-31</xbrli:instant></xbrli:period></xbrli:context>
      <xbrli:context id="b"><xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="us-gaap:DebtInstrumentAxis">x:Notes2030Member</xbrldi:explicitMember></xbrli:segment></xbrli:entity><xbrli:period><xbrli:instant>2025-05-31</xbrli:instant></xbrli:period></xbrli:context>
      <xbrli:context id="c"><xbrli:entity><xbrli:segment><xbrldi:explicitMember dimension="us-gaap:DebtInstrumentAxis">x:Notes2025Member</xbrldi:explicitMember></xbrli:segment></xbrli:entity><xbrli:period><xbrli:instant>2026-05-31</xbrli:instant></xbrli:period></xbrli:context>
      <us-gaap:DebtInstrumentCarryingAmount contextRef="a">1500000000</us-gaap:DebtInstrumentCarryingAmount>
      <us-gaap:DebtInstrumentFaceAmount contextRef="a">1500000000</us-gaap:DebtInstrumentFaceAmount>
      <us-gaap:DebtInstrumentInterestRateStatedPercentage contextRef="a">0.042</us-gaap:DebtInstrumentInterestRateStatedPercentage>
      <us-gaap:DebtInstrumentMaturityDate contextRef="a">2030-09-27</us-gaap:DebtInstrumentMaturityDate>
      <us-gaap:DebtInstrumentCarryingAmount contextRef="b">9999000000</us-gaap:DebtInstrumentCarryingAmount>
      <us-gaap:DebtInstrumentCarryingAmount contextRef="c">700000000</us-gaap:DebtInstrumentCarryingAmount>
      <us-gaap:DebtInstrumentMaturityDate contextRef="c">2025-07-10</us-gaap:DebtInstrumentMaturityDate>
    </xbrl>"""
    rows = dcf._parse_debt_instruments(xml, "2026-05-31", {"Notes2030Member": "4.20% senior notes due 2030"})
    assert rows == [{"member": "Notes2030Member", "name": "4.20% senior notes due 2030", "carrying": 1500.0,
                     "face": 1500.0, "coupon": 0.042, "maturity": "2030-09-27"}], rows
    import xlsx_model
    from openpyxl import Workbook
    ws = Workbook().active
    ws.title = "X_Debt"
    xlsx_model._debt_sheet(ws, {"name": "X"}, {"periodEnd": "2026-05-31", "debt": {"y1": 10.0, "instruments": rows}})
    r = find_row(ws, "C", "4.20% senior notes due 2030")
    assert (ws[f"D{r}"].value, ws[f"E{r}"].value, ws[f"F{r}"].value) == (0.042, 1500.0, 1500.0)
    assert str(ws[f"D{r + 1}"].value).startswith("=IFERROR(SUMPRODUCT(") and ws[f"E{r + 1}"].value == f"=SUM(E{r}:E{r})"


# ---------------------------------------------------------------- bug found while checking Task 6
def test_base_operating_revenue_only():
    # Yahoo stopped sending a "Total Revenue" row (Dec 2026); income statements carry "Operating Revenue" only
    import pandas as pd
    col = pd.Timestamp("2025-06-30")

    class FakeTicker:
        income_stmt = pd.DataFrame({col: [100e6, 40e6, 20e6]}, index=["Operating Revenue", "Cost Of Revenue", "Net Income"])
        balance_sheet = pd.DataFrame({col: [500e6, 50e6]}, index=["Total Assets", "Cash And Cash Equivalents"])
        cashflow = pd.DataFrame({col: [30e6]}, index=["Operating Cash Flow"])

    b = dcf._base(FakeTicker())
    assert b["years"] == ["2025-06-30"], b["years"]
    assert close(b["lines"]["rev"][0], 100.0), b["lines"]["rev"]


def test_ntm_yahoo_failure_not_cached():
    # a Yahoo blip (exception, or an empty info dict) must not be saved for 6 hours as "no estimates / same currency"
    import cache

    class Boom:
        def __init__(self, sym):
            pass

        @property
        def info(self):
            raise RuntimeError("401 Invalid Crumb")

    class Empty:
        def __init__(self, sym):
            self.info, self.revenue_estimate, self.earnings_estimate = {}, None, None

    class NoFx:  # reports in USD, trades in CAD, and the FX lookup fails
        def __init__(self, sym):
            if sym.endswith("=X"):
                raise RuntimeError("FX down")
            self.info = {"quoteType": "EQUITY", "financialCurrency": "USD"}
            self.revenue_estimate = self.earnings_estimate = None

    real = dcf.yf.Ticker
    try:
        for fake in (Boom, Empty, NoFx):
            key = "ntm-ZZTEST.TO-CAD"
            cache.drop(key)
            dcf.yf.Ticker = fake
            assert dcf.ntm_estimates("ZZTEST.TO", "CAD") == dcf.NTM_EMPTY
            assert cache._get(key) is None, f"{fake.__name__} result was cached"
    finally:
        dcf.yf.Ticker = real
        cache.drop("ntm-ZZTEST.TO-CAD")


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
