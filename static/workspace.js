import {RM, axisTicks, drawChart, relAttr, seriesChart} from "/lib/charts.js";
import {CHARTS, registerChart} from "/lib/export.js";
import {$, RANGE_LABEL, cls, compact, esc, getJSON, marketOpen, num, pct, quoteUrl} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, initSegs, replay} from "/lib/motion.js";
import {NF_SHORT, nfLabels, nfRow} from "/lib/news.js";
import {shortName} from "/lib/strip.js";

// Workspace: a free-form page of panels (price charts, quote monitors, news, economic indicators, data points, the
// calendar, yield curves, notes) that you can drag, resize, add and remove, on as many pages as you like.
// Layouts are saved in this browser (localStorage "ws:v1").
const COLS = 12, ROW = 34, GAP = 12, STORE = "ws:v1";
const uid = () => Math.random().toString(36).slice(2, 9);
const enc = encodeURIComponent;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const GEAR = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>';
const PRICE_RANGES = ["1D", "5D", "1M", "6M", "YTD", "1Y", "5Y"];
const SERIES_RANGES = ["1Y", "2Y", "5Y", "10Y", "MAX"];
const CAL_CODES = [["US", "US"], ["CA", "Canada"], ["EU", "Euro area"], ["UK", "UK"], ["JP", "Japan"]];
const CURVES = {US: "US Treasury curve", CA: "Government of Canada curve", EU: "Euro area AAA curve"};
const DEFAULT_QUOTES = [["^GSPC", "S&P 500"], ["^IXIC", "Nasdaq"], ["^DJI", "Dow"], ["^GSPTSE", "S&P/TSX"],
  ["^STOXX50E", "Euro Stoxx 50"], ["^N225", "Nikkei 225"], ["^TNX", "US 10Y yield"], ["CL=F", "WTI crude"],
  ["GC=F", "Gold"], ["CAD=X", "USD/CAD"], ["EURUSD=X", "EUR/USD"], ["BTC-USD", "Bitcoin"]].map(([s, n]) => ({s, n}));

function starterPage(name = "Markets") {
  const it = (type, x, y, w, h, cfg) => ({id: uid(), type, x, y, w, h, cfg});
  return {id: uid(), name, items: [
    it("stat", 0, 0, 2, 3, {src: "q:^GSPC", label: "S&P 500"}),
    it("stat", 2, 0, 2, 3, {src: "q:^GSPTSE", label: "S&P/TSX"}),
    it("stat", 4, 0, 2, 3, {src: "q:^TNX", label: "US 10Y yield"}),
    it("stat", 6, 0, 2, 3, {src: "q:CL=F", label: "WTI crude"}),
    it("stat", 8, 0, 2, 3, {src: "q:GC=F", label: "Gold"}),
    it("stat", 10, 0, 2, 3, {src: "q:CAD=X", label: "USD/CAD"}),
    it("chart", 0, 3, 5, 10, {symbol: "^GSPC", name: "S&P 500", range: "1M", link: true}),
    it("quotes", 5, 3, 3, 10, {title: "Markets", symbols: DEFAULT_QUOTES}),
    it("news", 8, 3, 4, 18, {geo: [], topics: [], q: ""}),
    it("indicator", 0, 13, 5, 8, {id: "r:us_cpi", label: "US CPI", range: "5Y", kind: null}),
    it("calendar", 5, 13, 3, 8, {regions: ["US", "CA"], high: false}),
  ]};
}

const WS = {state: null, inst: new Map(), locked: localStorage.getItem("wsLocked") === "1", mobile: false,
            tax: null, L: null, catalog: null, undo: null};

function loadState() {
  try { const s = JSON.parse(localStorage.getItem(STORE)); if (s && Array.isArray(s.pages) && s.pages.length) return s; } catch {}
  const p = starterPage();
  return {active: p.id, pages: [p]};
}
const saveState = () => localStorage.setItem(STORE, JSON.stringify(WS.state));
const page = () => WS.state.pages.find(p => p.id === WS.state.active) || WS.state.pages[0];

// ---------- grid geometry and packing
function geom() { const cw = $("ws").clientWidth || 1200; return {cw, colW: (cw - GAP * (COLS - 1)) / COLS}; }
function rect(it, g = geom()) {
  return {left: it.x * (g.colW + GAP), top: it.y * (ROW + GAP), width: it.w * g.colW + (it.w - 1) * GAP, height: it.h * ROW + (it.h - 1) * GAP};
}
function place(el, it, g) {
  const r = rect(it, g);
  el.style.left = r.left + "px"; el.style.top = r.top + "px"; el.style.width = r.width + "px"; el.style.height = r.height + "px";
}
const bottom = items => Math.max(0, ...items.map(i => i.y + i.h));
const hit = (a, b) => a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
// gravity packing: every panel rises as far as it can without overlapping one above it (pin wins ties)
function pack(items, pin) {
  const placed = [];
  for (const it of [...items].sort((a, b) => a.y - b.y || (a.id === pin ? -1 : b.id === pin ? 1 : a.x - b.x))) {
    while (it.y > 0 && !placed.some(p => hit({...it, y: it.y - 1}, p))) it.y--;
    while (placed.some(p => hit(it, p))) it.y++;
    placed.push(it);
  }
  return items;
}
// the layout with one panel moved or resized to tgt: panels it lands on (from their top half) move below it
function arrange(base, id, tgt) {
  const items = base.map(i => ({...i}));
  const d = items.find(i => i.id === id);
  Object.assign(d, tgt);
  for (const o of items) if (o !== d && hit(d, o) && d.y <= o.y + o.h / 2) o.y = d.y + d.h;
  return pack(items, id);
}
function findSpot(items, w, h) {
  for (let y = 0; ; y++) for (let x = 0; x <= COLS - w; x++) if (!items.some(o => hit({x, y, w, h}, o))) return {x, y};
}

function layoutAll() {
  WS.mobile = matchMedia("(max-width: 760px)").matches;
  const ws = $("ws"), items = page().items;
  ws.classList.toggle("mobile", WS.mobile);
  ws.classList.toggle("locked", WS.locked);
  const g = geom();
  [...items].sort((a, b) => a.y - b.y || a.x - b.x).forEach((it, k) => {
    const c = WS.inst.get(it.id); if (!c) return;
    if (WS.mobile) { c.el.style.cssText = `order:${k};height:${Math.max(it.h, 4) * ROW}px`; } else place(c.el, it, g);
  });
  ws.style.height = WS.mobile ? "" : bottom(items) * (ROW + GAP) + "px";
  $("wsEmpty").hidden = items.length > 0;
}

