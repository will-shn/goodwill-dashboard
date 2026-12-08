import {$, cls, compact, esc, getJSON, marketOpen, num, pct} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, initSegs, setPill} from "/lib/motion.js";

// Options lab: smile / term structure / surface, expected moves, implied vs realized, put-call parity and a
// strategy builder. Implied vols, forwards and rates come from /api/options/*; the builder's pricing runs here
// (Black-76 on each expiry's parity forward, each leg at its own implied vol).

const QUICK = ["SPY", "SPX", "QQQ", "IWM", "GLD", "TLT", "MU", "LEU", "NVDA", "AAPL"];
const COL = {blue: "#0a84ff", orange: "#ff9f0a", purple: "#bf5af2", green: "#30d158", red: "#ff453a", grey: "#8e8e93", teal: "#64d2ff"};
const O = {sym: null, surf: null, vol: null, chains: {}, view: "smile", smExp: null, token: 0, sb: {exp: null, legs: [], preset: null}, portfolio: null};
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// ---------- formatting
const vp = (v, d = 1) => v == null || !isFinite(v) ? "—" : num(v * 100, d) + "%";
const SGN = x => x > 0 ? "+" : x < 0 ? "−" : "";
const optD = (iso, year) => { const [y, m, d] = iso.split("-"); return `${MON[+m - 1]} ${+d}${year || +y !== new Date().getFullYear() ? ", " + y : ""}`; };
const daysTo = iso => Math.max(0, Math.round((Date.parse(iso + "T21:00:00Z") - Date.now()) / 864e5));
const px = (x, d) => x == null || !isFinite(x) ? "—" : num(x, d ?? (Math.abs(x) >= 1000 ? 2 : Math.abs(x) < 10 ? 3 : 2));
function usd(x, signed = false) {
  if (x == null || !isFinite(x)) return "—";
  const a = Math.abs(x), s = signed ? SGN(x) : x < 0 ? "−" : "";
  return s + "$" + (a >= 1e6 ? num(a / 1e6, 2) + "M" : a >= 1e4 ? num(a / 1e3, 1) + "K" : num(a, a >= 100 ? 0 : 2));
}
function niceTicks(lo, hi, n) {
  const raw = (hi - lo) / n || 1, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag, out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(+t.toFixed(10));
  return out;
}

// ---------- maths (mirrors options.py)
function ncdf(x) {
  const z = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.3275911 * z);
  const e = 1 - t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) * Math.exp(-z * z);
  return 0.5 * (1 + Math.sign(x) * e);
}
function black(F, K, T, DF, v, call) {
  const sd = v * Math.sqrt(Math.max(T, 0));
  if (sd < 1e-9) return DF * Math.max(call ? F - K : K - F, 0);
  const d1 = (Math.log(F / K) + 0.5 * sd * sd) / sd, d2 = d1 - sd;
  return call ? DF * (F * ncdf(d1) - K * ncdf(d2)) : DF * (K * ncdf(-d2) - F * ncdf(-d1));
}

// ---------- generic x-y chart
// series: [{name, color, pts:[{x,y}], width, dash, dots, fill}] ; o: height, yFmt, xFmt, xTicks, xScale, vlines, hlines, bands, tip, animate
function xyChart(svg, tip, series, o = {}) {
  const W = svg.clientWidth || 700, H = o.height || 320, L = o.left ?? 50, R = 14, T = 12, B = 26;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const all = series.flatMap(s => s.pts.filter(p => p.y != null && isFinite(p.y)));
  if (!all.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" class="ax">${esc(o.empty || "No data")}</text>`; svg.onmousemove = null; return; }
  const fx = o.xScale === "sqrt" ? Math.sqrt : x => x;
  const x0 = o.xMin ?? Math.min(...all.map(p => p.x)), x1 = o.xMax ?? Math.max(...all.map(p => p.x));
  const ys = all.map(p => p.y).concat(o.yInclude || [], (o.hlines || []).map(h => h.y));
  let lo = Math.min(...ys), hi = Math.max(...ys); const pad = (hi - lo) * 0.08 || Math.abs(hi) * 0.1 || 1; lo -= pad; hi += pad;
  const X = x => L + (fx(x) - fx(x0)) / ((fx(x1) - fx(x0)) || 1) * (W - L - R), Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const yFmt = o.yFmt || (v => num(v, 1)), xFmt = o.xFmt || (v => num(v, 0));
  let g = niceTicks(lo, hi, 5).map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text class="ax" x="${L - 6}" y="${Y(t) + 3}" text-anchor="end">${esc(yFmt(t))}</text>`).join("");
  const xt = o.xTicks || niceTicks(x0, x1, 7).map(t => [t, xFmt(t)]);
  let last = -1e9;
  for (const [x, lab] of xt) { if (x < x0 || x > x1 || X(x) - last < 46) continue; last = X(x); g += `<text class="ax" x="${X(x)}" y="${H - 8}" text-anchor="middle">${esc(lab)}</text>`; }
  for (const b of o.bands || []) g += `<rect x="${X(Math.max(b.x0, x0))}" y="${T}" width="${Math.max(0, X(Math.min(b.x1, x1)) - X(Math.max(b.x0, x0)))}" height="${H - T - B}" fill="${b.color}" opacity=".10"/>`
    + (b.label ? `<text class="ax" x="${X(Math.max(b.x0, x0)) + 4}" y="${T + 11}">${esc(b.label)}</text>` : "");
  for (const h of o.hlines || []) g += `<line x1="${L}" x2="${W - R}" y1="${Y(h.y)}" y2="${Y(h.y)}" stroke="${h.color || "var(--text-3)"}" stroke-dasharray="${h.dash || "3 4"}"/>`
    + (h.label ? `<text class="ax" x="${W - R - 4}" y="${Y(h.y) - 5}" text-anchor="end" style="fill:${h.color || "var(--text-3)"}">${esc(h.label)}</text>` : "");
  for (const v of o.vlines || []) if (v.x >= x0 && v.x <= x1) g += `<line x1="${X(v.x)}" x2="${X(v.x)}" y1="${T}" y2="${H - B}" stroke="${v.color || "var(--text-3)"}" stroke-dasharray="${v.dash || "3 4"}"/>`
    + (v.label ? `<text class="ax" x="${X(v.x) + 4}" y="${T + 22}" style="fill:${v.color || "var(--text-3)"}">${esc(v.label)}</text>` : "");
  const anim = o.animate && !REDUCED, id = svg.id;
  const path = s => s.pts.filter(p => p.y != null && isFinite(p.y) && p.x >= x0 && p.x <= x1).map((p, j) => `${j ? "L" : "M"}${X(p.x).toFixed(1)} ${Y(p.y).toFixed(1)}`).join(" ");
  let body = "";
  series.forEach((s, k) => {
    const d = path(s); if (!d) return;
    if (s.fill) {  // profit above zero in green, loss below in red
      const pts = s.pts.filter(p => p.x >= x0 && p.x <= x1), z = Y(Math.min(Math.max(0, lo), hi));
      const area = `${d} L${X(pts.at(-1).x)} ${z} L${X(pts[0].x)} ${z}Z`;
      body += `<defs><clipPath id="${id}up"><rect x="0" y="0" width="${W}" height="${z}"/></clipPath><clipPath id="${id}dn"><rect x="0" y="${z}" width="${W}" height="${H}"/></clipPath></defs>
        <path d="${area}" fill="${COL.green}" opacity=".16" clip-path="url(#${id}up)" ${anim ? 'class="fade-in"' : ""}/><path d="${area}" fill="${COL.red}" opacity=".16" clip-path="url(#${id}dn)" ${anim ? 'class="fade-in"' : ""}/>`;
    }
    body += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 1.8}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round"
      ${anim && !s.dash ? `pathLength="1" class="ln-draw" style="animation-delay:${k * 90}ms"` : anim ? 'class="fade-in"' : ""}/>`;
    if (s.dots) body += s.pts.filter(p => p.y != null && isFinite(p.y) && p.x >= x0 && p.x <= x1).map(p => `<circle cx="${X(p.x).toFixed(1)}" cy="${Y(p.y).toFixed(1)}" r="${s.dots === true ? 2.4 : s.dots}" fill="${s.color}" ${anim ? 'class="dot-in"' : ""}/>`).join("");
  });
  svg.innerHTML = g + body + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
  if (!o.tip) { svg.onmousemove = null; return; }
  const xs = [...new Set(series[0].pts.filter(p => p.x >= x0 && p.x <= x1).map(p => p.x))];
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) / r.width * W;
    const x = xs.reduce((b, t) => Math.abs(X(t) - mx) < Math.abs(X(b) - mx) ? t : b, xs[0]);
    const cx = svg.querySelector(".cx"); cx.setAttribute("x1", X(x)); cx.setAttribute("x2", X(x)); cx.setAttribute("opacity", 1);
    const near = series.map(s => s.pts.reduce((b, p) => b == null || Math.abs(p.x - x) < Math.abs(b.x - x) ? p : b, null));
    tip.innerHTML = o.tip(x, near);
    tip.style.left = Math.min(Math.max(X(x) / W * r.width, 120), r.width - 120) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };
}
const legend = (el, series) => { el.innerHTML = series.map(s => `<span><svg width="22" height="6"><line x1="0" x2="22" y1="3" y2="3" stroke="${s.color}" stroke-width="2.4" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""}/></svg>${esc(s.name)}</span>`).join(""); };

