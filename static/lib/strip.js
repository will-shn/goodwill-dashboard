import {$, cls, esc, getJSON, marketOpen, num, quoteUrl} from "/lib/format.js";
import {REDUCED, riseChildren} from "/lib/motion.js";

// ---------- top bar of indicators (Home + Portfolio): saved on the server, editable in place
export const STRIP = {items: [], draft: null, prev: {}, drag: null};
export const PENCIL = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>';

export function stripChange(s) {
  if (s.price == null || !s.prev) return null;
  return s.kind === "yield" ? (s.price - s.prev) * 100 : (s.price / s.prev - 1) * 100;
}
export function stripValue(s) {
  if (s.price == null) return "—";
  return s.kind === "yield" ? num(s.price, 2) + "%" : num(s.price, s.price < 10 ? 4 : 2);
}
export function renderStrip(anim) {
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
export async function loadStrip(anim) {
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
export function updateStripArrows() {
  const el = $("strip"), w = el.parentNode;
  const l = el.scrollLeft > 4, r = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
  w.classList.toggle("can-l", l); w.classList.toggle("can-r", r);
}

export function stripEditStart() {
  STRIP.draft = STRIP.items.map(s => ({...s}));
  $("stripCtl").classList.add("editing");
  renderStrip();
  $("stripAdd").value = ""; $("stripAdd").focus();
}
export function stripEditEnd() {
  STRIP.draft = null;
  $("stripCtl").classList.remove("editing");
  $("stripResults").hidden = true;
  renderStrip();
}
export async function stripSave() {
  const items = STRIP.draft.map(s => ({symbol: s.symbol, label: s.label.trim() || s.symbol}));
  try {
    const r = await fetch("/api/strip", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({items})});
    if (!r.ok) throw new Error((await r.json()).detail || r.status);
    STRIP.items = (await r.json()).items;
    stripEditEnd();
  } catch (e) { alert("Couldn't save the bar: " + e.message); }
}
export async function stripReset() {
  if (!confirm("Reset the top bar to the default indicators?")) return;
  const r = await fetch("/api/strip", {method: "DELETE"});
  if (r.ok) { STRIP.items = (await r.json()).items; STRIP.draft = STRIP.items.map(s => ({...s})); renderStrip(true); }
}
export const shortName = n => String(n || "").replace(/,?\s+(Inc\.?|Corporation|Corp\.?|Ltd\.?|Limited|plc|S\.A\.|N\.V\.|Holdings?|Group|Company|Co\.|USD|CAD)$/i, "").slice(0, 22);
export async function stripAddSymbol(symbol, name) {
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

export function initStrip() {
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
