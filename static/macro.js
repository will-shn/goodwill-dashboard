import {drawChart} from "/lib/charts.js";
import {registerChart} from "/lib/export.js";
import {$, RANGE_LABEL, cls, esc, getJSON, marketOpen, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, replay, reveal, riseChildren, setPill} from "/lib/motion.js";

// Shared by the Fixed income tab (rates.html: cycle read, curves, Fed path, key spreads, rates/credit tiles)
// and the FX & Commodities tab (cc.html: oil curve, movers, FX/commodity/risk tiles). <body data-page> picks which.

const M = {items: {}, curves: null, open: null, range: "1Y"};
const PAGE = document.body.dataset.page || "fi";
const PAGE_SECTIONS = {fi: ["cb", "growth", "inflation", "labour", "rates", "intl", "sovereign", "credit"], cc: ["fx", "commod", "risk"]}[PAGE];
const has = id => !!document.getElementById(id);
export const SIGN = x => x > 0 ? "+" : x < 0 ? "−" : "";
export const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = iso => { const [y, m] = iso.split("-"); return `${MON[+m - 1]} ${y.slice(2)}`; };

// ---------- formatting
function fmtVal(it, v = it.value) {
  if (v == null) return "—";
  const s = num(v, it.dec);
  return it.unit === "%" ? s + "%" : it.unit === "bp" ? s + " bp" : it.unit === "K" ? s + "K" : it.unit === "M" ? s + "M" : s;
}
function fmtChg(it, c) {
  if (c == null) return "—";
  const shown = it.chg === "pct" ? 2 : it.chg === "bp" ? 0 : it.chg === "pp" ? Math.max(it.dec, 1) : it.dec;
  if (Math.abs(c) < 0.5 * 10 ** -shown) c = 0;  // don't show "−0.0"
  if (it.chg === "pct") return pct(c);
  if (it.chg === "bp") return SIGN(c) + num(Math.abs(c), 0) + " bp";
  if (it.chg === "pp") return SIGN(c) + num(Math.abs(c), Math.max(it.dec, 1)) + " pp";
  const suffix = {K: "K", M: "M", bp: " bp"}[it.unit] || "";
  return SIGN(c) + num(Math.abs(c), it.dec) + suffix;
}
function change(it, last, prev) {  // mirrors macro._change on the server
  if (last == null || prev == null) return null;
  if (it.chg === "pct") return prev ? (last / prev - 1) * 100 : null;
  if (it.chg === "bp" && it.unit === "%") return (last - prev) * 100;
  return last - prev;
}
const daily = it => it.freq === "D" || it.freq === "W";
function asOf(it) {
  if (!it.date) return "";
  const d = new Date(it.date + "T12:00:00");
  if (it.freq === "Q") return `Q${Math.floor(d.getMonth() / 3) + 1} ${d.getFullYear()}`;
  if (it.freq === "M") return d.toLocaleDateString("en-CA", {month: "short", year: "numeric"});
  return d.toLocaleDateString("en-CA", {month: "short", day: "numeric"});
}
// Price changes get green/red. For yields, spreads and data, direction isn't good or bad by itself.
const chgCls = (it, c) => it.chg === "pct" ? cls(c) : "";

// ---------- small charts
function spark(values, anim) {
  const v = values.filter(x => x != null);
  if (v.length < 2) return "";
  const lo = Math.min(...v), hi = Math.max(...v), span = hi - lo || 1, W = 200, H = 34;
  const d = values.map((x, i) => x == null ? null : `${i / (values.length - 1) * W},${(2 + (1 - (x - lo) / span) * (H - 4)).toFixed(1)}`)
    .filter(Boolean).join(" L");
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="M${d}" fill="none" stroke="var(--accent)" stroke-width="1.6" vector-effect="non-scaling-stroke" ${anim ? 'pathLength="1" class="ln-spark"' : ""}/></svg>`;
}

export function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag, out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(+t.toFixed(10));
  return out;
}

// Category x-axis line chart (curves, futures strips). series: [{name, values, color, dash}]
function lineChart(svg, tip, labels, series, opts = {}) {
  const W = svg.clientWidth || 400, H = 200, L = 40, R = 10, T = 10, B = 24, dec = opts.dec ?? 2;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const all = series.flatMap(s => s.values).filter(v => v != null).concat(opts.hline != null ? [opts.hline] : []);
  if (!all.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ax">No data</text>`; return; }
  let lo = Math.min(...all), hi = Math.max(...all);
  const padv = (hi - lo) * 0.12 || 0.25; lo -= padv; hi += padv;
  const X = i => L + (labels.length < 2 ? (W - L - R) / 2 : i / (labels.length - 1) * (W - L - R));
  const Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const grid = niceTicks(lo, hi, 4).map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/>
    <text class="ax" x="${L - 6}" y="${Y(t) + 3}" text-anchor="end">${num(t, Math.abs(hi - lo) < 2 ? 2 : 1)}</text>`).join("");
  const every = Math.max(1, Math.ceil(labels.length / Math.max(1, Math.floor((W - L - R) / 46))));
  const xl = labels.map((l, i) => i % every && i !== labels.length - 1 ? "" :
    `<text class="ax" x="${X(i)}" y="${H - 6}" text-anchor="middle">${esc(l)}</text>`).join("");
  const path = vals => vals.map((v, i) => v == null ? null : [X(i), Y(v)]).filter(Boolean)
    .map(([x, y], k) => `${k ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join(" ");
  const anim = opts.animate && !REDUCED;
  const lines = series.map((s, k) => `<path d="${path(s.values)}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round"
      ${anim ? (s.dash ? `class="fade-in" style="animation-delay:${k * 150}ms"` : `pathLength="1" class="ln-draw" style="animation-delay:${k * 150}ms"`) : ""}/>
    ${s.dots ? s.values.map((v, i) => v == null ? "" : `<circle cx="${X(i)}" cy="${Y(v)}" r="2.6" fill="${s.color}" ${anim ? `class="dot-in" style="animation-delay:${300 + i * 40}ms"` : ""}/>`).join("") : ""}`).join("");
  const hline = opts.hline != null ? `<line x1="${L}" x2="${W - R}" y1="${Y(opts.hline)}" y2="${Y(opts.hline)}" stroke="#ff9f0a" stroke-dasharray="4 4"/>` : "";
  svg.innerHTML = grid + xl + hline + lines + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
  registerChart(svg, {title: opts.title, kind: "line", x: labels, suffix: opts.suffix, dec,
    series: series.map(s => ({name: s.name, values: s.values})).concat(opts.hline != null ? [{name: opts.hlineName || "Reference", values: labels.map(() => opts.hline)}] : [])});
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(labels.length - 1, Math.round((x - L) / (W - L - R) * (labels.length - 1))));
    const cx = svg.querySelector(".cx"); cx.setAttribute("x1", X(i)); cx.setAttribute("x2", X(i)); cx.setAttribute("opacity", 1);
    tip.innerHTML = `<b>${esc(labels[i])}</b> ` + series.filter(s => s.values[i] != null)
      .map(s => `<span style="color:${s.color}">●</span> ${esc(s.name)} ${num(s.values[i], dec)}${opts.suffix || ""}`).join(" &nbsp;");
    tip.style.left = Math.min(Math.max(X(i) / W * r.width, 110), r.width - 110) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };
}