// ---------- data
async function chain(exp) {
  if (!O.chains[exp]) O.chains[exp] = getJSON(`/api/options/chain?symbol=${encodeURIComponent(O.sym)}&expiry=${exp}`).catch(e => { delete O.chains[exp]; throw e; });
  return O.chains[exp];
}
const S0 = () => O.surf.impliedSpot ?? O.surf.spot;
const listExpiries = () => O.surf.expiries.filter(e => daysTo(e) <= 730);
const expLabel = e => `${optD(e)} · ${daysTo(e)}d`;
const termAt = exp => O.surf.term.find(t => t.expiry === exp);

async function load(sym) {
  sym = sym.trim().toUpperCase();
  if (!sym) return;
  const tok = ++O.token;
  O.sym = sym; O.chains = {}; O.vol = null; O.sb.legs = [];
  localStorage.setItem("oSym", sym);
  history.replaceState(null, "", "?s=" + encodeURIComponent(sym));
  $("oSym").value = sym;
  document.querySelectorAll("#oQuick button").forEach(b => b.classList.toggle("on", b.textContent === sym));
  $("oError").hidden = true;
  $("oName").textContent = `Loading ${sym} option chains…`;
  document.body.classList.add("o-loading");
  try {
    const s = await getJSON(`/api/options/surface?symbol=${encodeURIComponent(sym)}`);
    if (tok !== O.token) return;
    O.surf = s;
  } catch (e) {
    if (tok !== O.token) return;
    document.body.classList.remove("o-loading");
    $("oError").hidden = false;
    const ca = /\.(TO|V|NE|CN)$/.test(sym);
    $("oError").textContent = String(e.message) !== "404" ? `Couldn't load option data for ${sym} (${e.message}).`
      : ca ? `No listed options found for ${sym}. Yahoo only carries US-listed option chains (Canadian names trade options on the Montréal Exchange, which isn't covered).`
      : `No listed options found for ${sym}. Check the symbol: only US-listed option chains (stocks, ETFs and SPX/NDX/RUT/VIX) are covered.`;
    $("oName").textContent = "—";
    return;
  }
  document.body.classList.remove("o-loading");
  const near = O.surf.term.find(t => t.days >= 20) || O.surf.term[0];
  O.smExp = near.expiry; O.sb.exp = near.expiry;
  renderHead(); renderEM(); renderParity();
  renderVolView(true);
  getJSON(`/api/options/vol?symbol=${encodeURIComponent(sym)}`).then(v => { if (tok !== O.token) return; O.vol = v; renderHead(); renderIvRv(true); })
    .catch(() => { $("ivrv").innerHTML = `<div class="empty">Realized volatility unavailable.</div>`; });
  getJSON(`/api/options/earnings-moves?symbol=${encodeURIComponent(sym)}`).then(em => { if (tok !== O.token) return; renderEarningsMoves(em); })
    .catch(() => { if ($("emHist")) $("emHist").innerHTML = ""; });
  initBuilder(tok);
}

// ---------- header tiles
function renderHead() {
  const s = O.surf, chg = s.prev ? (s.spot / s.prev - 1) * 100 : null;
  $("oName").textContent = `${s.name} · ${s.symbol}${s.european ? " · European-style index options" : ""}`;
  $("oSpot").textContent = px(s.spot) + (s.currency ? " " + s.currency : "");
  setPill($("oChg"), pct(chg), cls(chg));
  const gap = s.impliedSpot && s.spot ? (s.impliedSpot / s.spot - 1) * 100 : 0;
  $("oImplied").textContent = [Math.abs(gap) > 0.25 && !(s.lastShare > 0.5) ? `Options imply ${px(s.impliedSpot)} (${pct(gap)} vs the last close)${s.european ? ": index options also trade overnight" : ""}.` : "",
    s.lastShare > 0.5 ? "Bid/ask quotes aren't published outside market hours, so prices are each option's last trade from the latest session: rougher, especially for thinly traded strikes." : ""].filter(Boolean).join(" ");
  const t30 = s.term.reduce((b, t) => Math.abs(t.days - 30) < Math.abs(b.days - 30) ? t : b, s.term[0]);
  const next = s.term.find(t => t.days >= 1 && t.move) || s.term[0];
  const m1 = O.vol?.windows.find(w => w.label === "1M");
  const verdict = r => r == null ? "" : r > 1.25 ? "rich" : r < 0.85 ? "cheap" : "in line";
  const tiles = [
    ["30-day implied vol", vp(s.iv30), "At the money, interpolated"],
    ["1-month realized", m1 ? vp(m1.rv) : "…", m1 ? `IV − RV ${SGN(m1.spread)}${num(Math.abs(m1.spread * 100), 1)} pts · ${verdict(m1.ratio)}` : "Close-to-close, annualized"],
    [`Move by ${optD(next.expiry)}`, next.move != null ? "±" + px(next.move) : "—", next.movePct != null ? `±${num(next.movePct, 2)}% · from the straddle` : ""],
    ["Put skew (30-day)", t30.skew != null ? `${num(t30.skew * 100, 1)} pts` : "—", "IV at 90% strike minus 110%"],
    ["Next earnings", s.earnings ? optD(s.earnings) : "—", s.earnings ? `in ${daysTo(s.earnings)} days` : s.quoteType === "ETF" || s.european ? "Fund or index" : "None scheduled"],
  ];
  $("oTiles").innerHTML = tiles.map(([a, b, c]) => `<div class="pf-t"><span>${esc(a)}</span><b>${esc(b)}</b><small>${esc(c)}</small></div>`).join("");
}

