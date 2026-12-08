import {drawChart} from "/lib/charts.js";
import {registerChart} from "/lib/export.js";
import {$, cls, compact, esc, getJSON, num, pct, refetchIfStale} from "/lib/format.js";
import {REDUCED} from "/lib/motion.js";
import {MON, SIGN, niceTicks} from "/macro.js";

// FX & Commodities tab: "FX vs its drivers" — any two series on one dated chart with two axes, plus how
// tightly they move together (level and weekly-change correlation) and the typical sensitivity.
// Loaded after macro.js, so it reuses its helpers (niceTicks, SIGN, MON).

// kind: px = price (moves in %), y = yield in % (moves in bp), bp = spread in bp, lvl = index level (moves in points)
const DRV_OPTS = [
  ["FX", [["usdcad", "USD/CAD", "px"], ["eurusd", "EUR/USD", "px"], ["usdjpy", "USD/JPY", "px"], ["gbpusd", "GBP/USD", "px"],
          ["audusd", "AUD/USD", "px"], ["usdcny", "USD/CNY", "px"], ["usdmxn", "USD/MXN", "px"], ["dxy", "US dollar index", "px"]]],
  ["Commodities", [["gold", "Gold", "px"], ["silver", "Silver", "px"], ["copper", "Copper", "px"], ["wti", "WTI crude", "px"],
                   ["brent", "Brent crude", "px"], ["natgas", "US natural gas", "px"], ["cu_au", "Copper/gold ratio", "px"]]],
  ["Rates & spreads", [["us_ca_2y", "US − Canada 2Y", "bp"], ["eu_us_2y", "Euro AAA − US 2Y", "bp"], ["ca_us_10y", "Canada − US 10Y", "bp"],
                       ["us_eur_10y", "US − Euro AAA 10Y", "bp"], ["us2", "US 2Y", "y"], ["us10", "US 10Y", "y"],
                       ["us_real10", "US 10Y real yield", "y"], ["ca2", "Canada 2Y", "y"], ["eur2", "Euro AAA 2Y", "y"],
                       ["us_2s10s", "US 2s10s", "bp"], ["us_hy", "US high yield OAS", "bp"]]],
  ["Risk", [["vix", "VIX", "lvl"], ["move", "MOVE index", "lvl"], ["spx", "S&P 500", "px"], ["tsx", "S&P/TSX", "px"]]],
];
const DRV = Object.fromEntries(DRV_OPTS.flatMap(([, xs]) => xs.map(([id, label, kind]) => [id, {id, label, kind}])));
const DRV_PRESETS = [
  {a: "usdcad", b: "us_ca_2y", inv: false, name: "USD/CAD vs US − Canada 2Y",
   why: "A wider US−Canada 2Y gap (US rates higher) tends to lift USD/CAD."},
  {a: "eurusd", b: "eu_us_2y", inv: false, name: "EUR/USD vs Euro − US 2Y",
   why: "When euro-area 2Y yields rise relative to the US, EUR/USD usually follows."},
  {a: "usdjpy", b: "us10", inv: false, name: "USD/JPY vs US 10Y",
   why: "With Japanese yields anchored, USD/JPY has tracked US 10Y yields closely."},
  {a: "gold", b: "us_real10", inv: true, name: "Gold vs US real yield (inverted)",
   why: "Gold pays no income, so it usually does better when real yields fall. The right axis is flipped so the lines move together."},
  {a: "dxy", b: "us2", inv: false, name: "Dollar index vs US 2Y",
   why: "The broad dollar often rises with the front end of the US curve."},
  {a: "audusd", b: "copper", inv: false, name: "AUD/USD vs copper",
   why: "Australia is a big metals exporter, so the Aussie dollar tends to move with copper."},
  {a: "usdcad", b: "wti", inv: true, name: "USD/CAD vs oil (inverted)",
   why: "Higher oil usually supports the Canadian dollar, which means a lower USD/CAD."},
];
const D = {a: "usdcad", b: "us_ca_2y", inv: false, range: "1Y", why: DRV_PRESETS[0].why, cache: {}};
const COL_A = "#0a84ff", COL_B = "#ff9f0a";