// ---------- cycle read
// Each card is a fixed rule applied to one measure. The verdict, the rule table in the popup and the threshold
// lines on its chart all come from the same definition, so what you see is exactly how the label was decided.
// bands: checked in order; the first band whose `below` is greater than the measure wins (the last has no limit).
const CY_REGIONS = [
  {id: "US", name: "United States", bank: "Federal Reserve"}, {id: "CA", name: "Canada", bank: "Bank of Canada"},
  {id: "EU", name: "Euro area", bank: "ECB"}, {id: "UK", name: "United Kingdom", bank: "Bank of England"},
  {id: "JP", name: "Japan", bank: "Bank of Japan"},
];
const CURVE_REGIMES = [["Bear steepening", "Yields up, long end up more"], ["Bear flattening", "Yields up, front end up more"],
  ["Bull steepening", "Yields down, front end down more"], ["Bull flattening", "Yields down, long end down more"],
  ["Steepening twist", "Front end down, long end up"], ["Flattening twist", "Front end up, long end down"],
  ["Little changed", "Both moved less than 3 bp"]];
const CURVE_ABOUT = "Bear means yields rose (prices fell), bull means they fell. Steepening widens the long-minus-short gap; flattening narrows it. Front-end moves mostly reflect expected policy; long-end moves add growth, inflation and term premium.";
// The same rule families are applied to every region so the rows can be compared side by side.
const cyGrowthCLI = (region, metric, place, inputs) => ({key: region + ".growth", region, k: "Growth", metric,
  measure: `OECD composite leading indicator for ${place} (amplitude adjusted)`,
  bands: [{below: 98.5, v: "Contraction risk", t: "bad"}, {below: 99.5, v: "Below trend", t: "warn"},
          {below: 100.5, v: "Near trend", t: "good"}, {v: "Above trend", t: "good"}],
  about: "Built by the OECD from forward-looking monthly series (orders, confidence, financial conditions) to anticipate turning points 6–9 months ahead. 100 is the long-run trend; the further below, the weaker the outlook.",
  inputs, line: g => `Leading indicator ${num(g(metric).value, 1)} (100 = trend), ${fmtChg(g(metric), g(metric).changes?.["3M"])} over 3 months.`});
const cyInflation = (region, metric, measure, about, inputs) => ({key: region + ".inflation", region, k: "Inflation", metric, measure,
  bands: [{below: 1.5, v: "Below target", t: "warn"}, {below: 2.5, v: "Near target", t: "good"}, {v: "Above target", t: "warn"}],
  about, inputs, line: g => `${g(metric).label} ${fmtVal(g(metric))} vs a 2% target.`});
const cyLabour = (region, metric, unemp, inputs, about) => ({key: region + ".labour", region, k: "Labour", metric,
  measure: "Sahm-style indicator: rise in 3-month average unemployment above its 12-month low",
  bands: [{below: 0.3, v: "Solid", t: "good"}, {below: 0.5, v: "Softening", t: "warn"}, {v: "Recession signal", t: "bad"}],
  about: about || "The Sahm rule: when the 3-month average unemployment rate rises 0.5 points above its low of the past year, a recession has usually begun. Built for the US; applied elsewhere it's a rough guide, since labour markets differ.",
  inputs, line: g => `Indicator ${num(g(metric).value, 2)} (trigger 0.50); unemployment ${fmtVal(g(unemp))}.`});
const cyPolicy = (region, metric, bank, measure, inputs, extra = "") => ({key: region + ".policy", region, k: "Policy priced", metric, measure,
  bands: [{below: -25, v: `${bank} cuts priced`, t: ""}, {below: 25, v: `${bank} on hold`, t: ""}, {v: `${bank} hikes priced`, t: ""}],
  about: "A short-dated government yield roughly averages the policy rate investors expect over its life. Well below today's rate means cuts are priced; well above means hikes. Term premium blurs this a little." + extra,
  inputs, line: g => `${g(metric).label}: ${fmtVal(g(metric))}.`});
const cyCurve = (region, metric, front, long, fl, ll, inputs) => ({key: region + ".curve", region, k: "Curve, past month", metric, curve: true,
  legs: [front, long], legNames: [fl, ll], measure: `1-month change in the ${fl} and ${ll} yields`, regimes: CURVE_REGIMES, about: CURVE_ABOUT, inputs,
  line: (g, mv) => `${fl} ${SIGN(mv.d2)}${num(Math.abs(mv.d2), 0)} bp, ${ll} ${SIGN(mv.d10)}${num(Math.abs(mv.d10), 0)} bp. ${g(metric).label} now ${fmtVal(g(metric))}.`});
const cyCredit = (region, metric, place, inputs) => ({key: region + ".credit", region, k: "Credit", metric, change: "3M",
  measure: `3-month change in the ${place} high-yield option-adjusted spread`,
  bands: [{below: -25, v: "Spreads tightening", t: "good"}, {below: 25, v: "Spreads stable", t: ""}, {v: "Spreads widening", t: "bad"}],
  about: "The extra yield investors demand over government bonds to hold junk bonds. Widening means more pay is wanted for default risk, usually as growth worries rise.",
  inputs, line: g => `${g(metric).label} ${fmtVal(g(metric))}, ${fmtChg(g(metric), g(metric).changes?.["3M"])} over 3 months.`});

