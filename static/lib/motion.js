// ---------- motion helpers
export const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;

// Roll a number from its last shown value to the new one. fmt turns a number into display text.
export function tweenNumber(el, to, fmt, dur = 700, from = el._val) {
  el._val = to;
  cancelAnimationFrame(el._raf);
  if (from == null || to == null || REDUCED || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now(), ease = t => 1 - Math.pow(1 - t, 4);
  const step = now => {
    const t = Math.min(1, (now - t0) / dur);
    el.textContent = fmt(from + (to - from) * ease(t));
    if (t < 1) el._raf = requestAnimationFrame(step);
  };
  el._raf = requestAnimationFrame(step);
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

// Segmented controls (plus subnav pills and underline tab bars) get a sliding "thumb" that follows whichever item is .on
export function initSegs(root = document) {
  root.querySelectorAll(".seg, .subnav, .q-tabs").forEach(seg => {
    if (seg._ind) return;
    const ind = document.createElement("span");
    ind.className = "seg-ind"; seg.prepend(ind); seg._ind = ind; seg.classList.add("has-ind");
    // dy: a bar that wraps onto a second line (the Fixed income tabs in a narrow window) moves the thumb down a row too
    const rowY = el => el.offsetTop - (seg.querySelector(":scope > :not(.seg-ind):not(.seg-hov)")?.offsetTop || 0);
    const place = instant => {
      const on = seg.querySelector(":scope > .on");
      if (!on || !on.offsetWidth) { ind.style.opacity = 0; return; }
      if (instant) ind.style.transition = "none";
      ind.style.opacity = 1;
      ind.style.width = on.offsetWidth + "px";
      ind.style.transform = `translate(${on.offsetLeft}px,${rowY(on)}px)`;
      if (instant) { void ind.offsetWidth; ind.style.transition = ""; }
    };
    const SUB = seg.classList.contains("subnav"), FROM_KEY = "subnavFrom:" + (seg.id || "");
    const from = SUB && seg.id && !REDUCED ? JSON.parse(sessionStorage.getItem(FROM_KEY) || "null") : null;
    sessionStorage.removeItem(FROM_KEY);
    if (from && Date.now() - from.t < 4000) {
      // a tab that opened another page (Curve Analyzer): start the thumb where the last page left it and slide from there
      ind.style.transition = "none"; ind.style.opacity = 1;
      ind.style.width = from.w + "px"; ind.style.transform = `translate(${from.x}px,${from.y}px)`;
      void ind.offsetWidth; ind.style.transition = "";
      place(false);  // the forced layout above committed the start, so this slides
    } else place(true);
    if (SUB) {
      // a softer pill follows the pointer across the tabs
      const hov = document.createElement("span");
      hov.className = "seg-hov"; seg.prepend(hov);
      let shown = false;
      seg.addEventListener("pointerover", e => {
        const a = e.target instanceof Element ? e.target.closest("a") : null;
        if (!a || a.parentElement !== seg) return;
        if (!shown) hov.style.transition = "none";
        hov.style.width = a.offsetWidth + "px";
        hov.style.transform = `translate(${a.offsetLeft}px,${rowY(a)}px)`;
        if (!shown) { void hov.offsetWidth; hov.style.transition = ""; shown = true; }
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
