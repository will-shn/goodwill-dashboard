"use strict";
// Shared by every page: formatting, theme, hide-values mode, ticker search, motion helpers, chart.

// shared copies (opened through the public link) are read-only: the server says so with an "ro" cookie
const READ_ONLY = /(?:^|;\s*)ro=1/.test(document.cookie);
if (READ_ONLY) document.documentElement.classList.add("read-only");

// ---------- formatting
const $ = id => document.getElementById(id);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const num = (x, d = 2) => x == null || isNaN(x) ? "—" : Number(x).toLocaleString("en-CA", {minimumFractionDigits: d, maximumFractionDigits: d});
const pct = x => x == null || isNaN(x) ? "—" : (x >= 0 ? "+" : "−") + num(Math.abs(x)) + "%";
const cls = x => x == null || isNaN(x) || Math.abs(x) < 1e-9 ? "flat" : x > 0 ? "up" : "down";
const compact = x => x == null ? "—" : Intl.NumberFormat("en-CA", {notation: "compact", maximumFractionDigits: 2}).format(x);
const fmtD = s => s ? new Date(String(s).slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"}) : "—";
const fmtVol = v => !v ? "—" : v >= 1e9 ? "$" + (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + Math.round(v);
function flagCodeFor(sym, name = "") {
  const s = String(sym || "").toUpperCase();
  const m = s.startsWith("M:") ? s.slice(2).toLowerCase() : "";
  if (/^912[A-Z0-9]{6}$/.test(s) || /^\^(TNX|TYX|FVX|IRX)$/.test(s)) return "us";
  if (s === "CA10Y") return "ca";
  if (m) {
    if (/^(ca|boc|corra)/.test(m)) return "ca";
    if (/^(us|fed|effr|sofr|nfp|unrate|claims|jolts|sahm|cfnai|be10|fwd5y5y|tbill|ahe|civpart)/.test(m)) return "us";
    if (/^(eu|ez|eur|ecb|estr)/.test(m)) return "eu";
    if (/^(de|btp_bund|oat_bund)/.test(m)) return "de";
    if (/^fr/.test(m)) return "fr";
    if (/^it/.test(m)) return "it";
    if (/^(uk|gb|boe|sonia)/.test(m)) return "gb";
    if (/^(jp|jgb)/.test(m)) return "jp";
    if (/^cn/.test(m)) return "cn";
    if (/^au/.test(m)) return "au";
    if (/^kr/.test(m)) return "kr";
    if (/^in/.test(m)) return "in";
    if (/^br/.test(m)) return "br";
    if (/^mx/.test(m)) return "mx";
  }
  return null;
}
const CCY_FLAG = {USD: "us", CAD: "ca", GBP: "gb", GBp: "gb", EUR: "eu", JPY: "jp", CNY: "cn", HKD: "cn", CHF: "ch", AUD: "au", KRW: "kr", INR: "in", BRL: "br", MXN: "mx", SEK: "se", DKK: "dk"};
function ccyFlagImg(ccy, size = 16) {
  const cc = CCY_FLAG[ccy] || CCY_FLAG[String(ccy || "").toUpperCase()];
  return cc ? flagImg(cc, size) : "";
}
function flagImg(cc, size = 24) {
  if (!cc) return "";
  return `<img class="co-flag" src="/api/flag/${encodeURIComponent(cc)}" alt="${esc(cc.toUpperCase())}" width="${size}" height="${Math.round(size * 0.72)}" loading="lazy" decoding="async" onerror="this.remove()">`;
}
function logoImg(sym, size = 24, extraCls = "") {
  const s = String(sym || "").trim().toUpperCase();
  if (!s || s.startsWith("^") || s.startsWith("M:") || s.includes("=") || s === "GOLD" || /^912[A-Z0-9]{6}$/.test(s)) return "";
  return `<img class="co-logo ${extraCls}" src="/api/logo/${encodeURIComponent(s)}?v=6" alt="" width="${size}" height="${size}" loading="lazy" decoding="async" onload="logoTone(this)" onerror="this.remove()">`;
}
// Mark logos that are nearly all dark (Apple, Berkshire's navy) or all white, so style.css can invert
// them when they'd vanish against the theme. Full tiles (SpaceX) carry their own background: left alone.
const LOGO_TONE = new Map();
function logoTone(img) {
  const key = img.currentSrc || img.src;
  let t = LOGO_TONE.get(key);
  if (t === undefined) {
    t = "";
    try {
      const k = Math.min(1, 48 / Math.max(img.naturalWidth, img.naturalHeight, 1));
      const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      const g = c.getContext("2d", {willReadFrequently: true}); g.drawImage(img, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let n = 0, lum = 0, sat = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 80) {
        n++; lum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        sat += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      }
      if (n && n / (w * h) < 0.9) {
        const m = lum / n, s = sat / n;  // a saturated mid blue (JPMorgan) still reads on dark; navy and black don't
        t = m < 45 || (m < 80 && s < 40) ? "dk" : m > 205 ? "lt" : "";
      }
    } catch {}
    LOGO_TONE.set(key, t);
  }
  img.classList.toggle("logo-dk", t === "dk");
  img.classList.toggle("logo-lt", t === "lt");
}
addEventListener("pageshow", e => {
  if (!e.persisted) return;
  document.querySelectorAll('img.co-logo[src*="/api/logo/"]').forEach(img => {
    if (!img.src.includes("?v=6")) img.src = img.src.split("?")[0] + "?v=6";
  });
});
const getJSON = url => fetch(url).then(r => {
  if (!r.ok) throw new Error(r.status);
  const cachedTs = r.headers.get("X-GW-Cached");
  const u = $("updated");
  if (cachedTs && u) {
    const dt = new Date(Number(cachedTs));
    if (!isNaN(dt)) u.textContent = "as of " + dt.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
  }
  return r.json();
});
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
// The slow endpoints answer at once with their last saved copy ("stale": true) while the server refreshes it; ask
// again a few seconds later for the new one (up to 8 times per loader, so a failing source can't loop forever).
const STALE_TRIES = {};
function refetchIfStale(d, name, again, wait = 6000) {
  if (!d || !d.stale) { STALE_TRIES[name] = 0; return; }
  if ((STALE_TRIES[name] = (STALE_TRIES[name] || 0) + 1) <= 8) setTimeout(again, wait);
}
function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return isNaN(m) ? "" : m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d";
}
const RANGE_LABEL = {"1D": "today", "5D": "5 days", "1M": "1 month", "6M": "6 months", "YTD": "YTD",
                     "1Y": "1 year", "5Y": "5 years", "MAX": "all time"};
const quoteUrl = s => "/quote.html?s=" + encodeURIComponent(s);

// ---------- hide values (your own dollar amounts and quantities; % returns stay visible)
const MASK = "••••";
let PRIVATE = localStorage.getItem("private") === "1";
const privacyListeners = [];
const money = (x, d = 2) => PRIVATE ? "$" + MASK : x == null || isNaN(x) ? "—" : (x < 0 ? "−$" : "$") + num(Math.abs(x), d);
const signed = (x, d = 2) => PRIVATE ? MASK : x == null || isNaN(x) ? "—" : (x >= 0 ? "+" : "−") + "$" + num(Math.abs(x), d);
const qty = s => PRIVATE ? MASK : s;
function onPrivacy(fn) { privacyListeners.push(fn); }
function setPrivate(on) {
  PRIVATE = on; localStorage.setItem("private", on ? "1" : "0");
  const b = $("privBtn");
  if (b) { b.innerHTML = on ? ICONS.eyeOff : ICONS.eye; b.title = on ? "Show values" : "Hide values"; b.classList.toggle("on", on); }
  privacyListeners.forEach(fn => fn());
}
const ICONS = {
  eye: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17.4 17.4 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  sun: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  moon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  export: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
};

// ---------- theme
function applyTheme(t) {
  document.documentElement.dataset.theme = t; localStorage.setItem("theme", t);
  const b = $("themeBtn");
  if (b) {
    b.className = "icon-btn";
    b.innerHTML = t === "dark" ? ICONS.sun : ICONS.moon;
    b.title = t === "dark" ? "Switch to light mode" : "Switch to dark mode";
    b.setAttribute("aria-label", b.title);
  }
}

// ---------- market hours (regular session, Toronto/New York time; holidays not handled)
function etParts(d = new Date()) {
  return Object.fromEntries(new Intl.DateTimeFormat("en-US", {timeZone: "America/Toronto", weekday: "short",
    hour: "numeric", minute: "numeric", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric"})
    .formatToParts(d).map(x => [x.type, x.value]));
}
function marketOpen() {
  const p = etParts(), mins = +p.hour * 60 + +p.minute;
  return !["Sat", "Sun"].includes(p.weekday) && mins >= 570 && mins < 960;
}

// ---------- ticker search
// A formula (XLY/XLP, CL=F - GC=F, 2*RB=F*42+HO=F*42-3*CL=F) opens as a custom chart on the Quote page. A hyphen
// between letters is part of a symbol (BTC-USD), so subtraction needs spaces; the Quote page does the full parse.
const looksFormula = s => /[\/*+()]/.test(s) || /\s-|-\s|^-|-\d/.test(s.trim());
function initSearch() {
  const input = $("search"), box = $("searchResults");
  let results = [], active = 0, timer = null, token = 0;
  const close = () => { box.hidden = true; };
  const render = () => {
    box.hidden = !input.value.trim();
    if (looksFormula(input.value)) {
      box.innerHTML = `<a class="sr act" href="${quoteUrl(input.value.trim())}"><span class="sr-sym">Chart formula</span><span class="sr-name">${esc(input.value.trim())}</span>
        <span class="sr-ex">Enter ↵</span></a><div class="sr-empty">A hyphen between letters is part of a symbol (BTC-USD); put spaces around a minus to subtract (CL=F - GC=F).</div>`;
      return;
    }
    box.innerHTML = results.length ? results.map((r, i) => `<a class="sr ${i === active ? "act" : ""}" href="${quoteUrl(r.symbol)}">
        <span class="sr-sym">${esc(r.symbol)}</span><span class="sr-name">${esc(r.name)}</span>
        <span class="sr-ex">${r.held ? '<b class="held">Held</b>' : ""}${esc([r.exchange, r.type].filter(Boolean).join(" · "))}</span></a>`).join("")
      : `<div class="sr-empty">${timer ? "Searching…" : "No matches"}</div>`;
  };
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { results = []; close(); return; }
    if (looksFormula(q)) { results = []; timer = null; render(); return; }
    timer = setTimeout(async () => {
      const t = ++token;
      try { const d = await getJSON("/api/search?q=" + encodeURIComponent(q)); if (t === token) { results = d.results; active = 0; } }
      catch { results = []; }
      timer = null; render();
    }, 200);
    render();
  });
  input.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { active = Math.min(active + 1, results.length - 1); render(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = Math.max(active - 1, 0); render(); e.preventDefault(); }
    else if (e.key === "Enter") {
      if (looksFormula(input.value)) { location.href = quoteUrl(input.value.trim()); return; }
      const r = results[active]; location.href = quoteUrl(r ? r.symbol : input.value.trim().toUpperCase());
    }
    else if (e.key === "Escape") { input.blur(); close(); }
  });
  input.addEventListener("focus", () => { if (input.value.trim()) render(); });
  document.addEventListener("click", e => { if (!e.target.closest(".search-wrap")) close(); });
  document.addEventListener("keydown", e => {
    if (e.key === "/" && document.activeElement !== input) { e.preventDefault(); input.focus(); }
  });
}

// ---------- motion helpers
const REDUCED = matchMedia("(prefers-reduced-motion: reduce)").matches;

// Roll a number from its last shown value to the new one. fmt turns a number into display text.
function tweenNumber(el, to, fmt, dur = 700, from = el._val) {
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
function replay(el, name) { if (!el) return; el.classList.remove(name); void el.offsetWidth; el.classList.add(name); }
const flash = (el, up) => { el.classList.remove("flash-up", "flash-down"); replay(el, up ? "flash-up" : "flash-down"); };
// Set a pill's text and colour; it pops when the text changes.
function setPill(el, text, tone) {
  el.className = "pill " + (tone || "flat") + (el.classList.contains("pop") ? " pop" : "");
  if (el.textContent !== text) { el.textContent = text; replay(el, "pop"); }
}
// Fade-and-rise the current children of a container, one after another.
function riseChildren(el, max = 14) {
  if (!el || REDUCED) return;
  [...el.children].forEach((c, i) => { c.style.setProperty("--i", Math.min(i, max)); c.classList.remove("rise"); });
  void el.offsetWidth;
  [...el.children].forEach(c => c.classList.add("rise"));
}
// Reveal elements as they scroll into view.
const revealer = "IntersectionObserver" in window ? new IntersectionObserver(entries => entries.forEach(e => {
  if (e.isIntersecting) { e.target.classList.add("in"); revealer.unobserve(e.target); }
}), {rootMargin: "0px 0px -8% 0px"}) : null;
function reveal(els) {
  if (REDUCED || !revealer || document.visibilityState !== "visible") return;  // never leave content hidden in a background tab
  els.forEach(el => { el.classList.add("reveal"); revealer.observe(el); });
}

// Segmented controls (plus subnav pills and underline tab bars) get a sliding "thumb" that follows whichever item is .on
function initSegs(root = document) {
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
function initPaneTransitions() {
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
function initHoverPrefetch() {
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
const QUOTE_WARMED = new Map();
function warmQuote(sym) {
  if (!sym || /[\/*+()\s]/.test(sym)) return;  // a chart formula has no quote
  const now = Date.now();
  if (now - (QUOTE_WARMED.get(sym) || 0) < 10000) return;
  QUOTE_WARMED.set(sym, now);
  const s = encodeURIComponent(sym), opt = {headers: {"X-GW-Warm": "1"}};  // sw.js lets these finish after the click
  fetch("/api/quote?symbol=" + s, opt).catch(() => {});
  if (!/^m:/i.test(sym)) fetch(`/api/history?symbol=${s}&range=1M`, opt).catch(() => {});  // the page's first range
}
// the symbol a link (or a table row holding one, like the screener's) opens on the quote page
function quoteLinkSym(el) {
  if (!(el instanceof Element)) return null;
  const row = el.closest("[data-qwarm] [data-s]");  // a list whose rows open the quote by script (movers, watchlist)
  if (row) return row.dataset.s;
  const sel = 'a[href*="quote.html?s="]';
  const a = el.closest(sel) || el.closest("tr")?.querySelector(sel);
  if (!a) return null;
  try { return new URL(a.href, location.href).searchParams.get("s"); } catch { return null; }
}
function initQuoteWarm() {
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
function entrance() {
  if (REDUCED) return;
  const items = [...document.querySelectorAll("main > *")].flatMap(el =>
    el.matches(".grid, .q-grid") ? [...el.querySelectorAll(":scope > .stack > *, :scope > :not(.stack)")]
    : el.matches(".m-sec, #sections, [hidden]") ? [] : [el]);
  items.forEach((el, i) => { el.style.setProperty("--i", Math.min(i, 10)); el.classList.add("rise"); });
}

// Theme switch: the new theme spreads out in a circle from the button (View Transitions where supported).
function switchTheme(e) {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  if (!document.startViewTransition || REDUCED || document.visibilityState !== "visible") return applyTheme(next);
  const x = e.clientX || innerWidth - 60, y = e.clientY || 28;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const root = document.documentElement;
  root.classList.add("theme-vt");
  const vt = document.startViewTransition(() => applyTheme(next));
  vt.ready.then(() => root.animate({clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`]},
    {duration: 600, easing: "cubic-bezier(.4,0,.2,1)", pseudoElement: "::view-transition-new(root)"})).catch(() => {});
  vt.finished.catch(() => {}).finally(() => root.classList.remove("theme-vt"));
}

// ---------- header wiring (every page)
const NAV_CONFIG = [
  {label: "Home", href: "/"},
  {label: "Portfolio", href: "/portfolio.html"},
  {
    label: "Markets", href: "/equities.html",
    matchPaths: ["/equities.html", "/cc.html", "/crossasset.html"],
    groups: [
      {title: "Equities", items: [
        {label: "Watchlist & News", href: "/equities.html"},
        {label: "Heatmap & Movers", href: "/equities.html?view=market"},
        {label: "Earnings", href: "/equities.html?view=earnings"},
      ]},
      {title: "Global Markets", items: [
        {label: "Foreign Exchange", href: "/cc.html?view=fx"},
        {label: "Commodities", href: "/cc.html?view=commodities"},
        {label: "Crypto", href: "/cc.html?view=crypto"},
        {label: "Cross-Asset", href: "/crossasset.html"},
      ]},
    ],
  },
  {
    label: "Macro & Rates", href: "/rates.html",
    matchPaths: ["/rates.html", "/curves.html", "/macro.html", "/polymarket.html"],
    groups: [
      {title: "Overview & Tools", items: [
        {label: "Overview — Graphs & Cycle", href: "/rates.html"},
        {label: "Curve Analyzer", href: "/curves.html"},
        {label: "Prediction Markets", href: "/rates.html?view=polymarket"},
      ]},
      {title: "Macro & Credit", items: [
        {label: "Central Banks", href: "/rates.html?view=cb"},
        {label: "Growth", href: "/rates.html?view=growth"},
        {label: "Inflation", href: "/rates.html?view=inflation"},
        {label: "Labour", href: "/rates.html?view=labour"},
        {label: "Rates & Sovereigns", href: "/rates.html?view=rates"},
        {label: "Euro / UK / Japan", href: "/rates.html?view=intl"},
        {label: "Credit", href: "/rates.html?view=credit"},
      ]},
    ],
  },
  {
    label: "Research", href: "/screener.html",
    matchPaths: ["/screener.html", "/options.html"],
    groups: [
      {title: "Discovery & Tools", items: [
        {label: "Screener", href: "/screener.html"},
        {label: "Options Lab", href: "/options.html"},
        {label: "Superinvestors (13F)", href: "/equities.html?view=superinvestors"},
      ]},
    ],
  },
  {label: "News", href: "/news.html"},
  {label: "Workspace", href: "/workspace.html"},
];

function buildNav() {
  const nav = document.querySelector(".top .nav");
  if (!nav) return;
  nav.innerHTML = NAV_CONFIG.map(item => {
    if (!item.groups) {
      return `<a class="nav-link" href="${item.href}">${esc(item.label)}</a>`;
    }
    const groupsHtml = item.groups.map(g =>
      `<div class="nav-grp">${esc(g.title)}</div>`
      + g.items.map(sub => `<a class="nav-item" href="${sub.href}">${esc(sub.label)}</a>`).join("")
    ).join("");
    return `<div class="nav-dd">
      <a class="nav-link" href="${item.href}" data-also="${item.matchPaths.join(" ")}">${esc(item.label)}<span class="nav-caret" aria-hidden="true">▾</span></a>
      <div class="nav-menu">${groupsHtml}</div>
    </div>`;
  }).join("");

  // Close dropdowns on outside click; toggle on mobile/touch caret tap
  document.addEventListener("click", e => {
    const dd = e.target.closest(".nav-dd");
    document.querySelectorAll(".nav-dd.open").forEach(x => { if (x !== dd) x.classList.remove("open"); });
  });
  nav.querySelectorAll(".nav-item").forEach(a => a.addEventListener("click", e => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    const u = new URL(a.href, location.origin);
    if (u.pathname === location.pathname && typeof window.onSubViewChange === "function") {
      e.preventDefault();
      const view = u.searchParams.get("view") || (u.pathname === "/cc.html" ? "fx" : (u.pathname === "/equities.html" ? "watchlist" : "overview"));
      window.onSubViewChange(view);
      document.querySelectorAll(".nav-dd.open").forEach(x => x.classList.remove("open"));
    }
  }));
}

function syncNav() {
  const curPath = location.pathname === "/index.html" ? "/" : location.pathname;
  const curView = new URLSearchParams(location.search).get("view") || "";
  document.querySelectorAll(".nav .nav-link").forEach(a => {
    const p = new URL(a.href, location.origin).pathname;
    const also = (a.dataset.also || "").split(" ").filter(Boolean);
    const is13f = curPath === "/equities.html" && curView === "superinvestors";
    const on = is13f ? p === "/screener.html" : (p === curPath || also.includes(curPath));
    a.classList.toggle("on", on);
  });
  document.querySelectorAll(".nav .nav-item").forEach(a => {
    const u = new URL(a.href, location.origin);
    const p = u.pathname === "/index.html" ? "/" : u.pathname;
    const v = u.searchParams.get("view") || "";
    const defMatch = (p === "/cc.html" && curView === "" && v === "fx")
      || (p === "/equities.html" && curView === "" && v === "")
      || (p === "/rates.html" && curView === "" && v === "");
    a.classList.toggle("on", p === curPath && (v === curView || defMatch));
  });
}
window.syncNav = syncNav;

function initWindowControls() {
  const topWrap = document.querySelector(".top .wrap");
  const topBar = document.querySelector(".top");
  if (!topWrap || !topBar) return;

  const getShell = () => {
    try {
      if (window.top?.GoodWillShell?.available?.()) return window.top.GoodWillShell;
      if (window.top?.pywebview?.api) return {
        minimize: () => window.top.pywebview.api.minimize(),
        toggleMaximize: () => window.top.pywebview.api.toggle_maximize(),
        startDrag: () => window.top.pywebview.api.start_drag(),
        close: () => window.top.pywebview.api.close(),
        popOut: (u, k, t) => window.top.pywebview.api.pop_out?.(u, k, t),
      };
    } catch {}
    if (window.pywebview?.api) return {
      minimize: () => window.pywebview.api.minimize(),
      toggleMaximize: () => window.pywebview.api.toggle_maximize(),
      startDrag: () => window.pywebview.api.start_drag(),
      close: () => window.pywebview.api.close(),
      popOut: (u, k, t) => window.pywebview.api.pop_out?.(u, k, t),
    };
    return null;
  };

  let wired = false;
  const attach = () => {
    if (wired) return;
    const shell = getShell();
    if (!shell) return;
    wired = true;
    document.documentElement.classList.add("is-desktop");

    if (!document.getElementById("winCtrls")) {
      const MAX_SVG = `<svg viewBox="0 0 14 14" width="14" height="14" fill="none"><rect x="2" y="2" width="10" height="10" rx="2" stroke="currentColor" stroke-width="1.8"/></svg>`;
      const RESTORE_SVG = `<svg viewBox="0 0 14 14" width="14" height="14" fill="none"><rect x="1.8" y="4.2" width="8" height="8" rx="1.8" stroke="currentColor" stroke-width="1.8"/><path d="M4.6 4.2V3.4A1.6 1.6 0 0 1 6.2 1.8h4.4A1.6 1.6 0 0 1 12.2 3.4v4.4a1.6 1.6 0 0 1-1.6 1.6h-.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`;
      const box = document.createElement("div");
      box.className = "win-ctrls";
      box.id = "winCtrls";
      box.innerHTML =
        `<button type="button" class="win-btn" id="winMin" title="Minimize" aria-label="Minimize">`
        + `<svg viewBox="0 0 14 14" width="14" height="14"><path d="M2 7h10" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg></button>`
        + `<button type="button" class="win-btn" id="winMax" title="Maximize" aria-label="Maximize">${MAX_SVG}</button>`
        + `<button type="button" class="win-btn close" id="winClose" title="Close" aria-label="Close">`
        + `<svg viewBox="0 0 14 14" width="14" height="14"><path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg></button>`;
      topBar.appendChild(box);
      const maxBtn = box.querySelector("#winMax");
      const syncMaxIcon = res => {
        const isMax = !!res?.maximized;
        maxBtn.innerHTML = isMax ? RESTORE_SVG : MAX_SVG;
        maxBtn.title = isMax ? "Restore" : "Maximize";
      };
      box.querySelector("#winMin").onclick = () => shell.minimize?.();
      maxBtn.onclick = () => Promise.resolve(shell.toggleMaximize?.()).then(syncMaxIcon).catch(() => {});
      box.querySelector("#winClose").onclick = () => shell.close?.();
      topBar.addEventListener("dblclick", e => {
        if (e.target.closest("a, button, input, select, textarea, .search-wrap, .nav, .nav-menu, .win-ctrls")) return;
        Promise.resolve(shell.toggleMaximize?.()).then(syncMaxIcon).catch(() => {});
      });
    }

    topBar.addEventListener("mousedown", e => {
      if (e.button !== 0) return;
      if (e.target.closest("a, button, input, select, textarea, .search-wrap, .nav, .nav-menu, .win-ctrls")) return;
      shell.startDrag?.();
    });
  };

  attach();
  try { window.top?.addEventListener("pywebviewready", attach, {once: true}); } catch {}
  window.addEventListener("pywebviewready", attach, {once: true});

  window.popOutWindow = (url, kind = "chart", title = "GoodWill") => {
    const sh = getShell();
    if (sh?.popOut) return sh.popOut(url, kind, title);
    window.open(url, "_blank", "width=1040,height=680");
  };
}

function initHeader() {
  const brand = document.querySelector(".top .brand");
  if (brand) brand.textContent = "GoodWill";
  applyTheme(localStorage.getItem("theme") || "dark");
  $("themeBtn").onclick = switchTheme;
  $("privBtn").onclick = () => setPrivate(!PRIVATE);
  setPrivate(PRIVATE);
  initSearch();
  buildNav();
  syncNav();
  addEventListener("pageshow", e => { if (e.persisted) syncNav(); });  // back/forward cache
  // on narrower screens the status text is hidden (only the dot shows): keep it as the hover text
  const st = document.querySelector(".top .status");
  if (st) new MutationObserver(() => { st.title = st.textContent.replace(/\s+/g, " ").trim(); }).observe(st, {subtree: true, childList: true, characterData: true});
  initStrip();
  initClock();
  initExport();
  initReader();
  initAlerts();
  initCommandPalette();
  initChat();
  initBriefPlayer();
  initWindowControls();
  initSegs();
  initPaneTransitions();
  initHoverPrefetch();
  initQuoteWarm();
  entrance();
}

// ---------- line chart with optional indicator lines and volume
// opts: height, baseline, baselineLabel, lines [{values, color, dash, animate}], volume, intraday, decimals,
//       color (fixed hex instead of green/red), animate (draw the line in), live (pulse the last point)
function drawChart(svg, tip, points, opts = {}) {
  const W = svg.clientWidth || 600, H = opts.height || 240, pad = 10;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  if (!points.length) { svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-3)" font-size="13">No price history</text>`; return; }
  const anim = opts.animate && !REDUCED;
  const ys = points.map(p => p.c), base = opts.baseline ?? ys[0];
  const extra = (opts.lines || []).flatMap(l => l.values.filter(v => v != null));
  const lo = Math.min(...ys, base, ...extra), hi = Math.max(...ys, base, ...extra), span = hi - lo || 1;
  const volH = opts.volume ? 44 : 0;
  // 1D: the x-axis is the whole trading day (9:30–16:00 ET for exchange hours, 24 h for crypto/futures), so early in
  // the session the line fills the left part instead of a few bars being stretched across the chart
  const ts = points.map(p => Date.parse(p.t));
  let tEnd = null;
  if (opts.oneDay && points.length > 1 && ts.every(Number.isFinite)) {
    const open = new Date(ts[0]).toLocaleTimeString("en-US", {timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit"});
    tEnd = Math.max(ts[0] + (open === "09:30" ? 6.5 : 24) * 3600e3, ts[ts.length - 1]);
  }
  const X = tEnd ? i => (ts[i] - ts[0]) / (tEnd - ts[0]) * W : i => i / Math.max(points.length - 1, 1) * W;
  const Y = v => pad + (1 - (v - lo) / span) * (H - volH - 2 * pad);
  const up = ys[ys.length - 1] >= base, col = opts.color || (up ? "var(--up)" : "var(--down)"), hex = opts.color || (up ? "#30d158" : "#ff453a");
  const path = vals => vals.map((v, i) => v == null ? null : [i, v]).filter(Boolean)
    .map(([i, v], k) => `${k ? "L" : "M"}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`).join(" ");
  const d = path(ys);
  let vol = "";
  if (opts.volume) {
    // bar width = one bar interval on the x-axis (with a 1 px gap), and every bar kept inside the chart
    const vmax = Math.max(...points.map(p => p.v || 0)) || 1;
    let slot = W / Math.max(points.length, 1);
    if (tEnd) {
      const gaps = ts.slice(1).map((t, i) => t - ts[i]).filter(g => g > 0).sort((a, b) => a - b);
      if (gaps.length) slot = gaps[gaps.length >> 1] / (tEnd - ts[0]) * W;
    }
    const bw = Math.max(slot - 1, 1);
    vol = `<g class="${anim ? "vol-in" : ""}">` + points.map((p, i) => {
      if (!p.v) return "";
      const x0 = Math.max(0, X(i) - bw / 2), x1 = Math.min(W, X(i) + bw / 2), h = p.v / vmax * volH;
      return x1 > x0 ? `<rect x="${x0.toFixed(1)}" y="${(H - h).toFixed(1)}" width="${(x1 - x0).toFixed(1)}" height="${h.toFixed(1)}" fill="var(--text-3)" opacity=".35"/>` : "";
    }).join("") + "</g>";
  }
  const lines = (opts.lines || []).map(l => `<path d="${path(l.values)}" fill="none" stroke="${l.color}" stroke-width="1.4" ${l.dash ? 'stroke-dasharray="4 3"' : ""} opacity=".9"
    ${(anim || l.animate) && !REDUCED && !l.dash ? 'pathLength="1" class="ln-draw ln-late"' : (anim || l.animate) && !REDUCED ? 'class="fade-late"' : ""}/>`).join("");
  const bottom = H - volH, lx = X(ys.length - 1), ly = Y(ys[ys.length - 1]);
  svg.innerHTML = `<defs><linearGradient id="g${svg.id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${hex}" stop-opacity=".25"/><stop offset="1" stop-color="${hex}" stop-opacity="0"/></linearGradient></defs>
    ${vol}<line x1="0" x2="${W}" y1="${Y(base)}" y2="${Y(base)}" stroke="var(--text-3)" stroke-dasharray="3 5"/>
    ${opts.baselineLabel ? `<text x="${W - 4}" y="${Y(base) - 6}" text-anchor="end" font-size="11" fill="var(--text-2)">${esc(opts.baselineLabel)}</text>` : ""}
    <path class="${anim ? "area-in" : ""}" d="${d} L${lx} ${bottom} L0 ${bottom}Z" fill="url(#g${svg.id})"/>${lines}
    <path d="${d}" fill="none" stroke="${col}" stroke-width="2.2" stroke-linejoin="round" ${anim ? 'pathLength="1" class="ln-draw"' : ""}/>
    ${opts.live ? `<circle class="end-pulse" cx="${lx}" cy="${ly}" r="4" fill="${col}"/>` : ""}
    <circle class="end-dot ${anim ? "dot-late" : ""}" cx="${lx}" cy="${ly}" r="3.5" fill="${col}"/>
    <line class="cx" y1="0" y2="${H}" stroke="var(--text-3)" opacity="0"/><circle class="cd" r="4" fill="${col}" stroke="var(--card-solid)" stroke-width="2" opacity="0"/>`;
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
    tip.textContent = `${num(p.c, opts.decimals ?? 2)} · ${when}${p.v ? " · Vol " + compact(p.v) : ""}`;
    tip.style.left = Math.min(Math.max(x / W * r.width, 90), r.width - 90) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelectorAll(".cx,.cd").forEach(n => n.setAttribute("opacity", 0)); };
  registerChart(svg, {title: opts.title, sub: opts.sub, kind: "line", x: points.map(p => p.t), dec: opts.decimals ?? 2,
    series: [{name: opts.name || "Value", values: ys}, ...(opts.lines || []).map((l, k) => ({name: l.name || `Line ${k + 1}`, values: l.values})),
             ...(opts.volume ? [{name: "Volume", values: points.map(p => p.v ?? null), chart: false}] : [])]});
}

// ---------- chart registry: every chart a page draws records its data, so Export can send exactly what's on screen
const CHARTS = new Map();  // svg id -> {svg, title, sub, kind, x, series: [{name, values, chart}], suffix, dec}
function chartTitle(svg) {
  if (svg.dataset.title) return svg.dataset.title;
  const box = svg.closest(".modal-card, .card, section, article, a");
  const h = box && box.querySelector("h1, h2, h3");
  return (h && h.textContent.trim()) || document.title;
}
function registerChart(svg, spec) {
  if (!svg || !svg.id) return;
  CHARTS.set(svg.id, {svg, kind: "line", ...spec, title: spec.title || chartTitle(svg)});
}

// ---------- axis ticks shared by the history chart
function axisTicks(lo, hi, n = 4) {
  const span = hi - lo || 1, raw = span / n, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) || raw;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(10));
  return out;
}

// ---------- history chart for an economic release: line or bars, with a value axis and dated hover
// pts: [{t: "YYYY-MM-DD", v}]; opts: kind ("line" | "bar"), suffix, dec, height, signed (show + on positives), title, sub
function seriesChart(svg, tip, pts, opts = {}) {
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
  const grid = axisTicks(lo, hi, 5).map(t => `<line x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}" stroke="var(--line)"/>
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
      return `<rect x="${(X(i) - bw / 2).toFixed(1)}" y="${Math.min(y, y0).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(Math.abs(y0 - y), 0.8).toFixed(1)}" rx="${Math.min(2, bw / 3)}" fill="${col}" opacity="${i === n - 1 ? 1 : 0.72}"/>`;
    }).join("") + "</g>";
  } else {
    const d = pts.map((p, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(" ");
    marks = `<defs><linearGradient id="g${svg.id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#0a84ff" stop-opacity=".22"/><stop offset="1" stop-color="#0a84ff" stop-opacity="0"/></linearGradient></defs>
      <path class="${anim ? "area-in" : ""}" d="${d} L${X(n - 1)} ${H - B} L${X(0)} ${H - B}Z" fill="url(#g${svg.id})"/>
      <path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" ${anim ? 'pathLength="1" class="ln-draw"' : ""}/>
      <circle class="end-dot ${anim ? "dot-late" : ""}" cx="${X(n - 1)}" cy="${Y(vals[n - 1])}" r="3.5" fill="var(--accent)"/>`;
  }
  const zero = lo < 0 && hi > 0 ? `<line x1="${L}" x2="${W - R}" y1="${Y(0)}" y2="${Y(0)}" stroke="var(--text-3)"/>` : "";
  svg.innerHTML = grid + zero + xl + marks + `<line class="cx" y1="${T}" y2="${H - B}" stroke="var(--text-3)" opacity="0"/>`;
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
const fcstPill = e => !e.vsFcst ? "" : e.vsFcst === "inline" ? `<span class="pill flat">In line</span>`
  : `<span class="pill ${e.good == null ? "flat" : e.good ? "up" : "down"}">${e.vsFcst === "above" ? "Above" : "Below"}</span>`;

// ---------- release pop-up: click an economic release (Coming up, Just released, the calendar) to chart its history
const RELS = new Map();  // "key|date" -> the event, filled as rows are drawn
const RM = {e: null, range: localStorage.getItem("relRange") || "5Y", data: null};
function relAttr(e) {
  if (!e || !e.key) return "";
  RELS.set(e.key + "|" + e.date, e);
  return ` data-rkey="${esc(e.key)}" data-rdate="${esc(e.date)}" role="button" tabindex="0" title="Show the history of this release"`;
}
const REL_LINKS = {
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
function relLinksFor(key) {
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
function relModalEl() {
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
function relAt(e) {
  if (e.at) return Date.parse(e.at);
  const off = new Date(e.date + "T12:00:00Z").toLocaleString("en-US", {timeZone: "America/New_York", timeZoneName: "shortOffset"}).match(/GMT([+-]\d+)/)?.[1] || "-5";
  const [h, m] = (e.time || "0:00").split(":");
  return Date.parse(`${e.date}T${h.padStart(2, "0")}:${(m || "00").padStart(2, "0")}:00${off.startsWith("-") ? "-" : "+"}${off.replace(/[+-]/, "").padStart(2, "0")}:00`);
}
function openRelease(e) {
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
  $("rmChart").innerHTML = "";
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("show"));
  loadRelease();
}
function closeRelease() {
  const m = $("relModal"); if (!m) return;
  m.classList.remove("show"); RM.e = null;
  CHARTS.delete("rmChart");
  setTimeout(() => { if (!RM.e) m.hidden = true; }, REDUCED ? 0 : 260);
}
async function loadRelease() {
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
    $("rmChart").innerHTML = "";
  }
}
function drawRelease(anim) {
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

// ---------- tagged headlines (News page and the Workspace news widget)
const NF_SHORT = {us: "US", gb: "UK", ea: "Euro area", ae: "UAE", sa: "Saudi Arabia", za: "South Africa", kr: "South Korea"};
function nfLabels(tax) {
  const c = {}, t = {};
  tax.regions.forEach(r => { c[r.id] = r.label; r.countries.forEach(k => { c[k.id] = NF_SHORT[k.id] || k.name; }); });
  tax.topicGroups.forEach(g => g.topics.forEach(x => { t[x.id] = x.label; }));
  return {c, t};
}
// L: labels from nfLabels; first: tag ids to list first (the active filters); tags: false to leave them off
function nfRow(i, L, {first = [], tags = true, max = 5} = {}) {
  const href = /^https:\/\//.test(i.link) ? i.link : "#";
  const order = list => [...list].sort((a, b) => first.includes(b) - first.includes(a));
  const t = !tags ? [] : [...order(i.countries).slice(0, 3).map(c => `<button class="nf-tag geo" data-g="${esc(c)}">${esc(L.c[c] || c)}</button>`),
    ...order(i.topics).map(x => `<button class="nf-tag" data-t="${esc(x)}">${esc(L.t[x] || x)}</button>`)].slice(0, max);
  return `<article class="nf"><div class="meta"><span>${esc(i.source)}</span><span>·</span><span title="${esc(i.published ? new Date(i.published).toLocaleString("en-CA") : "")}">${i.published ? ago(i.published) : ""}</span></div>
    <a class="nf-h" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${readAttr(i.title, i.source)}>${esc(i.title)}</a>${t.length ? `<div class="nf-tags">${t.join("")}</div>` : ""}</article>`;
}

// ---------- Reader: news articles open in tabs inside the app (any page), with export; originals open in your
// default browser (POST /api/reader/open) instead of the Markets window's own Edge profile
const ACCESS = {free: ["Free", "up"], metered: ["Metered", "flat"], paywall: ["Paywall", "down"]};
const accessPill = a => a && ACCESS[a] ? `<span class="pill ${ACCESS[a][1]} acc" title="${a === "metered" ? "A few free articles a month, then a subscription" : a === "paywall" ? "Usually needs a subscription" : "Usually free to read"}">${ACCESS[a][0]}</span>` : "";
// attributes that make a link open in the reader: <a href=… ${readAttr(title, source)}>
const readAttr = (title, source) => ` data-read="1" data-title="${esc(title)}" data-source="${esc(source || "")}"`;
const RD = {tabs: (() => { try { return JSON.parse(localStorage.getItem("readerTabs")) || []; } catch { return []; } })(),
            active: localStorage.getItem("readerActive"), data: new Map(), open: false};
const rdSave = () => { localStorage.setItem("readerTabs", JSON.stringify(RD.tabs)); localStorage.setItem("readerActive", RD.active || ""); rdButton(); };
const isLocal = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

async function openExternal(url) {
  if (isLocal) {
    try { const r = await fetch("/api/reader/open", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({url})}); if (r.ok) return; } catch {}
  }
  window.open(url, "_blank", "noopener");
}
function rdEl() {
  let m = $("reader");
  if (m) return m;
  m = document.createElement("div");
  m.className = "modal rd"; m.id = "reader"; m.hidden = true;
  m.innerHTML = `<div class="card modal-card rd-card" role="dialog" aria-modal="true" aria-label="Reader">
      <div class="rd-top"><div class="rd-tabs" id="rdTabs" role="tablist"></div>
        <button class="icon-btn" id="rdClose" title="Hide the reader (tabs stay open)" aria-label="Hide the reader">✕</button></div>
      <div class="rd-bar" id="rdBar"></div>
      <div class="rd-body" id="rdBody"></div></div>`;
  document.body.append(m);
  m.addEventListener("mousedown", e => { if (e.target === m) rdHide(); });
  $("rdClose").onclick = rdHide;
  $("rdTabs").onclick = e => {
    const x = e.target.closest("[data-x]"); if (x) { e.stopPropagation(); rdCloseTab(x.dataset.x); return; }
    const t = e.target.closest("[data-t]"); if (t) rdShow(t.dataset.t);
  };
  $("rdTabs").addEventListener("auxclick", e => { const t = e.target.closest("[data-t]"); if (t && e.button === 1) rdCloseTab(t.dataset.t); });
  $("rdBar").onclick = e => {
    const b = e.target.closest("button[data-do]"); if (!b) return;
    const tab = RD.tabs.find(t => t.id === RD.active), a = RD.data.get(RD.active);
    if (b.dataset.do === "orig") openExternal(tab.link || a?.url);
    else if (b.dataset.do === "copy" && a?.url) openExternal(a.url);
    else if (b.dataset.do === "retry") { RD.data.delete(tab.id); rdLoad(tab, true); }
    else if (a && a.ok) rdExport(b.dataset.do, a, b);
  };
  return m;
}
function openArticle({title, source, link}) {
  if (!title && !link) return;
  const id = "a" + Array.from(title + "|" + source).reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36);
  if (!RD.tabs.some(t => t.id === id)) RD.tabs.push({id, title, source, link});
  if (RD.tabs.length > 12) RD.tabs.splice(0, RD.tabs.length - 12);
  rdShow(id);
}
function rdShow(id) {
  const m = rdEl();
  RD.active = id || RD.active || RD.tabs.at(-1)?.id; rdSave();
  if (!RD.tabs.length) { rdHide(); return; }
  if (!RD.tabs.some(t => t.id === RD.active)) RD.active = RD.tabs.at(-1).id;
  if (m.hidden) { m.hidden = false; requestAnimationFrame(() => m.classList.add("show")); }
  RD.open = true;
  rdTabs();
  rdLoad(RD.tabs.find(t => t.id === RD.active));
}
function rdHide() {
  const m = $("reader"); if (!m) return;
  m.classList.remove("show"); RD.open = false;
  setTimeout(() => { if (!RD.open) m.hidden = true; }, REDUCED ? 0 : 250);
}
function rdCloseTab(id) {
  const k = RD.tabs.findIndex(t => t.id === id); if (k < 0) return;
  RD.tabs.splice(k, 1); RD.data.delete(id);
  if (RD.active === id) RD.active = (RD.tabs[k] || RD.tabs[k - 1])?.id || null;
  rdSave();
  if (!RD.tabs.length) rdHide(); else rdShow(RD.active);
}
function rdTabs() {
  $("rdTabs").innerHTML = RD.tabs.map(t => `<div class="rd-tab ${t.id === RD.active ? "on" : ""}" data-t="${t.id}" role="tab" title="${esc(t.title)}${t.source ? " · " + esc(t.source) : ""}">
    <span class="rd-src">${esc(t.source || "")}</span><span class="rd-tt">${esc(t.title)}</span><button class="rd-x" data-x="${t.id}" aria-label="Close tab">✕</button></div>`).join("");
  $("rdTabs").querySelector(".on")?.scrollIntoView({block: "nearest", inline: "nearest"});
}
async function rdLoad(tab, force) {
  if (!tab) return;
  const show = a => { if (RD.active === tab.id) rdRender(tab, a); };
  if (RD.data.has(tab.id) && !force) return show(RD.data.get(tab.id));
  show(null);
  try {
    const a = await getJSON(`/api/reader/article?${new URLSearchParams({title: tab.title, source: tab.source || "", link: tab.link || ""})}`);
    RD.data.set(tab.id, a); show(a);
  } catch (err) { show({ok: false, title: tab.title, source: tab.source, reason: "Couldn't load the article (" + err.message + ")."}); }
}
function rdRender(tab, a) {
  const when = a && a.date ? new Date(a.date + "T12:00").toLocaleDateString("en-CA", {month: "long", day: "numeric", year: "numeric"}) : "";
  const exp = a && a.ok ? `<span class="muted">Export</span><button class="toggle" data-do="docx">Word</button><button class="toggle" data-do="pdf">PDF</button><button class="toggle" data-do="md">Markdown</button>` : "";
  $("rdBar").innerHTML = `<div class="rd-meta">${accessPill(a?.access)} <b>${esc(tab.source || "")}</b>${a?.via ? ` <span class="muted">· read via ${esc(a.via)}</span>` : ""}${when ? ` <span class="muted">· ${esc(when)}</span>` : ""}${a?.author ? ` <span class="muted">· ${esc(a.author)}</span>` : ""}</div>
    <div class="rd-acts"><button class="toggle" data-do="orig" title="Open in your default browser">Open original ↗</button>${a?.via ? `<button class="toggle" data-do="copy" title="Open the ${esc(a.via)} copy in your browser">${esc(a.via)} copy ↗</button>` : ""}${exp}</div>`;
  const body = $("rdBody");
  body.scrollTop = 0;
  if (!a) { body.innerHTML = `<div class="rd-art"><h1>${esc(tab.title)}</h1><p class="muted">Finding a readable copy…</p></div>`; return; }
  if (!a.ok) { body.innerHTML = `<div class="rd-art"><h1>${esc(tab.title)}</h1><div class="rd-note">${esc(a.reason || "No readable copy.")}
    ${a.access && a.access !== "free" ? ` ${esc(tab.source)} is usually ${a.access === "paywall" ? "behind a paywall" : "metered"}.` : ""}
    <div class="rd-row"><button class="toggle primary" data-do="orig">Open original ↗</button><button class="toggle" data-do="retry">Try again</button></div></div></div>`;
    body.querySelectorAll("[data-do]").forEach(b => b.onclick = () => b.dataset.do === "orig" ? openExternal(tab.link) : (RD.data.delete(tab.id), rdLoad(tab, true)));
    return; }
  body.innerHTML = `<article class="rd-art"><h1>${esc(a.title)}</h1>
    ${a.teaser ? `<div class="rd-note">Only a preview is available here (${a.words} words): the full story is probably behind a paywall or sign-in. Use <b>Open original</b> to read it.</div>` : ""}
    ${a.image && /^https:\/\//.test(a.image) ? `<img class="rd-img" src="${esc(a.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
    ${a.paragraphs.map(p => /^[-•*] /.test(p) ? `<p class="rd-li">${esc(p.replace(/^[-•*] /, ""))}</p>` : `<p>${esc(p)}</p>`).join("")}
    <p class="rd-foot">${a.words.toLocaleString("en-CA")} words · text extracted from ${esc(a.via || tab.source || "the publisher")}; formatting, charts and embedded media are left out.</p></article>`;
}
async function rdExport(fmt, a, btn) {
  const name = `${a.title} - ${a.source || "news"}`.replace(/[\\/:*?"<>|]+/g, "").slice(0, 120);
  const download = (blob, ext) => { const u = URL.createObjectURL(blob), l = document.createElement("a"); l.href = u; l.download = `${name}.${ext}`; document.body.append(l); l.click(); setTimeout(() => { URL.revokeObjectURL(u); l.remove(); }, 60000); };
  const meta = [a.source + (a.via ? ` (via ${a.via})` : ""), a.author, a.date].filter(Boolean).join(" · ");
  if (fmt === "md") {
    download(new Blob([`# ${a.title}\n\n_${meta}_  \n${a.url || a.link || ""}\n\n${a.paragraphs.join("\n\n")}\n`], {type: "text/markdown"}), "md");
  } else if (fmt === "pdf") {  // the browser's print dialog: choose "Save as PDF"
    const f = document.createElement("iframe"); f.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
    document.body.append(f);
    f.contentDocument.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(name)}</title><style>
      body{font:12pt/1.55 Georgia,"Times New Roman",serif;color:#111;max-width:680px;margin:30px auto}h1{font:700 22pt/1.2 -apple-system,"Segoe UI",sans-serif;margin:0 0 8px}
      .m{font:10pt -apple-system,"Segoe UI",sans-serif;color:#666;margin-bottom:4px}.u{font:9pt monospace;color:#0071e3;word-break:break-all;margin-bottom:18px}</style></head>
      <body><h1>${esc(a.title)}</h1><div class="m">${esc(meta)}</div><div class="u">${esc(a.url || a.link || "")}</div>${a.paragraphs.map(p => `<p>${esc(p)}</p>`).join("")}</body></html>`);
    f.contentDocument.close();
    setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 60000); }, 200);
  } else {
    const label = btn.textContent; btn.disabled = true; btn.textContent = "Building…";
    try {
      const r = await fetch("/api/reader/export", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({format: "docx", article: {title: a.title, source: a.source || "", via: a.via, date: a.date, author: a.author, url: a.url, link: a.link, paragraphs: a.paragraphs}})});
      if (!r.ok) throw new Error(r.statusText);
      download(await r.blob(), "docx");
    } catch (err) { btn.textContent = "Failed"; setTimeout(() => { btn.textContent = label; }, 2000); return; }
    finally { btn.disabled = false; if (btn.textContent === "Building…") btn.textContent = label; }
  }
}
const BOOK_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11a2 2 0 0 1 2 2v15a1.5 1.5 0 0 0-1.5-1.5H4.5A2.5 2.5 0 0 0 2 21V5.5z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13a2 2 0 0 0-2 2v15a1.5 1.5 0 0 1 1.5-1.5h7A2.5 2.5 0 0 1 22 21V5.5z"/></svg>`;
function rdButton() {
  const b = $("readerBtn"); if (!b) return;
  const n = RD.tabs.length;
  b.hidden = !n;
  b.title = `Reader · ${n} open article${n === 1 ? "" : "s"}`;
  b.setAttribute("aria-label", b.title);
  b.innerHTML = `${BOOK_SVG}<span class="rd-badge">${n}</span>`;
}
function initReader() {
  if (!$("themeBtn")) return;
  const b = document.createElement("button");
  b.className = "icon-btn rd-hdr-btn"; b.id = "readerBtn"; b.type = "button"; b.onclick = () => rdShow();
  $("themeBtn").before(b);
  rdButton();
}
function initClock() {
  const st = document.querySelector(".top .status");
  if (!st || $("topClock")) return;
  const el = document.createElement("span");
  el.className = "top-clock"; el.id = "topClock";
  st.prepend(el);
  const fmt = new Intl.DateTimeFormat("en-US", {hour: "numeric", minute: "2-digit"});
  const full = new Intl.DateTimeFormat("en-US", {weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short"});
  const tick = () => {
    const now = new Date();
    const txt = fmt.format(now);
    if (el.textContent !== txt) el.textContent = txt;
    el.title = full.format(now);
  };
  tick();
  setInterval(tick, 1000);
}
// headline links open in the reader; other outside links open in your default browser. Ctrl/middle-click: as usual.
document.addEventListener("click", e => {
  const a = e.target.closest("a[href]");
  if (!a || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
  if (a.dataset.read) { e.preventDefault(); openArticle({title: a.dataset.title, source: a.dataset.source, link: a.href}); return; }
  if (a.target === "_blank" && /^https?:\/\//.test(a.href) && new URL(a.href).host !== location.host) { e.preventDefault(); openExternal(a.href); }
});
document.addEventListener("keydown", e => { if (e.key === "Escape" && RD.open && !(typeof RM !== "undefined" && RM.e)) { e.stopImmediatePropagation(); rdHide(); } }, true);

// ---------- outlet picker: every outlet covering a story, marked free / metered / paywall (Home's big news)
function openOutlets(story) {
  let m = $("outletModal");
  if (!m) {
    m = document.createElement("div"); m.className = "modal"; m.id = "outletModal"; m.hidden = true;
    m.innerHTML = `<div class="card modal-card ol-card" role="dialog" aria-modal="true" aria-labelledby="olTitle">
      <div class="card-h top-align"><div><div class="muted" id="olSub"></div><h2 id="olTitle"></h2></div><button class="icon-btn" id="olClose" aria-label="Close">✕</button></div>
      <div class="ol-filter seg" id="olFilter"><button data-f="all" class="on">All</button><button data-f="free">Free</button><button data-f="metered">Metered</button><button data-f="paywall">Paywall</button></div>
      <div id="olList"></div><div class="footnote">Free / Metered / Paywall is each outlet's usual policy, not a check of this article. "Read here" opens the story in the reader, using a free syndicated copy when there is one; "↗" opens that outlet's page in your browser.</div></div>`;
    document.body.append(m);
    const close = () => { m.classList.remove("show"); setTimeout(() => { m.hidden = true; }, REDUCED ? 0 : 250); };
    m.addEventListener("mousedown", e => { if (e.target === m) close(); });
    $("olClose").onclick = close;
    m._close = close;
    initSegs(m);
    $("olFilter").onclick = e => { const b = e.target.closest("button"); if (!b) return;
      $("olFilter").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      $("olList").querySelectorAll(".ol-row").forEach(r => { r.hidden = b.dataset.f !== "all" && r.dataset.a !== b.dataset.f; }); };
    $("olList").onclick = e => {
      const r = e.target.closest(".ol-row"); if (!r) return;
      const o = m._rows[+r.dataset.k];
      if (e.target.closest("[data-ext]")) openExternal(o.link);
      else { close(); openArticle({title: o.title, source: o.source, link: o.link}); }
    };
    document.addEventListener("keydown", e => { if (e.key === "Escape" && !m.hidden && !RD.open) m._close(); });
  }
  const rank = {free: 0, metered: 1, paywall: 2};
  const rows = [{title: story.title, source: story.source, link: story.link, access: story.access, lead: true}, ...story.related]
    .map((o, k) => ({...o, k})).sort((a, b) => rank[a.access] - rank[b.access] || a.k - b.k);
  m._rows = rows;
  const n = c => rows.filter(r => r.access === c).length;
  $("olSub").textContent = `${rows.length} outlets · ${n("free")} free · ${n("metered")} metered · ${n("paywall")} paywalled`;
  $("olTitle").textContent = story.title;
  $("olFilter").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.f === "all"));
  $("olList").innerHTML = rows.map((o, k) => `<div class="ol-row" data-k="${k}" data-a="${o.access}" role="button" tabindex="0">
      <div class="ol-src">${accessPill(o.access)}<b>${esc(o.source)}</b>${o.lead ? `<span class="muted"> · lead story</span>` : ""}</div>
      <div class="ol-t">${esc(o.title)}</div>
      <div class="ol-acts"><button class="toggle" title="Read in the app">Read here</button><button class="icon-btn sm2" data-ext="1" title="Open on ${esc(o.source)} in your browser" aria-label="Open in browser">↗</button></div></div>`).join("")
    + (story.fullCoverage ? `<a class="more ol-more" href="${esc(story.fullCoverage)}" target="_blank" rel="noopener noreferrer">Full coverage on Google News ↗</a>` : "");
  m.hidden = false; requestAnimationFrame(() => m.classList.add("show"));
}

// ---------- Export: every chart on the page as Excel data or PowerPoint slides (not on the Options page)
function exportCharts(only) {
  const base = (only || [...CHARTS.values()]).filter(c => c.svg.isConnected && c.svg.getClientRects().length && c.x && c.x.length)
    .sort((a, b) => a.svg.compareDocumentPosition(b.svg) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    .map(({svg, ...c}) => ({...c, series: c.series.map(s => ({...s, values: s.values.map(v => v == null || !isFinite(v) ? null : +v)}))}));
  if (!only && window.TChart?.exportSpecs) {
    const tc = window.TChart.exportSpecs();
    if (Array.isArray(tc) && tc.length) return [...tc, ...base];
  }
  return base;
}
function pageName() {
  const sym = new URLSearchParams(location.search).get("s");
  if (location.pathname.includes("quote") && sym) return "Quote " + sym;
  if (location.pathname.includes("curves")) return "Curve analyzer";
  return document.querySelector(".nav a.on")?.textContent.trim() || document.title;
}
async function runExport(format, btn, only, selected) {
  const charts = Array.isArray(selected) ? selected : exportCharts(only);
  const menu = $("exportMenu"), label = btn.textContent;
  if (!charts.length) { btn.textContent = "Select at least 1 chart"; setTimeout(() => { btn.textContent = label; }, 1800); return; }
  btn.disabled = true; btn.textContent = "Building…";
  try {
    const r = await fetch("/api/export", {method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({format, page: (only || charts.length === 1) ? charts[0].title : pageName(), charts})});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    const blob = await r.blob(), name = (r.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || `Markets.${format}`;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob); a.download = name; document.body.append(a); a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 60000);
    if (menu) menu.hidden = true;
  } catch (err) {
    btn.textContent = "Export failed: " + (err.message || "error"); setTimeout(() => { btn.textContent = label; }, 2500);
  } finally { btn.disabled = false; if (btn.textContent === "Building…") btn.textContent = label; }
}
function initExport() {
  if (document.body.dataset.page === "options" || document.body.dataset.noexport || !$("themeBtn")) return;
  const wrap = document.createElement("div");
  wrap.className = "export-wrap";
  wrap.innerHTML = `<button class="icon-btn" id="exportBtn" aria-haspopup="true" aria-label="Export charts" title="Export this page's charts (Excel / PowerPoint)">${ICONS.export}</button>
    <div class="export-menu" id="exportMenu" hidden>
      <div class="export-hdr">
        <div class="muted" id="exportCount"></div>
        <div class="export-sel" id="exportSel" hidden>
          <button type="button" class="linkbtn" id="expAll">All</button>
          <span class="muted">·</span>
          <button type="button" class="linkbtn" id="expNone">None</button>
        </div>
      </div>
      <div class="export-list" id="exportList" hidden></div>
      <div class="export-acts">
        <button type="button" data-f="xlsx"><b>Excel</b><span>Each chart's data on its own sheet, with an Excel chart</span></button>
        <button type="button" data-f="pptx"><b>PowerPoint</b><span>One editable chart per slide</span></button>
      </div>
    </div>`;
  $("themeBtn").before(wrap);

  let currentCharts = [];
  const syncCount = () => {
    const boxes = [...wrap.querySelectorAll("#exportList input[type=checkbox]")];
    const total = currentCharts.length;
    const picked = boxes.length ? boxes.filter(b => b.checked).length : total;
    $("exportCount").textContent = !total
      ? "No charts on this page yet"
      : total > 1
        ? `${picked} of ${total} charts selected`
        : "1 chart on this page";
    wrap.querySelectorAll("button[data-f]").forEach(b => { b.disabled = picked === 0; });
  };

  $("exportBtn").onclick = ev => {
    ev.stopPropagation();
    const menu = $("exportMenu");
    const opening = menu.hidden;
    menu.hidden = !opening;
    if (!opening) return;
    menu.classList.remove("pop");
    void menu.offsetWidth;
    menu.classList.add("pop");
    currentCharts = exportCharts();
    const listEl = $("exportList"), selEl = $("exportSel");
    if (currentCharts.length > 1) {
      listEl.hidden = false;
      selEl.hidden = false;
      listEl.innerHTML = currentCharts.map((c, i) => `<label class="export-item" style="--i:${Math.min(i, 12)}">
        <input type="checkbox" data-idx="${i}" checked>
        <span class="export-it-txt"><b>${esc(c.title || "Chart " + (i + 1))}</b>${c.sub ? `<small>${esc(c.sub)}</small>` : ""}</span>
      </label>`).join("");
    } else {
      listEl.hidden = true;
      selEl.hidden = true;
      listEl.innerHTML = "";
    }
    syncCount();
  };

  $("exportMenu").addEventListener("change", e => {
    if (e.target.matches("input[type=checkbox]")) syncCount();
  });
  $("expAll").onclick = e => {
    e.stopPropagation();
    wrap.querySelectorAll("#exportList input[type=checkbox]").forEach(b => { b.checked = true; });
    syncCount();
  };
  $("expNone").onclick = e => {
    e.stopPropagation();
    wrap.querySelectorAll("#exportList input[type=checkbox]").forEach(b => { b.checked = false; });
    syncCount();
  };
  $("exportMenu").onclick = ev => {
    ev.stopPropagation();
    const b = ev.target.closest("button[data-f]");
    if (!b || b.disabled) return;
    let chosen = currentCharts;
    if (currentCharts.length > 1) {
      const idxs = [...wrap.querySelectorAll("#exportList input[type=checkbox]:checked")].map(x => +x.dataset.idx);
      chosen = idxs.map(i => currentCharts[i]).filter(Boolean);
    }
    runExport(b.dataset.f, b.querySelector("b"), null, chosen);
  };
  document.addEventListener("click", () => { $("exportMenu").hidden = true; });
}

// ---------- top bar of indicators (Home + Portfolio): saved on the server, editable in place
const STRIP = {items: [], draft: null, prev: {}, drag: null};
const PENCIL = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';

function stripChange(s) {
  if (s.price == null || !s.prev) return null;
  return s.kind === "yield" ? (s.price - s.prev) * 100 : (s.price / s.prev - 1) * 100;
}
function stripValue(s) {
  if (s.price == null) return "—";
  return s.kind === "yield" ? num(s.price, 2) + "%" : num(s.price, s.price < 10 ? 4 : 2);
}
function renderStrip(anim) {
  const el = $("strip"), editing = !!STRIP.draft;
  el.classList.toggle("editing", editing);
  const list = editing ? STRIP.draft : STRIP.items;
  el.innerHTML = list.map((s, i) => {
    const ch = stripChange(s), unit = s.kind === "yield" ? " bp" : "%";
    const before = STRIP.prev[s.symbol], fl = !editing && before != null && s.price != null && before !== s.price && !REDUCED
      ? (s.price > before ? "flash-up" : "flash-down") : "";
    const body = `<div class="n">${editing ? `<span class="tick-label" contenteditable="plaintext-only" spellcheck="false" data-i="${i}">${esc(s.label)}</span>` : esc(s.label)}</div>
      <div class="v ${fl}">${stripValue(s)}</div>
      <div class="c ${cls(ch)}">${s.error ? "no quote" : ch == null ? "" : `${ch >= 0 ? "▲" : "▼"} ${num(Math.abs(ch), s.kind === "yield" ? 1 : 2)}${unit}`}</div>`;
    return editing
      ? `<div class="tick" draggable="true" data-i="${i}" style="--d:${(i % 3) * 0.07}s">${body}<button class="tick-x" data-i="${i}" aria-label="Remove ${esc(s.label)}">×</button></div>`
      : `<a class="tick" href="${quoteUrl(s.symbol)}" title="${esc(s.symbol)}">${body}</a>`;
  }).join("") || `<div class="empty">No indicators. Click the pencil to add some.</div>`;
  if (!editing) list.forEach(s => { if (s.price != null) STRIP.prev[s.symbol] = s.price; });
  if (anim) riseChildren(el, 12);
  updateStripArrows();
}
async function loadStrip(anim) {
  if (anim && !STRIP.items.length) {
    try {
      const cached = JSON.parse(sessionStorage.getItem("gw_strip") || "null");
      if (cached && Array.isArray(cached.items) && cached.items.length) {
        STRIP.items = cached.items;
        if (!STRIP.draft) renderStrip(false);
      }
    } catch {}
  }
  try {
    const d = await getJSON("/api/strip");
    const hadItems = STRIP.items.length > 0;
    STRIP.items = d.items;
    try { sessionStorage.setItem("gw_strip", JSON.stringify({t: Date.now(), items: d.items})); } catch {}
    if (!STRIP.draft) renderStrip(anim && !hadItems);
  } catch { /* keep the last values */ }
}
function updateStripArrows() {
  const el = $("strip"), w = el.parentNode;
  const l = el.scrollLeft > 4, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
  w.classList.toggle("can-l", l); w.classList.toggle("can-r", r);
}

function stripEditStart() {
  STRIP.draft = STRIP.items.map(s => ({...s}));
  $("stripCtl").classList.add("editing");
  renderStrip();
  $("stripAdd").value = ""; $("stripAdd").focus();
}
function stripEditEnd() {
  STRIP.draft = null;
  $("stripCtl").classList.remove("editing");
  $("stripResults").hidden = true;
  renderStrip();
}
async function stripSave() {
  const items = STRIP.draft.map(s => ({symbol: s.symbol, label: s.label.trim() || s.symbol}));
  try {
    const r = await fetch("/api/strip", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({items})});
    if (!r.ok) throw new Error((await r.json()).detail || r.status);
    STRIP.items = (await r.json()).items;
    stripEditEnd();
  } catch (e) { alert("Couldn't save the bar: " + e.message); }
}
async function stripReset() {
  if (!confirm("Reset the top bar to the default indicators?")) return;
  const r = await fetch("/api/strip", {method: "DELETE"});
  if (r.ok) { STRIP.items = (await r.json()).items; STRIP.draft = STRIP.items.map(s => ({...s})); renderStrip(true); }
}
const shortName = n => String(n || "").replace(/,?\s+(Inc\.?|Corporation|Corp\.?|Ltd\.?|Limited|plc|S\.A\.|N\.V\.|Holdings?|Group|Company|Co\.|USD|CAD)$/i, "").slice(0, 22);
async function stripAddSymbol(symbol, name) {
  if (!symbol || STRIP.draft.some(s => s.symbol === symbol)) return;
  STRIP.draft.push({symbol, label: shortName(name) || symbol, kind: "", price: null, prev: null});
  $("stripAdd").value = ""; $("stripResults").hidden = true;
  renderStrip();
  const el = $("strip"); el.scrollTo({left: el.scrollWidth, behavior: REDUCED ? "auto" : "smooth"});
  // fetch a live value for the new tile so it isn't blank while editing
  try {
    const r = await fetch("/api/quote?symbol=" + encodeURIComponent(symbol));
    if (r.ok) {
      const q = await r.json(), s = STRIP.draft?.find(x => x.symbol === symbol);
      if (s) { Object.assign(s, {price: q.price, prev: q.prev, kind: q.quoteType === "YIELD" ? "yield" : ""}); renderStrip(); }
    }
  } catch { /* fine, it fills in after saving */ }
}

function initStrip() {
  const el = $("strip");
  if (!el) return;
  const wrap = document.createElement("div");
  wrap.className = "strip-wrap";
  el.replaceWith(wrap);
  wrap.innerHTML = `<button class="strip-arrow l" aria-label="Scroll left">‹</button>`;
  wrap.appendChild(el);
  wrap.insertAdjacentHTML("beforeend", `<button class="strip-arrow r" aria-label="Scroll right">›</button>
    <div class="strip-ctl" id="stripCtl">
      <button class="icon-btn strip-edit" id="stripEdit" title="Edit indicators" aria-label="Edit indicators">${PENCIL}</button>
      <div class="strip-add-wrap"><input class="search strip-add" id="stripAdd" placeholder="Add a ticker…" autocomplete="off" spellcheck="false">
        <div class="search-results" id="stripResults" hidden></div></div>
      <button class="toggle" id="stripReset">Reset</button>
      <button class="toggle primary" id="stripDone">Done</button>
    </div>`);
  wrap.querySelector(".strip-arrow.l").onclick = () => el.scrollBy({left: -el.clientWidth * 0.8, behavior: "smooth"});
  wrap.querySelector(".strip-arrow.r").onclick = () => el.scrollBy({left: el.clientWidth * 0.8, behavior: "smooth"});
  el.addEventListener("scroll", updateStripArrows, {passive: true});
  addEventListener("resize", updateStripArrows);
  $("stripEdit").onclick = stripEditStart;
  $("stripDone").onclick = stripSave;
  $("stripReset").onclick = stripReset;

  // editing: remove, rename, drag to reorder
  el.addEventListener("click", e => {
    if (!STRIP.draft) return;
    const x = e.target.closest(".tick-x");
    if (x) { STRIP.draft.splice(+x.dataset.i, 1); renderStrip(); }
  });
  el.addEventListener("input", e => {
    const lab = e.target.closest(".tick-label");
    if (lab && STRIP.draft) STRIP.draft[+lab.dataset.i].label = lab.textContent.slice(0, 40);
  });
  el.addEventListener("keydown", e => { if (e.target.closest(".tick-label") && e.key === "Enter") { e.preventDefault(); e.target.blur(); } });
  el.addEventListener("dragstart", e => {
    const t = e.target.closest?.(".tick[draggable]"); if (!t) return;
    STRIP.drag = +t.dataset.i; t.classList.add("dragging"); e.dataTransfer.effectAllowed = "move";
  });
  el.addEventListener("dragover", e => {
    if (STRIP.drag == null) return;
    e.preventDefault();
    const t = e.target.closest(".tick[draggable]");
    el.querySelectorAll(".drop-l,.drop-r").forEach(n => n.classList.remove("drop-l", "drop-r"));
    if (t && +t.dataset.i !== STRIP.drag) {
      const r = t.getBoundingClientRect();
      t.classList.add(e.clientX < r.left + r.width / 2 ? "drop-l" : "drop-r");
    }
  });
  el.addEventListener("drop", e => {
    e.preventDefault();
    const t = e.target.closest(".tick[draggable]");
    if (t && STRIP.drag != null) {
      const r = t.getBoundingClientRect();
      let to = +t.dataset.i + (e.clientX < r.left + r.width / 2 ? 0 : 1);
      const [moved] = STRIP.draft.splice(STRIP.drag, 1);
      if (to > STRIP.drag) to -= 1;
      STRIP.draft.splice(to, 0, moved);
    }
    STRIP.drag = null; renderStrip();
  });
  el.addEventListener("dragend", () => { STRIP.drag = null; el.querySelectorAll(".dragging,.drop-l,.drop-r").forEach(n => n.classList.remove("dragging", "drop-l", "drop-r")); });

  // add: search any ticker
  let timer, token = 0, results = [];
  const box = $("stripResults");
  $("stripAdd").addEventListener("input", () => {
    clearTimeout(timer);
    const q = $("stripAdd").value.trim();
    if (!q) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      const t = ++token;
      try {
        results = (await getJSON("/api/search?q=" + encodeURIComponent(q))).results;
        if (t !== token) return;
        box.hidden = false;
        box.innerHTML = results.map((r, i) => `<button class="sr" data-i="${i}"><span class="sr-sym">${esc(r.symbol)}</span><span class="sr-name">${esc(r.name)}</span>
          <span class="sr-ex">${esc([r.exchange, r.type].filter(Boolean).join(" · "))}</span></button>`).join("") || `<div class="sr-empty">No matches</div>`;
      } catch { /* ignore */ }
    }, 200);
  });
  box.addEventListener("click", e => { const b = e.target.closest(".sr"); if (b) { const r = results[+b.dataset.i]; stripAddSymbol(r.symbol, r.name); } });
  $("stripAdd").addEventListener("keydown", e => {
    if (e.key === "Enter") { const r = results[0]; if (r && !box.hidden) stripAddSymbol(r.symbol, r.name); else if ($("stripAdd").value.trim()) stripAddSymbol($("stripAdd").value.trim().toUpperCase(), ""); }
    if (e.key === "Escape") { box.hidden = true; }
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape" && STRIP.draft && document.activeElement !== $("stripAdd")) stripEditEnd(); });

  loadStrip(true);
  // crypto trades around the clock, so the bar keeps refreshing (faster while stock markets are open)
  let last = Date.now();
  setInterval(() => {
    if (STRIP.draft || document.visibilityState !== "visible") return;
    if (marketOpen() || Date.now() - last > 60000) { last = Date.now(); loadStrip(); }
  }, 15000);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !STRIP.draft && Date.now() - last > 15000) {
      last = Date.now(); loadStrip();
    }
  });
}