const CYCLE = [
  // United States
  {key: "US.growth", region: "US", k: "Growth", metric: "cfnai", measure: "Chicago Fed National Activity Index (3-month average)",
   bands: [{below: -0.7, v: "Contraction risk", t: "bad"}, {below: 0, v: "Below trend", t: "warn"},
           {below: 0.2, v: "Near trend", t: "good"}, {v: "Above trend", t: "good"}],
   about: "Combines 85 monthly US activity series. 0 means growth at its long-run trend; readings below −0.7 have historically come at or near recessions.",
   inputs: ["cfnai", "us_gdp", "us_indpro", "us_retail"],
   line: g => `Chicago Fed activity index ${num(g("cfnai").value, 2)} (0 = trend).`},
  cyInflation("US", "us_core_pce", "US core PCE inflation, year over year",
    "Core PCE is the Fed's preferred measure (target 2%); core CPI is what markets trade on release day.",
    ["us_core_pce", "us_core_cpi", "us_cpi", "be10", "fwd5y5y"]),
  {key: "US.labour", region: "US", k: "Labour", metric: "sahm", measure: "Sahm rule recession indicator (real-time)",
   bands: [{below: 0.3, v: "Solid", t: "good"}, {below: 0.5, v: "Softening", t: "warn"}, {v: "Recession signal", t: "bad"}],
   about: "How far the 3-month average US unemployment rate has risen above its low of the prior 12 months, in percentage points. A rise of 0.5 has historically flagged recessions early, though it isn't infallible.",
   inputs: ["sahm", "unrate", "nfp", "claims", "jolts", "ahe"],
   line: g => `Sahm indicator ${num(g("sahm").value, 2)} (trigger 0.50); unemployment ${fmtVal(g("unrate"))}.`},
  cyPolicy("US", "us_2y_ff", "Fed", "US 2-year Treasury yield minus the fed funds target midpoint", ["us_2y_ff", "us2", "fed_upper", "effr", "sofr"]),
  cyCurve("US", "us_2s10s", "us2", "us10", "2Y", "10Y", ["us2", "us10", "us_2s10s", "us_3m10y", "us_5s30s"]),
  cyCredit("US", "us_hy", "US", ["us_hy", "us_ig", "us_bbb", "us_ccc"]),
  {key: "US.risk", region: "US", k: "Risk appetite", metric: "vix", measure: "VIX (S&P 500 30-day implied volatility)",
   bands: [{below: 18, v: "Calm", t: "good"}, {below: 25, v: "Cautious", t: "warn"}, {v: "Stressed", t: "bad"}],
   about: "Expected S&P 500 volatility over the next 30 days, from option prices. Its long-run average is about 19–20; MOVE is the Treasury-market equivalent.",
   inputs: ["vix", "move", "spx"],
   line: g => `VIX ${num(g("vix").value, 1)}${g("move").value != null ? `, MOVE ${num(g("move").value, 0)}` : ""}.`},
  // Canada
  cyGrowthCLI("CA", "ca_cli", "Canada", ["ca_cli", "ca_gdp"]),
  cyInflation("CA", "ca_trim", "Bank of Canada CPI-trim, year over year",
    "The Bank of Canada targets 2% CPI inflation and watches CPI-trim and CPI-median for the underlying trend.", ["ca_trim", "ca_median", "ca_cpi"]),
  cyLabour("CA", "ca_sahm", "ca_unemp", ["ca_sahm", "ca_unemp"]),
  cyPolicy("CA", "ca_2y_boc", "BoC", "Canada 2-year yield minus the Bank of Canada policy rate", ["ca_2y_boc", "ca2", "boc", "corra"]),
  cyCurve("CA", "ca_2s10s", "ca2", "ca10", "2Y", "10Y", ["ca2", "ca10", "ca_2s10s", "ca_us_2y"]),
  // Euro area
  cyGrowthCLI("EU", "eu_cli", "Germany, France, Italy and Spain (GDP-weighted)", ["eu_cli"]),
  cyInflation("EU", "eu_core", "Euro area core HICP inflation, year over year",
    "The ECB targets 2% headline HICP over the medium term; core (ex energy, food, alcohol and tobacco) shows the underlying trend.", ["eu_core", "ez_hicp"]),
  cyLabour("EU", "eu_sahm", "eu_unemp", ["eu_sahm", "eu_unemp"]),
  cyPolicy("EU", "eu_2y_dfr", "ECB", "Euro AAA 2-year yield minus the ECB deposit facility rate", ["eu_2y_dfr", "eur2", "ecb_dfr", "estr"],
    " The euro AAA curve is mostly Bunds, which trade a little below the deposit rate in calm times."),
  cyCurve("EU", "eu_2s10s", "eur2", "eur10", "2Y", "10Y", ["eur2", "eur10", "eu_2s10s", "us_eur_10y"]),
  cyCredit("EU", "eu_hy", "euro", ["eu_hy"]),
  // United Kingdom
  cyGrowthCLI("UK", "uk_cli", "the UK", ["uk_cli"]),
  cyInflation("UK", "uk_core", "UK core CPI inflation, year over year",
    "The Bank of England targets 2% CPI. Core strips out energy, food, alcohol and tobacco; services inflation is the MPC's other key gauge.", ["uk_core", "uk_cpi"]),
  cyLabour("UK", "uk_sahm", "uk_unemp", ["uk_sahm", "uk_unemp"]),
  cyPolicy("UK", "uk_5y_bank", "BoE", "UK 5-year gilt yield minus Bank Rate", ["uk_5y_bank", "uk5", "boe_rate", "sonia"],
    " There's no free daily 2-year gilt series, so this uses 5 years, which also carries more term premium; read it as a rough guide."),
  cyCurve("UK", "uk_5s20s", "uk5", "uk20", "5Y", "20Y", ["uk5", "uk10", "uk20", "uk_5s20s"]),
  // Japan
  cyGrowthCLI("JP", "jp_cli", "Japan", ["jp_cli"]),
  cyInflation("JP", "jp_core", "Japan core CPI (excluding fresh food), year over year",
    "The Bank of Japan targets 2% inflation and focuses on CPI excluding fresh food. After decades near zero, sustained 2% is what lets it keep normalising rates.", ["jp_core"]),
  cyLabour("JP", "jp_sahm", "jp_unemp", ["jp_sahm", "jp_unemp"]),
  cyPolicy("JP", "jp_2y_call", "BoJ", "Japan 2-year JGB yield minus the overnight call rate (the BoJ's target)", ["jp_2y_call", "jp2", "jp_call"],
    " The call rate here is a monthly average, so it lags a fresh policy move by up to a month."),
  cyCurve("JP", "jp_2s10s", "jp2", "jgb10", "2Y", "10Y", ["jp2", "jgb10", "jp_2s10s"]),
];
const cyRegionName = id => CY_REGIONS.find(r => r.id === id)?.name || id;
function curveRegime(d2, d10) {  // same rule as the server's curve_regime
  if (Math.abs(d2) < 3 && Math.abs(d10) < 3) return "Little changed";
  if (d2 >= 0 && d10 >= 0) return d2 > d10 ? "Bear flattening" : "Bear steepening";
  if (d2 <= 0 && d10 <= 0) return Math.abs(d2) > Math.abs(d10) ? "Bull steepening" : "Bull flattening";
  return d10 > d2 ? "Steepening twist" : "Flattening twist";
}
const gItem = id => M.items[id] || {};

// Evaluate one card's rule against the latest data. Returns null if its data isn't loaded.
function evalCycle(def) {
  const it = gItem(def.metric);
  if (def.curve) {
    const f = gItem(def.legs[0]), l = gItem(def.legs[1]), d2 = f.changes?.["1M"], d10 = l.changes?.["1M"];
    if (d2 == null || d10 == null) return null;
    const mv = {d2, d10};
    return {v: curveRegime(d2, d10), t: "", x: null, mv, date: [f.date, l.date].sort()[0], it};
  }
  const x = def.change ? it.changes?.[def.change] : it.value;
  if (x == null) return null;
  const i = def.bands.findIndex(b => b.below == null || x < b.below);
  return {...def.bands[i], i, x, it, date: it.date};
}
// Threshold text in the measure's own units
function fmtEdge(def, x) {
  const it = gItem(def.metric);
  return def.change ? fmtChg(it, x) : fmtVal(it, x);
}
function bandRange(def, i) {
  const lo = def.bands[i - 1]?.below, hi = def.bands[i].below;
  return lo == null ? `Below ${fmtEdge(def, hi)}` : hi == null ? `${fmtEdge(def, lo)} or more` : `${fmtEdge(def, lo)} to ${fmtEdge(def, hi)}`;
}

