import {$} from "/lib/format.js";

/* One-slide tear sheet editor & export on Quote pages */
(() => {
  const sym = () => new URLSearchParams(location.search).get("s") || "";
  const storeKey = s => `gw_tearsheet_${s.toUpperCase()}`;

  function loadLocal(s) {
    try { return JSON.parse(localStorage.getItem(storeKey(s)) || "null"); } catch { return null; }
  }
  function saveLocal(s, bull, bear) {
    try { localStorage.setItem(storeKey(s), JSON.stringify({bull, bear})); } catch {}
  }

  let modal = null;
  function ensureModal() {
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "tsModal";
    modal.className = "ts-modal";
    modal.hidden = true;
    modal.innerHTML = `
      <div class="ts-dialog card">
        <div class="card-h">
          <div><h2 id="tsTitle">One-slide tear sheet</h2><div class="muted" id="tsSub">Editable bull &amp; bear thesis · 16:9 PPTX or PDF</div></div>
          <button class="icon-btn" id="tsClose" aria-label="Close">✕</button>
        </div>
        <div class="ts-cols">
          <div>
            <label class="ts-lbl up">Bull case (one bullet per line)</label>
            <textarea id="tsBull" rows="5" placeholder="Drafting with AI or type your bull points…"></textarea>
          </div>
          <div>
            <label class="ts-lbl down">Bear case (one bullet per line)</label>
            <textarea id="tsBear" rows="5" placeholder="Drafting with AI or type your bear points…"></textarea>
          </div>
        </div>
        <div class="ts-actions">
          <button class="btn" id="tsDraft">Draft with AI</button>
          <span class="muted" id="tsMsg"></span>
          <div style="margin-left:auto;display:flex;gap:8px">
            <button class="btn" id="tsPdf">Export PDF</button>
            <button class="btn primary" id="tsPptx">Export PowerPoint</button>
          </div>
        </div>
      </div>`;
    document.body.appendChild(modal);

    $("tsClose").onclick = () => { modal.hidden = true; };
    modal.addEventListener("click", e => { if (e.target === modal) modal.hidden = true; });
    const persist = () => {
      const s = sym();
      if (!s) return;
      saveLocal(s, linesOf("tsBull"), linesOf("tsBear"));
    };
    $("tsBull").addEventListener("input", persist);
    $("tsBear").addEventListener("input", persist);
    $("tsDraft").onclick = () => draftAI(true);
    $("tsPptx").onclick = () => exportFile("pptx");
    $("tsPdf").onclick = () => exportFile("pdf");
    return modal;
  }

  function linesOf(id) {
    return ($(id)?.value || "").split(/\r?\n/).map(x => x.replace(/^[•\-*]\s*/, "").trim()).filter(Boolean);
  }

  async function draftAI(force = false) {
    const s = sym();
    if (!s) return;
    const msg = $("tsMsg"), btn = $("tsDraft");
    if (!force && (linesOf("tsBull").length || linesOf("tsBear").length)) return;
    btn.disabled = true;
    msg.textContent = "Drafting thesis with Gemini…";
    try {
      const r = await fetch(`/api/tearsheet/${encodeURIComponent(s)}/thesis`, {method: "POST"});
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
      const d = await r.json();
      $("tsBull").value = (d.bull || []).join("\n");
      $("tsBear").value = (d.bear || []).join("\n");
      saveLocal(s, d.bull || [], d.bear || []);
      msg.textContent = "Draft ready — edit as needed.";
    } catch (e) {
      msg.textContent = e.message || "AI draft unavailable — type points manually.";
    } finally {
      btn.disabled = false;
    }
  }

  async function exportFile(fmt) {
    const s = sym();
    if (!s) return;
    const msg = $("tsMsg");
    const bull = linesOf("tsBull"), bear = linesOf("tsBear");
    saveLocal(s, bull, bear);
    msg.textContent = `Building ${fmt.toUpperCase()}…`;
    try {
      const r = await fetch(`/api/tearsheet/${encodeURIComponent(s)}?fmt=${fmt}`, {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({bull, bear}),
      });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || `HTTP ${r.status}`);
      const blob = await r.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${s.toUpperCase()}-tearsheet.${fmt}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      msg.textContent = `Downloaded ${s.toUpperCase()}-tearsheet.${fmt}`;
    } catch (e) {
      msg.textContent = e.message || "Export failed";
    }
  }

  window.openTearSheet = async () => {
    const s = sym();
    if (!s) return;
    const m = ensureModal();
    $("tsTitle").textContent = `${s.toUpperCase()} — One-slide tear sheet`;
    $("tsMsg").textContent = "";
    const saved = loadLocal(s);
    if (saved && (saved.bull?.length || saved.bear?.length)) {
      $("tsBull").value = (saved.bull || []).join("\n");
      $("tsBear").value = (saved.bear || []).join("\n");
    } else {
      $("tsBull").value = "";
      $("tsBear").value = "";
    }
    m.hidden = false;
    if (!saved || (!saved.bull?.length && !saved.bear?.length)) draftAI(false);
  };

  document.addEventListener("DOMContentLoaded", () => {
    $("tsBtn")?.addEventListener("click", () => window.openTearSheet());
  });
})();