// ---------- economic calendar regions: five independent toggles, shared by the Equities and Home pages
const CAL_REGIONS = [["US", "US"], ["CA", "Canada"], ["EU", "Euro area · ECB"], ["UK", "UK · BoE"], ["JP", "Japan · BoJ"]];
function calRegions() {
  try { const v = JSON.parse(localStorage.getItem("calRegions")); if (Array.isArray(v) && v.length) return v; } catch {}
  return CAL_REGIONS.map(r => r[0]);
}
// Render toggle chips into el; clicking flips one region (at least one stays on) and calls onChange(regions)
function calRegionChips(el, onChange) {
  const draw = () => {
    const on = calRegions();
    el.innerHTML = CAL_REGIONS.map(([id, label]) => `<button data-r="${id}" class="${on.includes(id) ? "on" : ""}" aria-pressed="${on.includes(id)}">${esc(label)}</button>`).join("");
  };
  draw();
  el.addEventListener("click", e => {
    const b = e.target.closest("button[data-r]"); if (!b) return;
    let on = calRegions();
    if (on.includes(b.dataset.r)) { if (on.length === 1) return; on = on.filter(x => x !== b.dataset.r); }
    else on = CAL_REGIONS.map(r => r[0]).filter(x => x === b.dataset.r || on.includes(x));
    localStorage.setItem("calRegions", JSON.stringify(on));
    draw(); onChange(on);
  });
}

