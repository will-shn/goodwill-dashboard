"""Export the charts on a page as Excel data (one sheet per chart, with a native Excel chart) or as PowerPoint
slides (one native, editable chart per slide).

The page sends what it is showing: POST /api/export {format: "xlsx" | "pptx", page, charts: [{title, sub, kind,
x: [...], series: [{name, values, chart}], suffix, dec}]}. x values are ISO dates or times (a time axis) or plain
labels (tenors, months); a series with chart: false (volume) goes in the data but not on the chart.
"""
from __future__ import annotations

import io
import re
from datetime import date, datetime

from fastapi import APIRouter, HTTPException
from fastapi.responses import Response
from pydantic import BaseModel, Field

router = APIRouter()


class Series(BaseModel):
    name: str = "Value"
    values: list[float | None] = Field(default_factory=list)
    chart: bool = True
    axis: int = 1  # 2 = its own scale (Excel: right-hand axis; PowerPoint: a second chart under the first)


class Chart(BaseModel):
    title: str = "Chart"
    sub: str | None = None
    kind: str = "line"  # line | bar
    x: list[str] = Field(default_factory=list)
    series: list[Series] = Field(default_factory=list)
    suffix: str | None = None
    dec: int | None = None


class ExportRequest(BaseModel):
    format: str
    page: str = "Markets"
    charts: list[Chart] = Field(default_factory=list, max_length=80)


DAY = re.compile(r"\d{4}-\d{2}-\d{2}$")
STAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}")


def _axis(xs: list[str]):
    """-> (values, kind): dates for daily data, naive datetimes (exchange wall time) for intraday, else the labels."""
    if xs and all(DAY.match(x) for x in xs):
        return [date.fromisoformat(x) for x in xs], "date"
    if xs and all(STAMP.match(x) for x in xs):
        ts = [datetime.fromisoformat(x.replace("Z", "+00:00")).replace(tzinfo=None) for x in xs]
        if all(t.hour == 0 and t.minute == 0 for t in ts):
            return [t.date() for t in ts], "date"
        return ts, "time"
    return list(xs), "label"


def _labels(xs, xkind) -> list[str]:
    """Text category labels for PowerPoint (a date axis spaces bars by day, which makes monthly bars hairline-thin)."""
    if xkind == "time":
        same_day = len({t.date() for t in xs}) == 1
        return [t.strftime("%H:%M" if same_day else "%b %d %H:%M") for t in xs]
    if xkind == "date":
        gap = (xs[-1] - xs[0]).days / max(len(xs) - 1, 1)
        if gap >= 80:
            return [f"Q{(d.month - 1) // 3 + 1} {d.year}" for d in xs]
        if gap >= 25:
            return [d.strftime("%b %Y") for d in xs]
        return [d.isoformat() for d in xs]
    return [str(x) for x in xs]


def _num_format(c: Chart) -> str:
    d = c.dec if c.dec is not None else 2
    base = "#,##0" + ("." + "0" * d if d > 0 else "")
    return base + (f'"{c.suffix}"' if c.suffix else "")


def _clean(c: Chart) -> Chart:
    n = len(c.x)
    c.series = [s for s in c.series if s.values][:12]
    for s in c.series:
        s.values = (s.values + [None] * n)[:n]
    return c