M.verdicts = {};
function cycleCards() {
  if (!has("cycle")) return;
  const firstShow = !$("cycle").querySelector(".cy");
  const cards = CYCLE.filter(def => M.cyRegions.includes(def.region)).map(def => ({def, r: evalCycle(def)})).filter(c => c.r);
  const rows = CY_REGIONS.filter(rg => M.cyRegions.includes(rg.id)).map(rg => {
    const mine = cards.filter(c => c.def.region === rg.id);
    return `<div class="cy-region" data-r="${rg.id}"><div class="cy-rh"><b>${esc(rg.name)}</b><span>${esc(rg.bank)}</span></div>
      <div class="cycle">${mine.map(({def, r}) => `<button class="cy ${r.t}" data-k="${def.key}">
      <span>${esc(def.k)}</span><b>${esc(r.v)}</b><p>${esc(def.line(gItem, r.mv))}</p>
      <em>${esc(asOf(def.curve ? {date: r.date, freq: "D"} : r.it))} data <i>Details ›</i></em></button>`).join("") || `<div class="empty">Loading…</div>`}</div></div>`;
  });
  $("cycle").innerHTML = rows.join("") || `<div class="empty">Pick a region above.</div>`;
  // highlight any verdict that changed since the last refresh
  for (const {def, r} of cards) {
    const before = M.verdicts[def.key];
    if (before && before !== r.v) replay($("cycle").querySelector(`[data-k="${def.key}"]`), "changed");
    M.verdicts[def.key] = r.v;
  }
  if (firstShow && cards.length) $("cycle").querySelectorAll(".cycle").forEach(el => riseChildren(el));
  $("cyUpdated").textContent = "Updates automatically · checked " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"});
  if (M.cy) renderCycleDetail(false);
}