// ---------- local price / level alerts (header bell + modal across every page)
const ALERTS = {items: [], triggered: 0};
function initAlerts() {
  const themeBtn = $("themeBtn");
  if (!themeBtn) return;
  const btn = document.createElement("button");
  btn.className = "icon-btn alert-hdr-btn";
  btn.id = "alertsBtn";
  btn.title = "Price & level alerts";
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg><span class="alert-badge" id="alertBadge" hidden>0</span>`;
  themeBtn.before(btn);

  const modal = document.createElement("div");
  modal.className = "modal";
  modal.id = "alertsModal";
  modal.hidden = true;
  modal.innerHTML = `<div class="card modal-card alert-modal" role="dialog" aria-modal="true" aria-label="Alerts and notifications">
    <div class="card-h top-align">
      <div>
        <h2>Alerts &amp; Notifications</h2>
        <div class="muted" style="font-size:12.5px">Price, % move, Treasury yield &amp; live market alerts</div>
      </div>
      <div style="display:flex;align-items:center;gap:8px">
        <button type="button" class="toggle" id="alPauseBtn" title="Pause or resume desktop toast notifications">Pause toasts</button>
        <button type="button" class="icon-btn" id="alertsClose" aria-label="Close">✕</button>
      </div>
    </div>
    <div class="seg" id="alTabs" style="margin:10px 0 14px">
      <button type="button" data-t="alerts" class="on">Price &amp; Level Alerts</button>
      <button type="button" data-t="notifs">Recent Notifications <span id="alNotifCnt"></span></button>
    </div>
    <div id="alPaneAlerts">
      <form id="alertForm" class="alert-form edit-only">
        <input class="in-sm" id="alSym" placeholder="Symbol or CUSIP (e.g. NVDA)" required>
        <select class="in-sm" id="alKind"><option value="price">Price</option><option value="pct">1D % chg</option><option value="yield">Yield %</option></select>
        <select class="in-sm" id="alOp"><option value=">=">&ge;</option><option value="<=">&le;</option></select>
        <input class="in-sm" id="alTarget" type="number" step="any" placeholder="Target" required>
        <input class="in-sm" id="alNote" placeholder="Note (optional)">
        <button type="submit" class="btn-sm primary">Add</button>
      </form>
      <div id="alertsList" class="alerts-list"></div>
    </div>
    <div id="alPaneNotifs" hidden>
      <div id="notifsList" class="alerts-list"><div class="empty">No notifications yet.</div></div>
    </div>
  </div>`;
  document.body.appendChild(modal);
  initSegs(modal);

  let notifs = [], paused = false, alTab = "alerts";

  const renderNotifs = () => {
    const cnt = $("alNotifCnt");
    if (cnt) cnt.textContent = notifs.length ? `(${notifs.length})` : "";
    const pbtn = $("alPauseBtn");
    if (pbtn) { pbtn.textContent = paused ? "Resume toasts" : "Pause toasts"; pbtn.classList.toggle("on", paused); }
    const box = $("notifsList");
    if (!box) return;
    if (!notifs.length) {
      box.innerHTML = `<div class="empty">No desktop notifications fired yet. Alerts, earnings heads-ups, and big moves will appear here — click any notification to open its chart.</div>`;
      return;
    }
    const kindTag = {alert: ["Alert", "up"], earnings: ["Earnings", "flat"], bigmove: ["Big move", "down"]};
    box.innerHTML = [...notifs].reverse().map(n => {
      const kt = kindTag[n.kind] || ["Notice", "flat"];
      const href = n.url || "/";
      const ts = n.ts ? ago(new Date(n.ts * 1000).toISOString()) : "";
      return `<a class="al-row al-click notif-row" href="${esc(href)}">
        <div class="al-main">
          <span class="pill ${kt[1]}">${kt[0]}</span>
          <b>${esc(n.title)}</b>
          <span class="muted">${esc(n.body)}</span>
        </div>
        <div class="al-act">
          <span class="muted" style="font-size:11.5px">${esc(ts)}</span>
          <span class="more" style="margin:0">Open ›</span>
        </div>
      </a>`;
    }).join("");
  };

  const render = () => {
    const totalBadge = ALERTS.triggered + notifs.length;
    const b = $("alertBadge");
    if (b) { b.hidden = !totalBadge; b.textContent = String(totalBadge); }
    btn.classList.toggle("triggered", totalBadge > 0);
    const list = $("alertsList");
    if (!list) return;
    list.innerHTML = ALERTS.items.length ? ALERTS.items.map(a => {
      const trig = !!a.triggeredAt;
      const valStr = a.lastValue != null ? (a.kind === "pct" ? pct(a.lastValue) : a.kind === "yield" ? num(a.lastValue, 3) + "%" : num(a.lastValue, 2)) : "—";
      const tgtStr = a.kind === "pct" ? pct(a.target) : a.kind === "yield" ? num(a.target, 3) + "%" : num(a.target, 2);
      const href = /^912[A-Z0-9]{6}$/.test(a.symbol) ? `/bond.html?cusip=${encodeURIComponent(a.symbol)}` : quoteUrl(a.symbol);
      return `<div class="al-row al-click ${trig ? "trig" : ""} ${a.enabled ? "" : "off"}" data-href="${esc(href)}">
        <div class="al-main">
          <a href="${href}"><b>${esc(a.symbol)}</b></a>
          <span>${esc(a.kind)} ${esc(a.op)} <b>${tgtStr}</b></span>
          <span class="muted">Now ${valStr}</span>
          ${trig ? `<span class="pill up">Triggered ${ago(a.triggeredAt)}</span>` : ""}
          ${a.note ? `<small class="muted">${esc(a.note)}</small>` : ""}
        </div>
        <div class="al-act edit-only">
          ${trig ? `<button class="btn-xs al-rst" data-id="${esc(a.id)}">Reset</button>` : ""}
          <button class="btn-xs al-tog" data-id="${esc(a.id)}" data-on="${a.enabled ? "1" : "0"}">${a.enabled ? "Pause" : "Resume"}</button>
          <button class="btn-xs al-del" data-id="${esc(a.id)}">✕</button>
        </div>
      </div>`;
    }).join("") : `<div class="empty">No alerts yet. Add a price, % move, or Treasury yield threshold above.</div>`;

    list.querySelectorAll(".al-row[data-href]").forEach(row => row.onclick = e => {
      if (e.target.closest("button, a")) return;
      location.href = row.dataset.href;
    });
    list.querySelectorAll(".al-rst").forEach(x => x.onclick = e => { e.stopPropagation(); updAlert(x.dataset.id, {reset: true}); });
    list.querySelectorAll(".al-tog").forEach(x => x.onclick = e => { e.stopPropagation(); updAlert(x.dataset.id, {enabled: x.dataset.on !== "1"}); });
    list.querySelectorAll(".al-del").forEach(x => x.onclick = e => { e.stopPropagation(); delAlert(x.dataset.id); });
    renderNotifs();
  };

  async function loadAlerts() {
    try {
      const [d, nd] = await Promise.all([
        getJSON("/api/alerts"),
        getJSON("/api/notifications?since=0").catch(() => ({events: [], paused: false})),
      ]);
      ALERTS.items = d.alerts || [];
      ALERTS.triggered = d.triggeredCount || 0;
      notifs = nd.events || [];
      paused = !!nd.paused;
      render();
    } catch {}
  }
  async function updAlert(id, body) {
    const d = await fetch(`/api/alerts/${encodeURIComponent(id)}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)}).then(r => r.json());
    ALERTS.items = d.alerts || []; ALERTS.triggered = d.triggeredCount || 0; render();
  }
  async function delAlert(id) {
    const d = await fetch(`/api/alerts/${encodeURIComponent(id)}`, {method: "DELETE"}).then(r => r.json());
    ALERTS.items = d.alerts || []; ALERTS.triggered = d.triggeredCount || 0; render();
  }

  $("alTabs").onclick = e => {
    const b = e.target.closest("button[data-t]");
    if (!b) return;
    alTab = b.dataset.t;
    $("alTabs").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    $("alPaneAlerts").hidden = alTab !== "alerts";
    $("alPaneNotifs").hidden = alTab !== "notifs";
  };
  $("alPauseBtn").onclick = async () => {
    try {
      const r = await fetch("/api/notifications/pause", {method: "POST"}).then(x => x.json());
      paused = !!r.paused;
      renderNotifs();
    } catch {}
  };

  const closeAl = () => {
    modal.classList.remove("show");
    setTimeout(() => { modal.hidden = true; }, REDUCED ? 0 : 220);
  };
  btn.onclick = () => { modal.hidden = false; requestAnimationFrame(() => modal.classList.add("show")); loadAlerts(); };
  $("alertsClose").onclick = closeAl;
  modal.onclick = e => { if (e.target === modal) closeAl(); };
  // Escape closes it like the other dialogs (the palette, when open on top, handles its own Escape first)
  document.addEventListener("keydown", e => { if (e.key === "Escape" && !modal.hidden && !e.defaultPrevented) closeAl(); });
  $("alertForm").onsubmit = async e => {
    e.preventDefault();
    const res = await fetch("/api/alerts", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({
        symbol: $("alSym").value.trim().toUpperCase(),
        kind: $("alKind").value, op: $("alOp").value,
        target: parseFloat($("alTarget").value), note: $("alNote").value.trim(),
      }),
    });
    if (!res.ok) return;
    const d = await res.json();
    ALERTS.items = d.alerts || []; ALERTS.triggered = d.triggeredCount || 0;
    $("alSym").value = ""; $("alTarget").value = ""; $("alNote").value = "";
    render();
  };

  loadAlerts();
  setInterval(() => { if (document.visibilityState === "visible") loadAlerts(); }, 60000);
}

