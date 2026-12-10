"""Builds the operating model + DCF workbook with live Excel formulas.

The look follows the user's own MSFT operating model (Microsoft_Operating_Model_3Statement.xlsx): Avenir Next LT Pro 11,
no gridlines, 70% zoom, an "x" marker in column A at each section, navy (2D5FA2) section bands with white bold text,
grey sub-headers, line labels in column C with units in column D, years from column E as "FY"yy, yellow input boxes,
and the usual colours: blue = hard-coded input or data, black = formula, green = link to another sheet.

Sheets: Cover, {T}_Model (drivers, income statement, balance sheet, cash flow), {T}_DCF (FCF projections, both terminal
value methods, EV-to-equity bridge, two sensitivity grids), WACC, {T}_Rev_Build (only when revenue is built from segment or
product lines), {T}_Segments and {T}_Debt (SEC EDGAR, US filers), {T}_IS / _BS / _CF (every line Yahoo reports).
Every forecast cell is a formula off the blue driver cells, so changing a driver in Excel re-runs the whole model.
The page computes the same model in dcf.js; keep the two in step.
"""
from __future__ import annotations

import io
import re
from datetime import date

from openpyxl import Workbook
from openpyxl.chart import BarChart, Reference
from openpyxl.chart.marker import DataPoint
from openpyxl.formatting.rule import FormulaRule
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter as L
from openpyxl.utils.indexed_list import IndexedList

from dcf import BS_LAYOUT, CF_LAYOUT, IS_LAYOUT

FONT = "Avenir Next LT Pro"
BLUE, GREEN, BLACK, WHITE, RED, LINK = "0000FF", "008000", "000000", "FFFFFF", "FF0000", "0563C1"
NAVY, GREY, YELLOW, LBLUE, PBLUE = "2D5FA2", "D9D9D9", "FFFF99", "B4C6E7", "D9E1F2"
THIN = Side(style="thin")

# number formats, as in the source model
NUM = r'#,##0.0_);\(#,##0.0\)'
TOT = r'_(* #,##0.0_);_(* \(#,##0.0\);_(* "-"?_);_(@_)'
DOL = r'_-[$$-409]* #,##0.0_ ;_-[$$-409]* \-#,##0.0\ ;_-[$$-409]* "-"??_ ;_-@_ '
DOLT = r'_("$"* #,##0.0_);_("$"* \(#,##0.0\);_("$"* "-"?_);_(@_)'
PSH = r'_("$"* #,##0.00_);_("$"* \(#,##0.00\);_("$"* "-"??_);_(@_)'
PCT = r'_(#,##0.0%_);\(#,##0.0%\);_("–"_)_%;_(@_)_%'
PIN = r'0.0%;\(0.0%\)'
MAR = "0.0%"
P2 = r'_(0.00%_);\(0.00%\);_("–"_)_%;_(@_)_%'
MULT = r'0.00\ \x;\(0.00\ \x\)'
FYF = '"FY"yy'
DATE = r'yyyy\-mm\-dd'
N = 5  # forecast years


# ---------------------------------------------------------------- styling helpers
def _font(color=BLACK, bold=False, italic=False, size=11, underline=None):
    return Font(name=FONT, size=size, color=color, bold=bold, italic=italic, underline=underline)


def _fill(color):
    return PatternFill("solid", fgColor=color)


def _put(ws, ref, value, fmt=None, color=BLACK, bold=False, italic=False, fill=None, align=None, indent=0,
         border=None, size=11):
    c = ws[ref]
    c.value = value
    c.font = _font(color, bold, italic, size)
    if fmt:
        c.number_format = fmt
    if fill:
        c.fill = _fill(fill)
    if align or indent:
        c.alignment = Alignment(horizontal=align or "left", indent=indent)
    if border:
        c.border = border
    return c


def _inbox(c):
    """Yellow input box with a thin border, blue text (the source's General Information inputs)."""
    c.fill = _fill(YELLOW)
    c.border = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
    c.font = _font(BLUE)
    return c


def _sheet(ws, zoom=70, tab=None):
    ws.sheet_view.showGridLines = False
    ws.sheet_view.zoomScale = zoom
    if tab:
        ws.sheet_properties.tabColor = tab
    return ws


def _widths(ws, **w):
    for col, width in w.items():
        ws.column_dimensions[col].width = width


def _ccy(fin) -> str:
    c = fin.get("financialCurrency") or "USD"
    return {"USD": "$", "CAD": "C$", "EUR": "€", "GBP": "£", "JPY": "¥"}.get(c, c + " ")


def _title(ws, text, fin, extra=""):
    _put(ws, "B2", text, bold=True)
    _put(ws, "B3", f"({_ccy(fin).strip()} in Millions Except Per Share Data){extra}")


def _marker(ws, r):
    _put(ws, f"A{r}", "x")


def _band(ws, r, c1, c2, text=None, fill=NAVY, color=WHITE, bottom=True, text_col=None, marker=False):
    """A filled section band (navy with white bold text, or grey with black bold text)."""
    for c in range(c1, c2 + 1):
        cell = ws.cell(r, c)
        cell.fill = _fill(fill)
        cell.font = _font(color, bold=True)
        if bottom:
            cell.border = Border(bottom=THIN)
    if text is not None:
        ws.cell(r, text_col or c1).value = text
    if marker:
        _marker(ws, r)


def _grey(ws, r, text, c1, c2):
    _band(ws, r, c1, c2, text, fill=GREY, color=BLACK)


def _years_band(ws, r, label, cols, c_to, first_fc=None, unit_col=4, c_from=2, marker=True):
    """Navy band: section label, "Units:", then one header per column. cols = [(col, value, fmt)]."""
    _band(ws, r, c_from, c_to, label, marker=marker)
    if unit_col:
        c = ws.cell(r, unit_col)
        c.value = "Units:"
        c.font = _font(WHITE, bold=True, italic=True)
        c.alignment = Alignment(horizontal="center")
    for col, v, fmt in cols:
        c = ws.cell(r, col)
        c.value = v
        c.number_format = fmt
        c.alignment = Alignment(horizontal="center")
        if col == first_fc:
            c.border = Border(bottom=THIN, left=THIN)


def _hp_band(ws, r, h0, f0, c_to, c_from=2, labels=("Historical", "Projected")):
    """Navy band with "Historical" centred over the history columns and "Projected" over the forecast."""
    _band(ws, r, c_from, c_to, bottom=False)
    for c in range(h0, c_to + 1):
        cell = ws.cell(r, c)
        cell.border = Border(bottom=THIN, left=THIN if c == f0 else None)
        cell.alignment = Alignment(horizontal="centerContinuous")
    ws.cell(r, h0).value = labels[0]
    if f0 and f0 <= c_to:
        ws.cell(r, f0).value = labels[1]


def _add_years(d: str, n: int) -> date:
    y, m, day = int(d[:4]) + n, int(d[5:7]), int(d[8:10])
    if m == 2 and day == 29:
        day = 28
    return date(y, m, day)


def _q(name):
    return f"'{name}'!"


# ---------------------------------------------------------------- full statements
UNIT_TEXT = {"m": "$ M", "sh": "# M", "ps": "$ / Share", "pct": "%"}


def _statements(wb, fin, nm) -> dict:
    """IS / BS / CF sheets. Returns {(sheet key, yahoo_key, date): "'MSFT_IS'!E9"} for linking the model to them."""
    refs = {}
    for short, key, layout, title in (("IS", "income", IS_LAYOUT, "Income Statement"),
                                      ("BS", "balance", BS_LAYOUT, "Balance Sheet"),
                                      ("CF", "cashflow", CF_LAYOUT, "Cash Flow Statement")):
        name = nm[short]
        ws = _sheet(wb.create_sheet(name))
        _title(ws, f"{fin['name']} - {title}", fin,
               f" · As Reported by Yahoo Finance · Pulled {fin.get('asOf', '')[:10]}")
        ann, qtr = fin["annual"][key], fin["quarterly"][key]
        acol = {d: 5 + i for i, d in enumerate(ann["cols"])}
        qstart = 5 + len(ann["cols"]) + 1
        qcol = {d: qstart + i for i, d in enumerate(qtr["cols"])}
        last = max(list(acol.values()) + list(qcol.values()) + [5])
        _widths(ws, A=2.7, B=2.7, C=55.7, D=12.7)
        for c in list(acol.values()) + list(qcol.values()):
            ws.column_dimensions[L(c)].width = 13.7
        if qcol:
            ws.column_dimensions[L(qstart - 1)].width = 2.7
        _hp_band(ws, 5, 5, qstart if qcol else None, last, labels=("Annual", "Quarterly"))
        _years_band(ws, 6, f"{title}:", [(c, date.fromisoformat(d), FYF) for d, c in acol.items()]
                    + [(c, date.fromisoformat(d), "mmm-yy") for d, c in qcol.items()], last,
                    first_fc=qstart if qcol else None)
        # one row per line in either the annual or the quarterly statement, annual order first
        order, seen = [], set()
        for st in (ann, qtr):
            for r in st["rows"]:
                k = r.get("key") or ("#" + r["head"])
                if k not in seen:
                    seen.add(k)
                    order.append(r)
        vals = {}
        for st, cols in ((ann, acol), (qtr, qcol)):
            for r in st["rows"]:
                if "key" in r:
                    for d, v in zip(st["cols"], r["vals"]):
                        vals[(r["key"], cols[d])] = v
        row = 7
        for r in order:
            if "head" in r:
                row += 1
                _grey(ws, row, r["head"] + ":", 2, last)
                row += 1
                continue
            unit, bold = r.get("unit", "m"), bool(r.get("bold"))
            _put(ws, f"C{row}", r["label"], bold=bold, indent=r.get("indent", 0))
            _put(ws, f"D{row}", UNIT_TEXT.get(unit, ""), bold=bold, italic=True, align="center")
            for c in list(acol.values()) + list(qcol.values()):
                v = vals.get((r["key"], c))
                if v is None:
                    continue
                v = v / 1e6 if unit in ("m", "sh") else v
                fmt = PSH if unit == "ps" else PCT if unit == "pct" else TOT if bold else NUM
                _put(ws, f"{L(c)}{row}", v, fmt, color=BLUE, bold=bold, align="right")
            for d, c in acol.items():
                refs[(short, r["key"], d)] = f"{_q(name)}{L(c)}{row}"
            row += 1
    return refs


# ---------------------------------------------------------------- the model
DRIVERS = {  # key: (label, history format, forecast format, unit)
    "growth": ("Revenue Growth:", PCT, PIN, "%"), "gm": ("Gross Margin:", PCT, PIN, "%"),
    "rnd": ("R&D % Revenue:", PCT, PIN, "%"), "sga": ("SG&A % Revenue:", PCT, PIN, "%"),
    "oopex": ("Other Operating Expenses % Revenue:", PCT, PIN, "%"), "da": ("D&A % Revenue:", PCT, PIN, "%"),
    "sbc": ("Stock-Based Compensation % Revenue:", PCT, PIN, "%"), "tax": ("Effective Tax Rate:", PCT, PIN, "%"),
    "ar": ("Receivables % Revenue:", PCT, PIN, "%"), "inv": ("Inventory % Cost of Revenue:", PCT, PIN, "%"),
    "oca": ("Other Current Assets % Revenue:", PCT, PIN, "%"), "ap": ("Payables % Cost of Revenue:", PCT, PIN, "%"),
    "ocl": ("Other Current Liabilities % Revenue:", PCT, PIN, "%"),
    "capex": ("Capital Expenditures % Revenue:", PCT, PIN, "%"), "acq": ("Acquisitions % Revenue:", PCT, PIN, "%"),
    "div": ("Dividends % Net Income:", PCT, PIN, "%"), "buy": ("Buybacks % Net Income:", PCT, PIN, "%"),
    "issue": ("New Debt Issuance:", NUM, NUM, "$ M"),
    "kd": ("Interest Rate on Debt (Average Balance):", PCT, PIN, "%"),
    "ky": ("Interest Yield on Cash (Beginning Balance):", PCT, PIN, "%"),
}
DRIVER_GROUPS = [("Income Statement:", ["growth", "gm", "rnd", "sga", "oopex", "da", "sbc", "tax"]),
                 ("Balance Sheet:", ["ar", "inv", "oca", "ap", "ocl"]),
                 ("Cash Flow & Financing:", ["capex", "acq", "div", "buy", "issue", "kd", "ky"])]


class Grid:
    """Row registry for a sheet laid out as marker | section | label | unit | history columns | forecast columns."""

    def __init__(self, ws, hist: int, first_col: int = 5):
        self.ws, self.h, self.c0 = ws, hist, first_col
        self.rows: dict[str, int] = {}
        self.year_row = 0

    def col(self, i: int) -> str:
        return L(self.c0 + i)

    def r(self, key: str, i: int, absolute=False) -> str:
        return f"${self.col(i)}${self.rows[key]}" if absolute else f"{self.col(i)}{self.rows[key]}"


