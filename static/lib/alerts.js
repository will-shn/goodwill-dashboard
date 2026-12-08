import {$, ago, esc, getJSON, num, pct, quoteUrl} from "/lib/format.js";
import {REDUCED, initSegs} from "/lib/motion.js";

// ---------- local price / level alerts (header bell + modal across every page)
export const ALERTS = {items: [], triggered: 0};
export function initAlerts() {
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
