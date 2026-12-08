import {registerChart} from "/lib/export.js";
import {$, esc, getJSON, marketOpen, num} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, replay} from "/lib/motion.js";

// Curve analyzer: overlay curves across dates and countries, build spreads/butterflies from any legs,
// and a tenor-by-tenor spread matrix. All maths runs here on the daily panels from /api/macro/curvepanel.

const CURVES = {US: {name: "US Treasuries", short: "US", color: "#0a84ff"},
                CA: {name: "Government of Canada", short: "Canada", color: "#ff453a"},
                EU: {name: "Euro area AAA", short: "Euro AAA", color: "#30d158"},
                UK: {name: "UK gilts", short: "UK", color: "#bf5af2"},
                JP: {name: "Japan JGBs", short: "Japan", color: "#ff9f0a"}};
const DATE_KEYS = [["now", "Today"], ["1W", "1W ago"], ["1M", "1M ago"], ["3M", "3M ago"], ["6M", "6M ago"],
                   ["1Y", "1Y ago"], ["2Y", "2Y ago"], ["5Y", "5Y ago"]];
const DASHES = ["", "7 4", "2 3", "12 4 2 4", "1 4", "9 3 2 3 2 3", "4 6", "14 3"];
const SP_COLORS = ["#0a84ff", "#ff9f0a", "#30d158", "#bf5af2", "#ff375f", "#64d2ff", "#ffd60a", "#ac8e68"];
const PRESETS = [
  {id: "us_2s10s", name: "US 2s10s", kind: "spread", legs: [["US", "10Y"], ["US", "2Y"]]},
  {id: "us_3m10y", name: "US 3m10y", kind: "spread", legs: [["US", "10Y"], ["US", "3M"]]},
  {id: "us_5s30s", name: "US 5s30s", kind: "spread", legs: [["US", "30Y"], ["US", "5Y"]]},
  {id: "us_fly", name: "US 2s5s10s fly", kind: "fly", legs: [["US", "2Y"], ["US", "5Y"], ["US", "10Y"]]},
  {id: "ca_2s10s", name: "Canada 2s10s", kind: "spread", legs: [["CA", "10Y"], ["CA", "2Y"]]},
  {id: "ca_5sl", name: "Canada 5s/Long", kind: "spread", legs: [["CA", "Long"], ["CA", "5Y"]]},
  {id: "ca_us_2y", name: "Canada − US 2Y", kind: "spread", legs: [["CA", "2Y"], ["US", "2Y"]]},
  {id: "ca_us_10y", name: "Canada − US 10Y", kind: "spread", legs: [["CA", "10Y"], ["US", "10Y"]]},
  {id: "us_eur_10y", name: "US − Euro AAA 10Y", kind: "spread", legs: [["US", "10Y"], ["EU", "10Y"]]},
  {id: "eu_2s10s", name: "Euro AAA 2s10s", kind: "spread", legs: [["EU", "10Y"], ["EU", "2Y"]]},
  {id: "uk_5s20s", name: "Gilt 5s20s", kind: "spread", legs: [["UK", "20Y"], ["UK", "5Y"]]},
  {id: "uk_us_10y", name: "UK − US 10Y", kind: "spread", legs: [["UK", "10Y"], ["US", "10Y"]]},
  {id: "jp_2s10s", name: "JGB 2s10s", kind: "spread", legs: [["JP", "10Y"], ["JP", "2Y"]]},
  {id: "jp_10s30s", name: "JGB 10s30s", kind: "spread", legs: [["JP", "30Y"], ["JP", "10Y"]]},
  {id: "us_jp_10y", name: "US − Japan 10Y", kind: "spread", legs: [["US", "10Y"], ["JP", "10Y"]]},
];
const RANGE_DAYS = {"1Y": 365, "2Y": 730, "5Y": 1826, "MAX": 1e6};