def _names(sym: str) -> dict:
    t = re.sub(r"[^A-Za-z0-9]", "", sym.split(".")[0]).upper() or "CO"
    return {"model": f"{t}_Model", "dcf": f"{t}_DCF", "wacc": "WACC", "comps": f"{t}_Comps", "build": f"{t}_Rev_Build",
            "seg": f"{t}_Segments", "debt": f"{t}_Debt", "IS": f"{t}_IS", "BS": f"{t}_BS", "CF": f"{t}_CF",
            "summary": f"{t}_Summary", "checks": "Checks"}


def build_workbook(fin: dict, sec: dict, a: dict, comps_data: dict | None = None) -> bytes:
    wb = Workbook()
    wb._fonts = IndexedList([_font()])  # workbook default font: Avenir Next LT Pro 11
    nm = _names(fin["symbol"])
    cover = _sheet(wb.active, tab=NAVY)
    cover.title = "Cover"
    summary = _sheet(wb.create_sheet(nm["summary"]), zoom=80)
    checks = _sheet(wb.create_sheet(nm["checks"]), zoom=80)
    model = _sheet(wb.create_sheet(nm["model"]))
    dcf = _sheet(wb.create_sheet(nm["dcf"]))
    wacc = _sheet(wb.create_sheet(nm["wacc"]), zoom=91)
    comps_ws = _sheet(wb.create_sheet(nm["comps"]), zoom=80) if (comps_data and comps_data.get("available") and comps_data.get("peers")) else None
    lines = list(a.get("lines", []))
    build = _sheet(wb.create_sheet(nm["build"])) if lines else None
    seg = _sheet(wb.create_sheet(nm["seg"])) if sec.get("available") else None
    debt_ws = _sheet(wb.create_sheet(nm["debt"])) if sec.get("available") and sec.get("debt") else None
    refs = _statements(wb, fin, nm)
    # principal due by fiscal year, from the 10-K's maturity table on the Debt sheet: {fiscal year: cell}
    maturity = _debt_sheet(debt_ws, fin, sec) if debt_ws is not None else {}

    base = fin["base"]
    years = base["years"]
    H = len(years)
    B = base["lines"]
    dr = a["drivers"]
    g = Grid(model, H)
    fc_dates = [_add_years(years[-1], k + 1) for k in range(N)]
    all_dates = [date.fromisoformat(d) for d in years] + fc_dates
    LAST = g.c0 + H + N - 1  # last column index
    F0 = g.c0 + H            # first projected column index

    def link(sheet, keys, i, sign="", wrap=None, fallback=0.0, line=None):
        """A link to the full statement sheet for history column i, else the standardized value."""
        for k in keys:
            ref = refs.get((sheet, k, years[i]))
            if ref:
                f = f"{sign}{ref}" if not wrap else wrap.format(ref)
                return "=" + f, GREEN
        return (B[line][i] if line else fallback), BLUE

    # ---------- row order (numbers first, so formulas can point at rows further down)
    layout = []
    for title, keys in DRIVER_GROUPS:
        layout += [("grey", title)] + [("d_" + k,) for k in keys] + [("blank",)]
    layout += [
        ("hp",), ("band", "Income Statement:"),
        ("rev",), ("cogs",), ("gp",), ("gp_m",), ("rnd",), ("sga",), ("oopex",), ("ebit",), ("ebit_m",), ("da",),
        ("ebitda",), ("ebitda_m",), ("int_exp",), ("int_inc",), ("onop",), ("pretax",), ("tax",), ("mino",), ("ni",),
        ("ni_m",), ("shares",), ("eps",),
        ("blank",), ("grey", "Memo:"), ("sbc",), ("capex",), ("acq",), ("div",), ("buy",), ("cfo_rep",),
        ("blank",), ("hp",), ("band", "Balance Sheet:"), ("grey", "ASSETS:"),
        ("cash",), ("ar",), ("inv",), ("oca",), ("tca",), ("ppe",), ("gwi",), ("onca",), ("ta",), ("blank",),
        ("grey", "LIABILITIES & SHAREHOLDERS' EQUITY:"),
        ("ap",), ("debt_st",), ("ocl",), ("tcl",), ("debt_lt",), ("oncl",), ("tl",), ("eq",), ("tle",), ("check",),
        ("blank",), ("band", "Cash Flow Statement (Projected):"),
        ("cf_ni",), ("cf_da",), ("cf_sbc",), ("cf_nwc",), ("cfo",), ("cf_capex",), ("cf_acq",), ("cfi",),
        ("cf_debt",), ("cf_div",), ("cf_buy",), ("cff",), ("netchg",),
        ("blank",), ("band", "Debt Schedule:"),
        ("ds_open",), ("ds_repay",), ("ds_issue",), ("ds_close",), ("ds_avg",), ("ds_int",)]
    START = 15
    for n, item in enumerate(layout, start=START):
        if item[0] not in ("blank", "band", "grey", "hp"):
            g.rows[item[0]] = n
    R = g.r

    def prev(key, i):
        return R(key, i - 1)

    def row(key, label, fmt, hist, fc, unit="$ M", bold=False, total=False, italic=False, indent=0, fc_fmt=None):
        """hist(i) / fc(i) return a formula string, a number, a (value, colour) pair or None."""
        rn = g.rows[key]
        border = Border(top=THIN) if total else None
        _put(model, f"C{rn}", label, bold=bold, italic=italic, indent=indent, border=border)
        _put(model, f"D{rn}", unit, bold=bold, italic=True, align="center")
        for i in range(H + N):
            fn = hist if i < H else fc
            v = fn(i) if fn else None
            if v is None:
                continue
            color = BLACK
            if isinstance(v, tuple):
                v, color = v
            elif not isinstance(v, str):
                color = BLUE
            f = fc_fmt if (i >= H and fc_fmt) else fmt
            _put(model, f"{g.col(i)}{rn}", v, f, color=color, bold=bold, italic=italic, align="right", border=border)

    # ---------- header
    _title(model, f"{fin['name']} - Operating Model", fin)
    _widths(model, A=2.7, B=2.7, C=55.7, D=12.7)
    for i in range(H + N):
        model.column_dimensions[g.col(i)].width = 15.7 if i == H else 13.7
    _band(model, 5, 2, LAST, "General Information:", marker=True)
    info = [(7, "Company Name:", fin["name"], None), (8, "Ticker:", fin["symbol"], None),
            (9, "Last Historical Year:", date.fromisoformat(years[-1]), DATE),
            (10, "Reporting Currency:", fin.get("financialCurrency") or "", None)]
    for r, label, v, fmt in info:
        _put(model, f"C{r}", label)
        c = _inbox(model[f"D{r}"])
        c.value = v
        c.alignment = Alignment(horizontal="center")
        if fmt:
            c.number_format = fmt
    for col in "EF":  # the company name box runs across D:F like the source
        _inbox(model[f"{col}7"])
    for col in "DEF":
        model[f"{col}7"].alignment = Alignment(horizontal="centerContinuous")
    _hp_band(model, 12, g.c0, F0, LAST)
    g.year_row = 13
    year_cols = [(g.c0 + i, all_dates[i], FYF) for i in range(H + N)]
    _years_band(model, 13, "Financial Statement Drivers:", year_cols, LAST, first_fc=F0)
    year_refs = [(g.c0 + i, f"={g.col(i)}${g.year_row}", FYF) for i in range(H + N)]
    for n, item in enumerate(layout, start=START):
        if item[0] == "grey":
            _grey(model, n, item[1], 2, LAST)
        elif item[0] == "hp":
            _hp_band(model, n, g.c0, F0, LAST)
            for c in range(g.c0, LAST + 1):  # repeat the labels by formula like the source
                v = model.cell(n, c).value
                if v:
                    model.cell(n, c).value = f"={L(c)}$12"
        elif item[0] == "band":
            _years_band(model, n, item[1], year_refs, LAST, first_fc=F0)

    # ---------- drivers: history = the ratio the statements imply; forecast = your inputs
    def ratio(num, den, den_prev=False):
        return lambda i: None if den_prev and i == 0 else f"=IFERROR({R(num, i)}/{prev(den, i) if den_prev else R(den, i)},0)"

    hist_ratio = {
        "growth": lambda i: None if i == 0 else f"=IFERROR({R('rev', i)}/{prev('rev', i)}-1,0)",
        "gm": ratio("gp", "rev"), "rnd": ratio("rnd", "rev"), "sga": ratio("sga", "rev"), "oopex": ratio("oopex", "rev"),
        "da": ratio("da", "rev"), "sbc": ratio("sbc", "rev"), "capex": ratio("capex", "rev"), "acq": ratio("acq", "rev"),
        "tax": ratio("tax", "pretax"), "ar": ratio("ar", "rev"), "inv": ratio("inv", "cogs"), "oca": ratio("oca", "rev"),
        "ap": ratio("ap", "cogs"), "ocl": ratio("ocl", "rev"), "div": ratio("div", "ni"), "buy": ratio("buy", "ni"),
        "kd": lambda i: None if i == 0 else (f"=IFERROR({R('int_exp', i)}/AVERAGE({prev('debt_st', i)}+{prev('debt_lt', i)},"
                                             f"{R('debt_st', i)}+{R('debt_lt', i)}),0)"),
        "ky": lambda i: None if i == 0 else f"=IFERROR({R('int_inc', i)}/{prev('cash', i)},0)",
        "issue": lambda i: None,  # the statements report the net change only (see the debt schedule's closing debt)
    }
    for k, (label, hfmt, ffmt, unit) in DRIVERS.items():
        vals = dr.get(k, [0.0] * N)
        if k == "growth" and lines:  # revenue comes from the revenue build sheet; growth is then an output
            row("d_growth", "Revenue Growth (from Revenue Build):", hfmt, hist_ratio[k],
                lambda i: f"=IFERROR({R('rev', i)}/{prev('rev', i)}-1,0)", unit=unit, fc_fmt=ffmt)
            continue
        row("d_" + k, label, hfmt, hist_ratio[k], lambda i, v=vals: float(v[i - H]), unit=unit, fc_fmt=ffmt)

    d = lambda k, i: R("d_" + k, i)  # noqa: E731

    # ---------- income statement
    if lines:
        rev_fc = lambda i: (f"={_q(nm['build'])}{g.col(i)}{build_total_row(lines)}", GREEN)  # noqa: E731
    else:
        rev_fc = lambda i: f"={prev('rev', i)}*(1+{d('growth', i)})"  # noqa: E731
    row("rev", "Total Revenue:", DOL, lambda i: link("IS", ["Total Revenue", "Operating Revenue"], i, line="rev"), rev_fc, bold=True)
    row("cogs", "Cost of Revenue:", NUM, lambda i: link("IS", ["Cost Of Revenue", "Reconciled Cost Of Revenue"], i, line="cogs"),
        lambda i: f"={R('rev', i)}*(1-{d('gm', i)})")
    row("gp", "Gross Profit:", TOT, lambda i: f"={R('rev', i)}-{R('cogs', i)}", lambda i: f"={R('rev', i)}-{R('cogs', i)}",
        bold=True, total=True)
    row("gp_m", "Gross Margin:", MAR, lambda i: f"=IFERROR({R('gp', i)}/{R('rev', i)},0)",
        lambda i: f"=IFERROR({R('gp', i)}/{R('rev', i)},0)", unit="%", italic=True, indent=1)
    row("rnd", "Research & Development:", NUM, lambda i: link("IS", ["Research And Development"], i, line="rnd"),
        lambda i: f"={R('rev', i)}*{d('rnd', i)}")
    row("sga", "Selling, General & Administrative:", NUM,
        lambda i: link("IS", ["Selling General And Administration"], i, line="sga"), lambda i: f"={R('rev', i)}*{d('sga', i)}")
    row("oopex", "Other Operating Expenses (Net):", NUM,
        lambda i: f"={R('gp', i)}-{R('rnd', i)}-{R('sga', i)}-{R('ebit', i)}", lambda i: f"={R('rev', i)}*{d('oopex', i)}")
    row("ebit", "Operating Income (EBIT):", TOT,
        lambda i: link("IS", ["Operating Income", "Total Operating Income As Reported"], i, line="ebit"),
        lambda i: f"={R('gp', i)}-{R('rnd', i)}-{R('sga', i)}-{R('oopex', i)}", bold=True, total=True)
    row("ebit_m", "Operating (EBIT) Margin:", MAR, lambda i: f"=IFERROR({R('ebit', i)}/{R('rev', i)},0)",
        lambda i: f"=IFERROR({R('ebit', i)}/{R('rev', i)},0)", unit="%", italic=True, indent=1)
    row("da", "Depreciation & Amortization:", NUM,
        lambda i: link("CF", ["Depreciation And Amortization", "Depreciation Amortization Depletion"], i, line="da"),
        lambda i: f"={R('rev', i)}*{d('da', i)}")
    row("ebitda", "EBITDA:", TOT, lambda i: f"={R('ebit', i)}+{R('da', i)}", lambda i: f"={R('ebit', i)}+{R('da', i)}", bold=True)
    row("ebitda_m", "EBITDA Margin:", MAR, lambda i: f"=IFERROR({R('ebitda', i)}/{R('rev', i)},0)",
        lambda i: f"=IFERROR({R('ebitda', i)}/{R('rev', i)},0)", unit="%", italic=True, indent=1)
    row("int_exp", "Interest Expense:", NUM,
        lambda i: link("IS", ["Interest Expense Non Operating", "Interest Expense"], i, wrap="ABS({})", line="int_exp"),
        lambda i: (f"={R('ds_int', i)}", BLACK))
    row("int_inc", "Interest Income:", NUM, lambda i: link("IS", ["Interest Income Non Operating", "Interest Income"], i, line="int_inc"),
        lambda i: f"={prev('cash', i)}*{d('ky', i)}")
    row("onop", "Other Income (Expense), Net:", NUM,
        lambda i: f"={R('pretax', i)}-{R('ebit', i)}+{R('int_exp', i)}-{R('int_inc', i)}", lambda i: 0.0)
    row("pretax", "Pre-Tax Income:", TOT, lambda i: link("IS", ["Pretax Income"], i, line="pretax"),
        lambda i: f"={R('ebit', i)}-{R('int_exp', i)}+{R('int_inc', i)}+{R('onop', i)}", bold=True, total=True)
    row("tax", "Income Tax Provision:", NUM, lambda i: link("IS", ["Tax Provision"], i, line="tax"),
        lambda i: f"={R('pretax', i)}*{d('tax', i)}")
    row("mino", "Minority Interest & Other:", NUM, lambda i: f"={R('pretax', i)}-{R('tax', i)}-{R('ni', i)}", lambda i: 0.0)
    row("ni", "Net Income:", DOL, lambda i: link("IS", ["Net Income Common Stockholders", "Net Income"], i, line="ni"),
        lambda i: f"={R('pretax', i)}-{R('tax', i)}-{R('mino', i)}", bold=True, total=True)
    row("ni_m", "Net Margin:", MAR, lambda i: f"=IFERROR({R('ni', i)}/{R('rev', i)},0)",
        lambda i: f"=IFERROR({R('ni', i)}/{R('rev', i)},0)", unit="%", italic=True, indent=1)
    row("shares", "Diluted Shares Outstanding (Held Flat):", NUM,
        lambda i: link("IS", ["Diluted Average Shares", "Basic Average Shares"], i, line="shares"),
        lambda i: f"={prev('shares', i)}", unit="# M")
    row("eps", "Diluted EPS:", PSH, lambda i: f"=IFERROR({R('ni', i)}/{R('shares', i)},0)",
        lambda i: f"=IFERROR({R('ni', i)}/{R('shares', i)},0)", unit="$ / Share", bold=True)
    row("sbc", "Stock-Based Compensation:", NUM, lambda i: link("CF", ["Stock Based Compensation"], i, line="sbc"),
        lambda i: f"={R('rev', i)}*{d('sbc', i)}")
    row("capex", "Capital Expenditures:", NUM, lambda i: link("CF", ["Capital Expenditure", "Purchase Of PPE"], i, wrap="ABS({})", line="capex"),
        lambda i: f"={R('rev', i)}*{d('capex', i)}")
    row("acq", "Acquisitions:", NUM, lambda i: link("CF", ["Purchase Of Business", "Net Business Purchase And Sale"], i,
                                                     wrap="-MIN(0,{})", line="acq"),
        lambda i: f"={R('rev', i)}*{d('acq', i)}")
    row("div", "Dividends:", NUM, lambda i: link("CF", ["Cash Dividends Paid", "Common Stock Dividend Paid"], i, wrap="ABS({})", line="div"),
        lambda i: f"={R('ni', i)}*{d('div', i)}")
    row("buy", "Share Buybacks:", NUM, lambda i: link("CF", ["Repurchase Of Capital Stock", "Common Stock Payments"], i,
                                                       wrap="ABS({})", line="buy"),
        lambda i: f"={R('ni', i)}*{d('buy', i)}")
    row("cfo_rep", "Reported Cash Flow from Operations:", NUM, lambda i: link("CF", ["Operating Cash Flow"], i, line="cfo"), None)

    # ---------- balance sheet (history: reported lines, with "other" plugs that tie to reported totals)
    def bs_link(keys, i, line):
        return link("BS", keys, i, line=line)

    def bs_total(keys, i, line):
        v, _ = link("BS", keys, i, line=line)
        return v[1:] if isinstance(v, str) else repr(v)

    row("cash", "Cash & Short-Term Investments:", DOL,
        lambda i: bs_link(["Cash Cash Equivalents And Short Term Investments", "Cash And Cash Equivalents"], i, "cash"),
        lambda i: f"={prev('cash', i)}+{R('netchg', i)}", indent=1)
    row("ar", "Receivables:", NUM, lambda i: bs_link(["Receivables", "Accounts Receivable"], i, "ar"),
        lambda i: f"={R('rev', i)}*{d('ar', i)}", indent=1)
    row("inv", "Inventory:", NUM, lambda i: bs_link(["Inventory"], i, "inv"), lambda i: f"={R('cogs', i)}*{d('inv', i)}", indent=1)
    row("oca", "Other Current Assets:", NUM,
        lambda i: f"={bs_total(['Current Assets'], i, 'ca')}-{R('cash', i)}-{R('ar', i)}-{R('inv', i)}",
        lambda i: f"={R('rev', i)}*{d('oca', i)}", indent=1)
    row("tca", "Total Current Assets:", TOT, lambda i: f"=SUM({R('cash', i)}:{R('oca', i)})",
        lambda i: f"=SUM({R('cash', i)}:{R('oca', i)})", bold=True, total=True)
    row("ppe", "Net PP&E:", NUM, lambda i: bs_link(["Net PPE"], i, "ppe"),
        lambda i: f"={prev('ppe', i)}+{R('capex', i)}-{R('da', i)}", indent=1)
    row("gwi", "Goodwill & Intangibles:", NUM, lambda i: bs_link(["Goodwill And Other Intangible Assets"], i, "gwi"),
        lambda i: f"={prev('gwi', i)}+{R('acq', i)}", indent=1)
    row("onca", "Other Non-Current Assets:", NUM,
        lambda i: f"={bs_total(['Total Assets'], i, 'ta')}-{R('tca', i)}-{R('ppe', i)}-{R('gwi', i)}",
        lambda i: f"={prev('onca', i)}", indent=1)
    row("ta", "Total Assets:", DOL, lambda i: f"={R('tca', i)}+{R('ppe', i)}+{R('gwi', i)}+{R('onca', i)}",
        lambda i: f"={R('tca', i)}+{R('ppe', i)}+{R('gwi', i)}+{R('onca', i)}", bold=True, total=True)
    row("ap", "Accounts Payable:", NUM, lambda i: bs_link(["Accounts Payable", "Payables"], i, "ap"),
        lambda i: f"={R('cogs', i)}*{d('ap', i)}", indent=1)
    row("debt_st", "Short-Term Debt & Current Portion:", NUM, lambda i: bs_link(["Current Debt"], i, "debt_st"),
        lambda i: f"={prev('debt_st', i)}", indent=1)
    row("ocl", "Other Current Liabilities:", NUM,
        lambda i: f"={bs_total(['Current Liabilities'], i, 'cl')}-{R('ap', i)}-{R('debt_st', i)}",
        lambda i: f"={R('rev', i)}*{d('ocl', i)}", indent=1)
    row("tcl", "Total Current Liabilities:", TOT, lambda i: f"=SUM({R('ap', i)}:{R('ocl', i)})",
        lambda i: f"=SUM({R('ap', i)}:{R('ocl', i)})", bold=True, total=True)
    row("debt_lt", "Long-Term Debt:", NUM, lambda i: bs_link(["Long Term Debt"], i, "debt_lt"),
        lambda i: f"={R('ds_close', i)}-{R('debt_st', i)}", indent=1)
    row("oncl", "Other Non-Current Liabilities:", NUM,
        lambda i: f"={bs_total(['Total Liabilities Net Minority Interest'], i, 'tl')}-{R('tcl', i)}-{R('debt_lt', i)}",
        lambda i: f"={prev('oncl', i)}", indent=1)
    row("tl", "Total Liabilities:", TOT, lambda i: f"={R('tcl', i)}+{R('debt_lt', i)}+{R('oncl', i)}",
        lambda i: f"={R('tcl', i)}+{R('debt_lt', i)}+{R('oncl', i)}", bold=True, total=True)
    row("eq", "Total Shareholders' Equity:", TOT, lambda i: f"={R('ta', i)}-{R('tl', i)}",
        lambda i: f"={prev('eq', i)}+{R('ni', i)}+{R('sbc', i)}-{R('div', i)}-{R('buy', i)}", bold=True)
    row("tle", "Total Liabilities & Shareholders' Equity:", DOL, lambda i: f"={R('tl', i)}+{R('eq', i)}",
        lambda i: f"={R('tl', i)}+{R('eq', i)}", bold=True, total=True)
    row("check", "Balance Check:", NUM, lambda i: f"=ROUND({R('ta', i)}-{R('tle', i)},3)",
        lambda i: f"=ROUND({R('ta', i)}-{R('tle', i)},3)", italic=True)

    # ---------- projected cash flow
    nwc = lambda i: nwc_formula(R, prev, i)  # noqa: E731
    row("cf_ni", "Net Income:", NUM, None, lambda i: f"={R('ni', i)}")
    row("cf_da", "Depreciation & Amortization:", NUM, None, lambda i: f"={R('da', i)}", indent=1)
    row("cf_sbc", "Stock-Based Compensation:", NUM, None, lambda i: f"={R('sbc', i)}", indent=1)
    row("cf_nwc", "Change in Working Capital (Cash Effect):", NUM, None, lambda i: "=" + nwc(i), indent=1)
    row("cfo", "Cash Flow from Operations:", TOT, None, lambda i: f"=SUM({R('cf_ni', i)}:{R('cf_nwc', i)})", bold=True, total=True)
    row("cf_capex", "Capital Expenditures:", NUM, None, lambda i: f"=-{R('capex', i)}", indent=1)
    row("cf_acq", "Acquisitions:", NUM, None, lambda i: f"=-{R('acq', i)}", indent=1)
    row("cfi", "Cash Flow from Investing:", TOT, None, lambda i: f"={R('cf_capex', i)}+{R('cf_acq', i)}", bold=True, total=True)
    row("cf_debt", "Net Debt Issuance (Repayment):", NUM, None, lambda i: f"={R('ds_repay', i)}+{R('ds_issue', i)}", indent=1)
    row("cf_div", "Dividends:", NUM, None, lambda i: f"=-{R('div', i)}", indent=1)
    row("cf_buy", "Share Buybacks:", NUM, None, lambda i: f"=-{R('buy', i)}", indent=1)
    row("cff", "Cash Flow from Financing:", TOT, None, lambda i: f"=SUM({R('cf_debt', i)}:{R('cf_buy', i)})", bold=True, total=True)
    row("netchg", "Net Change in Cash:", DOL, None, lambda i: f"={R('cfo', i)}+{R('cfi', i)}+{R('cff', i)}", bold=True, total=True)

    # ---------- debt schedule: opening debt, less the principal the 10-K says falls due that year (never more than is
    # owed), plus new issuance (by default the maturities are refinanced, so debt stays flat); interest on the average
    def repay(i):
        ref = maturity.get(all_dates[i].year)
        return (f"=-MIN({R('ds_open', i)},{ref})", GREEN) if ref else 0.0

    row("ds_open", "Opening Debt (Short- & Long-Term):", NUM, None, lambda i: f"={prev('debt_st', i)}+{prev('debt_lt', i)}")
    row("ds_repay", "(-) Scheduled Principal Repayments" + (" (10-K Maturities):" if maturity else ":"), NUM, None, repay, indent=1)
    row("ds_issue", "(+) New Debt Issuance:", NUM, None, lambda i: f"={d('issue', i)}", indent=1)
    row("ds_close", "Closing Debt:", TOT, lambda i: f"={R('debt_st', i)}+{R('debt_lt', i)}",
        lambda i: f"=SUM({R('ds_open', i)}:{R('ds_issue', i)})", bold=True, total=True)
    row("ds_avg", "Average Debt:", NUM, None, lambda i: f"=AVERAGE({R('ds_open', i)},{R('ds_close', i)})", indent=1)
    row("ds_int", "Interest Expense (Average Debt x Rate):", NUM, None, lambda i: f"={R('ds_avg', i)}*{d('kd', i)}", indent=1)

    # ---------- revenue build
    if build is not None:
        _revenue_build(build, fin, sec, a, g, years, all_dates, nm)

    comps_refs = _comps_sheet(comps_ws, fin, comps_data) if comps_ws is not None else None
    dcf_refs = _dcf_sheet(dcf, fin, a, g, H, nm, comps_refs)
    overall = _checks_sheet(checks, fin, nm, g, F0, LAST, dcf_refs)
    _summary_sheet(summary, fin, nm, dcf_refs, comps_refs, overall)
    _wacc_sheet(wacc, fin, a, nm)
    if seg is not None:
        _segments_sheet(seg, fin, sec)
    _cover(cover, fin, sec, a, wb, nm, overall)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def nwc_formula(R, prev, i) -> str:
    """Cash effect of the change in working capital between column i-1 and i (no leading '=')."""
    return (f"-(({R('ar', i)}+{R('inv', i)}+{R('oca', i)})-({prev('ar', i)}+{prev('inv', i)}+{prev('oca', i)}))"
            f"+(({R('ap', i)}+{R('ocl', i)})-({prev('ap', i)}+{prev('ocl', i)}))")