async function drvSeries(id) {
  const key = id + D.range;
  if (!D.cache[key]) D.cache[key] = getJSON(`/api/macro/series?id=${id}&range=${D.range}`).catch(e => { delete D.cache[key]; throw e; });
  return D.cache[key];
}
// change between two observations in the series' natural unit
const chgOf = (kind, a, b) => kind === "px" ? (b / a - 1) * 100 : kind === "y" ? (b - a) * 100 : b - a;
const chgUnit = kind => kind === "px" ? "%" : kind === "lvl" ? " pts" : " bp";
const fmtChgK = (kind, c) => c == null || !isFinite(c) ? "—" : SIGN(+c.toFixed(kind === "px" ? 1 : 0)) + num(Math.abs(c), kind === "px" ? 1 : 0) + chgUnit(kind);
function corr(x, y) {
  const n = x.length; if (n < 3) return null;
  const mx = x.reduce((a, b) => a + b, 0) / n, my = y.reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const dx = x[i] - mx, dy = y[i] - my; sxy += dx * dy; sxx += dx * dx; syy += dy * dy; }
  return sxx && syy ? {r: sxy / Math.sqrt(sxx * syy), slope: sxy / sxx} : null;  // slope: y on x
}
const corrWord = r => r == null ? "" : Math.abs(r) >= 0.7 ? "strong" : Math.abs(r) >= 0.4 ? "moderate" : Math.abs(r) >= 0.2 ? "weak" : "little to none";

