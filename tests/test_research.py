"""Tests for the research tools: filing sections, redline and quarterly numbers (filing_changes.py), 13F parsing and
quarter-over-quarter changes (thirteenf.py), and the tear sheet slide (tearsheet.py). No network.

Run with the app's venv Python from the project folder:
    & "$env:LOCALAPPDATA\\MarketsDashboard\\venv\\Scripts\\python.exe" tests\\test_research.py
"""
from __future__ import annotations

import math
import sys
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import filing_changes as fc  # noqa: E402


def close(a, b, tol=1e-6):
    return a is not None and b is not None and math.isclose(a, b, rel_tol=tol, abs_tol=tol)


LONG = "This paragraph has more than enough words to count as real narrative text in a filing section"


def _doc(body: str) -> str:
    return f"""<html><head><title>x</title><style>p{{color:red}}</style></head><body>
    <div style="display:none"><ix:header><ix:hidden>Item 1A. Risk Factors hidden fact</ix:hidden></ix:header></div>
    <table><tr><td>Item 1A.</td><td>Risk Factors</td><td>17</td></tr>
           <tr><td>Item 1B.</td><td>Unresolved Staff Comments</td><td>30</td></tr>
           <tr><td>Item 7.</td><td>Management&#8217;s Discussion and Analysis</td><td>35</td></tr>
           <tr><td>Item 7A.</td><td>Quantitative and Qualitative Disclosures</td><td>50</td></tr></table>
    {body}</body></html>"""


# ---------------------------------------------------------------- sections
def test_paragraphs_strip_tags_entities_and_hidden_xbrl():
    paras = fc.html_to_paragraphs("<div><span>Revenue&nbsp;grew</span> <b>16%</b></div><ix:header>secret</ix:header><p>A&amp;B</p>")
    assert paras == ["Revenue grew 16%", "A&B"], paras


def test_inline_spans_join_letters_and_block_tags_split():
    paras = fc.html_to_paragraphs('<div><span>ITEM 1A. RIS</span><span style="x">K FACTORS</span></div><div>Next<div>Inner</div></div>')
    assert paras == ["ITEM 1A. RISK FACTORS", "Next", "Inner"], paras


def test_toc_skipped_and_body_section_found():
    html = _doc(f"""<p><b>ITEM 1A. RISK FACTORS</b></p><p>{LONG} one.</p><p>{LONG} two.</p>
      <p>ITEM 1B. UNRESOLVED STAFF COMMENTS</p><p>None.</p>
      <p>Item 7. Management’s Discussion and Analysis of Financial Condition</p><p>{LONG} mdna.</p>
      <p>Item 7A. Quantitative and Qualitative Disclosures About Market Risk</p><p>{LONG} market.</p>""")
    paras = fc.html_to_paragraphs(html)
    risk = fc.extract_section(paras, "10-K", "risk")
    assert risk == [f"{LONG} one.", f"{LONG} two."], risk
    assert fc.extract_section(paras, "10-K", "mdna") == [f"{LONG} mdna."]


def test_heading_variants_dash_and_table_cells():
    html = _doc(f"""<table><tr><td>Item 1A</td><td>—</td><td>Risk Factors</td></tr></table><p>{LONG} a.</p>
      <table><tr><td>Item 2</td><td>Properties</td></tr></table><p>{LONG} props.</p>""")
    assert fc.extract_section(fc.html_to_paragraphs(html), "10-K", "risk") == [f"{LONG} a."]


def test_10q_part2_risk_one_paragraph_and_part1_mdna():
    html = f"""<p>PART I</p><p>Item 2. Management's Discussion and Analysis</p><p>{LONG} q-mdna.</p>
      <p>Item 3. Quantitative and Qualitative Disclosures</p><p>{LONG} q3.</p>
      <p>PART II</p><p>Item 1A. Risk Factors</p><p>There have been no material changes to the risk factors disclosed in our annual report on Form 10-K.</p>
      <p>Item 2. Unregistered Sales of Equity Securities and Use of Proceeds</p><p>{LONG} buyback.</p>"""
    paras = fc.html_to_paragraphs(html)
    assert fc.extract_section(paras, "10-Q", "mdna") == [f"{LONG} q-mdna."]
    risk = fc.extract_section(paras, "10-Q", "risk")
    assert risk and risk[0].startswith("There have been no material changes"), risk