const CV = {
  panels: {}, sel: new Set(["US"]), dates: ["now", "1M", "1Y"], mode: "level", animate: true,
  spreads: [], spRange: "2Y", spKind: "spread", legs: null, mxCurve: "US", mxMode: "now",
  fs: null,  // "cv" or "sp" while that chart is full screen; its advanced options apply only then
};
// advanced options (full screen), saved between visits
const CV_ADV0 = {axis: "sqrt", smooth: "0", labels: "off", dots: "now", zero: "0"};
const SP_ADV0 = {show: "level", smooth: "0", bands: "off", from: "", to: ""};
const CV_ADV = {...CV_ADV0, ...JSON.parse(localStorage.getItem("cvAdv") || "{}")};
const SP_ADV = {...SP_ADV0, ...JSON.parse(localStorage.getItem("spAdv") || "{}")};
const cvA = () => CV.fs === "cv" ? CV_ADV : CV_ADV0;
const spA = () => CV.fs === "sp" ? SP_ADV : SP_ADV0;
// maturity axis: square root by default so the front end isn't squashed
const AXES = {sqrt: Math.sqrt, lin: y => y, log: y => Math.log10(Math.max(y, 1 / 52))};
// SVG path through points; smooth = monotone cubic (Fritsch-Carlson), which never overshoots between tenors
function pathD(P, smooth) {
  if (!smooth || P.length < 3) return P.map(([x, y], j) => `${j ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const n = P.length, d = [], m = [];
  for (let i = 0; i < n - 1; i++) d.push((P[i + 1][1] - P[i][1]) / (P[i + 1][0] - P[i][0] || 1e-9));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], h = a * a + b * b;
    if (h > 9) { const t = 3 / Math.sqrt(h); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  let out = `M${P[0][0].toFixed(1)} ${P[0][1].toFixed(1)}`;
  for (let i = 0; i < n - 1; i++) {
    const [x0, y0] = P[i], [x1, y1] = P[i + 1], h = (x1 - x0) / 3;
    out += ` C${(x0 + h).toFixed(1)} ${(y0 + m[i] * h).toFixed(1)} ${(x1 - h).toFixed(1)} ${(y1 - m[i + 1] * h).toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return out;
}

// ---------- small helpers
const SIGN = x => x > 0 ? "+" : x < 0 ? "−" : "";
const bp = (x, d = 0) => x == null || !isFinite(x) ? "—" : SIGN(+x.toFixed(d)) + num(Math.abs(x), d);
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = iso => { const [y, m, d] = iso.split("-"); return `${MON[+m - 1]} ${+d}, ${y}`; };
const ms = iso => Date.parse(iso + "T00:00:00Z");
function shiftISO(iso, key) {
  const d = new Date(ms(iso)), n = parseInt(key, 10);
  if (key.endsWith("W")) d.setUTCDate(d.getUTCDate() - 7 * n);
  else if (key.endsWith("M")) d.setUTCMonth(d.getUTCMonth() - n);
  else if (key.endsWith("Y")) d.setUTCFullYear(d.getUTCFullYear() - n);
  return d.toISOString().slice(0, 10);
}
// largest index whose date is on or before iso (-1 if none)
function idxAtOrBefore(dates, iso) {
  let lo = 0, hi = dates.length - 1, ans = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (dates[mid] <= iso) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
  return ans;
}
function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n || 1, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag, out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(+t.toFixed(10));
  return out;
}
function regime(d2, d10) {  // same rule as the Fixed income page
  if (d2 == null || d10 == null) return "";
  if (Math.abs(d2) < 3 && Math.abs(d10) < 3) return "Little changed";
  if (d2 >= 0 && d10 >= 0) return d2 > d10 ? "Bear flattening" : "Bear steepening";
  if (d2 <= 0 && d10 <= 0) return Math.abs(d2) > Math.abs(d10) ? "Bull steepening" : "Bull flattening";
  return d10 > d2 ? "Steepening twist" : "Flattening twist";
}
const tenorIdx = (p, label) => p.tenors.findIndex(t => t.label === label);
// value of one tenor at row i, looking back a few rows if that day is missing
function valAt(p, i, ti) {
  for (let k = i; k >= 0 && k > i - 6; k--) { const v = p.values[k][ti]; if (v != null) return v; }
  return null;
}
// the row for a date key ("now", "1M", or "d:2024-05-01")
function rowFor(p, key) {
  const last = p.dates.length - 1;
  if (key === "now") return last;
  const iso = key.startsWith("d:") ? key.slice(2) : shiftISO(p.dates[last], key);
  return idxAtOrBefore(p.dates, iso);
}
const dateLabel = key => key.startsWith("d:") ? fmtDate(key.slice(2)) : (DATE_KEYS.find(d => d[0] === key) || [, key])[1];

// ---------- load
async function loadPanel(c) {
  if (CV.panels[c]) return CV.panels[c];
  const p = await getJSON(`/api/macro/curvepanel?curve=${c}`);
  p.ms = p.dates.map(ms);
  CV.panels[c] = p;
  return p;
}
async function ensurePanels(list) {
  const res = await Promise.allSettled(list.map(loadPanel));
  const bad = list.filter((c, i) => res[i].status === "rejected");
  $("cvError").hidden = !bad.length;
  if (bad.length) $("cvError").textContent = `Couldn't load: ${bad.map(c => CURVES[c].name).join(", ")}. The source may be slow; try again in a minute.`;
}

// ---------- (A) curve overlay
function overlayLines() {
  const lines = [];
  for (const c of CV.sel) {
    const p = CV.panels[c]; if (!p) continue;
    const now = rowFor(p, "now");
    CV.dates.forEach((key, di) => {
      const i = rowFor(p, key); if (i < 0) return;
      const pts = p.tenors.map((t, ti) => {
        const v = valAt(p, i, ti), v0 = valAt(p, now, ti);
        const y = CV.mode === "level" ? v : (v == null || v0 == null ? null : (v0 - v) * 100);
        return y == null ? null : {x: AXES[cvA().axis](t.years), y, label: t.label, raw: v};
      }).filter(Boolean);
      if (CV.mode === "change" && key === "now") return;  // today's change vs itself is zero everywhere
      lines.push({curve: c, key, color: CURVES[c].color, dash: DASHES[di % DASHES.length], date: p.dates[i],
                  name: `${CURVES[c].short} ${dateLabel(key)}`, pts, bold: key === "now"});
    });
  }
  return lines;
}

function renderOverlay() {
  const svg = $("cvChart"), tip = $("cvTip"), lines = overlayLines(), A = cvA();
  const W = svg.clientWidth || 800, H = CV.fs === "cv" ? Math.max(300, svg.clientHeight) : 340, L = 44, R = 14, T = 12, B = 28;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const ys = lines.flatMap(l => l.pts.map(p => p.y)).concat(CV.mode === "change" ? [0] : []);
  if (!ys.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ax">Pick a curve and a date</text>`; $("cvLegend").innerHTML = ""; renderTable(); return; }
  let lo = Math.min(...ys), hi = Math.max(...ys); const pad = (hi - lo) * 0.1 || 0.2; lo -= pad; hi += pad;
  if (A.zero === "1" && CV.mode === "level") lo = Math.min(lo, 0);
  if (A.labels !== "off") hi += (hi - lo) * 0.04;  // room for the labels above the top line
  const xs = lines.flatMap(l => l.pts.map(p => p.x)), x0 = Math.min(...xs), x1 = Math.max(...xs);
  const X = x => L + (x1 > x0 ? (x - x0) / (x1 - x0) : 0.5) * (W - L - R), Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  // tenor ticks: the union of tenors on show, thinned so labels don't collide
  const ticks = [...new Map(lines.flatMap(l => l.pts).map(p => [p.label === "Long" ? "30Y" : p.label, p.x])).entries()].sort((a, b) => a[1] - b[1]);
  let lastX = -1e9; const xt = [];
  for (const [lab, x] of ticks) { if (X(x) - lastX >= 30) { xt.push([lab, x]); lastX = X(x); } }
  const dec = CV.mode === "level" ? (hi - lo < 2 ? 2 : 1) : 0;
  const grid = niceTicks(lo, hi, 5).map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/>
    <text class="ax" x="${L - 6}" y="${Y(t) + 3}" text-anchor="end">${num(t, dec)}${CV.mode === "level" ? "%" : ""}</text>`).join("");
  const xl = xt.map(([lab, x]) => `<line class="grid-l" x1="${X(x)}" x2="${X(x)}" y1="${T}" y2="${H - B}" opacity=".5"/><text class="ax" x="${X(x)}" y="${H - 8}" text-anchor="middle">${lab}</text>`).join("");
  const zero = CV.mode === "change" ? `<line x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}" stroke="var(--text-3)" stroke-dasharray="3 4"/>` : "";
  const anim = CV.animate && !REDUCED;
  const paths = lines.map((l, k) => {
    const d = pathD(l.pts.map(p => [X(p.x), Y(p.y)]), A.smooth === "1");
    const a = anim ? (l.dash ? `class="fade-in" style="animation-delay:${k * 90}ms"` : `pathLength="1" class="ln-draw" style="animation-delay:${k * 90}ms"`) : "";
    const dots = l.bold || A.dots === "all" || CV.mode === "change" && !l.dash ? l.pts.map(p => `<circle cx="${X(p.x)}" cy="${Y(p.y)}" r="2.8" fill="${l.color}" ${anim ? `class="dot-in" style="animation-delay:${300 + k * 90}ms"` : ""}/>`).join("") : "";
    const vl = A.labels === "all" || A.labels === "now" && l.bold ? l.pts.map(p => `<text class="ax cv-vl${l.bold ? " b" : ""}" x="${X(p.x).toFixed(1)}" y="${(Y(p.y) - 7).toFixed(1)}" text-anchor="middle">${CV.mode === "level" ? num(p.y, 2) : bp(p.y)}</text>`).join("") : "";
    return vl + `<path d="${d}" fill="none" stroke="${l.color}" stroke-width="${l.bold ? 2.4 : 1.6}" ${l.dash ? `stroke-dasharray="${l.dash}"` : ""} stroke-linejoin="round" opacity="${l.bold ? 1 : .85}" ${a}/>${dots}`;
  }).join("");
  svg.innerHTML = grid + xl + zero + paths + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
  CV.animate = false;
  registerChart(svg, {title: CV.mode === "level" ? "Yield curves" : "Yield curves, change vs today (bp)", kind: "line",
    x: ticks.map(t => t[0]), suffix: CV.mode === "level" ? "%" : " bp", dec: CV.mode === "level" ? 2 : 0,
    series: lines.map(l => ({name: `${l.name} (${l.date})`, values: ticks.map(([, x]) => l.pts.find(p => p.x === x)?.y ?? null)}))});

  const tenorsX = ticks.map(t => t[1]);
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * W;
    const x = tenorsX.reduce((b, t) => Math.abs(X(t) - px) < Math.abs(X(b) - px) ? t : b, tenorsX[0]);
    const cx = svg.querySelector(".cx"); cx.setAttribute("x1", X(x)); cx.setAttribute("x2", X(x)); cx.setAttribute("opacity", 1);
    const lab = ticks.find(t => t[1] === x)[0];
    tip.innerHTML = `<b>${esc(lab)}</b><br>` + lines.map(l => { const p = l.pts.find(q => Math.abs(q.x - x) < 1e-9); return p ?
      `<span style="color:${l.color}">●</span> ${esc(l.name)} <b>${CV.mode === "level" ? num(p.y, 2) + "%" : bp(p.y) + " bp"}</b>` : ""; }).filter(Boolean).join("<br>");
    tip.style.left = Math.min(Math.max(X(x) / W * r.width, 120), r.width - 120) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };

  $("cvLegend").innerHTML = lines.map(l => `<span><svg width="22" height="6"><line x1="0" x2="22" y1="3" y2="3" stroke="${l.color}" stroke-width="2.4" ${l.dash ? `stroke-dasharray="${l.dash}"` : ""}/></svg>${esc(l.name)} <small class="muted">${esc(fmtDate(l.date))}</small></span>`).join("");
  renderTable();
}