// ---------- cycle detail popup: the rule, the measure's history with thresholds, and the supporting data
M.cy = null; M.cyRange = null;
function openCycle(key) {
  M.cy = key;
  const def = CYCLE.find(d => d.key === key), it = gItem(def.metric);
  M.cyRange = daily(it) ? "1Y" : "5Y";
  $("cyModal").hidden = false;
  requestAnimationFrame(() => $("cyModal").classList.add("show"));
  renderCycleDetail(true);
}
function closeCycle() {
  M.cy = null;
  $("cyModal").classList.remove("show");
  setTimeout(() => { if (!M.cy) $("cyModal").hidden = true; }, REDUCED ? 0 : 260);
}
function renderCycleDetail(withChart) {
  const def = CYCLE.find(d => d.key === M.cy), r = evalCycle(def);
  if (!r) return;
  const it = gItem(def.metric);
  $("cyKey").textContent = `${cyRegionName(def.region)} · ${def.k}`;
  $("cyTitle").textContent = r.v;
  $("cyTitle").className = "cy-verdict " + r.t;
  $("cyMeasure").innerHTML = def.curve
    ? `${def.legNames[0]} ${SIGN(r.mv.d2)}${num(Math.abs(r.mv.d2), 0)} bp and ${def.legNames[1]} ${SIGN(r.mv.d10)}${num(Math.abs(r.mv.d10), 0)} bp over the past month · ${esc(asOf({date: r.date, freq: "D"}))} data`
    : `${esc(def.measure)}: <b>${def.change ? fmtChg(it, r.x) : fmtVal(it)}</b> · ${esc(asOf(it))} data`;
  $("cyRules").innerHTML = def.curve
    ? def.regimes.map(([name, desc]) => `<div class="rule ${name === r.v ? "on" : ""}"><span>${esc(desc)}</span><b>${esc(name)}</b></div>`).join("")
    : def.bands.map((b, i) => `<div class="rule ${i === r.i ? "on " + b.t : ""}"><span>${esc(bandRange(def, i))}</span><b>${esc(b.v)}</b></div>`).join("");
  $("cyWhy").textContent = def.about;
  const keys = [["Latest", null], ["Prior / 1M", "1M"], ["3M", "3M"], ["1Y", "1Y"]];
  $("cyData").innerHTML = `<div class="cy-row head"><span>Indicator</span>${keys.map(([l]) => `<span>${l}</span>`).join("")}<span>As of</span></div>` +
    def.inputs.map(id => gItem(id)).filter(x => x.id).map(x => {
      const cells = keys.map(([, k]) => k == null ? `<b>${fmtVal(x)}</b>` : `<span class="${chgCls(x, x.changes?.[daily(x) ? k : k === "1M" ? "1W" : k])}">${x.changes ? fmtChg(x, x.changes[daily(x) ? k : k === "1M" ? "1W" : k]) : "—"}</span>`).join("");
      return `<button class="cy-row ${x.id === def.metric ? "main" : ""}" data-id="${x.id}"><span class="nm">${esc(x.label)}<small>${esc(x.sub || "")}</small></span>${x.error ? `<span class="muted" style="grid-column:span 5">Unavailable</span>` : cells + `<span class="muted">${esc(asOf(x))}</span>`}</button>`;
    }).join("");
  $("cyFoot").textContent = "Fixed rule of thumb applied to the latest data, not a forecast. Click an indicator for its full history. Monthly indicators show the change vs the prior release in the Prior / 1M column.";
  document.querySelectorAll("#cyRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === M.cyRange));
  if (withChart) loadCycleChart();
}
async function loadCycleChart() {
  const key = M.cy, range = M.cyRange, def = CYCLE.find(d => d.key === key), it = gItem(def.metric);
  $("cyChartT").textContent = it.label;
  try {
    const d = await getJSON(`/api/macro/series?id=${encodeURIComponent(def.metric)}&range=${range}`);
    if (M.cy !== key || M.cyRange !== range) return;
    const pts = d.points.filter(p => p.c != null);
    const edges = def.bands && !def.change ? def.bands.filter(b => b.below != null).map(b => b.below) : [];
    drawChart($("cyChart"), $("cyTip"), pts, {height: 230, decimals: it.dec, color: "#0a84ff", animate: true, name: it.label, title: `${it.label} · ${range}`,
      lines: edges.map((x, k) => ({name: `Threshold ${k + 1}`, values: pts.map(() => x), color: "#ff9f0a", dash: true}))});
    $("cyChartNote").textContent = edges.length ? `Dashed lines: the rule's thresholds (${edges.map(x => fmtEdge(def, x)).join(", ")}).`
      : def.change ? "The rule uses the 3-month change in this spread, so there are no fixed levels to draw." : "";
  } catch { $("cyChart").innerHTML = ""; $("cyChartNote").textContent = "Couldn't load history."; }
}

// ---------- tiles
function tile(it, i = 0, anim = false) {
  if (it.error) return `<div class="mt err"><div class="mt-h"><span>${esc(it.label)}</span></div><div class="mt-sub">${esc(it.sub)}</div>
    <div class="mt-sub" style="margin-top:10px">Unavailable right now</div></div>`;
  const keys = daily(it) ? [["1W", "1W"], ["1M", "1M"], ["3M", "3M"], ["1Y", "1Y"]] : [["Prior", "1W"], ["3M", "3M"], ["1Y", "1Y"]];
  return `<button class="mt" data-id="${it.id}" style="--i:${Math.min(i, 16)}">
    <div class="mt-h"><span>${esc(it.label)}</span><span class="mt-d">${esc(asOf(it))}</span></div>
    <div class="mt-sub">${esc(it.sub)}</div>
    <div class="mt-v">${fmtVal(it)}</div>
    ${spark(it.spark || [], anim)}
    <div class="mt-c" style="grid-template-columns:repeat(${keys.length},1fr)">${keys.map(([lab, k]) =>
      `<span><i>${lab}</i><b class="${chgCls(it, it.changes[k])}">${fmtChg(it, it.changes[k])}</b></span>`).join("")}</div>
  </button>`;
}

function renderSections(data, first) {
  if (!data) return;
  M.lastData = data;
  let want = PAGE_SECTIONS;
  if (PAGE === "fi") want = FI_VIEWS[FI_VIEW]?.sections || [];
  else if (PAGE === "cc") want = CC_VIEW === "commodities" ? ["commod", "risk"] : CC_VIEW === "crypto" ? [] : ["fx"];
  $("sections").innerHTML = data.sections.filter(s => want.includes(s.id)).map(s => `<section class="m-sec" id="sec-${s.id}">
    <div class="card-h"><h2 class="sec-h">${esc(s.title)}</h2></div>
    <p class="blurb">${esc(s.blurb)}</p>
    <div class="m-grid">${s.items.map((it, i) => tile(it, i, first)).join("")}</div></section>`).join("");
  if (first) reveal($("sections").querySelectorAll(".m-sec"));
  $("gaps").textContent = want.length ? data.gaps : "";
}

// ---------- curves
function renderCurves(c, animate) {
  const order = ["US", "CA", "EU"];
  $("curves").innerHTML = order.filter(k => c[k] && c[k].rows.length).map(k => `<a class="card cv-card" href="/curves.html?c=${k}" title="Open in the curve analyzer">
    <div class="card-h top-align"><div><h2>${esc(c[k].name)}</h2><div class="muted">As of ${esc(c[k].rows.at(-1).date)}</div></div><span class="cv-open">Analyze ›</span></div>
    <div class="chart-wrap"><svg class="small-chart" id="cv${k}"></svg><div class="tip" id="cvt${k}"></div></div>
    <div class="lg"><span><i style="background:var(--accent)"></i>Today</span><span><i style="background:var(--text-2)"></i>1M ago</span><span><i style="background:var(--text-3)"></i>1Y ago</span></div>
    <div class="cv-row" style="grid-template-columns:repeat(${c[k].rows.length},1fr)">${c[k].rows.map(r => {
      const d = r.m1 == null ? null : (r.now - r.m1) * 100;
      return `<div><span>${esc(r.tenor)}</span><b>${num(r.now, 2)}</b><i>${d == null ? "" : SIGN(d) + num(Math.abs(d), 0)}</i></div>`;
    }).join("")}</div>
    <div class="moves">${Object.entries(c[k].moves).map(([p, m]) => `<div class="mv"><span>${p}: 2Y ${SIGN(m.d2)}${num(Math.abs(m.d2), 0)} bp, 10Y ${SIGN(m.d10)}${num(Math.abs(m.d10), 0)} bp</span><b>${esc(m.regime)}</b></div>`).join("")}</div>
  </a>`).join("") || `<div class="empty">Curve data unavailable.</div>`;
  for (const k of order) {
    if (!c[k] || !c[k].rows.length) continue;
    const rows = c[k].rows;
    lineChart($("cv" + k), $("cvt" + k), rows.map(r => r.tenor), [
      {name: "1Y ago", values: rows.map(r => r.y1), color: "var(--text-3)", dash: "2 4", width: 1.5},
      {name: "1M ago", values: rows.map(r => r.m1), color: "var(--text-2)", dash: "5 4", width: 1.5},
      {name: "Today", values: rows.map(r => r.now), color: "var(--accent)", dots: true},
    ], {suffix: "%", animate});
  }
}

function renderFedPath(d, animate) {
  const p = d.path.filter(x => x.rate != null);
  if (!p.length) { $("fpSum").innerHTML = `<div class="empty">Futures prices unavailable.</div>`; return; }
  const labels = p.map(x => monthLabel(x.month));
  lineChart($("fpChart"), $("fpTip"), labels, [
    {name: "Week ago", values: p.map(x => x.weekAgo), color: "var(--text-3)", dash: "5 4", width: 1.5},
    {name: "Today", values: p.map(x => x.rate), color: "var(--accent)", dots: true},
  ], {hline: d.effr, hlineName: "Effective fed funds", suffix: "%", dec: 3, animate, title: "Fed path priced by futures"});
  const at = i => p[Math.min(i, p.length - 1)], bp = x => (x.rate - d.effr) * 100;
  const pts = [at(5), at(p.length - 1)].filter((x, i, a) => a.indexOf(x) === i);
  $("fpSum").innerHTML = `<div class="kv two">${[`<div><span>Effective fed funds</span><b>${num(d.effr, 2)}%</b></div>`,
    ...pts.map(x => { const b = bp(x); return `<div><span>Priced by ${monthLabel(x.month)}</span><b>${SIGN(b)}${num(Math.abs(b), 0)} bp <small class="muted">(${num(Math.abs(b) / 25, 1)} ${b < 0 ? "cuts" : "hikes"})</small></b></div>`; })].join("")}</div>`;
}

function renderOil(d, animate) {
  const months = [...new Set([...d.WTI, ...d.Brent].map(r => r.month))].sort();
  const by = rows => months.map(m => (rows.find(r => r.month === m) || {}).price ?? null);
  const wti = by(d.WTI), brent = by(d.Brent);
  lineChart($("oilChart"), $("oilTip"), months.map(monthLabel), [
    {name: "WTI", values: wti, color: "#ff9f0a", dots: true},
    {name: "Brent", values: brent, color: "#0a84ff", dots: true},
  ], {suffix: "", dec: 2, animate});
  const w = d.WTI.map(r => r.price);
  if (w.length > 1) {
    const diff = w.at(-1) - w[0], el = $("oilShape");
    el.textContent = Math.abs(diff) < 0.5 ? "Flat" : diff > 0 ? `Contango ${SIGN(diff)}$${num(Math.abs(diff))}` : `Backwardation ${SIGN(diff)}$${num(Math.abs(diff))}`;
    el.className = "badge " + (Math.abs(diff) < 0.5 ? "flat" : diff > 0 ? "up" : "down");
    el.title = "WTI 12th contract minus front contract";
  }
}

// ---------- key spreads (Fixed income): latest, 1M change and a 5-year range bar; click → curve analyzer
const SNAP = ["us_2s10s", "us_3m10y", "us_5s30s", "us_fly", "ca_2s10s", "ca_us_2y", "ca_us_10y", "us_eur_10y"];
M.snapRange = {};
async function loadSnapRanges() {
  await Promise.all(SNAP.map(async id => {
    try {
      const v = (await getJSON(`/api/macro/series?id=${id}&range=5Y`)).points.map(p => p.c).filter(x => x != null);
      if (v.length) M.snapRange[id] = [Math.min(...v), Math.max(...v)];
    } catch { /* bar just stays hidden */ }
  }));
  renderSnap();
}
function renderSnap() {
  if (!has("spreadSnap")) return;
  const rows = SNAP.map(id => M.items[id]).filter(it => it && !it.error);
  if (!rows.length) return;
  $("spreadSnap").innerHTML = rows.map(it => {
    const r = M.snapRange[it.id], c = it.changes["1M"];
    const pos = r && r[1] > r[0] ? (it.value - r[0]) / (r[1] - r[0]) * 100 : null;
    return `<a class="snap" href="/curves.html?s=${it.id}#spreads">
      <span class="snap-n">${esc(it.label)}</span>
      <b>${fmtVal(it)}</b>
      <i class="${c == null ? "" : c > 0 ? "up" : c < 0 ? "down" : ""}">${c == null ? "" : fmtChg(it, c)}</i>
      <span class="snap-bar" title="${r ? `5-year range ${num(r[0], 0)} to ${num(r[1], 0)} bp` : ""}">${pos == null ? "" : `<em style="left:${Math.max(0, Math.min(100, pos)).toFixed(1)}%"></em>`}</span>
    </a>`;
  }).join("");
}

function renderMovers(anim) {
  if (!has("movers")) return;
  const rows = ["fx", "commod", "risk"].flatMap(sec => Object.values(M.items).filter(it => it.section === sec))
    .filter(it => !it.error && it.chg === "pct" && it.changes["1M"] != null)
    .sort((a, b) => b.changes["1M"] - a.changes["1M"]);
  if (!rows.length) { $("movers").innerHTML = `<div class="empty">No data.</div>`; return; }
  const max = Math.max(...rows.map(r => Math.abs(r.changes["1M"]))) || 1;
  $("movers").innerHTML = rows.map((it, i) => {
    const c = it.changes["1M"], w = Math.abs(c) / max * 50;
    return `<button class="mover" data-id="${it.id}" style="--i:${Math.min(i, 20)}"><span>${esc(it.label)}</span>
      <span class="mv-track"><em class="${c >= 0 ? "up" : "down"} ${anim && !REDUCED ? "grow" : ""}" style="${c >= 0 ? "left:50%" : `left:${50 - w}%`};width:${w}%"></em></span>
      <b class="${cls(c)}">${fmtChg(it, c)}</b></button>`;
  }).join("");
}

function macroFullUrl(it, tab = "") {
  if (!it) return "#";
  const base = it.sym ? quoteUrl(it.sym) : `/quote.html?s=${encodeURIComponent("m:" + it.id)}`;
  return tab ? `${base}#${tab}` : base;
}

// ---------- detail modal
async function openModal(id, back = null) {
  const it = M.items[id]; if (!it || it.error) return;
  M.open = id; M.back = back;
  $("mdBack").hidden = !back;
  if (back) { const d = CYCLE.find(x => x.key === back); $("mdBack").textContent = `‹ ${cyRegionName(d.region)} ${d.k.toLowerCase()}`; }
  $("mdTitle").textContent = it.label;
  $("mdSub").textContent = [it.sub, "as of " + asOf(it)].filter(Boolean).join(" · ");
  $("mdVal").textContent = fmtVal(it);
  $("mdFull").hidden = false; $("mdFull").href = macroFullUrl(it);
  if ($("mdAdv")) { $("mdAdv").hidden = false; $("mdAdv").href = macroFullUrl(it, "chart"); }
  $("modal").hidden = false;
  requestAnimationFrame(() => $("modal").classList.add("show"));
  if (!daily(it) && ["1M", "6M"].includes(M.range)) M.range = "2Y";
  document.querySelectorAll("#mdRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === M.range));
  await loadModalChart();
}
async function loadModalChart() {
  const it = M.items[M.open], id = M.open, range = M.range;
  try {
    const d = await getJSON(`/api/macro/series?id=${encodeURIComponent(id)}&range=${range}`);
    if (M.open !== id || M.range !== range) return;
    const pts = d.points.filter(p => p.c != null);
    drawChart($("mdChart"), $("mdTip"), pts, {height: 320, decimals: it.dec, name: it.label, title: `${it.label} · ${range}`, sub: it.sub, color: it.chg === "pct" ? undefined : "#0a84ff", animate: true});
    const c = pts.length > 1 ? change(it, pts.at(-1).c, pts[0].c) : null;
    setPill($("mdChg"), c == null ? "" : `${fmtChg(it, c)} over ${RANGE_LABEL[range] || range.replace("Y", " years")}`, it.chg === "pct" ? cls(c) : "flat");
  } catch {
    $("mdChart").innerHTML = "";
    $("mdChg").textContent = "Couldn't load history";
  }
}
function closeModal() {
  M.open = null;
  $("modal").classList.remove("show");
  setTimeout(() => { if (!M.open) $("modal").hidden = true; }, REDUCED ? 0 : 260);
}

// ---------- load
async function loadMacro() {
  try {
    const data = await getJSON("/api/macro");
    refetchIfStale(data, "macro", loadMacro);
    const first = !Object.keys(M.items).length;
    M.items = Object.fromEntries(data.sections.flatMap(s => s.items.map(i => ({...i, section: s.id}))).map(i => [i.id, i]));
    renderSections(data, first);
    cycleCards(); renderSnap(); renderMovers(first);
    $("mError").hidden = true;
    $("mUpdated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"});
  } catch (e) {
    $("mError").hidden = false;
    $("mError").textContent = String(e).includes("400") ? "Add FRED_API_KEY to .env to load macro data." : "Couldn't load macro data. Is the server running?";
  }
}
async function loadCurves(animate = true) {
  try {
    M.curves = await getJSON("/api/macro/curves");
    renderCurves(M.curves, animate);
    if (animate) riseChildren($("curves"));
    cycleCards();
  }
  catch { $("curves").innerHTML = `<div class="empty">Curve data unavailable.</div>`; }
}
async function loadFed(animate) {
  try {
    renderFedPath(await getJSON("/api/macro/fedpath"), animate);
    if ($("fpMeetings")) {
      const h = await getJSON("/api/macro/fedpath/history");
      const mtgs = h.meetings || [], snaps = h.snapshots || [];
      $("fpMeetings").innerHTML = mtgs.length ? `<div class="ex-h">Upcoming FOMC &amp; BoC meetings (${snaps.length} daily snapshot${snaps.length === 1 ? "" : "s"} saved)</div>
        <table class="pf-tbl"><thead><tr><th>Date</th><th>Meeting</th><th>Implied rate</th><th>Δ vs EFFR</th><th>25bp cut prob</th></tr></thead><tbody>
          ${mtgs.map(m => `<tr>
            <td>${esc(m.date)}</td>
            <td>${esc(m.title)}</td>
            <td>${m.impliedRate != null ? num(m.impliedRate, 3) + "%" : "—"}</td>
            <td class="${m.impliedBp != null ? cls(-m.impliedBp) : ""}">${m.impliedBp != null ? `${SIGN(m.impliedBp)}${num(Math.abs(m.impliedBp), 1)} bp` : "—"}</td>
            <td>${m.probCut25 != null ? `<b>${num(m.probCut25, 0)}%</b>` : "—"}</td>
          </tr>`).join("")}
        </tbody></table>` : "";
    }
  }
  catch { $("fpSum").innerHTML = `<div class="empty">Futures prices unavailable.</div>`; }
}
async function loadOil(animate) {
  try { renderOil(await getJSON("/api/macro/oilcurve"), animate); }
  catch { $("oilShape").textContent = "Unavailable"; }
}

function init() {
  initHeader();
  const open = marketOpen();
  $("mktDot").className = "dot" + (open ? " open" : "");
  $("mktText").textContent = open ? "US market open" : "US market closed";
  // Every macro, FX, commodity, and risk tile opens its full page (Summary + Advanced Chart + Seasonality)
  const openItem = id => { const it = M.items[id]; if (it && !it.error) location.href = macroFullUrl(it); };
  $("sections").addEventListener("click", e => { const t = e.target.closest(".mt[data-id]"); if (t) openItem(t.dataset.id); });
  if (has("movers")) $("movers").addEventListener("click", e => { const t = e.target.closest(".mover[data-id]"); if (t) openItem(t.dataset.id); });
  $("mdClose").onclick = closeModal;
  $("modal").addEventListener("click", e => { if (e.target.id === "modal") closeModal(); });
  document.addEventListener("keydown", e => { if (e.key !== "Escape") return; if (M.open) closeModal(); else if (M.cy) closeCycle(); });
  // cycle cards → rule + data popup; its rows → that indicator's chart, with a way back
  if (has("cycle")) initCycleEvents();
  $("mdRanges").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    M.range = b.dataset.r;
    document.querySelectorAll("#mdRanges button").forEach(x => x.classList.toggle("on", x === b));
    loadModalChart();
  });
  const fi = PAGE === "fi";
  let resize;
  window.addEventListener("resize", () => { clearTimeout(resize); resize = setTimeout(() => {
    if (fi) { if (M.curves) renderCurves(M.curves); loadFed(); } else loadOil();
  }, 250); });
  reveal(document.querySelectorAll("main > .m-sec"));
  loadMacro();
  if (fi) { loadCurves(); loadFed(true); loadSnapRanges(); loadPolymarket(); } else loadOil(true);
  // Keep everything (cycle read included) current: every 5 minutes, and straight away when you come back to the tab
  const refresh = () => { M.lastRefresh = Date.now(); loadMacro(); if (fi) { loadCurves(false); loadFed(); loadPolymarket(); } else loadOil(); };
  M.lastRefresh = Date.now();
  setInterval(refresh, 5 * 60 * 1000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Date.now() - M.lastRefresh > 5 * 60 * 1000) refresh();
  });
}
M.cyRegions = (() => { try { const v = JSON.parse(localStorage.getItem("cyRegions")); return Array.isArray(v) && v.length ? v : null; } catch { return null; } })()
  || CY_REGIONS.map(r => r.id);
