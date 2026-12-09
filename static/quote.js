import {FinPanel} from "/dcf.js";
import {FilingsPanel} from "/filings.js";
import {drawChart} from "/lib/charts.js";
import {$, PRIVATE, RANGE_LABEL, ago, ccyFlagImg, cls, compact, esc, flagCodeFor, flagImg, getJSON, logoImg, marketOpen, money, num, onPrivacy, pct, qty, signed} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {flash, riseChildren, setPill, tweenNumber} from "/lib/motion.js";
import {readAttr} from "/lib/news.js";
import {QX} from "/qextra.js";
import {TCX} from "/tchart-ext.js";
import {TChart} from "/tchart.js";

// Quote page: /quote.html?s=SYMBOL
const SYMBOL = new URLSearchParams(location.search).get("s") || "^GSPTSE";
const _initMacro = /^m:/i.test(SYMBOL);
const Q = {data: null, range: _initMacro ? "5Y" : "1M", hist: null, maxHist: null, customFrom: "", customTo: "", overlays: new Set(["sma50", "sma200"])};
// a custom formula (GC=F/SI=F, XLY/XLP, 2*RB=F*42+HO=F*42-3*CL=F) has no quote: it opens straight on the chart
const FORMULA = !!window.TCX && TCX.isFormula(SYMBOL);
const LINE_STYLE = {sma20: {color: "#ffd60a", name: "SMA 20"}, sma50: {color: "#0a84ff", name: "SMA 50"}, sma200: {color: "#bf5af2", name: "SMA 200"}};

const isRate = () => ["YIELD"].includes(Q.data?.quoteType) || /^\^(TNX|TYX|FVX|IRX)$/.test(SYMBOL);
const isMacro = () => Q.data?.quoteType === "MACRO" || /^m:/i.test(SYMBOL);
const dec = () => isMacro() ? (Q.data?.dec ?? 2) : Q.data?.quoteType === "CURRENCY" ? (Q.data.price > 20 ? 3 : 4) : Q.data?.quoteType === "CRYPTOCURRENCY" && Q.data.price < 1 ? 4 : 2;
const px = x => {
  if (x == null) return "—";
  if (isMacro()) {
    const u = Q.data?.unit || "";
    const s = num(x, dec());
    return u === "%" ? s + "%" : u === "bp" ? s + " bp" : (u === "K" || u === "M") ? s + u : s;
  }
  return isRate() ? num(x, 3) + "%" : num(x, dec());
};
const fmtMacroDelta = d => {
  if (d == null) return "—";
  const cu = Q.data?.chgUnit || "bp", u = Q.data?.unit || "";
  const v = cu === "bp" && u === "%" ? d * 100 : d;
  const sgn = v >= 0 ? "+" : "−";
  if (cu === "bp") return `${sgn}${num(Math.abs(v), 1)} bp`;
  if (cu === "pp") return `${sgn}${num(Math.abs(v), Math.max(dec(), 1))} pp`;
  if (cu === "pct") return pct(v);
  return `${sgn}${num(Math.abs(v), dec())}`;
};
const ccyLabel = () => isMacro() ? "" : (Q.data?.currency && !isRate() && !["INDEX"].includes(Q.data.quoteType) ? " " + Q.data.currency : "");