BUILD_FIRST = 8


def build_total_row(lines) -> int:
    # Revenue build layout: title 2-3, bands 5-6, then 2 rows per line from row 8, a blank, other, total
    return BUILD_FIRST + 2 * len(lines) + 2


def _revenue_build(ws, fin, sec, a, g: Grid, years, all_dates, nm):
    H = len(years)
    lines = a["lines"]
    LAST, F0 = g.c0 + H + N - 1, g.c0 + H
    _title(ws, f"{fin['name']} - Revenue Build", fin,
           " · Lines from the 10-K (SEC EDGAR); Forecast = Prior Year × (1 + Growth)")
    _widths(ws, A=2.7, B=2.7, C=55.7, D=12.7)
    for i in range(H + N):
        ws.column_dimensions[g.col(i)].width = 15.7 if i == H else 13.7
    _hp_band(ws, 5, g.c0, F0, LAST)
    _years_band(ws, 6, "Revenue Build:", [(g.c0 + i, f"={_q(nm['model'])}{g.col(i)}${g.year_row}", FYF)
                                          for i in range(H + N)], LAST, first_fc=F0)
    axis_rows = {(ax, r["member"]): r for ax, v in (sec.get("axes") or {}).items() for r in v["rows"]}
    first = BUILD_FIRST
    for n, ln in enumerate(lines):
        rv, rg = first + 2 * n, first + 2 * n + 1
        src = axis_rows.get((ln["axis"], ln["member"]), {"label": ln["member"], "vals": {}})
        _put(ws, f"C{rv}", f"{src['label']} ({ln['axis'].title()}):")
        _put(ws, f"D{rv}", "$ M", italic=True, align="center")
        _put(ws, f"C{rg}", "Growth Rate:", italic=True, indent=1)
        _put(ws, f"D{rg}", "%", italic=True, align="center")
        growth = a["lineGrowth"].get(f"{ln['axis']}|{ln['member']}", [0.0] * N)
        for i in range(H + N):
            c = g.col(i)
            if i < H:
                v = _match(src["vals"], years[i])
                if v is not None:
                    _put(ws, f"{c}{rv}", v, DOL, color=BLUE, align="right")
                if i > 0:
                    _put(ws, f"{c}{rg}", f'=IFERROR({c}{rv}/{g.col(i - 1)}{rv}-1,"")', PCT, italic=True, align="right")
            else:
                _put(ws, f"{c}{rv}", f"={g.col(i - 1)}{rv}*(1+{c}{rg})", DOL, align="right")
                _put(ws, f"{c}{rg}", float(growth[i - H]), PIN, color=BLUE, align="right")
    other = first + 2 * len(lines) + 1
    total = build_total_row(lines)
    vrows = [first + 2 * n for n in range(len(lines))]
    _put(ws, f"C{other}", "Other / Unallocated (Held Flat):")
    _put(ws, f"D{other}", "$ M", italic=True, align="center")
    _put(ws, f"C{total}", "Total Revenue:", bold=True, border=Border(top=THIN))
    _put(ws, f"D{total}", "$ M", bold=True, italic=True, align="center")
    for i in range(H + N):
        c = g.col(i)
        summed = "+".join(f"{c}{r}" for r in vrows)
        if i < H:
            _put(ws, f"{c}{other}", f"={_q(nm['model'])}{c}{g.rows['rev']}-({summed})", NUM, align="right")
        else:
            _put(ws, f"{c}{other}", f"={g.col(i - 1)}{other}", NUM, align="right")
        _put(ws, f"{c}{total}", f"={summed}+{c}{other}", TOT, bold=True, align="right", border=Border(top=THIN))


