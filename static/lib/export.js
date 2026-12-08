import {$, ICONS, esc} from "/lib/format.js";

// ---------- chart registry: every chart a page draws records its data, so Export can send exactly what's on screen
export const CHARTS = new Map();  // svg id -> {svg, title, sub, kind, x, series: [{name, values, chart}], suffix, dec}
export function chartTitle(svg) {
  if (svg.dataset.title) return svg.dataset.title;
  const box = svg.closest(".modal-card, .card, section, article, a");
  const h = box && box.querySelector("h1, h2, h3");
  return (h && h.textContent.trim()) || document.title;
}
export function registerChart(svg, spec) {
  if (!svg || !svg.id) return;
  CHARTS.set(svg.id, {svg, kind: "line", ...spec, title: spec.title || chartTitle(svg)});
}

// ---------- Export: every chart on the page as Excel data or PowerPoint slides (not on the Options page)
export function exportCharts(only) {
  const base = (only || [...CHARTS.values()]).filter(c => c.svg.isConnected && c.svg.getClientRects().length && c.x && c.x.length)
    .sort((a, b) => a.svg.compareDocumentPosition(b.svg) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1)
    .map(({svg, ...c}) => ({...c, series: c.series.map(s => ({...s, values: s.values.map(v => v == null || !isFinite(v) ? null : +v)}))}));
  if (!only && window.TChart?.exportSpecs) {
    const tc = window.TChart.exportSpecs();
    if (Array.isArray(tc) && tc.length) return [...tc, ...base];
  }
  return base;
}
export function pageName() {
  const sym = new URLSearchParams(location.search).get("s");
  if (location.pathname.includes("quote") && sym) return "Quote " + sym;
  if (location.pathname.includes("curves")) return "Curve analyzer";
  return document.querySelector(".nav a.on")?.textContent.trim() || document.title;
}
export async function runExport(format, btn, only, selected) {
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
export function initExport() {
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