// ---------- Global Command Palette (Ctrl+K / Cmd+K across all pages)
function initCommandPalette() {
  const modal = document.createElement("div");
  modal.className = "modal-bg";
  modal.id = "cmdModal";
  modal.hidden = true;
  modal.innerHTML = `<div class="modal-card cmd-card" role="dialog" aria-modal="true" aria-label="Command palette">
    <div class="cmd-head">
      <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>
      <input class="cmd-in" id="cmdIn" placeholder="Jump to ticker, CUSIP, page, or type > for commands…" autocomplete="off" spellcheck="false">
      <kbd>Esc</kbd>
    </div>
    <div class="cmd-list" id="cmdList"></div>
    <div class="cmd-foot muted"><span>↑↓ navigate · Enter open · > commands · Shift+Enter chart · Alt+Enter SEC filings</span></div>
  </div>`;
  document.body.appendChild(modal);

  // Add subtle Ctrl+K trigger badge in header search box if present
  const kbd = document.querySelector(".search-wrap kbd");
  if (kbd) {
    kbd.textContent = "Ctrl K";
    kbd.style.cursor = "pointer";
    kbd.title = "Open command palette (Ctrl+K)";
    kbd.onclick = e => { e.preventDefault(); e.stopPropagation(); openCmd(); };
  }

  const COMMANDS = [
    {label: "Home", sub: "Big news, macro calendar & market overview", href: "/"},
    {label: "Portfolio", sub: "Holdings, P&L attribution, lots & rebalance simulator", href: "/portfolio.html"},
    {label: "Equities", sub: "Watchlist, market heatmap & movers", href: "/equities.html"},
    {label: "Stock Screener", sub: "Filter US & Canadian equities", href: "/screener.html"},
    {label: "ETF Screener", sub: "Filter US & Canadian ETFs", href: "/screener.html#etfs"},
    {label: "US Treasuries & Bond Ladder", sub: "Marketable bills, notes, bonds, TIPS & ladder builder", href: "/screener.html#treasuries"},
    {label: "Bond ETFs Screener", sub: "Credit quality & yield screener", href: "/screener.html#bond-etfs"},
    {label: "Options Lab", sub: "Vol surface, earnings IV crush & strategy builder", href: "/options.html"},
    {label: "Fixed Income Overview", sub: "10Y benchmarks, cycle read, yield curves & Fed path", href: "/rates.html"},
    {label: "Prediction Markets (Polymarket)", sub: "Fed, BoC, CPI/recession & Iran odds", href: "/rates.html?view=polymarket"},
    {label: "Yield Curve Analyzer", sub: "Curve overlays, spreads, butterflies & matrix", href: "/curves.html"},
    {label: "Equities Heatmap & Movers", sub: "Sector treemap, gainers/losers & market breadth", href: "/equities.html?view=market"},
    {label: "Foreign Exchange", sub: "Currency tables, converter, strength, cross rates & BIS REER", href: "/cc.html?view=fx"},
    {label: "Commodities", sub: "Energy, metals & mining, agriculture, livestock, timber/materials & oil curve", href: "/cc.html?view=commodities"},
    {label: "Crypto", sub: "24/7 digital assets, dominance, Fear & Greed & stablecoins", href: "/cc.html?view=crypto"},
    {label: "Cross-Asset & Regimes", sub: "Correlations, US Net Liquidity, CFTC COT & IMF scorecard", href: "/crossasset.html"},
    {label: "News Feed", sub: "Regional & topic-filtered market headlines", href: "/news.html"},
    {label: "Workspace", sub: "Custom multi-panel Bloomberg-style grid", href: "/workspace.html"},
    {label: "Toggle Light / Dark Theme", sub: "Switch colour appearance", run: () => $("themeBtn")?.click()},
    {label: "Toggle Hide Dollar Values", sub: "Mask portfolio quantities and dollar amounts", run: () => $("privBtn")?.click()},
    {label: "Open Price & Level Alerts", sub: "Manage price, % change, and yield alerts", run: () => $("alertsBtn")?.click()},
  ];

  const inp = $("cmdIn"), listEl = $("cmdList");
  let hits = [], active = 0, timer = null, tok = 0;

  const RECENT_KEY = "gw_recent_cmds";
  const getRecent = () => { try { return JSON.parse(localStorage.getItem(RECENT_KEY) || "[]"); } catch { return []; } };
  const saveRecent = id => {
    if (!id) return;
    const next = [id, ...getRecent().filter(x => x !== id)].slice(0, 6);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch {}
  };

  function buildGtCommands(raw) {
    const parts = raw.slice(1).trim().split(/\s+/).filter(Boolean);
    const q = parts.join(" ").toLowerCase();
    const sym = (parts[1] || "").toUpperCase();
    const arg2 = parts[2] || "";
    const curSym = (new URLSearchParams(location.search).get("s") || "").toUpperCase();
    const targetSym = sym || curSym || "AAPL";

    const list = [
      {id: "exp-xls", label: "Export Excel", sub: "Export current page or DCF model to Excel",
       run: () => ($("xlsBtn") && !$("xlsBtn").hidden ? $("xlsBtn") : document.querySelector("[data-exp='xlsx'], #expXls"))?.click()},
      {id: "exp-ppt", label: "Export PowerPoint", sub: "Export current page charts to PowerPoint",
       run: () => document.querySelector("[data-exp='pptx'], #expPptx")?.click()},
      {id: "exp-dcf", label: `Export DCF model ${targetSym}`, sub: "Download full Excel DCF + Comps workbook",
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#dcf`},
      {id: "sync-ws", label: "Sync Wealthsimple", sub: "Open Portfolio & sync Wealthsimple",
       run: () => { if ($("wsSyncBtn")) $("wsSyncBtn").click(); else location.href = "/portfolio.html"; }},
      {id: "open-dcf", label: `Open DCF ${targetSym}`, sub: `Valuation model for ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#dcf`},
      {id: "open-comps", label: `Open Comps ${targetSym}`, sub: `LTM/NTM peer comparables for ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#comps`},
      {id: "open-chart", label: `Open Chart ${targetSym}`, sub: `Advanced chart for ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#chart`},
      {id: "open-filings", label: `Open Filings ${targetSym}`, sub: `SEC filings & insiders for ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#filings`},
      {id: "tear-sheet", label: `Tear sheet ${targetSym}`, sub: `One-slide PPTX/PDF tear sheet for ${targetSym}`,
       run: () => { if (curSym === targetSym && window.openTearSheet) window.openTearSheet(); else location.href = `/quote.html?s=${encodeURIComponent(targetSym)}`; }},
      {id: "what-changed", label: `What changed ${targetSym}`, sub: `10-K/10-Q redline & numbers for ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#filings`},
      {id: "replay", label: `Replay ${targetSym}`, sub: `Bar replay & paper trades on ${targetSym}`,
       href: `/quote.html?s=${encodeURIComponent(targetSym)}#chart`},
      {id: "superinvestors", label: "Superinvestors (13F)", sub: "Track 13F holdings & overlap",
       href: "/equities.html?view=superinvestors"},
      {id: "earnings", label: "Earnings hub", sub: "Upcoming reports, implied vs usual moves, results just in",
       href: "/equities.html?view=earnings"},
      {id: "pop-out", label: "Pop out", sub: "Pop out current view into a separate window",
       run: () => window.popOutWindow?.(location.pathname + location.search + location.hash, "popout", document.title)},
      {id: "theme", label: "Toggle theme", sub: "Switch light / dark appearance",
       run: () => $("themeBtn")?.click()},
      {id: "privacy", label: "Toggle privacy", sub: "Hide / show dollar amounts",
       run: () => $("privBtn")?.click()},
    ];
    if (sym && arg2 && !isNaN(Number(arg2))) {
      const px = Number(arg2);
      list.unshift({
        id: "alert-create",
        label: `Alert ${sym} ${px}`,
        sub: `Create price alert when ${sym} >= ${px}`,
        run: async () => {
          await fetch("/api/alerts", {method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({symbol: sym, kind: "price", op: ">=", target: px})});
        },
      });
    } else {
      list.push({id: "alert-open", label: "Alert SYM PRICE", sub: "Type e.g. > alert NVDA 150", run: () => $("alertsBtn")?.click()});
    }

    const recent = getRecent();
    const filtered = list.filter(c => !q || c.label.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q));
    filtered.sort((a, b) => {
      const ia = recent.indexOf(a.id), ib = recent.indexOf(b.id);
      if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
      return 0;
    });
    return filtered.slice(0, 14).map(c => ({kind: "action", ...c}));
  }

  function buildItems(query, tickerResults) {
    if (query.trim().startsWith(">")) return buildGtCommands(query.trim());
    const q = query.trim().toLowerCase();
    const items = [];
    if (/^912[a-z0-9]{6}$/i.test(query.trim())) {
      const cusip = query.trim().toUpperCase();
      items.push({kind: "cusip", symbol: cusip, label: cusip, sub: "Open US Treasury security page", href: `/bond.html?cusip=${encodeURIComponent(cusip)}`});
    }
    for (const r of tickerResults) {
      items.push({
        kind: "ticker",
        symbol: r.symbol,
        // DCF/Comps/Filings exist for companies only: not macro series (m:…) or ETFs (typed by category, "Canadian equity")
        isEquity: r.type ? /^(equity|stock)$/i.test(r.type) : !/[=^:-]/.test(r.symbol),
        label: `${r.symbol} · ${r.name || ""}`,
        sub: [...new Set([r.exchange, r.type].filter(Boolean))].join(" · "),  // macro series: both are "Macro"
        href: quoteUrl(r.symbol),
      });
    }
    for (const c of COMMANDS) {
      if (!q || c.label.toLowerCase().includes(q) || c.sub.toLowerCase().includes(q)) {
        items.push({kind: c.run ? "action" : "page", ...c});
      }
    }
    return items.slice(0, 14);
  }

  function renderCmd() {
    if (!hits.length) {
      listEl.innerHTML = `<div class="empty">No matching commands or symbols.</div>`;
      return;
    }
    if (active >= hits.length) active = 0;
    listEl.innerHTML = hits.map((it, i) => `<div class="cmd-item ${i === active ? "act" : ""}" data-i="${i}">
      <div class="cmd-main">
        <span class="cmd-tag">${it.kind === "ticker" ? "Quote" : it.kind === "cusip" ? "UST" : it.kind === "action" ? "Action" : "Page"}</span>
        <div><b>${esc(it.label)}</b><small>${esc(it.sub || "")}</small></div>
      </div>
      ${it.kind === "ticker" ? `<div class="cmd-subacts">
        <a href="${quoteUrl(it.symbol)}#chart" title="Open Advanced Chart">Chart</a>
        ${it.isEquity ? `<a href="${quoteUrl(it.symbol)}#dcf" title="Open DCF Valuation">DCF</a><a href="${quoteUrl(it.symbol)}#comps" title="Open Peer Comps">Comps</a><a href="${quoteUrl(it.symbol)}#filings" title="Open SEC Filings">Filings</a>` : ""}
      </div>` : ""}
    </div>`).join("");
    listEl.querySelector(".cmd-item.act")?.scrollIntoView({block: "nearest"});
  }

  function runItem(it, ev) {
    if (!it) return;
    if (it.id) saveRecent(it.id);
    closeCmd();
    if (it.run) { it.run(); return; }
    if (it.kind === "ticker" && ev?.shiftKey) { location.href = quoteUrl(it.symbol) + "#chart"; return; }
    if (it.kind === "ticker" && ev?.altKey) { location.href = quoteUrl(it.symbol) + "#filings"; return; }
    if (it.href) location.href = it.href;
  }

  function openCmd() {
    modal.hidden = false;
    inp.value = "";
    active = 0;
    hits = buildItems("", []);
    renderCmd();
    requestAnimationFrame(() => inp.focus());
  }
  function closeCmd() { modal.hidden = true; }

  inp.addEventListener("input", () => {
    clearTimeout(timer);
    const q = inp.value.trim();
    active = 0;
    hits = buildItems(q, []);
    renderCmd();
    if (!q || q.startsWith(">")) return;
    timer = setTimeout(async () => {
      const t = ++tok;
      try {
        const d = await getJSON("/api/search?q=" + encodeURIComponent(q));
        if (t !== tok || modal.hidden) return;
        hits = buildItems(q, (d.results || []).slice(0, 6));
        renderCmd();
      } catch {}
    }, 150);
  });

  inp.addEventListener("keydown", e => {
    if (e.key === "ArrowDown") { active = (active + 1) % Math.max(1, hits.length); renderCmd(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = (active - 1 + Math.max(1, hits.length)) % Math.max(1, hits.length); renderCmd(); e.preventDefault(); }
    else if (e.key === "Enter") { e.preventDefault(); runItem(hits[active], e); }
    else if (e.key === "Escape") { e.preventDefault(); closeCmd(); }
  });

  listEl.addEventListener("click", e => {
    if (e.target.closest("a")) { closeCmd(); return; }
    const row = e.target.closest(".cmd-item");
    if (row) runItem(hits[+row.dataset.i], e);
  });
  modal.addEventListener("click", e => { if (e.target === modal) closeCmd(); });

  document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (modal.hidden) openCmd(); else closeCmd();
    } else if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r") || e.key === "F5") {
      e.preventDefault();
      location.reload();
    }
  });
}