def _match(vals: dict, d: str):
    """SEC fiscal year ends can differ from Yahoo's by a few days (52/53-week years)."""
    t = date.fromisoformat(d)
    best = None
    for k, v in vals.items():
        gap = abs((date.fromisoformat(k) - t).days)
        if gap <= 10 and (best is None or gap < best[0]):
            best = (gap, v)
    return best[1] if best else None


# DCF sheet cell map (column G holds the assumptions, M / R the two terminal value methods)
DCF = {"name": "G7", "vd": "G8", "px": "G9", "sh": "G10", "wacc": "G11", "g": "G12", "mult": "G13", "meth": "G14",
       "mid": "G15", "eq": "G17", "debt": "G18", "lease": "G19", "mino": "G20", "cash": "G21", "ev": "G22",
       "sel_ev": "G25", "sel_eq": "G26", "sel_px": "G27", "sel_up": "G28", "sel_tv": "G29"}


def _dcf_sheet(ws, fin, a, g: Grid, H: int, nm, comps_refs: dict | None = None):
    M_ = _q(nm["model"])
    tv, br = a["tv"], a["bridge"]
    vd = date.fromisoformat(a["valDate"])
    method = {"gordon": 1, "exit": 2, "avg": 3}.get(str(tv.get("method")), 1)
    first = 7  # projections start in column G
    cols = [first + i for i in range(H + N)]
    fc_cols = cols[H:]
    LAST = max(cols[-1], 18)
    LC = L(fc_cols[-1])
    _title(ws, f"{fin['name']} - DCF Valuation", fin)
    _widths(ws, A=2.7, B=2.7, C=15.7, D=12.7, E=12.7, F=12.7)
    for c in range(first, LAST + 1):
        ws.column_dimensions[L(c)].width = 13.7
    _widths(ws, M=16.7, R=16.7)
    ws.column_dimensions[L(fc_cols[0])].width = 15.7

    # ---- assumptions (left) and the two terminal value methods (right)
    _band(ws, 5, 2, LAST, f"{fin['name']} - DCF Assumptions", marker=True)
    c = ws["F5"]
    c.value = "Units:"
    c.font = _font(WHITE, bold=True, italic=True)
    c.alignment = Alignment(horizontal="center")
    inputs = [
        ("name", "Company Name:", "Name", fin["name"], None),
        ("vd", "Valuation Date:", "Date", vd, DATE),
        ("px", "Current Share Price:", "$ / Share", float(br.get("price") or 0), PSH),
        ("sh", "Diluted Shares Outstanding:", "# M", float(br.get("shares") or 0), NUM),
        ("wacc", "Discount Rate (WACC):", "%", f"={_q(nm['wacc'])}F23", PCT),
        ("g", "Terminal FCF Growth Rate:", "%", float(tv.get("g", 0.025)), P2),
        ("mult", "Terminal EV / EBITDA Multiple:", "x", float(tv.get("multiple", 12)), MULT),
        ("meth", "Terminal Value Method:", "1 / 2 / 3", method, "0"),
        ("mid", "Mid-Year Convention (1 On, 0 Off):", "#", 1 if a.get("midyear", True) else 0, "0"),
    ]
    for key, label, unit, v, fmt in inputs:
        ref = DCF[key]
        r = ref[1:]
        _put(ws, f"C{r}", label)
        _put(ws, f"F{r}", unit, italic=True, align="center")
        if key == "wacc":
            _put(ws, ref, v, fmt, color=GREEN, align="center", border=Border(top=THIN, bottom=THIN))
        else:
            cell = _inbox(ws[ref])
            cell.value = v
            cell.alignment = Alignment(horizontal="center")
            if fmt:
                cell.number_format = fmt
    _inbox(ws["H7"])  # the company name box runs across G:H like the source
    for col in "GH":
        ws[f"{col}7"].alignment = Alignment(horizontal="centerContinuous")
    _put(ws, "H14", "1 = Perpetuity Growth, 2 = Exit Multiple, 3 = Average", italic=True, indent=1)
    if comps_refs:
        # exit multiple from the comps: 1 = peer median LTM EV / EBITDA, 2 = peer median NTM, 3 = the typed multiple
        # in H16; falls back to the typed multiple when the chosen median is NM. Row 16 was the spacer row, so no
        # other row of the template moves.
        src = int(float(tv.get("source", 1) or 1))
        pick = f"CHOOSE($G$16,{comps_refs['ltm']},{comps_refs['ntm']},$H$16)"
        _put(ws, "G13", f"=IF(ISNUMBER({pick}),{pick},$H$16)", MULT, align="center",
             border=Border(top=THIN, bottom=THIN, left=THIN, right=THIN))
        _put(ws, "C16", "Exit Multiple Source (1 = Peer Median LTM, 2 = NTM, 3 = Typed):")
        _put(ws, "F16", "1 / 2 / 3", italic=True, align="center")
        for ref, v, fmt in (("G16", src if src in (1, 2, 3) else 1, "0"), ("H16", float(tv.get("multiple", 12)), MULT)):
            cell = _inbox(ws[ref])
            cell.value = v
            cell.number_format = fmt
            cell.alignment = Alignment(horizontal="center")

    def grey_row(r, label, c1=3, c2=7, top=True):
        for c in range(c1, c2 + 1):
            cell = ws.cell(r, c)
            cell.fill = _fill(GREY)
            cell.font = _font(bold=True)
            cell.border = Border(top=THIN) if top else Border(bottom=THIN)
        ws.cell(r, c1).value = label

    grey_row(17, "Current Equity Value:", top=False)
    ws["F17"].value = "$ M"
    ws["F17"].font = _font(italic=True)
    ws["F17"].alignment = Alignment(horizontal="center")
    _put(ws, "G17", f"={DCF['px']}*{DCF['sh']}", DOLT, bold=True, fill=GREY, border=Border(bottom=THIN))
    for key, label, v in (("debt", "(+) Debt:", br.get("debt")), ("lease", "(+) Lease Liabilities:", br.get("leases")),
                          ("mino", "(+) Noncontrolling Interests:", br.get("minority")),
                          ("cash", "(–) Cash & Short-Term Investments:", br.get("cash"))):
        r = DCF[key][1:]
        _put(ws, f"C{r}", label, indent=1)
        _put(ws, f"F{r}", "$ M", italic=True, align="center")
        _put(ws, DCF[key], float(v or 0), NUM, color=BLUE)
    grey_row(22, "Current Enterprise Value:")
    ws["F22"].value = "$ M"
    ws["F22"].font = _font(italic=True)
    ws["F22"].alignment = Alignment(horizontal="center")
    _put(ws, "G22", "=G17+G18+G19+G20-G21", DOLT, bold=True, fill=GREY, border=Border(top=THIN))

    # ---- projections (rows 31+), referenced by the boxes above
    HP, YB = 31, 32
    REV, GR, EBITDA, EM, EBIT, TAXR, TAX, NOPAT, DA, CAPEX, NWC, UFCF = 34, 35, 36, 37, 39, 40, 41, 42, 43, 44, 45, 47
    SHARE, YTE, DP, DF, PV = 49, 50, 51, 52, 54
    rng = lambda r: f"${L(fc_cols[0])}${r}:${LC}${r}"  # noqa: E731

    # selected method (left)
    _band(ws, 24, 3, 7, "Implied Value - Selected Method:", fill=GREY, color=BLACK)
    sel = [("sel_ev", "Implied Enterprise Value:", "$ M", "=CHOOSE($G$14,M15,R15,AVERAGE(M15,R15))", DOLT, False),
           ("sel_eq", "Implied Equity Value:", "$ M", "=CHOOSE($G$14,M20,R20,AVERAGE(M20,R20))", DOLT, False),
           ("sel_px", "Implied Share Price from DCF:", "$ / Share", "=IFERROR(G26/$G$10,0)", PSH, True),
           ("sel_up", "Premium / (Discount) to Current:", "%", "=IFERROR(G27/$G$9-1,0)", PCT, True),
           ("sel_tv", "PV of Terminal Value % of EV:", "%", "=IFERROR(CHOOSE($G$14,M13,R13,AVERAGE(M13,R13))/G25,0)", PCT, False)]
    for key, label, unit, f, fmt, hi in sel:
        r = DCF[key][1:]
        fill = PBLUE if hi else None
        for cc in range(3, 8):
            if hi:
                ws.cell(int(r), cc).fill = _fill(PBLUE)
        _put(ws, f"C{r}", label, bold=hi, fill=fill)
        _put(ws, f"F{r}", unit, italic=True, align="center", fill=fill)
        _put(ws, DCF[key], f, fmt, bold=hi, fill=fill)

    # two terminal value methods (right)
    for lc, vc, title, rows in (
        ("J", "M", "Terminal Value - Perpetuity Growth Method:", [
            (9, "Terminal Year Unlevered FCF:", f"={LC}{UFCF}", NUM),
            (10, "Terminal FCF Growth Rate:", "=$G$12", P2),
            (11, "Terminal Value:", "=M9*(1+M10)/($G$11-M10)", NUM),
            (12, "Implied Terminal EV / EBITDA:", "=IFERROR(M11/R9,0)", MULT)]),
        ("O", "R", "Terminal Value - Multiples Method:", [
            (9, "Terminal Year EBITDA:", f"={LC}{EBITDA}", NUM),
            (10, "Terminal EV / EBITDA Multiple:", "=$G$13", MULT),
            (11, "Terminal Value:", "=R9*R10", NUM),
            (12, "Implied Terminal FCF Growth Rate:", "=IFERROR((R11*$G$11-M9)/(R11+M9),0)", P2)]),
    ):
        ci, cv = ws[f"{lc}1"].column, ws[f"{vc}1"].column
        _band(ws, 7, ci, cv, title, fill=GREY, color=BLACK)
        rows = rows + [
            (13, "(+) PV of Terminal Value:", f"={vc}11/(1+$G$11)^${LC}${YTE}", NUM),
            (14, "(+) Sum of PV of Free Cash Flows:", f"=SUM({rng(PV)})", NUM),
            (15, "Implied Enterprise Value:", f"={vc}13+{vc}14", DOLT),
            (16, "(–) Debt:", "=$G$18", NUM), (17, "(–) Lease Liabilities:", "=$G$19", NUM),
            (18, "(–) Noncontrolling Interests:", "=$G$20", NUM), (19, "(+) Cash & Short-Term Investments:", "=$G$21", NUM),
            (20, "Implied Equity Value:", f"={vc}15-{vc}16-{vc}17-{vc}18+{vc}19", DOLT),
            (22, "Implied Share Price from DCF:", f"=IFERROR({vc}20/$G$10,0)", PSH),
            (23, "Premium / (Discount) to Current:", f"=IFERROR({vc}22/$G$9-1,0)", PCT),
            (24, "PV of Terminal Value % of EV:", f"=IFERROR({vc}13/{vc}15,0)", PCT)]
        for r, label, f, fmt in rows:
            bold = r in (15, 20, 22, 23)
            ind = 1 if label.startswith("(") else 0
            if r in (15, 20):  # grey totals
                for cc in range(ci, cv + 1):
                    ws.cell(r, cc).fill = _fill(GREY)
                    ws.cell(r, cc).border = Border(top=THIN)
            if r in (22, 23):  # the answer, boxed in pale blue
                for cc in range(ci, cv + 1):
                    ws.cell(r, cc).fill = _fill(PBLUE)
                ws.cell(r, ci).border = Border(left=THIN, top=THIN if r == 22 else None, bottom=THIN if r == 23 else None)
                for cc in range(ci + 1, cv + 1):
                    ws.cell(r, cc).border = Border(top=THIN if r == 22 else None, bottom=THIN if r == 23 else None,
                                                   right=THIN if cc == cv else None)
            cell = ws[f"{lc}{r}"]
            cell.value = label
            cell.font = _font(bold=bold)
            cell.alignment = Alignment(horizontal="left", indent=ind)
            vcell = ws[f"{vc}{r}"]
            vcell.value = f
            vcell.number_format = fmt
            vcell.font = _font(bold=bold)

    # ---- FCF projections
    _hp_band(ws, HP, first, fc_cols[0], cols[-1], c_from=2)
    _years_band(ws, YB, f"{fin['name']} - FCF Projections",
                [(c, f"={M_}{g.col(i)}${g.year_row}", FYF) for i, c in enumerate(cols)], cols[-1],
                first_fc=fc_cols[0], unit_col=6)
    lines = [  # row, label, unit, fn(i, c, mc, pc) -> (formula, colour), fmt, bold, italic, indent
        (REV, "Revenue:", "$ M", lambda i, c, mc, pc: (f"={M_}{mc}{g.rows['rev']}", GREEN), NUM, False, False, 0),
        (GR, "Revenue Growth:", "%", lambda i, c, mc, pc: None if i == 0 else (f"=IFERROR({c}{REV}/{pc}{REV}-1,0)", BLACK), MAR, False, True, 1),
        (EBITDA, "EBITDA:", "$ M", lambda i, c, mc, pc: (f"={M_}{mc}{g.rows['ebitda']}", GREEN), NUM, False, False, 0),
        (EM, "EBITDA Margin:", "%", lambda i, c, mc, pc: (f"=IFERROR({c}{EBITDA}/{c}{REV},0)", BLACK), MAR, False, True, 1),
        (EBIT, "Operating Income (EBIT):", "$ M", lambda i, c, mc, pc: (f"={M_}{mc}{g.rows['ebit']}", GREEN), TOT, True, False, 0),
        (TAXR, "Effective Tax Rate:", "%", lambda i, c, mc, pc: (f"={M_}{mc}{g.rows['d_tax']}", GREEN), MAR, False, True, 1),
        (TAX, "(–) Taxes:", "$ M", lambda i, c, mc, pc: (f"=-{c}{EBIT}*{c}{TAXR}", BLACK), NUM, False, False, 1),
        (NOPAT, "Net Operating Profit After Tax (NOPAT):", "$ M", lambda i, c, mc, pc: (f"={c}{EBIT}+{c}{TAX}", BLACK), TOT, True, False, 0),
        (DA, "(+) Depreciation & Amortization:", "$ M", lambda i, c, mc, pc: (f"={M_}{mc}{g.rows['da']}", GREEN), NUM, False, False, 1),
        (CAPEX, "(–) Capital Expenditures:", "$ M", lambda i, c, mc, pc: (f"=-{M_}{mc}{g.rows['capex']}", GREEN), NUM, False, False, 1),
        (NWC, "(+/–) Change in Working Capital (Cash Effect):", "$ M",
         lambda i, c, mc, pc: None if i == 0 else ((f"={M_}{mc}{g.rows['cf_nwc']}", GREEN) if i >= H else
                                                   ("=" + nwc_formula(lambda k, j: M_ + g.r(k, j), lambda k, j: M_ + g.r(k, j - 1), i), GREEN)),
         NUM, False, False, 1),
        (UFCF, "Unlevered Free Cash Flow:", "$ M", lambda i, c, mc, pc: (f"=SUM({c}{NOPAT}:{c}{NWC})", BLACK), TOT, True, False, 0),
        (SHARE, "Share of Year After Valuation Date:", "#", lambda i, c, mc, pc: None if i < H else (
            (f"=MAX(0,MIN(1,({c}${YB}-$G$8)/365))" if i == H else "=1"), BLACK), "0.00", False, True, 1),
        (YTE, "Years to Period End:", "#", lambda i, c, mc, pc: None if i < H else (
            (f"={c}{SHARE}" if i == H else f"={pc}{YTE}+{c}{SHARE}"), BLACK), "0.00", False, True, 1),
        (DP, "Discount Period:", "#", lambda i, c, mc, pc: None if i < H else (
            f"=IF($G$15=1,{c}{YTE}-{c}{SHARE}/2,{c}{YTE})", BLACK), "0.00", False, True, 1),
        (DF, "Discount Factor:", "#", lambda i, c, mc, pc: None if i < H else (f"=1/(1+$G$11)^{c}{DP}", BLACK), "0.0000", False, True, 1),
        (PV, "PV of Unlevered FCF:", "$ M", lambda i, c, mc, pc: None if i < H else (f"={c}{UFCF}*{c}{SHARE}*{c}{DF}", BLACK), TOT, True, False, 0),
    ]
    for r, label, unit, fn, fmt, bold, italic, ind in lines:
        hi = r in (UFCF, PV)
        if hi:
            for cc in range(3, cols[-1] + 1):
                ws.cell(r, cc).fill = _fill(LBLUE)
        _put(ws, f"C{r}", label, bold=bold, italic=italic, indent=ind, fill=LBLUE if hi else None)
        _put(ws, f"F{r}", unit, bold=bold, italic=True, align="center", fill=LBLUE if hi else None)
        for i, cn in enumerate(cols):
            c, mc, pc = L(cn), g.col(i), L(cn - 1)
            res = fn(i, c, mc, pc)
            if res is None:
                continue
            f, color = res
            _put(ws, f"{c}{r}", f, fmt, color=color, bold=bold, italic=italic, align="right",
                 fill=LBLUE if hi else None, border=Border(top=THIN) if r == NOPAT else None)
    _put(ws, f"C{PV + 2}", "SBC is treated as a real cost (not added back). Acquisitions are left out of free cash flow.",
         italic=True)

    # ---- sensitivities: each cell re-runs the valuation for its WACC and terminal assumption
    pv = f"SUMPRODUCT({rng(UFCF)},{rng(SHARE)},1/(1+{{w}})^{rng(DP)})"
    bridge = "-$G$18-$G$19-$G$20+$G$21"
    inner = {}
    for top, title, row_label, row_val, row_fmt, tv_f, corner in (
            (PV + 5, "Implied Share Price - Perpetuity Growth Method", "Terminal FCF Growth Rate", "$G$12+{s}*0.005", P2,
             f"${LC}${UFCF}*(1+{{t}})/({{w}}-{{t}})/(1+{{w}})^${LC}${YTE}", "=$M$22"),
            (PV + 14, "Implied Share Price - Multiples Method", "Terminal EV / EBITDA Multiple", "$G$13+{s}*1", MULT,
             f"${LC}${EBITDA}*{{t}}/(1+{{w}})^${LC}${YTE}", "=$R$22")):
        _put(ws, f"B{top - 1}", title, bold=True)
        _marker(ws, top - 1)
        # header: navy across, "Discount Rate (WACC)" centred over the 7 WACC columns
        for cc in range(3, 12):
            cell = ws.cell(top, cc)
            cell.fill = _fill(NAVY)
            cell.font = _font(WHITE, bold=True)
            cell.border = Border(top=THIN, bottom=THIN, left=THIN if cc == 3 else None)
            if cc >= 5:
                cell.alignment = Alignment(horizontal="centerContinuous")
        ws.cell(top, 5).value = "Discount Rate (WACC):"
        ws.cell(top + 1, 3).fill = _fill(NAVY)
        ws.cell(top + 1, 3).border = Border(left=THIN, right=THIN)
        corner_c = ws.cell(top + 1, 4)
        corner_c.value = corner
        corner_c.number_format = PSH
        corner_c.fill = _fill(GREY)
        corner_c.font = _font(GREY)
        for j, s in enumerate(range(-3, 4)):
            cell = ws.cell(top + 1, 5 + j)
            cell.value = f"=$G$11+{s}*0.005"
            cell.number_format = P2
            cell.fill = _fill(GREY)
            cell.font = _font(bold=s == 0)
            cell.alignment = Alignment(horizontal="center")
            cell.border = Border(top=THIN, bottom=THIN)
        ws.merge_cells(start_row=top + 2, start_column=3, end_row=top + 6, end_column=3)
        lab = ws.cell(top + 2, 3)
        lab.value = row_label
        lab.font = _font(WHITE, bold=True)
        lab.fill = _fill(NAVY)
        lab.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        for k, s in enumerate(range(-2, 3)):
            r = top + 2 + k
            ws.cell(r, 3).fill = _fill(NAVY)
            ws.cell(r, 3).border = Border(left=THIN, right=THIN, bottom=THIN if k == 4 else None)
            rc = ws.cell(r, 4)
            rc.value = "=" + row_val.format(s=s)
            rc.number_format = row_fmt
            rc.fill = _fill(GREY)
            rc.font = _font(bold=s == 0)
            rc.alignment = Alignment(horizontal="center")
            rc.border = Border(right=THIN, bottom=THIN if k == 4 else None)
            for j in range(7):
                cl = L(5 + j)
                w, t = f"{cl}${top + 1}", f"$D{r}"
                cell = ws.cell(r, 5 + j)
                cell.value = f"=IFERROR(({pv.format(w=w)}+{tv_f.format(w=w, t=t)}{bridge})/$G$10,0)"
                cell.number_format = PSH
                cell.font = _font(bold=(s == 0 and j == 3))
                if s == 0 and j == 3:
                    cell.fill = _fill(PBLUE)
                if k == 4:
                    cell.border = Border(bottom=THIN, right=THIN if j == 6 else None)
                elif j == 6:
                    cell.border = Border(right=THIN)
        # the inner 3 x 3 of the grid (WACC +/- 0.5%; growth +/- 0.5% or multiple +/- 1x): the football field's DCF bars
        inner[title] = f"{_q(ws.title)}$G${top + 3}:$I${top + 5}"
    return {"perp": inner["Implied Share Price - Perpetuity Growth Method"],
            "mult": inner["Implied Share Price - Multiples Method"], "tv_fcf": f"{_q(ws.title)}${LC}${UFCF}"}