def test_missing_section_is_none():
    assert fc.extract_section(fc.html_to_paragraphs(f"<p>{LONG}</p>"), "10-K", "risk") is None


# ---------------------------------------------------------------- redline
def test_diff_classifies_added_removed_changed_moved_and_numbers_only():
    old = ["Competition in cloud services is intense and may reduce our margins over the coming fiscal years.",
           "Revenue increased 12% to $211.9 billion in fiscal year 2025 driven by growth in Azure services.",
           "We depend on a small number of suppliers for the chips that power our datacenters and devices.",
           "Our business in the United Kingdom faces currency risk that could reduce reported results materially.",
           "Paragraph that gets moved to the end of the section but otherwise stays exactly the same words."]
    new = ["Competition in cloud and AI services is intense and may reduce our margins over the coming fiscal years.",
           "Revenue increased 15% to $245.1 billion in fiscal year 2026 driven by growth in Azure services.",
           "New export controls on advanced chips could restrict sales of our AI infrastructure in several markets.",
           "We depend on a small number of suppliers for the chips that power our datacenters and devices.",
           "Paragraph that gets moved to the end of the section but otherwise stays exactly the same words."]
    new = new[:3] + [new[3]] + [new[4]]
    old = [old[4]] + old[:4]
    d = fc.diff_paragraphs(old, new)
    kinds = [(i["kind"], i.get("numbersOnly", False)) for i in d["items"]]
    assert ("added", False) in kinds and ("removed", False) in kinds, kinds
    assert ("changed", False) in kinds and ("changed", True) in kinds, kinds
    assert d["stats"] == {"added": 1, "removed": 1, "changed": 2, "numbersOnly": 1, "same": 2}, d["stats"]
    ch = next(i for i in d["items"] if i["kind"] == "changed" and not i["numbersOnly"])
    assert {"op": "ins", "text": "and AI"} in ch["segs"], ch["segs"]
    added = next(i for i in d["items"] if i["kind"] == "added")
    assert added["text"].startswith("New export controls")
    assert all(isinstance(i["id"], int) for i in d["items"])


def test_compare_sections_ids_unique_across_sections_and_missing_noted():
    p = lambda s: f"{LONG} {s}."  # noqa: E731
    prev = {"risk": [p("r1"), p("r2")], "mdna": [p("m1")]}
    cur = {"risk": [p("r1"), p("r3 brand new risk about tariffs and export controls on chips")], "mdna": [p("m1 changed a bit")]}
    secs = fc.compare_sections(prev, cur, "10-K")
    ids = [i["id"] for s in secs for i in s["items"]]
    assert len(ids) == len(set(ids)) and len(ids) >= 2, ids
    assert [s["key"] for s in secs] == ["risk", "mdna"]
    assert secs[0]["paragraphs"] == {"cur": 2, "prev": 2}
    gone = fc.compare_sections({"risk": None, "mdna": [p("m1")]}, cur, "10-Q")
    assert gone[0]["items"] == [] and gone[0]["stats"] is None and "previous 10-Q" in gone[0]["note"], gone[0]


def test_changed_text_shares_the_budget_between_sections():
    big = [{"id": i, "kind": "added", "text": "risk " * 200} for i in range(40)]
    mdna = [{"id": 100 + i, "kind": "changed", "text": "guidance raised " * 20, "old": "guidance " * 20, "numbersOnly": False} for i in range(3)]
    nums = [{"id": 200, "kind": "changed", "text": "x", "old": "y", "numbersOnly": True}]
    d = {"sections": [{"title": "Risk factors", "items": big}, {"title": "MD&A", "items": mdna + nums}]}
    text, ids = fc._changed_text(d, cap=6000)
    assert {100, 101, 102} <= ids, sorted(ids)                 # MD&A isn't crowded out by a long risk section
    assert any(i < 100 for i in ids) and 200 not in ids         # risk still there; number-only edits never sent
    assert len(text) <= 6000 + 200


def test_diff_ignores_short_lines():
    d = fc.diff_paragraphs(["Table of Contents", "21"], ["Table of Contents", "22"])
    assert d["items"] == [] and d["stats"]["same"] == 0


# ---------------------------------------------------------------- numbers
def _e(start, end, val, filed="2026-07-30", form="10-K"):
    return {"start": start, "end": end, "val": val, "filed": filed, "form": form}


