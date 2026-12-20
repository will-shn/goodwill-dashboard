import {initAlerts} from "/lib/alerts.js";
import {initChat} from "/lib/assistant.js";
import {initBriefPlayer} from "/lib/brief.js";
import {initExport} from "/lib/export.js";
import {$, PRIVATE, esc, getJSON, quoteUrl, setPrivate} from "/lib/format.js";
import {entrance, initHoverPrefetch, initPaneTransitions, initQuoteWarm, initSegs} from "/lib/motion.js";
import {initReader} from "/lib/news.js";
import {initCommandPalette} from "/lib/palette.js";
import {initStrip} from "/lib/strip.js";
import {applyTheme, switchTheme} from "/lib/theme.js";

// ---------- ticker search
// A formula (XLY/XLP, CL=F - GC=F, 2*RB=F*42+HO=F*42-3*CL=F) opens as a custom chart on the Quote page. A hyphen
// between letters is part of a symbol (BTC-USD), so subtraction needs spaces; the Quote page does the full parse.
export const looksFormula = s => /[\/*+()]/.test(s) || /\s-|-\s|^-|-\d/.test(s.trim());
export function initSearch() {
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
    box.innerHTML = results.length ? results.map((r, i) => `<a class="sr ${i === active ? "act" : ""}" href="${r.href ? esc(r.href) : quoteUrl(r.symbol)}">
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
      const r = results[active]; location.href = r?.href || quoteUrl(r ? r.symbol : input.value.trim().toUpperCase());
    }
    else if (e.key === "Escape") { input.blur(); close(); }
  });
  input.addEventListener("focus", () => { if (input.value.trim()) render(); });
  document.addEventListener("click", e => { if (!e.target.closest(".search-wrap")) close(); });
  document.addEventListener("keydown", e => {
    if (e.key === "/" && document.activeElement !== input) { e.preventDefault(); input.focus(); }
  });
}

// ---------- header wiring (every page)
export const NAV_CONFIG = [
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
    matchPaths: ["/rates.html", "/curves.html", "/macro.html", "/polymarket.html", "/global.html"],
    groups: [
      {title: "Overview & Tools", items: [
        {label: "Overview — Graphs & Cycle", href: "/rates.html"},
        {label: "Global Macro Atlas", href: "/global.html"},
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
    label: "Fixed Income", href: "/structurer.html",
    matchPaths: ["/structurer.html", "/bonds.html", "/bond.html", "/lab.html", "/credit.html", "/auctions.html", "/sovereigns.html", "/country.html"],
    groups: [
      {title: "Desk & Structuring", items: [
        {label: "Trade Structurer & Blotter", href: "/structurer.html"},
        {label: "Bond & ETF Screener", href: "/bonds.html"},
        {label: "Bond Lab & Strategies", href: "/lab.html"},
        {label: "Curve & Carry Lab", href: "/curves.html"},
      ]},
      {title: "Credit, Supply & Sovereigns", items: [
        {label: "Global Sovereigns & EM", href: "/sovereigns.html"},
        {label: "Credit & Spreads", href: "/credit.html"},
        {label: "Auctions & Supply", href: "/auctions.html"},
        {label: "Funding & Plumbing", href: "/rates.html?view=plumbing"},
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

export function buildNav() {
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

export function syncNav() {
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

export function initWindowControls() {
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
        setTopmost: on => window.top.pywebview.api.set_topmost?.(on),
        toggleTickerBar: () => window.top.pywebview.api.toggle_ticker_bar?.(),
      };
    } catch {}
    if (window.pywebview?.api) return {
      minimize: () => window.pywebview.api.minimize(),
      toggleMaximize: () => window.pywebview.api.toggle_maximize(),
      startDrag: () => window.pywebview.api.start_drag(),
      close: () => window.pywebview.api.close(),
      popOut: (u, k, t) => window.pywebview.api.pop_out?.(u, k, t),
      setTopmost: on => window.pywebview.api.set_topmost?.(on),
      toggleTickerBar: () => window.pywebview.api.toggle_ticker_bar?.(),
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
        `<button type="button" class="win-btn" id="winPin" title="Pin always on top" aria-label="Pin always on top">`
        + `<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9.8 2.2l4 4-1.5 1.5-1-.4-2.6 2.6.5 2-1.2 1.2-2.7-2.7-3.1 3.1-.7-.7 3.1-3.1-2.7-2.7L3.1 5.8l2 .5 2.6-2.6-.4-1z"/></svg></button>`
        + `<button type="button" class="win-btn" id="winMin" title="Minimize" aria-label="Minimize">`
        + `<svg viewBox="0 0 14 14" width="14" height="14"><path d="M2 7h10" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg></button>`
        + `<button type="button" class="win-btn" id="winMax" title="Maximize" aria-label="Maximize">${MAX_SVG}</button>`
        + `<button type="button" class="win-btn close" id="winClose" title="Close" aria-label="Close">`
        + `<svg viewBox="0 0 14 14" width="14" height="14"><path d="M2.5 2.5l9 9M11.5 2.5l-9 9" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/></svg></button>`;
      topBar.appendChild(box);
      const pinBtn = box.querySelector("#winPin");
      const maxBtn = box.querySelector("#winMax");
      const syncMaxIcon = res => {
        const isMax = !!res?.maximized;
        maxBtn.innerHTML = isMax ? RESTORE_SVG : MAX_SVG;
        maxBtn.title = isMax ? "Restore" : "Maximize";
      };
      pinBtn.onclick = () => Promise.resolve(shell.setTopmost?.()).then(res => {
        const on = !!res?.topmost;
        pinBtn.classList.toggle("on", on);
        pinBtn.title = on ? "Pinned on top (click to unpin)" : "Pin always on top";
      }).catch(() => {});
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
  window.toggleTickerBar = () => {
    const sh = getShell();
    if (sh?.toggleTickerBar) return sh.toggleTickerBar();
    window.open("/tickerbar.html", "_blank", "width=780,height=44");
  };
  // Wake-from-sleep auto-refresh: when desktop.py signals WM_POWERBROADCAST resume, refresh stale market data
  window.addEventListener("gw:wake", () => {
    const active = document.activeElement;
    if (active && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return;
    if (document.querySelector(".modal.show, .chat-drawer.show")) return;
    location.reload();
  });
}

export function initHeader() {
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

export function initClock() {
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