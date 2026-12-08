"""One-slide equity tear sheet: gather quote/comps/valuation data, draft an editable bull/bear thesis with Gemini,
and export a 16:9 PowerPoint slide (navy 2D5FA2 bands, Avenir Next LT Pro) or PDF via headless Edge.
"""
from __future__ import annotations

import html
import io
import json
import math
from datetime import datetime
from pathlib import Path

import yfinance as yf
from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

import chat
import dcf
import sec_filings

NAVY_HEX = "2D5FA2"
FONT_NAME = "Avenir Next LT Pro"

THESIS_SCHEMA = {
    "type": "object",
    "properties": {
        "bull": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 4},
        "bear": {"type": "array", "items": {"type": "string"}, "minItems": 3, "maxItems": 4},
    },
    "required": ["bull", "bear"],
}


def _f(v):
    try:
        x = float(v)
        return x if math.isfinite(x) else None
    except (TypeError, ValueError):
        return None


def _fmt_money(v: float | None, ccy: str = "$") -> str:
    if v is None:
        return "—"
    a = abs(v)
    sign = "-" if v < 0 else ""
    if a >= 1e12:
        return f"{sign}{ccy}{a / 1e12:.2f}T"
    if a >= 1e9:
        return f"{sign}{ccy}{a / 1e9:.1f}B"
    if a >= 1e6:
        return f"{sign}{ccy}{a / 1e6:.1f}M"
    return f"{sign}{ccy}{a:,.2f}"


def _fmt_mult(v: float | None) -> str:
    return f"{v:.1f}x" if v is not None else "—"


def _fmt_pct(v: float | None) -> str:
    return f"{v:+.1f}%" if v is not None else "—"


def _saved_dcf_price(sym: str) -> float | None:
    """Check if the user has a saved DCF valuation for this ticker (stored under cache/ or dcf_saved.json)."""
    import cache
    p = cache.DIR / f"dcf-val-{sym}.json"
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return _f((d.get("v") or d).get("impliedPrice"))
    except (OSError, ValueError, AttributeError):
        return None


def gather(sym: str) -> dict:
    sym = dcf._sym(sym)
    t = yf.Ticker(sym)
    info = t.info or {}
    price = _f(info.get("currentPrice") or info.get("regularMarketPrice"))
    prev = _f(info.get("previousClose"))
    chg_pct = ((price / prev - 1) * 100) if price and prev else _f(info.get("regularMarketChangePercent"))
    ccy = info.get("currency") or "USD"

    hist = t.history(period="1y", interval="1d")
    chart_x, chart_y = [], []
    if hist is not None and not hist.empty and "Close" in hist:
        s = hist["Close"].dropna()
        chart_x = [idx.strftime("%Y-%m-%d") for idx in s.index]
        chart_y = [round(float(v), 2) for v in s.tolist()]

    try:
        comps_data = dcf.comps(sym)
    except Exception:
        comps_data = {"available": False}

    target = comps_data.get("target") or {} if comps_data.get("available") else {}
    median = comps_data.get("median") or {} if comps_data.get("available") else {}
    grid = comps_data.get("impliedGrid") or {} if comps_data.get("available") else {}

    w52_lo = _f(info.get("fiftyTwoWeekLow"))
    w52_hi = _f(info.get("fiftyTwoWeekHigh"))
    tgt_lo = _f(info.get("targetLowPrice"))
    tgt_mean = _f(info.get("targetMeanPrice"))
    tgt_hi = _f(info.get("targetHighPrice"))

    ev_grid = grid.get("evEbitda") or {}
    pe_grid = grid.get("pe") or {}
    comps_lo = _f(ev_grid.get("p25") or pe_grid.get("p25"))
    comps_mid = _f(ev_grid.get("median") or pe_grid.get("median"))
    comps_hi = _f(ev_grid.get("p75") or pe_grid.get("p75"))
    dcf_price = _saved_dcf_price(sym)

    ranges = []
    if w52_lo and w52_hi:
        ranges.append({"label": "52-Week Range", "low": w52_lo, "mid": price, "high": w52_hi})
    if tgt_lo and tgt_hi:
        ranges.append({"label": "Analyst Targets", "low": tgt_lo, "mid": tgt_mean, "high": tgt_hi})
    if comps_lo and comps_hi:
        ranges.append({"label": "Comps (25th–75th)", "low": comps_lo, "mid": comps_mid, "high": comps_hi})
    if dcf_price:
        ranges.append({"label": "Saved DCF", "low": dcf_price * 0.9, "mid": dcf_price, "high": dcf_price * 1.1})

    return {
        "symbol": sym,
        "name": info.get("longName") or info.get("shortName") or sym,
        "sector": info.get("sector") or "",
        "industry": info.get("industry") or "",
        "currency": ccy,
        "price": price,
        "chgPct": chg_pct,
        "marketCap": _f(info.get("marketCap")),
        "ev": _f(info.get("enterpriseValue")),
        "peLtm": _f(target.get("pe") or info.get("trailingPE")),
        "peNtm": _f(target.get("peNtm") or info.get("forwardPE")),
        "evEbitdaLtm": _f(target.get("evEbitda") or info.get("enterpriseToEbitda")),
        "evEbitdaNtm": _f(target.get("evEbitdaNtm")),
        "revGrowth": _f(target.get("revGrowth") or (info.get("revenueGrowth") * 100 if _f(info.get("revenueGrowth")) is not None else None)),
        "ebitdaMargin": _f(target.get("ebitdaMargin") or (info.get("ebitdaMargins") * 100 if _f(info.get("ebitdaMargins")) is not None else None)),
        "w52Low": w52_lo,
        "w52High": w52_hi,
        "targetMean": tgt_mean,
        "peerMedian": {
            "pe": _f(median.get("pe")),
            "peNtm": _f(median.get("peNtm")),
            "evEbitda": _f(median.get("evEbitda")),
            "evEbitdaNtm": _f(median.get("evEbitdaNtm")),
            "revGrowth": _f(median.get("revGrowth")),
            "ebitdaMargin": _f(median.get("ebitdaMargin")),
        },
        "ranges": ranges,
        "chart": {"x": chart_x, "y": chart_y},
        "summary": (info.get("longBusinessSummary") or "")[:900],
        "asOf": datetime.now().strftime("%Y-%m-%d"),
    }