def _check_colours(ws, ref):
    """Green when the cell says OK ("OK", "All OK"), red otherwise."""
    ok = f'ISNUMBER(SEARCH("OK",{ref.replace("$", "")}))'
    ws.conditional_formatting.add(ref, FormulaRule(formula=[ok], fill=_fill("C6EFCE"), font=Font(color="006100", bold=True)))
    ws.conditional_formatting.add(ref, FormulaRule(formula=[f"NOT({ok})"], fill=_fill("FFC7CE"),
                                                   font=Font(color="9C0006", bold=True)))


def _checks_sheet(ws, fin, nm, g: Grid, F0: int, LAST: int, dcf_refs: dict) -> str:
    """One place for the model's sanity checks. Returns the address of the overall result."""
    M_, D_ = _q(nm["model"]), _q(nm["dcf"])
    _title(ws, f"{fin['name']} - Model Checks", fin)
    _widths(ws, A=2.7, B=46.0, C=16.0, D=34.0, E=12.0)
    allr = lambda k: f"{M_}${L(g.c0)}${g.rows[k]}:${L(LAST)}${g.rows[k]}"  # noqa: E731
    fcr = lambda k: f"{M_}${L(F0)}${g.rows[k]}:${L(LAST)}${g.rows[k]}"  # noqa: E731
    checks = [  # label, value formula, format, test shown, pass condition on C
        ("Balance sheet balances (every year)", f"=MAX(MAX({allr('check')}),-MIN({allr('check')}))", NUM,
         "Largest |assets − liabilities − equity| < 0.5", "C{r}<0.5"),
        ("Cash stays positive (forecast)", f"=MIN({fcr('cash')})", NUM, "Lowest projected cash ≥ 0", "C{r}>=0"),
        ("Debt stays positive (forecast)", f"=MIN({fcr('ds_close')})", NUM, "Lowest closing debt ≥ 0", "C{r}>=0"),
        ("Terminal growth below WACC", f"={D_}$G$11-{D_}$G$12", P2, "WACC − terminal growth > 0", "C{r}>0"),
        ("Terminal-year free cash flow positive", f"={dcf_refs['tv_fcf']}", NUM, "Perpetuity method needs FCF > 0", "C{r}>0"),
        ("Implied share price positive", f"={D_}$G$27", PSH, "Selected method > 0", "C{r}>0"),
    ]
    _put(ws, "B5", "Overall:", bold=True)
    first, last = 8, 8 + len(checks) - 1
    _put(ws, "C5", f'=IF(COUNTIF(E{first}:E{last},"FLAG")=0,"All OK",COUNTIF(E{first}:E{last},"FLAG")&" FLAG(S)")',
         bold=True, align="center", border=Border(left=THIN, right=THIN, top=THIN, bottom=THIN))
    _check_colours(ws, "C5")
    _band(ws, 7, 2, 5, "Check", marker=True)
    for col, text in (("C", "Value"), ("D", "Test"), ("E", "Result")):
        ws[f"{col}7"].value = text
        ws[f"{col}7"].alignment = Alignment(horizontal="center" if col != "D" else "left")
    for n, (label, f, fmt, test, cond) in enumerate(checks):
        r = first + n
        _put(ws, f"B{r}", label)
        _put(ws, f"C{r}", f, fmt, color=GREEN, align="right")
        _put(ws, f"D{r}", test, italic=True)
        _put(ws, f"E{r}", f'=IF(ISNUMBER(C{r}),IF({cond.format(r=r)},"OK","FLAG"),"FLAG")', align="center", bold=True)
        _check_colours(ws, f"E{r}")
        for c in range(2, 6):
            ws.cell(r, c).border = Border(bottom=Side(style="hair"))
    _put(ws, f"B{last + 2}", "Every check is a live formula: change an assumption and the results update.", italic=True)
    return f"{_q(ws.title)}$C$5"