async function renderDrivers(animate = true) {
  const A = DRV[D.a], B = DRV[D.b], want = [D.a, D.b, D.range, D.inv].join();
  D.want = want;
  $("drvPresets").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.i !== undefined &&
    DRV_PRESETS[b.dataset.i].a === D.a && DRV_PRESETS[b.dataset.i].b === D.b && DRV_PRESETS[b.dataset.i].inv === D.inv));
  let sa, sb;
  try { [sa, sb] = await Promise.all([drvSeries(D.a), drvSeries(D.b)]); }
  catch { $("drvStats").innerHTML = `<div class="empty">Couldn't load one of the series.</div>`; return; }
  if (D.want !== want) return;
  // align on dates both have
  const mb = new Map(sb.points.filter(p => p.c != null).map(p => [p.t, p.c]));
  const pts = sa.points.filter(p => p.c != null && mb.has(p.t)).map(p => ({t: p.t, ms: Date.parse(p.t + "T00:00:00Z"), a: p.c, b: mb.get(p.t)}));
  const svg = $("drvChart"), tip = $("drvTip");
  const W = svg.clientWidth || 800, H = 320, L = 52, R = 52, T = 12, Bm = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (pts.length < 5) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ax">Not enough overlapping data</text>`; $("drvStats").innerHTML = ""; return; }
  const ext = k => { const v = pts.map(p => p[k]); let lo = Math.min(...v), hi = Math.max(...v); const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.01 || 1; return [lo - pad, hi + pad]; };
  const [la, ha] = ext("a"), [lb, hb] = ext("b"), t0 = pts[0].ms, t1 = pts.at(-1).ms;
  const X = m => L + (m - t0) / (t1 - t0 || 1) * (W - L - R);
  const YA = v => T + (1 - (v - la) / (ha - la)) * (H - T - Bm);
  const YB = v => { const f = (v - lb) / (hb - lb); return T + (D.inv ? f : 1 - f) * (H - T - Bm); };
  const decOf = (lo, hi) => hi - lo < 0.1 ? 4 : hi - lo < 2 ? 2 : hi - lo < 20 ? 1 : 0;
  const da = decOf(la, ha), db = decOf(lb, hb);
  const ga = niceTicks(la, ha, 5).map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${YA(t)}" y2="${YA(t)}"/><text class="ax" x="${L - 6}" y="${YA(t) + 3}" text-anchor="end" fill="${COL_A}" style="fill:${COL_A}">${num(t, da)}</text>`).join("");
  const gb = niceTicks(lb, hb, 5).map(t => `<text class="ax" x="${W - R + 6}" y="${YB(t) + 3}" style="fill:${COL_B}">${num(t, db)}</text>`).join("");
  const span = (t1 - t0) / 864e5, stepM = span > 1500 ? 12 : span > 700 ? 6 : span > 300 ? 2 : 1, xl = [];
  const d = new Date(t0); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  for (; d.getTime() <= t1; d.setUTCMonth(d.getUTCMonth() + stepM)) {
    xl.push(`<text class="ax" x="${X(d.getTime())}" y="${H - 8}" text-anchor="middle">${stepM === 12 ? d.getUTCFullYear() : MON[d.getUTCMonth()] + " " + String(d.getUTCFullYear()).slice(2)}</text>`);
  }
  const path = (k, Y) => pts.map((p, i) => `${i ? "L" : "M"}${X(p.ms).toFixed(1)} ${Y(p[k]).toFixed(1)}`).join(" ");
  const anim = animate && !REDUCED;
  svg.innerHTML = ga + gb + xl.join("")
    + `<path d="${path("b", YB)}" fill="none" stroke="${COL_B}" stroke-width="1.8" stroke-linejoin="round" ${anim ? 'pathLength="1" class="ln-draw" style="animation-delay:120ms"' : ""}/>`
    + `<path d="${path("a", YA)}" fill="none" stroke="${COL_A}" stroke-width="2" stroke-linejoin="round" ${anim ? 'pathLength="1" class="ln-draw"' : ""}/>`
    + `<line class="cx" y1="${T}" y2="${H - Bm}" stroke="var(--text-3)" opacity="0"/>`;
  registerChart(svg, {title: `${A.label} vs ${B.label}`, kind: "line", x: pts.map(p => p.t), dec: Math.max(da, db),
    series: [{name: A.label, values: pts.map(p => p.a)}, {name: B.label + (D.inv ? " (inverted on the page)" : ""), values: pts.map(p => p.b), axis: 2}]});
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * W;
    const m = t0 + Math.max(0, Math.min(1, (px - L) / (W - L - R))) * (t1 - t0);
    let i = pts.findIndex(p => p.ms >= m); if (i < 0) i = pts.length - 1;
    const p = pts[i], cx = svg.querySelector(".cx");
    cx.setAttribute("x1", X(p.ms)); cx.setAttribute("x2", X(p.ms)); cx.setAttribute("opacity", 1);
    tip.innerHTML = `<b>${esc(p.t)}</b><br><span style="color:${COL_A}">●</span> ${esc(A.label)} <b>${num(p.a, sa.dec)}</b><br><span style="color:${COL_B}">●</span> ${esc(B.label)} <b>${num(p.b, sb.dec)}${B.kind === "y" ? "%" : B.kind === "bp" ? " bp" : ""}</b>`;
    tip.style.left = Math.min(Math.max(X(p.ms) / W * r.width, 110), r.width - 110) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };

  $("drvLegend").innerHTML = `<span><i style="background:${COL_A}"></i>${esc(A.label)} (left)</span><span><i style="background:${COL_B}"></i>${esc(B.label)} (right${D.inv ? ", inverted" : ""})</span>`;

  // statistics: level correlation, weekly-change correlation, sensitivity
  const lv = corr(pts.map(p => p.b), pts.map(p => p.a));
  const wk = []; for (let i = pts.length - 1; i >= 5; i -= 5) wk.push([chgOf(B.kind, pts[i - 5].b, pts[i].b), chgOf(A.kind, pts[i - 5].a, pts[i].a)]);
  const wc = corr(wk.map(w => w[0]), wk.map(w => w[1]));
  const unitB = B.kind === "px" ? 1 : 10, perB = B.kind === "px" ? "1% move" : B.kind === "lvl" ? "10-point move" : "10 bp move";
  const sens = wc ? wc.slope * unitB : null;
  const totA = chgOf(A.kind, pts[0].a, pts.at(-1).a), totB = chgOf(B.kind, pts[0].b, pts.at(-1).b);
  const rTxt = c => c == null ? "—" : `${SIGN(+c.r.toFixed(2))}${num(Math.abs(c.r), 2)} <small class="muted">${corrWord(c.r)}</small>`;
  $("drvStats").innerHTML = [
    [`${esc(A.label)} over ${esc(D.range)}`, `<span class="${cls(totA)}">${fmtChgK(A.kind, totA)}</span>`],
    [`${esc(B.label)} over ${esc(D.range)}`, fmtChgK(B.kind, totB)],
    ["Correlation of levels", rTxt(lv)],
    ["Correlation of weekly changes", rTxt(wc)],
    [`${esc(A.label)} per ${perB} in ${esc(B.label)}`, sens == null ? "—" : fmtChgK(A.kind, sens)],
    ["Weeks in sample", String(wk.length)],
  ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("");
  $("drvNote").textContent = (D.why ? D.why + " " : "") + "Levels can look correlated just because both trended; the weekly-change correlation is the stricter test. Sensitivity is the average weekly co-move over this window, not a forecast.";
}