// ---------- drag to move (title bar) and resize (corner)
function startDrag(e, id, mode) {
  if (WS.locked || WS.mobile || e.button !== 0) return;
  if (mode === "move" && e.target.closest("button, input, select, a, textarea")) return;
  e.preventDefault();
  const c = WS.inst.get(id), el = c.el, items = page().items, it = items.find(i => i.id === id), T = TYPES[it.type], g = geom();
  const s = {px: e.clientX, py: e.clientY, r: rect(it, g)}, base = items.map(i => ({...i}));
  let lay = base;
  el.classList.add(mode === "move" ? "dragging" : "resizing");
  $("ws").classList.add("busy");
  const ph = $("wsPh"); ph.hidden = false; place(ph, it, g);
  const move = ev => {
    const dx = ev.clientX - s.px, dy = ev.clientY - s.py;
    let tgt;
    if (mode === "move") {
      const L = clamp(s.r.left + dx, -40, g.cw - s.r.width + 40), Tp = Math.max(0, s.r.top + dy);
      el.style.left = L + "px"; el.style.top = Tp + "px";
      tgt = {x: clamp(Math.round(L / (g.colW + GAP)), 0, COLS - it.w), y: Math.max(0, Math.round(Tp / (ROW + GAP)))};
    } else {
      const W = clamp(s.r.width + dx, 80, g.cw - s.r.left), H = Math.max(80, s.r.height + dy);
      el.style.width = W + "px"; el.style.height = H + "px";
      tgt = {w: clamp(Math.round((W + GAP) / (g.colW + GAP)), T.minW, COLS - it.x), h: Math.max(T.minH, Math.round((H + GAP) / (ROW + GAP)))};
    }
    lay = arrange(base, id, tgt);
    for (const o of lay) { if (o.id === id) place(ph, o, g); else { const oc = WS.inst.get(o.id); if (oc) place(oc.el, o, g); } }
    $("ws").style.height = (Math.max(bottom(lay), (Math.max(s.r.top + dy, 0) + s.r.height) / (ROW + GAP)) * (ROW + GAP) + 40) + "px";
    if (ev.clientY > innerHeight - 30) scrollBy(0, 14); else if (ev.clientY < 70) scrollBy(0, -14);
  };
  const up = () => {
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", up);
    el.classList.remove("dragging", "resizing"); $("ws").classList.remove("busy"); ph.hidden = true;
    const final = pack(lay.map(i => ({...i})), null);
    for (const f of final) Object.assign(items.find(i => i.id === f.id), {x: f.x, y: f.y, w: f.w, h: f.h});
    saveState(); layoutAll();
  };
  addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", up);
}

// ---------- panels
function mount(it) {
  const T = TYPES[it.type]; if (!T) return null;
  const el = document.createElement("div");
  el.className = "wg wg-" + it.type; el.dataset.id = it.id;
  el.innerHTML = `<div class="wg-h"><span class="wg-t"></span><span class="wg-s"></span><span class="wg-btns">
      ${T.form ? `<button class="wg-btn" data-a="cfg" title="Settings" aria-label="Settings">${GEAR}</button>` : ""}<button class="wg-btn" data-a="x" title="Remove panel" aria-label="Remove panel">✕</button></span></div>
    <div class="wg-b"><div class="wg-msg">Loading…</div></div><span class="wg-rs" title="Drag to resize"></span>`;
  $("ws").append(el);
  const c = {id: it.id, it, el, body: el.querySelector(".wg-b"), data: null, seq: 0};
  WS.inst.set(it.id, c);
  el.querySelector(".wg-h").addEventListener("pointerdown", e => startDrag(e, it.id, "move"));
  el.querySelector(".wg-rs").addEventListener("pointerdown", e => startDrag(e, it.id, "resize"));
  el.querySelector(".wg-h").addEventListener("click", e => {
    const b = e.target.closest("[data-a]"); if (!b) return;
    b.dataset.a === "x" ? removeItem(it.id) : openSettings(it.id);
  });
  el.querySelector(".wg-h").addEventListener("dblclick", e => { if (!e.target.closest("button") && T.form) openSettings(it.id); });
  if (T.click) c.body.addEventListener("click", e => T.click(c, e));
  if (T.dblclick) c.body.addEventListener("dblclick", e => T.dblclick(c, e));
  c.ro = new ResizeObserver(() => { clearTimeout(c.rt); c.rt = setTimeout(() => { if (c.data && T.redraw !== false) T.draw(c, false); }, 90); });
  c.ro.observe(c.body);
  setHead(c);
  refresh(c, true);
  if (T.every) c.timer = setInterval(() => { if (document.visibilityState === "visible") refresh(c, false); }, T.every);
  return c;
}
function unmount(c) {
  clearInterval(c.timer); clearTimeout(c.rt); c.ro.disconnect();
  c.el.querySelectorAll("svg[id]").forEach(s => CHARTS.delete(s.id));
  c.el.remove(); WS.inst.delete(c.id);
}
function setHead(c, sub) {
  const T = TYPES[c.it.type];
  c.el.querySelector(".wg-t").textContent = T.title(c.it.cfg, c);
  c.el.querySelector(".wg-s").textContent = sub ?? (T.sub ? T.sub(c.it.cfg, c) : "");
}
async function refresh(c, first) {
  const T = TYPES[c.it.type], seq = ++c.seq;
  try {
    const d = await T.load(c);
    if (seq !== c.seq || !WS.inst.has(c.id)) return;
    c.data = d; T.draw(c, first); setHead(c);
    if (d && d.stale && !c.staleTry) { c.staleTry = true; setTimeout(() => refresh(c, false), 8000); } else if (d && !d.stale) c.staleTry = false;
  } catch (err) {
    if (seq === c.seq && first) c.body.innerHTML = `<div class="wg-msg">Couldn't load (${esc(err.message || "error")}). <button class="linkbtn" data-retry>Retry</button></div>`;
    const b = c.body.querySelector("[data-retry]"); if (b) b.onclick = () => refresh(c, true);
  }
}
function renderPage() {
  [...WS.inst.values()].forEach(unmount);
  page().items.forEach(mount);
  layoutAll();
  renderTabs();
}
function addItem(type, cfg) {
  const T = TYPES[type], items = page().items, w = T.w, h = T.h;
  const it = {id: uid(), type, ...findSpot(items, w, h), w, h, cfg: cfg || T.defaults()};
  items.push(it); saveState();
  const c = mount(it); layoutAll();
  setTimeout(() => { c.el.scrollIntoView({behavior: REDUCED ? "auto" : "smooth", block: "nearest"}); replay(c.el, "wg-new"); }, 30);
  return it;
}
function removeItem(id) {
  const items = page().items, k = items.findIndex(i => i.id === id); if (k < 0) return;
  const [it] = items.splice(k, 1);
  unmount(WS.inst.get(id));
  pack(items, null); saveState(); layoutAll();
  WS.undo = {page: page().id, it};
  toast(`Removed “${TYPES[it.type].title(it.cfg)}”.`, "Undo", () => {
    const p = WS.state.pages.find(x => x.id === WS.undo?.page); if (!p) return;
    const back = WS.undo.it; WS.undo = null;
    if (p !== page()) { WS.state.active = p.id; }
    p.items.push(back); arrangeIn(p.items, back.id); saveState(); renderPage();
  });
}
function arrangeIn(items, id) {  // put a panel back at its spot, pushing others down
  const lay = arrange(items, id, {});
  for (const f of lay) Object.assign(items.find(i => i.id === f.id), {x: f.x, y: f.y});
}
let toastT;
function toast(text, action, fn) {
  let t = $("wsToast");
  if (!t) { t = document.createElement("div"); t.id = "wsToast"; t.className = "ws-toast"; document.body.append(t); }
  t.innerHTML = `<span>${esc(text)}</span>${action ? `<button class="linkbtn">${esc(action)}</button>` : ""}`;
  t.classList.add("show");
  if (action) t.querySelector("button").onclick = () => { t.classList.remove("show"); fn(); };
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 6000);
}