def _summary_sheet(ws, fin, nm, dcf_refs: dict, comps_refs: dict | None, overall: str):
    """Football field: the share price each method implies, as low-high ranges, with a floating bar chart."""
    D_ = _q(nm["dcf"])
    st = fin.get("street") or {}
    _title(ws, f"{fin['name']} - Valuation Summary", fin)
    _widths(ws, A=2.7, B=44.0, C=13.0, D=13.0, E=13.0, F=15.0, G=46.0)
    for k, (label, f, fmt) in enumerate((("Current Share Price:", f"={D_}$G$9", PSH),
                                         ("DCF Implied Share Price (Selected Method):", f"={D_}$G$27", PSH),
                                         ("Model Checks:", f"={overall}", None))):
        r = 5 + k
        _put(ws, f"B{r}", label, bold=True)
        _put(ws, f"C{r}", f, fmt, color=GREEN, bold=True, align="right")
    _check_colours(ws, "C7")

    rows = [  # label, low, high, basis, colour, inputs?
        ("DCF - Perpetuity Growth", f"=MIN({dcf_refs['perp']})", f"=MAX({dcf_refs['perp']})",
         "WACC ± 0.5%, terminal growth ± 0.5%", NAVY, False),
        ("DCF - Exit Multiple", f"=MIN({dcf_refs['mult']})", f"=MAX({dcf_refs['mult']})",
         "WACC ± 0.5%, exit multiple ± 1.0x", NAVY, False)]
    if comps_refs:
        cs, iv = comps_refs["sheet"], comps_refs["iv"]
        for col, name in (("S", "EV / EBITDA (LTM)"), ("T", "EV / EBITDA (NTM)"), ("U", "P / E (LTM)")):
            a, b = f"{cs}${col}${iv['25th Percentile']}", f"{cs}${col}${iv['75th Percentile']}"
            rows.append((f"Comps - {name}", f'=IF(COUNT({a},{b})=2,MIN({a},{b}),"NM")',
                         f'=IF(COUNT({a},{b})=2,MAX({a},{b}),"NM")', "Peer 25th to 75th percentile", "8EA9DB", False))
    if st.get("lo52") and st.get("hi52"):
        rows.append(("52-Week Trading Range", st["lo52"], st["hi52"], "Yahoo Finance", "A6A6A6", True))
    if st.get("tLow") and st.get("tHigh"):
        n = int(st.get("analysts") or 0)
        mean = f", mean {st['tMean']:,.2f}" if st.get("tMean") else ""
        rows.append(("Analyst Price Targets", st["tLow"], st["tHigh"],
                     f"Yahoo Finance{f', {n} analysts' if n else ''}{mean}", "A6A6A6", True))

    H0 = 9
    _band(ws, H0, 2, 7, "Implied Share Price by Method", marker=True)
    for col, text in (("C", "Low"), ("D", "High"), ("E", "Midpoint"), ("F", "Mid vs. Current"), ("G", "Basis")):
        ws[f"{col}{H0}"].value = text
        ws[f"{col}{H0}"].alignment = Alignment(horizontal="right" if col != "G" else "left")
    first = H0 + 1
    for n, (label, lo, hi, basis, _c, typed) in enumerate(rows):
        r = first + n
        _put(ws, f"B{r}", label)
        for col, v in (("C", lo), ("D", hi)):
            _put(ws, f"{col}{r}", v, PSH, color=BLUE if typed else GREEN, align="right")
        _put(ws, f"E{r}", f'=IFERROR(AVERAGE(C{r}:D{r}),"NM")', PSH, align="right")
        _put(ws, f"F{r}", f'=IFERROR(E{r}/$C$5-1,"NM")', PCT, align="right")
        _put(ws, f"G{r}", basis, italic=True)
        # chart data (hidden columns): where the bar starts and how long it is; #N/A leaves the bar out
        _put(ws, f"J{r}", f"=IF(ISNUMBER(C{r}),C{r},NA())", PSH)
        _put(ws, f"K{r}", f"=IF(AND(ISNUMBER(C{r}),ISNUMBER(D{r})),D{r}-C{r},NA())", PSH)
        for c in range(2, 8):
            ws.cell(r, c).border = Border(bottom=Side(style="hair"))
    last = first + len(rows) - 1
    ws.column_dimensions["J"].hidden = True
    ws.column_dimensions["K"].hidden = True
    _put(ws, f"B{last + 1}", "Blue = typed in at export (market data), green = linked to the model.", italic=True)

    ch = BarChart()
    ch.type, ch.grouping, ch.overlap, ch.gapWidth = "bar", "stacked", 100, 60
    ch.title = f"Football Field - Implied Share Price (Current {float(fin.get('price') or 0):,.2f})"
    ch.legend = None
    ch.visible_cells_only = False
    ch.add_data(Reference(ws, min_col=10, max_col=11, min_row=first, max_row=last), titles_from_data=False)
    ch.set_categories(Reference(ws, min_col=2, min_row=first, max_row=last))
    base, bar = ch.series
    base.graphicalProperties.noFill = True
    base.graphicalProperties.line.noFill = True
    bar.graphicalProperties.solidFill = NAVY
    bar.graphicalProperties.line.noFill = True
    for i, row in enumerate(rows):
        pt = DataPoint(idx=i)
        pt.graphicalProperties.solidFill = row[4]
        pt.graphicalProperties.line.noFill = True
        bar.dPt.append(pt)
    ch.x_axis.scaling.orientation = "maxMin"  # first method on top
    ch.x_axis.delete = False
    ch.y_axis.delete = False
    ch.y_axis.crosses = "max"  # with the categories reversed, this keeps the price axis under the bars
    ch.y_axis.numFmt = "#,##0"
    ch.y_axis.majorGridlines = None
    ch.height, ch.width = 2.2 + 1.1 * len(rows), 26
    ws.add_chart(ch, f"B{last + 3}")


def _wacc_sheet(ws, fin, a, nm):
    w = a["wacc"]
    D_ = _q(nm["dcf"])
    _title(ws, f"{fin['name']} - WACC Analysis", fin)
    _widths(ws, A=2.4, B=36.1, C=9.4, D=26, E=12.3, F=12.3, G=60)
    _band(ws, 5, 2, 7, "Discount Rate Calculations", marker=True)
    for col, text in (("D", "Source"), ("E", "Symbol"), ("F", "Value"), ("G", "Notes")):
        _put(ws, f"{col}6", text, bold=True, align="center" if col != "G" else "left",
             border=Border(top=THIN, bottom=THIN))
    for col in "BC":
        ws[f"{col}6"].border = Border(top=THIN, bottom=THIN)
    rows = [  # row, label, source, symbol, value, format, input?, note
        (7, "Risk-Free Rate:", "Bank of Canada" if "Canada" in str(w.get("rfSource")) else "FRED", "Rf", w.get("rf") or 0, P2, True, w.get("rfSource") or "10-year government bond yield"),
        (8, "Levered Beta:", "Yahoo Finance", "β", w.get("beta") or 1, "0.00", True, "5Y monthly vs. the index"),
        (9, "Equity Risk Premium:", "NYU Stern", "Rp", w.get("erp") or 0, P2, True, "Default: Damodaran implied ERP, Jan-2026"),
        (10, "Cost of Equity:", "", "Ke", "=F7+F8*F9", P2, False, "Rf + (Rp × β)"),
        (12, "Pre-Tax Cost of Debt:", "Model", "Kd", w.get("kdPre") or 0, P2, True, "Default: last year's interest expense ÷ debt"),
        (13, "Tax Rate:", "Model", "t", w.get("tax") or 0, P2, True, ""),
        (14, "After-Tax Cost of Debt:", "", "Kd × (1 – t)", "=F12*(1-F13)", P2, False, ""),
        (16, "Market Value of Equity ($ M):", "DCF", "E", f"={D_}G9*{D_}G10", NUM, False, "Price × diluted shares"),
        (17, "Debt incl. Leases ($ M):", "DCF", "D", f"={D_}G18+{D_}G19", NUM, False, ""),
        (18, "Debt Weight at Market:", "", "d%", "=IFERROR(F17/(F16+F17),0)", P2, False, ""),
        (19, "Target Debt Weight (Blank = Market):", "Input", "", w.get("wd"), P2, True, ""),
        (20, "Debt Weight Used:", "", "d%", '=IF(F19="",F18,F19)', P2, False, ""),
        (21, "Equity Weight Used:", "", "e%", "=1-F20", P2, False, ""),
        (23, "WACC:", "", "", "=F21*F10+F20*F14", P2, False, "Ke × e% + Kd × (1 – t) × d%"),
    ]
    for r, label, src, sym, v, fmt, is_input, note in rows:
        bold = r in (10, 23)
        _put(ws, f"B{r}", label, bold=bold)
        _put(ws, f"D{r}", src, color=BLUE if src else BLACK, align="center")
        _put(ws, f"E{r}", sym, bold=bold, align="center")
        if is_input:
            c = _inbox(ws[f"F{r}"])
            c.value = v
            c.number_format = fmt
            c.alignment = Alignment(horizontal="center")
        else:
            _put(ws, f"F{r}", v, fmt, color=GREEN if "!" in str(v) else BLACK, bold=bold, align="center")
        _put(ws, f"G{r}", note, bold=bold, indent=1)
    for c in "BCDEFG":
        ws[f"{c}23"].border = Border(top=THIN, bottom=THIN)
        ws[f"{c}23"].fill = _fill(GREY)