function initDrivers() {
  const opts = DRV_OPTS.map(([g, xs]) => `<optgroup label="${g}">${xs.map(([id, l]) => `<option value="${id}">${esc(l)}</option>`).join("")}</optgroup>`).join("");
  $("drvA").innerHTML = opts; $("drvB").innerHTML = opts;
  const sync = () => { $("drvA").value = D.a; $("drvB").value = D.b; $("drvInv").checked = D.inv; };
  $("drvPresets").innerHTML = DRV_PRESETS.map((p, i) => `<button data-i="${i}">${esc(p.name)}</button>`).join("");
  $("drvPresets").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    const p = DRV_PRESETS[b.dataset.i]; Object.assign(D, {a: p.a, b: p.b, inv: p.inv, why: p.why}); sync(); renderDrivers();
  });
  const custom = () => { D.a = $("drvA").value; D.b = $("drvB").value; D.inv = $("drvInv").checked;
    const p = DRV_PRESETS.find(x => x.a === D.a && x.b === D.b); D.why = p ? p.why : ""; renderDrivers(); };
  $("drvA").onchange = custom; $("drvB").onchange = custom; $("drvInv").onchange = custom;
  $("drvRanges").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    $("drvRanges").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    D.range = b.dataset.r; renderDrivers();
  });
  let t; window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(() => { renderDrivers(false); renderReerChart(); }, 250); });
  sync(); renderDrivers();
}
initDrivers();

// ---------- BIS Real Effective Exchange Rates (REER) & Crypto Market Pulse
let REER_DATA = null, REER_SEL = "USD";
async function loadReer() {
  if (!$("reerTable")) return;
  try {
    const d = await getJSON("/api/cross/reer");
    REER_DATA = d;
    if (d.asOf) $("reerSub").textContent = `Bank for International Settlements broad REER (${d.asOf}) · Deviation from 10-year real trade-weighted mean`;
    if (d.currencies?.length && !d.currencies.some(c => c.currency === REER_SEL)) REER_SEL = d.currencies[0].currency;
    renderReerTable();
    refetchIfStale(d, "cc-reer", loadReer);
  } catch {
    $("reerTable").innerHTML = `<div class="empty">Couldn't load BIS REER data right now.</div>`;
  }
}

function renderReerTable() {
  const list = REER_DATA?.currencies || [];
  if (!list.length) return;
  $("reerTable").innerHTML = `<table class="pf-tbl">
    <thead><tr><th>Currency</th><th>REER</th><th>10Y Avg</th><th>vs 10Y Avg</th><th>1Y Chg</th><th>Valuation</th></tr></thead>
    <tbody>${list.map(c => {
      const vCls = c.valuation === "Rich" ? "down" : c.valuation === "Cheap" ? "up" : "flat";
      return `<tr class="${c.currency === REER_SEL ? "comps-tgt" : ""}" data-ccy="${esc(c.currency)}" style="cursor:pointer">
        <td><b>${esc(c.currency)}</b> <small class="muted">${esc(c.name)}</small></td>
        <td>${num(c.reer, 1)}</td>
        <td>${num(c.avg10y, 1)}</td>
        <td class="${cls(c.vsAvg10yPct)}"><b>${pct(c.vsAvg10yPct)}</b></td>
        <td class="${cls(c.chg1yPct)}">${pct(c.chg1yPct)}</td>
        <td><span class="badge ${vCls}">${esc(c.valuation)}</span></td>
      </tr>`;
    }).join("")}</tbody></table>`;
  $("reerTable").querySelectorAll("tr[data-ccy]").forEach(tr => tr.onclick = () => {
    REER_SEL = tr.dataset.ccy;
    renderReerTable();
  });
  renderReerChart();
}