// ---------- volatility views
const BLURB = {
  smile: "Implied volatility by strike for one expiry. Equity and index smiles usually slope down: downside puts cost more volatility than upside calls (the skew). The shaded band is the expected move.",
  term: "At-the-money implied volatility by time to expiry, with the 90% and 110% strikes. Upward sloping is normal in calm markets; inverted (short-dated above long-dated) means stress or an event, like earnings.",
  surface: "Every expiry against strike as a percentage of the forward: the whole volatility surface. Darker cells carry higher implied volatility.",
};
async function renderVolView(animate = false) {
  $("vBlurb").textContent = BLURB[O.view];
  $("vChartWrap").hidden = O.view === "surface"; $("vSurface").hidden = O.view !== "surface";
  if (O.view === "smile") {
    $("vCtl").innerHTML = `<div><span class="ctl-l">Expiry</span><select id="smExp">${listExpiries().map(e => `<option value="${e}" ${e === O.smExp ? "selected" : ""}>${expLabel(e)}</option>`).join("")}</select></div>`;
    $("smExp").onchange = e => { O.smExp = e.target.value; renderVolView(true); };
    const tok = O.token;
    let ch;
    try { ch = await chain(O.smExp); } catch { $("vChart").innerHTML = ""; return; }
    if (tok !== O.token || O.view !== "smile") return;
    renderSmile(ch, animate);
  } else if (O.view === "term") { $("vCtl").innerHTML = ""; renderTerm(animate); }
  else { $("vCtl").innerHTML = `<div class="seg" id="sfMode"><button class="on" data-m="grid">Grid</button><button data-m="3d">3D</button></div>`; initSegs($("vCtl")); renderSurfaceGrid();
    $("sfMode").onclick = e => { const b = e.target.closest("button"); if (!b) return; $("sfMode").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); b.dataset.m === "3d" ? renderSurface3d() : renderSurfaceGrid(); }; }
}

function renderSmile(ch, animate) {
  const F = ch.forward, lo = F * 0.6, hi = F * 1.45;
  const rows = ch.rows.filter(r => r.K >= lo && r.K <= hi);
  const series = [
    {name: "Implied vol (out-of-the-money side)", color: COL.blue, width: 2.4, dots: true, pts: rows.filter(r => r.iv != null).map(r => ({x: r.K, y: r.iv * 100, r}))},
    {name: "Calls", color: COL.orange, dash: "2 3", width: 1.2, pts: rows.filter(r => r.c.iv != null).map(r => ({x: r.K, y: r.c.iv * 100}))},
    {name: "Puts", color: COL.purple, dash: "2 3", width: 1.2, pts: rows.filter(r => r.p.iv != null).map(r => ({x: r.K, y: r.p.iv * 100}))},
  ];
  const ivs = series[0].pts.map(p => p.x);
  const xMin = Math.max(lo, Math.min(...ivs)), xMax = Math.min(hi, Math.max(...ivs));
  const q = v => v == null ? "—" : px(v);
  xyChart($("vChart"), $("vTip"), series, {
    height: 340, animate, xMin, xMax, yFmt: v => num(v, 0) + "%", xFmt: v => num(v, v >= 1000 ? 0 : v >= 100 ? 0 : 1),
    empty: "No two-sided quotes for this expiry",
    vlines: [{x: O.surf.spot, label: "Spot", color: "var(--text-2)"}],
    bands: ch.move ? [{x0: F - ch.move, x1: F + ch.move, color: COL.blue, label: `Expected move ±${px(ch.move)}`}] : [],
    tip: (x, near) => {
      const r = near[0]?.r || ch.rows.find(z => z.K === x);
      return `<b>Strike ${px(x)}</b> · ${num((x / F - 1) * 100, 1)}% vs forward<br>IV <b>${vp(r?.iv)}</b><br>
        <span style="color:${COL.orange}">●</span> Call ${q(r?.c.bid)} / ${q(r?.c.ask)} · IV ${vp(r?.c.iv)} · OI ${r?.c.oi != null ? compact(r.c.oi) : "—"}<br>
        <span style="color:${COL.purple}">●</span> Put ${q(r?.p.bid)} / ${q(r?.p.ask)} · IV ${vp(r?.p.iv)} · OI ${r?.p.oi != null ? compact(r.p.oi) : "—"}`;
    },
  });
  legend($("vLegend"), series);
  $("vLegend").insertAdjacentHTML("beforeend", `<span class="muted">${optD(ch.expiry, true)} · forward ${px(F)} · at-the-money IV ${vp(ch.atmIV)} · ${ch.quotes} strikes quoted</span>`);
}

function renderTerm(animate) {
  const t = O.surf.term.filter(x => x.atmIV != null);
  const series = [
    {name: "At the money", color: COL.blue, width: 2.4, dots: true, pts: t.map(x => ({x: Math.max(x.days, 0.5), y: x.atmIV * 100, t: x}))},
    {name: "90% strike (downside)", color: COL.purple, dash: "5 4", pts: t.map(x => ({x: Math.max(x.days, 0.5), y: x.iv["0.90"] != null ? x.iv["0.90"] * 100 : null}))},
    {name: "110% strike (upside)", color: COL.orange, dash: "5 4", pts: t.map(x => ({x: Math.max(x.days, 0.5), y: x.iv["1.10"] != null ? x.iv["1.10"] * 100 : null}))},
  ];
  const e = O.surf.earnings ? daysTo(O.surf.earnings) : null;
  const ticks = [[7, "1W"], [30, "1M"], [91, "3M"], [182, "6M"], [365, "1Y"], [730, "2Y"]];
  xyChart($("vChart"), $("vTip"), series, {
    height: 340, animate, xScale: "sqrt", xMin: 0.5, xTicks: ticks, yFmt: v => num(v, 0) + "%",
    vlines: e != null ? [{x: Math.max(e, 0.5), label: "Earnings", color: COL.orange}] : [],
    tip: (x, near) => { const p = near[0]; return `<b>${optD(p.t.expiry, true)}</b> · ${p.t.days} days<br>At the money <b>${vp(p.t.atmIV)}</b><br>90% strike ${vp(p.t.iv["0.90"])} · 110% ${vp(p.t.iv["1.10"])}<br>Skew ${p.t.skew != null ? num(p.t.skew * 100, 1) + " pts" : "—"}`; },
  });
  legend($("vLegend"), series);
}