def draft_thesis(sym: str, data: dict) -> dict:
    api_key = chat._key("GEMINI_API_KEY")
    if not api_key:
        raise HTTPException(503, "GEMINI_API_KEY is not configured")
    pm = data.get("peerMedian") or {}
    prompt = (
        f"Company: {data['symbol']} ({data['name']})\n"
        f"Sector/Industry: {data['sector']} / {data['industry']}\n"
        f"Price: {data['price']} {data['currency']} (52W: {data['w52Low']}–{data['w52High']}, Target mean: {data['targetMean']})\n"
        f"Market Cap: {_fmt_money(data['marketCap'])}, EV: {_fmt_money(data['ev'])}\n"
        f"Multiples (Company vs Peer Median): P/E LTM {_fmt_mult(data['peLtm'])} vs {_fmt_mult(pm.get('pe'))}, "
        f"P/E NTM {_fmt_mult(data['peNtm'])} vs {_fmt_mult(pm.get('peNtm'))}, "
        f"EV/EBITDA LTM {_fmt_mult(data['evEbitdaLtm'])} vs {_fmt_mult(pm.get('evEbitda'))}, "
        f"EV/EBITDA NTM {_fmt_mult(data['evEbitdaNtm'])} vs {_fmt_mult(pm.get('evEbitdaNtm'))}\n"
        f"Rev Growth: {_fmt_pct(data['revGrowth'])} (peers {_fmt_pct(pm.get('revGrowth'))}), "
        f"EBITDA Margin: {_fmt_pct(data['ebitdaMargin'])} (peers {_fmt_pct(pm.get('ebitdaMargin'))})\n"
        f"Business: {data.get('summary', '')}\n\n"
        "Write 3 concise, specific bull points and 3 concise, specific bear points (each <= 140 chars) for an institutional one-slide tear sheet."
    )
    sys_prompt = "You are an equity research analyst. Return only JSON matching the schema with concrete, balanced bull and bear bullets."
    parsed, _ = chat._call_gemini_json(api_key, prompt, sys_prompt, schema=THESIS_SCHEMA, what="tear sheet thesis")
    return {
        "bull": [str(x).strip() for x in (parsed.get("bull") or []) if str(x).strip()][:4],
        "bear": [str(x).strip() for x in (parsed.get("bear") or []) if str(x).strip()][:4],
    }


def _set_font(run, size: int, bold: bool = False, color=None):
    from pptx.util import Pt
    run.font.name = FONT_NAME
    run.font.size = Pt(size)
    run.font.bold = bold
    if color is not None:
        run.font.color.rgb = color


