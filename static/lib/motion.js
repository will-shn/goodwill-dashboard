// ---------- motion helpers
export const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;

// ---------- springs (D3 Motion: physical springs instead of fixed-duration curves)
const clamp01 = x => Math.min(1, Math.max(0, x));
// time-based curves of p in [0,1]: a from-rest damped spring (about 12% overshoot) and a critically damped one
const sprRaw = p => 1 - Math.exp(-6.5 * p) * (Math.cos(9.86 * p) + (6.5 / 9.86) * Math.sin(9.86 * p));
export const springEase = p => p <= 0 ? 0 : p >= 1 ? 1 : sprRaw(p) / sprRaw(1);
const softRaw = q => 1 - Math.exp(-7 * q) * (1 + 7 * q);
export const softEase = p => p <= 0 ? 0 : p >= 1 ? 1 : softRaw(p) / softRaw(1);

// stiffness / damping presets: follow tracks the pointer, lead and trail are the two edges of a stretchy pill
export const SPRINGS = {
  follow: {k: 900, c: 50}, settle: {k: 280, c: 22}, soft: {k: 260, c: 24},
  lead: {k: 620, c: 36}, trail: {k: 190, c: 19}, pop: {k: 520, c: 16}, fade: {k: 420, c: 32},
};
export function createSpring(x = 0, preset = "settle") {
  let v = 0, target = x, cfg = {...(SPRINGS[preset] || preset)};
  return {
    get value() { return x; }, get target() { return target; },
    setTarget(t, p) { target = t; if (p) cfg = {...(SPRINGS[p] || p)}; },
    snap(t) { x = target = t; v = 0; },
    step(dt) {  // semi-implicit Euler, sub-stepped at 1/120 s so it behaves the same at any frame rate
      const n = Math.max(1, Math.ceil(dt * 120)), h = dt / n;
      for (let i = 0; i < n; i++) { v += (-cfg.k * (x - target) - cfg.c * v) * h; x += v * h; }
      return x;
    },
    settled(eps = 0.05) { return Math.abs(x - target) < eps && Math.abs(v) < eps * 10; },
  };
}
// One shared animation frame loop. fn(dt) runs every frame until it returns false; the result stops it early.
const LOOP = new Set();
let loopRaf = 0, loopLast = 0;
function loopTick(now) {
  const dt = Math.min(0.064, Math.max(0, (now - loopLast) / 1000)) || 1 / 60;
  loopLast = now;
  for (const fn of [...LOOP]) if (fn(dt) === false) LOOP.delete(fn);
  loopRaf = LOOP.size ? requestAnimationFrame(loopTick) : 0;
}
export function animate(fn) {
  LOOP.add(fn);
  if (!loopRaf) { loopLast = performance.now(); loopRaf = requestAnimationFrame(loopTick); }
  return () => LOOP.delete(fn);
}