// expiries under 3 days have tiny time value, so their far strikes show huge, meaningless vols: leave them off
const surfTerm = () => { const t = O.surf.term.filter(x => x.days >= 3); return t.length >= 3 ? t : O.surf.term; };
function renderSurfaceGrid() {
  const t = surfTerm(), ms = O.surf.moneyness.map(m => m.toFixed(2));
  const vals = t.flatMap(x => ms.map(m => x.iv[m])).filter(v => v != null);
  const lo = Math.min(...vals), hi = Math.max(...vals);
  const cell = v => { if (v == null) return `<td class="na">—</td>`; const k = hi > lo ? (v - lo) / (hi - lo) : 0.5;
    return `<td style="background:color-mix(in srgb, ${COL.orange} ${Math.round(8 + 72 * k)}%, transparent)">${num(v * 100, 1)}</td>`; };
  $("vSurface").innerHTML = `<div class="o-surf"><table><tr><th>Expiry</th>${ms.map(m => `<th>${Math.round(m * 100)}%</th>`).join("")}<th>ATM</th></tr>
    ${t.map(x => `<tr><td class="dl">${optD(x.expiry)}<small>${x.days}d</small></td>${ms.map(m => cell(x.iv[m])).join("")}<td class="atm">${vp(x.atmIV)}</td></tr>`).join("")}</table></div>
    <div class="o-scale"><span>${vp(lo)}</span><i></i><span>${vp(hi)}</span></div>`;
  $("vLegend").innerHTML = `<span class="muted">Columns are strike ÷ forward price; cells are implied vol in %. Blank where no two-sided quote reaches that far. Expiries under 3 days are left out.</span>`;
}

let plotlyLoading = null;
function renderSurface3d() {
  const box = $("vSurface");
  box.innerHTML = `<div id="sf3d" class="o-3d"><div class="empty">Loading 3D view…</div></div>`;
  plotlyLoading ??= new Promise((ok, bad) => { const s = document.createElement("script"); s.src = "https://cdn.plot.ly/plotly-2.35.2.min.js"; s.onload = ok; s.onerror = bad; document.head.appendChild(s); });
  plotlyLoading.then(() => {
    const t = surfTerm(), ms = O.surf.moneyness, css = getComputedStyle(document.documentElement);
    const text = css.getPropertyValue("--text-2").trim() || "#aaa", line = css.getPropertyValue("--line").trim() || "#444";
    const z = t.map(x => ms.map(m => x.iv[m.toFixed(2)] != null ? x.iv[m.toFixed(2)] * 100 : null));
    $("sf3d").innerHTML = "";
    const axis = title => ({title, color: text, gridcolor: line, zerolinecolor: line, backgroundcolor: "rgba(0,0,0,0)"});
    Plotly.newPlot("sf3d", [{type: "surface", x: ms.map(m => m * 100), y: t.map(x => x.days), z, colorscale: [[0, "#1c2b3f"], [0.5, "#0a84ff"], [1, "#ff9f0a"]],
      connectgaps: true, colorbar: {title: "IV %", tickfont: {color: text}, titlefont: {color: text}},
      hovertemplate: "Strike %{x:.0f}% of forward<br>%{y} days<br>IV %{z:.1f}%<extra></extra>"}],
      {paper_bgcolor: "rgba(0,0,0,0)", margin: {l: 0, r: 0, t: 0, b: 0}, font: {family: "Inter, sans-serif", color: text},
       scene: {xaxis: axis("Strike % of forward"), yaxis: axis("Days to expiry"), zaxis: axis("Implied vol %"), camera: {eye: {x: 1.6, y: -1.6, z: 0.9}}}},
      {displaylogo: false, responsive: true, modeBarButtonsToRemove: ["toImage"]});
  }).catch(() => { box.innerHTML = `<div class="empty">The 3D view needs the Plotly library from cdn.plot.ly, which didn't load. The grid view works offline.</div>`; plotlyLoading = null; });
  $("vLegend").innerHTML = `<span class="muted">Drag to rotate, scroll to zoom.</span>`;
}

// ---------- expected moves
function renderEM() {
  const s = O.surf, S = s.spot, earnDays = s.earnings ? (Date.parse(s.earnings) - Date.now()) / 864e5 : null;
  let flagged = false;
  const rows = s.term.filter(t => t.move != null).map(t => {
    const hasEarn = earnDays != null && t.days >= earnDays && !flagged;
    if (hasEarn) flagged = true;
    return `<tr><td class="nm">${optD(t.expiry, true)}${hasEarn ? ` <span class="tag o-tag">Earnings inside</span>` : ""}<small>${t.days} day${t.days === 1 ? "" : "s"}</small></td>
      <td>${vp(t.atmIV)}</td><td>${px(t.straddle?.price)}</td><td><b>±${px(t.move)}</b></td><td>±${num(t.movePct, 2)}%</td>
      <td>${px(S - t.move)} – ${px(S + t.move)}</td><td>${t.sigmaMove != null ? `${px(t.forward - t.sigmaMove)} – ${px(t.forward + t.sigmaMove)}` : "—"}</td></tr>`;
  }).join("");
  $("emTable").innerHTML = `<table><tr><th>Expiry</th><th>ATM IV</th><th>Straddle</th><th>Expected move</th><th>As %</th><th>Range (straddle)</th><th>1σ range</th></tr>${rows}</table>`;
}

// ---------- put-call parity
function renderParity() {
  const s = O.surf, rows = s.term.filter(t => t.days >= 14).slice(0, 12);
  const bp = x => x == null ? "—" : `${SGN(x)}${num(Math.abs(x) * 1e4, 0)}`;
  $("parity").innerHTML = `<table><tr><th>Expiry</th><th>Forward</th><th>vs spot</th><th>Implied carry</th><th>Treasury</th>${s.european ? "<th>Implied rate</th><th>Gap, bp</th>" : ""}</tr>
    ${rows.map(t => `<tr><td class="nm">${optD(t.expiry, true)}<small>${t.days} days</small></td><td>${px(t.forward)}</td><td>${pct((t.forward / s.spot - 1) * 100)}</td>
      <td>${t.impliedDiv != null ? vp(t.impliedDiv, 2) : "—"}</td><td>${vp(t.rate, 2)}</td>
      ${s.european ? `<td>${t.impliedRate != null ? vp(t.impliedRate, 2) : "—"}</td><td>${t.impliedRate != null ? bp(t.impliedRate - t.rate) : "—"}</td>` : ""}</tr>`).join("")}</table>`;
  $("parityNote").textContent = `Forward = strike + (call − put) ÷ discount factor, at the strikes nearest spot. Implied carry = Treasury rate minus the forward's growth rate: roughly the dividend yield plus any cost of borrowing the stock${s.divYield != null ? ` (trailing dividend yield ${vp(s.divYield, 2)})` : ""}. `
    + (s.european ? "For European index options the slope of call − put across strikes gives the discount factor, so the market's own interest rate (a box-spread rate); it is shown during regular market hours only, when every strike is quoted at the same moment." + (s.inSession ? "" : " (Market closed now.)")
      : "These are American-style options, where early exercise breaks exact parity, so no implied rate is shown; try SPX for that.");
}