// ---------- shared data helpers
function setTax(tax) {
  if (WS.tax || !tax) return;
  WS.tax = tax; WS.L = nfLabels(tax);
  WS.inst.forEach(c => { if (c.it.type === "news") setHead(c); });
}
async function needTax() {
  if (!WS.tax) setTax((await getJSON("/api/newsfeed?limit=1")).taxonomy);
  return WS.tax;
}
async function needCatalog() {
  if (!WS.catalog) WS.catalog = await getJSON("/api/ws/catalog");
  return WS.catalog;
}
const unitSuffix = u => u === "%" ? "%" : u === "bp" ? " bp" : u === "K" || u === "M" ? u : "";
async function seriesData(id, range) {
  if (id.startsWith("r:")) {
    const d = await getJSON(`/api/release-history?key=${enc(id.slice(2))}&range=${range === "1Y" ? "2Y" : range}`);
    const pts = range === "1Y" ? d.points.filter(p => Date.parse(p.t) >= Date.now() - 366 * 864e5) : d.points;
    return {points: pts, suffix: d.suffix, dec: d.dec, kind: d.kind, desc: d.desc, source: d.source, stale: d.stale};
  }
  const d = await getJSON(`/api/macro/series?id=${enc(id.slice(2))}&range=${range === "10Y" ? "MAX" : range}`);
  let pts = d.points.filter(p => p.c != null).map(p => ({t: p.t, v: p.c}));
  if (range === "10Y") pts = pts.filter(p => Date.parse(p.t) >= Date.now() - 3653 * 864e5);
  return {points: pts, suffix: unitSuffix(d.unit), dec: d.dec, kind: "line", desc: d.label, source: "FRED, central banks and Yahoo Finance"};
}
const decFor = (sym, p) => /=X$/.test(sym || "") || (p != null && Math.abs(p) < 1) ? 4 : 2;
const fmtV = (v, dec, suf = "") => v == null ? "—" : (v < 0 ? "−" : "") + num(Math.abs(v), dec) + suf;
const sgn = (v, dec, suf = "") => v == null ? "" : (v > 0 ? "+" : v < 0 ? "−" : "") + num(Math.abs(v), dec) + suf;
function spark(vals) {
  const v = vals.filter(x => x != null && isFinite(x)); if (v.length < 2) return "";
  const lo = Math.min(...v), hi = Math.max(...v), sp = hi - lo || 1;
  const d = v.map((x, i) => `${i ? "L" : "M"}${(i / (v.length - 1) * 100).toFixed(1)} ${(28 - (x - lo) / sp * 26).toFixed(1)}`).join(" ");
  return `<svg class="wg-spark" viewBox="0 0 100 30" preserveAspectRatio="none"><path d="${d}" fill="none" stroke="${v.at(-1) >= v[0] ? "var(--up)" : "var(--down)"}" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>`;
}
const segHTML = (list, on, attr) => `<div class="seg sm">${list.map(r => `<button data-${attr}="${r}" class="${r === on ? "on" : ""}">${r === "MAX" ? "Max" : r}</button>`).join("")}</div>`;
function chartBox(c) {
  return `<div class="wg-cw"><svg class="wg-svg" id="wg-${c.id}-c" preserveAspectRatio="none"></svg><div class="tip"></div></div>`;
}
const svgOf = c => c.body.querySelector(".wg-svg"), tipOf = c => c.body.querySelector(".tip"), hOf = c => c.body.querySelector(".wg-cw").clientHeight;

// categorical multi-line chart (yield curves): labels on x, one line per series, hover shows every series
function catChart(svg, tip, labels, series, o = {}) {
  const W = svg.clientWidth || 500, H = o.height || 220, L = 44, R = 12, T = 10, B = 24;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const all = series.flatMap(s => s.values).filter(v => v != null);
  if (!all.length) { svg.innerHTML = ""; return; }
  let lo = Math.min(...all), hi = Math.max(...all); const pad = (hi - lo) * 0.1 || 0.2; lo -= pad; hi += pad;
  const n = labels.length, X = i => L + (n < 2 ? 0 : i / (n - 1) * (W - L - R)), Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
  const grid = axisTicks(lo, hi, 4).map(t => `<line x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke="var(--line)"/><text x="${L - 6}" y="${Y(t) + 4}" text-anchor="end" font-size="11" fill="var(--text-3)">${num(t, o.dec ?? 2)}</text>`).join("");
  const xl = labels.map((l, i) => `<text x="${X(i)}" y="${H - 6}" text-anchor="middle" font-size="11" fill="var(--text-3)">${esc(l)}</text>`).join("");
  const lines = series.map(s => {
    const d = s.values.map((v, i) => v == null ? null : [X(i), Y(v)]).filter(Boolean).map((p, k) => `${k ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="${s.width || 2}" ${s.dash ? `stroke-dasharray="${s.dash}"` : ""} stroke-linejoin="round"/>`
      + s.values.map((v, i) => v == null ? "" : `<circle cx="${X(i)}" cy="${Y(v)}" r="${s.width > 2 ? 3 : 2}" fill="${s.color}"/>`).join("");
  }).join("");
  svg.innerHTML = grid + xl + lines + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) / r.width * W;
    const i = clamp(Math.round((mx - L) / (W - L - R) * (n - 1)), 0, n - 1), cx = svg.querySelector(".cx");
    cx.setAttribute("x1", X(i)); cx.setAttribute("x2", X(i)); cx.setAttribute("opacity", 1);
    tip.innerHTML = `<b>${esc(labels[i])}</b> · ` + series.map(s => `${esc(s.name)} ${fmtV(s.values[i], o.dec ?? 2, o.suffix || "")}`).join(" · ");
    tip.style.left = clamp(X(i) / W * r.width, 120, r.width - 120) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx").setAttribute("opacity", 0); };
  registerChart(svg, {title: o.title, sub: o.sub, kind: "line", x: labels, suffix: o.suffix || "", dec: o.dec ?? 2,
    series: series.map(s => ({name: s.name, values: s.values}))});
}