// ---------- header
function renderHead() {
  const d = Q.data;
  document.title = `${d.symbol} · ${d.name}`;
  $("qSym").textContent = isMacro() ? d.symbol.replace(/^m:/i, "").toUpperCase() : d.symbol;
  const secNames = {cb: "Central bank", growth: "Growth", inflation: "Inflation", labour: "Labour", rates: "Rates", intl: "Global macro", sovereign: "Sovereign", credit: "Credit", fx: "FX", commod: "Commodity", risk: "Risk"};
  $("qType").textContent = isMacro() ? (secNames[d.macroSection] || "Macro") : ({EQUITY: "Stock", ETF: "ETF", INDEX: "Index", CURRENCY: "Currency", FUTURE: "Futures",
    CRYPTOCURRENCY: "Crypto", MUTUALFUND: "Fund", YIELD: "Bond yield"})[d.quoteType] || d.quoteType || "";
  $("qEx").innerHTML = esc(isMacro() ? (d.exchange || "") : [d.exchange, d.currency].filter(Boolean).join(" · "))
    + (!isMacro() && d.currency ? ` <span class="q-ccy-flag">${ccyFlagImg(d.currency, 16)}</span>` : "");
  $("qName").textContent = d.name;
  if ($("qBadge")) {
    const fc = (isMacro() || isRate()) ? flagCodeFor(SYMBOL, d.name) : null;
    $("qBadge").innerHTML = fc ? flagImg(fc, 38) : logoImg(d.yahoo || d.symbol || SYMBOL, 38, "lg");
  }
  if (!Q.tabsReady) {  // Chart for everything; Financials, Segments & Debt and Valuation for stocks only
    Q.tabsReady = true;
    $("qTabs").hidden = false;
    $("qTabs").querySelectorAll("button[data-t]").forEach(b => { if (QTABS[b.dataset.t]) b.hidden = d.quoteType !== "EQUITY"; });
    if (isMacro()) {
      const mid = SYMBOL.slice(2).toLowerCase();
      Q.range = (["M", "Q"].includes(d.freq) || POLICY_IDS.has(mid)) ? "5Y" : "1Y";
      $("ranges")?.querySelectorAll("button").forEach(b => {
        if (["M", "Q"].includes(d.freq) && ["1D", "5D"].includes(b.dataset.r)) b.hidden = true;
        b.classList.toggle("on", b.dataset.r === Q.range);
      });
    }
    showQTab(location.hash.slice(1) || "summary", false);
  }
  const el = $("qPrice"), before = el._val;
  tweenNumber(el, d.price, px, 600);
  if (before != null && d.price !== before) flash(el, d.price > before);
  $("qChg").textContent = isMacro() ? fmtMacroDelta(d.change) : isRate() ? `${d.change >= 0 ? "+" : "−"}${num(Math.abs(d.change) * 100, 1)} bp` : pct(d.changePct);
  $("qChg").className = "pill " + (isMacro() && d.chgUnit !== "pct" ? "flat" : cls(d.change));
  $("qAbs").textContent = isMacro() || isRate() || d.change == null ? "" : `${d.change >= 0 ? "+" : "−"}${num(Math.abs(d.change), dec())} today`;
  $("qAbs").className = "q-abs " + cls(d.change);
  const open = d.marketState === "REGULAR";
  $("qTime").textContent = isMacro() ? (`As of ${d.stats?.asOf || "latest"}` + (d.stats?.freq ? ` · ${d.stats.freq}` : ""))
    : (open ? "Live · " : "Closed · ") + (d.time ? new Date(d.time * 1000).toLocaleString("en-CA",
    {month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short"}) : "") + ccyLabel();
  $("qExt").innerHTML = d.extended ? `<div class="muted">${esc(d.extended.label)}</div>
    <div class="ext-p">${px(d.extended.price)} <span class="pill ${cls(d.extended.pct)}">${pct(d.extended.pct)}</span></div>` : "";
  $("mktDot").classList.toggle("open", open);
  $("mktText").textContent = open ? "Market open" : (d.marketState || "").startsWith("POST") ? "After hours" : (d.marketState || "").startsWith("PRE") ? "Pre-market" : "Market closed";
}

// ---------- chart
let chartToken = 0;
function _ptDate(t) {
  if (typeof t === "number") return new Date(t * 1000).toISOString().slice(0, 10);
  return String(t).slice(0, 10);
}
function sliceCustomHist(full, fromD, toD) {
  const pts = full.points || [];
  const keep = [];
  for (let i = 0; i < pts.length; i++) {
    const d = _ptDate(pts[i].t);
    if ((!fromD || d >= fromD) && (!toD || d <= toD)) keep.push(i);
  }
  const lines = {};
  for (const [k, arr] of Object.entries(full.lines || {})) {
    if (Array.isArray(arr) && arr.length === pts.length) lines[k] = keep.map(i => arr[i]);
  }
  return {...full, points: keep.map(i => pts[i]), lines};
}
async function loadChart(animate = true) {
  const t = ++chartToken;
  try {
    if (Q.range === "CUSTOM") {
      if (!Q.maxHist) {
        Q.maxHist = await getJSON(`/api/history?symbol=${encodeURIComponent(SYMBOL)}&range=MAX`);
        if (t !== chartToken) return;
      }
      Q.hist = sliceCustomHist(Q.maxHist, Q.customFrom, Q.customTo);
      Q.animate = animate;
      drawQuoteChart();
      return;
    }
    const h = await getJSON(`/api/history?symbol=${encodeURIComponent(SYMBOL)}&range=${Q.range}${Q.range === "1D" ? "&ext=1" : ""}`);  // 1D: with pre-market and after hours
    if (t !== chartToken) return;
    if (Q.range === "MAX") Q.maxHist = h;
    Q.hist = h; Q.animate = animate; drawQuoteChart();
  } catch { $("chart").innerHTML = ""; }
}
const POLICY_IDS = new Set(["boc", "fed_upper", "ecb_dfr", "boe_rate", "jp_call", "effr", "sofr", "corra", "estr", "sonia"]);
function macroSpec() {
  const mid = (SYMBOL.toLowerCase().startsWith("m:") ? SYMBOL.slice(2) : "").toLowerCase();
  const freq = (Q.data?.stats?.freq || "").toLowerCase();
  let baseline = null, baselineLabel = null;
  if (/(cpi|pce|trim|median|hicp|eu_core|uk_core|jp_core|be10|fwd5y5y)/.test(mid) && !mid.includes("mom")) {
    baseline = 2.0; baselineLabel = "2.0% target";
  } else if (mid.includes("cli")) {
    baseline = 100; baselineLabel = "100 = trend";
  } else if (mid.includes("sahm")) {
    baseline = 0.5; baselineLabel = "0.5 recession threshold";
  } else if (/(2s10s|3m10y|5s30s|fly)/.test(mid)) {
    baseline = 0; baselineLabel = "0 bp (inversion)";
  } else if (/(cfnai|gdp|nfp|retail|indpro|durables)/.test(mid)) {
    baseline = 0; baselineLabel = "0 = neutral";
  }
  if (POLICY_IDS.has(mid)) {
    return {
      baseline, baselineLabel,
      note: "Policy rates move in discrete steps; long-run average and ±1σ bands show cycle context.",
      items: [
        {k: "mean", label: "Long-run avg", color: "#0a84ff", on: true},
        {k: "sigma", label: "±1σ band", color: "#8e8e93", on: false},
      ],
    };
  }
  if (freq.includes("daily")) {
    return {
      baseline, baselineLabel,
      note: "Daily market yields and spreads: 50D/200D trend plus mean-reversion ±1σ bands.",
      items: [
        {k: "ma50", label: "50D MA", n: 50, color: "#0a84ff", on: true},
        {k: "ma200", label: "200D MA", n: 200, color: "#bf5af2", on: false},
        {k: "mean", label: "Long-run avg", color: "#ffd60a", on: true},
        {k: "sigma", label: "±1σ band", color: "#8e8e93", on: false},
      ],
    };
  }
  if (freq.includes("quarter")) {
    return {
      baseline, baselineLabel,
      note: "Quarterly series: 4-quarter moving average smooths single-quarter noise.",
      items: [
        {k: "ma4", label: "4-qtr MA", n: 4, color: "#0a84ff", on: true},
        {k: "mean", label: "Long-run avg", color: "#ffd60a", on: true},
        {k: "sigma", label: "±1σ band", color: "#8e8e93", on: false},
      ],
    };
  }
  return {
    baseline, baselineLabel,
    note: "Monthly macro prints: 3-mo and 12-mo moving averages filter print-to-print noise.",
    items: [
      {k: "ma3", label: "3-mo MA", n: 3, color: "#ffd60a", on: true},
      {k: "ma12", label: "12-mo MA", n: 12, color: "#0a84ff", on: false},
      {k: "mean", label: "Long-run avg", color: "#bf5af2", on: false},
      {k: "sigma", label: "±1σ band", color: "#8e8e93", on: false},
    ],
  };
}
function initMacroOverlays() {
  if (!isMacro() || initMacroOverlays.done) return;
  initMacroOverlays.done = true;
  const spec = macroSpec();
  Q.overlays = new Set(spec.items.filter(x => x.on).map(x => x.k));
  $("overlays").innerHTML = spec.items.map(x =>
    `<button data-o="${x.k}" class="${x.on ? "on" : ""}"><i style="background:${x.color}"></i>${esc(x.label)}</button>`
  ).join("");
}
function rollSma(vals, n) {
  let sum = 0;
  return vals.map((v, i) => {
    sum += v;
    if (i >= n) sum -= vals[i - n];
    return i >= n - 1 ? sum / n : null;
  });
}
function drawQuoteChart() {
  const h = Q.hist, d = Q.data;
  if (!h) return;
  if (isMacro()) {
    initMacroOverlays();
    const spec = macroSpec();
    const pts = h.points || [];
    const vals = pts.map(p => p.c).filter(v => v != null && isFinite(v));
    $("overlays").classList.toggle("disabled", vals.length < 3);
    const lines = [];
    const fresh = k => Q.animate || Q.justAdded === k;
    if (vals.length >= 3) {
      const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
      for (const it of spec.items) {
        if (!Q.overlays.has(it.k)) continue;
        if (it.n && pts.length >= it.n) {
          lines.push({name: it.label, values: rollSma(pts.map(p => p.c), it.n), color: it.color, animate: fresh(it.k)});
        } else if (it.k === "mean") {
          lines.push({name: `Avg (${px(mean)})`, values: pts.map(() => mean), color: it.color, dash: true, animate: fresh("mean")});
        } else if (it.k === "sigma" && sd > 0) {
          lines.push({name: "+1σ", values: pts.map(() => mean + sd), color: it.color, dash: true, animate: fresh("sigma")},
                     {name: "−1σ", values: pts.map(() => mean - sd), color: it.color, dash: true, animate: fresh("sigma")});
        }
      }
    }
    drawChart($("chart"), $("tip"), pts, {height: 320, volume: false, lines, yAxis: true, name: d?.name || d?.symbol || "Series",
      title: `${d?.name || d?.symbol || "Series"} · ${Q.range}`, intraday: false, oneDay: false, decimals: dec(),
      baseline: spec.baseline, baselineLabel: spec.baselineLabel, animate: Q.animate, live: false});
    Q.animate = false; Q.justAdded = null;
    showRangeChange();
    renderMacroTech();
    $("chartNote").textContent = (d?.note ? d.note + " " : "") + spec.note;
    return;
  }
  const has = Object.keys(h.lines || {}).length > 0;
  $("overlays").classList.toggle("disabled", !has);
  const lines = [];
  if (has) {
    const fresh = k => Q.animate || Q.justAdded === k;  // only newly shown lines draw in
    for (const k of ["sma20", "sma50", "sma200"]) if (Q.overlays.has(k)) lines.push({values: h.lines[k], ...LINE_STYLE[k], animate: fresh(k)});
    if (Q.overlays.has("bb")) lines.push({name: "Bollinger upper", values: h.lines.bbUpper, color: "#8e8e93", dash: true, animate: fresh("bb")},
                                         {name: "Bollinger lower", values: h.lines.bbLower, color: "#8e8e93", dash: true, animate: fresh("bb")});
  }
  const oneDay = Q.range === "1D" && d?.prev != null && !isRate();
  drawChart($("chart"), $("tip"), h.points, {height: 320, volume: true, lines, yAxis: true, name: d?.name || d?.symbol || "Price", title: `${d?.name || d?.symbol || "Price"} · ${Q.range}`, intraday: ["1D", "5D"].includes(Q.range), oneDay: Q.range === "1D", sessionEnd: h.sessionEnd, postEnd: h.postEnd, decimals: dec(),
    // the dashed line: yesterday's close on 1D, else the first close in the range (what the range change is measured from)
    baseline: oneDay ? d.prev : null, baselineLabel: oneDay ? "Prev. close " + px(d.prev) : h.points.length ? startLabel() + " " + px(h.points[0].c) : null,
    animate: Q.animate, live: Q.range === "1D" && d?.marketState === "REGULAR"});
  Q.animate = false; Q.justAdded = null;
  showRangeChange();
  $("chartNote").textContent = has ? "" : "Moving averages and Bollinger bands show on the 1M, 6M, YTD and 1Y ranges.";
  if (d?.note) $("chartNote").textContent = d.note + " " + $("chartNote").textContent;
}

// Change over the range shown on the chart (vs previous close on 1D); bp/pp for macro & yields
const START_LABEL = {"5D": "5 days ago", "1M": "1 month ago", "6M": "6 months ago", "YTD": "Year start", "1Y": "1 year ago",
                     "5Y": "5 years ago", "MAX": "First close"};
const startLabel = () => START_LABEL[Q.range] || "Range start";
function showRangeChange() {
  const p = Q.hist?.points || [], d = Q.data;
  let v = null;
  if (isMacro()) {
    v = p.length > 1 ? (p.at(-1).c - p[0].c) : d?.change ?? null;
    const text = v == null ? "" : `${fmtMacroDelta(v)} ${RANGE_LABEL[Q.range] || Q.range}`;
    setPill($("rangeChg"), text, d?.chgUnit === "pct" ? cls(v) : "flat");
    return;
  }
  if (Q.range === "1D" && d) v = isRate() ? d.change * 100 : d.changePct;
  else if (p.length > 1) v = isRate() ? (p.at(-1).c - p[0].c) * 100 : (p.at(-1).c / p[0].c - 1) * 100;
  const text = v == null ? "" : `${isRate() ? `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} bp` : pct(v)} ${RANGE_LABEL[Q.range]}`;
  setPill($("rangeChg"), text, cls(v));
}

// ---------- key stats
function renderStats() {
  const s = Q.data.stats, c = Q.data.currency || "";
  const date = e => e ? new Date(e * 1000).toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"}) : null;
  const rows = isMacro() ? [
    ["As of", s.asOf],
    ["Frequency", s.freq],
    ["Prior print", s.previousClose != null && px(s.previousClose)],
    ["52-wk high", s.fiftyTwoWeekHigh != null && px(s.fiftyTwoWeekHigh)],
    ["52-wk low", s.fiftyTwoWeekLow != null && px(s.fiftyTwoWeekLow)],
    ["5Y high", s.fiveYearHigh != null && px(s.fiveYearHigh)],
    ["5Y low", s.fiveYearLow != null && px(s.fiveYearLow)],
    ["5Y percentile", s.fiveYearPct != null && `${num(s.fiveYearPct, 0)}th`],
  ].filter(r => r[1]) : [
    ["Open", s.open != null && px(s.open)], ["Day high", s.dayHigh != null && px(s.dayHigh)], ["Day low", s.dayLow != null && px(s.dayLow)],
    ["Prev. close", s.previousClose != null && px(s.previousClose)],
    ["Volume", s.volume ? compact(s.volume) : null], ["Avg. volume", s.averageVolume ? compact(s.averageVolume) : null],
    ["Market cap", s.marketCap && compact(s.marketCap) + " " + (s.marketCapCurrency || c)],  // a CDR: its company's, in USD ["Fund assets", s.totalAssets && compact(s.totalAssets) + " " + c],
    ["P/E (TTM)", s.trailingPE != null && num(s.trailingPE)], ["Forward P/E", s.forwardPE != null && num(s.forwardPE)],
    ["EPS (TTM)", s.trailingEps != null && num(s.trailingEps)], ["Beta", s.beta != null && num(s.beta)],
    ["Dividend yield", s.dividendYield != null ? num(s.dividendYield) + "%" : s.yield != null ? num(s.yield * 100) + "%" : null],
    ["Annual dividend", s.dividendRate != null && "$" + num(s.dividendRate)], ["Ex-dividend", date(s.exDividendDate)],
    ["Expense ratio", s.netExpenseRatio != null && num(s.netExpenseRatio) + "%"],
    ["52-wk high", s.fiftyTwoWeekHigh != null && px(s.fiftyTwoWeekHigh)], ["52-wk low", s.fiftyTwoWeekLow != null && px(s.fiftyTwoWeekLow)],
    ["Shares out.", s.sharesOutstanding && compact(s.sharesOutstanding)],
  ].filter(r => r[1]);
  $("stats").innerHTML = rows.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("") || `<div class="empty">No stats for this instrument.</div>`;
}

// ---------- position, performance, about
function renderPosition() {
  const p = Q.data.position || [];
  $("posCard").hidden = !p.length;
  if (!p.length) return;
  $("pos").innerHTML = p.map(h => {
    const ccy = h.currency === "USD" ? " USD" : "";
    const unit = h.ticker === "GOLD" ? " oz" : " shares";
    return `<div class="pos">
      <div class="pos-h"><b>${esc(h.account)}${h.symbol !== SYMBOL ? ` <span class="muted">· held as ${esc(h.name)}</span>` : ""}</b><span class="muted">${qty(num(h.quantity, h.quantity % 1 ? 4 : 0) + unit)}</span></div>
      <div class="kv two">
        <div><span>Value</span><b>${money(h.value)}${ccy}</b></div>
        <div><span>Today</span><b class="${cls(h.dayChange)}">${PRIVATE ? pct(h.dayPct) : signed(h.dayChange) + " (" + pct(h.dayPct) + ")"}</b></div>
        <div><span>Book cost</span><b>${money(h.cost)}${ccy}</b></div>
        <div><span>All-time</span><b class="${cls(h.gain)}">${PRIVATE ? pct(h.gainPct) : signed(h.gain) + " (" + pct(h.gainPct) + ")"}</b></div>
      </div></div>`;
  }).join("");
}
const MACRO_TO_REL = {
  nfp: "us_nfp", us_cpi: "us_cpi", us_ppi: "us_ppi", us_gdp: "us_gdp", us_core_pce: "us_pce",
  us_retail: "us_retail", claims: "us_claims", jolts: "us_jolts", us_umcsent: "us_umich",
  us_indpro: "us_indpro", us_houst: "us_houst", fed_upper: "us_rate",
  ca_unemp: "ca_unemp", ca_cpi: "ca_cpi", ca_gdp: "ca_gdp", boc: "ca_rate",
  eu_core: "f:eu_core", ez_hicp: "f:eu_hicp", eu_unemp: "f:eu_unemp", eu_gdp: "f:eu_gdp",
  uk_core: "f:uk_core", uk_cpi: "f:uk_cpi", uk_unemp: "f:uk_unemp",
  jp_core: "f:jp_core", jp_unemp: "f:jp_unemp", jp_gdp: "f:jp_gdp",
};

async function renderMacroPerf() {
  const perfEl = $("perf");
  const cardH = perfEl?.closest(".card")?.querySelector("h2");
  const r = Q.data.technicals?.returns || {};
  const u = Q.data.technicals?.returnsUnit || "%";
  const fmt = v => {
    if (v == null) return "—";
    if (u === "bp") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 0)} bp`;
    if (u === "pp") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} pp`;
    if (u === "abs") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 2)}`;
    return pct(v);
  };
  const mid = (SYMBOL.toLowerCase().startsWith("m:") ? SYMBOL.slice(2) : "").toLowerCase();
  const relKey = MACRO_TO_REL[mid];
  const horizons = POLICY_IDS.has(mid) ? ["3M", "6M", "YTD", "1Y"] : ["1M", "3M", "6M", "1Y"];
  const tiles = horizons.map(k => `<div class="perf-i"><span>${k}</span><b>${fmt(r[k])}</b></div>`).join("");

  let calHtml = "";
  if (relKey) {
    try {
      const cal = await getJSON("/api/calendar");
      const evs = (cal.events || []).filter(e => e.key === relKey);
      const next = evs.find(e => e.actual == null) || evs.at(-1);
      if (next) {
        const dt = new Date(next.date + "T12:00").toLocaleDateString("en-CA", {weekday: "short", month: "short", day: "numeric"});
        const when = `${dt}${next.time ? " · " + next.time + " ET" : ""}`;
        calHtml = `<div class="kv two" style="grid-column:1/-1;margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--line)">
          <div><span>${next.actual != null ? "Latest actual" : "Consensus forecast"}</span><b>${esc(next.actual ?? next.forecast ?? "—")}</b></div>
          <div><span>Previous</span><b>${esc(next.prev ?? "—")}</b></div>
          <div><span>${next.actual != null ? "Released" : "Next release"}</span><b>${esc(when)}</b></div>
          ${next.forecastMore ? `<div><span>Also expected</span><b>${esc(next.forecastMore)}</b></div>` : `<div><span>Release</span><b>${esc(next.name)}</b></div>`}
        </div>`;
        if (cardH) cardH.textContent = "Release & Forecast";
      }
    } catch {}
  }
  if (!calHtml && cardH) cardH.textContent = "Cycle Changes";
  perfEl.innerHTML = calHtml + tiles;
}

function renderPerf() {
  if (isMacro()) { renderMacroPerf(); return; }
  const r = Q.data.technicals?.returns;
  if (!r) { $("perf").innerHTML = `<div class="empty">Not enough history.</div>`; return; }
  const u = Q.data.technicals.returnsUnit || "%";
  const fmt = v => {
    if (v == null) return "—";
    if (u === "bp") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 0)} bp`;
    if (u === "pp") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} pp`;
    if (u === "abs") return `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 2)}`;
    return pct(v);
  };
  $("perf").innerHTML = ["1W", "1M", "3M", "6M", "YTD", "1Y"].map(k =>
    `<div class="perf-i"><span>${k}</span><b class="${u === "%" ? cls(r[k]) : ""}">${fmt(r[k])}</b></div>`).join("");
}
function renderAbout() {
  const p = Q.data.profile || {};
  const facts = [["Sector", p.sector], ["Industry", p.industry], ["Fund family", p.fundFamily], ["Category", p.category],
    ["Employees", p.fullTimeEmployees && num(p.fullTimeEmployees, 0)], ["Headquarters", [p.city, p.country].filter(Boolean).join(", ")]].filter(f => f[1]);
  const site = /^https:\/\//.test(p.website || "") ? `<a class="more" href="${esc(p.website)}" target="_blank" rel="noopener noreferrer">${esc(p.website.replace(/^https:\/\/(www\.)?/, ""))} ›</a>` : "";
  $("aboutCard").hidden = !p.longBusinessSummary && !facts.length;
  const summary = p.longBusinessSummary || "";
  $("about").innerHTML = (summary ? `<p class="about-p" id="aboutP">${esc(summary)}</p>${summary.length > 320 ? '<button class="linkbtn" id="aboutMore">Show more</button>' : ""}` : "")
    + `<div class="kv two" style="margin-top:12px">${facts.map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("")}</div>${site}`;
  const more = $("aboutMore");
  if (more) more.onclick = () => { $("aboutP").classList.toggle("open"); more.textContent = $("aboutP").classList.contains("open") ? "Show less" : "Show more"; };
}

// ---------- technicals
function bar(value, min, max, marks = [], color = "var(--accent)") {
  const pos = v => Math.max(0, Math.min(100, (v - min) / (max - min) * 100));
  return `<div class="gauge">${marks.map(m => `<i style="left:${pos(m)}%"></i>`).join("")}
    <b style="left:${pos(value)}%;background:${color}"></b></div>`;
}
function renderMacroTech() {
  const sec = $("techSec"), pts = Q.hist?.points || [];
  if (!sec || !pts.length) return;
  sec.hidden = false;
  const h2 = sec.querySelector("h2"), foot = sec.querySelector(".footnote");
  if (h2) h2.textContent = "Macro Regime & Distribution";
  if (foot) foot.textContent = "Statistical distribution, regime stance, and recent prints for the selected range.";
  $("techAsOf").textContent = `${pts.length} observations (${Q.range})`;

  const vals = pts.map(p => p.c).filter(v => v != null && isFinite(v));
  const cur = vals.at(-1), mean = vals.reduce((a, b) => a + b, 0) / vals.length;
  const sd = Math.sqrt(vals.reduce((a, b) => a + (b - mean) ** 2, 0) / vals.length);
  const z = sd > 1e-9 ? (cur - mean) / sd : 0;
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const pctRank = vals.filter(v => v <= cur).length / vals.length * 100;

  const spec = macroSpec();
  const mid = (SYMBOL.toLowerCase().startsWith("m:") ? SYMBOL.slice(2) : "").toLowerCase();
  const recent3 = vals.slice(-3);
  const avg3 = recent3.reduce((a, b) => a + b, 0) / recent3.length;
  const prior3 = vals.slice(-6, -3);
  const prevAvg3 = prior3.length ? prior3.reduce((a, b) => a + b, 0) / prior3.length : avg3;
  const momDelta = avg3 - prevAvg3;

  let stance = Math.abs(z) < 0.5 ? "Near average" : z > 0 ? "Above average" : "Below average";
  let stanceCls = "flat";
  let anchorRow = `<div class="t-row"><span>Vs. window avg</span><b>${fmtMacroDelta(cur - mean)}</b></div>`;
  if (spec.baseline != null) {
    const diff = cur - spec.baseline;
    anchorRow = `<div class="t-row"><span>Vs. ${esc(spec.baselineLabel)}</span><b>${fmtMacroDelta(diff)}</b></div>`;
    if (mid.includes("cli")) { stance = cur >= 100 ? "Expansion (>100)" : "Contraction (<100)"; stanceCls = cur >= 100 ? "up" : "down"; }
    else if (/(2s10s|3m10y)/.test(mid)) { stance = cur < 0 ? "Inverted" : "Normal slope"; stanceCls = cur < 0 ? "down" : "up"; }
    else if (mid.includes("sahm")) { stance = cur >= 0.5 ? "Recession signal" : "Below trigger"; stanceCls = cur >= 0.5 ? "down" : "up"; }
    else if (spec.baseline === 2.0) { stance = cur > 2.3 ? "Above target" : cur < 1.7 ? "Below target" : "At target"; stanceCls = cur > 2.3 ? "down" : "up"; }
  } else if (POLICY_IDS.has(mid)) {
    stance = z > 0.4 ? "Restrictive vs avg" : z < -0.4 ? "Accommodative vs avg" : "Near cycle avg";
  }

  const zBadge = Math.abs(z) >= 1.5 ? ["Extreme", "down"] : Math.abs(z) >= 0.8 ? ["Elevated", "flat"] : ["Normal", "up"];

  // Recent prints (last 6 observations)
  const lastPts = pts.slice(-7);
  const printRows = [];
  for (let i = lastPts.length - 1; i >= Math.max(0, lastPts.length - 6); i--) {
    const p = lastPts[i], prev = i > 0 ? lastPts[i - 1] : null;
    const dlt = prev ? fmtMacroDelta(p.c - prev.c) : "—";
    const dt = typeof p.t === "number" ? new Date(p.t * 1000).toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "2-digit"}) : String(p.t).slice(0, 10);
    printRows.push(`<div class="t-row"><span>${esc(dt)}</span><span><b>${px(p.c)}</b></span><span class="muted">${esc(dlt)}</span></div>`);
  }

  const sectionLink = POLICY_IDS.has(mid) ? ["/rates.html?view=cb", "Central Banks"]
    : /(cpi|pce|ppi|trim|median|hicp|be10|fwd5y5y)/.test(mid) ? ["/rates.html?view=inflation", "Inflation"]
    : /(nfp|unemp|unrate|claims|jolts|sahm|ahe|civpart)/.test(mid) ? ["/rates.html?view=labour", "Labour"]
    : /(gdp|cli|retail|indpro|durables|houst|umcsent|cfnai)/.test(mid) ? ["/rates.html?view=growth", "Global Growth"]
    : ["/rates.html?view=rates", "Rates & Sovereigns"];

  const cards = [
    `<div class="t-card"><div class="t-h"><h3>Regime &amp; Stance</h3><span class="badge ${stanceCls}">${esc(stance)}</span></div>
      ${anchorRow}
      <div class="t-row"><span>3-print average</span><b>${px(avg3)}</b></div>
      <div class="t-row"><span>Momentum (3 vs prior 3)</span><b>${fmtMacroDelta(momDelta)}</b></div>
      <div class="t-row"><span>Window percentile</span><b>${num(pctRank, 0)}th</b></div>
      <div class="t-note">${esc(spec.note)}</div></div>`,

    `<div class="t-card"><div class="t-h"><h3>Distribution</h3><span class="badge ${zBadge[1]}">${z >= 0 ? "+" : "−"}${num(Math.abs(z), 2)}σ · ${zBadge[0]}</span></div>
      <div class="t-big small">Range <b class="muted">${px(lo)} – ${px(hi)}</b></div>
      ${hi > lo ? bar(cur, lo, hi, [mean], "var(--accent)") : ""}
      <div class="gauge-l two"><span>Min ${px(lo)}</span><span>Max ${px(hi)}</span></div>
      <div class="t-row"><span>Window mean</span><b>${px(mean)}</b></div>
      <div class="t-row"><span>Std. deviation (1σ)</span><b>${num(sd, dec())}</b></div>
      <div class="t-note">Tick mark shows the window mean; dot marks the latest print.</div></div>`,

    `<div class="t-card"><div class="t-h"><h3>Recent Prints</h3><span class="muted" style="font-size:11px">Latest 6</span></div>
      <div class="t-row head"><span>Date</span><span>Print</span><span>Change</span></div>
      ${printRows.join("")}</div>`,

    `<div class="t-card"><div class="t-h"><h3>Connected Tools</h3></div>
      <div style="display:flex;flex-direction:column;gap:8px;margin-top:6px">
        <a class="toggle" href="${sectionLink[0]}" style="text-align:left;padding:8px 12px;height:auto">${sectionLink[1]} overview ›</a>
        <a class="toggle" href="/curves.html" style="text-align:left;padding:8px 12px;height:auto">Yield Curve Analyzer ›</a>
        <a class="toggle" href="/rates.html?view=polymarket" style="text-align:left;padding:8px 12px;height:auto">Prediction Markets (Polymarket) ›</a>
      </div>
      <div class="t-note">Jump straight to curve pricing, macro peers, or live Polymarket odds.</div></div>`,
  ];
  $("tech").innerHTML = cards.join("");
}

function renderTech() {
  if (isMacro()) { renderMacroTech(); return; }
  const t = Q.data.technicals;
  $("techSec").hidden = !t;
  if (!t) return;
  $("techAsOf").textContent = "Daily bars to " + t.asOf;
  const cards = [];

  const smaRow = (k, label) => { const s = t.sma[k]; return s.value == null ? "" :
    `<div class="t-row"><span>${label}</span><span>${px(s.value)}</span><b class="${cls(s.diffPct)}">${pct(s.diffPct)}</b></div>`; };
  const above = ["sma20", "sma50", "sma200"].filter(k => t.sma[k].diffPct > 0).length;
  const crossText = t.cross ? `50-day ${t.cross.golden ? "above" : "below"} 200-day${t.cross.since ? " since " + t.cross.since : ""}` : "Needs 200 days of history";
  cards.push(`<div class="t-card"><div class="t-h"><h3>Trend</h3><span class="badge ${above >= 2 ? "up" : above === 0 ? "down" : "flat"}">Price above ${above} of 3</span></div>
    <div class="t-row head"><span>Moving average</span><span>Level</span><span>Price vs.</span></div>
    ${smaRow("sma20", "20-day")}${smaRow("sma50", "50-day")}${smaRow("sma200", "200-day")}
    <div class="t-note">${esc(crossText)}${t.cross ? (t.cross.golden ? " (golden cross)" : " (death cross)") : ""}</div></div>`);

  const rsi = t.rsi, zone = rsi == null ? "" : rsi >= 70 ? "Overbought zone" : rsi <= 30 ? "Oversold zone" : "Neutral";
  const m = t.macd, rising = m.hist != null && m.histPrev != null && m.hist > m.histPrev;
  cards.push(`<div class="t-card"><div class="t-h"><h3>Momentum</h3><span class="badge ${rsi >= 70 ? "down" : rsi <= 30 ? "up" : "flat"}">${zone}</span></div>
    <div class="t-big">RSI (14) <b>${num(rsi, 1)}</b></div>
    ${rsi == null ? "" : bar(rsi, 0, 100, [30, 70], rsi >= 70 ? "var(--down)" : rsi <= 30 ? "var(--up)" : "var(--accent)")}
    <div class="gauge-l"><span>0</span><span>30</span><span>70</span><span>100</span></div>
    <div class="t-row"><span>MACD (12,26)</span><b>${num(m.macd, 3)}</b></div>
    <div class="t-row"><span>Signal (9)</span><b>${num(m.signal, 3)}</b></div>
    <div class="t-row"><span>Histogram</span><b class="${cls(m.hist)}">${num(m.hist, 3)}</b></div>
    <div class="t-note">MACD ${m.hist > 0 ? "above" : "below"} its signal line; histogram ${rising ? "rising" : "falling"}.</div></div>`);

  const b = t.bollinger;
  cards.push(`<div class="t-card"><div class="t-h"><h3>Volatility</h3></div>
    <div class="t-row"><span>ATR (14)</span><b>${px(t.atr)} <span class="muted">(${num(t.atrPct)}% of price)</span></b></div>
    <div class="t-row"><span>Realized vol, 20-day</span><b>${num(t.vol20, 1)}%</b></div>
    <div class="t-row"><span>Realized vol, 60-day</span><b>${num(t.vol60, 1)}%</b></div>
    <div class="t-row"><span>Bollinger band</span><b>${px(b.lower)} – ${px(b.upper)}</b></div>
    <div class="t-big small">%B <b>${num(b.pctB, 2)}</b> <span class="muted">· width ${num(b.bandwidth, 1)}%</span></div>
    ${b.pctB == null ? "" : bar(b.pctB, -0.2, 1.2, [0, 1])}
    <div class="gauge-l"><span></span><span>Lower</span><span>Upper</span><span></span></div>
    <div class="t-note">Annualized from daily log returns.</div></div>`);

  const r52 = t.range52, r20 = t.range20;
  cards.push(`<div class="t-card"><div class="t-h"><h3>Range</h3></div>
    <div class="t-big small">52-week <b class="${cls(r52.fromHigh)}">${num(r52.fromHigh)}%</b> <span class="muted">from high</span></div>
    ${bar(t.price, r52.low, r52.high, [], "var(--text)")}
    <div class="gauge-l two"><span>${px(r52.low)}</span><span>${px(r52.high)}</span></div>
    <div class="t-row"><span>20-day high</span><b>${px(r20.high)}</b></div>
    <div class="t-row"><span>20-day low</span><b>${px(r20.low)}</b></div>
    <div class="t-row"><span>Max drawdown, 1Y</span><b class="down">${num(t.maxDrawdown)}%</b></div></div>`);

  if (t.volume) {
    const v = t.volume;
    cards.push(`<div class="t-card"><div class="t-h"><h3>Volume</h3><span class="badge ${v.rel >= 1.5 ? "up" : "flat"}">${num(v.rel, 2)}× average</span></div>
      <div class="t-row"><span>Last session</span><b>${compact(v.last)}</b></div>
      <div class="t-row"><span>20-day average</span><b>${compact(v.avg20)}</b></div>
      <div class="t-row"><span>Relative volume</span><b>${num(v.rel, 2)}×</b></div>
      <div class="t-note">Relative volume above 1.5× often comes with news or a breakout.</div></div>`);
  }
  $("tech").innerHTML = cards.join("");
}

// ---------- news
async function loadNews() {
  try {
    const d = await getJSON("/api/symbol-news?symbol=" + encodeURIComponent(SYMBOL));
    $("qNews").innerHTML = d.items.map(i => {
      const href = /^https:\/\//.test(i.link) ? i.link : "#";
      return `<a class="news" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${readAttr(i.title, i.source)}>
        <div class="meta"><span>${esc(i.source)}</span>${i.published ? `<span>·</span><span>${ago(i.published)}</span>` : ""}</div>
        <h3>${esc(i.title)}</h3>${i.summary ? `<p>${esc(i.summary)}</p>` : ""}</a>`;
    }).join("") || `<div class="empty">No recent stories.</div>`;
    riseChildren($("qNews"));
  } catch { $("qNews").innerHTML = `<div class="empty">News couldn't load.</div>`; }
}