// ---------- implied vs realized
function renderIvRv(animate) {
  const v = O.vol, verdict = r => r == null ? ["—", "flat"] : r > 1.25 ? ["Rich", "rich"] : r < 0.85 ? ["Cheap", "cheap"] : ["In line", "flat"];
  $("ivrv").innerHTML = v.windows.map(w => { const [t, c] = verdict(w.ratio);
    return `<div class="pf-t"><span>${w.label}</span><b>${vp(w.iv)} <i>vs ${vp(w.rv)}</i></b><small><em class="o-v ${c}">${t}</em> ${w.ratio != null ? `ratio ${num(w.ratio, 2)}` : ""}</small></div>`; }).join("");
  const t = s => Date.parse(s + "T00:00:00Z");
  const series = [
    {name: "Realized vol, rolling 1 month", color: COL.orange, width: 2, pts: v.rv21.map(p => ({x: t(p.t), y: p.v * 100}))},
    {name: "30-day implied vol (saved daily)", color: COL.blue, width: 2, dots: v.ivHistory.length < 40 ? 3 : false, pts: v.ivHistory.map(p => ({x: t(p.t), y: p.v * 100}))},
  ];
  const x0 = series[0].pts[0]?.x, x1 = Date.now();
  const ticks = []; if (x0) { const d = new Date(x0); d.setUTCDate(1); while (+d <= x1) { d.setUTCMonth(d.getUTCMonth() + 2); ticks.push([+d, MON[d.getUTCMonth()] + (d.getUTCMonth() === 0 ? " " + d.getUTCFullYear() : "")]); } }
  xyChart($("rvChart"), $("rvTip"), series, {
    height: 240, animate, xMin: x0, xMax: x1, xTicks: ticks, yFmt: x => num(x, 0) + "%",
    hlines: v.iv30 ? [{y: v.iv30 * 100, color: COL.blue, label: `30-day IV now ${vp(v.iv30)}`}] : [],
    tip: (x, near) => { const d = new Date(x).toISOString().slice(0, 10); const iv = v.ivHistory.find(p => p.t === d);
      return `<b>${optD(d, true)}</b><br><span style="color:${COL.orange}">●</span> Realized 1M ${vp(near[0]?.y / 100)}${iv ? `<br><span style="color:${COL.blue}">●</span> 30-day IV ${vp(iv.v)}` : ""}`; },
  });
  legend($("rvLegend"), series);
  const first = v.ivHistory[0]?.t;
  $("rvNote").textContent = `Realized = standard deviation of daily log returns, annualized (× √252). Today's 1-month realized vol is higher than ${num(v.rvPercentile, 0)}% of days over the past two years. `
    + `Yahoo has no implied-vol history, so this page saves the 30-day IV each day it loads a ticker${first ? ` (since ${optD(first, true)})` : ""}; the blue line fills in over time.`;
}

// ---------- strategy builder
const MULT = l => l.kind === "stock" ? 1 : 100;
const PRESETS = [
  {id: "lc", name: "Long call", legs: [["call", 1, 1, 0]]},
  {id: "lp", name: "Long put", legs: [["put", 1, 1, 0]]},
  {id: "cc", name: "Covered call", legs: [["stock", 1, 100], ["call", -1, 1, 1]]},
  {id: "pp", name: "Protective put", legs: [["stock", 1, 100], ["put", 1, 1, -1]]},
  {id: "col", name: "Collar", legs: [["stock", 1, 100], ["put", 1, 1, -1], ["call", -1, 1, 1]]},
  {id: "bcs", name: "Bull call spread", legs: [["call", 1, 1, 0], ["call", -1, 1, 1]]},
  {id: "bps", name: "Bear put spread", legs: [["put", 1, 1, 0], ["put", -1, 1, -1]]},
  {id: "str", name: "Long straddle", legs: [["call", 1, 1, 0], ["put", 1, 1, 0]]},
  {id: "stg", name: "Long strangle", legs: [["call", 1, 1, 1], ["put", 1, 1, -1]]},
  {id: "ic", name: "Iron condor", legs: [["put", 1, 1, -2], ["put", -1, 1, -1], ["call", -1, 1, 1], ["call", 1, 1, 2]]},
  {id: "fly", name: "Call butterfly", legs: [["call", 1, 1, -1], ["call", -1, 2, 0], ["call", 1, 1, 1]]},
  {id: "cal", name: "Calendar spread", legs: [["call", -1, 1, 0], ["call", 1, 1, 0, "next"]]},
];
const HEDGE = {id: "hedge", name: "Hedge my S&P 500 sleeve"};

async function initBuilder(tok) {
  $("sbExp").innerHTML = listExpiries().filter(e => daysTo(e) >= 1).map(e => `<option value="${e}" ${e === O.sb.exp ? "selected" : ""}>${expLabel(e)}</option>`).join("");
  const presets = O.sym === "SPY" ? [HEDGE, ...PRESETS] : PRESETS;
  $("sbPresets").innerHTML = presets.map(p => `<button data-p="${p.id}">${esc(p.name)}</button>`).join("");
  const start = O.sym === "SPY" ? "hedge" : "lc";
  await applyPreset(start, tok);
}

// strike step for presets: half a one-sigma move to the preset expiry, clamped to 1-15%
function stepFor(ch) { const iv = ch.atmIV || 0.25; return Math.min(Math.max(0.5 * iv * Math.sqrt(ch.T), 0.01), 0.15); }
function nearestStrike(ch, target, kind) {
  const ok = ch.rows.filter(r => (kind === "call" ? r.c : r.p).mid != null);
  return (ok.length ? ok : ch.rows).reduce((b, r) => Math.abs(r.K - target) < Math.abs(b.K - target) ? r : b).K;
}
function priceLeg(l) {
  if (l.kind === "stock") { l.price = S0(); l.bid = l.ask = null; l.iv = null; return; }
  const ch = O.chains[l.exp + ":ready"], r = ch?.rows.find(x => x.K === l.K);
  const q = r ? (l.kind === "call" ? r.c : r.p) : null;
  l.price = q?.mid ?? q?.last ?? 0; l.bid = q?.bid; l.ask = q?.ask;
  l.iv = q?.iv ?? r?.iv ?? ch?.atmIV ?? 0.3;
}
async function ready(exp) { const ch = await chain(exp); O.chains[exp + ":ready"] = ch; return ch; }

async function applyPreset(id, tok = O.token) {
  O.sb.preset = id;
  document.querySelectorAll("#sbPresets button").forEach(b => b.classList.toggle("on", b.dataset.p === id));
  const exp = O.sb.exp, ch = await ready(exp);
  if (tok !== O.token) return;
  const F = ch.forward, step = stepFor(ch), legs = [];
  if (id === "hedge") {
    if (!O.portfolio) O.portfolio = await getJSON("/api/portfolio").catch(() => null);
    const h = O.portfolio?.holdings.find(x => x.ticker === "VFV");
    const usdValue = h?.valueCad && O.portfolio.usdcad ? h.valueCad / O.portfolio.usdcad : 250000 / 1.4;
    const n = Math.max(1, Math.round(usdValue / S0() / 100));
    legs.push({kind: "stock", side: 1, qty: n * 100, note: `≈ your VFV (${usd(usdValue)} US)`},
              {kind: "put", side: 1, qty: n, exp, K: nearestStrike(ch, F * Math.exp(-2 * step), "put")});
  } else {
    const p = PRESETS.find(x => x.id === id);
    let next = exp;
    if (p.legs.some(l => l[4] === "next")) next = listExpiries().find(e => Date.parse(e) >= Date.parse(exp) + 21 * 864e5) || exp;
    if (next !== exp) await ready(next);
    for (const [kind, side, qty, k, which] of p.legs) {
      const e = which === "next" ? next : exp, c = O.chains[e + ":ready"];
      legs.push(kind === "stock" ? {kind, side, qty} : {kind, side, qty, exp: e, K: nearestStrike(c, F * Math.exp(k * step), kind)});
    }
  }
  legs.forEach(priceLeg);
  O.sb.legs = legs;
  renderBuilder(true);
}