def test_quarter_series_direct_q4_derived_and_restated():
    q = fc.quarter_series([
        _e("2025-07-01", "2025-09-30", 70, "2025-10-30", "10-Q"),
        _e("2025-07-01", "2025-09-30", 71, "2026-01-28", "10-Q"),   # restated later: newest filing wins
        _e("2025-10-01", "2025-12-31", 80, "2026-01-28", "10-Q"),
        _e("2026-01-01", "2026-03-31", 75, "2026-04-29", "10-Q"),
        _e("2025-07-01", "2026-03-31", 226, "2026-04-29", "10-Q"),
        _e("2025-07-01", "2026-06-30", 310),
    ])
    assert q["2025-09-30"] == (71, False)
    assert q["2026-03-31"] == (75, False)
    assert q["2026-06-30"] == (84, True), q          # 310 − 226


def test_quarter_series_cash_flow_ytd_decumulated():
    q = fc.quarter_series([
        _e("2025-07-01", "2025-09-30", 30, form="10-Q"),
        _e("2025-07-01", "2025-12-31", 55, form="10-Q"),
        _e("2025-07-01", "2026-03-31", 93, form="10-Q"),
        _e("2025-07-01", "2026-06-30", 136),
    ])
    assert q == {"2025-09-30": (30, False), "2025-12-31": (25, True), "2026-03-31": (38, True), "2026-06-30": (43, True)}, q


def _facts(concept, entries, unit="USD"):
    return {concept: {"units": {unit: entries}}}