function renderTable() {
  const blocks = [];
  for (const c of CV.sel) {
    const p = CV.panels[c]; if (!p) continue;
    const now = rowFor(p, "now"), i2 = tenorIdx(p, "2Y"), i10 = tenorIdx(p, "10Y");
    const rows = CV.dates.map(key => ({key, i: rowFor(p, key)})).filter(r => r.i >= 0);
    const head = `<tr><th>${esc(CURVES[c].short)}</th>${p.tenors.map(t => `<th>${esc(t.label)}</th>`).join("")}<th>2s10s</th><th>Move to today</th></tr>`;
    const body = rows.map(({key, i}) => {
      const cells = p.tenors.map((t, ti) => {
        const v = valAt(p, i, ti), v0 = valAt(p, now, ti);
        if (key === "now" || v == null || v0 == null) return `<td>${v == null ? "—" : num(v, 2)}</td>`;
        const d = (v0 - v) * 100;
        return `<td>${num(v, 2)}<i class="${d > 0 ? "up" : d < 0 ? "down" : ""}">${bp(d)}</i></td>`;
      }).join("");
      const s = i2 >= 0 && i10 >= 0 && valAt(p, i, i10) != null && valAt(p, i, i2) != null ? (valAt(p, i, i10) - valAt(p, i, i2)) * 100 : null;
      const d2 = i2 >= 0 && key !== "now" ? (valAt(p, now, i2) - valAt(p, i, i2)) * 100 : null;
      const d10 = i10 >= 0 && key !== "now" ? (valAt(p, now, i10) - valAt(p, i, i10)) * 100 : null;
      return `<tr><td class="dl">${esc(dateLabel(key))}<small>${esc(fmtDate(p.dates[i]))}</small></td>${cells}<td>${bp(s)}</td><td class="rg">${key === "now" ? "" : esc(regime(d2, d10))}</td></tr>`;
    }).join("");
    blocks.push(`<table>${head}${body}</table>`);
  }
  $("cvTable").innerHTML = blocks.join("") + (blocks.length ? `<div class="footnote">Yields in %. Small figures are the change from that date to today in bp. "Move to today" classifies the 2Y and 10Y changes (bull = yields down, bear = yields up).</div>` : "");
}