function legValue(l, S, tY, bump = 0) {
  if (l.kind === "stock") return S;
  const ch = O.chains[l.exp + ":ready"], Tr = ch.T - tY;
  if (Tr <= 1e-6) return Math.max(l.kind === "call" ? S - l.K : l.K - S, 0);
  const carry = Math.log(ch.forward / S0()) / ch.T;
  return black(S * Math.exp(carry * Tr), l.K, Tr, Math.exp(-ch.rate * Tr), Math.max(l.iv + bump, 0.001), l.kind === "call");
}
const pnl = (S, tY, bump = 0) => O.sb.legs.reduce((a, l) => a + l.side * l.qty * MULT(l) * (legValue(l, S, tY, bump) - l.price), 0);

function horizon() {
  const opt = O.sb.legs.filter(l => l.kind !== "stock");
  if (!opt.length) return {T: 30 / 365, exp: null, ch: O.chains[O.sb.exp + ":ready"]};
  const first = opt.reduce((b, l) => O.chains[l.exp + ":ready"].T < O.chains[b.exp + ":ready"].T ? l : b);
  return {T: O.chains[first.exp + ":ready"].T, exp: first.exp, ch: O.chains[first.exp + ":ready"]};
}

function renderLegs() {
  const exps = listExpiries().filter(e => daysTo(e) >= 1);
  $("sbLegs").innerHTML = O.sb.legs.length ? `<table><tr><th>Leg</th><th>Qty</th><th>Type</th><th>Expiry</th><th>Strike</th><th>Price</th><th>Bid / ask</th><th>IV</th><th></th></tr>
    ${O.sb.legs.map((l, i) => {
      const ch = l.exp ? O.chains[l.exp + ":ready"] : null;
      const strikes = ch ? ch.rows.filter(r => (l.kind === "call" ? r.c : r.p).mid != null || r.K === l.K).map(r => r.K) : [];
      return `<tr data-i="${i}">
        <td class="nm"><select data-f="side"><option value="1" ${l.side > 0 ? "selected" : ""}>Buy</option><option value="-1" ${l.side < 0 ? "selected" : ""}>Sell</option></select>${l.note ? `<small>${esc(l.note)}</small>` : ""}</td>
        <td><input type="number" min="1" step="1" value="${l.qty}" data-f="qty" class="o-num"><small class="muted">${l.kind === "stock" ? "shares" : "contracts"}</small></td>
        <td><select data-f="kind"><option ${l.kind === "call" ? "selected" : ""} value="call">Call</option><option ${l.kind === "put" ? "selected" : ""} value="put">Put</option><option ${l.kind === "stock" ? "selected" : ""} value="stock">Stock</option></select></td>
        <td>${l.kind === "stock" ? "—" : `<select data-f="exp">${exps.map(e => `<option value="${e}" ${e === l.exp ? "selected" : ""}>${optD(e)}</option>`).join("")}</select>`}</td>
        <td>${l.kind === "stock" ? "—" : `<select data-f="K">${strikes.map(k => `<option value="${k}" ${k === l.K ? "selected" : ""}>${px(k)}</option>`).join("")}</select>`}</td>
        <td><input type="number" step="0.01" value="${(+l.price).toFixed(2)}" data-f="price" class="o-num"></td>
        <td>${l.kind === "stock" ? "—" : (l.bid > 0 && l.ask > 0 ? `${px(l.bid)} / ${px(l.ask)}` : `<span class="muted">last trade</span>`)}</td>
        <td>${l.kind === "stock" ? "—" : vp(l.iv)}</td>
        <td><button class="o-x" data-f="rm" aria-label="Remove leg">×</button></td></tr>`;
    }).join("")}</table>` : `<div class="empty">No legs yet: pick a preset or add a call, put or stock.</div>`;
}

function stats() {
  const h = horizon(), S = S0(), legs = O.sb.legs;
  const cost = legs.reduce((a, l) => a + l.side * l.qty * MULT(l) * l.price, 0);
  const stock = legs.filter(l => l.kind === "stock").reduce((a, l) => a + l.side * l.qty * l.price, 0);
  const spread = legs.reduce((a, l) => a + (l.bid > 0 && l.ask > 0 ? l.qty * MULT(l) * (l.ask - l.bid) / 2 : 0), 0);
  const grid = []; for (let i = 0; i <= 800; i++) grid.push(S * 4 * i / 800 || S * 1e-4);
  const vals = grid.map(x => pnl(x, h.T));
  const slope = (pnl(S * 4, h.T) - pnl(S * 3.9, h.T)) / (S * 0.1);
  let maxP = Math.max(...vals), maxL = Math.min(...vals);
  const unlimitedP = slope > 1e-6, unlimitedL = slope < -1e-6;
  const be = [];
  for (let i = 1; i < 800; i++) { const a = vals[i - 1], b = vals[i]; if ((a < 0) !== (b < 0) && Math.abs(b - a) > 1e-9) be.push(grid[i - 1] + (grid[i] - grid[i - 1]) * (-a) / (b - a)); }
  // risk-neutral chance of profit at the first expiry
  const iv = h.ch?.atmIV || 0.3, F = h.ch?.forward || S, sT = iv * Math.sqrt(h.T);
  let pop = 0, wsum = 0;
  for (let z = -6; z <= 6; z += 0.02) { const w = Math.exp(-z * z / 2); wsum += w; if (pnl(F * Math.exp(-sT * sT / 2 + sT * z), h.T) > 0) pop += w; }
  const dS = S * 0.001, p0 = pnl(S, 0);
  return {h, cost, stock, spread, maxP, maxL, unlimitedP, unlimitedL, be: be.slice(0, 3), pop: pop / wsum,
    delta: (pnl(S + dS, 0) - pnl(S - dS, 0)) / (2 * dS), gamma: (pnl(S + dS, 0) - 2 * p0 + pnl(S - dS, 0)) / (dS * dS),
    theta: pnl(S, 1 / 365) - p0, vega: pnl(S, 0, 0.01) - p0};
}