# ---------------------------------------------------------------- Excel
def _xlsx(req: ExportRequest) -> bytes:
    from openpyxl import Workbook
    from openpyxl.chart import BarChart, LineChart, Reference
    from openpyxl.styles import Font
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    toc = wb.active
    toc.title = "Contents"
    toc["A1"] = f"Markets dashboard — {req.page}"
    toc["A1"].font = Font(bold=True, size=14)
    toc["A2"] = f"Exported {datetime.now():%Y-%m-%d %H:%M}"
    toc.append([])
    toc.append(["#", "Chart", "Sheet", "Points", "Notes"])
    for cell in toc[4]:
        cell.font = Font(bold=True)
    used = {"Contents"}
    for k, c in enumerate(req.charts, 1):
        c = _clean(c)
        if not c.x or not c.series:
            continue
        name = re.sub(r"[\[\]:*?/\\]", " ", c.title).strip()[:28] or f"Chart {k}"
        base, i = name, 2
        while name.lower() in {u.lower() for u in used}:
            name = f"{base[:25]} {i}"
            i += 1
        used.add(name)
        ws = wb.create_sheet(name)
        ws["A1"] = c.title
        ws["A1"].font = Font(bold=True, size=13)
        if c.sub:
            ws["A2"] = c.sub
        xs, xkind = _axis(c.x)
        head = {"date": "Date", "time": "Time", "label": "Label"}[xkind]
        ws.append([])
        ws.append([head] + [s.name for s in c.series])
        for cell in ws[4]:
            cell.font = Font(bold=True)
        for r, x in enumerate(xs):
            ws.append([x] + [s.values[r] for s in c.series])
        first, last = 5, 4 + len(xs)
        fmt = _num_format(c)
        for row in ws.iter_rows(min_row=first, max_row=last):
            row[0].number_format = {"date": "yyyy-mm-dd", "time": "yyyy-mm-dd hh:mm"}.get(xkind, "General")
            for cell in row[1:]:
                cell.number_format = fmt
        ws.column_dimensions["A"].width = 18 if xkind == "time" else 13
        for j in range(len(c.series)):
            ws.column_dimensions[get_column_letter(j + 2)].width = max(12, min(28, len(c.series[j].name) + 4))
        ws.freeze_panes = "B5"

        on_chart = [j for j, s in enumerate(c.series) if s.chart and s.axis != 2]
        right = [j for j, s in enumerate(c.series) if s.chart and s.axis == 2]
        if on_chart:
            ch = BarChart() if c.kind == "bar" else LineChart()
            if c.kind == "bar":
                ch.type, ch.gapWidth = "col", 40
                ch.x_axis.auto = False  # a text axis: a date axis would space monthly bars by day
            ch.title = c.title
            ch.height, ch.width = 11, 26
            ch.varyColors = False
            ch.x_axis.tickLblPos = "low"
            ch.y_axis.number_format = fmt
            ch.x_axis.number_format = {"date": "mmm yy", "time": "hh:mm"}.get(xkind, "General")
            ch.x_axis.delete = ch.y_axis.delete = False  # newer Excel hides axes openpyxl doesn't mark as shown
            ch.legend = ch.legend if len(on_chart) + len(right) > 1 else None
            if ch.legend:
                ch.legend.position, ch.legend.overlay = "b", False
            for j in on_chart:
                ref = Reference(ws, min_col=j + 2, min_row=4, max_row=last)
                ch.add_data(ref, titles_from_data=True)
            ch.set_categories(Reference(ws, min_col=1, min_row=first, max_row=last))
            if c.kind == "bar":
                for sr in ch.series:
                    sr.invertIfNegative = False
                vals = c.series[on_chart[0]].values
                if len(on_chart) == 1 and any(v is not None and v < 0 for v in vals):
                    from openpyxl.chart.marker import DataPoint
                    for i, v in enumerate(vals):  # rises green, falls red, as on the page
                        if v is not None:
                            pt = DataPoint(idx=i, invertIfNegative=False)
                            pt.graphicalProperties.solidFill = "2EA04F" if v >= 0 else "D93B30"
                            pt.graphicalProperties.line.noFill = True
                            ch.series[0].dPt.append(pt)
            if c.kind != "bar":
                for s in ch.series:
                    s.smooth = False
                    s.marker.symbol = "none"
                    s.graphicalProperties.line.width = 19050  # 1.5 pt
            if right:  # second scale on the right
                ch2 = LineChart()
                for j in right:
                    ch2.add_data(Reference(ws, min_col=j + 2, min_row=4, max_row=last), titles_from_data=True)
                ch2.y_axis.axId = 200
                ch2.y_axis.crosses = "max"
                ch2.y_axis.delete = False
                ch2.y_axis.majorGridlines = None
                for s2 in ch2.series:
                    s2.smooth = False
                    s2.marker.symbol = "none"
                    s2.graphicalProperties.line.width = 19050
                ch += ch2
            ws.add_chart(ch, f"{get_column_letter(len(c.series) + 3)}4")
        toc.append([k, c.title, name, len(xs), c.sub or ""])
        toc.cell(row=toc.max_row, column=3).hyperlink = f"#'{name}'!A1"
    toc.column_dimensions["B"].width = 40
    toc.column_dimensions["C"].width = 30
    toc.column_dimensions["E"].width = 60
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


