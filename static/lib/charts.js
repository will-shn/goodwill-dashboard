import {CHARTS, registerChart, runExport} from "/lib/export.js";
import {$, compact, esc, getJSON, num} from "/lib/format.js";
import {REDUCED, initSegs} from "/lib/motion.js";


// ---------- evilcharts-style SVG pieces (ported from evilcharts' Recharts kit to plain SVG)
// dotted backdrop, a dotted area fill that fades out downwards, a gradient bar fill
export function evilDefs(id, color) {
  return `<pattern id="bg${id}" width="20" height="20" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="var(--text-3)" opacity=".22"/></pattern>
    <pattern id="dt${id}" width="5" height="5" patternUnits="userSpaceOnUse"><circle cx="2.5" cy="2.5" r=".9" fill="${color}"/></pattern>
    <linearGradient id="fd${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
    <mask id="mk${id}" maskContentUnits="objectBoundingBox"><rect width="1" height="1" fill="url(#fd${id})"/></mask>
    <linearGradient id="g${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".16"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient>
    <linearGradient id="bf${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".9"/><stop offset="1" stop-color="${color}" stop-opacity=".35"/></linearGradient>`;
}
// area = soft gradient wash + dotted texture on top, both fading towards the baseline
const evilArea = (id, d, cls) => `<g class="${cls}"><path d="${d}" fill="url(#g${id})"/><path d="${d}" fill="url(#dt${id})" mask="url(#mk${id})"/></g>`;
// ringed dot: card-coloured core with a coloured ring (evilcharts "border" dot)
const evilDot = (cls, cx, cy, col, r = 4) => `<circle class="${cls}" cx="${cx}" cy="${cy}" r="${r}" fill="var(--card-solid)" stroke="${col}" stroke-width="2"/>`;