// Roll a number from its last shown value to the new one, odometer style: each digit that changes rolls on its own
// column with a springy settle, left to right. fmt turns a number into display text.
const ODO_LH = 1.15;  // em; matches .odo-c in style.css
const isDigit = ch => ch >= "0" && ch <= "9";
export function tweenNumber(el, to, fmt, dur = 700, from = el._val) {
  el._val = to;
  cancelAnimationFrame(el._raf);
  el._odoStop?.(); el._odoStop = null;
  const next = fmt(to);
  if (from == null || to == null || REDUCED || from === to) { el.textContent = next; return; }
  const prev = fmt(from);
  if (prev === next) { el.textContent = next; return; }
  const n = Math.max(prev.length, next.length), a = prev.padStart(n, " "), b = next.padStart(n, " ");
  const root = document.createElement("span");
  root.className = "odo"; root.setAttribute("aria-hidden", "true");
  const cols = [], fades = [];
  for (let i = 0; i < n; i++) {
    const ca = a[i], cb = b[i];
    if (isDigit(cb) && (isDigit(ca) || ca === " ")) {
      const c = document.createElement("span"), s = document.createElement("span");
      c.className = "odo-c"; s.className = "odo-s";
      c.innerHTML = "<i>0</i>";  // keeps the column's width and baseline; the strip below shows the digits
      s.innerHTML = "<b>9</b>" + "0123456789".split("").map(d => `<b>${d}</b>`).join("") + "<b>0</b>";  // 9 and 0 at the ends so an overshoot shows a neighbour
      c.append(s); root.append(c);
      const f = isDigit(ca) ? +ca : 0, t = +cb;
      if (f !== t || ca === " ") cols.push({s, c, f, t, fadeIn: ca === " "});
      else s.style.transform = `translateY(${-(t + 1) * ODO_LH}em)`;
    } else if (ca === cb) {
      if (cb !== " ") root.append(cb);
    } else {
      // a sign, comma or letter that changed: layer both and crossfade instead of a hard swap
      const x = document.createElement("span"); x.className = "odo-x";
      const o = document.createElement("span"), nw = document.createElement("span");
      o.textContent = ca === " " ? "" : ca; nw.textContent = cb === " " ? "" : cb;
      x.append(o, nw); root.append(x); fades.push({o, nw});
    }
  }
  const sr = document.createElement("span"); sr.className = "odo-sr"; sr.textContent = next;
  el.replaceChildren(root, sr);
  const stagger = Math.min(45, 240 / Math.max(1, cols.length)), span = dur * 1.15;  // the spring needs a little longer to settle than the old curve
  const total = span + stagger * cols.length;
  let elapsed = 0;
  const paint = () => {
    cols.forEach((col, k) => {
      const p = clamp01((elapsed - k * stagger) / span), y = col.f + (col.t - col.f) * springEase(p);
      col.s.style.transform = `translateY(${-(y + 1) * ODO_LH}em)`;
      if (col.fadeIn) col.c.style.opacity = softEase(p * 1.6);
    });
    const q = softEase(clamp01(elapsed / (dur * 0.6)));
    fades.forEach(({o, nw}) => { o.style.opacity = 1 - q; nw.style.opacity = q; });
  };
  paint();
  el._odoStop = animate(dt => {
    if (root.parentNode !== el) return false;  // something else wrote into the element meanwhile
    elapsed += dt * 1000; paint();
    if (elapsed < total) return;
    el.textContent = next; el._odoStop = null;  // settle back to plain text, so copying and reading it is clean
    return false;
  });
}
// Restart a CSS animation class on an element.
export function replay(el, name) { if (!el) return; el.classList.remove(name); void el.offsetWidth; el.classList.add(name); }
export const flash = (el, up) => { el.classList.remove("flash-up", "flash-down"); replay(el, up ? "flash-up" : "flash-down"); };
// Set a pill's text and colour; it pops when the text changes.
export function setPill(el, text, tone) {
  el.className = "pill " + (tone || "flat") + (el.classList.contains("pop") ? " pop" : "");
  if (el.textContent !== text) { el.textContent = text; replay(el, "pop"); }
}
// Fade-and-rise the current children of a container, one after another.
export function riseChildren(el, max = 14) {
  if (!el || REDUCED) return;
  [...el.children].forEach((c, i) => { c.style.setProperty("--i", Math.min(i, max)); c.classList.remove("rise"); });
  void el.offsetWidth;
  [...el.children].forEach(c => c.classList.add("rise"));
}
// Reveal elements as they scroll into view.
export const revealer = "IntersectionObserver" in window ? new IntersectionObserver(entries => entries.forEach(e => {
  if (e.isIntersecting) { e.target.classList.add("in"); revealer.unobserve(e.target); }
}), {rootMargin: "0px 0px -8% 0px"}) : null;
export function reveal(els) {
  if (REDUCED || !revealer || document.visibilityState !== "visible") return;  // never leave content hidden in a background tab
  els.forEach(el => { el.classList.add("reveal"); revealer.observe(el); });
}

// A pill whose two edges ride separate springs: the edge heading toward the target leads, the other trails behind, so
// the pill stretches in flight and settles back to the target's width (the "rubber dock").
function rubberPill(el, lead = "lead", trail = "trail") {
  const L = createSpring(0, lead), R = createSpring(0, lead), Y = createSpring(0, "soft");
  let stop = null, placed = false;
  const paint = () => {
    el.style.width = Math.max(0, R.value - L.value) + "px";
    el.style.transform = `translate(${L.value}px,${Y.value}px)`;
  };
  return {
    get placed() { return placed; },
    to(x, y, w, instant) {
      if (instant || !placed || REDUCED) {
        stop?.(); stop = null; placed = true;
        L.snap(x); R.snap(x + w); Y.snap(y); paint(); return;
      }
      const right = x + w / 2 > (L.value + R.value) / 2;
      L.setTarget(x, right ? trail : lead); R.setTarget(x + w, right ? lead : trail); Y.setTarget(y, "soft");
      if (stop) return;
      stop = animate(dt => {
        L.step(dt); R.step(dt); Y.step(dt);
        if (L.settled() && R.settled() && Y.settled()) { L.snap(L.target); R.snap(R.target); Y.snap(Y.target); paint(); stop = null; return false; }
        paint();
      });
    },
    reset() { stop?.(); stop = null; placed = false; },
  };
}