def _segments_sheet(ws, fin, sec):
    _title(ws, f"{fin['name']} - Segments (SEC EDGAR)", fin,
           " · Rows Can Overlap Within a Table (Parents and Their Parts); Use the Reported Total")
    years = sec["years"]
    last = 4 + len(years)
    _widths(ws, A=2.7, B=2.7, C=55.7, D=12.7)
    for i in range(len(years)):
        ws.column_dimensions[L(5 + i)].width = 13.7
    r = 5
    tables = [(f"Revenue by {k}:", v["rows"]) for k, v in (("Business Segment", sec["axes"].get("segment")),
                                                           ("Product / Service", sec["axes"].get("product")),
                                                           ("Geography", sec["axes"].get("geography"))) if v]
    if sec.get("segmentOI"):
        tables.append(("Operating Income by Segment:", sec["segmentOI"]))
    for title, rows in tables:
        _years_band(ws, r, title, [(5 + i, date.fromisoformat(y), FYF) for i, y in enumerate(years)], last)
        r += 1
        for row in rows:
            _put(ws, f"C{r}", row["label"], indent=1)
            _put(ws, f"D{r}", "$ M", italic=True, align="center")
            for i, y in enumerate(years):
                v = row["vals"].get(y)
                if v is not None:
                    _put(ws, f"{L(5 + i)}{r}", v, NUM, color=BLUE, align="right")
            r += 1
        r += 1
    _grey(ws, r, "Sources:", 2, last)
    for f in sec.get("filings", []):
        r += 1
        c = _put(ws, f"C{r}", f"{f['form']} for period ending {f['period']} (filed {f['filed']})", color=LINK)
        c.font = Font(name=FONT, size=11, color=LINK, underline="single")
        c.hyperlink = f["url"]


def _debt_sheet(ws, fin, sec) -> dict:
    """Writes the Debt sheet; returns {fiscal year: cell} for the principal due in each of the next five years."""
    dbt = sec["debt"]
    due = {}
    _title(ws, f"{fin['name']} - Debt Schedule", fin,
           f" · XBRL Company Facts (SEC EDGAR) for the Period Ending {sec['periodEnd']}")
    _widths(ws, A=2.7, B=2.7, C=55.7, D=12.7, E=15.7)
    _band(ws, 5, 2, 5, "Principal Maturities:", marker=True)
    c = ws["D5"]
    c.value = "Units:"
    c.font = _font(WHITE, bold=True, italic=True)
    c.alignment = Alignment(horizontal="center")
    end = date.fromisoformat(sec["periodEnd"])
    r = 7
    for k, n in (("y1", 1), ("y2", 2), ("y3", 3), ("y4", 4), ("y5", 5)):
        if k in dbt:
            _put(ws, f"C{r}", f"FY{end.year + n}:", indent=1)
            _put(ws, f"D{r}", "$ M", italic=True, align="center")
            _put(ws, f"E{r}", dbt[k], NUM, color=BLUE, align="right")
            due[end.year + n] = f"{_q(ws.title)}$E${r}"
            r += 1
    if "after" in dbt:
        _put(ws, f"C{r}", f"Thereafter (FY{end.year + 6}+):", indent=1)
        _put(ws, f"D{r}", "$ M", italic=True, align="center")
        _put(ws, f"E{r}", dbt["after"], NUM, color=BLUE, align="right")
        r += 1
    if r > 7:
        _put(ws, f"C{r}", "Total Principal:", bold=True, border=Border(top=THIN))
        _put(ws, f"D{r}", "$ M", bold=True, italic=True, align="center", border=Border(top=THIN))
        _put(ws, f"E{r}", f"=SUM(E7:E{r - 1})", TOT, bold=True, align="right", border=Border(top=THIN))
        r += 2
    _band(ws, r, 2, 5, "Debt & Leases (Carrying Value):", marker=True)
    r += 2
    for k, label in (("longTermDebt", "Long-Term Debt, Carrying Value (incl. Current):"), ("commercialPaper", "Commercial Paper:"),
                     ("shortTermBorrowings", "Short-Term Borrowings:"), ("financeLeases", "Finance Lease Liabilities:"),
                     ("operatingLeases", "Operating Lease Liabilities:")):
        if k in dbt:
            _put(ws, f"C{r}", label, indent=1)
            _put(ws, f"D{r}", "$ M", italic=True, align="center")
            _put(ws, f"E{r}", dbt[k], NUM, color=BLUE, align="right")
            r += 1
    ins = dbt.get("instruments") or []
    if ins:
        r += 1
        _band(ws, r, 2, 8, "Debt Instruments (as Tagged in the 10-K):", marker=True)
        r += 1
        _widths(ws, F=15.7, G=15.7, H=14.7)
        for col, text in (("D", "Coupon"), ("E", "Carrying ($ M)"), ("F", "Face ($ M)"), ("G", "Effective Rate"),
                          ("H", "Maturity")):
            _put(ws, f"{col}{r}", text, bold=True, align="right", border=Border(bottom=THIN))
        _put(ws, f"C{r}", "Note / Facility", bold=True, border=Border(bottom=THIN))
        top = r + 1
        for it in ins:
            r += 1
            _put(ws, f"C{r}", it.get("name") or it.get("member"), indent=1)
            for col, k, fmt in (("D", "coupon", P2), ("E", "carrying", NUM), ("F", "face", NUM), ("G", "effective", P2)):
                if it.get(k) is not None:
                    _put(ws, f"{col}{r}", it[k], fmt, color=BLUE, align="right")
            m = it.get("maturity")
            if m is not None:
                _put(ws, f"H{r}", date.fromisoformat(m) if isinstance(m, str) else m,
                     DATE if isinstance(m, str) else "0", color=BLUE, align="right")
        r += 1
        _put(ws, f"C{r}", "Total / Weighted-Average Coupon:", bold=True, border=Border(top=THIN))
        _put(ws, f"D{r}", f'=IFERROR(SUMPRODUCT(D{top}:D{r - 1},E{top}:E{r - 1})/SUMIF(D{top}:D{r - 1},"<>",E{top}:E{r - 1}),0)',
             P2, bold=True, align="right", border=Border(top=THIN))
        for col in "EF":
            _put(ws, f"{col}{r}", f"=SUM({col}{top}:{col}{r - 1})", TOT, bold=True, align="right", border=Border(top=THIN))
        for col in "GH":
            ws[f"{col}{r}"].border = Border(top=THIN)
        r += 1
        _put(ws, f"C{r}", "Only what the company tags one by one: some filers tag every note, others groups by currency or "
                          "issue, so the total can differ from the carrying value above. Weighted by carrying value.",
             italic=True)
        r += 1
    r += 1
    _put(ws, f"C{r}", "The model's debt schedule repays these maturities each year and adds the New Debt Issuance driver "
                      "(by default the maturities are refinanced). Maturities are principal, so they can differ from the "
                      "carrying value on the balance sheet.", italic=True)
    return due


def _cover(ws, fin, sec, a, wb, nm, overall=None):
    _widths(ws, A=10.7, B=11.4, C=57.4, D=11.4, I=24.0, J=16.9)
    for r in range(1, 12):
        ws.row_dimensions[r].height = 19.5
    for r in range(12, 16):
        ws.row_dimensions[r].height = 24.0
    for r in range(1, 60):  # Avenir 10 throughout, like the source cover
        for c in range(1, 12):
            ws.cell(r, c).font = _font(size=10)
    _put(ws, "C12", fin["name"], bold=True, size=20)
    _put(ws, "C13", f"{fin['symbol']} - Operating Model & DCF Valuation", bold=True, italic=True, size=14)
    _put(ws, "I13", "Details", bold=True, italic=True, size=14)
    c = _put(ws, "C14", "Content", bold=True, size=10)
    c.font = _font(bold=True, size=10, underline="single")
    for r in range(12, 17):
        ws[f"A{r}"].fill = _fill(NAVY)

    def sheet_link(r, name, desc):
        cell = ws[f"C{r}"]
        cell.value = f"{name}: {desc}"
        cell.font = _font(size=10)
        cell.hyperlink = f"#'{name}'!A1"

    r = 15
    _put(ws, f"C{r}", "Financial Statements", bold=True, size=10)
    entries = [(nm["model"], "Three-Statement Operating Model")]
    if nm["build"] in wb.sheetnames:
        entries.append((nm["build"], "Revenue Build by Segment / Product"))
    entries += [(nm["IS"], "Income Statement as Reported"), (nm["BS"], "Balance Sheet as Reported"),
                (nm["CF"], "Cash Flow Statement as Reported")]
    if nm["seg"] in wb.sheetnames:
        entries.append((nm["seg"], "Segment Data from 10-K Filings"))
    if nm["debt"] in wb.sheetnames:
        entries.append((nm["debt"], "Debt Maturities & Leases"))
    for name, desc in entries:
        r += 1
        ws[f"A{r}"].fill = _fill(NAVY)
        sheet_link(r, name, desc)
    for _ in range(3):
        r += 1
        ws[f"A{r}"].fill = _fill(NAVY)
    _put(ws, f"C{r}", "Valuation", bold=True, size=10)
    val_sheets = [(nm["summary"], "Valuation Summary (Football Field)"), (nm["checks"], "Model Checks"),
                  (nm["dcf"], "Discounted Cash Flow Analysis"), (nm["wacc"], "Weighted Average Cost of Capital")]
    if nm["comps"] in wb.sheetnames:
        val_sheets.append((nm["comps"], "Comparable Companies Analysis"))
    for name, desc in val_sheets:
        r += 1
        ws[f"A{r}"].fill = _fill(NAVY)
        sheet_link(r, name, desc)

    # details (right)
    ccy = fin.get("financialCurrency") or ""
    details = [("Built:", date.today().isoformat()), ("Exchange:", fin.get("exchange") or ""),
               ("Sector:", fin.get("sector") or ""), ("Industry:", fin.get("industry") or ""),
               ("Reporting Currency:", ccy), ("Trading Currency:", fin.get("currency") or ""),
               ("Statements:", "Yahoo Finance"),
               ("Segments & Debt:", f"SEC EDGAR (CIK {sec['cik']})" if sec.get("available") else "Not available"),
               ("Risk-Free Rate:", a["wacc"].get("rfSource") or "")]
    rr = 14
    for k, v in details:
        _put(ws, f"I{rr}", k, bold=True, size=10)
        _put(ws, f"J{rr}", v, size=10)
        rr += 1
    rr += 1
    c = _put(ws, f"I{rr}", "Colors", bold=True, size=14)
    c.font = _font(bold=True, size=14, underline="single")
    for text, color in (("Hard Code", BLUE), ("Formula", BLACK), ("Linked to Another Sheet", GREEN)):
        rr += 1
        _put(ws, f"I{rr}", text, color=color, size=10)
    rr += 1
    c = _put(ws, f"I{rr}", "Input", color=BLUE, size=10)
    _inbox(c)
    c.font = _font(BLUE, size=10)

    if overall:
        rr += 2
        _put(ws, f"I{rr}", "Model Checks:", bold=True, size=10)
        _put(ws, f"J{rr}", f"={overall}", size=10, bold=True)
        _check_colours(ws, f"J{rr}")
    r = max(r, rr) + 3
    _put(ws, f"C{r}", "How the Model Works", bold=True, size=10).font = _font(bold=True, size=10, underline="single")
    notes = [
        "Revenue grows at the growth driver, or is built from the segment / product lines on the revenue build sheet.",
        "Costs, working capital, capex and D&A are % of revenue (inventory and payables % of cost of revenue).",
        "History: 'other' lines are plugs so every subtotal ties to the reported totals and the balance sheet balances.",
        "Forecast: cash is the balancing item from the projected cash flow; PP&E = prior + capex − D&A.",
        "Debt follows the debt schedule (opening − 10-K maturities + new issuance); interest is charged on average debt.",
        "Interest income uses beginning-of-year cash, so there is no circular reference.",
        "Equity rolls forward with net income + SBC − dividends − buybacks; share count is held flat.",
        "Unlevered FCF = EBIT × (1 − tax) + D&A − capex + change in working capital (cash effect). SBC is not added back.",
        "Banks and insurers don't fit a free-cash-flow DCF; use the statements for those.",
    ]
    for n in notes:
        r += 1
        _put(ws, f"C{r}", n, size=10)


