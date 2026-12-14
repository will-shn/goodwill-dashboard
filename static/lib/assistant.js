import {ALERTS} from "/lib/alerts.js";
import {$, READ_ONLY, esc, getJSON} from "/lib/format.js";
import {REDUCED} from "/lib/motion.js";
import {orbStateFor} from "/lib/orb.js";


// ---------- Embedded AI Assistant slide-over drawer (Ctrl+J / header sparkle button)
export function initChat() {
  if (READ_ONLY) return;  // external shared visitors can't use local API keys
  const themeBtn = $("themeBtn");
  if (!themeBtn) return;

  const btn = document.createElement("button");
  btn.className = "icon-btn";
  btn.id = "chatBtn";
  btn.title = "AI Market Assistant (Ctrl+J)";
  btn.innerHTML = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>`;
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
        const pills = m.tools.map(t => `<span class="chat-tool ${t.status === "running" ? "run" : "done"}">${t.status === "running" ? `<thinking-orb state="${orbStateFor(t.label)}" size="20"></thinking-orb>` : "✓ "}${esc(t.label)}</span>`).join("");
        if (!running && m.content && m.tools.length > 2) {
          toolsHtml = `<details class="chat-tools-d"><summary>✓ Used ${m.tools.length} live data tools</summary><div class="chat-tools">${pills}</div></details>`;
        } else {
          toolsHtml = `<div class="chat-tools">${pills}</div>`;
        }
      }
      const body = m.typing && !m.content ? `<span class="chat-thinking"><thinking-orb state="${m.tools?.some(t => t.status === "running") ? "searching" : "working"}" size="20"></thinking-orb>${m.tools?.some(t => t.status === "running") ? "Looking it up…" : "Thinking…"}</span>` : renderMd(m.content);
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