// Draw an SVG chart in: stroked lines trace themselves left to right, filled areas rise from the baseline, bars grow
// one after another and dots pop in once the lines arrive. key says what the chart shows (symbol, range, picks): a
// redraw with the same key (a resize, a live refresh) doesn't replay; a new key does. Call it after setting innerHTML.
const DRAWN = new Set();
export function drawIn(svg, key = "") {
  if (!svg || REDUCED) return;
  const k = String(key);
  if (svg._drawKey === k) return;
  svg._drawKey = k;
  if (k.startsWith("once:")) { if (DRAWN.has(k)) return; DRAWN.add(k); }  // rows of a table: a re-render makes new SVGs
  let line = 0, bar = 0;
  svg.querySelectorAll("path, polyline, line, rect, circle").forEach(el => {
    if (el.closest("defs, clipPath, mask, title, text")) return;
    const cs = getComputedStyle(el), tag = el.tagName.toLowerCase();
    if (cs.display === "none" || cs.visibility === "hidden") return;
    if (tag === "circle") { el.classList.add("dot-in"); el.style.animationDelay = `${380 + line * 90}ms`; return; }
    if (tag === "rect") {
      const r = el.getBBox?.();
      const box = svg.viewBox?.baseVal, W = box && box.width || svg.clientWidth || 0;
      if (!r || r.width === 0 || r.height === 0) return;
      if (W && r.width > W * 0.5) { el.classList.add("fade-in"); return; }  // a band or zone behind the data
      el.classList.add("bar-in"); el.style.setProperty("--i", Math.min(bar++, 40)); return;
    }
    if (tag === "line") return;  // gridlines and markers stay put
    const filled = cs.fill !== "none" && cs.fillOpacity !== "0";
    if (filled) { el.classList.add("area-in"); return; }
    if (cs.strokeDasharray && cs.strokeDasharray !== "none") { el.classList.add("fade-in"); return; }
    el.setAttribute("pathLength", "1");
    el.classList.add("ln-draw");
    el.style.animationDelay = `${line++ * 90}ms`;
  });
}

// Segmented controls (plus subnav pills and underline tab bars) get a sliding "thumb" that follows whichever item is .on
export function initSegs(root = document) {
  root.querySelectorAll(".seg, .subnav, .q-tabs").forEach(seg => {
    if (seg._ind) return;
    const ind = document.createElement("span");
    ind.className = "seg-ind"; seg.prepend(ind); seg._ind = ind; seg.classList.add("has-ind");
    // dy: a bar that wraps onto a second line (the Fixed income tabs in a narrow window) moves the thumb down a row too
    const rowY = el => el.offsetTop - (seg.querySelector(":scope > :not(.seg-ind):not(.seg-hov)")?.offsetTop || 0);
    const pill = rubberPill(ind);
    const place = instant => {
      const on = seg.querySelector(":scope > .on");
      if (!on || !on.offsetWidth) { ind.style.opacity = 0; pill.reset(); return; }  // hidden: the next showing snaps into place
      ind.style.opacity = 1;
      if (!seg.classList.contains("q-tabs")) { ind.style.height = on.offsetHeight + "px"; ind.style.bottom = "auto"; }
      pill.to(on.offsetLeft, rowY(on), on.offsetWidth, instant);
    };
    const SUB = seg.classList.contains("subnav"), FROM_KEY = "subnavFrom:" + (seg.id || "");
    const from = SUB && seg.id && !REDUCED ? JSON.parse(sessionStorage.getItem(FROM_KEY) || "null") : null;
    sessionStorage.removeItem(FROM_KEY);
    if (from && Date.now() - from.t < 4000) {
      // a tab that opened another page (Curve Analyzer): start the thumb where the last page left it and spring from there
      ind.style.opacity = 1;
      pill.to(from.x, from.y, from.w, true);
      place(false);
    } else place(true);
    if (SUB) {
      // a softer pill follows the pointer across the tabs, stretching between them
      const hov = document.createElement("span");
      hov.className = "seg-hov"; seg.prepend(hov);
      const hp = rubberPill(hov, "lead", "soft");
      let shown = false;
      seg.addEventListener("pointerover", e => {
        const a = e.target instanceof Element ? e.target.closest("a") : null;
        if (!a || a.parentElement !== seg) return;
        hp.to(a.offsetLeft, rowY(a), a.offsetWidth, !shown);  // the first tab under the pointer: appear there, don't fly in
        shown = true;
        hov.style.opacity = a.classList.contains("on") ? 0 : 1;
      });
      seg.addEventListener("pointerleave", () => { hov.style.opacity = 0; shown = false; });
      // remember where the thumb was when a tab leaves the page (nothing called preventDefault), for the next page
      seg.addEventListener("click", e => {
        const a = e.target instanceof Element ? e.target.closest("a[href]") : null;
        if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.button || !seg.id) return;
        const on = seg.querySelector(":scope > .on");
        if (on) sessionStorage.setItem(FROM_KEY, JSON.stringify({x: on.offsetLeft, y: rowY(on), w: on.offsetWidth, t: Date.now()}));
      });
    }
    new MutationObserver(() => place(false)).observe(seg, {subtree: true, attributes: true, attributeFilter: ["class", "hidden"], childList: true});
    if ("ResizeObserver" in window) new ResizeObserver(() => place(true)).observe(seg);
  });
}