// ---------- line chart with optional indicator lines and volume
// opts: height, baseline, baselineLabel, lines [{values, color, dash, animate}], volume, intraday, decimals,
//       color (fixed hex instead of green/red), animate (draw the line in), live (pulse the last point)
export function drawChart(svg, tip, points, opts = {}) {
  const W = svg.clientWidth || 600, H = opts.height || 240, pad = 10;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (!points.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-3)" font-size="13">No price history</text>`; return; }
  const anim = opts.animate && !REDUCED;
  const ys = points.map(p => p.c), base = opts.baseline ?? ys[0];
  const extra = (opts.lines || []).flatMap(l => l.values.filter(v => v != null));
  const lo = Math.min(...ys, base, ...extra), hi = Math.max(...ys, base, ...extra), span = hi - lo || 1;
  const volH = opts.volume ? 44 : 0;
  // opts.yAxis: price labels in a gutter on the right, with faint grid lines across the plot (PW = plot width)
  const dec = opts.decimals ?? 2, ticks = opts.yAxis ? axisTicks(lo, hi, 6).filter(v => v >= lo && v <= hi) : [];
  // as many decimals as the step between ticks has (a step of 5: none; 2.5: one; 0.25: two)
  const step = ticks.length > 1 ? +(ticks[1] - ticks[0]).toPrecision(6) : 1, tickLabel = v => num(v, (String(step).split(".")[1] || "").length);
  const gut = opts.yAxis ? Math.ceil(Math.max(...ticks.map(v => tickLabel(v).length), 4) * 6.6) + 14 : 0, PW = W - gut;
  // 1D: the x-axis is the whole trading day, so early in the session the line fills the left part instead of a few
  // bars being stretched across the chart. The day ends at opts.sessionEnd (ms; /api/history sends Yahoo's regular
  // session end) when that falls within a day of the first bar; otherwise 9:30-16:00 ET for exchange hours, 24 h for
  // crypto and futures.
  const ts = points.map(p => Date.parse(p.t));
  let tEnd = null;
  if (opts.oneDay && points.length > 1 && ts.every(Number.isFinite)) {
    let se = opts.sessionEnd, pe = opts.postEnd;
    // after the close (overnight, weekends) Yahoo reports the NEXT session's times; step them back by whole days to
    // the session the bars are from, or a closed day would be squeezed into the left of a 24 h axis
    if (se > ts[0]) {
      const k = Math.floor((se - ts[0]) / (24 * 3600e3));
      se -= k * 24 * 3600e3;
      if (pe) pe -= k * 24 * 3600e3;
    }
    // with extended hours (points flagged x), the day runs on to the end of after hours once there are bars past the close
    if (pe > ts[0] && pe - ts[0] <= 24 * 3600e3 && se && ts[ts.length - 1] >= se) tEnd = Math.max(pe, ts[ts.length - 1]);
    else if (se > ts[0] && se - ts[0] <= 24 * 3600e3) tEnd = Math.max(se, ts[ts.length - 1]);
    else {
      const open = new Date(ts[0]).toLocaleTimeString("en-US", {timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit"});
      tEnd = Math.max(ts[0] + (open === "09:30" ? 6.5 : 24) * 3600e3, ts[ts.length - 1]);
    }
  }
  const X = tEnd ? i => (ts[i] - ts[0]) / (tEnd - ts[0]) * PW : i => i / Math.max(points.length - 1, 1) * PW;
  const Y = v => pad + (1 - (v - lo) / span) * (H - volH - 2 * pad);
  const up = ys[ys.length - 1] >= base, col = opts.color || (up ? "var(--up)" : "var(--down)"), hex = opts.color || (up ? "#30d158" : "#ff453a");
  const path = vals => vals.map((v, i) => v == null ? null : [i, v]).filter(Boolean)
    .map(([i, v], k) => `${k ? "L" : "M"}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join(" ");
  const d = path(ys);
  let vol = "";
  if (opts.volume) {
    // bar width = one bar interval on the x-axis (with a 1 px gap), and every bar kept inside the chart
    const vmax = Math.max(...points.map(p => p.v || 0)) || 1;
    let slot = PW / Math.max(points.length, 1);
    if (tEnd) {
      const gaps = ts.slice(1).map((t, i) => t - ts[i]).filter(g => g > 0).sort((a, b) => a - b);
      if (gaps.length) slot = gaps[gaps.length >> 1] / (tEnd - ts[0]) * PW;
    }
    const bw = Math.max(slot - 1, 1);
    vol = `<g class="${anim ? "vol-in" : ""}">` + points.map((p, i) => {
      if (!p.v) return "";
      const x0 = Math.max(0, X(i) - bw / 2), x1 = Math.min(PW, X(i) + bw / 2), h = p.v / vmax * volH;
      return x1 > x0 ? `<rect x="${x0.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${(x1 - x0).toFixed(1)}" height="${h.toFixed(1)}" fill="var(--text-3)" opacity=".35"/>` : "";
    }).join("") + "</g>";
  }
  const lines = (opts.lines || []).map(l => `<path d="${path(l.values)}" fill="none" stroke="${l.color}" stroke-width="1.4" ${l.dash ? 'stroke-dasharray="4 3"' : ""} opacity=".9"
    ${(anim || l.animate) && !REDUCED && !l.dash ? 'pathLength="1" class="ln-draw ln-late"' : (anim || l.animate) && !REDUCED ? 'class="fade-late"' : ""}/>`).join("");
  const bottom = H - volH, lx = X(ys.length - 1), ly = Y(ys[ys.length - 1]);
  // pre-market and after-hours stretches (points flagged x by /api/history?ext=1): a light band with its name on top
  let ext = "";
  if (tEnd && points.some(p => p.x)) {
    for (let i = 0; i < points.length;) {
      if (!points[i].x) { i++; continue; }
      let j = i;
      while (j + 1 < points.length && points[j + 1].x) j++;
      const after = opts.sessionEnd && ts[i] >= opts.sessionEnd;
      const x0 = Math.max(0, X(i) - (i ? (X(i) - X(i - 1)) / 2 : 0));
      const x1 = after && opts.postEnd ? Math.min(PW, (opts.postEnd - ts[0]) / (tEnd - ts[0]) * PW) : j + 1 < points.length ? (X(j) + X(j + 1)) / 2 : X(j);
      ext += `<rect x="${x0.toFixed(1)}" y="0" width="${Math.max(0, x1 - x0).toFixed(1)}" height="${bottom}" fill="var(--text)" opacity=".045"/>`
        + (x1 - x0 > 64 ? `<text x="${(x0 + 6).toFixed(1)}" y="14" font-size="10.5" fill="var(--text-3)">${after ? "After hours" : "Pre-market"}</text>` : "");
      i = j + 1;
    }
  }
  const axis = ticks.map(v => `<line x1="0" x2="${PW}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}" stroke="var(--text-3)" opacity=".22" stroke-dasharray="3 3"/>`
    + `<text x="${W - 2}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="var(--text-3)" style="font-variant-numeric:tabular-nums">${tickLabel(v)}</text>`).join("");
  svg.innerHTML = `<defs>${evilDefs(svg.id, hex)}</defs><rect width="${PW}" height="${bottom}" fill="url(#bg${svg.id})"/>
    ${ext}${axis}${vol}<line x1="0" x2="${PW}" y1="${Y(base)}" y2="${Y(base)}" stroke="var(--text-3)" stroke-dasharray="3 5"/>
    ${evilArea(svg.id, `${d} L${lx} ${bottom} L0 ${bottom}Z`, anim ? "area-in" : "")}${lines}
    <path d="${d}" fill="none" stroke="${col}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" ${anim ? 'pathLength="1" class="ln-draw"' : ""}/>
    ${opts.baselineLabel ? `<text x="${PW - 4}" y="${Y(base) - 6}" text-anchor="end" font-size="11" fill="var(--text-2)" stroke="var(--card-solid)" stroke-width="4" stroke-linejoin="round" paint-order="stroke">${esc(opts.baselineLabel)}</text>` : ""}
    ${opts.live ? `<circle class="end-pulse" cx="${lx}" cy="${ly}" r="4" fill="${col}"/>` : ""}
    ${evilDot(`end-dot ${anim ? "dot-late" : ""}`, lx, ly, col, 3.5)}
    <line class="cx" y1="0" y2="${H}" stroke="var(--text-3)" stroke-dasharray="3 3" opacity="0"/><circle class="cd" r="4.5" fill="var(--card-solid)" stroke="${col}" stroke-width="2" opacity="0"/>`;
  const intraday = opts.intraday;
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const mx = (e.clientX - r.left) / r.width * W;
    let i = Math.max(0, Math.min(points.length - 1, Math.round(mx / W * (points.length - 1))));
    if (tEnd) {  // time-scaled: the nearest point to the cursor (past the last point, the last one)
      i = 0;
      for (let k = 1; k < points.length; k++) if (Math.abs(X(k) - mx) < Math.abs(X(i) - mx)) i = k;
    }
    const p = points[i], x = X(i);
    svg.querySelector(".cx").setAttribute("x1", x); svg.querySelector(".cx").setAttribute("x2", x); svg.querySelector(".cx").setAttribute("opacity", 1);
    const c = svg.querySelector(".cd"); c.setAttribute("cx", x); c.setAttribute("cy", Y(p.c)); c.setAttribute("opacity", 1);
    const t = new Date(p.t);
    const when = t.toLocaleDateString("en-CA", {month: "short", day: "numeric", ...(intraday ? {hour: "numeric", minute: "2-digit"} : {year: "numeric"})});
    const sess = p.x ? (opts.sessionEnd && Date.parse(p.t) >= opts.sessionEnd ? " · After hours" : " · Pre-market") : "";
    tip.textContent = `${num(p.c, dec)} · ${when}${sess}${p.v ? " · Vol " + compact(p.v) : ""}`;
    tip.style.left = Math.min(Math.max(x / W * r.width, 90), r.width - 90) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelectorAll(".cx,.cd").forEach(n => n.setAttribute("opacity", 0)); };
  registerChart(svg, {title: opts.title, sub: opts.sub, kind: "line", x: points.map(p => p.t), dec: opts.decimals ?? 2,
    series: [{name: opts.name || "Value", values: ys}, ...(opts.lines || []).map((l, k) => ({name: l.name || `Line ${k + 1}`, values: l.values})),
             ...(opts.volume ? [{name: "Volume", values: points.map(p => p.v ?? null), chart: false}] : [])]});
}

// ---------- axis ticks shared by the history chart
export function axisTicks(lo, hi, n = 4) {
  const span = hi - lo || 1, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) || raw;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// ---------- history chart for an economic release: line or bars, with a value axis and dated hover
// pts: [{t: "YYYY-MM-DD", v}]; opts: kind ("line" | "bar"), suffix, dec, height, signed (show + on positives), title, sub
export function seriesChart(svg, tip, pts, opts = {}) {
  const W = svg.clientWidth || 700, H = opts.height || 320, L = 52, R = 12, T = 12, B = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (!pts.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-3)" font-size="13">No history</text>`; return; }
  const bar = opts.kind === "bar", dec = opts.dec ?? 1, suf = opts.suffix || "";
  const vals = pts.map(p => p.v), neg = vals.some(v => v < 0);
  let lo = Math.min(...vals, ...(bar ? [0] : [])), hi = Math.max(...vals, ...(bar ? [0] : []));
  const padv = (hi - lo) * 0.08 || 1;
  if (!(bar && lo === 0)) lo -= padv;
  hi += padv;
  const n = pts.length, iw = W - L - R, band = iw / n;
  const X = bar ? i => L + band * (i + 0.5) : i => L + (n < 2 ? iw / 2 : i / (n - 1) * iw);
  const Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const fmt = v => (v < 0 ? "−" : opts.signed && v > 0 ? "+" : "") + num(Math.abs(v), dec) + suf;
  // dates: weekly data by day, monthly by month, quarterly by quarter
  const ts = pts.map(p => Date.parse(p.t + "T12:00:00"));
  const gap = n > 1 ? (ts[n - 1] - ts[0]) / (n - 1) / 864e5 : 30;
  const when = t => { const d = new Date(t);
    return gap < 10 ? d.toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"})
      : gap < 60 ? d.toLocaleDateString("en-CA", {month: "short", year: "numeric"})
      : `Q${Math.floor(d.getMonth() / 3) + 1} ${d.getFullYear()}`; };
  const years = (ts[n - 1] - ts[0]) / 365.25 / 864e5;
  const grid = axisTicks(lo, hi, 5).map(t => `<line x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke="var(--text-3)" opacity=".22" stroke-dasharray="3 3"/>
    <text x="${L - 8}" y="${Y(t) + 4}" text-anchor="end" font-size="11" fill="var(--text-3)">${esc(fmt(t))}</text>`).join("");
  let lastX = -1e9;
  const xl = pts.map((p, i) => {
    const d = new Date(ts[i]), prev = i ? new Date(ts[i - 1]) : null;
    const lab = years > 3 ? ((prev ? d.getFullYear() !== prev.getFullYear() : d.getMonth() === 0) ? String(d.getFullYear()) : "")
      : (!prev || d.getMonth() !== prev.getMonth()) && d.getMonth() % (years > 1.2 ? 6 : 3) === 0 ? d.toLocaleDateString("en-CA", {month: "short", year: "2-digit"}) : "";
    if (!lab || X(i) - lastX < 52) return "";
    lastX = X(i);
    return `<text x="${X(i)}" y="${H - 7}" text-anchor="middle" font-size="11" fill="var(--text-3)">${esc(lab)}</text>`;
  }).join("");
  const anim = opts.animate && !REDUCED;
  let marks;
  if (bar) {
    const bw = Math.max(band * 0.72, 1), y0 = Y(Math.max(lo, 0));
    marks = `<g class="${anim ? "vol-in" : ""}">` + pts.map((p, i) => {
      const y = Y(p.v), col = neg ? (p.v >= 0 ? "var(--up)" : "var(--down)") : "var(--accent)";
      const fill = neg ? col : `url(#bf${svg.id})`, top = Math.min(y, y0), h = Math.max(Math.abs(y0 - y), 0.8), x = X(i) - bw / 2;
      // evilcharts bar: soft gradient body with a solid cap on the value end
      return `<rect x="${x.toFixed(1)}" y="${top.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(3, bw / 3)}" fill="${fill}" opacity="${i === n - 1 ? 1 : neg ? 0.6 : 0.8}"/>`
        + (bw > 3 ? `<rect x="${x.toFixed(1)}" y="${(p.v >= 0 ? top : top + h - 1.5).toFixed(1)}" width="${bw.toFixed(1)}" height="1.5" rx=".75" fill="${col}"/>` : "");
    }).join("") + "</g>";
  } else {
    const d = pts.map((p, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(" ");
    marks = evilArea(svg.id, `${d} L${X(n - 1)} ${H - B} L${X(0)} ${H - B}Z`, anim ? "area-in" : "")
      + `<path d="${d}" fill="none" stroke="var(--accent)" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" ${anim ? 'pathLength="1" class="ln-draw"' : ""}/>`
      + evilDot(`end-dot ${anim ? "dot-late" : ""}`, X(n - 1), Y(vals[n - 1]), "var(--accent)", 3.5);
  }
  const zero = lo < 0 && hi > 0 ? `<line x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}" stroke="var(--text-3)"/>` : "";
  svg.innerHTML = `<defs>${evilDefs(svg.id, "#0a84ff")}</defs><rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="url(#bg${svg.id})"/>`
    + grid + zero + xl + marks + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" stroke-dasharray="3 3" opacity="0"/>`;
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(n - 1, bar ? Math.floor((mx - L) / band) : Math.round((mx - L) / iw * (n - 1))));
    const cx = svg.querySelector(".cx"); cx.setAttribute("x1", X(i)); cx.setAttribute("x2", X(i)); cx.setAttribute("opacity", 1);
    tip.innerHTML = `<b>${esc(fmt(vals[i]))}</b> · ${esc(when(ts[i]))}`;
    tip.style.left = Math.min(Math.max(X(i) / W * r.width, 80), r.width - 80) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };
  registerChart(svg, {title: opts.title, sub: opts.sub, kind: bar ? "bar" : "line", x: pts.map(p => p.t),
    series: [{name: opts.name || opts.title || "Value", values: vals}], suffix: suf, dec});
}

// how a print came in vs consensus: green when that's good news (more jobs, lower unemployment), red when bad
export const fcstPill = e => !e.vsFcst ? "" : e.vsFcst === "inline" ? `<span class="pill flat">In line</span>`
  : `<span class="pill ${e.good == null ? "flat" : e.good ? "up" : "down"}">${e.vsFcst === "above" ? "Above" : "Below"}</span>`;

// ---------- release pop-up: click an economic release (Coming up, Just released, the calendar) to chart its history
export const RELS = new Map();  // "key|date" -> the event, filled as rows are drawn
export const RM = {e: null, range: localStorage.getItem("relRange") || "5Y", data: null};
export function relAttr(e) {
  if (!e || !e.key) return "";
  RELS.set(e.key + "|" + e.date, e);
  return ` data-rkey="${esc(e.key)}" data-rdate="${esc(e.date)}" role="button" tabindex="0" title="Show the history of this release"`;
}
export const REL_LINKS = {
  us_nfp: ["nfp", "labour", "Labour"],
  us_cpi: ["us_cpi", "inflation", "Inflation"],
  us_ppi: ["us_ppi", "inflation", "Inflation"],
  us_gdp: ["us_gdp", "growth", "Global Growth"],
  us_pce: ["us_core_pce", "inflation", "Inflation"],
  us_retail: ["us_retail", "growth", "Global Growth"],
  us_claims: ["claims", "labour", "Labour"],
  us_jolts: ["jolts", "labour", "Labour"],
  us_umich: ["us_umcsent", "growth", "Global Growth"],
  us_indpro: ["us_indpro", "growth", "Global Growth"],
  us_houst: ["us_houst", "growth", "Global Growth"],
  us_rate: ["fed_upper", "cb", "Central Banks"],
  ca_unemp: ["ca_unemp", "labour", "Labour"],
  ca_cpi: ["ca_cpi", "inflation", "Inflation"],
  ca_gdp: ["ca_gdp", "growth", "Global Growth"],
  ca_rate: ["boc", "cb", "Central Banks"],
  "f:eu_core": ["eu_core", "intl", "Euro / UK / Japan"],
  "f:eu_hicp": ["ez_hicp", "inflation", "Inflation"],
  "f:eu_unemp": ["eu_unemp", "intl", "Euro / UK / Japan"],
  "f:eu_gdp": ["eu_gdp", "growth", "Global Growth"],
  "f:uk_core": ["uk_core", "intl", "Euro / UK / Japan"],
  "f:uk_cpi": ["uk_cpi", "intl", "Euro / UK / Japan"],
  "f:uk_unemp": ["uk_unemp", "intl", "Euro / UK / Japan"],
  "f:jp_core": ["jp_core", "intl", "Euro / UK / Japan"],
  "f:jp_unemp": ["jp_unemp", "intl", "Euro / UK / Japan"],
  "f:jp_gdp": ["jp_gdp", "growth", "Global Growth"],
};
export function relLinksFor(key) {
  if (!key) return null;
  if (REL_LINKS[key]) {
    const [mid, view, label] = REL_LINKS[key];
    return {quote: `/quote.html?s=${encodeURIComponent("m:" + mid)}`, rates: `/rates.html?view=${view}`, label};
  }
  if (key.startsWith("m:")) {
    return {quote: `/quote.html?s=${encodeURIComponent(key)}`, rates: "/rates.html", label: "Macro & Rates"};
  }
  return null;
}
export function relModalEl() {
  let m = $("relModal");
  if (m) return m;
  m = document.createElement("div");
  m.className = "modal"; m.id = "relModal"; m.hidden = true;
  m.innerHTML = `<div class="card modal-card" role="dialog" aria-modal="true" aria-labelledby="rmTitle">
    <div class="card-h top-align"><div><h2 id="rmTitle"></h2><div class="muted" id="rmSub"></div></div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <a class="toggle" id="rmFull" href="#" hidden>Full chart ›</a>
        <a class="toggle" id="rmRates" href="#" hidden>Macro &amp; Rates ›</a>
        <button class="icon-btn" id="rmClose" aria-label="Close">✕</button>
      </div></div>
    <div class="rm-stats" id="rmStats"></div>
    <div class="card-h rm-ctl"><div class="seg" id="rmRanges">${["2Y", "5Y", "10Y", "MAX"].map(r => `<button data-r="${r}">${r === "MAX" ? "Max" : r}</button>`).join("")}</div>
      <div class="rm-right"><div class="seg" id="rmKind"><button data-k="line">Line</button><button data-k="bar">Bar</button></div>
        <div class="rm-export" id="rmExport"><span class="muted">Export</span><button class="toggle" data-f="xlsx">Excel</button><button class="toggle" data-f="pptx">PowerPoint</button></div></div></div>
    <div class="chart-wrap"><svg class="chart tall" id="rmChart" preserveAspectRatio="none"></svg><div class="tip" id="rmTip"></div></div>
    <div class="muted rm-note" id="rmNote"></div></div>`;
  document.body.append(m);
  initSegs(m);
  m.addEventListener("click", ev => { if (ev.target === m) closeRelease(); });
  $("rmClose").onclick = closeRelease;
  $("rmRanges").onclick = ev => { const b = ev.target.closest("button"); if (!b) return;
    RM.range = b.dataset.r; localStorage.setItem("relRange", RM.range); loadRelease(); };
  $("rmExport").onclick = ev => { const b = ev.target.closest("button[data-f]"); const c = CHARTS.get("rmChart");
    if (b && c && RM.data) runExport(b.dataset.f, b, [c]); };
  $("rmKind").onclick = ev => { const b = ev.target.closest("button"); if (!b || !RM.data) return;
    localStorage.setItem("relKind:" + RM.e.key, b.dataset.k); drawRelease(true); };
  return m;
}
// when a release is (or was) out: its ET date and time as a timestamp
export function relAt(e) {
  if (e.at) return Date.parse(e.at);
  const off = new Date(e.date + "T12:00:00Z").toLocaleString("en-US", {timeZone: "America/New_York", timeZoneName: "shortOffset"}).match(/GMT([+-]\d+)/)?.[1] || "-5";
  const [h, m] = (e.time || "0:00").split(":");
  return Date.parse(`${e.date}T${h.padStart(2, "0")}:${(m || "00").padStart(2, "0")}:00${off.startsWith("-") ? "-" : "+"}${off.replace(/[+-]/, "").padStart(2, "0")}:00`);
}
export function openRelease(e) {
  const m = relModalEl();
  RM.e = e; RM.data = null;
  $("rmTitle").textContent = `${e.country} ${e.name}`;
  $("rmSub").textContent = "Loading history…";
  const lnk = relLinksFor(e.key);
  if ($("rmFull")) { $("rmFull").hidden = !lnk; if (lnk) $("rmFull").href = lnk.quote; }
  if ($("rmRates")) { $("rmRates").hidden = !lnk; if (lnk) { $("rmRates").href = lnk.rates; $("rmRates").textContent = `${lnk.label} ›`; } }
  const pill = fcstPill(e);
  $("rmStats").innerHTML = [
    e.actual != null ? `<div><span>Actual</span><b>${esc(e.actual)}</b> ${pill}</div>` : "",
    e.forecast ? `<div><span>Forecast</span><b>${esc(e.forecast)}</b></div>` : "",
    e.prev != null ? `<div><span>Previous</span><b>${esc(e.prev)}</b></div>` : "",
    e.forecastMore ? `<div class="wide"><span>Also expected</span><b>${esc(e.forecastMore)}</b></div>` : "",
    `<div><span>${e.actual != null || relAt(e) <= Date.now() ? "Released" : "Scheduled"}</span><b>${esc(new Date(e.date + "T12:00").toLocaleDateString("en-CA", {weekday: "short", month: "short", day: "numeric"}))}${e.time ? " · " + esc(e.time) + " ET" : ""}</b></div>`,
  ].join("");
  $("rmChart").innerHTML = ""; $("rmNote").textContent = "";  // not the last release's footer while this one loads
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("show"));
  loadRelease();
}
export function closeRelease() {
  const m = $("relModal"); if (!m) return;
  m.classList.remove("show"); RM.e = null;
  CHARTS.delete("rmChart");
  setTimeout(() => { if (!RM.e) m.hidden = true; }, REDUCED ? 0 : 260);
}
export async function loadRelease() {
  const e = RM.e, range = RM.range;
  document.querySelectorAll("#rmRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === range));
  try {
    const d = await getJSON(`/api/release-history?key=${encodeURIComponent(e.key)}&range=${range}`);
    if (RM.e !== e || RM.range !== range) return;
    RM.data = d;
    $("rmSub").textContent = d.desc;
    $("rmNote").textContent = `Source: ${d.source}. ${d.points.length} ${d.points.length === 1 ? "value" : "values"}; hover for dates. Export saves this chart as shown (range and line/bar).`;
    drawRelease(true);
  } catch (err) {
    if (RM.e !== e) return;
    $("rmSub").textContent = "Couldn't load history" + (err && err.message ? ": " + err.message : "");
    $("rmChart").innerHTML = ""; $("rmNote").textContent = "";
  }
}
export function drawRelease(anim) {
  const d = RM.data, e = RM.e; if (!d || !e) return;
  const kind = localStorage.getItem("relKind:" + e.key) || d.kind;
  document.querySelectorAll("#rmKind button").forEach(b => b.classList.toggle("on", b.dataset.k === kind));
  seriesChart($("rmChart"), $("rmTip"), d.points, {kind, suffix: d.suffix, dec: d.dec, animate: anim,
    signed: d.kind === "bar", title: `${e.country} ${e.name}`, name: e.name, sub: `${d.desc} · ${RM.range === "MAX" ? "all history" : "last " + RM.range.replace("Y", " years")} · ${d.source}`});
}
document.addEventListener("click", ev => {
  const row = ev.target.closest("[data-rkey]");
  if (!row || ev.target.closest("a[href]:not([data-rkey])") || ev.metaKey || ev.ctrlKey) return;
  const e = RELS.get(row.dataset.rkey + "|" + row.dataset.rdate);
  if (!e) return;
  ev.preventDefault();
  openRelease(e);
});
document.addEventListener("keydown", ev => {
  if (ev.key === "Escape" && RM.e) { closeRelease(); ev.stopImmediatePropagation(); return; }
  if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches && ev.target.matches("[data-rkey]")) { ev.preventDefault(); ev.target.click(); }
}, true);