function renderCyChips() {
  $("cyRegions").innerHTML = CY_REGIONS.map(r => `<button data-r="${r.id}" class="${M.cyRegions.includes(r.id) ? "on" : ""}">${esc(r.id === "EU" ? "Euro area" : r.id === "UK" ? "UK" : r.id === "JP" ? "Japan" : r.id === "CA" ? "Canada" : "US")}</button>`).join("");
}
function initCycleEvents() {
  renderCyChips();
  $("cyRegions").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const id = b.dataset.r, on = M.cyRegions.includes(id);
    if (on && M.cyRegions.length === 1) return;  // keep at least one
    M.cyRegions = on ? M.cyRegions.filter(x => x !== id) : CY_REGIONS.map(r => r.id).filter(x => x === id || M.cyRegions.includes(x));
    localStorage.setItem("cyRegions", JSON.stringify(M.cyRegions));
    renderCyChips();
    $("cycle").innerHTML = ""; cycleCards();
  });
  $("cycle").addEventListener("click", e => { const c = e.target.closest(".cy[data-k]"); if (c) openCycle(c.dataset.k); });
  $("cyClose").onclick = closeCycle;
  $("cyModal").addEventListener("click", e => { if (e.target.id === "cyModal") closeCycle(); });
  $("cyData").addEventListener("click", e => {
    const row = e.target.closest(".cy-row[data-id]"); if (!row) return;
    const back = M.cy; closeCycle(); openModal(row.dataset.id, back);
  });
  $("cyRanges").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    M.cyRange = b.dataset.r;
    document.querySelectorAll("#cyRanges button").forEach(x => x.classList.toggle("on", x === b));
    loadCycleChart();
  });
  $("mdBack").onclick = () => { const back = M.back; closeModal(); if (back) openCycle(back); };
}
// ---------- Sub-views for Fixed Income (rates.html) and FX / Commodities (cc.html)
const FI_VIEWS = {
  overview: {title: "Fixed income", lede: "Where the cycle is, what the curves and the front end are pricing, and how credit is behaving.", sections: []},
  polymarket: {title: "Prediction markets", lede: "Live implied probabilities from Polymarket — Fed, Bank of Canada, CPI/recession, and Iran geopolitics.", sections: []},
  cb: {title: "Central banks & front end", lede: "Policy rates, overnight benchmarks (SOFR, CORRA, €STR, SONIA), and front-end pricing.", sections: ["cb"]},
  growth: {title: "Global Growth", lede: "Real GDP, industrial activity, consumption, and OECD leading indicators by region.", sections: ["growth", "growth_eu", "growth_apac", "growth_em"]},
  inflation: {title: "Inflation", lede: "Headline, core, and market-implied inflation gauges vs. 2% targets.", sections: ["inflation"]},
  labour: {title: "Labour", lede: "Payrolls, unemployment, Sahm-style signals, and wage growth.", sections: ["labour"]},
  rates: {title: "Rates & sovereign spreads", lede: "Yield levels, slopes (2s10s), butterflies, and sovereign spreads.", sections: ["rates", "sovereign"]},
  intl: {title: "Euro area, UK & Japan", lede: "Macro indicators, policy pricing, and yields behind the ECB, BoE, and BoJ.", sections: ["intl"]},
  credit: {title: "Credit spreads", lede: "ICE BofA investment-grade, high-yield, distressed, and Euro HY option-adjusted spreads.", sections: ["credit"]},
};
let FI_VIEW = (() => {
  const v = new URLSearchParams(location.search).get("view") || "overview";
  return FI_VIEWS[v] ? v : "overview";
})();
let CC_VIEW = (() => {
  const v = new URLSearchParams(location.search).get("view") || "fx";
  return ["fx", "commodities", "crypto"].includes(v) ? v : "fx";
})();