function renderCurveChips() {
  $("cvCurves").innerHTML = Object.entries(CURVES).map(([k, c]) => `<button data-c="${k}" class="${CV.sel.has(k) ? "on" : ""}"><i style="background:${c.color}"></i>${esc(c.short)}</button>`).join("");
  const custom = CV.dates.filter(k => k.startsWith("d:"));
  $("cvDates").innerHTML = DATE_KEYS.map(([k, lab], i) => `<button data-d="${k}" class="${CV.dates.includes(k) ? "on" : ""}">${esc(lab)}</button>`).join("")
    + custom.map(k => `<button data-d="${k}" class="on">${esc(fmtDate(k.slice(2)))} <span class="x">×</span></button>`).join("");
}
async function updateOverlay() {
  renderCurveChips();
  await ensurePanels([...CV.sel]);
  CV.animate = true;
  renderOverlay();
}

// ---------- (B) spreads & butterflies
const WEIGHTS = {spread: [1, -1], fly: [-1, 2, -1]};
const legName = ([c, t]) => `${CURVES[c].short} ${t}`;
function spreadName(kind, legs) {
  const pre = PRESETS.find(p => p.kind === kind && JSON.stringify(p.legs) === JSON.stringify(legs));
  if (pre) return pre.name;
  if (kind === "fly") return legs[0][0] === legs[1][0] && legs[1][0] === legs[2][0]
    ? `${CURVES[legs[0][0]].short} ${legs.map(l => l[1]).join("/")} fly` : `Fly ${legs.map(legName).join(" / ")}`;
  return legs[0][0] === legs[1][0] ? `${CURVES[legs[0][0]].short} ${legs[1][1]}/${legs[0][1]}` : `${legName(legs[0])} − ${legName(legs[1])}`;
}
// daily history of a spread, in bp. Cross-country legs use each market's latest close on or before the date (max 5 days old).
function buildSpread(kind, legs) {
  const w = WEIGHTS[kind], ps = legs.map(([c]) => CV.panels[c]), tis = legs.map(([, t], k) => tenorIdx(ps[k], t));
  if (tis.some(i => i < 0)) return [];
  const base = ps[0], out = [];
  for (let i = 0; i < base.dates.length; i++) {
    const d = base.dates[i], m = base.ms[i];
    let sum = 0, ok = true;
    for (let k = 0; k < legs.length; k++) {
      const p = ps[k], j = p === base ? i : idxAtOrBefore(p.dates, d);
      if (j < 0 || m - p.ms[j] > 5 * 864e5) { ok = false; break; }
      const v = p.values[j][tis[k]];
      if (v == null) { ok = false; break; }
      sum += w[k] * v;
    }
    if (ok) out.push({t: d, ms: m, v: sum * 100});
  }
  return out;
}
function nextColor() { return SP_COLORS.find(c => !CV.spreads.some(s => s.color === c)) || SP_COLORS[CV.spreads.length % SP_COLORS.length]; }
async function addSpread(kind, legs, opts = {}) {
  const key = kind + JSON.stringify(legs);
  if (CV.spreads.some(s => s.key === key)) { if (!opts.quiet) flashRow(key); return; }
  if (CV.spreads.length >= 8) CV.spreads.shift();
  await ensurePanels([...new Set(legs.map(l => l[0]))]);
  if (legs.some(([c]) => !CV.panels[c])) return;
  const pts = buildSpread(kind, legs);
  if (!pts.length) return;
  CV.spreads.push({key, kind, legs, name: spreadName(kind, legs), color: nextColor(), pts, fresh: true});
  saveSpreads();
  renderSpreads(true);
  if (!opts.quiet) flashRow(key);
}
function flashRow(key) {
  const row = $("spTable").querySelector(`[data-key='${CSS.escape(key)}']`);
  if (row) replay(row, "changed");
}
function saveSpreads() { localStorage.setItem("cvSpreads", JSON.stringify(CV.spreads.map(s => ({kind: s.kind, legs: s.legs})))); }

function windowPts(pts) {
  if (!pts.length) return pts;
  const A = spA();
  if (A.from || A.to) {  // full screen's custom window
    const w = pts.filter(p => p.t >= (A.from || "0000") && p.t <= (A.to || "9999"));
    return w.length ? w : pts.slice(-1);
  }
  const from = pts.at(-1).ms - RANGE_DAYS[CV.spRange] * 864e5;
  return pts.slice(Math.max(0, pts.findIndex(p => p.ms >= from)));
}
function stats(s) {
  const w = windowPts(s.pts), cur = s.pts.at(-1);
  const at = key => { const i = idxAtOrBefore(s.pts.map(p => p.t), shiftISO(cur.t, key)); return i < 0 ? null : cur.v - s.pts[i].v; };
  const v = w.map(p => p.v), n = v.length, mean = v.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1));
  return {cur: cur.v, date: cur.t, w1: at("1W"), m1: at("1M"), m3: at("3M"), mean, min: Math.min(...v), max: Math.max(...v),
          z: sd ? (cur.v - mean) / sd : null, pct: v.filter(x => x <= cur.v).length / n * 100};
}