function renderBuilder(animate = false) {
  renderLegs();
  if (!O.sb.legs.length) { $("sbStats").innerHTML = ""; $("sbChart").innerHTML = ""; $("sbHeat").innerHTML = ""; $("sbLegend").innerHTML = ""; return; }
  const st = stats(), S = S0(), h = st.h;
  const tile = (a, b, c = "", tone = "") => `<div class="pf-t"><span>${esc(a)}</span><b class="${tone}">${b}</b>${c ? `<small>${c}</small>` : ""}</div>`;
  $("sbStats").innerHTML = [
    st.stock ? tile((st.cost - st.stock) >= 0 ? "Option premium paid" : "Option premium received", usd(Math.abs(st.cost - st.stock)),
        `plus ${usd(Math.abs(st.stock))} of stock · ≈ ${usd(st.spread)} more to cross spreads`)
      : tile(st.cost >= 0 ? "Net debit (you pay)" : "Net credit (you receive)", usd(Math.abs(st.cost)), `≈ ${usd(st.spread)} more to cross the spreads`),
    tile("Max profit", st.unlimitedP ? "Unlimited" : usd(st.maxP), `at ${h.exp ? optD(h.exp) : "30 days"}`, "up"),
    tile("Max loss", st.unlimitedL ? "Unlimited" : usd(st.maxL), "", "down"),
    tile("Breakeven" + (st.be.length > 1 ? "s" : ""), st.be.length ? st.be.map(x => px(x)).join(" · ") : "—", st.be.length ? st.be.map(x => pct((x / S - 1) * 100)).join(" · ") : ""),
    tile("Chance of profit", vp(st.pop, 0), "risk-neutral, at first expiry"),
    tile("Delta", `${num(st.delta, 0)} sh`, `gamma ${num(st.gamma, 2)} per $1`),
    tile("Theta", usd(st.theta, true), "per day, all else equal", cls(st.theta)),
    tile("Vega", usd(st.vega, true), "per +1 vol point", cls(st.vega)),
  ].join("");

  const iv = h.ch?.atmIV || 0.3, sd = iv * Math.sqrt(Math.max(h.T, 7 / 365));
  const lo = Math.max(S * Math.exp(-3 * sd), S * 0.3), hi = Math.min(S * Math.exp(3 * sd), S * 2.2), xs = [];
  for (let i = 0; i <= 160; i++) xs.push(lo + (hi - lo) * i / 160);
  const half = h.T / 2;
  const series = [
    {name: `At ${h.exp ? optD(h.exp) : "30 days"} (first expiry)`, color: COL.blue, width: 2.4, fill: true, pts: xs.map(x => ({x, y: pnl(x, h.T)}))},
    {name: "Today", color: COL.orange, dash: "6 4", width: 1.6, pts: xs.map(x => ({x, y: pnl(x, 0)}))},
    {name: `Halfway (${Math.round(half * 365)} days)`, color: COL.grey, dash: "2 3", width: 1.2, pts: xs.map(x => ({x, y: pnl(x, half)}))},
  ];
  xyChart($("sbChart"), $("sbTip"), series, {
    height: 320, animate, left: 62, yFmt: v => usd(v), xFmt: v => num(v, v >= 1000 ? 0 : v >= 100 ? 0 : 1), hlines: [{y: 0, color: "var(--text-3)"}],
    vlines: [{x: S, label: "Spot", color: "var(--text-2)"}, ...st.be.map(b => ({x: b, color: COL.green, dash: "1 3"}))],
    tip: (x, near) => `<b>${px(x)}</b> · ${pct((x / S - 1) * 100)} vs spot<br><span style="color:${COL.blue}">●</span> At expiry <b>${usd(near[0].y, true)}</b><br><span style="color:${COL.orange}">●</span> Today ${usd(near[1].y, true)}<br><span style="color:${COL.grey}">●</span> Halfway ${usd(near[2].y, true)}`,
  });
  legend($("sbLegend"), series);

  // heatmap: price levels (rows) x dates (columns)
  const days = Math.max(1, Math.round(h.T * 365)), cols = [...new Set([0, 1, 2, 3, 4, 5].map(i => Math.round(days * i / 5)))];
  const rows = []; for (let k = 6; k >= -6; k--) rows.push(S * Math.exp(k * sd * 0.4));
  const cells = rows.map(x => cols.map(d => pnl(x, Math.min(d / 365, h.T))));
  const mx = Math.max(...cells.flat().map(Math.abs)) || 1;
  const dl = d => { const t = new Date(Date.now() + d * 864e5); return d === 0 ? "Today" : `${MON[t.getMonth()]} ${t.getDate()}`; };
  $("sbHeat").innerHTML = `<table><tr><th>Price</th>${cols.map(d => `<th>${dl(d)}${d === days ? "<small>expiry</small>" : `<small>${d}d</small>`}</th>`).join("")}</tr>
    ${rows.map((x, i) => `<tr class="${Math.abs(x - S) < 1e-9 ? "spot" : ""}"><td class="dl">${px(x)}<small>${pct((x / S - 1) * 100)}</small></td>${cells[i].map(v => {
      const a = Math.round(Math.min(Math.abs(v) / mx, 1) * 55) + 4;
      return `<td style="background:color-mix(in srgb, ${v >= 0 ? COL.green : COL.red} ${a}%, transparent)">${usd(v, true)}</td>`; }).join("")}</tr>`).join("")}</table>`;
}

async function onLegChange(e) {
  const tr = e.target.closest("tr[data-i]"); if (!tr) return;
  const l = O.sb.legs[+tr.dataset.i], f = e.target.dataset.f;
  if (f === "rm") { O.sb.legs.splice(+tr.dataset.i, 1); O.sb.preset = null; markPreset(); renderBuilder(); return; }
  if (e.type === "click") return;
  const v = e.target.value;
  if (f === "side") l.side = +v;
  else if (f === "qty") l.qty = Math.max(1, Math.round(+v || 1));
  else if (f === "price") { l.price = +v || 0; renderBuilder(); return; }
  else if (f === "K") { l.K = +v; priceLeg(l); }
  else if (f === "exp") { const ch = await ready(v); l.exp = v; l.K = nearestStrike(ch, l.K, l.kind); priceLeg(l); }
  else if (f === "kind") {
    l.kind = v;
    if (v === "stock") { l.qty = l.qty * 100; delete l.exp; delete l.K; }
    else { if (!l.exp) { l.exp = O.sb.exp; l.qty = Math.max(1, Math.round(l.qty / 100)); } const ch = await ready(l.exp); l.K = nearestStrike(ch, l.K ?? ch.forward, v); }
    priceLeg(l);
  }
  O.sb.preset = null; markPreset();
  renderBuilder();
}
const markPreset = () => document.querySelectorAll("#sbPresets button").forEach(b => b.classList.toggle("on", b.dataset.p === O.sb.preset));

async function addLeg(kind) {
  const ch = await ready(O.sb.exp);
  const l = kind === "stock" ? {kind, side: 1, qty: 100} : {kind, side: 1, qty: 1, exp: O.sb.exp, K: nearestStrike(ch, ch.forward, kind)};
  priceLeg(l); O.sb.legs.push(l); O.sb.preset = null; markPreset(); renderBuilder(true);
}

// ---------- init
function init() {
  initHeader();
  const open = marketOpen();
  $("mktDot").className = "dot" + (open ? " open" : "");
  $("mktText").textContent = open ? "US market open" : "US market closed";
  $("oQuick").innerHTML = QUICK.map(s => `<button>${s}</button>`).join("");
  $("oQuick").onclick = e => { const b = e.target.closest("button"); if (b) load(b.textContent); };
  $("oForm").onsubmit = e => { e.preventDefault(); load($("oSym").value); };
  $("vView").onclick = e => { const b = e.target.closest("button"); if (!b || !O.surf) return; O.view = b.dataset.v;
    $("vView").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); renderVolView(true); };
  $("sbPresets").onclick = e => { const b = e.target.closest("button"); if (b) applyPreset(b.dataset.p); };
  $("sbExp").onchange = e => { O.sb.exp = e.target.value; if (O.sb.preset) applyPreset(O.sb.preset); };
  document.querySelectorAll("[data-add]").forEach(b => b.onclick = () => addLeg(b.dataset.add));
  $("sbClear").onclick = () => { O.sb.legs = []; O.sb.preset = null; markPreset(); renderBuilder(); };
  $("sbLegs").addEventListener("change", onLegChange);
  $("sbLegs").addEventListener("click", onLegChange);
  wireStrategyExtras();
  let rz; addEventListener("resize", () => { clearTimeout(rz); rz = setTimeout(() => { if (!O.surf) return; if (O.view !== "surface") renderVolView(); if (O.vol) renderIvRv(); renderBuilder(); }, 200); });
  const q = new URLSearchParams(location.search);
  const pendOpt = window.consumeAiAction?.("open_options_lab");
  if (pendOpt?.view && ["smile", "term", "surface"].includes(pendOpt.view)) {
    O.view = pendOpt.view;
    $("vView")?.querySelectorAll("button").forEach(x => x.classList.toggle("on", x.dataset.v === O.view));
  }
  load((pendOpt?.symbol) || q.get("s") || localStorage.getItem("oSym") || "SPY");
}