// Smooth entrance animation whenever a tab pane or sub-section becomes visible
export function initPaneTransitions() {
  if (REDUCED) return;
  const SEL = '[id^="pane-"], [id^="tab-"], #fiOverview, #pmSection, #eqWatchView, #eqMarketView, #eq13fView, [data-cc-view], #sections';
  const animate = el => {
    el.classList.remove("pane-in");
    void el.offsetWidth;
    el.classList.add("pane-in");
    const cards = el.querySelectorAll(":scope > .card, :scope > .pm-grid > .pm-card, :scope > .q-grid > .stack > .card, :scope > .f13-grid > .card, :scope > .f13-grid > .f13-side > .card");
    cards.forEach((c, i) => {
      c.style.setProperty("--i", Math.min(i, 8));
      c.classList.remove("card-in");
      void c.offsetWidth;
      c.classList.add("card-in");
    });
  };
  const mo = new MutationObserver(muts => {
    for (const m of muts) {
      const el = m.target;
      if (el instanceof Element && el.matches(SEL) && !el.hidden) animate(el);
    }
  });
  document.querySelectorAll(SEL).forEach(el => mo.observe(el, {attributes: true, attributeFilter: ["hidden"]}));
}

// Prefetch internal page HTML on nav hover so tab clicks feel instantaneous
export function initHoverPrefetch() {
  const seen = new Set();
  let timer = null;
  document.addEventListener("pointerenter", e => {
    const a = e.target instanceof Element ? e.target.closest(".nav a[href], .subnav a[href]") : null;
    if (!a) return;
    const href = a.getAttribute("href") || "";
    if (!href.startsWith("/") || seen.has(href)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (seen.has(href)) return;
      seen.add(href);
      const link = document.createElement("link");
      link.rel = "prefetch";
      link.href = href;
      document.head.appendChild(link);
    }, 65);
  }, true);
}

// Quote pages open warm: resting on a link to one for 65 ms (instant.page's threshold: about half of such hovers end
// in a click) or pressing it asks for its quote and 1M chart, so the server is already fetching them when the page
// does, 100-300 ms later. The service worker hands those answers to the page for 10 s.
export const QUOTE_WARMED = new Map();
export function warmQuote(sym) {
  if (!sym || /[\/*+()\s]/.test(sym)) return;  // a chart formula has no quote
  const now = Date.now();
  if (now - (QUOTE_WARMED.get(sym) || 0) < 10000) return;
  QUOTE_WARMED.set(sym, now);
  const s = encodeURIComponent(sym), opt = {headers: {"X-GW-Warm": "1"}};  // sw.js lets these finish after the click
  fetch("/api/quote?symbol=" + s, opt).catch(() => {});
  if (!/^m:/i.test(sym)) fetch(`/api/history?symbol=${s}&range=1M`, opt).catch(() => {});  // the page's first range
}
// the symbol a link (or a table row holding one, like the screener's) opens on the quote page
export function quoteLinkSym(el) {
  if (!(el instanceof Element)) return null;
  const row = el.closest("[data-qwarm] [data-s]");  // a list whose rows open the quote by script (movers, watchlist)
  if (row) return row.dataset.s;
  const sel = 'a[href*="quote.html?s="]';
  const a = el.closest(sel) || el.closest("tr")?.querySelector(sel);
  if (!a) return null;
  try { return new URL(a.href, location.href).searchParams.get("s"); } catch { return null; }
}
export function initQuoteWarm() {
  let timer = null, cur = null;
  document.addEventListener("pointerover", e => {
    const s = quoteLinkSym(e.target);
    if (s === cur) return;
    cur = s; clearTimeout(timer);
    if (s) timer = setTimeout(() => warmQuote(s), 65);
  }, {passive: true});
  document.addEventListener("pointerdown", e => warmQuote(quoteLinkSym(e.target)), {passive: true});
}

// Page entrance: header stays, content rises in.
export function entrance() {
  if (REDUCED) return;
  const items = [...document.querySelectorAll("main > *")].flatMap(el =>
    el.matches(".grid, .q-grid") ? [...el.querySelectorAll(":scope > .stack > *, :scope > :not(.stack)")]
    : el.matches(".m-sec, #sections, [hidden]") ? [] : [el]);
  items.forEach((el, i) => { el.style.setProperty("--i", Math.min(i, 10)); el.classList.add("rise"); });
}