// what the chart draws (full screen options): a trailing moving average, and/or the change since the window's first day
function spView(w) {
  const A = spA(), n = +A.smooth;
  let out = w;
  if (n > 1) { let sum = 0; out = w.map((p, i) => { sum += p.v; if (i >= n) sum -= w[i - n].v; return {...p, v: sum / Math.min(i + 1, n)}; }); }
  if (A.show === "chg" && out.length) { const b = out[0].v; out = out.map(p => ({...p, v: p.v - b})); }
  return out;
}
function renderSpreads(animate) {
  const svg = $("spChart"), tip = $("spTip"), list = CV.spreads.map(s => ({...s, w: spView(windowPts(s.pts))})), A = spA();
  const W = svg.clientWidth || 800, H = CV.fs === "sp" ? Math.max(300, svg.clientHeight) : 320, L = 44, R = 14, T = 12, B = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (!list.length) {
    svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ax">Add a spread above, pick a preset, or click a cell in the matrix below</text>`;
    $("spTable").innerHTML = ""; return;
  }
  const t0 = Math.min(...list.map(s => s.w[0].ms)), t1 = Math.max(...list.map(s => s.w.at(-1).ms));
  // mean and standard deviation of each drawn line over the window, for the bands
  const k = +A.bands || 0, band = A.bands === "off" ? [] : list.map(s => {
    const v = s.w.map(p => p.v), n = v.length, mean = v.reduce((a, b) => a + b, 0) / n;
    return {s, mean, sd: Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, n - 1))};
  });
  const ys = list.flatMap(s => s.w.map(p => p.v)).concat([0], band.flatMap(b => [b.mean - k * b.sd, b.mean + k * b.sd]));
  let lo = Math.min(...ys), hi = Math.max(...ys); const pad = (hi - lo) * 0.08 || 5; lo -= pad; hi += pad;
  const X = m => L + (t1 > t0 ? (m - t0) / (t1 - t0) : 0.5) * (W - L - R), Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const grid = niceTicks(lo, hi, 5).map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/>
    <text class="ax" x="${L - 6}" y="${Y(t) + 3}" text-anchor="end">${num(t, 0)}</text>`).join("");
  // x labels: months or years depending on span
  const span = (t1 - t0) / 864e5, xl = [], d = new Date(t0); d.setUTCDate(1);
  const stepM = span > 1500 ? 12 : span > 700 ? 6 : span > 300 ? 3 : 1;
  d.setUTCMonth(Math.ceil(d.getUTCMonth() / stepM) * stepM);
  for (; d.getTime() <= t1; d.setUTCMonth(d.getUTCMonth() + stepM)) {
    if (d.getTime() < t0) continue;
    const lab = stepM === 12 ? String(d.getUTCFullYear()) : `${MON[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
    xl.push(`<text class="ax" x="${X(d.getTime())}" y="${H - 8}" text-anchor="middle">${lab}</text>`);
  }
  const bands = band.map(({s, mean, sd}) => {
    const x0 = X(s.w[0].ms), x1 = X(s.w.at(-1).ms);
    return (k ? `<rect x="${x0}" width="${Math.max(0, x1 - x0)}" y="${Y(mean + k * sd)}" height="${Math.max(0, Y(mean - k * sd) - Y(mean + k * sd))}" fill="${s.color}" opacity=".09"/>` : "")
      + `<line x1="${x0}" x2="${x1}" y1="${Y(mean)}" y2="${Y(mean)}" stroke="${s.color}" stroke-dasharray="5 4" opacity=".75"/>`;
  }).join("");
  const anim = animate && !REDUCED;
  const paths = list.map((s, k) => {
    const pts = s.w, step = Math.max(1, Math.floor(pts.length / (W * 1.5)));
    const dd = pts.filter((p, i) => i % step === 0 || i === pts.length - 1).map((p, i) => `${i ? "L" : "M"}${X(p.ms).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(" ");
    const last = pts.at(-1);
    return `<path d="${dd}" fill="none" stroke="${s.color}" stroke-width="1.8" stroke-linejoin="round" ${anim && (s.fresh || animate === "all") ? `pathLength="1" class="ln-draw" style="animation-delay:${k * 60}ms"` : ""}/>
      <circle cx="${X(last.ms)}" cy="${Y(last.v)}" r="3.2" fill="${s.color}"/>`;
  }).join("");
  svg.innerHTML = grid + xl.join("") + `<line x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}" stroke="var(--text-2)" stroke-width="1" opacity=".6"/>`
    + `<text class="ax" x="${W - R}" y="${Y(0) - 4}" text-anchor="end">0</text>` + bands + paths
    + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
  CV.spreads.forEach(s => { s.fresh = false; });
  const days = [...new Set(list.flatMap(s => s.w.map(p => p.ms)))].sort((a, b) => a - b);
  registerChart(svg, {title: "Spreads & butterflies (bp)", kind: "line", x: days.map(m => new Date(m).toISOString().slice(0, 10)), suffix: " bp", dec: 1,
    series: list.map(s => { const by = new Map(s.w.map(p => [p.ms, p.v])); return {name: spreadName(s.kind, s.legs), values: days.map(m => by.get(m) ?? null)}; })});
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * W;
    const m = t0 + Math.max(0, Math.min(1, (px - L) / (W - L - R))) * (t1 - t0);
    const iso = new Date(m).toISOString().slice(0, 10);
    const cx = svg.querySelector(".cx"); cx.setAttribute("x1", X(m)); cx.setAttribute("x2", X(m)); cx.setAttribute("opacity", 1);
    tip.innerHTML = `<b>${esc(fmtDate(iso))}</b><br>` + list.map(s => {
      const i = idxAtOrBefore(s.w.map(p => p.t), iso); return i < 0 ? "" : `<span style="color:${s.color}">●</span> ${esc(s.name)} <b>${bp(s.w[i].v)} bp</b>`;
    }).filter(Boolean).join("<br>");
    tip.style.left = Math.min(Math.max(X(m) / W * r.width, 120), r.width - 120) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };

  const cell = (x, d = 0) => `<td class="${x > 0 ? "up" : x < 0 ? "down" : ""}">${bp(x, d)}</td>`;
  $("spTable").innerHTML = `<table><tr><th></th><th>Now (bp)</th><th>1W</th><th>1M</th><th>3M</th><th>Mean</th><th>Low</th><th>High</th><th>z-score</th><th>Percentile</th><th>Range</th><th></th></tr>`
    + list.map(s => {
      const st = stats(s), pos = st.max > st.min ? (st.cur - st.min) / (st.max - st.min) * 100 : 50;
      const zc = st.z == null ? "" : Math.abs(st.z) >= 2 ? "hot" : Math.abs(st.z) >= 1 ? "warm" : "";
      return `<tr data-key='${esc(s.key)}'><td class="nm"><i style="background:${s.color}"></i>${esc(s.name)}<small>${esc(s.legs.map(legName).join(" · "))}</small></td>
        <td><b>${bp(st.cur)}</b></td>${cell(st.w1)}${cell(st.m1)}${cell(st.m3)}<td>${bp(st.mean)}</td><td>${bp(st.min)}</td><td>${bp(st.max)}</td>
        <td><span class="z ${zc}">${st.z == null ? "—" : SIGN(+st.z.toFixed(1)) + num(Math.abs(st.z), 1)}</span></td><td>${num(st.pct, 0)}%</td>
        <td><span class="snap-bar"><em style="left:${pos.toFixed(1)}%;background:${s.color}"></em></span></td>
        <td><button class="icon-btn sm" data-rm="${esc(s.key)}" aria-label="Remove">✕</button></td></tr>`;
    }).join("") + `</table>`;
}

// leg pickers
function legSelect(k, [c, t]) {
  const p = CV.panels[c];
  const tenors = p ? p.tenors.map(x => x.label) : [t];
  return `<div class="leg"><span class="ctl-l">${CV.spKind === "fly" ? ["Wing", "Body ×2", "Wing"][k] : ["Leg A", "minus leg B"][k]}</span>
    <select data-leg="${k}" data-part="c">${Object.keys(CURVES).map(x => `<option value="${x}" ${x === c ? "selected" : ""}>${CURVES[x].short}</option>`).join("")}</select>
    <select data-leg="${k}" data-part="t">${tenors.map(x => `<option ${x === t ? "selected" : ""}>${x}</option>`).join("")}</select></div>`;
}
function renderLegs() {
  $("spLegs").innerHTML = CV.legs.map((l, k) => legSelect(k, l)).join(`<span class="op">${CV.spKind === "fly" ? "" : "−"}</span>`);
}
function defaultLegs(kind) { return kind === "fly" ? [["US", "2Y"], ["US", "5Y"], ["US", "10Y"]] : [["US", "10Y"], ["US", "2Y"]]; }

// ---------- (C) spread matrix
function renderMatrix() {
  const p = CV.panels[CV.mxCurve];
  if (!p) { $("mx").innerHTML = `<div class="empty">Loading…</div>`; return; }
  const n = p.tenors.length, now = p.dates.length - 1, m1 = rowFor(p, "1M"), from = idxAtOrBefore(p.dates, shiftISO(p.dates[now], "2Y"));
  const val = (i, a, b) => { const x = valAt(p, i, a), y = valAt(p, i, b); return x == null || y == null ? null : (x - y) * 100; };
  const cellV = (a, b) => {
    const cur = val(now, a, b);
    if (cur == null) return null;
    if (CV.mxMode === "now") return cur;
    if (CV.mxMode === "m1") { const old = m1 < 0 ? null : val(m1, a, b); return old == null ? null : cur - old; }
    const v = []; for (let i = Math.max(0, from); i <= now; i++) { const x = val(i, a, b); if (x != null) v.push(x); }
    const mean = v.reduce((s, x) => s + x, 0) / v.length, sd = Math.sqrt(v.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, v.length - 1));
    return sd ? (cur - mean) / sd : null;
  };
  const grid = []; let mx = 0;
  for (let a = 1; a < n; a++) { grid[a] = []; for (let b = 0; b < a; b++) { const v = cellV(a, b); grid[a][b] = v; if (v != null) mx = Math.max(mx, Math.abs(v)); } }
  const lim = CV.mxMode === "z" ? Math.max(2, mx) : mx || 1, dec = CV.mxMode === "z" ? 1 : 0;
  const bg = v => { if (v == null) return ""; const a = Math.min(1, Math.abs(v) / lim) * 0.75; return `background:color-mix(in srgb, ${v >= 0 ? "var(--up)" : "var(--down)"} ${(a * 100).toFixed(0)}%, transparent)`; };
  const T = p.tenors.map(t => t.label);
  $("mx").innerHTML = `<table><tr><th class="corner">${esc(CURVES[CV.mxCurve].short)}<small>row − column</small></th>${T.slice(0, -1).map(t => `<th>${t}</th>`).join("")}</tr>`
    + T.slice(1).map((ta, r) => { const a = r + 1; return `<tr><th>${ta}</th>${T.slice(0, -1).map((tb, b) => b >= a ? `<td class="na"></td>`
      : `<td style="${bg(grid[a][b])}" data-a="${ta}" data-b="${tb}" title="${esc(CURVES[CV.mxCurve].short)} ${ta} − ${tb}: click to chart">${grid[a][b] == null ? "—" : bp(grid[a][b], dec)}</td>`).join("")}</tr>`; }).join("")
    + `</table><div class="footnote">${CV.mxMode === "now" ? "Current spread, bp. Green = row tenor yields more (upward slope)." : CV.mxMode === "m1" ? "Change over the last month, bp. Green = steepened, red = flattened." : "Current spread vs its 2-year average, in standard deviations. Beyond ±2 is unusual."} As of ${esc(fmtDate(p.dates[now]))}.</div>`;
}
async function updateMatrix() {
  $("mxCurve").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.c === CV.mxCurve));
  await ensurePanels([CV.mxCurve]);
  renderMatrix();
}