window.OptionsPanel = {
  applyAction(act) {
    if (!act) return;
    if (act.view && ["smile", "term", "surface"].includes(act.view)) {
      O.view = act.view;
      $("vView")?.querySelectorAll("button").forEach(x => x.classList.toggle("on", x.dataset.v === O.view));
    }
    if (act.symbol) load(act.symbol);
    else if (O.surf) renderVolView(true);
  },
};

function renderEarningsMoves(em) {
  const el = $("emHist");
  if (!el) return;
  const qs = em.quarters || [];
  if (!qs.length) { el.innerHTML = ""; return; }
  el.innerHTML = `<div class="ex-h">Earnings IV vs. historical 1-day moves (last ${qs.length} quarters)</div>
    <div class="kv two" style="margin-bottom:8px">
      <div><span>Current ATM implied move${em.impliedExpiry ? ` (${optD(em.impliedExpiry)})` : ""}</span><b>${em.impliedMovePct != null ? "±" + num(em.impliedMovePct, 1) + "%" : "—"}</b></div>
      <div><span>8Q avg / median actual move</span><b>${em.avgAbsMovePct != null ? "±" + num(em.avgAbsMovePct, 1) + "%" : "—"} / ${em.medianAbsMovePct != null ? "±" + num(em.medianAbsMovePct, 1) + "%" : "—"}</b></div>
    </div>
    <table class="pf-tbl"><thead><tr><th>Date</th><th>1D Move</th><th>EPS Act vs Est</th></tr></thead><tbody>
      ${qs.map(q => `<tr>
        <td>${esc(q.date)}</td>
        <td class="${cls(q.movePct)}"><b>${pct(q.movePct)}</b></td>
        <td>${q.reportedEps != null ? num(q.reportedEps, 2) : "—"}${q.epsEstimate != null ? ` <span class="muted">vs ${num(q.epsEstimate, 2)}</span>` : ""}</td>
      </tr>`).join("")}
    </tbody></table>`;
}

let SB_CMP = null;
function wireStrategyExtras() {
  const getSaved = () => { try { return JSON.parse(localStorage.getItem("opt:saved:v1") || "[]"); } catch { return []; } };
  const putSaved = a => localStorage.setItem("opt:saved:v1", JSON.stringify(a));
  const drawSaved = () => {
    const box = $("sbSaved"), all = getSaved().filter(x => x.symbol === O.sym);
    box.hidden = !all.length;
    box.innerHTML = all.length ? `<span class="ctl-l">Saved</span>` + all.map((s, i) => `<span class="chip-wrap"><button class="btn-xs sb-load" data-id="${esc(s.id)}">${esc(s.name)}</button><button class="btn-xs sb-del" data-id="${esc(s.id)}">✕</button></span>`).join("") : "";
    box.querySelectorAll(".sb-load").forEach(b => b.onclick = async () => {
      const s = getSaved().find(x => x.id === b.dataset.id);
      if (!s) return;
      O.sb.legs = JSON.parse(JSON.stringify(s.legs));
      for (const l of O.sb.legs) if (l.exp) await ready(l.exp);
      O.sb.preset = null; markPreset(); renderBuilder(true);
    });
    box.querySelectorAll(".sb-del").forEach(b => b.onclick = () => { putSaved(getSaved().filter(x => x.id !== b.dataset.id)); drawSaved(); });
  };
  $("sbSave").onclick = () => {
    if (!O.sb.legs.length) return;
    const name = prompt("Strategy name", `${O.sym} ${O.sb.preset || "Custom"}`);
    if (!name) return;
    const all = getSaved();
    all.unshift({id: Date.now().toString(36), name: name.trim().slice(0, 40), symbol: O.sym, legs: O.sb.legs});
    putSaved(all.slice(0, 20));
    drawSaved();
  };
  $("sbPin").onclick = () => {
    if (!O.sb.legs.length) return;
    if (SB_CMP) { SB_CMP = null; $("sbPin").textContent = "Compare B"; $("sbCompare").hidden = true; return; }
    const st = stats();
    SB_CMP = {name: O.sb.preset || "Strategy B", st};
    $("sbPin").textContent = "Clear B";
    renderSbCompare(st);
  };
  $("sbExport").onclick = () => {
    if (!O.sb.legs.length) return;
    const blob = new Blob([JSON.stringify({symbol: O.sym, spot: S0(), legs: O.sb.legs, stats: stats()}, null, 2)], {type: "application/json"});
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${O.sym}-strategy.json`; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const origRender = renderBuilder;
  renderBuilder = function (animate = false) {
    origRender(animate);
    drawSaved();
    if (SB_CMP && O.sb.legs.length) renderSbCompare(stats());
  };
}

function renderSbCompare(a) {
  const el = $("sbCompare");
  if (!el || !SB_CMP) return;
  const b = SB_CMP.st;
  el.hidden = false;
  el.innerHTML = `<div class="ex-h">Side-by-side comparison: Current (A) vs. ${esc(SB_CMP.name)} (B)</div>
    <table class="pf-tbl"><thead><tr><th>Metric</th><th>Current (A)</th><th>Pinned (B)</th></tr></thead><tbody>
      <tr><td>Net cost</td><td>${usd(a.cost)}</td><td>${usd(b.cost)}</td></tr>
      <tr><td>Max profit</td><td class="up">${a.unlimitedP ? "Unlimited" : usd(a.maxP)}</td><td class="up">${b.unlimitedP ? "Unlimited" : usd(b.maxP)}</td></tr>
      <tr><td>Max loss</td><td class="down">${a.unlimitedL ? "Unlimited" : usd(a.maxL)}</td><td class="down">${b.unlimitedL ? "Unlimited" : usd(b.maxL)}</td></tr>
      <tr><td>Chance of profit</td><td>${vp(a.pop, 0)}</td><td>${vp(b.pop, 0)}</td></tr>
      <tr><td>Delta / Gamma</td><td>${num(a.delta, 0)} / ${num(a.gamma, 2)}</td><td>${num(b.delta, 0)} / ${num(b.gamma, 2)}</td></tr>
      <tr><td>Theta / Vega</td><td>${usd(a.theta, true)} / ${usd(a.vega, true)}</td><td>${usd(b.theta, true)} / ${usd(b.vega, true)}</td></tr>
    </tbody></table>`;
}
init();