// ---------- tabs: Summary | Chart | Financials | Segments & Debt | Valuation (DCF) | Comps | Filings & Insiders
const QTABS = {summary: null, chart: null, financials: "fin", segments: "seg", dcf: "dcf", comps: "comps", filings: "filings"};
const FIN_TABS = new Set(["financials", "segments", "dcf"]);
function showQTab(t, write = true) {
  if (FORMULA) t = "chart";
  if (!(t in QTABS) || $("qTabs").hidden || (QTABS[t] && Q.data?.quoteType !== "EQUITY")) t = "summary";
  $("qTabs").querySelectorAll("button[data-t]").forEach(b => b.classList.toggle("on", b.dataset.t === t));
  const fin = FIN_TABS.has(t);
  $("pane-summary").hidden = t !== "summary";
  $("pane-chart").hidden = t !== "chart";
  $("pane-fin").hidden = !fin;
  $("pane-comps").hidden = t !== "comps";
  $("pane-filings").hidden = t !== "filings";
  $("xlsBtn").hidden = !fin; $("fAsOf").hidden = !fin;
  const eqSym = Q.data?.yahoo || Q.data?.symbol || SYMBOL;
  if (t === "summary") drawQuoteChart();
  else if (t === "chart") TChart.show(SYMBOL, {
    exchange: Q.data.exchange,
    dec: isMacro() ? (Q.data.dec ?? 2) : (isRate() ? 3 : dec()),
    rate: isRate() || (isMacro() && Q.data.chgUnit === "bp" && Q.data.unit === "%"),
    macro: isMacro(),
    unit: Q.data.unit,
    chgUnit: Q.data.chgUnit,
  });
  else if (fin) FinPanel.show(eqSym, QTABS[t]);
  else if (t === "comps") FilingsPanel.showComps(eqSym);
  else if (t === "filings") FilingsPanel.showFilings(eqSym);
  const h = t === "summary" ? "" : "#" + t;
  if (write && location.hash !== h) history.replaceState(null, "", location.pathname + location.search + h);
}