// ---------- Embedded AI Assistant slide-over drawer (Ctrl+J / header sparkle button)
function initChat() {
  if (READ_ONLY) return;  // external shared visitors can't use local API keys
  const themeBtn = $("themeBtn");
  if (!themeBtn) return;

  const btn = document.createElement("button");
  btn.className = "icon-btn";
  btn.id = "chatBtn";
  btn.title = "AI Market Assistant (Ctrl+J)";
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z"/><path d="M19 3v4M21 5h-4"/></svg>`;
  themeBtn.before(btn);

  const drawer = document.createElement("aside");
  drawer.className = "chat-drawer";
  drawer.id = "chatDrawer";
  drawer.hidden = true;
  drawer.innerHTML = `<div class="chat-h">
      <div class="chat-title"><span class="chat-orb"></span><div><b>AI Assistant</b><small class="muted" id="chatCtxTag"></small></div></div>
      <div class="chat-h-r">
        <select class="chat-sel" id="chatModel" aria-label="Model"></select>
        <button class="chat-ibtn" id="chatClear" title="Clear conversation" aria-label="Clear conversation"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg></button>
        <button class="chat-ibtn" id="chatClose" aria-label="Close" title="Close (Esc)"><svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button>
      </div>
    </div>
    <div class="chat-setup" id="chatSetup" hidden>
      <b>Add a free Gemini API key to enable chat</b>
      <p>Get a free key at <b>aistudio.google.com/apikey</b>, add <code>GEMINI_API_KEY=...</code> (or <code>ANTHROPIC_API_KEY=...</code>) to <code>.env</code>, and restart Markets.</p>
    </div>
    <div class="chat-msgs" id="chatMsgs"></div>
    <div class="chat-chips" id="chatChips"></div>
    <form class="chat-form" id="chatForm">
      <label class="chat-ctx-chk"><input type="checkbox" id="chatIncCtx" checked> Attach live page context</label>
      <div class="chat-in-row">
        <textarea id="chatIn" rows="1" placeholder="Ask about this ticker, filing, or macro…"></textarea>
        <button type="submit" class="chat-send" id="chatSend" aria-label="Send" title="Send (Enter)"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
      </div>
    </form>`;
  document.body.appendChild(drawer);

  const STATE = {
    status: null,
    msgs: (() => { try { return JSON.parse(sessionStorage.getItem("chat:msgs") || "[]"); } catch { return []; } })(),
    busy: false,
  };

  function pageContext() {
    const p = new URLSearchParams(location.search);
    const path = location.pathname.replace(/^\//, "").replace(/\.html$/, "") || "home";
    const sym = p.get("s") ? p.get("s").toUpperCase() : null;
    const cusip = p.get("cusip") ? p.get("cusip").toUpperCase() : null;
    const tab = location.hash ? location.hash.slice(1) : null;
    const h1 = document.querySelector("main h1")?.textContent?.trim() || "";
    return {page: path, symbol: sym, cusip, tab, includeContext: $("chatIncCtx").checked, pageSnippet: h1 ? `Heading: ${h1}` : ""};
  }

  function renderMd(txt) {
    const inline = s => s
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
    const lines = esc(txt || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let inList = false, inTable = false;
    const closeList = () => { if (inList) { out.push("</ul>"); inList = false; } };
    const closeTable = () => { if (inTable) { out.push("</tbody></table></div>"); inTable = false; } };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i], tr = line.trim();
      if (!tr) { closeList(); closeTable(); continue; }
      if (/^---+$/.test(tr)) { closeList(); closeTable(); out.push("<hr>"); continue; }
      const hm = tr.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        closeList(); closeTable();
        const lvl = Math.min(4, hm[1].length + 2);
        out.push(`<h${lvl}>${inline(hm[2])}</h${lvl}>`);
        continue;
      }
      // Markdown table
      if (tr.startsWith("|") && tr.endsWith("|")) {
        closeList();
        const cells = tr.slice(1, -1).split("|").map(c => c.trim());
        if (!inTable) {
          const next = (lines[i + 1] || "").trim();
          if (/^\|[\s:|-]+\|$/.test(next)) {
            out.push(`<div class="chat-tbl-w"><table class="chat-tbl"><thead><tr>${cells.map(c => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>`);
            inTable = true; i++; continue;
          }
        } else {
          if (/^\|[\s:|-]+\|$/.test(tr)) continue;
          out.push(`<tr>${cells.map(c => `<td>${inline(c)}</td>`).join("")}</tr>`);
          continue;
        }
      } else closeTable();
      // Bullets (* or - or numbered 1.)
      const bm = tr.match(/^(?:[-*•]|\d+\.)\s+(.+)$/);
      if (bm) {
        if (!inList) { out.push("<ul>"); inList = true; }
        out.push(`<li>${inline(bm[1])}</li>`);
        continue;
      }
      closeList();
      out.push(`<p>${inline(tr)}</p>`);
    }
    closeList(); closeTable();
    return out.join("");
  }

  function saveMsgs() { sessionStorage.setItem("chat:msgs", JSON.stringify(STATE.msgs.slice(-24))); }

  function renderMsgs(popLast = false) {
    const box = $("chatMsgs");
    if (!STATE.msgs.length) {
      box.innerHTML = `<div class="chat-empty"><div class="chat-orb lg"></div><b>Ask Markets AI</b><span>Live quotes, SEC filings, peer comps, portfolio risk, and macro regimes.</span></div>`;
      return;
    }
    box.innerHTML = STATE.msgs.map((m, i) => {
      let toolsHtml = "";
      if (m.tools?.length) {
        const running = m.tools.some(t => t.status === "running");
        const pills = m.tools.map(t => `<span class="chat-tool ${t.status === "running" ? "run" : "done"}">${t.status === "running" ? "<i></i>" : "✓ "}${esc(t.label)}</span>`).join("");
        if (!running && m.content && m.tools.length > 2) {
          toolsHtml = `<details class="chat-tools-d"><summary>✓ Used ${m.tools.length} live data tools</summary><div class="chat-tools">${pills}</div></details>`;
        } else {
          toolsHtml = `<div class="chat-tools">${pills}</div>`;
        }
      }
      const body = m.typing && !m.content ? `<span class="chat-dots"><i></i><i></i><i></i></span>` : renderMd(m.content);
      const clsPop = popLast && i >= STATE.msgs.length - 2 ? " pop" : "";
      return `<div class="chat-m ${m.role === "user" ? "u" : "a"}${clsPop}">${toolsHtml}${body}</div>`;
    }).join("");
    box.scrollTop = box.scrollHeight;
  }

  function renderChips() {
    const ctx = pageContext();
    $("chatCtxTag").textContent = ctx.symbol ? ` · ${ctx.symbol}` : ctx.cusip ? ` · ${ctx.cusip}` : ` · ${ctx.page}`;
    const prompts = ctx.symbol
      ? [`Summarize ${ctx.symbol}'s valuation & key risks`, `What do recent analyst calls say about ${ctx.symbol}?`, `Key things to watch for ${ctx.symbol}'s next earnings`]
      : ctx.page === "portfolio"
        ? ["Analyze my portfolio's USD/CAD FX & concentration risk", "What would adding 20% bonds do to volatility?"]
        : ["Summarize today's US liquidity & macro regime", "Which CFTC futures contracts look most crowded right now?"];
    $("chatChips").innerHTML = prompts.map(t => `<button type="button" class="btn-xs">${esc(t)}</button>`).join("");
  }

  async function loadStatus() {
    try {
      const d = await getJSON("/api/chat/status");
      STATE.status = d;
      const sel = $("chatModel");
      const opts = [];
      if (d.gemini) d.models.gemini.forEach(m => opts.push(`<option value="gemini:${esc(m.id)}">${esc(m.label)}</option>`));
      if (d.claude) d.models.claude.forEach(m => opts.push(`<option value="claude:${esc(m.id)}">${esc(m.label)}</option>`));
      if (!opts.length) {
        d.models.gemini.forEach(m => opts.push(`<option value="gemini:${esc(m.id)}">${esc(m.label)}</option>`));
        $("chatSetup").hidden = false;
      } else {
        $("chatSetup").hidden = true;
      }
      sel.innerHTML = opts.join("");
      const savedM = localStorage.getItem("chat:model");
      if (savedM && [...sel.options].some(o => o.value === savedM)) sel.value = savedM;
    } catch {}
  }

  window.consumeAiAction = function (type) {
    try {
      const raw = sessionStorage.getItem("ai:pendingAction");
      if (!raw) return null;
      const obj = JSON.parse(raw);
      if (!obj || obj.type !== type) return null;
      if (obj._ts && Date.now() - obj._ts > 20000) { sessionStorage.removeItem("ai:pendingAction"); return null; }
      sessionStorage.removeItem("ai:pendingAction");
      return obj;
    } catch { return null; }
  };

  function storeAiAction(act) {
    try { sessionStorage.setItem("ai:pendingAction", JSON.stringify({...act, _ts: Date.now()})); } catch {}
  }

  function activeQuoteSym() {
    const p = new URLSearchParams(location.search);
    return (p.get("s") || p.get("symbol") || "").toUpperCase();
  }

  function handleAiAction(act) {
    if (!act || !act.type) return;
    if (act.type === "update_chart") {
      const curSym = activeQuoteSym();
      const target = (act.symbol || "").toUpperCase();
      if (!location.pathname.endsWith("/quote.html") || (target && curSym !== target)) {
        if (target || curSym) {
          storeAiAction(act);
          location.href = `/quote.html?s=${encodeURIComponent(target || curSym)}#chart`;
        }
        return;
      }
      const tabBtn = document.querySelector('.qtabs [data-tab="chart"], .tabs [data-tab="chart"]');
      if (tabBtn && !tabBtn.classList.contains("on")) tabBtn.click();
      const apply = tries => {
        if (window.TChart?.applyAction?.(act)) return;
        if (tries > 0) setTimeout(() => apply(tries - 1), 180);
      };
      apply(12);
      return;
    }
    if (act.type === "update_dcf") {
      const curSym = activeQuoteSym();
      const sym = (act.symbol || curSym).toUpperCase();
      if (!sym) return;
      if (!location.pathname.endsWith("/quote.html") || curSym !== sym) {
        storeAiAction({...act, symbol: sym});
        location.href = `/quote.html?s=${encodeURIComponent(sym)}#dcf`;
        return;
      }
      const tabBtn = document.querySelector('.qtabs [data-tab="dcf"], .tabs [data-tab="dcf"]');
      if (tabBtn && !tabBtn.classList.contains("on")) tabBtn.click();
      const apply = tries => {
        if (window.FinPanel?.applyAction?.(act)) return;
        if (tries > 0) setTimeout(() => apply(tries - 1), 180);
      };
      apply(15);
      return;
    }
    if (act.type === "run_screener") {
      if (!location.pathname.endsWith("/screener.html")) {
        storeAiAction(act);
        const hash = {etfs: "#etfs", ust: "#treasuries", bondetfs: "#bond-etfs"}[act.asset] || "";
        location.href = `/screener.html${hash}`;
        return;
      }
      window.ScreenerPanel?.applyAction?.(act);
      return;
    }
    if (act.type === "update_curve_analyzer") {
      if (!location.pathname.endsWith("/curves.html")) {
        storeAiAction(act);
        location.href = "/curves.html";
        return;
      }
      window.CurvePanel?.applyAction?.(act);
      return;
    }
    if (act.type === "open_options_lab") {
      const curSym = activeQuoteSym();
      const sym = (act.symbol || curSym || "SPY").toUpperCase();
      if (!location.pathname.endsWith("/options.html")) {
        storeAiAction({...act, symbol: sym});
        location.href = `/options.html?s=${encodeURIComponent(sym)}`;
        return;
      }
      window.OptionsPanel?.applyAction?.({...act, symbol: sym});
      return;
    }
    if (act.type === "update_comps_peers") {
      const curSym = activeQuoteSym();
      const sym = (act.symbol || curSym).toUpperCase();
      if (!sym) return;
      if (!location.pathname.endsWith("/quote.html") || curSym !== sym) {
        if (act.mode === "reset") localStorage.removeItem("comps:peers:" + sym);
        else if (Array.isArray(act.peers) && act.peers.length) localStorage.setItem("comps:peers:" + sym, act.peers.join(", "));
        location.href = `/quote.html?s=${encodeURIComponent(sym)}#comps`;
        return;
      }
      const tabBtn = document.querySelector('.qtabs [data-tab="comps"], .tabs [data-tab="comps"]');
      if (tabBtn && !tabBtn.classList.contains("on")) tabBtn.click();
      const key = "comps:peers:" + sym;
      let val = "";
      if (act.mode === "reset") {
        localStorage.removeItem(key);
        val = "";
      } else if (act.mode === "add") {
        const cur = (document.getElementById("compsPeersIn")?.value || localStorage.getItem(key) || "")
          .split(",").map(s => s.trim().toUpperCase()).filter(Boolean);
        const merged = [...new Set([...cur, ...(act.peers || []).map(s => String(s).trim().toUpperCase()).filter(Boolean)])];
        val = merged.join(", ");
        localStorage.setItem(key, val);
      } else {
        val = (act.peers || []).map(s => String(s).trim().toUpperCase()).filter(Boolean).join(", ");
        localStorage.setItem(key, val);
      }
      setTimeout(() => window.FilingsPanel?.showComps?.(sym, val), 80);
      return;
    }
    if (act.type === "navigate_to") {
      const pages = {
        home: "/", portfolio: "/portfolio.html", equities: "/equities.html", heatmap: "/equities.html?view=market",
        earnings: "/equities.html?view=earnings", superinvestors: "/equities.html?view=superinvestors",
        screener: "/screener.html", options: "/options.html", rates: "/rates.html", polymarket: "/rates.html?view=polymarket",
        curves: "/curves.html", cc: "/cc.html", fx: "/cc.html?view=fx", commodities: "/cc.html?view=commodities", crypto: "/cc.html?view=crypto",
        crossasset: "/crossasset.html", news: "/news.html", workspace: "/workspace.html",
      };
      if (act.symbol) {
        const curSym = activeQuoteSym();
        const target = act.symbol.toUpperCase();
        if (location.pathname.endsWith("/quote.html") && curSym === target && act.tab) {
          document.querySelector(`.qtabs [data-tab="${act.tab}"], .tabs [data-tab="${act.tab}"]`)?.click();
        } else {
          location.href = `/quote.html?s=${encodeURIComponent(target)}` + (act.tab ? `#${act.tab}` : "");
        }
      } else if (act.page && pages[act.page]) {
        location.href = pages[act.page];
      }
      return;
    }
    if (act.type === "refresh_alerts") {
      getJSON("/api/alerts").then(d => {
        ALERTS.items = d.alerts || [];
        ALERTS.triggered = d.triggeredCount || 0;
        const badge = $("alertBadge");
        if (badge) { badge.textContent = String(ALERTS.triggered); badge.hidden = !ALERTS.triggered; }
      }).catch(() => {});
    }
  }

  async function sendPrompt(text) {
    const q = (text || "").trim();
    if (!q || STATE.busy) return;
    STATE.busy = true;
    $("chatSend").disabled = true;
    $("chatIn").value = "";
    STATE.msgs.push({role: "user", content: q});
    const reply = {role: "assistant", content: "", typing: true};
    STATE.msgs.push(reply);
    renderMsgs(true);

    const [provider, model] = ($("chatModel").value || "gemini:gemini-4-hydrogen").split(":");
    localStorage.setItem("chat:model", `${provider}:${model}`);

    try {
      const res = await fetch("/api/chat/send", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          provider, model,
          messages: STATE.msgs.slice(0, -1),
          context: pageContext(),
        }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        reply.typing = false;
        reply.content = `Error: ${err.detail || res.status}`;
        renderMsgs();
        return;
      }
      reply.content = "";
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = "";
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        buf += dec.decode(value, {stream: true});
        const parts = buf.split("\n\n");
        buf = parts.pop() || "";
        for (const chunk of parts) {
          if (!chunk.startsWith("data:")) continue;
          try {
            const ev = JSON.parse(chunk.slice(5).trim());
            if (ev.tool) {
              reply.tools = reply.tools || [];
              const existing = reply.tools.find(t => t.tool === ev.tool && t.status === "running");
              if (ev.status === "done" && existing) existing.status = "done";
              else if (ev.status === "running") reply.tools.push({tool: ev.tool, label: ev.label || ev.tool, status: "running"});
              renderMsgs();
            }
            if (ev.action) handleAiAction(ev.action);
            if (ev.delta) { reply.typing = false; reply.content += ev.delta; renderMsgs(); }
            if (ev.error) { reply.typing = false; reply.content += (reply.content ? "\n\n" : "") + "Error: " + ev.error; renderMsgs(); }
          } catch {}
        }
      }
      reply.typing = false;
      if (!reply.content) reply.content = "(No response)";
      saveMsgs(); renderMsgs();
    } catch (e) {
      reply.typing = false;
      reply.content = "Connection error: " + e.message;
      renderMsgs();
    } finally {
      STATE.busy = false;
      $("chatSend").disabled = false;
    }
  }

  let hideT = null;
  function toggleChat(open) {
    const show = open ?? (drawer.hidden || !drawer.classList.contains("open"));
    clearTimeout(hideT);
    btn.classList.toggle("on", show);
    if (show) {
      drawer.hidden = false;
      renderChips(); renderMsgs();
      if (!STATE.status) loadStatus();
      requestAnimationFrame(() => {
        drawer.classList.add("open");
        $("chatIn").focus();
      });
    } else {
      drawer.classList.remove("open");
      hideT = setTimeout(() => { if (!drawer.classList.contains("open")) drawer.hidden = true; }, REDUCED ? 0 : 280);
    }
  }

  // Auto-grow composer textarea
  $("chatIn").addEventListener("input", function () {
    this.style.height = "auto";
    this.style.height = Math.min(this.scrollHeight, 110) + "px";
  });

  btn.onclick = () => toggleChat();
  // Other pages open the assistant with a question ready (send=false leaves it in the box to finish).
  window.askAi = (text, send = false) => {
    toggleChat(true);
    if (send) { sendPrompt(text); return; }
    const box = $("chatIn");
    box.value = text || "";
    box.dispatchEvent(new Event("input"));
    requestAnimationFrame(() => { box.focus(); box.setSelectionRange(box.value.length, box.value.length); });
  };
  $("chatClose").onclick = () => toggleChat(false);
  $("chatClear").onclick = () => { STATE.msgs = []; saveMsgs(); renderMsgs(); };
  $("chatChips").onclick = e => { const b = e.target.closest("button"); if (b) sendPrompt(b.textContent); };
  $("chatForm").onsubmit = e => { e.preventDefault(); sendPrompt($("chatIn").value); };
  $("chatIn").addEventListener("keydown", e => {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendPrompt($("chatIn").value); }
  });
  document.addEventListener("keydown", e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") { e.preventDefault(); toggleChat(); }
    else if (e.key === "Escape" && !drawer.hidden) toggleChat(false);
  });
}