# ---------------------------------------------------------------- PowerPoint
def _pptx(req: ExportRequest) -> bytes:
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE, XL_LEGEND_POSITION, XL_MARKER_STYLE, XL_TICK_LABEL_POSITION
    from pptx.dml.color import RGBColor
    from pptx.oxml.ns import qn
    from pptx.util import Inches, Pt

    prs = Presentation()
    prs.slide_width, prs.slide_height = Inches(13.333), Inches(7.5)
    s = prs.slides.add_slide(prs.slide_layouts[0])
    s.shapes.title.text = f"Markets dashboard — {req.page}"
    s.placeholders[1].text = f"Exported {datetime.now():%Y-%m-%d %H:%M}"

    for c in req.charts:
        c = _clean(c)
        on_chart = [x for x in c.series if x.chart and x.axis != 2]
        lower = [x for x in c.series if x.chart and x.axis == 2]
        if not c.x or not on_chart:
            continue
        slide = prs.slides.add_slide(prs.slide_layouts[5])  # title only
        slide.shapes.title.text = c.title
        slide.shapes.title.text_frame.paragraphs[0].font.size = Pt(28)
        top = Inches(1.45)
        if c.sub:
            tb = slide.shapes.add_textbox(Inches(0.6), Inches(1.2), Inches(12.1), Inches(0.4))
            tb.text_frame.text = c.sub
            tb.text_frame.paragraphs[0].font.size = Pt(13)
            top = Inches(1.65)
        xs, xkind = _axis(c.x)
        height = Inches(7.5) - top - Inches(0.4)
        panels = [on_chart, lower] if lower else [on_chart]
        for k, group in enumerate(panels):
            cd = CategoryChartData(number_format=_num_format(c))
            cd.categories = _labels(xs, xkind)
            for x in group:
                cd.add_series(x.name, x.values)
            kind = XL_CHART_TYPE.COLUMN_CLUSTERED if c.kind == "bar" else XL_CHART_TYPE.LINE
            h = height // len(panels)
            ch = slide.shapes.add_chart(kind, Inches(0.6), top + h * k, Inches(12.1), h, cd).chart
            ch.font.size = Pt(11)
            ch.has_title = len(panels) > 1  # one panel: the slide title says it
            if ch.has_title:
                ch.chart_title.text_frame.text = group[0].name if len(group) == 1 else ""
                ch.chart_title.text_frame.paragraphs[0].font.size = Pt(13)
            ch.has_legend = len(group) > 1
            if ch.has_legend:
                ch.legend.position, ch.legend.include_in_layout = XL_LEGEND_POSITION.BOTTOM if len(panels) == 1 else XL_LEGEND_POSITION.TOP, False
            ch.value_axis.tick_labels.number_format = _num_format(c)
            ch.value_axis.tick_labels.number_format_is_linked = False
            ch.value_axis.has_major_gridlines = True
            ch.plots[0].vary_by_categories = False
            ch.category_axis.tick_label_position = XL_TICK_LABEL_POSITION.LOW  # labels below negative bars, not on them
            if c.kind == "bar":
                ch.plots[0].gap_width = 40
                for ser in ch.plots[0].series:
                    ser.invert_if_negative = False
                if len(group) == 1 and any(v is not None and v < 0 for v in group[0].values):
                    ser = ch.plots[0].series[0]  # rises green, falls red, as on the page
                    for i, v in enumerate(group[0].values):
                        if v is not None:
                            fill = ser.points[i].format.fill
                            fill.solid()
                            fill.fore_color.rgb = RGBColor(0x2E, 0xA0, 0x4F) if v >= 0 else RGBColor(0xD9, 0x3B, 0x30)
                            dpt = ser._element.get_or_add_dPt_for_point(i)  # each bar's own "invert if negative" off,
                            inv = dpt.find(qn("c:invertIfNegative"))      # or PowerPoint draws falls white
                            if inv is None:
                                inv = dpt.makeelement(qn("c:invertIfNegative"), {})
                                dpt.insert(1, inv)
                            inv.set("val", "0")
            else:
                for ser in ch.plots[0].series:
                    ser.smooth = False
                    ser.marker.style = XL_MARKER_STYLE.NONE
                    ser.format.line.width = Pt(1.75)
    buf = io.BytesIO()
    prs.save(buf)
    return buf.getvalue()


TYPES = {"xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
         "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation"}


@router.post("/api/export")
def export(req: ExportRequest):
    if req.format not in TYPES:
        raise HTTPException(400, "format must be xlsx or pptx")
    if not req.charts:
        raise HTTPException(400, "No charts on this page to export.")
    if len(req.charts) > 20:
        raise HTTPException(413, "Too many charts to export (max 20).")
    total_points = 0
    for c in req.charts:
        if len(c.x) > 20000:
            raise HTTPException(413, "A chart has too many points to export.")
        if len(c.series) > 20:
            raise HTTPException(413, "Too many series in a chart (max 20).")
        total_points += len(c.x) * max(len(c.series), 1)
    if total_points > 100000:
        raise HTTPException(413, "Export payload exceeds maximum total data points.")
    body = _xlsx(req) if req.format == "xlsx" else _pptx(req)
    page = re.sub(r"[^\w &-]", "", req.page).strip() or "Markets"
    name = f"Markets - {page} - {date.today().isoformat()}.{req.format}"
    return Response(body, media_type=TYPES[req.format], headers={"Content-Disposition": f'attachment; filename="{name}"'})