// ---------- panel types
// each: label, desc, w/h (default size), minW/minH, defaults(), title(cfg), sub?(cfg, c), every? (ms), load(c), draw(c, anim),
//       click?/dblclick? (body events), form?(cfg) -> settings HTML, read?(form, cfg) -> new cfg
const TYPES = {
  chart: {
    label: "Price chart", desc: "Any stock, ETF, index, FX pair, future or crypto. Linked charts follow clicks in quote monitors.",
    w: 5, h: 10, minW: 3, minH: 6, every: 60000,
    defaults: () => ({symbol: "^GSPC", name: "S&P 500", range: "1M", link: true}),
    title: cfg => cfg.name || cfg.symbol,
    sub: cfg => cfg.symbol + (cfg.link ? " · linked" : ""),
    async load(c) {
      const cfg = c.it.cfg;
      const [h, q] = await Promise.all([getJSON(`/api/history?symbol=${enc(cfg.symbol)}&range=${cfg.range}`),
        getJSON(`/api/quotes?symbols=${enc(cfg.symbol)}`).catch(() => null)]);
      return {pts: h.points, sessionEnd: h.sessionEnd, q: q && q.items[0]};
    },
    draw(c, anim) {
      const cfg = c.it.cfg, {pts, q, sessionEnd} = c.data;
      const last = pts.length ? pts.at(-1).c : null, first = pts.length ? pts[0].c : null;
      const price = q?.price ?? last, dec = decFor(cfg.symbol, price);
      const chg = cfg.range === "1D" ? q?.changePct : last != null && first ? (last / first - 1) * 100 : null;
      c.body.innerHTML = `<div class="wg-row"><span class="wg-price">${num(price, dec)}</span><span class="pill ${cls(chg)}">${pct(chg)}</span>
        <span class="muted">${esc(RANGE_LABEL[cfg.range] || cfg.range)}</span>${segHTML(PRICE_RANGES, cfg.range, "r")}</div>${chartBox(c)}`;
      drawChart(svgOf(c), tipOf(c), pts, {height: hOf(c), name: cfg.name || cfg.symbol, title: `${cfg.name || cfg.symbol} · ${cfg.range}`,
        baseline: cfg.range === "1D" ? q?.prev : null, intraday: ["1D", "5D"].includes(cfg.range), oneDay: cfg.range === "1D", sessionEnd,
        animate: anim, live: cfg.range === "1D" && marketOpen(), decimals: dec});
    },
    click(c, e) { const b = e.target.closest("[data-r]"); if (!b) return; c.it.cfg.range = b.dataset.r; saveState(); refresh(c, true); },
    form: cfg => `${symbolField("Symbol", cfg.symbol, cfg.name)}
      <label class="wf"><span>Display name</span><input name="dname" value="${esc(cfg.name || "")}" placeholder="${esc(cfg.symbol)}"></label>
      <label class="wf"><span>Range</span><select name="range">${PRICE_RANGES.map(r => `<option ${r === cfg.range ? "selected" : ""}>${r}</option>`).join("")}</select></label>
      <label class="wf-check"><input type="checkbox" name="link" ${cfg.link ? "checked" : ""}> Follow clicks in quote monitors on this page</label>`,
    read: (f, cfg) => ({...cfg, symbol: f.dataset.symbol || cfg.symbol, name: f.dname.value.trim() || f.dataset.symName || f.dataset.symbol || cfg.symbol,
      range: f.range.value, link: f.link.checked}),
  },

  quotes: {
    label: "Quote monitor", desc: "Prices with the day's change. Click a row to chart it in linked charts; double-click for the full quote page.",
    w: 3, h: 10, minW: 2, minH: 4, every: 20000,
    defaults: () => ({title: "Quotes", symbols: DEFAULT_QUOTES.slice(0, 8)}),
    title: cfg => cfg.title || "Quotes",
    sub: cfg => `${cfg.symbols.length} ${cfg.symbols.length === 1 ? "symbol" : "symbols"}`,
    load: c => c.it.cfg.symbols.length ? getJSON(`/api/quotes?symbols=${c.it.cfg.symbols.map(x => enc(x.s)).join(",")}`) : Promise.resolve({items: []}),
    draw(c) {
      const names = Object.fromEntries(c.it.cfg.symbols.map(x => [x.s, x.n]));
      const rows = c.data.items.map(r => {
        const dec = decFor(r.symbol, r.price), n = names[r.symbol] || r.symbol;
        return `<div class="wg-q ${r.symbol === c.sel ? "sel" : ""}" data-s="${esc(r.symbol)}" data-n="${esc(n)}" title="${esc(r.symbol)}: click to chart, double-click for details">
          <span class="nm">${esc(n)}</span><span class="num">${num(r.price, dec)}</span><span class="num ${cls(r.change)}">${sgn(r.change, dec)}</span><span class="num ${cls(r.changePct)}">${pct(r.changePct)}</span></div>`;
      }).join("");
      c.body.innerHTML = rows ? `<div class="wg-q head"><span>Name</span><span class="num">Last</span><span class="num">Chg</span><span class="num">%</span></div><div class="wg-scroll">${rows}</div>`
        : `<div class="wg-msg">No symbols yet. Open settings to add some.</div>`;
    },
    click(c, e) {
      const r = e.target.closest(".wg-q[data-s]"); if (!r) return;
      c.sel = r.dataset.s;
      c.body.querySelectorAll(".wg-q").forEach(x => x.classList.toggle("sel", x === r));
      linkSymbol(r.dataset.s, r.dataset.n);
    },
    dblclick(c, e) { const r = e.target.closest(".wg-q[data-s]"); if (r) location.href = quoteUrl(r.dataset.s); },
    form: cfg => `<label class="wf"><span>Title</span><input name="ttl" value="${esc(cfg.title || "")}" placeholder="Quotes"></label>
      <div class="wf"><span>Symbols</span><div class="wf-list" id="wfList">${cfg.symbols.map(symRow).join("")}</div></div>
      ${symbolField("Add a symbol", "", "", true)}`,
    read: (f, cfg) => ({...cfg, title: f.ttl.value.trim(),
      symbols: [...f.querySelectorAll(".wf-sym")].map(r => ({s: r.dataset.s, n: r.querySelector("input").value.trim() || r.dataset.s}))}),
  },

  news: {
    label: "News feed", desc: "Headlines filtered by country or region and by topic (sector, commodity, fixed income, FX…), like the News tab.",
    w: 4, h: 12, minW: 3, minH: 5, every: 5 * 60000,
    defaults: () => ({title: "", geo: [], topics: [], q: ""}),
    title: cfg => cfg.title || newsTitle(cfg),
    sub: (cfg, c) => c && c.data ? `${c.data.total} stories · 2 days` : "",
    async load(c) {
      const cfg = c.it.cfg;
      const d = await getJSON("/api/newsfeed?" + new URLSearchParams({geo: cfg.geo.join(","), topic: cfg.topics.join(","), q: cfg.q || "", hours: 48, limit: 80}));
      setTax(d.taxonomy);
      return d;
    },
    draw(c) {
      const cfg = c.it.cfg, top = c.body.querySelector(".wg-scroll")?.scrollTop || 0;
      c.body.innerHTML = `<div class="wg-scroll">${c.data.items.map(i => nfRow(i, WS.L, {first: [...cfg.geo, ...cfg.topics], max: 3})).join("")
        || `<div class="wg-msg">No stories match these filters.</div>`}</div>`;
      c.body.querySelector(".wg-scroll").scrollTop = top;
    },
    click(c, e) {  // a tag narrows this panel to it
      const b = e.target.closest("button[data-g], button[data-t]"); if (!b) return;
      e.preventDefault();
      const cfg = c.it.cfg, list = b.dataset.g ? cfg.geo : cfg.topics, id = b.dataset.g || b.dataset.t;
      if (!list.includes(id)) list.push(id);
      saveState(); setHead(c); refresh(c, true);
    },
    form: cfg => {
      const t = WS.tax;
      return `<label class="wf"><span>Title</span><input name="ttl" value="${esc(cfg.title || "")}" placeholder="${esc(newsTitle(cfg))}"></label>
        <div class="wf"><span>Regions and countries <em>(any of them)</em></span>${t.regions.map(r => `<div class="chips small wf-chips">
          <button type="button" class="n-regbtn ${cfg.geo.includes(r.id) ? "on" : ""}" data-g="${r.id}">${esc(r.label)}</button>
          ${r.countries.map(k => `<button type="button" class="${cfg.geo.includes(k.id) ? "on" : ""}" data-g="${k.id}">${esc(NF_SHORT[k.id] || k.name)}</button>`).join("")}</div>`).join("")}</div>
        <div class="wf"><span>Topics <em>(any of them)</em></span>${t.topicGroups.map(g => `<div class="chips small wf-chips"><span class="wf-sub">${esc(g.label)}</span>
          ${g.topics.map(x => `<button type="button" class="${cfg.topics.includes(x.id) ? "on" : ""}" data-t="${x.id}">${esc(x.label)}</button>`).join("")}</div>`).join("")}</div>
        <label class="wf"><span>Keyword <em>(optional)</em></span><input name="q" value="${esc(cfg.q || "")}" placeholder="e.g. tariffs, Nvidia"></label>`;
    },
    prep: needTax,
    read: (f, cfg) => ({...cfg, title: f.ttl.value.trim(), q: f.q.value.trim(),
      geo: [...f.querySelectorAll("button.on[data-g]")].map(b => b.dataset.g), topics: [...f.querySelectorAll("button.on[data-t]")].map(b => b.dataset.t)}),
  },

  indicator: {
    label: "Economic indicator", desc: "History of a release (CPI, payrolls, GDP, unemployment…) or a market series (yields, spreads, FX, commodities, policy rates).",
    w: 5, h: 8, minW: 3, minH: 5, every: 30 * 60000,
    defaults: () => ({id: "r:us_nfp", label: "US Nonfarm payrolls", range: "5Y", kind: null}),
    title: cfg => cfg.label,
    sub: (cfg, c) => c && c.data && c.data.desc !== cfg.label ? c.data.desc : "",
    load: c => seriesData(c.it.cfg.id, c.it.cfg.range),
    draw(c, anim) {
      const d = c.data, cfg = c.it.cfg, kind = cfg.kind || d.kind, p = d.points, last = p.at(-1), prev = p.at(-2);
      const when = t => new Date(t + "T12:00").toLocaleDateString("en-CA", {month: "short", year: "numeric", ...(p.length > 1 && (Date.parse(p.at(-1).t) - Date.parse(p.at(-2).t)) < 20 * 864e5 ? {day: "numeric"} : {})});
      c.body.innerHTML = `<div class="wg-row">${last ? `<span class="wg-price">${fmtV(last.v, d.dec, d.suffix)}</span><span class="muted">${esc(when(last.t))}${prev ? ` · prev. ${esc(fmtV(prev.v, d.dec, d.suffix))}` : ""}</span>` : ""}
        ${segHTML(SERIES_RANGES, cfg.range, "r")}</div>${chartBox(c)}`;
      seriesChart(svgOf(c), tipOf(c), p, {kind, suffix: d.suffix, dec: d.dec, height: hOf(c), signed: kind === "bar", animate: anim,
        title: cfg.label, name: cfg.label, sub: `${d.desc} · ${d.source}`});
    },
    click(c, e) { const b = e.target.closest("[data-r]"); if (!b) return; c.it.cfg.range = b.dataset.r; saveState(); refresh(c, true); },
    prep: needCatalog,
    form: cfg => `${catalogSelect("series", cfg.id)}
      <label class="wf"><span>Title</span><input name="label" value="${esc(cfg.label || "")}" placeholder="Name of the series"></label>
      <div class="wf-two"><label class="wf"><span>Range</span><select name="range">${SERIES_RANGES.map(r => `<option value="${r}" ${r === cfg.range ? "selected" : ""}>${r === "MAX" ? "All history" : r}</option>`).join("")}</select></label>
      <label class="wf"><span>Chart</span><select name="kind"><option value="">Default for this series</option><option value="line" ${cfg.kind === "line" ? "selected" : ""}>Line</option><option value="bar" ${cfg.kind === "bar" ? "selected" : ""}>Bar</option></select></label></div>`,
    read: (f, cfg) => ({...cfg, id: f.series.value, label: f.label.value.trim() || catalogLabel(f.series.value), range: f.range.value, kind: f.kind.value || null}),
  },

  stat: {
    label: "Data point", desc: "One number in large type: a price with the day's change, or the latest print of an indicator.",
    w: 2, h: 3, minW: 2, minH: 3, every: 20000,
    defaults: () => ({src: "q:^TNX", label: "US 10Y yield"}),
    title: cfg => cfg.label,
    sub: cfg => cfg.src.startsWith("q:") ? cfg.src.slice(2) : "",
    async load(c) {
      const s = c.it.cfg.src;
      if (s.startsWith("q:")) {
        const sym = s.slice(2);
        const [q, h] = await Promise.all([getJSON(`/api/quotes?symbols=${enc(sym)}`), getJSON(`/api/history?symbol=${enc(sym)}&range=1M`).catch(() => ({points: []}))]);
        const r = q.items[0] || {};
        return {v: r.price, dec: decFor(sym, r.price), suffix: "", chg: r.changePct, chgText: pct(r.changePct), note: "today", spark: h.points.map(p => p.c)};
      }
      if (c.data && c.loadedAt && Date.now() - c.loadedAt < 30 * 60000) return c.data;  // indicators change slowly
      c.loadedAt = Date.now();
      const d = await seriesData(s, "2Y"), p = d.points, last = p.at(-1), prev = p.at(-2);
      return {v: last?.v, dec: d.dec, suffix: d.suffix, chg: null, chgText: prev ? "prev. " + fmtV(prev.v, d.dec, d.suffix) : "",
        note: last ? new Date(last.t + "T12:00").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"}) : "", spark: p.slice(-40).map(x => x.v)};
    },
    draw(c) {
      const d = c.data;
      c.body.innerHTML = `<div class="wg-sv"><div class="wg-big">${fmtV(d.v, d.dec, d.suffix)}</div>
        <div class="wg-chg"><span class="${cls(d.chg)}">${esc(d.chgText)}</span> <span class="muted">${esc(d.note)}</span></div></div>${spark(d.spark || [])}`;
    },
    prep: needCatalog,
    form: cfg => {
      const q = cfg.src.startsWith("q:");
      return `<div class="wf"><span>Show</span><div class="seg" id="wfSrc"><button type="button" data-src="q" class="${q ? "on" : ""}">Market price</button><button type="button" data-src="m" class="${q ? "" : "on"}">Indicator</button></div></div>
        <div data-pane="q" ${q ? "" : "hidden"}>${symbolField("Symbol", q ? cfg.src.slice(2) : "", "")}</div>
        <div data-pane="m" ${q ? "hidden" : ""}>${catalogSelect("ind", q ? "" : cfg.src)}</div>
        <label class="wf"><span>Label</span><input name="label" value="${esc(cfg.label || "")}"></label>`;
    },
    read: (f, cfg) => {
      const q = f.querySelector("#wfSrc .on").dataset.src === "q";
      const src = q ? "q:" + (f.dataset.symbol || cfg.src.slice(2)) : f.ind.value;
      return {...cfg, src, label: f.label.value.trim() || (q ? f.dataset.symName || f.dataset.symbol : catalogLabel(f.ind.value)) || cfg.label};
    },
  },

  calendar: {
    label: "Economic calendar", desc: "Upcoming and recent releases with consensus and actuals. Click a release to chart its history.",
    w: 4, h: 9, minW: 3, minH: 5, every: 15 * 60000,
    defaults: () => ({regions: ["US", "CA"], high: false}),
    title: () => "Economic calendar",
    sub: cfg => cfg.regions.map(r => CAL_CODES.find(x => x[0] === r)?.[1] || r).join(" · ") + (cfg.high ? " · high impact" : ""),
    load: () => getJSON("/api/calendar"),
    draw(c) {
      const cfg = c.it.cfg, today = new Date().toLocaleDateString("en-CA");
      const from = new Date(Date.now() - 3 * 864e5).toLocaleDateString("en-CA");
      const evs = (c.data.events || []).filter(e => cfg.regions.includes(e.country) && e.date >= from && (!cfg.high || e.importance === "h"));
      let html = "", day = "";
      for (const e of evs) {
        if (e.date !== day) {
          day = e.date;
          html += `<div class="wg-day ${e.date === today ? "today" : ""}">${e.date === today ? "Today" : esc(new Date(e.date + "T12:00").toLocaleDateString("en-CA", {weekday: "short", month: "short", day: "numeric"}))}</div>`;
        }
        const val = e.actual != null ? `<b>${esc(e.actual)}</b>` : e.forecast ? `<span class="muted">f ${esc(e.forecast)}</span>` : `<span class="dash">—</span>`;
        html += `<div class="wg-ev ${e.importance === "h" ? "hi" : ""} ${e.key ? "has-hist" : ""}" ${relAttr(e)}>
          <span class="t">${esc(e.time || "")}</span><span class="cc">${esc(e.country)}</span><span class="nm">${esc(e.name)}</span>
          <span class="num">${val}</span><span class="num muted">${e.prev != null ? esc(e.prev) : ""}</span></div>`;
      }
      const top = c.body.querySelector(".wg-scroll")?.scrollTop;
      c.body.innerHTML = `<div class="wg-ev head"><span>ET</span><span></span><span></span><span class="num">Act / fcst</span><span class="num">Prev.</span></div>
        <div class="wg-scroll">${html || `<div class="wg-msg">Nothing scheduled for these regions.</div>`}</div>`;
      const sc = c.body.querySelector(".wg-scroll"), td = sc.querySelector(".wg-day.today") || [...sc.querySelectorAll(".wg-day")].find(x => x.nextElementSibling);
      if (top != null) sc.scrollTop = top; else if (td) sc.scrollTop = td.offsetTop - sc.offsetTop;
    },
    redraw: false,
    form: cfg => `<div class="wf"><span>Regions</span><div class="chips small wf-chips">${CAL_CODES.map(([k, n]) => `<button type="button" class="${cfg.regions.includes(k) ? "on" : ""}" data-c="${k}">${esc(n)}</button>`).join("")}</div></div>
      <label class="wf-check"><input type="checkbox" name="high" ${cfg.high ? "checked" : ""}> High-impact releases only</label>`,
    read: (f, cfg) => ({...cfg, regions: [...f.querySelectorAll("button.on[data-c]")].map(b => b.dataset.c), high: f.high.checked}),
  },

  curve: {
    label: "Yield curve", desc: "US, Canadian or euro-area government curve today, against one month and one year ago.",
    w: 4, h: 8, minW: 3, minH: 5, every: 30 * 60000,
    defaults: () => ({market: "US"}),
    title: cfg => CURVES[cfg.market] || "Yield curve",
    sub: (cfg, c) => c && c.data && c.data[cfg.market]?.rows?.[0] ? "as of " + c.data[cfg.market].rows[0].date : "",
    load: () => getJSON("/api/macro/curves"),
    draw(c) {
      const k = c.data[c.it.cfg.market] || {rows: []}, rows = k.rows || [];
      const now = rows.map(r => r.now), m1 = rows.map(r => r.m1), y1 = rows.map(r => r.y1);
      const ch = (a, b) => a != null && b != null ? Math.round((a - b) * 100) : null;
      const two = rows.find(r => r.tenor === "2Y"), ten = rows.find(r => r.tenor === "10Y");
      const s = two && ten ? Math.round((ten.now - two.now) * 100) : null;
      c.body.innerHTML = `<div class="wg-row"><span class="wg-legend"><i style="background:var(--accent)"></i>Now <i class="dash"></i>1M ago <i class="dot"></i>1Y ago</span>
        ${s != null ? `<span class="muted">2s10s <b class="${cls(s)}">${s > 0 ? "+" : ""}${s} bp</b> ${ten.m1 != null && two.m1 != null ? ` · 1M ${sgn(ch(ten.now - two.now, ten.m1 - two.m1), 0, " bp")}` : ""}</span>` : ""}</div>${chartBox(c)}`;
      catChart(svgOf(c), tipOf(c), rows.map(r => r.tenor), [
        {name: "1Y ago", values: y1, color: "var(--text-3)", dash: "2 4", width: 1.5},
        {name: "1M ago", values: m1, color: "var(--text-2)", dash: "5 4", width: 1.5},
        {name: "Now", values: now, color: "var(--accent)", width: 2.4}],
        {height: hOf(c), suffix: "%", dec: 2, title: CURVES[c.it.cfg.market], sub: k.name});
    },
    form: cfg => `<label class="wf"><span>Market</span><select name="market">${Object.entries(CURVES).map(([k, v]) => `<option value="${k}" ${k === cfg.market ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>`,
    read: (f, cfg) => ({...cfg, market: f.market.value}),
  },

  note: {
    label: "Notes", desc: "A scratch pad for trade ideas or things to watch, saved with the layout.",
    w: 3, h: 6, minW: 2, minH: 3,
    defaults: () => ({text: ""}),
    title: () => "Notes",
    load: async () => ({}),
    draw(c) {
      if (c.body.querySelector("textarea")) return;
      c.body.innerHTML = `<textarea class="wg-ta" placeholder="Type notes here. They're saved with this page."></textarea>`;
      const ta = c.body.querySelector("textarea"); ta.value = c.it.cfg.text || "";
      let t; ta.oninput = () => { clearTimeout(t); t = setTimeout(() => { c.it.cfg.text = ta.value; saveState(); }, 300); };
    },
  },

  screener: {
    label: "Watchlist / Screener", desc: "Live table of your watchlist or a stock screener preset.",
    w: 4, h: 8, minW: 3, minH: 4, poll: 60000,
    defaults: () => ({source: "watchlist", market: "us", limit: 15}),
    title: cfg => ({
      watchlist: "Watchlist",
      gainers: "Top gainers",
      losers: "Top losers",
      large: "Large caps",
      div: "High dividend yield",
      val: "Value (low P/E)",
      growth: "Fast growers",
    }[cfg.source] || "Screener") + (cfg.source === "watchlist" ? "" : ` · ${cfg.market.toUpperCase()}`),
    async load(c) {
      const cfg = c.it.cfg;
      if (cfg.source === "watchlist") {
        const d = await getJSON("/api/watchlist");
        return {rows: (d.items || []).slice(0, cfg.limit || 15).map(x => ({s: x.symbol, n: x.name, px: x.price, chg: x.changePct, extra: x.held ? "Held" : ""}))};
      }
      const specs = {
        gainers: {sort: "regularMarketChangePercent", asc: false, filters: [{f: "marketCap", min: 2e9}, {f: "regularMarketChangePercent", min: 0}]},
        losers: {sort: "regularMarketChangePercent", asc: true, filters: [{f: "marketCap", min: 2e9}, {f: "regularMarketChangePercent", max: 0}]},
        large: {sort: "marketCap", asc: false, filters: []},
        div: {sort: "forwardDividendYieldPercent", asc: false, filters: [{f: "marketCap", min: 1e9}, {f: "forwardDividendYieldPercent", min: 3}]},
        val: {sort: "peRatioLtm", asc: true, filters: [{f: "marketCap", min: 1e9}, {f: "peRatioLtm", min: 1, max: 15}]},
        growth: {sort: "totalRevenue1YrGrowthPercentLtm", asc: false, filters: [{f: "marketCap", min: 1e9}, {f: "totalRevenue1YrGrowthPercentLtm", min: 15}]},
      };
      const sp = specs[cfg.source] || specs.large;
      const body = {asset: "stocks", market: cfg.market || "us", sort: sp.sort, asc: sp.asc, filters: sp.filters, size: cfg.limit || 15, cols: ["regularMarketPrice", "regularMarketChangePercent", "marketCap", "peRatioLtm", "forwardDividendYieldPercent", "totalRevenue1YrGrowthPercentLtm"]};
      const d = await fetch("/api/screener/run", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)}).then(r => r.json());
      return {rows: (d.rows || []).map(r => ({s: r.s, n: r.n, px: r.v?.regularMarketPrice, chg: r.v?.regularMarketChangePercent, extra: r.v?.marketCap ? compact(r.v.marketCap) : ""}))};
    },
    draw(c) {
      const rows = c.data?.rows || [];
      if (!rows.length) { c.body.innerHTML = `<div class="wg-msg">No matches.</div>`; return; }
      c.body.innerHTML = `<div class="wg-list">${rows.map(r => `<div class="wg-q" data-sym="${esc(r.s)}" data-name="${esc(r.n || r.s)}" title="Click to send to linked chart">
        <div><b>${esc(r.s)}</b><small>${esc((r.n || "").slice(0, 26))}</small></div>
        <div class="wg-qr"><span>${r.px != null ? num(r.px, 2) : "—"}</span><span class="pill ${cls(r.chg)}">${pct(r.chg)}</span><a class="wg-ql" href="${quoteUrl(r.s)}" title="Open quote" onclick="event.stopPropagation()">↗</a></div>
      </div>`).join("")}</div>`;
      c.body.querySelectorAll(".wg-q").forEach(el => el.onclick = () => linkSymbol(el.dataset.sym, el.dataset.name));
    },
    form: cfg => `<label class="wf"><span>Source</span><select name="source">
      <option value="watchlist" ${cfg.source === "watchlist" ? "selected" : ""}>My Watchlist</option>
      <option value="gainers" ${cfg.source === "gainers" ? "selected" : ""}>Screener: Top gainers</option>
      <option value="losers" ${cfg.source === "losers" ? "selected" : ""}>Screener: Top losers</option>
      <option value="large" ${cfg.source === "large" ? "selected" : ""}>Screener: Large caps</option>
      <option value="div" ${cfg.source === "div" ? "selected" : ""}>Screener: High dividend yield</option>
      <option value="val" ${cfg.source === "val" ? "selected" : ""}>Screener: Value (low P/E)</option>
      <option value="growth" ${cfg.source === "growth" ? "selected" : ""}>Screener: Fast growers</option>
    </select></label>
    <label class="wf"><span>Market (for screener)</span><select name="market"><option value="us" ${cfg.market === "us" ? "selected" : ""}>US</option><option value="ca" ${cfg.market === "ca" ? "selected" : ""}>Canada</option></select></label>
    <label class="wf"><span>Rows</span><input name="limit" type="number" min="5" max="40" value="${cfg.limit || 15}"></label>`,
    read: (f, cfg) => ({...cfg, source: f.source.value, market: f.market.value, limit: Math.max(5, Math.min(40, parseInt(f.limit.value, 10) || 15))}),
  },
};

function newsTitle(cfg) {
  const L = WS.L; if (!L) return "News";
  const g = cfg.geo.map(x => L.c[x] || x), t = cfg.topics.map(x => L.t[x] || x);
  const short = a => a.length > 2 ? a.slice(0, 2).join(", ") + ` +${a.length - 2}` : a.join(", ");
  return ["News", t.length && short(t), g.length && short(g)].filter(Boolean).join(" · ");
}
function linkSymbol(sym, name) {
  let n = 0;
  WS.inst.forEach(c => {
    if (c.it.type !== "chart" || !c.it.cfg.link) return;
    Object.assign(c.it.cfg, {symbol: sym, name}); n++;
    setHead(c); refresh(c, true);
  });
  if (n) saveState(); else toast("Add a price chart (with “follow clicks” on) to chart symbols from this list.");
}

// ---------- settings dialog and the panel picker
function symRow(x) {
  return `<div class="wf-sym" data-s="${esc(x.s)}"><span class="sy">${esc(x.s)}</span><input value="${esc(x.n)}" aria-label="Name for ${esc(x.s)}">
    <button type="button" class="wf-mv" data-mv="-1" title="Move up">↑</button><button type="button" class="wf-mv" data-mv="1" title="Move down">↓</button><button type="button" class="wf-x" title="Remove">✕</button></div>`;
}
function symbolField(label, sym, name, add) {
  return `<div class="wf"><span>${esc(label)}</span><div class="w-add wf-search" data-add="${add ? 1 : ""}">
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
    <input class="wf-q" placeholder="Search a stock, ETF, index, FX pair, future or crypto" autocomplete="off" spellcheck="false" value="">
    <div class="search-results" hidden></div></div>
    ${add ? "" : `<div class="muted wf-cur">${sym ? `Showing <b>${esc(name || sym)}</b> (${esc(sym)})` : "Nothing picked yet"}</div>`}</div>`;
}
function catalogSelect(name, value) {
  const groups = WS.catalog?.groups || [];
  return `<label class="wf"><span>Series</span><select name="${name}">${groups.map(g => `<optgroup label="${esc(g.label)}">${g.items.map(i =>
    `<option value="${esc(i.id)}" ${i.id === value ? "selected" : ""}>${esc(i.label)}${i.sub ? " · " + esc(i.sub.slice(0, 60)) : ""}</option>`).join("")}</optgroup>`).join("")}</select></label>`;
}
function catalogLabel(id) {
  for (const g of WS.catalog?.groups || []) { const i = g.items.find(x => x.id === id); if (i) return i.label; }
  return id;
}
function wireSymbolSearch(form) {
  form.querySelectorAll(".wf-search").forEach(box => {
    const input = box.querySelector("input"), res = box.querySelector(".search-results"), add = !!box.dataset.add;
    let t, hits = [];
    const pick = r => {
      if (!r) return;
      res.hidden = true; input.value = "";
      if (add) {
        const list = form.querySelector("#wfList");
        if (![...list.querySelectorAll(".wf-sym")].some(x => x.dataset.s === r.symbol)) list.insertAdjacentHTML("beforeend", symRow({s: r.symbol, n: shortName(r.name) || r.symbol}));
      } else {
        form.dataset.symbol = r.symbol; form.dataset.symName = shortName(r.name) || r.symbol;
        box.parentNode.querySelector(".wf-cur").innerHTML = `Showing <b>${esc(form.dataset.symName)}</b> (${esc(r.symbol)})`;
        if (form.dname) form.dname.value = form.dataset.symName;
        if (form.label) form.label.value = form.dataset.symName;
      }
    };
    input.addEventListener("input", () => {
      clearTimeout(t);
      const q = input.value.trim();
      if (!q) { res.hidden = true; return; }
      t = setTimeout(async () => {
        try {
          hits = (await getJSON("/api/search?q=" + enc(q))).results;
          // a typed symbol that search didn't return (e.g. a futures code) can still be used as is
          if (/^[A-Za-z0-9.^=\-]{1,20}$/.test(q) && !hits.some(h => h.symbol.toUpperCase() === q.toUpperCase())) hits.push({symbol: q.toUpperCase(), name: q.toUpperCase(), exchange: "Use as typed"});
          res.innerHTML = hits.map((r, k) => `<div class="sr" data-k="${k}"><span class="sr-sym">${esc(r.symbol)}</span><span class="sr-name">${esc(r.name)}</span><span class="sr-ex">${esc(r.exchange || "")}</span></div>`).join("") || `<div class="sr-empty">No matches</div>`;
          res.hidden = false;
        } catch {}
      }, 220);
    });
    input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); pick(hits[0]); } if (e.key === "Escape") { e.stopPropagation(); res.hidden = true; } });
    res.addEventListener("mousedown", e => { const r = e.target.closest("[data-k]"); if (r) { e.preventDefault(); pick(hits[+r.dataset.k]); } });
    input.addEventListener("blur", () => setTimeout(() => { res.hidden = true; }, 150));
  });
}

function openModal(title, html, onSave) {
  const m = $("wsModal");
  $("wsmTitle").textContent = title;
  $("wsmBody").innerHTML = onSave ? `<form class="wf-form" id="wfForm" autocomplete="off">${html}
      <div class="wf-foot"><button type="button" class="toggle" data-cancel>Cancel</button><button type="submit" class="toggle primary">Save</button></div></form>` : html;
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("show"));
  const f = $("wfForm");
  if (f) {
    f.onsubmit = e => { e.preventDefault(); if (onSave(f) !== false) closeModal(); };
    f.querySelector("[data-cancel]").onclick = closeModal;
    // chip toggles, symbol list edits, and the stat panel's source switch
    f.addEventListener("click", e => {
      const chip = e.target.closest(".wf-chips button"); if (chip) { chip.classList.toggle("on"); return; }
      const x = e.target.closest(".wf-x"); if (x) { x.closest(".wf-sym").remove(); return; }
      const mv = e.target.closest(".wf-mv");
      if (mv) { const r = mv.closest(".wf-sym"); +mv.dataset.mv < 0 ? r.previousElementSibling?.before(r) : r.nextElementSibling?.after(r); return; }
      const src = e.target.closest("#wfSrc button");
      if (src) { f.querySelectorAll("#wfSrc button").forEach(b => b.classList.toggle("on", b === src));
        f.querySelectorAll("[data-pane]").forEach(p => { p.hidden = p.dataset.pane !== src.dataset.src; }); }
    });
    initSegs(f);
    wireSymbolSearch(f);
    setTimeout(() => f.querySelector("input:not([type=checkbox]), select")?.focus(), 60);
  }
}
function closeModal() {
  const m = $("wsModal"); m.classList.remove("show");
  setTimeout(() => { if (!m.classList.contains("show")) m.hidden = true; }, REDUCED ? 0 : 250);
}
async function openSettings(id) {
  const c = WS.inst.get(id); if (!c) return;
  const T = TYPES[c.it.type];
  try { if (T.prep) await T.prep(); } catch (err) { toast("Couldn't load the options: " + err.message); return; }
  openModal(`${T.label} settings`, T.form(c.it.cfg), f => {
    const cfg = T.read(f, c.it.cfg);
    if (c.it.type === "calendar" && !cfg.regions.length) { toast("Pick at least one region."); return false; }
    c.it.cfg = cfg; saveState();
    c.data = null; c.loadedAt = 0;
    if (c.it.type === "note") return;
    c.body.innerHTML = `<div class="wg-msg">Loading…</div>`;
    setHead(c); refresh(c, true);
  });
}
function openPicker() {
  openModal("Add a panel", `<div class="ws-pick">${Object.entries(TYPES).map(([k, T]) =>
    `<button class="ws-pick-i" data-type="${k}"><b>${esc(T.label)}</b><span>${esc(T.desc)}</span></button>`).join("")}</div>`);
  $("wsmBody").querySelector(".ws-pick").onclick = async e => {
    const b = e.target.closest("[data-type]"); if (!b) return;
    closeModal();
    const it = addItem(b.dataset.type);
    if (TYPES[b.dataset.type].form && !["quotes", "calendar"].includes(b.dataset.type)) setTimeout(() => openSettings(it.id), 260);
  };
}

// ---------- pages (tabs)
function renderTabs() {
  $("wsTabs").innerHTML = `<div class="seg ws-seg">${WS.state.pages.map(p => `<button data-p="${p.id}" class="${p.id === page().id ? "on" : ""}" title="Double-click to rename or delete">${esc(p.name)}</button>`).join("")}</div>`;
  initSegs($("wsTabs"));
}
function pageDialog(p) {
  const isNew = !p;
  openModal(isNew ? "New page" : "Page", `<label class="wf"><span>Name</span><input name="pname" value="${esc(p ? p.name : "Page " + (WS.state.pages.length + 1))}"></label>
    ${isNew ? `<div class="wf"><span>Start with</span><div class="seg" id="wfStart"><button type="button" class="on" data-s="blank">Blank page</button><button type="button" data-s="starter">Markets starter layout</button></div></div>`
      : `<div class="wf"><span>Layout</span><div class="wf-row"><button type="button" class="toggle" id="wfReset">Replace with the starter layout</button>
        ${WS.state.pages.length > 1 ? `<button type="button" class="toggle danger" id="wfDel">Delete page</button>` : ""}</div></div>`}`, f => {
    const name = f.pname.value.trim().slice(0, 40) || "Page";
    if (isNew) {
      const starter = f.querySelector("#wfStart .on").dataset.s === "starter";
      const np = starter ? {...starterPage(name)} : {id: uid(), name, items: []};
      WS.state.pages.push(np); WS.state.active = np.id;
    } else p.name = name;
    saveState(); renderPage();
  });
  const f = $("wfForm");
  if (isNew) f.querySelector("#wfStart").onclick = e => { const b = e.target.closest("button"); if (b) f.querySelectorAll("#wfStart button").forEach(x => x.classList.toggle("on", x === b)); };
  else {
    $("wfReset").onclick = () => {
      if (!confirm(`Replace every panel on “${p.name}” with the starter layout?`)) return;
      p.items = starterPage().items; saveState(); closeModal(); renderPage();
    };
    if ($("wfDel")) $("wfDel").onclick = () => {
      if (!confirm(`Delete the page “${p.name}” and its ${p.items.length} panels?`)) return;
      WS.state.pages = WS.state.pages.filter(x => x !== p); WS.state.active = WS.state.pages[0].id;
      saveState(); closeModal(); renderPage();
    };
  }
}

function marketStatus() {
  const open = marketOpen();
  $("mktDot").classList.toggle("open", open);
  $("mktText").textContent = open ? "Markets open · close 4:00 PM ET" : "Markets closed · open 9:30 AM ET";
}
function setLock(on) {
  WS.locked = on; localStorage.setItem("wsLocked", on ? "1" : "0");
  $("wsLock").textContent = on ? "Unlock layout" : "Lock layout";
  $("wsLock").setAttribute("aria-pressed", on);
  $("wsLock").classList.toggle("on", on);
  $("ws").classList.toggle("locked", on);
}

// ---------- wiring
WS.state = loadState();
initHeader();
marketStatus();
setLock(WS.locked);
renderPage();
$("wsAdd").onclick = openPicker;
$("wsLock").onclick = () => setLock(!WS.locked);
$("wsNewPage").onclick = () => pageDialog(null);
$("wsExp").onclick = () => {
  const blob = new Blob([JSON.stringify(WS.state, null, 2)], {type: "application/json"});
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `workspace-layout-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
};
$("wsImp").onclick = () => $("wsImpFile").click();
$("wsImpFile").onchange = async e => {
  const f = e.target.files?.[0]; e.target.value = "";
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!data || !Array.isArray(data.pages) || !data.pages.length) throw new Error("Invalid layout JSON");
    WS.state = data;
    if (!WS.state.active || !WS.state.pages.some(p => p.id === WS.state.active)) WS.state.active = WS.state.pages[0].id;
    saveState(); renderPage();
    toast("Workspace layout imported.");
  } catch (err) { toast("Import failed: " + err.message); }
};
$("wsTabs").addEventListener("click", e => {
  const b = e.target.closest("[data-p]"); if (!b || b.dataset.p === page().id) return;
  WS.state.active = b.dataset.p; saveState(); renderPage();
});
$("wsTabs").addEventListener("dblclick", e => { const b = e.target.closest("[data-p]"); if (b) pageDialog(WS.state.pages.find(p => p.id === b.dataset.p)); });
$("wsmClose").onclick = closeModal;
$("wsModal").addEventListener("mousedown", e => { if (e.target === $("wsModal")) closeModal(); });
document.addEventListener("keydown", e => { if (e.key === "Escape" && !$("wsModal").hidden && !RM.e) closeModal(); });
$("wsPop")?.addEventListener("click", () => {
  const pid = page()?.id || "";
  window.popOutWindow?.(`/workspace.html?page=${encodeURIComponent(pid)}`, "workspace", "GoodWill — Workspace");
});
let rT;
addEventListener("resize", () => { clearTimeout(rT); rT = setTimeout(layoutAll, 80); });
setInterval(marketStatus, 60000);