function renderReerChart() {
  const c = (REER_DATA?.currencies || []).find(x => x.currency === REER_SEL);
  if (!c || !c.series?.length || !$("reerChart")) return;
  $("reerChartTitle").innerHTML = `<b>${esc(c.currency)} (${esc(c.name)})</b> — 10Y monthly BIS REER vs. mean (${num(c.avg10y, 1)})`;
  drawChart($("reerChart"), $("reerTip"), c.series.map(p => ({t: p.t + "-01", c: p.v})), {
    height: 220, animate: true, name: `${c.currency} REER`, title: `${c.currency} BIS REER (10Y)`,
    decimals: 1, color: "#0a84ff", baseline: c.avg10y, baselineLabel: `10Y avg ${num(c.avg10y, 1)}`,
  });
}

async function loadCryptoPulse() {
  const box = $("cryPulse");
  if (!box) return;
  try {
    const d = await getJSON("/api/cross/crypto-pulse");
    const g = d.global || {}, fg = d.fearGreed || {}, st = d.stablecoins || {};
    const btc = g.btcDomPct || 0, eth = g.ethDomPct || 0, sol = g.solDomPct || 0, other = Math.max(0, 100 - btc - eth - sol);
    const fgTone = fg.score >= 60 ? "up" : fg.score <= 35 ? "down" : "";
    box.innerHTML = `<div class="pf-tiles" style="margin-bottom:10px">
      <div class="pf-t"><span>Total crypto mkt cap</span><b>${g.totalMcapUsd ? "$" + compact(g.totalMcapUsd) : "—"}</b><small class="${cls(g.mcapChg24hPct)}">${g.mcapChg24hPct != null ? pct(g.mcapChg24hPct) + " (24h)" : ""}</small></div>
      <div class="pf-t"><span>24h global volume</span><b>${g.totalVol24hUsd ? "$" + compact(g.totalVol24hUsd) : "—"}</b><small>${g.activeCoins ? num(g.activeCoins, 0) + " tracked coins" : "CoinGecko"}</small></div>
      <div class="pf-t"><span>Fear &amp; Greed Index</span><b class="${fgTone}">${fg.score != null ? `${fg.score} · ${esc(fg.label || "")}` : "—"}</b><small>0 = Extreme Fear · 100 = Extreme Greed</small></div>
      <div class="pf-t"><span>Total stablecoin supply</span><b>${st.totalB != null ? "$" + num(st.totalB, 1) + "B" : "—"}</b><small class="${cls(st.chg30dPct)}">${st.chg30dPct != null ? pct(st.chg30dPct) + " over 30d (DeFiLlama)" : "DeFiLlama"}</small></div>
    </div>
    ${btc > 0 ? `<div class="ex-bar" style="margin-bottom:4px">
      <div style="flex:${btc};background:#f7931a" title="BTC ${num(btc, 1)}%"></div>
      <div style="flex:${eth};background:#627eea" title="ETH ${num(eth, 1)}%"></div>
      <div style="flex:${sol};background:#14f195" title="SOL ${num(sol, 1)}%"></div>
      <div style="flex:${other};background:#636366" title="Others ${num(other, 1)}%"></div>
    </div>
    <div class="ex-lg" style="margin-bottom:12px">
      <span><i style="background:#f7931a"></i>BTC ${num(btc, 1)}%</span>
      <span><i style="background:#627eea"></i>ETH ${num(eth, 1)}%</span>
      <span><i style="background:#14f195"></i>SOL ${num(sol, 1)}%</span>
      <span><i style="background:#636366"></i>Altcoins ${num(other, 1)}%</span>
    </div>` : ""}`;
    refetchIfStale(d, "cc-crypto", loadCryptoPulse);
  } catch {
    box.innerHTML = "";
  }
}

loadReer();
loadCryptoPulse();