// ---------- wiring
// segmented control: mark the clicked button and hand it to fn
function onSeg(id, fn) {
  $(id).addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    $(id).querySelectorAll(":scope > button").forEach(x => x.classList.toggle("on", x === b));
    fn(b);
  });
}
// Saves the overlay's curves, dates and mode. Top level (it was a const inside init()): applyCurveAction, the AI
// assistant's handler, calls it too and threw "persist is not defined" when it changed the dates or the mode.
function cvPersist() {
  localStorage.setItem("cvOverlay", JSON.stringify({sel: [...CV.sel], dates: CV.dates, mode: CV.mode}));
}
// ---------- full screen (the overlay card or the spreads section) with the advanced options beside the chart
const FS_EL = {cv: "cvCard", sp: "spreads"};
let fsPh = null, fsBg = null;
function fsRender(which) {
  if (which === "cv") { CV.animate = true; renderOverlay(); } else renderSpreads("all");
}
function setFs(which) {
  const cur = CV.fs;
  if (cur === which) return;
  if (cur) {  // leave
    const el = $(FS_EL[cur]), bg = fsBg, ph = fsPh;
    fsBg = fsPh = null; CV.fs = null;
    const done = () => {
      el.classList.remove("cv-fs"); ph?.remove(); bg?.remove();
      document.body.style.overflow = "";
      syncFsBtns(); fsRender(cur);
    };
    bg?.classList.remove("show");
    if (REDUCED || !el.animate) done();
    else el.animate([{opacity: 1, transform: "none"}, {opacity: 0, transform: "scale(.975)"}], {duration: 180, easing: "ease-in"}).finished.then(done, done);
  }
  if (!which) return;
  const el = $(FS_EL[which]);
  fsPh = document.createElement("div"); fsPh.style.height = el.offsetHeight + "px";  // holds the page's place
  el.after(fsPh);
  fsBg = document.createElement("div"); fsBg.className = "tc-backdrop"; document.body.appendChild(fsBg);
  requestAnimationFrame(() => fsBg?.classList.add("show"));
  document.body.style.overflow = "hidden";
  el.classList.add("cv-fs"); CV.fs = which;
  syncFsBtns(); syncAdv();
  fsRender(which);
  if (!REDUCED && el.animate) el.animate([{opacity: 0, transform: "scale(.975)"}, {opacity: 1, transform: "none"}], {duration: 260, easing: "cubic-bezier(.2,.8,.2,1)"});
}
function syncFsBtns() {
  document.querySelectorAll("[data-fs]").forEach(b => {
    const on = CV.fs === b.dataset.fs;
    b.classList.toggle("on", on);
    b.querySelector("span").textContent = on ? "Exit full screen" : "Full screen";
  });
}
function syncAdv() {
  const mark = (id, v) => $(id).querySelectorAll(":scope > button").forEach(b => b.classList.toggle("on", b.dataset.v === String(v)));
  mark("cvAxis", CV_ADV.axis); mark("cvSmooth", CV_ADV.smooth); mark("cvLabels", CV_ADV.labels); mark("cvDots", CV_ADV.dots); mark("cvZero", CV_ADV.zero);
  mark("spShow", SP_ADV.show); mark("spSmooth", SP_ADV.smooth); mark("spBands", SP_ADV.bands);
  $("spFrom").value = SP_ADV.from; $("spTo").value = SP_ADV.to;
  $("spWinReset").hidden = !(SP_ADV.from || SP_ADV.to);
  $("spRanges").classList.toggle("dim", CV.fs === "sp" && !!(SP_ADV.from || SP_ADV.to));
}
function initFs() {
  document.querySelectorAll("[data-fs]").forEach(b => b.addEventListener("click", () => setFs(CV.fs === b.dataset.fs ? null : b.dataset.fs)));
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && CV.fs && !e.target.closest?.("input, select, textarea")) setFs(null);
  });
  const opt = (id, obj, key, store) => onSeg(id, b => {
    obj[key] = b.dataset.v; localStorage.setItem(store, JSON.stringify(obj));
    if (store === "cvAdv") { CV.animate = true; renderOverlay(); } else renderSpreads("all");
  });
  opt("cvAxis", CV_ADV, "axis", "cvAdv"); opt("cvSmooth", CV_ADV, "smooth", "cvAdv"); opt("cvLabels", CV_ADV, "labels", "cvAdv");
  opt("cvDots", CV_ADV, "dots", "cvAdv"); opt("cvZero", CV_ADV, "zero", "cvAdv");
  opt("spShow", SP_ADV, "show", "spAdv"); opt("spSmooth", SP_ADV, "smooth", "spAdv"); opt("spBands", SP_ADV, "bands", "spAdv");
  const today = new Date().toISOString().slice(0, 10);
  ["spFrom", "spTo"].forEach(id => { $(id).max = today; });
  const win = () => {
    SP_ADV.from = $("spFrom").value; SP_ADV.to = $("spTo").value;
    if (SP_ADV.from && SP_ADV.to && SP_ADV.from > SP_ADV.to) [SP_ADV.from, SP_ADV.to] = [SP_ADV.to, SP_ADV.from];
    localStorage.setItem("spAdv", JSON.stringify(SP_ADV)); syncAdv(); renderSpreads("all");
  };
  $("spFrom").addEventListener("change", win); $("spTo").addEventListener("change", win);
  $("spWinReset").onclick = () => { $("spFrom").value = $("spTo").value = ""; win(); };
  syncAdv();
}