// ---------- load
async function loadQuote() {
  try {
    Q.data = await getJSON("/api/quote?symbol=" + encodeURIComponent(SYMBOL));
    $("qError").hidden = true;
    renderHead(); renderStats(); renderPosition(); renderPerf(); renderAbout(); renderTech(); drawQuoteChart();
    if ($("tsBtn")) $("tsBtn").hidden = Q.data.quoteType !== "EQUITY";
    if (!loadQuote.done) {
      loadQuote.done = true;
      riseChildren($("tech")); riseChildren($("perf")); QX.render(Q.data);
      if (Q.data.quoteType === "EQUITY" && window.FilingsPanel) FilingsPanel.initSummary(Q.data.yahoo || Q.data.symbol);
    }
    const isPop = new URLSearchParams(location.search).get("popout") === "1";
    if (!isPop && window.BroadcastChannel) {
      try { new BroadcastChannel("gw_symbol").postMessage({symbol: SYMBOL}); } catch {}
    }
  } catch (e) {
    $("qName").textContent = SYMBOL;
    $("qError").hidden = false;
    $("qError").textContent = `Couldn't find data for ${SYMBOL}. Try the search box to pick an exact ticker (TSX listings end in .TO).`;
  }
}

initHeader();
function loadFormula() {
  let legs = null;
  try { legs = TCX.parseFormula(SYMBOL).symbols; } catch (e) { $("qError").hidden = false; $("qError").textContent = e.message; }
  document.title = `${SYMBOL} · Formula`;
  $("qSym").textContent = SYMBOL; $("qType").textContent = "Formula"; $("qEx").textContent = "Custom chart";
  $("qName").textContent = legs ? "Built from " + legs.join(", ") : SYMBOL;
  $("qPrice").textContent = ""; $("qTime").textContent = "A plain A/B keeps candles; any other formula is a line of closes. No volume.";
  if (!legs) return;
  Q.data = {symbol: SYMBOL, name: SYMBOL, quoteType: "FORMULA"};
  Q.tabsReady = true;
  $("qTabs").hidden = false;
  $("qTabs").querySelectorAll("button[data-t]").forEach(b => { b.hidden = b.dataset.t !== "chart"; });
  showQTab("chart", false);
}
onPrivacy(() => { if (Q.data && !FORMULA) renderPosition(); });