// ---------- Persistent Morning Brief Floating Audio Mini-Player (survives page navigation)
function initBriefPlayer() {
  if (window.top !== window && window.top?.BriefPlayer) {
    window.BriefPlayer = window.top.BriefPlayer;
    return;
  }
  const STORE_KEY = "brief:player";
  const SPEEDS = [1, 1.25, 1.5];
  const listeners = new Set();
  const ST = {key: null, title: "Morning Market Brief", time: 0, duration: 0, playing: false, rate: 1, loading: false, visible: false};
  let audio = null, lastSave = 0;

  const bar = document.createElement("div");
  bar.className = "bp-bar";
  bar.id = "briefPlayer";
  bar.hidden = true;
  bar.innerHTML = `
    <div class="bp-top">
      <div class="bp-info">
        <span class="chat-orb sm"></span>
        <div class="bp-txt">
          <b id="bpTitle">Morning Market Brief</b>
          <span id="bpTime">0:00 / 0:00</span>
        </div>
      </div>
      <div class="bp-ctrls">
        <button type="button" class="bp-btn" id="bpRew" title="Rewind 10s">↺10</button>
        <button type="button" class="bp-play" id="bpPlay" title="Play / Pause">▶</button>
        <button type="button" class="bp-btn" id="bpFwd" title="Forward 10s">10↻</button>
        <button type="button" class="bp-btn" id="bpRate" title="Playback speed">1×</button>
        <button type="button" class="bp-btn bp-x" id="bpClose" title="Close player">✕</button>
      </div>
    </div>
    <div class="bp-prog" id="bpProg"><i id="bpFill"></i></div>`;
  document.body.appendChild(bar);

  const fmtT = s => {
    if (!isFinite(s) || s < 0) return "0:00";
    const m = Math.floor(s / 60), sec = Math.floor(s % 60);
    return `${m}:${String(sec).padStart(2, "0")}`;
  };

  function persist(force = false) {
    const now = Date.now();
    if (!force && now - lastSave < 350) return;
    lastSave = now;
    if (!ST.visible || !ST.key) { sessionStorage.removeItem(STORE_KEY); return; }
    sessionStorage.setItem(STORE_KEY, JSON.stringify({
      key: ST.key, title: ST.title, time: audio ? audio.currentTime : ST.time,
      duration: audio && isFinite(audio.duration) ? audio.duration : ST.duration,
      playing: ST.playing, rate: ST.rate,
    }));
  }

  function notify() {
    $("bpTitle").textContent = ST.title || "Morning Market Brief";
    $("bpTime").textContent = ST.loading ? "Generating voice…" : `${fmtT(ST.time)} / ${fmtT(ST.duration)}`;
    const pb = $("bpPlay");
    pb.textContent = ST.loading ? "…" : (ST.playing ? "⏸" : "▶");
    pb.classList.toggle("playing", ST.playing);
    pb.disabled = ST.loading;
    $("bpRate").textContent = ST.rate + "×";
    const pctDone = ST.duration > 0 ? Math.min(100, (ST.time / ST.duration) * 100) : 0;
    $("bpFill").style.width = pctDone.toFixed(1) + "%";
    if (ST.visible) {
      if (bar.hidden) { bar.hidden = false; requestAnimationFrame(() => bar.classList.add("show")); }
    } else {
      bar.classList.remove("show");
      setTimeout(() => { if (!ST.visible) bar.hidden = true; }, REDUCED ? 0 : 240);
    }
    listeners.forEach(fn => { try { fn({...ST}); } catch {} });
  }

  function attachAudio(url, startTime = 0, autoPlay = true) {
    if (audio) { audio.pause(); audio.src = ""; }
    const au = new Audio(url);
    au.preload = "auto";
    au.playbackRate = ST.rate;
    audio = au;

    let seeked = false;
    const trySeek = () => {
      if (seeked || startTime <= 0) return;
      if (isFinite(au.duration) && au.duration > 0) {
        au.currentTime = Math.min(startTime, Math.max(0, au.duration - 0.3));
        seeked = true;
      }
    };
    au.addEventListener("loadedmetadata", () => {
      ST.duration = isFinite(au.duration) ? au.duration : 0;
      trySeek();
      notify();
    });
    au.addEventListener("canplay", () => {
      trySeek();
      if (autoPlay && au.paused && !ST._userPaused) {
        au.play().then(() => { ST.playing = true; persist(true); notify(); }).catch(() => { ST.playing = false; notify(); });
      }
    }, {once: true});
    au.addEventListener("timeupdate", () => {
      ST.time = au.currentTime || 0;
      if (isFinite(au.duration)) ST.duration = au.duration;
      persist(false);
      notify();
    });
    au.addEventListener("play", () => { ST.playing = true; ST._userPaused = false; persist(true); notify(); });
    au.addEventListener("pause", () => { ST.playing = false; persist(true); notify(); });
    au.addEventListener("ended", () => { ST.playing = false; ST.time = ST.duration; persist(true); notify(); });
    au.addEventListener("error", () => { ST.playing = false; ST.loading = false; notify(); });

    if (autoPlay) {
      au.play().then(() => { trySeek(); ST.playing = true; persist(true); notify(); }).catch(() => { ST.playing = false; notify(); });
    }
  }

  async function start({key, title, script, voice = "Kore", rate = null}) {
    if (rate != null) ST.rate = rate;
    if (ST.key === key && audio && audio.src) {
      ST.visible = true;
      if (audio.ended) audio.currentTime = 0;
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
      notify();
      return;
    }
    ST.key = key;
    ST.title = title || "Morning Market Brief";
    ST.visible = true;
    ST.loading = true;
    ST.playing = false;
    ST.time = 0;
    ST.duration = 0;
    ST._userPaused = false;
    notify();

    // Ensure audio is generated & cached on disk, then stream via seekable /api/chat/tts/cached/{key}
    const res = await fetch("/api/chat/tts", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({text: script, voice, cacheKey: key}),
    });
    if (!res.ok) {
      ST.loading = false;
      notify();
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `TTS HTTP ${res.status}`);
    }
    ST.loading = false;
    attachAudio(`/api/chat/tts/cached/${encodeURIComponent(key)}`, 0, true);
    persist(true);
    notify();
  }

  function seek(delta) {
    if (!audio) return;
    audio.currentTime = Math.max(0, Math.min(isFinite(audio.duration) ? audio.duration : 9999, (audio.currentTime || 0) + delta));
    ST.time = audio.currentTime;
    persist(true);
    notify();
  }

  function seekTo(ratio) {
    if (!audio || !isFinite(audio.duration) || !audio.duration) return;
    audio.currentTime = Math.max(0, Math.min(1, ratio)) * audio.duration;
    ST.time = audio.currentTime;
    persist(true);
    notify();
  }

  function setRate(r) {
    ST.rate = r;
    if (audio) audio.playbackRate = r;
    persist(true);
    notify();
  }

  function toggle() {
    if (!audio) return;
    if (audio.ended) audio.currentTime = 0;
    if (audio.paused) { ST._userPaused = false; audio.play().catch(() => {}); }
    else { ST._userPaused = true; audio.pause(); }
  }

  function close() {
    if (audio) { audio.pause(); audio.src = ""; audio = null; }
    ST.playing = false; ST.loading = false; ST.visible = false; ST.key = null; ST.time = 0; ST.duration = 0;
    sessionStorage.removeItem(STORE_KEY);
    notify();
  }

  $("bpPlay").onclick = toggle;
  $("bpRew").onclick = () => seek(-10);
  $("bpFwd").onclick = () => seek(10);
  $("bpRate").onclick = () => {
    const idx = (SPEEDS.indexOf(ST.rate) + 1) % SPEEDS.length;
    setRate(SPEEDS[idx]);
  };
  $("bpClose").onclick = close;
  $("bpProg").onclick = e => {
    const r = $("bpProg").getBoundingClientRect();
    seekTo((e.clientX - r.left) / r.width);
  };
  addEventListener("pagehide", () => persist(true));
  addEventListener("beforeunload", () => persist(true));

  // Restore seamlessly across page navigations!
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORE_KEY) || "null");
    if (saved && saved.key) {
      ST.key = saved.key;
      ST.title = saved.title || "Morning Market Brief";
      ST.time = Number(saved.time) || 0;
      ST.duration = Number(saved.duration) || 0;
      ST.rate = SPEEDS.includes(saved.rate) ? saved.rate : 1;
      ST.visible = true;
      ST._userPaused = !saved.playing;
      notify();
      attachAudio(`/api/chat/tts/cached/${encodeURIComponent(saved.key)}`, ST.time, Boolean(saved.playing));
    }
  } catch {}

  window.BriefPlayer = {
    start, toggle, seek, seekTo, setRate, close,
    state: () => ({...ST}),
    subscribe: fn => { listeners.add(fn); fn({...ST}); return () => listeners.delete(fn); },
  };
}