function applyFiView(view, push = false) {
  if (!FI_VIEWS[view]) view = "overview";
  FI_VIEW = view;
  const spec = FI_VIEWS[view];
  if ($("fiTitle")) $("fiTitle").textContent = spec.title;
  if ($("fiLede")) $("fiLede").textContent = spec.lede;
  document.title = view === "overview" ? "Fixed income" : `${spec.title} · Fixed income`;
  $("fiOverview") && ($("fiOverview").hidden = view !== "overview");
  $("pmSection") && ($("pmSection").hidden = view !== "polymarket");
  $("sections") && ($("sections").hidden = view === "overview" || view === "polymarket");
  $("gaps") && ($("gaps").hidden = view === "overview" || view === "polymarket");
  document.querySelectorAll("#fiSubnav a[data-view]").forEach(a => a.classList.toggle("on", a.dataset.view === view));
  if (push) {
    const url = view === "overview" ? "/rates.html" : `/rates.html?view=${encodeURIComponent(view)}`;
    history.pushState({view}, "", url);
  }
  window.syncNav?.();
  if (M.lastData) renderSections(M.lastData, false);
  if (view === "overview") {
    requestAnimationFrame(() => { if (M.curves) renderCurves(M.curves, false); loadFed(false); });
  } else if (view === "polymarket") {
    if (!PM_DATA) loadPolymarket();
    else renderPolymarket();
  }
}