# comps sheet columns: (column, header, key, kind) — kind: txt, px, m ($M input), f (formula) or mult
COMPS_COLS = [
    ("B", "Company", "name", "txt"), ("C", "Ticker", "symbol", "txt"), ("D", "Ccy", "currency", "txt"),
    ("E", "Share Price", "price", "px"), ("F", "Shares Out (M)", "shares", "m"), ("G", "Market Cap", None, "f"),
    ("H", "Total Debt", "debt", "m"), ("I", "Cash", "cash", "m"), ("J", "Enterprise Value", None, "f"),
    ("K", "LTM", "revenue", "m"), ("L", "NTM", "revenueNtm", "m"), ("M", "LTM", "ebitda", "m"),
    ("N", "NTM*", None, "f"), ("O", "LTM", "netIncome", "m"), ("P", "NTM", "netIncomeNtm", "m"),
]
# multiple column: (numerator column, denominator column, cap)
COMPS_MULTS = {"Q": ("J", "K", 40), "R": ("J", "L", 40), "S": ("J", "M", 90), "T": ("J", "N", 90),
               "U": ("G", "O", 100), "V": ("G", "P", 100)}
COMPS_STATS = [("Minimum", "MIN({r})"), ("25th Percentile", "QUARTILE({r},1)"), ("Mean", "AVERAGE({r})"),
               ("Median", "MEDIAN({r})"), ("75th Percentile", "QUARTILE({r},3)"), ("Maximum", "MAX({r})")]


def _comps_sheet(ws, fin: dict, comps: dict) -> dict:
    """Peer comps in the layout of the user's own comps (Lockheed Martin example), LTM and NTM side by side.

    Inputs are blue; market cap, EV, NTM EBITDA (NTM revenue x LTM EBITDA margin) and every multiple are formulas.
    A multiple is "NM" when its denominator isn't positive or it's out of range (dcf._multiple uses the same rule),
    and NM cells drop out of the stats. Returns the absolute addresses of the peer median EV / EBITDA (LTM, NTM)
    that the DCF sheet's exit multiple links to."""
    target, peers = comps["target"], comps["peers"]
    ccy = comps.get("currency") or fin.get("currency") or "USD"
    me = _q(ws.title)
    _title(ws, f"{fin['name']} - Comparable Companies Analysis", fin,
           f" · Peers: {target.get('industry') or target.get('sector') or 'industry'} · Figures in each row's trading currency")
    _widths(ws, A=2.7, B=30.0, C=10.0, D=6.5, E=12.0, F=13.0, G=13.5, H=12.0, I=11.0, J=15.0,
            K=11.5, L=11.5, M=11.5, N=11.5, O=11.5, P=11.5, Q=10.0, R=10.0, S=10.0, T=10.0, U=10.0, V=10.0)
    last_col = 22  # V

    # ---- header: band, group headers, LTM / NTM row
    _band(ws, 5, 2, last_col, "Comparable Companies Analysis", bottom=False, marker=True)
    for c1, c2, text in ((11, 16, f"Financials ({ccy} $M)"), (17, 22, "Multiples")):
        for c in range(c1, c2 + 1):
            ws.cell(5, c).alignment = Alignment(horizontal="centerContinuous")
        ws.cell(5, c1).value = text
    _band(ws, 6, 2, last_col, bottom=False)
    _band(ws, 7, 2, last_col)
    for col, head, _key, _kind in COMPS_COLS[:10]:
        ws[f"{col}6"].value = head
        ws[f"{col}6"].alignment = Alignment(horizontal="left" if col in "BC" else "right")
    for c1, text in ((11, "Revenue"), (13, "EBITDA"), (15, "Net Income"), (17, "EV / Revenue"), (19, "EV / EBITDA"),
                     (21, "P / E")):
        for c in (c1, c1 + 1):
            ws.cell(6, c).alignment = Alignment(horizontal="centerContinuous")
        ws.cell(6, c1).value = text
    for col, head, _key, _kind in COMPS_COLS[10:]:
        ws[f"{col}7"].value = head
        ws[f"{col}7"].alignment = Alignment(horizontal="right")
    for col in COMPS_MULTS:
        ws[f"{col}7"].value = "LTM" if col in "QSU" else "NTM"
        ws[f"{col}7"].alignment = Alignment(horizontal="right")

    def put_row(r: int, co: dict, bold: bool = False, fill=None):
        for col, _head, key, kind in COMPS_COLS:
            ref = f"{col}{r}"
            if kind == "txt":
                _put(ws, ref, co.get(key) or "", bold=bold, fill=fill, align="left" if col in "BC" else "center")
            elif kind in ("px", "m"):
                v = co.get(key)
                if v is None:
                    _put(ws, ref, "NM", color=BLUE, bold=bold, fill=fill, align="right")
                else:
                    _put(ws, ref, v if kind == "px" else v / 1e6, PSH if kind == "px" else NUM, color=BLUE,
                         bold=bold, fill=fill, align="right")
        _put(ws, f"G{r}", f"=E{r}*F{r}", NUM, bold=bold, fill=fill, align="right")
        _put(ws, f"J{r}", f'=IF(AND(ISNUMBER(G{r}),ISNUMBER(H{r}),ISNUMBER(I{r})),G{r}+H{r}-I{r},"NM")', NUM, bold=bold,
             fill=fill, align="right")
        _put(ws, f"N{r}", f'=IF(AND(ISNUMBER(L{r}),ISNUMBER(M{r}),ISNUMBER(K{r}),N(K{r})>0),L{r}*M{r}/K{r},"NM")',
             NUM, bold=bold, fill=fill, align="right")
        for col, (num, den, cap) in COMPS_MULTS.items():
            q = f"{num}{r}/{den}{r}"
            # nested IFs: Excel's AND() evaluates every argument, so the division must sit behind the checks
            _put(ws, f"{col}{r}", f'=IF(AND(ISNUMBER({num}{r}),N({den}{r})>0),IF(AND({q}>0,{q}<={cap}),{q},"NM"),"NM")',
                 MULT, bold=bold, fill=fill, align="right")

    r0 = 8
    for i, p in enumerate(peers):
        put_row(r0 + i, p)
    r_last = r0 + len(peers) - 1

    # ---- peer stats (target excluded)
    rs = r_last + 2
    stat_rows = {}
    for i, (label, fn) in enumerate(COMPS_STATS):
        r = rs + i
        stat_rows[label] = r
        last = i == len(COMPS_STATS) - 1
        _put(ws, f"B{r}", label, bold=True, border=Border(bottom=THIN) if last else None)
        for c in range(3, last_col + 1):
            if last:
                ws.cell(r, c).border = Border(bottom=THIN)
        for col in COMPS_MULTS:
            rng = f"{col}{r0}:{col}{r_last}"
            _put(ws, f"{col}{r}", f'=IF(COUNT({rng})=0,"NM",{fn.format(r=rng)})', MULT, align="right",
                 border=Border(bottom=THIN) if last else None)
    r_med = stat_rows["Median"]

    # ---- target
    r_t = rs + len(COMPS_STATS) + 1
    put_row(r_t, target, bold=True, fill=PBLUE)

    # ---- implied valuation: the target's share price at each peer stat
    r_iv = r_t + 2
    _band(ws, r_iv, 2, last_col, "Implied Valuation", marker=True)
    for col in COMPS_MULTS:
        ws[f"{col}{r_iv}"].value = ws[f"{col}7"].value
        ws[f"{col}{r_iv}"].alignment = Alignment(horizontal="right")
    ws[f"J{r_iv}"].value = "Implied share price"
    ws[f"J{r_iv}"].alignment = Alignment(horizontal="right")
    for i, (label, _fn) in enumerate(COMPS_STATS):
        r = r_iv + 1 + i
        last = i == len(COMPS_STATS) - 1
        _put(ws, f"B{r}", label, bold=True, border=Border(bottom=THIN) if last else None)
        for c in range(3, last_col + 1):
            if last:
                ws.cell(r, c).border = Border(bottom=THIN)
        sr = stat_rows[label]
        for col, (num, den, _cap) in COMPS_MULTS.items():
            m, base = f"{col}{sr}", f"{den}{r_t}"
            if num == "J":  # EV multiple: EV less net debt, per share
                eq = f"({m}*{base}-($H${r_t}-$I${r_t}))"
            else:          # P / E: equity value directly
                eq = f"({m}*{base})"
            ok = f"ISNUMBER({m}),N({base})>0,N($F${r_t})>0" + (f",ISNUMBER($H${r_t}),ISNUMBER($I${r_t})" if num == "J" else "")
            f = f'=IF(AND({ok}),IF({eq}>0,{eq}/$F${r_t},"NM"),"NM")'
            _put(ws, f"{col}{r}", f, PSH, align="right", border=Border(bottom=THIN) if last else None)

    # ---- implied share price box (LTM net income x peer median P / E), as in the user's example
    rb = r_iv + len(COMPS_STATS) + 3
    box = [
        ("Implied Share Price", None, None, None),
        ("Net Income (LTM)", f"=O{r_t}", NUM, GREEN),
        ("Median P / E Multiple of Peers (LTM)", f"=U{r_med}", MULT, GREEN),
        ("Implied Equity Value", f'=IFERROR(E{rb + 1}*E{rb + 2},"NM")', NUM, BLACK),
        ("Shares Outstanding (Fully Diluted)", f"=F{r_t}", NUM, GREEN),
        ("Implied Share Price", f'=IFERROR(E{rb + 3}/E{rb + 4},"NM")', PSH, BLACK),
        ("Current Share Price", f"=E{r_t}", PSH, GREEN),
        ("Implied Upside", f'=IFERROR(E{rb + 5}/E{rb + 6}-1,"NM")', PCT, BLACK),
    ]
    for i, (label, f, fmt, color) in enumerate(box):
        r = rb + i
        head = i == 0
        for c in range(2, 6):
            cell = ws.cell(r, c)
            cell.border = Border(left=THIN if c == 2 else None, right=THIN if c == 5 else None,
                                 top=THIN, bottom=THIN if i == len(box) - 1 else None)
            if head:
                cell.fill = _fill(NAVY)
        _put(ws, f"B{r}", label, color=WHITE if head else BLACK, bold=head or label in ("Implied Share Price",
                                                                                       "Implied Upside"),
             fill=NAVY if head else None)
        ws[f"B{r}"].border = Border(left=THIN, top=THIN, bottom=THIN if i == len(box) - 1 else None)
        if f:
            _put(ws, f"E{r}", f, fmt, color=color, align="right", bold=label in ("Implied Share Price", "Implied Upside"),
                 border=Border(right=THIN, top=THIN, bottom=THIN if i == len(box) - 1 else None))

    note = rb + len(box) + 1
    _put(ws, f"B{note}", "NTM = consensus for this fiscal year and next, blended by how much of this year is left "
                          "(Yahoo Finance). NTM* EBITDA is derived: NTM revenue × LTM EBITDA margin.", italic=True)
    _put(ws, f"B{note + 1}", "NM = not meaningful (denominator ≤ 0, negative, or above 40x revenue / 90x EBITDA / "
                              "100x earnings); excluded from the statistics.", italic=True)
    _put(ws, f"B{note + 2}", "Blue = data input, black = formula, green = link. Market cap = price × diluted shares; "
                              "EV = market cap + total debt − cash.", italic=True)
    return {"ltm": f"{me}$S${r_med}", "ntm": f"{me}$T${r_med}", "sheet": me,
            "iv": {k: r_iv + 1 + i for i, (k, _f) in enumerate(COMPS_STATS)}}