function init() {
  initHeader();
  const open = marketOpen();
  $("mktDot").className = "dot" + (open ? " open" : "");
  $("mktText").textContent = open ? "US market open" : "US market closed";

  const q = new URLSearchParams(location.search);
  if (q.get("c") && CURVES[q.get("c")]) { CV.sel = new Set([q.get("c")]); CV.mxCurve = q.get("c"); }
  const saved = JSON.parse(localStorage.getItem("cvOverlay") || "null");
  if (saved && !q.get("c")) { CV.sel = new Set(saved.sel.filter(c => CURVES[c])); CV.dates = saved.dates; CV.mode = saved.mode || "level"; }
  if (!CV.sel.size) CV.sel.add("US");
  document.querySelectorAll("#cvMode button").forEach(b => b.classList.toggle("on", b.dataset.m === CV.mode));

  $("cvCurves").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const c = b.dataset.c;
    if (CV.sel.has(c) && CV.sel.size > 1) CV.sel.delete(c); else CV.sel.add(c);
    cvPersist(); updateOverlay();
  });
  $("cvDates").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const k = b.dataset.d;
    if (CV.dates.includes(k)) { if (CV.dates.length > 1) CV.dates = CV.dates.filter(x => x !== k); }
    else CV.dates = [...CV.dates, k].sort((a, b) => DATE_KEYS.findIndex(d => d[0] === a) - DATE_KEYS.findIndex(d => d[0] === b));
    cvPersist(); updateOverlay();
  });
  $("cvDate").max = new Date().toISOString().slice(0, 10);
  $("cvDate").min = new Date(Date.now() - 6 * 365 * 864e5).toISOString().slice(0, 10);
  const addDate = () => {
    const v = $("cvDate").value; if (!v) return;
    const k = "d:" + v; if (!CV.dates.includes(k) && CV.dates.length < 8) CV.dates.push(k);
    cvPersist(); updateOverlay();
  };
  $("cvDateAdd").onclick = addDate;
  $("cvDate").addEventListener("keydown", e => { if (e.key === "Enter") addDate(); });
  onSeg("cvMode", b => { CV.mode = b.dataset.m; cvPersist(); CV.animate = true; renderOverlay(); });

  // spreads
  CV.legs = defaultLegs("spread");
  onSeg("spKind", b => { if (b.dataset.k === CV.spKind) return; CV.spKind = b.dataset.k; CV.legs = defaultLegs(CV.spKind); renderLegs(); });
  $("spLegs").addEventListener("change", async e => {
    const s = e.target.closest("select"); if (!s) return;
    const k = +s.dataset.leg;
    if (s.dataset.part === "c") {
      await ensurePanels([s.value]);
      const p = CV.panels[s.value]; if (!p) return;
      const want = CV.legs[k][1], labels = p.tenors.map(t => t.label);
      CV.legs[k] = [s.value, labels.includes(want) ? want : labels.includes("10Y") ? "10Y" : labels.at(-1)];
    } else CV.legs[k] = [CV.legs[k][0], s.value];
    renderLegs();
  });
  $("spAdd").onclick = () => addSpread(CV.spKind, CV.legs.map(l => [...l]));
  $("spPresets").innerHTML = PRESETS.map(p => `<button data-p="${p.id}">${esc(p.name)}</button>`).join("");
  $("spPresets").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const p = PRESETS.find(x => x.id === b.dataset.p); addSpread(p.kind, p.legs);
  });
  onSeg("spRanges", b => {
    CV.spRange = b.dataset.r;
    if (CV.fs === "sp" && (SP_ADV.from || SP_ADV.to)) { SP_ADV.from = SP_ADV.to = ""; localStorage.setItem("spAdv", JSON.stringify(SP_ADV)); syncAdv(); }  // a range button replaces the custom window
    renderSpreads("all");
  });
  document.querySelectorAll("#spRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === CV.spRange));
  $("spTable").addEventListener("click", e => {
    const b = e.target.closest("[data-rm]"); if (!b) return;
    CV.spreads = CV.spreads.filter(s => s.key !== b.dataset.rm); saveSpreads(); renderSpreads(false);
  });

  // matrix
  onSeg("mxCurve", b => { CV.mxCurve = b.dataset.c; updateMatrix(); });
  onSeg("mxMode", b => { CV.mxMode = b.dataset.m; renderMatrix(); });
  $("mx").addEventListener("click", e => {
    const td = e.target.closest("td[data-a]"); if (!td) return;
    addSpread("spread", [[CV.mxCurve, td.dataset.a], [CV.mxCurve, td.dataset.b]]);
    $("spreads").scrollIntoView({behavior: REDUCED ? "auto" : "smooth", block: "start"});
  });

  initFs();
  let resize;
  window.addEventListener("resize", () => { clearTimeout(resize); resize = setTimeout(() => { renderOverlay(); renderSpreads(false); }, 200); });

  // first paint: overlay, then saved spreads (or a sensible default), then the matrix
  renderLegs();
  updateOverlay().then(async () => {
    renderLegs();
    const savedSp = JSON.parse(localStorage.getItem("cvSpreads") || "null");
    const start = savedSp && savedSp.length ? savedSp : [PRESETS[0], PRESETS[6]].map(p => ({kind: p.kind, legs: p.legs}));
    for (const s of start) await addSpread(s.kind, s.legs, {quiet: true});
    const pre = PRESETS.find(p => p.id === q.get("s"));
    if (pre) {
      await addSpread(pre.kind, pre.legs);
      requestAnimationFrame(() => $("spreads").scrollIntoView({behavior: REDUCED ? "auto" : "smooth"}));
    }
    renderSpreads("all");
    updateMatrix();
    const pendCv = window.consumeAiAction?.("update_curve_analyzer");
    if (pendCv) applyCurveAction(pendCv);
  });
}

async function applyCurveAction(act) {
  if (!act) return;
  let needOverlay = false;
  if (Array.isArray(act.curves) && act.curves.length) {
    const valid = act.curves.filter(c => CURVES[c]);
    if (valid.length) { CV.sel = new Set(valid); needOverlay = true; }
  }
  if (Array.isArray(act.dates) && act.dates.length) {
    CV.dates = act.dates;
    needOverlay = true;
  }
  if (act.mode && (act.mode === "level" || act.mode === "chg")) {
    CV.mode = act.mode;
    document.querySelectorAll("#cvMode button").forEach(b => b.classList.toggle("on", b.dataset.m === CV.mode));
    needOverlay = true;
  }
  if (needOverlay) { cvPersist(); await updateOverlay(); }
  if (act.preset_spread) {
    const p = PRESETS.find(x => x.id === act.preset_spread);
    if (p) await addSpread(p.kind, p.legs);
  }
}
window.CurvePanel = { applyAction: applyCurveAction };
init();
