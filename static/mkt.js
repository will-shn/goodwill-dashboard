import {$, cls, compact, esc, getJSON, marketOpen, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {drawIn} from "/lib/motion.js";

// Market-wide widgets shared by the FX & Commodities page (cc.html) and the Equities page (equities.html):
// sortable instrument tables, currency converter, cross-rate matrix, currency strength, stock heatmap and movers.
// Each init function runs only if its container is on the page. Data: /api/instr/markets and /api/instr/equities.

const MK = {data: null, sort: {}, tab: {}};
const mkPct = x => x == null ? "—" : pct(x);
export function mkDec(p, kind) {
  if (p == null) return 2;
  if (kind === "fx") return p < 10 ? 4 : p < 1000 ? 3 : 2;
  if (kind === "crypto") return p < 1 ? 4 : p < 100 ? 3 : 2;
  return p < 10 ? 3 : 2;
}
function mkSpark(v) {
  const xs = (v || []).filter(x => x != null);
  if (xs.length < 2) return "";
  const lo = Math.min(...xs), hi = Math.max(...xs), W = 90, H = 26, sp = hi - lo || 1;
  const d = xs.map((x, i) => `${(i / (xs.length - 1) * W).toFixed(1)},${(2 + (1 - (x - lo) / sp) * (H - 4)).toFixed(1)}`).join(" L");
  const c = xs.at(-1) >= xs[0] ? "var(--up)" : "var(--down)";
  return `<svg class="mk-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><path d="M${d}" fill="none" stroke="${c}" stroke-width="1.5" vector-effect="non-scaling-stroke"/></svg>`;
}
function mkRange(r) {
  if (r.hi52 == null || r.lo52 == null || r.hi52 === r.lo52) return "";
  const p = Math.max(0, Math.min(100, (r.price - r.lo52) / (r.hi52 - r.lo52) * 100));
  return `<span class="mk-rng" title="52-week range ${num(r.lo52, mkDec(r.lo52, r.kind))} – ${num(r.hi52, mkDec(r.hi52, r.kind))}"><em style="left:${p.toFixed(1)}%"></em></span>`;
}
const MK_COLS = [["n", "Name"], ["spark", "3 months"], ["price", "Price"], ["d1", "1D"], ["w1", "1W"], ["m1", "1M"], ["ytd", "YTD"], ["y1", "1Y"], ["rng", "52-week range"]];

// rows: [{s, n, price, d1, w1, m1, ytd, y1, hi52, lo52, spark, unit?}], kind: fx | commod | crypto
function mkTable(el, id, rows, kind) {
  const st = MK.sort[id] || (MK.sort[id] = {k: null, dir: 1});  // dir 1: largest first (names A to Z)
  const list = rows.map(r => ({...r, kind}));
  if (st.k) list.sort((a, b) => st.k === "n" ? a.n.localeCompare(b.n) * st.dir : ((b[st.k] ?? -1e9) - (a[st.k] ?? -1e9)) * st.dir);
  el.innerHTML = `<div class="f-scroll"><table class="mk"><thead><tr>${MK_COLS.map(([k, l]) =>
    `<th data-k="${k}" class="${["n", "spark", "rng"].includes(k) ? "" : "num"} ${["spark", "rng"].includes(k) ? "nosort" : ""} ${st.k === k ? "on" : ""}">${l}${st.k === k ? ((st.dir > 0) === (k !== "n") ? " ↓" : " ↑") : ""}</th>`).join("")}</tr></thead><tbody>
    ${list.map(r => `<tr data-s="${esc(r.s)}" tabindex="0">
      <td><b>${esc(r.n)}</b><span class="mk-sym">${esc(r.s)}${r.unit ? " · " + esc(r.unit) : ""}</span></td>
      <td>${mkSpark(r.spark)}</td>
      <td class="num"><b>${num(r.price, mkDec(r.price, kind))}</b></td>
      ${["d1", "w1", "m1", "ytd", "y1"].map(k => `<td class="num ${cls(r[k])}">${mkPct(r[k])}</td>`).join("")}
      <td>${mkRange(r)}</td></tr>`).join("")}</tbody></table></div>`;
  el.querySelectorAll("tr[data-s]").forEach(tr => drawIn(tr.querySelector(".mk-spark"), "once:mk:" + tr.dataset.s));
  el.querySelectorAll("th[data-k]:not(.nosort)").forEach(th => th.onclick = () => {
    const k = th.dataset.k;
    if (st.k === k) st.dir = -st.dir; else { st.k = k; st.dir = 1; }
    mkTable(el, id, rows, kind);
  });
}
export function mkRowClicks(el) {
  el.dataset.qwarm = "";  // hovering a row warms its quote (common.js warmQuote)
  el.addEventListener("click", e => { const tr = e.target.closest("tr[data-s]"); if (tr) location.href = quoteUrl(tr.dataset.s); });
  el.addEventListener("keydown", e => { const tr = e.target.closest("tr[data-s]"); if (tr && e.key === "Enter") location.href = quoteUrl(tr.dataset.s); });
}
function mkTabs(segId, bodyId, groups, kind, key) {
  const seg = $(segId), body = $(bodyId);
  if (!seg || !body) return;
  const cur = MK.tab[key] ?? localStorage.getItem("mkTab:" + key) ?? groups[0].group;
  const g = groups.find(x => x.group === cur) || groups[0];
  seg.innerHTML = groups.map(x => `<button data-g="${esc(x.group)}" class="${x === g ? "on" : ""}">${esc(x.group)}</button>`).join("");
  seg.onclick = e => { const b = e.target.closest("button"); if (!b) return; MK.tab[key] = b.dataset.g; localStorage.setItem("mkTab:" + key, b.dataset.g); mkTabs(segId, bodyId, groups, kind, key); };
  mkTable(body, key + ":" + g.group, g.rows, kind);
}

// ---------- currencies: units of each currency per US dollar, now and at the start of each window
const MK_CCYS = ["USD", "EUR", "JPY", "GBP", "CHF", "CAD", "AUD", "NZD", "CNY"];
function mkUsdRates() {
  const rows = MK.data.fx.flatMap(g => g.rows), u = {USD: {now: 1, d1: 1, w1: 1, m1: 1}};
  for (const r of rows) {
    const m = /^([A-Z]{3})([A-Z]{3})?=X$/.exec(r.s);
    if (!m) continue;
    const [base, quote] = m[2] ? [m[1], m[2]] : ["USD", m[1]];
    const at = k => k === "now" ? r.price : r[k] == null ? null : r.price / (1 + r[k] / 100);
    const pick = k => { const p = at(k); return p == null ? null : base === "USD" ? p : quote === "USD" ? 1 / p : null; };
    const c = base === "USD" ? quote : quote === "USD" ? base : null;
    if (c && !u[c]) u[c] = {now: pick("now"), d1: pick("d1"), w1: pick("w1"), m1: pick("m1")};
  }
  return u;
}
const mkPairSym = (b, q) => b === "USD" ? `${q}=X` : `${b}${q}=X`;

function mkConverter() {
  const el = $("mkConv");
  if (!el || !MK.data) return;
  const u = mkUsdRates(), codes = Object.keys(u).sort((a, b) => (MK_CCYS.indexOf(a) + 1 || 99) - (MK_CCYS.indexOf(b) + 1 || 99));
  const name = c => MK.data.ccy[c] || c;
  if (!el.dataset.ready) {
    el.dataset.ready = 1;
    const opts = codes.map(c => `<option value="${c}">${c} · ${esc(name(c))}</option>`).join("");
    el.innerHTML = `<div class="cv-row"><input type="number" id="cvAmt" value="${localStorage.getItem("cvAmt") || 1000}" min="0" step="any"><select id="cvFrom">${opts}</select></div>
      <button class="cv-swap" id="cvSwap" aria-label="Swap currencies">⇅</button>
      <div class="cv-row"><output id="cvOut">—</output><select id="cvTo">${opts}</select></div>
      <div class="muted" id="cvRate"></div><a class="more" id="cvLink" href="#">Open this pair ›</a>`;
    $("cvFrom").value = localStorage.getItem("cvFrom") || "USD"; $("cvTo").value = localStorage.getItem("cvTo") || "CAD";
    const go = () => { localStorage.setItem("cvAmt", $("cvAmt").value); localStorage.setItem("cvFrom", $("cvFrom").value); localStorage.setItem("cvTo", $("cvTo").value); mkConverter(); };
    $("cvAmt").oninput = go; $("cvFrom").onchange = go; $("cvTo").onchange = go;
    $("cvSwap").onclick = () => { const f = $("cvFrom").value; $("cvFrom").value = $("cvTo").value; $("cvTo").value = f; go(); };
  }
  const f = $("cvFrom").value, t = $("cvTo").value, rate = u[t].now / u[f].now, amt = +$("cvAmt").value || 0;
  $("cvOut").textContent = num(amt * rate, rate * amt >= 1 ? 2 : 4);
  $("cvRate").textContent = `1 ${f} = ${num(rate, mkDec(rate, "fx"))} ${t} · 1 ${t} = ${num(1 / rate, mkDec(1 / rate, "fx"))} ${f}`;
  $("cvLink").href = f === t ? "#" : quoteUrl(f === "USD" || t !== "USD" ? mkPairSym(f, t) : mkPairSym(f, t));
}

function mkCross() {
  const el = $("mkCross");
  if (!el || !MK.data) return;
  const u = mkUsdRates(), cs = MK_CCYS.filter(c => u[c]?.now);
  el.innerHTML = `<div class="f-scroll"><table class="xr"><thead><tr><th></th>${cs.map(c => `<th>${c}</th>`).join("")}</tr></thead><tbody>${cs.map(b =>
    `<tr><th>${b}</th>${cs.map(q => {
      if (b === q) return `<td class="xr-self">—</td>`;
      const r = u[q].now / u[b].now, r0 = u[q].d1 && u[b].d1 ? u[q].d1 / u[b].d1 : null, ch = r0 ? (r / r0 - 1) * 100 : null;
      const a = ch == null ? 0 : Math.min(1, Math.abs(ch) / 1.2);
      return `<td><a href="${quoteUrl(mkPairSym(b, q))}" title="1 ${b} in ${q} · ${mkPct(ch)} today" style="background:color-mix(in srgb,var(${ch >= 0 ? "--up" : "--down"}) ${(a * 32).toFixed(0)}%,transparent)">${num(r, mkDec(r, "fx"))}</a></td>`;
    }).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function mkStrength() {
  const el = $("mkStrength");
  if (!el || !MK.data) return;
  const k = MK.tab.str || "d1", u = mkUsdRates(), cs = MK_CCYS.filter(c => u[c]?.now && u[c][k]);
  // a currency's strength: its average % change against each of the others over the window
  const sc = cs.map(c => ({c, v: cs.filter(o => o !== c).reduce((s, o) => s + ((u[o].now / u[c].now) / (u[o][k] / u[c][k]) - 1) * 100, 0) / (cs.length - 1)}))
    .sort((a, b) => b.v - a.v);
  const max = Math.max(...sc.map(x => Math.abs(x.v))) || 1;
  $("strSeg").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.k === k));
  el.innerHTML = sc.map(x => `<div class="str-row"><b>${x.c}</b><span class="mv-track"><em class="${x.v >= 0 ? "up" : "down"}" style="${x.v >= 0 ? "left:50%" : `left:${50 - Math.abs(x.v) / max * 50}%`};width:${Math.abs(x.v) / max * 50}%"></em></span><span class="${cls(x.v)}">${mkPct(x.v)}</span></div>`).join("");
}

async function mkLoadMarkets() {
  try {
    const d = await getJSON("/api/instr/markets");
    refetchIfStale(d, "instrMarkets", mkLoadMarkets);
    MK.data = d;
    mkTabs("fxSeg", "fxTable", d.fx, "fx", "fx");
    mkTabs("comSeg", "comTable", [{group: "All", rows: d.commodities.flatMap(g => g.rows)}, ...d.commodities], "commod", "com");
    if ($("cryTable")) mkTable($("cryTable"), "crypto", d.crypto, "crypto");
    mkConverter(); mkCross(); mkStrength();
    const t = new Date(d.asOf);
    document.querySelectorAll(".mk-asof").forEach(e => e.textContent = "Daily closes, updated " + t.toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"}));
  } catch {
    ["fxTable", "comTable", "cryTable"].forEach(id => { if ($(id)) $(id).innerHTML = `<div class="empty">Couldn't load prices.</div>`; });
  }
}

// ---------- equities: heatmap (squarified treemap) and movers
function squarify(items, x, y, w, h) {  // items: [{v}] sorted descending; returns [{...item, x, y, w, h}]
  const out = [], total = items.reduce((s, i) => s + i.v, 0);
  if (!total || w <= 0 || h <= 0) return out;
  const scale = w * h / total;
  let rest = items.map(i => ({...i, a: i.v * scale}));
  while (rest.length) {
    const short = Math.min(w, h), row = [];
    let best = Infinity;
    for (const it of rest) {
      const test = [...row, it], s = test.reduce((a, b) => a + b.a, 0);
      const worst = Math.max(...test.map(r => Math.max(short * short * r.a / (s * s), s * s / (short * short * r.a))));
      if (worst > best) break;
      best = worst; row.push(it);
    }
    const s = row.reduce((a, b) => a + b.a, 0), thick = s / short;
    let off = 0;
    for (const r of row) {
      const len = r.a / thick;
      if (w >= h) out.push({...r, x, y: y + off, w: thick, h: len}); else out.push({...r, x: x + off, y, w: len, h: thick});
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    rest = rest.slice(row.length);
  }
  return out;
}
const HM = {market: localStorage.getItem("hmMarket") || "us", metric: localStorage.getItem("hmMetric") || "chg", size: +(localStorage.getItem("hmSize") || 300), data: null, mv: "gainers"};
const HM_SCALE = {chg: 3, y1: 40, fh: 30};
function hmColor(v, metric) {
  if (v == null) return "var(--hm-flat)";
  // "from 52-week high" runs 0 (at the high) to about −30%: centre it at −15% so near-highs are green
  const mid = metric === "fh" ? -HM_SCALE.fh / 2 : 0, half = metric === "fh" ? HM_SCALE.fh / 2 : HM_SCALE[metric];
  const a = Math.min(1, Math.abs(v - mid) / half), up = v > mid;
  return `color-mix(in srgb,var(${up ? "--hm-up" : "--hm-down"}) ${(18 + a * 82).toFixed(0)}%,var(--hm-flat))`;
}
function hmDraw() {
  const el = $("hmMap"), d = HM.data;
  if (!el || !d) return;
  const W = el.clientWidth, H = Math.max(420, Math.min(680, W * 0.56));
  el.style.height = H + "px";
  const rows = d.heat.slice(0, HM.size), bySec = {};
  rows.forEach(r => (bySec[r.sec] = bySec[r.sec] || []).push(r));
  const secs = Object.entries(bySec).map(([sec, rs]) => ({sec, rs, v: rs.reduce((s, r) => s + r.mc, 0)})).sort((a, b) => b.v - a.v);
  const html = [];
  for (const S of squarify(secs, 0, 0, W, H)) {
    const head = S.h > 60 && S.w > 70 ? 16 : 0;
    html.push(`<div class="hm-g" style="left:${S.x}px;top:${S.y}px;width:${S.w}px;height:${S.h}px">${head ? `<span class="hm-sl">${esc(S.sec)}</span>` : ""}</div>`);
    for (const c of squarify(S.rs.map(r => ({...r, v: r.mc})), S.x + 1, S.y + head + 1, S.w - 2, S.h - head - 2)) {
      const v = c[HM.metric], fs = Math.max(9, Math.min(26, Math.sqrt(c.w * c.h) / 4.2));
      const showT = c.w > 34 && c.h > 20, showV = c.w > 44 && c.h > 36;
      html.push(`<a class="hm-c" href="${quoteUrl(c.s)}" data-s="${esc(c.s)}" style="left:${c.x}px;top:${c.y}px;width:${Math.max(0, c.w - 1)}px;height:${Math.max(0, c.h - 1)}px;background:${hmColor(v, HM.metric)};font-size:${fs.toFixed(0)}px">
        ${showT ? `<b>${esc(c.s.replace(/\.(TO|V|NE|CN)$/, ""))}</b>` : ""}${showV ? `<span>${mkPct(v)}</span>` : ""}</a>`);
    }
  }
  el.innerHTML = html.join("") + `<div class="tip hm-tip" id="hmTip"></div>`;
  const map = Object.fromEntries(rows.map(r => [r.s, r]));
  el.onmousemove = e => {
    const a = e.target.closest(".hm-c"), tip = $("hmTip");
    if (!a) { tip.style.opacity = 0; return; }
    const r = map[a.dataset.s], b = el.getBoundingClientRect();
    tip.innerHTML = `<b>${esc(r.s)}</b> · ${esc(r.n)}<br>${esc(r.ind || r.sec)}<br>Price <b>${num(r.p)}</b> · Today <b class="${cls(r.chg)}">${mkPct(r.chg)}</b><br>52-week <b class="${cls(r.y1)}">${mkPct(r.y1)}</b> · From high <b>${mkPct(r.fh)}</b><br>Market cap <b>${compact(r.mc)}</b>${r.pe ? ` · P/E <b>${num(r.pe, 1)}</b>` : ""}`;
    const x = e.clientX - b.left, y = e.clientY - b.top;
    tip.style.left = Math.min(Math.max(x, 120), b.width - 120) + "px"; tip.style.top = (y > b.height - 140 ? y - 130 : y + 16) + "px"; tip.style.opacity = 1;
  };
  el.onmouseleave = () => { $("hmTip").style.opacity = 0; };
  const lg = HM.metric === "fh" ? [-30, -20, -10, 0] : [-1, -0.66, -0.33, 0, 0.33, 0.66, 1].map(k => k * HM_SCALE[HM.metric]);
  $("hmLegend").innerHTML = lg.map(v => `<span style="background:${hmColor(v === 0 && HM.metric === "fh" ? -0.01 : v, HM.metric)}">${HM.metric === "fh" ? num(v, 0) + "%" : (v > 0 ? "+" : v < 0 ? "−" : "") + num(Math.abs(v), HM.metric === "chg" ? 0 : 0) + "%"}</span>`).join("");
}
function hmMovers() {
  const d = HM.data, el = $("mvList");
  if (!el || !d) return;
  const rows = d.movers[HM.mv] || [];
  const extra = r => HM.mv === "active" ? compact((r.vol || 0) * (r.p || 0)) : HM.mv === "unusual" ? num(r.rv, 1) + "×" : HM.mv === "highs" ? mkPct(r.fh) : compact(r.mc);
  const extraHead = {active: "$ volume", unusual: "Rel. volume", highs: "From high"}[HM.mv] || "Mkt cap";
  el.innerHTML = `<div class="f-scroll"><table class="mk mv-t"><thead><tr><th>Symbol</th><th class="num">Price</th><th class="num">Today</th><th class="num">${extraHead}</th></tr></thead><tbody>${rows.map(r =>
    `<tr data-s="${esc(r.s)}" tabindex="0"><td><b>${esc(r.s)}</b><span class="mk-sym">${esc(r.n)}</span></td><td class="num">${num(r.p)}</td><td class="num ${cls(r.chg)}"><span class="pill ${cls(r.chg)}">${mkPct(r.chg)}</span></td><td class="num">${extra(r)}</td></tr>`).join("")}</tbody></table></div>`;
}
function hmSectors() {
  const d = HM.data, el = $("secPerf");
  if (!el || !d) return;
  const max = Math.max(...d.sectors.map(s => Math.abs(s.chg))) || 1;
  el.innerHTML = d.sectors.map(s => `<div class="str-row sec-row"><span>${esc(s.sec)}</span><span class="mv-track"><em class="${s.chg >= 0 ? "up" : "down"}" style="${s.chg >= 0 ? "left:50%" : `left:${50 - Math.abs(s.chg) / max * 50}%`};width:${Math.abs(s.chg) / max * 50}%"></em></span><b class="${cls(s.chg)}">${mkPct(s.chg)}</b></div>`).join("");
  const b = d.breadth, up = b.up / (b.n || 1) * 100, dn = b.down / (b.n || 1) * 100;
  $("breadthBar").innerHTML = `<div class="br-bar"><i class="up" style="width:${up}%"></i><i class="down" style="width:${dn}%"></i></div>
    <div class="br-l"><span class="up">${b.up} advancing</span><span class="muted">${b.n - b.up - b.down} unchanged</span><span class="down">${b.down} declining</span></div>`;
}
async function hmLoad() {
  if (!$("hmMap")) return;
  try {
    const d = await getJSON(`/api/instr/equities?market=${HM.market}&n=600`);
    refetchIfStale(d, "instrEq", hmLoad);
    HM.data = d;
    $("hmAsOf").textContent = (HM.market === "us" ? "US" : "Canada") + " · prices as of " + new Date(d.asOf).toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"}) + " (refreshed every 15 minutes)";
    hmDraw(); hmMovers(); hmSectors();
  } catch { $("hmMap").innerHTML = `<div class="empty">Couldn't load the market.</div>`; }
}
function hmInit() {
  if (!$("hmMap")) return;
  const segs = [["hmMarketSeg", "market", "hmMarket"], ["hmMetricSeg", "metric", "hmMetric"], ["hmSizeSeg", "size", "hmSize"]];
  for (const [id, key, store] of segs) {
    const seg = $(id);
    seg.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.v === String(HM[key])));
    seg.onclick = e => {
      const b = e.target.closest("button"); if (!b) return;
      seg.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      HM[key] = key === "size" ? +b.dataset.v : b.dataset.v; localStorage.setItem(store, b.dataset.v);
      if (key === "market") hmLoad(); else hmDraw();
    };
  }
  $("mvSeg").onclick = e => { const b = e.target.closest("button"); if (!b) return; $("mvSeg").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); HM.mv = b.dataset.v; hmMovers(); };
  mkRowClicks($("mvList"));
  let t; window.addEventListener("resize", () => { clearTimeout(t); t = setTimeout(hmDraw, 200); });
  hmLoad();
  setInterval(() => { if (marketOpen()) hmLoad(); }, 5 * 60e3);
}

// ---------- boot
(function mkInit() {
  ["fxTable", "comTable", "cryTable"].forEach(id => { if ($(id)) mkRowClicks($(id)); });
  if ($("strSeg")) $("strSeg").onclick = e => { const b = e.target.closest("button"); if (b) { MK.tab.str = b.dataset.k; mkStrength(); } };
  if ($("fxTable") || $("comTable") || $("cryTable") || $("mkConv")) { mkLoadMarkets(); setInterval(mkLoadMarkets, 5 * 60e3); }
  hmInit();
})();