def build_pptx(data: dict, bull: list[str], bear: list[str]) -> bytes:
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.dml.color import RGBColor
    from pptx.enum.chart import XL_CHART_TYPE
    from pptx.enum.shapes import MSO_SHAPE
    from pptx.util import Inches, Pt

    navy = RGBColor(0x2D, 0x5F, 0xA2)
    dark = RGBColor(0x1D, 0x1D, 0x1F)
    muted = RGBColor(0x5E, 0x64, 0x70)
    white = RGBColor(0xFF, 0xFF, 0xFF)
    light_bg = RGBColor(0xF5, 0xF7, 0xFA)
    up_clr = RGBColor(0x1F, 0x9D, 0x55)
    dn_clr = RGBColor(0xE0, 0x36, 0x2C)

    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    slide = prs.slides.add_slide(prs.slide_layouts[6])  # blank

    # Header navy band
    hdr = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0), Inches(0), Inches(13.333), Inches(0.85))
    hdr.fill.solid()
    hdr.fill.fore_color.rgb = navy
    hdr.line.fill.background()

    tb = slide.shapes.add_textbox(Inches(0.45), Inches(0.1), Inches(8.8), Inches(0.68))
    tf = tb.text_frame
    tf.word_wrap = True
    p0 = tf.paragraphs[0]
    r0 = p0.add_run()
    r0.text = f"{data['symbol']}  —  {data['name']}"
    _set_font(r0, 22, bold=True, color=white)
    p1 = tf.add_paragraph()
    r1 = p1.add_run()
    r1.text = f"{data.get('sector') or 'Equity'} · {data.get('industry') or ''} · As of {data.get('asOf', '')}"
    _set_font(r1, 11, color=white)

    # Price callout on header right
    ptb = slide.shapes.add_textbox(Inches(9.4), Inches(0.12), Inches(3.5), Inches(0.64))
    ptf = ptb.text_frame
    pp0 = ptf.paragraphs[0]
    pp0.alignment = 2  # right
    pr0 = pp0.add_run()
    price_str = f"{data['price']:.2f} {data['currency']}" if data.get("price") is not None else "—"
    chg_str = f"  ({data['chgPct']:+.2f}%)" if data.get("chgPct") is not None else ""
    pr0.text = f"{price_str}{chg_str}"
    _set_font(pr0, 18, bold=True, color=white)

    # Left column: 1Y Price Chart
    cx, cy = (data.get("chart") or {}).get("x") or [], (data.get("chart") or {}).get("y") or []
    if cx and cy:
        step = max(1, len(cx) // 60)
        cd = CategoryChartData()
        cd.categories = cx[::step]
        cd.add_series(data["symbol"], cy[::step])
        ch_shape = slide.shapes.add_chart(XL_CHART_TYPE.LINE, Inches(0.45), Inches(1.05), Inches(6.15), Inches(2.65), cd)
        ch = ch_shape.chart
        ch.has_legend = False
        ch.has_title = True
        ch.chart_title.text_frame.text = "1-Year Price Performance"
        _set_font(ch.chart_title.text_frame.paragraphs[0].runs[0], 11, bold=True, color=navy)
        ch.font.name = FONT_NAME
        ch.font.size = Pt(9)
        ch.plots[0].series[0].format.line.color.rgb = navy
    else:
        ph = slide.shapes.add_textbox(Inches(0.45), Inches(1.05), Inches(6.15), Inches(2.65))
        r = ph.text_frame.paragraphs[0].add_run()
        r.text = "Price history unavailable"
        _set_font(r, 11, color=muted)

    # Left middle: Key Stats & Comps Strip table
    pm = data.get("peerMedian") or {}
    tbl_shape = slide.shapes.add_table(7, 4, Inches(0.45), Inches(3.85), Inches(6.15), Inches(3.15))
    tbl = tbl_shape.table
    tbl.columns[0].width = Inches(1.75)
    tbl.columns[1].width = Inches(1.35)
    tbl.columns[2].width = Inches(1.65)
    tbl.columns[3].width = Inches(1.40)

    grid_rows = [
        ("Key Metric", data["symbol"], "Comps Metric", "Company / Peer"),
        ("Market Cap", _fmt_money(data.get("marketCap")), "EV / EBITDA (LTM)", f"{_fmt_mult(data.get('evEbitdaLtm'))} / {_fmt_mult(pm.get('evEbitda'))}"),
        ("Enterprise Value", _fmt_money(data.get("ev")), "EV / EBITDA (NTM)", f"{_fmt_mult(data.get('evEbitdaNtm'))} / {_fmt_mult(pm.get('evEbitdaNtm'))}"),
        ("52-Week Low", f"{data['w52Low']:.2f}" if data.get("w52Low") else "—", "P / E (LTM)", f"{_fmt_mult(data.get('peLtm'))} / {_fmt_mult(pm.get('pe'))}"),
        ("52-Week High", f"{data['w52High']:.2f}" if data.get("w52High") else "—", "P / E (NTM)", f"{_fmt_mult(data.get('peNtm'))} / {_fmt_mult(pm.get('peNtm'))}"),
        ("Analyst Target", f"{data['targetMean']:.2f}" if data.get("targetMean") else "—", "Rev Growth", f"{_fmt_pct(data.get('revGrowth'))} / {_fmt_pct(pm.get('revGrowth'))}"),
        ("EBITDA Margin", _fmt_pct(data.get("ebitdaMargin")), "Peer Margin", _fmt_pct(pm.get("ebitdaMargin"))),
    ]
    for r_idx, row_vals in enumerate(grid_rows):
        for c_idx, val in enumerate(row_vals):
            cell = tbl.cell(r_idx, c_idx)
            cell.fill.solid()
            cell.fill.fore_color.rgb = navy if r_idx == 0 else (light_bg if r_idx % 2 == 1 else white)
            p = cell.text_frame.paragraphs[0]
            run = p.add_run()
            run.text = str(val)
            _set_font(run, 10, bold=(r_idx == 0 or c_idx in (0, 2)), color=white if r_idx == 0 else dark)

    # Right top: Valuation Range summary table
    ranges = data.get("ranges") or []
    val_hdr = slide.shapes.add_textbox(Inches(6.85), Inches(1.02), Inches(6.05), Inches(0.32))
    vh_r = val_hdr.text_frame.paragraphs[0].add_run()
    vh_r.text = "VALUATION RANGE"
    _set_font(vh_r, 11, bold=True, color=navy)

    rt_rows = max(2, len(ranges) + 1)
    rt_shape = slide.shapes.add_table(rt_rows, 4, Inches(6.85), Inches(1.36), Inches(6.05), Inches(1.65))
    rt = rt_shape.table
    rt.columns[0].width = Inches(2.25)
    rt.columns[1].width = Inches(1.25)
    rt.columns[2].width = Inches(1.30)
    rt.columns[3].width = Inches(1.25)
    v_headers = ["Methodology", "Low", "Mid / Mean", "High"]
    for c_idx, htxt in enumerate(v_headers):
        cell = rt.cell(0, c_idx)
        cell.fill.solid()
        cell.fill.fore_color.rgb = navy
        r = cell.text_frame.paragraphs[0].add_run()
        r.text = htxt
        _set_font(r, 10, bold=True, color=white)
    if ranges:
        for i, rg in enumerate(ranges, start=1):
            vals = [rg["label"], f"{rg['low']:.2f}", f"{rg['mid']:.2f}" if rg.get("mid") else "—", f"{rg['high']:.2f}"]
            for c_idx, val in enumerate(vals):
                cell = rt.cell(i, c_idx)
                cell.fill.solid()
                cell.fill.fore_color.rgb = light_bg if i % 2 == 1 else white
                r = cell.text_frame.paragraphs[0].add_run()
                r.text = val
                _set_font(r, 10, bold=(c_idx == 0), color=dark)
    else:
        cell = rt.cell(1, 0)
        r = cell.text_frame.paragraphs[0].add_run()
        r.text = "No range data"
        _set_font(r, 10, color=muted)

    # Right bottom: Editable Bull & Bear Thesis text frames
    def _thesis_box(top_in: float, title: str, title_clr, items: list[str]):
        box = slide.shapes.add_shape(MSO_SHAPE.ROUNDED_RECTANGLE, Inches(6.85), Inches(top_in), Inches(6.05), Inches(1.85))
        box.fill.solid()
        box.fill.fore_color.rgb = light_bg
        box.line.color.rgb = RGBColor(0xDC, 0xE1, 0xE8)
        tbx = slide.shapes.add_textbox(Inches(7.0), Inches(top_in + 0.08), Inches(5.75), Inches(1.7))
        ttf = tbx.text_frame
        ttf.word_wrap = True
        hp = ttf.paragraphs[0]
        hr = hp.add_run()
        hr.text = title
        _set_font(hr, 11, bold=True, color=title_clr)
        for line in (items or ["—"]):
            bp = ttf.add_paragraph()
            bp.space_before = Pt(3)
            br = bp.add_run()
            br.text = f"• {line}"
            _set_font(br, 10, color=dark)

    _thesis_box(3.15, "BULL CASE", up_clr, bull)
    _thesis_box(5.15, "BEAR CASE", dn_clr, bear)

    # Footer navy band
    ftr = slide.shapes.add_shape(MSO_SHAPE.RECTANGLE, Inches(0), Inches(7.2), Inches(13.333), Inches(0.3))
    ftr.fill.solid()
    ftr.fill.fore_color.rgb = navy
    ftr.line.fill.background()
    ftb = slide.shapes.add_textbox(Inches(0.45), Inches(7.22), Inches(12.4), Inches(0.24))
    fr = ftb.text_frame.paragraphs[0].add_run()
    fr.text = f"GoodWill Tear Sheet · {data['symbol']} · Data from Yahoo Finance & SEC filings · For research use only"
    _set_font(fr, 9, color=white)

    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


def _svg_line(ys: list[float], w: int = 560, h: int = 160) -> str:
    if len(ys) < 2:
        return ""
    lo, hi = min(ys), max(ys)
    span = (hi - lo) or 1.0
    pts = []
    for i, y in enumerate(ys):
        px = 8 + (w - 16) * i / (len(ys) - 1)
        py = (h - 12) - (h - 24) * (y - lo) / span
        pts.append(f"{px:.1f},{py:.1f}")
    return (
        f'<svg viewBox="0 0 {w} {h}" width="100%" height="{h}">'
        f'<polyline fill="none" stroke="#{NAVY_HEX}" stroke-width="2.2" points="{" ".join(pts)}"/>'
        f"</svg>"
    )


def build_pdf(data: dict, bull: list[str], bear: list[str]) -> bytes:
    pm = data.get("peerMedian") or {}
    e = html.escape
    bull_li = "".join(f"<li>{e(x)}</li>" for x in (bull or ["—"]))
    bear_li = "".join(f"<li>{e(x)}</li>" for x in (bear or ["—"]))
    def _mid(v):
        return f"{v:.2f}" if v is not None else "—"
    rg_rows = "".join(
        f"<tr><td><b>{e(r['label'])}</b></td><td>{r['low']:.2f}</td><td>{_mid(r.get('mid'))}</td><td>{r['high']:.2f}</td></tr>"
        for r in (data.get("ranges") or [])
    ) or "<tr><td colspan='4'>No range data</td></tr>"
    price_str = f"{data['price']:.2f} {e(data['currency'])}" if data.get("price") is not None else "—"
    chg_str = f" ({data['chgPct']:+.2f}%)" if data.get("chgPct") is not None else ""
    chart_svg = _svg_line((data.get("chart") or {}).get("y") or [])

    doc = f"""<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@page {{ size: 13.333in 7.5in; margin: 0; }}
* {{ box-sizing: border-box; margin: 0; padding: 0; }}
body {{ font-family: '{FONT_NAME}', 'Segoe UI', Arial, sans-serif; color: #1d1d1f; width: 13.333in; height: 7.5in; display: flex; flex-direction: column; }}
.hdr {{ background: #{NAVY_HEX}; color: #fff; padding: 14px 32px; display: flex; justify-content: space-between; align-items: center; }}
.hdr h1 {{ font-size: 22px; }}
.hdr .sub {{ font-size: 11px; opacity: .9; margin-top: 2px; }}
.hdr .px {{ font-size: 20px; font-weight: 700; }}
.body {{ flex: 1; padding: 16px 32px; display: grid; grid-template-columns: 1fr 1fr; gap: 22px; }}
.box {{ background: #f5f7fa; border: 1px solid #dce1e8; border-radius: 8px; padding: 10px 14px; margin-bottom: 12px; }}
h3 {{ font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #{NAVY_HEX}; margin-bottom: 6px; }}
table {{ width: 100%; border-collapse: collapse; font-size: 11px; }}
th {{ background: #{NAVY_HEX}; color: #fff; text-align: left; padding: 5px 8px; }}
td {{ padding: 5px 8px; border-bottom: 1px solid #e4e8ef; }}
ul {{ padding-left: 16px; font-size: 11px; line-height: 1.45; }}
li {{ margin-bottom: 4px; }}
.bull h3 {{ color: #1f9d55; }}
.bear h3 {{ color: #e0362c; }}
.ftr {{ background: #{NAVY_HEX}; color: #fff; font-size: 9px; padding: 6px 32px; }}
</style></head><body>
<div class="hdr">
  <div><h1>{e(data['symbol'])} — {e(data['name'])}</h1><div class="sub">{e(data.get('sector') or 'Equity')} · {e(data.get('industry') or '')} · As of {e(data.get('asOf', ''))}</div></div>
  <div class="px">{price_str}{e(chg_str)}</div>
</div>
<div class="body">
  <div>
    <div class="box"><h3>1-Year Price Performance</h3>{chart_svg or '<div style="font-size:11px;color:#6e6e73">Unavailable</div>'}</div>
    <table><thead><tr><th>Key Metric</th><th>{e(data['symbol'])}</th><th>Comps Metric</th><th>Company / Peer</th></tr></thead><tbody>
      <tr><td><b>Market Cap</b></td><td>{_fmt_money(data.get('marketCap'))}</td><td><b>EV / EBITDA (LTM)</b></td><td>{_fmt_mult(data.get('evEbitdaLtm'))} / {_fmt_mult(pm.get('evEbitda'))}</td></tr>
      <tr><td><b>Enterprise Value</b></td><td>{_fmt_money(data.get('ev'))}</td><td><b>EV / EBITDA (NTM)</b></td><td>{_fmt_mult(data.get('evEbitdaNtm'))} / {_fmt_mult(pm.get('evEbitdaNtm'))}</td></tr>
      <tr><td><b>52-Week Low</b></td><td>{f"{data['w52Low']:.2f}" if data.get('w52Low') else '—'}</td><td><b>P / E (LTM)</b></td><td>{_fmt_mult(data.get('peLtm'))} / {_fmt_mult(pm.get('pe'))}</td></tr>
      <tr><td><b>52-Week High</b></td><td>{f"{data['w52High']:.2f}" if data.get('w52High') else '—'}</td><td><b>P / E (NTM)</b></td><td>{_fmt_mult(data.get('peNtm'))} / {_fmt_mult(pm.get('peNtm'))}</td></tr>
      <tr><td><b>Analyst Target</b></td><td>{f"{data['targetMean']:.2f}" if data.get('targetMean') else '—'}</td><td><b>Rev Growth</b></td><td>{_fmt_pct(data.get('revGrowth'))} / {_fmt_pct(pm.get('revGrowth'))}</td></tr>
    </tbody></table>
  </div>
  <div>
    <div class="box"><h3>Valuation Range</h3><table><thead><tr><th>Methodology</th><th>Low</th><th>Mid / Mean</th><th>High</th></tr></thead><tbody>{rg_rows}</tbody></table></div>
    <div class="box bull"><h3>Bull Case</h3><ul>{bull_li}</ul></div>
    <div class="box bear"><h3>Bear Case</h3><ul>{bear_li}</ul></div>
  </div>
</div>
<div class="ftr">GoodWill Tear Sheet · {e(data['symbol'])} · Data from Yahoo Finance &amp; SEC filings · For research use only</div>
</body></html>"""
    pdf = sec_filings._html_to_pdf(doc.encode("utf-8"))
    if not pdf:
        raise HTTPException(503, "Headless Edge PDF rendering unavailable")
    return pdf


router = APIRouter(prefix="/api/tearsheet", tags=["tearsheet"])


class TearSheetBody(BaseModel):
    bull: list[str] = Field(default_factory=list)
    bear: list[str] = Field(default_factory=list)


@router.get("/{symbol}")
def api_gather(symbol: str):
    return gather(symbol)


@router.post("/{symbol}/thesis")
def api_thesis(symbol: str):
    data = gather(symbol)
    return draft_thesis(symbol, data)


@router.post("/{symbol}")
def api_export(symbol: str, body: TearSheetBody, fmt: str = Query("pptx", pattern="^(pptx|pdf)$")):
    data = gather(symbol)
    bull = [x.strip() for x in body.bull if x.strip()]
    bear = [x.strip() for x in body.bear if x.strip()]
    if fmt == "pdf":
        raw = build_pdf(data, bull, bear)
        return Response(raw, media_type="application/pdf",
                        headers={"Content-Disposition": f'attachment; filename="{data["symbol"]}-tearsheet.pdf"'})
    raw = build_pptx(data, bull, bear)
    return Response(raw, media_type="application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    headers={"Content-Disposition": f'attachment; filename="{data["symbol"]}-tearsheet.pptx"'})