function applyCcView(view, push = false) {
  CC_VIEW = ["fx", "commodities", "crypto"].includes(view) ? view : "fx";
  const titles = {
    fx: ["Foreign Exchange", "Major & emerging currencies, converter, strength, cross rates, BIS REER valuation, and rate drivers."],
    commodities: ["Commodities", "Energy, metals & mining, agriculture, livestock, and timber/materials futures, oil curve, and 1M movers."],
    crypto: ["Crypto", "Live 24/7 digital asset prices, market cap dominance, Fear & Greed index, and stablecoin supply."],
  };
  const [title, lede] = titles[CC_VIEW];
  if ($("ccTitle")) $("ccTitle").textContent = title;
  if ($("ccLede")) $("ccLede").textContent = lede;
  document.title = title;
  document.querySelectorAll("[data-cc-view]").forEach(el => { el.hidden = el.dataset.ccView !== CC_VIEW; });
  $("sections") && ($("sections").hidden = CC_VIEW === "crypto");
  $("gaps") && ($("gaps").hidden = CC_VIEW === "crypto");
  document.querySelectorAll("#ccSubnav a[data-view]").forEach(a => a.classList.toggle("on", a.dataset.view === CC_VIEW));
  if (push) history.pushState({view: CC_VIEW}, "", `/cc.html?view=${CC_VIEW}`);
  window.syncNav?.();
  if (M.lastData) renderSections(M.lastData, false);
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event("resize"));  // cc.js redraws the FX drivers and REER charts at their new width on resize
    if (CC_VIEW === "commodities") loadOil(false);
  });
}

let PM_DATA = null;
let PM_CAT = localStorage.getItem("pmCat") || "all";

if (PAGE === "fi") {
  window.onSubViewChange = v => applyFiView(v, true);
  document.querySelectorAll("#fiSubnav a[data-view]").forEach(a => a.addEventListener("click", e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    applyFiView(a.dataset.view, true);
  }));
  window.addEventListener("popstate", () => applyFiView(new URLSearchParams(location.search).get("view") || "overview", false));
  applyFiView(FI_VIEW, false);
} else if (PAGE === "cc") {
  window.onSubViewChange = v => applyCcView(v, true);
  document.querySelectorAll("#ccSubnav a[data-view]").forEach(a => a.addEventListener("click", e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    applyCcView(a.dataset.view, true);
  }));
  window.addEventListener("popstate", () => applyCcView(new URLSearchParams(location.search).get("view") || "fx", false));
  applyCcView(CC_VIEW, false);
}

init();

// ---------- Polymarket macro & geopolitical odds (Fixed Income)

function fmtPmVol(v) {
  if (!v || v <= 0) return "";
  if (v >= 1e6) return `$${(v / 1e6).toFixed(1)}M vol`;
  if (v >= 1e3) return `$${Math.round(v / 1e3)}K vol`;
  return `$${v} vol`;
}

function renderPolymarket() {
  const grid = $("pmGrid"), catsEl = $("pmCats");
  if (!grid || !PM_DATA) return;
  if (catsEl) {
    catsEl.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.c === PM_CAT));
    if (!catsEl._wired) {
      catsEl._wired = true;
      catsEl.onclick = e => {
        const b = e.target.closest("button[data-c]");
        if (!b) return;
        PM_CAT = b.dataset.c;
        localStorage.setItem("pmCat", PM_CAT);
        renderPolymarket();
      };
    }
  }
  const cats = (PM_DATA.categories || []).filter(c => PM_CAT === "all" || c.id === PM_CAT);
  const cards = [];
  for (const c of cats) {
    const evs = PM_CAT === "all" ? (c.events || []).slice(0, 2) : (c.events || []);
    for (const ev of evs) cards.push(ev);
  }
  if (!cards.length) {
    grid.innerHTML = `<div class="empty">No active Polymarket markets found for this filter.</div>`;
    return;
  }
  grid.innerHTML = cards.map(ev => {
    const outs = (ev.outcomes || []).slice(0, 5);
    const bars = outs.map((o, idx) => {
      const w = Math.max(2, Math.min(100, o.prob || 0));
      const hi = idx === 0 && o.prob >= 45;
      return `<div class="pm-row">
        <span class="pm-lbl" title="${esc(o.label)}">${esc(o.label)}</span>
        <span class="pm-track"><i class="${hi ? "hi" : ""}" style="width:${w}%"></i></span>
        <span class="pm-pct">${num(o.prob, 1)}%</span>
      </div>`;
    }).join("");
    return `<article class="card pm-card" style="cursor:pointer" onclick="if(!event.target.closest('a'))location.href='/polymarket.html?slug=${encodeURIComponent(ev.slug)}'">
      <div class="pm-top">
        <span class="pm-cat">${esc(ev.categoryLabel)}</span>
        <span class="pm-vol">${esc(fmtPmVol(ev.volume))} <a href="${esc(ev.url)}" target="_blank" rel="noopener" title="Open on Polymarket" style="margin-left:6px;opacity:.7">↗</a></span>
      </div>
      <a class="pm-title" href="/polymarket.html?slug=${encodeURIComponent(ev.slug)}">${esc(ev.title)}</a>
      <div class="pm-bars">${bars}</div>
    </article>`;
  }).join("");
}

async function loadPolymarket() {
  const grid = $("pmGrid");
  if (!grid) return;
  try {
    const d = await getJSON("/api/polymarket/macro");
    PM_DATA = d;
    renderPolymarket();
    refetchIfStale(d, "polymarket", loadPolymarket, 5000);
  } catch {
    if (!PM_DATA) grid.innerHTML = `<div class="empty">Couldn't load Polymarket odds right now.</div>`;
  }
}