def test_numbers_table_q4_vs_q3_and_year_ago_with_concept_switch():
    g = {}
    g.update(_facts("Revenues", [_e("2024-07-01", "2025-03-31", 190, "2025-04-29", "10-Q"), _e("2024-07-01", "2025-06-30", 260, "2025-07-30")]))
    g.update(_facts("RevenueFromContractWithCustomerExcludingAssessedTax", [
        _e("2026-01-01", "2026-03-31", 75, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-03-31", 226, "2026-04-29", "10-Q"),
        _e("2025-07-01", "2026-06-30", 310)]))
    g.update(_facts("OperatingIncomeLoss", [_e("2026-01-01", "2026-03-31", 30, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-03-31", 90, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-06-30", 124)]))
    g.update(_facts("DepreciationDepletionAndAmortization", [_e("2025-07-01", "2025-12-31", 10, "2026-01-28", "10-Q"), _e("2025-07-01", "2026-03-31", 16, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-06-30", 23)]))
    g.update(_facts("EarningsPerShareDiluted", [_e("2026-01-01", "2026-03-31", 3.0, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-03-31", 9.0, "2026-04-29", "10-Q"), _e("2025-07-01", "2026-06-30", 12.5)], unit="USD/shares"))
    rows = {r["key"]: r for r in fc.numbers_table({"us-gaap": g}, "2026-06-30")}
    rev = rows["revenue"]
    assert rev["cur"] == 84 and rev["prev"] == 75 and rev["yoy"] == 70, rev     # year-ago Q4 from the old concept
    assert close(rev["chgPrev"], 84 / 75 - 1) and close(rev["chgYoy"], 84 / 70 - 1)
    assert rev["derived"]["cur"] is True and rev["derived"]["prev"] is False
    eb = rows["ebitda"]
    assert eb["cur"] == 34 + 7 and eb["prev"] == 30 + 6, eb                    # OI 124−90, D&A 23−16 / 16−10
    assert close(rows["eps"]["cur"], 3.5)
    assert rows["grossProfit"]["cur"] is None


def test_numbers_table_52_53_week_dates():
    g = _facts("Revenues", [_e("2025-12-28", "2026-03-28", 95, "2026-05-01", "10-Q"), _e("2026-03-29", "2026-06-27", 100, "2026-08-01", "10-Q"),
                            _e("2025-03-30", "2025-06-28", 90, "2025-08-01", "10-Q")])
    r = {x["key"]: x for x in fc.numbers_table({"us-gaap": g}, "2026-06-27")}["revenue"]
    assert (r["cur"], r["prev"], r["yoy"]) == (100, 95, 90), r


# ---------------------------------------------------------------- 13F
import thirteenf as tf  # noqa: E402


def _row(name, cusip, value, shares, put_call=None, typ="SH", ns=""):
    pc = f"<{ns}putCall>{put_call}</{ns}putCall>" if put_call else ""
    return (f"<{ns}infoTable><{ns}nameOfIssuer>{name}</{ns}nameOfIssuer><{ns}titleOfClass>COM</{ns}titleOfClass>"
            f"<{ns}cusip>{cusip}</{ns}cusip><{ns}value>{value}</{ns}value><{ns}shrsOrPrnAmt><{ns}sshPrnamt>{shares}</{ns}sshPrnamt>"
            f"<{ns}sshPrnamtType>{typ}</{ns}sshPrnamtType></{ns}shrsOrPrnAmt>{pc}<{ns}investmentDiscretion>DFND</{ns}investmentDiscretion></{ns}infoTable>")


def _table(rows, ns=""):
    xmlns = 'xmlns:ns1="http://www.sec.gov/edgar/document/thirteenf/informationtable"' if ns else 'xmlns="http://www.sec.gov/edgar/document/thirteenf/informationtable"'
    return f'<?xml version="1.0"?><{ns}informationTable {xmlns}>' + "".join(rows) + f"</{ns}informationTable>"


def test_13f_parse_info_table_default_and_prefixed_namespace():
    for ns in ("", "ns1:"):
        rows = tf.parse_info_table(_table([_row("APPLE INC", "037833100", 1000, 10, ns=ns), _row("APPLE INC", "037833100", 50, 1, "Put", ns=ns)], ns))
        assert rows == [
            {"name": "APPLE INC", "cls": "COM", "cusip": "037833100", "value": 1000, "shares": 10, "type": "SH", "putCall": None},
            {"name": "APPLE INC", "cls": "COM", "cusip": "037833100", "value": 50, "shares": 1, "type": "SH", "putCall": "Put"}], rows


def test_13f_parse_cover_totals_period_and_amendment():
    xml = """<edgarSubmission xmlns="http://www.sec.gov/edgar/thirteenffiler"><headerData><filerInfo><periodOfReport>09-30-2026</periodOfReport></filerInfo></headerData>
      <formData><coverPage><reportCalendarOrQuarter>09-30-2026</reportCalendarOrQuarter><isAmendment>true</isAmendment>
      <amendmentInfo><amendmentType>NEW HOLDINGS</amendmentType></amendmentInfo><filingManager><name>Berkshire Hathaway Inc</name></filingManager></coverPage>
      <summaryPage><tableEntryTotal>89</tableEntryTotal><tableValueTotal>304196581325</tableValueTotal></summaryPage></formData></edgarSubmission>"""
    c = tf.parse_cover(xml)
    assert c == {"period": "2026-09-30", "entries": 89, "value": 304196581325, "amendment": True,
                 "amendmentType": "NEW HOLDINGS", "manager": "Berkshire Hathaway Inc"}, c


def test_13f_aggregate_sums_split_rows_and_keeps_options_out():
    rows = tf.parse_info_table(_table([
        _row("ALLY FINL INC", "02005N100", 472, 12, ), _row("ALLY FINL INC", "02005N100", 105, 3), _row("ALLY FINL INC", "02005N100", 159, 4),
        _row("APPLE INC", "037833100", 1000, 10), _row("APPLE INC", "037833100", 70, 2, "Call"), _row("SPDR S&amp;P 500", "78462F103", 30, 1, "Put")]))
    a = tf.aggregate(rows)
    assert a["entries"] == 6 and a["total"] == 472 + 105 + 159 + 1000 + 70 + 30
    assert a["stockTotal"] == 472 + 105 + 159 + 1000 and a["options"] == {"Put": 30, "Call": 70}
    ally = a["positions"]["02005N100"]
    assert (ally["value"], ally["shares"]) == (736, 19)
    assert "78462F103" not in a["positions"]          # a put alone is not a stock position


def test_13f_compare_new_added_trimmed_exited_same_and_weights():
    prev = tf.aggregate(tf.parse_info_table(_table([_row("A", "A00000001", 100, 10), _row("B", "B00000001", 100, 10),
                                                    _row("C", "C00000001", 100, 10), _row("D", "D00000001", 100, 10)])))
    cur = tf.aggregate(tf.parse_info_table(_table([_row("A", "A00000001", 300, 15), _row("B", "B00000001", 50, 5),
                                                   _row("C", "C00000001", 120, 10), _row("E", "E00000001", 30, 3)])))
    rows = {r["cusip"]: r for r in tf.compare(cur, prev)}
    assert [rows[c]["status"] for c in ("A00000001", "B00000001", "C00000001", "D00000001", "E00000001")] == ["added", "trimmed", "same", "exited", "new"]
    assert close(rows["A00000001"]["shareChg"], 50.0) and close(rows["B00000001"]["shareChg"], -50.0)
    assert close(rows["A00000001"]["weight"], 300 / 500 * 100) and close(rows["D00000001"]["prevWeight"], 25.0)
    assert rows["D00000001"]["value"] == 0 and rows["E00000001"]["prevShares"] == 0 and rows["E00000001"]["shareChg"] is None
    order = [r["cusip"] for r in tf.compare(cur, prev)]
    assert order == ["A00000001", "C00000001", "B00000001", "E00000001", "D00000001"], order   # by value, exited last


def test_13f_amendments_restatement_replaces_new_holdings_adds():
    base = [{"cusip": "A", "value": 1}, {"cusip": "B", "value": 2}]
    assert tf.apply_amendments(base, [("NEW HOLDINGS", [{"cusip": "C", "value": 3}])]) == base + [{"cusip": "C", "value": 3}]
    assert tf.apply_amendments(base, [("RESTATEMENT", [{"cusip": "Z", "value": 9}])]) == [{"cusip": "Z", "value": 9}]


def test_13f_figi_batches_and_ticker_pick():
    b = tf.figi_batches([f"{i:09d}" for i in range(23)], 10)
    assert [len(x) for x in b] == [10, 10, 3] and b[0][0] == {"idType": "ID_CUSIP", "idValue": "000000000"}
    data = [{"ticker": "BRK/B", "exchCode": "GR", "marketSector": "Equity"}, {"ticker": "BRK/B", "exchCode": "US", "marketSector": "Equity"}]
    assert tf.pick_ticker(data) == "BRK-B"
    assert tf.pick_ticker([{"ticker": "XYZ", "exchCode": "LN", "marketSector": "Equity"}]) == "XYZ"
    assert tf.pick_ticker([]) is None


def test_tearsheet_pptx_and_pdf():
    import io
    from pptx import Presentation
    import tearsheet as ts

    sample = {
        "symbol": "AAPL", "name": "Apple Inc.", "sector": "Technology", "industry": "Consumer Electronics",
        "currency": "USD", "price": 230.5, "chgPct": 1.25, "marketCap": 3.5e12, "ev": 3.55e12,
        "peLtm": 35.0, "peNtm": 30.2, "evEbitdaLtm": 25.4, "evEbitdaNtm": 22.1,
        "revGrowth": 6.5, "ebitdaMargin": 33.4, "w52Low": 180.0, "w52High": 240.0, "targetMean": 250.0,
        "peerMedian": {"pe": 28.0, "peNtm": 24.0, "evEbitda": 20.0, "evEbitdaNtm": 18.0, "revGrowth": 8.0, "ebitdaMargin": 28.0},
        "ranges": [{"label": "52-Week Range", "low": 180.0, "mid": 230.5, "high": 240.0}],
        "chart": {"x": ["2026-01-01", "2026-06-01", "2026-12-01"], "y": [190.0, 210.0, 230.5]},
        "asOf": "2026-12-07",
    }
    bull = ["Services gross margin expanding", "Installed base >2.2B devices"]
    bear = ["China smartphone competition", "Rich 30x NTM P/E multiple"]

    raw_pptx = ts.build_pptx(sample, bull, bear)
    prs = Presentation(io.BytesIO(raw_pptx))
    assert len(prs.slides) == 1
    slide = prs.slides[0]
    texts = []
    fonts = set()
    fills = set()
    for sh in slide.shapes:
        if sh.has_text_frame:
            texts.append(sh.text_frame.text)
            for p in sh.text_frame.paragraphs:
                for r in p.runs:
                    if r.font.name:
                        fonts.add(r.font.name)
        try:
            if sh.fill.type == 1:
                fills.add(str(sh.fill.fore_color.rgb))
        except Exception:
            pass
    joined = "\n".join(texts)
    assert "Services gross margin expanding" in joined
    assert "China smartphone competition" in joined
    assert "Avenir Next LT Pro" in fonts
    assert "2D5FA2" in fills

    raw_pdf = ts.build_pdf(sample, bull, bear)
    assert raw_pdf[:5] == b"%PDF-"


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
