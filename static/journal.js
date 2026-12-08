import {$, MASK, PRIVATE, ago, cls, esc, getJSON, money, num, onPrivacy, pct, qty, quoteUrl, signed} from "/lib/format.js";
import {S} from "/portfolio.js";

// Portfolio page tabs: Overview (portfolio.js) | Journal | Income & Rebalance. Data from /api/journal and /api/income
// (journal.py, income.py). Suggestions only: nothing here places orders; you trade in Wealthsimple.
(() => {
  const PANES = {overview: "pfOverview", journal: "pfJournal", income: "pfIncome"};
  const J = {data: null, filter: localStorage.getItem("pjFilter") || "all"};
  const I = {data: null, targets: null, account: localStorage.getItem("pjAcct") || ""};
  const pctOf = x => x == null || !isFinite(x) ? "—" : pct(x * 100);
  const pfHoldings = () => (typeof S !== "undefined" && S.portfolio?.holdings) || [];  // portfolio.js state
  const ACCT_COL = ["#5b8ec9", "#30d158", "#ff9f0a", "#bf5af2", "#64d2ff", "#ff453a"];

  // ---------- tabs
  function show(tab) {
    if (!PANES[tab]) tab = "overview";
    for (const [k, id] of Object.entries(PANES)) $(id).hidden = k !== tab;
    $("pfTabs").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
    const want = tab === "overview" ? location.pathname + location.search : "#" + tab;
    if ((location.hash || "") !== (tab === "overview" ? "" : "#" + tab)) history.replaceState(null, "", want);
    if (tab === "journal" && !J.data) loadJournal();
    if (tab === "income" && !I.data) loadIncome();
  }
  $("pfTabs").addEventListener("click", e => { const b = e.target.closest("button[data-tab]"); if (b) show(b.dataset.tab); });
  window.addEventListener("hashchange", () => show((location.hash || "").slice(1) || "overview"));

  // ---------- journal
  async function loadJournal() {
    const box = $("pfJournal");
    if (!J.data) box.innerHTML = `<section class="card"><div class="empty">Pairing your Wealthsimple fills into trades…</div></section>`;
    try { J.data = await getJSON("/api/journal"); renderJournal(); }
    catch (e) { box.innerHTML = `<section class="card error">Couldn't load the journal (${esc(e.message)}).</section>`; }
  }

  function sourceNote(d) {
    if (d.source === "activities") return `Every Wealthsimple buy and sell, synced ${d.asOf ? ago(d.asOf) : ""}. Profit is first-in, first-out per trade; "WS P&L" is Wealthsimple's own (average cost).`;
    return `Showing the fills saved with your current holdings only. <b>Sync Wealthsimple</b> (Overview tab) to load every buy and sell, closed trades and dividends.`;
  }

  function renderJournal() {
    const d = J.data, box = $("pfJournal");
    const trades = d.trades.filter(t => J.filter === "all" || t.status === J.filter);
    const byKey = Object.fromEntries(d.trades.map(t => [t.key, t]));
    const need = d.needsReview.map(k => byKey[k]).filter(Boolean);
    const statRows = d.stats.length ? d.stats.map(s => `<tr${s.tag === "All" ? ' class="comps-sum"' : ""}><td style="text-align:left"><b>${esc(s.tag)}</b></td><td>${s.n}</td>
      <td>${pctOf(s.winRate).replace("+", "")}</td><td class="${cls(s.avgRet)}">${pctOf(s.avgRet)}</td><td>${num(s.avgDays, 0)} d</td><td class="${cls(s.pnl)}">${signed(s.pnl)}</td></tr>`).join("")
      : `<tr><td colspan="6" class="muted" style="text-align:left">No closed trades yet.</td></tr>`;
    const hit = r => !r?.firstHit ? "—" : r.firstHit === "target" ? `<span class="pill up">Target</span>` : r.firstHit === "stop" ? `<span class="pill down">Stop</span>` : `<span class="pill flat">${esc(r.firstHit)}</span>`;
    const row = t => {
      const r = t.review || {}, n = t.note || {}, px = t.status === "open" ? t.last : t.exit;
      return `<tr data-key="${esc(t.key)}" class="pj-row">
        <td><a href="${quoteUrl(t.symbol)}#chart" onclick="event.stopPropagation()"><b>${esc(t.symbol)}</b></a></td>
        <td style="text-align:left">${esc(t.accountName)}</td>
        <td>${t.openDate}</td><td>${t.closeDate || `<span class="pill flat">Open</span>`}</td><td>${t.days}</td>
        <td>${qty(num(t.qty, t.qty % 1 ? 4 : 0))}</td><td>${num(t.entry)}</td><td>${px != null ? num(px) : "—"}</td>
        <td class="${cls(t.pnl)}">${signed(t.pnl)}</td><td class="${cls(t.ret)}">${pctOf(t.ret)}</td>
        <td>${n.tag ? `<span class="pj-tag">${esc(n.tag)}</span>` : `<span class="muted">—</span>`}</td>
        <td class="${cls(r.since1w)}">${pctOf(r.since1w)}</td><td class="${cls(r.since1m)}">${pctOf(r.since1m)}</td><td class="${cls(r.since3m)}">${pctOf(r.since3m)}</td>
        <td>${hit(r)}</td><td>${r.leftOnTable != null ? pctOf(r.leftOnTable).replace("+", "") : "—"}</td>
        <td class="${cls(t.wsPnl)}">${t.wsPnl != null ? signed(t.wsPnl) : "—"}</td></tr>`;
    };
    box.innerHTML = `<section class="card">
      <div class="card-h top-align"><div><h2>Trade journal</h2><div class="muted">${sourceNote(d)}</div></div></div>
      ${d.unmatched.length ? `<div class="muted pj-warn">${d.unmatched.length} sell${d.unmatched.length > 1 ? "s" : ""} had no earlier buy in the history Wealthsimple returned (positions bought before it starts); those shares are left out.</div>` : ""}
      <div class="pj-cols">
        <div><h3 class="pj-h">Which setups win</h3>
          <div class="pf-tbl-wrap"><table class="pf-tbl"><thead><tr><th style="text-align:left">Tag</th><th>Trades</th><th>Win rate</th><th>Avg return</th><th>Avg hold</th><th>P&amp;L</th></tr></thead><tbody>${statRows}</tbody></table></div></div>
        <div><h3 class="pj-h">Needs review <span class="muted">(closed, no outcome note)</span></h3>
          <div class="pj-need">${need.length ? need.slice(0, 24).map(t => `<button class="btn-sm" data-key="${esc(t.key)}">${esc(t.symbol)} · ${t.closeDate} · <span class="${cls(t.ret)}">${pctOf(t.ret)}</span></button>`).join("") : `<span class="muted">All caught up.</span>`}</div></div>
      </div>
    </section>
    <section class="card" style="margin-top:16px">
      <div class="card-h"><h2>Trades <span class="muted">(${trades.length})</span></h2>
        <div class="seg" id="pjFilter"><button data-f="all">All</button><button data-f="open">Open</button><button data-f="closed">Closed</button></div></div>
      <div class="pf-tbl-wrap"><table class="pf-tbl pj-tbl">
        <thead><tr><th>Symbol</th><th style="text-align:left">Account</th><th>Opened</th><th>Closed</th><th>Days</th><th>Qty</th><th>Entry</th><th>Exit / last</th><th>P&amp;L</th><th>Return</th><th>Tag</th>
          <th title="Price change after you sold: positive means it kept rising">1W after</th><th>1M after</th><th>3M after</th><th title="Which of your target / stop the price touched first while the trade was open">First hit</th><th title="Best high within 3 months after the exit vs your exit price">Left on table</th><th title="Wealthsimple's realized P&L (average cost)">WS P&amp;L</th></tr></thead>
        <tbody>${trades.map(row).join("") || `<tr><td colspan="17" class="muted">No trades.</td></tr>`}</tbody></table></div>
      <div class="muted pj-foot">Click a trade to write its thesis, target, stop, tag and what happened. Prices are in each security's own currency.</div>
    </section>`;
    box.querySelectorAll("#pjFilter button").forEach(b => { b.classList.toggle("on", b.dataset.f === J.filter); b.onclick = () => { J.filter = b.dataset.f; localStorage.setItem("pjFilter", J.filter); renderJournal(); }; });
    box.querySelectorAll("[data-key]").forEach(el => el.addEventListener("click", () => openNote(byKey[el.dataset.key])));
    const want = new URLSearchParams(location.search).get("trade");
    if (want && !J.opened) { J.opened = true; const t = d.trades.find(x => x.id === want); if (t) openNote(t); }
  }

  function noteModal() {
    let m = $("pjModal");
    if (m) return m;
    m = document.createElement("div");
    m.className = "modal-bg"; m.id = "pjModal"; m.hidden = true;
    m.innerHTML = `<div class="modal-card pj-modal"><div class="card-h"><h2 id="pjTitle">Trade notes</h2><button class="icon-btn" id="pjClose" type="button">✕</button></div>
      <div class="muted" id="pjSub"></div>
      <form id="pjForm" class="pj-form">
        <label class="pj-wide">Thesis <textarea class="in-sm" id="pjThesis" rows="3" placeholder="Why I bought"></textarea></label>
        <label>Target <input class="in-sm" id="pjTarget" type="number" step="any" placeholder="Price"></label>
        <label>Stop <input class="in-sm" id="pjStop" type="number" step="any" placeholder="Price"></label>
        <label>Tag <select class="in-sm" id="pjTag"></select></label>
        <label>New tag <span class="pj-inline"><input class="in-sm" id="pjNewTag" placeholder="e.g. Breakout"><button class="btn-sm" type="button" id="pjAddTag">Add</button></span></label>
        <label class="pj-wide">Outcome <textarea class="in-sm" id="pjOutcome" rows="3" placeholder="Was the thesis right? Did I exit well?"></textarea></label>
        <div class="lot-actions pj-wide"><span class="muted" id="pjMsg"></span><button type="submit" class="btn-sm primary">Save notes</button></div>
      </form></div>`;
    document.body.append(m);
    const close = () => { m.hidden = true; };
    m.addEventListener("click", e => { if (e.target === m) close(); });
    $("pjClose").onclick = close;
    document.addEventListener("keydown", e => { if (e.key === "Escape" && !m.hidden) close(); });
    $("pjAddTag").onclick = async () => {
      const tag = $("pjNewTag").value.trim();
      if (!tag) return;
      const r = await fetch("/api/journal/tags", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({tag})});
      if (r.ok) { J.data.tags = (await r.json()).tags; fillTags(tag); $("pjNewTag").value = ""; }
    };
    return m;
  }
  function fillTags(sel) {
    $("pjTag").innerHTML = `<option value="">—</option>` + J.data.tags.map(t => `<option${t === sel ? " selected" : ""}>${esc(t)}</option>`).join("");
  }
  function openNote(t) {
    if (!t) return;
    const m = noteModal(), n = t.note || {};
    $("pjTitle").textContent = `${t.symbol} · ${t.status === "open" ? "open since" : "opened"} ${t.openDate}`;
    $("pjSub").textContent = `${t.accountName} · ${num(t.qty, t.qty % 1 ? 4 : 0)} @ ${num(t.entry)}${t.closeDate ? ` → ${num(t.exit)} on ${t.closeDate} (${pctOf(t.ret)})` : ""}. Notes are shared by every part of this trade.`;
    $("pjThesis").value = n.thesis || ""; $("pjTarget").value = n.target ?? ""; $("pjStop").value = n.stop ?? "";
    $("pjOutcome").value = n.outcome || ""; fillTags(n.tag || ""); $("pjMsg").textContent = "";
    $("pjForm").onsubmit = async e => {
      e.preventDefault();
      const body = {thesis: $("pjThesis").value.trim(), outcome: $("pjOutcome").value.trim(), tag: $("pjTag").value,
        target: $("pjTarget").value === "" ? null : +$("pjTarget").value, stop: $("pjStop").value === "" ? null : +$("pjStop").value};
      const r = await fetch(`/api/journal/notes/${encodeURIComponent(t.id)}`, {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
      if (!r.ok) { $("pjMsg").textContent = "Couldn't save."; return; }
      m.hidden = true; J.data = null; loadJournal();
    };
    m.hidden = false;
    setTimeout(() => $("pjThesis").focus(), 30);
  }

  // ---------- income & rebalance
  async function loadIncome() {
    const box = $("pfIncome");
    if (!I.data) box.innerHTML = `<section class="card"><div class="empty">Projecting dividends…</div></section>`;
    try {
      [I.data, I.targets] = await Promise.all([getJSON("/api/income"), getJSON("/api/income/targets")]);
      renderIncome();
    } catch (e) { box.innerHTML = `<section class="card error">Couldn't load income (${esc(e.message)}).</section>`; }
  }

  function accounts() {
    const hs = pfHoldings();
    const names = [...new Set((I.data.projection.rows || []).map(r => r.account).concat(hs.map(h => h.account)).filter(Boolean))];
    return names;
  }

  function renderIncome() {
    const d = I.data, p = d.projection, box = $("pfIncome");
    const accts = accounts(), colOf = a => ACCT_COL[accts.indexOf(a) % ACCT_COL.length];
    const max = Math.max(1e-9, ...p.months.map(m => m.total));
    const yr = new Date(); yr.setFullYear(yr.getFullYear() - 1);
    const rec12 = d.received.filter(r => r.date >= yr.toISOString().slice(0, 10)).reduce((s, r) => s + r.net * (r.currency === "USD" ? d.fx : 1), 0);
    const cost = p.rows.reduce((s, r) => s + (r.annualGross != null ? (r.annualGross / (r.yieldOnCost || Infinity)) * (r.currency === "USD" ? d.fx : 1) : 0), 0);
    const gross = p.rows.reduce((s, r) => s + (r.annualGross || 0) * (r.currency === "USD" ? d.fx : 1), 0);
    const kindTxt = a => { const k = d.kinds?.[a]; return k ? ` <span class="muted">(${esc(k === "NONREG" ? "non-reg" : k)})</span>` : ""; };
    const next = d.upcoming[0];
    box.innerHTML = `<section class="card">
      <div class="card-h top-align"><div><h2>Dividend income</h2><div class="muted">Next 12 months from what you hold now: shares × latest regular dividend × payments a year, after US withholding (15% on US-listed stocks in a TFSA, FHSA or non-registered account; none in an RRSP). In CAD at ${num(d.fx, 4)} USD/CAD.${d.synced ? "" : " Sync Wealthsimple to add received dividends, declared dates and account types."}</div></div></div>
      <div class="pf-tiles">
        <div class="pf-t"><span>Next 12 months (net)</span><b>${money(p.total)}</b><small>${money(p.total / 12)} a month on average</small></div>
        <div class="pf-t"><span>Received, last 12 months</span><b>${d.synced ? money(rec12) : "—"}</b><small>${d.synced ? `${d.received.length} payments on record` : "after a sync"}</small></div>
        <div class="pf-t"><span>Yield on cost</span><b>${cost > 0 ? num(gross / cost * 100) + "%" : "—"}</b><small>gross, dividend payers only</small></div>
        <div class="pf-t"><span>Next payment</span><b>${next ? esc(next.symbol) : "—"}</b><small>${next ? `ex ${next.ex}${next.declared && next.pay ? ` · paid ${next.pay}` : ""}${next.declared ? " · declared" : " · estimated"}` : ""}</small></div>
      </div>
      <div class="pj-bars">${p.months.map(m => `<div class="pj-bar" title="${m.month}: ${PRIVATE ? MASK : "$" + num(m.total)}">
        <div class="pj-stack" style="height:${(m.total / max * 100).toFixed(1)}%">${Object.entries(m.byAccount).map(([a, v]) => `<i style="flex:${v};background:${colOf(a)}"></i>`).join("")}</div>
        <span>${new Date(m.month + "-15").toLocaleString("en-CA", {month: "short"})}</span><b>${m.total ? (PRIVATE ? MASK : "$" + num(m.total, 0)) : ""}</b></div>`).join("")}</div>
      <div class="lg">${accts.map(a => `<span><i style="background:${colOf(a)}"></i>${esc(a)}</span>`).join("")}</div>
    </section>
    <div class="pf-row pj-two">
      <section class="card"><div class="card-h"><h2>Upcoming</h2></div>
        <div class="pf-tbl-wrap"><table class="pf-tbl"><thead><tr><th>Symbol</th><th style="text-align:left">Account</th><th>Ex-date</th><th>Paid</th><th>Est. net</th><th></th></tr></thead><tbody>
        ${d.upcoming.slice(0, 20).map(u => `<tr><td><a href="${quoteUrl(u.symbol)}"><b>${esc(u.symbol)}</b></a></td><td style="text-align:left">${esc(u.account)}</td><td>${u.ex || "—"}</td><td>${u.declared && u.pay ? u.pay : "—"}</td><td>${u.net != null ? money(u.net) + " " + esc(u.currency) : "—"}</td><td>${u.declared ? `<span class="pill up">Declared</span>` : `<span class="pill flat">Estimate</span>`}</td></tr>`).join("") || `<tr><td colspan="6" class="muted">No dividend payers held.</td></tr>`}
        </tbody></table></div></section>
      <section class="card"><div class="card-h"><h2>Received</h2></div>
        <div class="pf-tbl-wrap"><table class="pf-tbl"><thead><tr><th>Date</th><th>Symbol</th><th style="text-align:left">Account</th><th>Net</th><th>Withheld</th></tr></thead><tbody>
        ${d.received.slice(0, 20).map(r => `<tr><td>${r.date}</td><td><b>${esc(r.symbol || "")}</b></td><td style="text-align:left">${esc(r.account)}</td><td>${money(r.net)} ${esc(r.currency || "")}</td><td>${r.withholding ? money(r.withholding) : "—"}</td></tr>`).join("") || `<tr><td colspan="5" class="muted">${d.synced ? "No dividends received yet." : "Sync Wealthsimple to see dividends received."}</td></tr>`}
        </tbody></table></div></section>
    </div>
    <section class="card" style="margin-top:16px"><div class="card-h"><h2>By holding</h2></div>
      <div class="pf-tbl-wrap"><table class="pf-tbl"><thead><tr><th>Symbol</th><th style="text-align:left">Account</th><th>Shares</th><th>Per payment</th><th>A year</th><th>Withholding</th><th>Next 12m net</th><th>Yield on cost</th></tr></thead><tbody>
      ${p.rows.map(r => `<tr><td><a href="${quoteUrl(r.symbol)}"><b>${esc(r.symbol)}</b></a></td><td style="text-align:left">${esc(r.account)}${kindTxt(r.account)}</td><td>${qty(num(r.quantity, r.quantity % 1 ? 4 : 0))}</td>
        <td>${r.perShare != null ? num(r.perShare, 4) + " " + esc(r.currency) : "—"}</td><td>${r.perShare != null ? r.freq : "—"}</td><td>${r.withholding ? (r.withholding * 100).toFixed(0) + "%" : "0%"}</td>
        <td>${r.next12Cad ? money(r.next12Cad) : "—"}</td><td>${r.yieldOnCost != null ? num(r.yieldOnCost * 100) + "%" : "—"}</td></tr>`).join("")}
      </tbody></table></div></section>
    <section class="card" style="margin-top:16px" id="pjReb">
      <div class="card-h top-align"><div><h2>Rebalance with a deposit</h2><div class="muted">Buy-only: fills the most underweight targets first and never sells. Fractional where Wealthsimple allows it, whole shares otherwise. Suggestions only — you place the orders in Wealthsimple.</div></div>
        <div class="pf-sim-ctrls"><select class="in-sm" id="pjAcct">${accts.map(a => `<option${a === I.account ? " selected" : ""}>${esc(a)}</option>`).join("")}</select></div></div>
      <div class="pj-reb"><div><h3 class="pj-h">Target weights</h3><div id="pjTargets"></div>
          <div class="pj-inline" style="margin-top:8px"><input class="in-sm" id="pjAddSym" placeholder="Add symbol (e.g. VFV.TO)"><button class="btn-sm" id="pjAddBtn">Add</button><button class="btn-sm" id="pjFromNow">Use current weights</button><button class="btn-sm primary" id="pjSaveT">Save targets</button></div>
          <div class="muted" id="pjTMsg"></div></div>
        <div><h3 class="pj-h">Plan a deposit</h3>
          <form class="pj-inline" id="pjPlanForm"><input class="in-sm" id="pjDep" type="number" min="1" step="any" placeholder="Deposit (CAD)" style="width:150px"><button class="btn-sm primary" type="submit">Plan buys</button></form>
          <div id="pjPlan"></div></div></div>
    </section>`;
    if (!I.account || !accts.includes(I.account)) I.account = accts[0] || "";
    $("pjAcct").value = I.account;
    $("pjAcct").onchange = () => { I.account = $("pjAcct").value; localStorage.setItem("pjAcct", I.account); renderTargets(); $("pjPlan").innerHTML = ""; };
    $("pjAddBtn").onclick = () => { const s = $("pjAddSym").value.trim().toUpperCase(); if (s) { draft()[s] = draft()[s] || 0; $("pjAddSym").value = ""; renderTargets(); } };
    $("pjFromNow").onclick = () => { I.draft = currentWeights(); renderTargets(); };
    $("pjSaveT").onclick = saveTargets;
    $("pjPlanForm").onsubmit = e => { e.preventDefault(); planBuys(); };
    I.draft = null;
    renderTargets();
  }

  function currentWeights() {
    const rows = I.data.projection.rows.filter(r => r.account === I.account);
    const hs = pfHoldings().filter(h => h.account === I.account);
    const val = s => hs.filter(x => x.symbol === s).reduce((t, h) => t + (h.valueCad || 0), 0);
    const tot = rows.reduce((t, r) => t + val(r.symbol), 0);
    return Object.fromEntries(rows.map(r => [r.symbol, tot > 0 ? +(val(r.symbol) / tot * 100).toFixed(1) : +(100 / rows.length).toFixed(1)]));
  }
  function draft() { if (!I.draft) I.draft = {...(I.targets?.[I.account] || {})}; return I.draft; }
  function renderTargets() {
    const t = draft(), syms = Object.keys(t), sum = syms.reduce((s, k) => s + (+t[k] || 0), 0);
    $("pjTargets").innerHTML = syms.length ? `<table class="pf-tbl"><thead><tr><th>Symbol</th><th>Target %</th><th></th></tr></thead><tbody>
      ${syms.map(s => `<tr><td><b>${esc(s)}</b></td><td><input class="in-sm pj-w" data-s="${esc(s)}" type="number" min="0" step="0.1" value="${t[s]}"></td><td><button class="icon-btn" data-rm="${esc(s)}" title="Remove">✕</button></td></tr>`).join("")}
      <tr class="comps-sum"><td>Total</td><td><b class="${Math.abs(sum - 100) < 0.05 ? "" : "down"}">${num(sum, 1)}%</b></td><td></td></tr></tbody></table>`
      : `<div class="muted">No targets for ${esc(I.account)} yet. Add symbols, or start from your current weights.</div>`;
    $("pjTargets").querySelectorAll(".pj-w").forEach(i => i.oninput = () => { t[i.dataset.s] = +i.value || 0; });
    $("pjTargets").querySelectorAll("[data-rm]").forEach(b => b.onclick = () => { delete t[b.dataset.rm]; renderTargets(); });
  }
  async function saveTargets() {
    const r = await fetch("/api/income/targets", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({account: I.account, targets: draft()})});
    $("pjTMsg").textContent = r.ok ? "Saved. Weights are scaled to 100% when planning." : "Couldn't save.";
    if (r.ok) { I.targets = await r.json(); I.draft = null; renderTargets(); }
  }
  async function planBuys() {
    const dep = +$("pjDep").value, out = $("pjPlan");
    if (!(dep > 0)) return;
    out.innerHTML = `<div class="muted">Planning…</div>`;
    try {
      const r = await fetch("/api/income/plan", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({account: I.account, deposit: dep})});
      const p = await r.json();
      if (!r.ok) throw new Error(p.detail || r.statusText);
      if (p.error) { out.innerHTML = `<div class="muted">${esc(p.error)}</div>`; return; }
      out.innerHTML = `<table class="pf-tbl"><thead><tr><th>Buy</th><th>Shares</th><th>Price</th><th>Cost (CAD)</th><th>Weight now → after</th><th>Target</th></tr></thead><tbody>
        ${p.buys.map(b => `<tr><td><b>${esc(b.symbol)}</b></td><td>${num(b.qty, b.fractional ? 4 : 0)}${b.fractional ? "" : ` <span class="muted">whole</span>`}</td><td>${num(b.price)} ${esc(b.currency)}</td><td>${money(b.costCad)}</td><td>${num(b.weightBefore, 1)}% → ${num(b.weightAfter, 1)}%</td><td>${num(b.target, 1)}%</td></tr>`).join("") || `<tr><td colspan="6" class="muted">Nothing to buy: every target is already at or above its weight.</td></tr>`}
        <tr class="comps-sum"><td>Spent</td><td></td><td></td><td><b>${money(p.spent)}</b></td><td colspan="2">Cash left: ${money(p.leftover)}</td></tr></tbody></table>
        ${p.notes.map(n => `<div class="muted pj-foot">${esc(n)}</div>`).join("")}`;
    } catch (e) { out.innerHTML = `<div class="card error">${esc(e.message)}</div>`; }
  }

  onPrivacy(() => { if (J.data && !$("pfJournal").hidden) renderJournal(); if (I.data && !$("pfIncome").hidden) renderIncome(); });
  show((location.hash || "").slice(1) || "overview");
})();
