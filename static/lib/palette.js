import {$, esc, getJSON, quoteUrl} from "/lib/format.js";

// ---------- Global Command Palette (Ctrl+K / Cmd+K across all pages)
export function initCommandPalette() {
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
    {label: "Trade Structurer & Blotter", sub: "DV01-neutral rates/FX & sovereign spread structuring + paper blotter", href: "/structurer.html"},
    {label: "Bond & ETF Screener", sub: "US Treasuries (CUSIPs) & fixed-income ETFs", href: "/bonds.html"},
    {label: "Credit & Spreads", sub: "IG/HY OAS, distress & sector spread attribution", href: "/credit.html"},
    {label: "Treasury Auctions & Supply", sub: "Auction calendar, bid-to-cover, takedown & maturity wall", href: "/auctions.html"},
    {label: "Bond Lab & Strategies", sub: "Barbell vs Bullet vs Ladder, KRD & horizon calculator", href: "/lab.html"},
    {label: "Global Sovereigns & EM", sub: "DM & EM yields, FX-hedged pickup, IMF WEO & BIS REER", href: "/sovereigns.html"},
    {label: "Funding & Plumbing", sub: "SOFR, RRP, TGA, reserves & MOVE volatility", href: "/rates.html?view=plumbing"},
    {label: "Bond ETFs Screener", sub: "Credit quality & yield screener", href: "/screener.html#bond-etfs"},
    {label: "Options Lab", sub: "Vol surface, earnings IV crush & strategy builder", href: "/options.html"},
    {label: "Fixed Income Overview", sub: "10Y benchmarks, cycle read, yield curves & Fed path", href: "/rates.html"},
    {label: "Global Macro Atlas", sub: "OECD cycle quadrant, regional comps scorecard & country compare", href: "/global.html"},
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
      {id: "ticker-bar", label: "Mini ticker bar", sub: "Toggle floating always-on-top live ticker strip",
       run: () => window.toggleTickerBar?.()},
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