$("popChartBtn")?.addEventListener("click", () => {
  window.popOutWindow?.(`/quote.html?s=${encodeURIComponent(SYMBOL)}&popout=1#chart`, "chart", `${SYMBOL} — Chart`);
});
(() => {
  const isPop = new URLSearchParams(location.search).get("popout") === "1";
  const fb = $("followBtn");
  if (!isPop || !fb) return;
  fb.hidden = false;
  let follow = localStorage.getItem("gw_pop_follow") !== "0";
  const syncBtn = () => { fb.classList.toggle("on", follow); fb.textContent = follow ? "Following symbol" : "Follow symbol"; };
  syncBtn();
  fb.onclick = () => { follow = !follow; localStorage.setItem("gw_pop_follow", follow ? "1" : "0"); syncBtn(); };
  if (window.BroadcastChannel) {
    const ch = new BroadcastChannel("gw_symbol");
    ch.onmessage = ev => {
      const next = ev.data?.symbol;
      if (follow && next && next !== SYMBOL) location.href = `/quote.html?s=${encodeURIComponent(next)}&popout=1#chart`;
    };
  }
})();
$("ranges").querySelectorAll("button").forEach(b => {
  b.classList.toggle("on", b.dataset.r === Q.range);
  b.onclick = () => {
    $("ranges").querySelectorAll("button").forEach(x => x.classList.remove("on"));
    b.classList.add("on");
    Q.range = b.dataset.r;
    const box = $("custRng");
    if (Q.range === "CUSTOM") {
      if (box) {
        box.hidden = false;
        const today = new Date().toISOString().slice(0, 10);
        const yrAgo = new Date(Date.now() - 365 * 864e5).toISOString().slice(0, 10);
        if (!$("custFrom").value) $("custFrom").value = Q.customFrom || yrAgo;
        if (!$("custTo").value) $("custTo").value = Q.customTo || today;
        Q.customFrom = $("custFrom").value;
        Q.customTo = $("custTo").value;
      }
      loadChart();
    } else {
      if (box) box.hidden = true;
      loadChart();
    }
  };
});
$("custApply")?.addEventListener("click", () => {
  Q.customFrom = $("custFrom").value;
  Q.customTo = $("custTo").value;
  Q.range = "CUSTOM";
  loadChart();
});
$("overlays").addEventListener("click", e => {
  const b = e.target.closest("button[data-o]");
  if (!b) return;
  const k = b.dataset.o;
  if (Q.overlays.has(k)) Q.overlays.delete(k); else { Q.overlays.add(k); Q.justAdded = k; }
  b.classList.toggle("on"); drawQuoteChart();
});
window.addEventListener("resize", () => drawQuoteChart());
$("qTabs").querySelectorAll("button[data-t]").forEach(b => b.onclick = () => showQTab(b.dataset.t));
window.addEventListener("hashchange", () => { if (Q.data) showQTab(location.hash.slice(1) || "summary", false); });
if (FORMULA) loadFormula();
else {
  loadQuote().then(loadChart); loadNews();
  setInterval(() => { if (marketOpen()) { loadQuote(); if (Q.range === "1D") loadChart(false); } }, 15000);
}

// "‹ Back" returns to wherever you came from on this site (Home, Portfolio, Macro), else Home
$("backLink").addEventListener("click", e => {
  if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) { e.preventDefault(); history.back(); }
});
