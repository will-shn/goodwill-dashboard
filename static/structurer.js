import {registerChart} from "/lib/export.js";
import {$, esc, getJSON} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {drawIn, riseChildren, tweenNumber} from "/lib/motion.js";

const DEFAULT_PRESETS = [
  {
    id: "us_ca_2s10s_box", name: "US–CA 2s10s Box", structure_type: "box",
    legs: [{curve: "CA", tenor: "10Y", side: 1}, {curve: "CA", tenor: "2Y", side: -1}, {curve: "US", tenor: "10Y", side: -1}, {curve: "US", tenor: "2Y", side: 1}],
  },
  {
    id: "us_ca_10y_spread", name: "US–CA 10Y Spread", structure_type: "spread",
    legs: [{curve: "CA", tenor: "10Y", side: 1}, {curve: "US", tenor: "10Y", side: -1}],
  },
  {
    id: "us_ca_2y_spread", name: "US–CA 2Y Spread", structure_type: "spread",
    legs: [{curve: "CA", tenor: "2Y", side: 1}, {curve: "US", tenor: "2Y", side: -1}],
  },
  {
    id: "us_2s5s10s_fly", name: "US 2s5s10s Butterfly", structure_type: "butterfly",
    legs: [{curve: "US", tenor: "2Y", side: -1}, {curve: "US", tenor: "5Y", side: 1}, {curve: "US", tenor: "10Y", side: -1}],
  },
  {
    id: "ca_2s10s_steepener", name: "CA 2s10s Steepener", structure_type: "spread",
    legs: [{curve: "CA", tenor: "2Y", side: 1}, {curve: "CA", tenor: "10Y", side: -1}],
  },
  {
    id: "us_2s10s_steepener", name: "US 2s10s Steepener", structure_type: "spread",
    legs: [{curve: "US", tenor: "2Y", side: 1}, {curve: "US", tenor: "10Y", side: -1}],
  },
];

const state = {
  tab: "rates",
  activePreset: "us_ca_2s10s_box",
  universe: null,
  legs: DEFAULT_PRESETS[0].legs.map(l => ({...l})),
  lastRatesResult: null,
  lastBondResult: null,
  bondSource: "manual",
  bondIdentifier: null,
  ideas: [],
  ideaFilter: "all",
  activeIdeaId: null,
  activeIdeaTitle: "",
};

const fmtUsd = v => {
  if (v == null || !Number.isFinite(+v)) return "—";
  const n = +v;
  return `${n < 0 ? "−" : ""}$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
};
const fmtSignedUsd = v => v == null || !Number.isFinite(+v) ? "—" : `${+v > 0 ? "+" : ""}${fmtUsd(v)}`;
const fmtBp = (v, d = 1) => v == null || !Number.isFinite(+v) ? "—" : `${+v > 0 ? "+" : ""}${(+v).toFixed(d)} bp`;
const fmtBpPlain = (v, d = 1) => v == null || !Number.isFinite(+v) ? "—" : `${(+v).toFixed(d)} bp`;
const fmtZ = v => v == null || !Number.isFinite(+v) ? "—" : `${(+v).toFixed(2)}σ`;
const clsVal = v => (+v > 0 ? "up" : +v < 0 ? "down" : "");

// ---------- Subtle Toast
let toastTimer = null;
function showToast(msg) {
  let el = document.querySelector(".st-toast");
  if (!el) {
    el = document.createElement("div");
    el.className = "st-toast";
    document.body.appendChild(el);
  }
  el.textContent = msg;
  clearTimeout(toastTimer);
  requestAnimationFrame(() => el.classList.add("show"));
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

// ---------- Custom Design-Engineered Select (.gw-sel)
const CHEV_SVG = `<svg class="gw-sel-chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg>`;
const CHK_SVG = `<svg class="gw-sel-chk" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>`;

function closeAllSelects(except = null) {
  document.querySelectorAll(".gw-sel.open").forEach(w => {
    if (w === except) return;
    w.classList.remove("open");
    w.querySelector(".gw-sel-btn")?.setAttribute("aria-expanded", "false");
    const m = w.querySelector(".gw-sel-menu");
    if (m) setTimeout(() => { if (!w.classList.contains("open")) m.hidden = true; }, 160);
  });
}

function dotHtml(optVal, dotFn) {
  const cls = dotFn ? dotFn(optVal) : "";
  return cls ? `<span class="gw-sel-dot ${cls}"></span>` : "";
}

function syncSelect(sel) {
  if (!sel?._gwWrap) return;
  const wrap = sel._gwWrap;
  const btnLbl = wrap.querySelector(".gw-sel-lbl");
  const menu = wrap.querySelector(".gw-sel-menu");
  const dotFn = sel._gwDotFn;
  const curOpt = sel.options[sel.selectedIndex] || sel.options[0];
  if (btnLbl) {
    btnLbl.innerHTML = curOpt ? `${dotHtml(curOpt.value, dotFn)}<span>${esc(curOpt.textContent)}</span>` : "—";
  }
  const q = (wrap.querySelector(".gw-sel-search")?.value || "").trim().toLowerCase();
  const listEl = wrap.querySelector(".gw-sel-list");
  if (listEl) {
    const opts = [...sel.options].filter(o => !q || o.textContent.toLowerCase().includes(q) || o.value.toLowerCase().includes(q));
    listEl.innerHTML = opts.length ? opts.map(o => {
      const isSel = o.value === sel.value;
      return `<button type="button" class="gw-sel-opt ${isSel ? "sel" : ""}" role="option" aria-selected="${isSel}" data-val="${esc(o.value)}">
        <span class="gw-sel-opt-l">${dotHtml(o.value, dotFn)}<span>${esc(o.textContent)}</span></span>
        ${isSel ? CHK_SVG : ""}
      </button>`;
    }).join("") : `<div class="gw-sel-empty">No matches</div>`;
    listEl.querySelectorAll(".gw-sel-opt").forEach(b => {
      b.addEventListener("click", () => {
        const val = b.dataset.val;
        const changed = sel.value !== val;
        sel.value = val;
        syncSelect(sel);
        closeAllSelects();
        if (changed) sel.dispatchEvent(new Event("change", {bubbles: true}));
      });
    });
  }
  if (menu && wrap.classList.contains("open")) {
    const sr = wrap.querySelector(".gw-sel-search");
    if (sr && sel.options.length > 10) sr.hidden = false;
  }
}

function enhanceSelect(sel, {searchable = false, dotFn = null, fullWidth = false} = {}) {
  if (!sel || sel._gwWrap) return;
  const wrap = document.createElement("div");
  wrap.className = "gw-sel";
  if (fullWidth) wrap.style.width = "100%";
  sel.parentNode.insertBefore(wrap, sel);
  wrap.appendChild(sel);
  sel.classList.add("gw-sel-native");
  sel.tabIndex = -1;
  sel.setAttribute("aria-hidden", "true");
  sel._gwWrap = wrap;
  sel._gwDotFn = dotFn;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "gw-sel-btn";
  btn.setAttribute("role", "combobox");
  btn.setAttribute("aria-haspopup", "listbox");
  btn.setAttribute("aria-expanded", "false");
  btn.innerHTML = `<span class="gw-sel-lbl"></span>${CHEV_SVG}`;

  const menu = document.createElement("div");
  menu.className = "gw-sel-menu";
  menu.setAttribute("role", "listbox");
  menu.hidden = true;
  if (searchable) {
    const sr = document.createElement("input");
    sr.type = "text";
    sr.className = "gw-sel-search";
    sr.placeholder = "Filter…";
    sr.addEventListener("input", () => syncSelect(sel));
    sr.addEventListener("keydown", e => {
      if (e.key === "Escape") { closeAllSelects(); btn.focus(); }
    });
    menu.appendChild(sr);
  }
  const listEl = document.createElement("div");
  listEl.className = "gw-sel-list";
  menu.appendChild(listEl);

  wrap.appendChild(btn);
  wrap.appendChild(menu);

  const openMenu = () => {
    const isOpen = wrap.classList.contains("open");
    closeAllSelects(wrap);
    if (isOpen) { closeAllSelects(); return; }
    syncSelect(sel);
    menu.hidden = false;
    const rect = btn.getBoundingClientRect();
    wrap.classList.toggle("flip", window.innerHeight - rect.bottom < 250 && rect.top > 250);
    requestAnimationFrame(() => {
      wrap.classList.add("open");
      btn.setAttribute("aria-expanded", "true");
      wrap.querySelector(".gw-sel-search")?.focus();
    });
  };

  btn.addEventListener("click", openMenu);
  btn.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!wrap.classList.contains("open")) openMenu();
      else {
        const items = [...menu.querySelectorAll(".gw-sel-opt")];
        if (!items.length) return;
        const cur = items.findIndex(x => x.classList.contains("hi") || x.classList.contains("sel"));
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          items.forEach(x => x.classList.remove("hi"));
          const next = (cur + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next].classList.add("hi");
          items[next].scrollIntoView({block: "nearest"});
        } else if (e.key === "Enter" && cur >= 0) {
          items[cur].click();
        }
      }
    } else if (e.key === "Escape") {
      closeAllSelects();
    }
  });
  sel.addEventListener("change", () => syncSelect(sel));
  syncSelect(sel);
}

document.addEventListener("click", e => {
  if (!(e.target instanceof Element) || !e.target.closest(".gw-sel")) closeAllSelects();
});
document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeAllSelects();
});

// ---------- Error & HTTP helpers
function showError(msg) {
  const el = $("stError");
  if (!el) return;
  if (!msg) { el.hidden = true; el.textContent = ""; return; }
  el.hidden = false;
  el.textContent = msg;
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { const j = await res.json(); if (j.detail) msg = j.detail; } catch {}
    if (res.status === 404 && url.startsWith("/api/structurer/")) {
      showError("The Trade Structurer backend routes aren't loaded yet on this running server. Restart GoodWill (restart.ps1) and reload this page.");
    }
    throw new Error(msg);
  }
  return res.json();
}

function setActiveIdea(id, title) {
  state.activeIdeaId = id || null;
  state.activeIdeaTitle = title || "";
  const pill = $("stActiveIdea");
  if (pill) {
    pill.hidden = !state.activeIdeaId;
    $("stActiveIdeaLbl").textContent = state.activeIdeaTitle;
  }
  $("stSaveIdeaBtn").textContent = state.activeIdeaId ? "Update idea" : "Save idea";
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll("#stTabs button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
  $("pane-rates").hidden = tab !== "rates";
  $("pane-bond").hidden = tab !== "bond";
  $("pane-ideas").hidden = tab !== "ideas";
  $("pane-blotter").hidden = tab !== "blotter";
  if (tab === "ideas") loadIdeas();
  if (tab === "blotter") loadBlotter();
}

function renderPresets() {
  const box = $("stPresets");
  const presets = state.universe?.presets || DEFAULT_PRESETS;
  box.innerHTML = presets.map(p =>
    `<button class="${p.id === state.activePreset ? "on" : ""}" type="button" data-preset="${esc(p.id)}">${esc(p.name)}</button>`
  ).join("");
  box.querySelectorAll("button").forEach(btn => {
    btn.addEventListener("click", () => {
      const p = presets.find(x => x.id === btn.dataset.preset);
      if (!p) return;
      state.activePreset = p.id;
      $("rType").value = p.structure_type;
      syncSelect($("rType"));
      state.legs = p.legs.map(l => ({...l}));
      renderPresets();
      renderLegsEditor();
      priceRates();
    });
  });
}

function renderLegsEditor() {
  const wrap = $("rLegsList");
  const curves = state.universe?.curves || [
    {code: "US", tenors: ["1M", "3M", "6M", "1Y", "2Y", "3Y", "5Y", "7Y", "10Y", "20Y", "30Y"]},
    {code: "CA", tenors: ["2Y", "3Y", "5Y", "7Y", "10Y", "Long"]},
  ];
  wrap.innerHTML = state.legs.map((l, i) => {
    const cObj = curves.find(c => c.code === l.curve) || curves[0];
    const cOpts = curves.map(c => `<option value="${esc(c.code)}" ${c.code === l.curve ? "selected" : ""}>${esc(c.code)}</option>`).join("");
    const tOpts = cObj.tenors.map(t => `<option value="${esc(t)}" ${t === l.tenor ? "selected" : ""}>${esc(t)}</option>`).join("");
    return `<div class="st-leg-row" data-i="${i}">
      <span class="muted st-leg-lbl">Leg ${i + 1}</span>
      <select class="gl-select leg-curve">${cOpts}</select>
      <select class="gl-select leg-tenor">${tOpts}</select>
      <select class="gl-select leg-side">
        <option value="1" ${l.side > 0 ? "selected" : ""}>Long / Receive (+)</option>
        <option value="-1" ${l.side < 0 ? "selected" : ""}>Short / Pay (−)</option>
      </select>
      <button class="icon-btn leg-del" type="button" title="Remove leg" aria-label="Remove leg">×</button>
    </div>`;
  }).join("");

  wrap.querySelectorAll(".st-leg-row").forEach(row => {
    const i = +row.dataset.i;
    const cSel = row.querySelector(".leg-curve");
    const tSel = row.querySelector(".leg-tenor");
    const sSel = row.querySelector(".leg-side");
    enhanceSelect(cSel);
    enhanceSelect(tSel);
    enhanceSelect(sSel, {dotFn: v => (+v > 0 ? "up" : "down")});
    cSel.addEventListener("change", e => {
      state.legs[i].curve = e.target.value;
      state.activePreset = "";
      renderPresets();
      renderLegsEditor();
    });
    tSel.addEventListener("change", e => {
      state.legs[i].tenor = e.target.value;
      state.activePreset = "";
      renderPresets();
    });
    sSel.addEventListener("change", e => {
      state.legs[i].side = +e.target.value;
      state.activePreset = "";
      renderPresets();
    });
    row.querySelector(".leg-del").addEventListener("click", () => {
      if (state.legs.length > 1) {
        state.legs.splice(i, 1);
        state.activePreset = "";
        renderPresets();
        renderLegsEditor();
      }
    });
  });
}

function drawSpreadChart(dates, values, mean, std, key) {
  const svg = $("rHistSvg"), tip = $("rHistTip");
  if (!svg || !dates?.length || !values?.length) {
    if (svg) svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="12">No historical data</text>`;
    return;
  }
  const W = svg.clientWidth || 520, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 14, b: 26, l: 44};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const lo = Math.min(...values, mean - std * 1.3);
  const hi = Math.max(...values, mean + std * 1.3);
  const span = Math.max(1, hi - lo);
  const x = i => pad.l + (i / Math.max(1, values.length - 1)) * iw;
  const y = v => pad.t + (1 - (v - lo) / span) * ih;

  const yP1 = y(mean + std), yM1 = y(mean - std), yMean = y(mean);
  const dLine = values.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const grid = [0, 0.25, 0.5, 0.75, 1].map(f => {
    const gv = lo + f * span, gy = y(gv);
    return `<line x1="${pad.l}" x2="${W - pad.r}" y1="${gy.toFixed(1)}" y2="${gy.toFixed(1)}" stroke="var(--line)"/>`
      + `<text x="${pad.l - 6}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${gv.toFixed(0)}</text>`;
  }).join("");

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = `${grid}
    <rect x="${pad.l}" y="${Math.min(yP1, yM1).toFixed(1)}" width="${iw}" height="${Math.abs(yM1 - yP1).toFixed(1)}" fill="var(--accent)" opacity="0.08"/>
    <line x1="${pad.l}" x2="${W - pad.r}" y1="${yMean.toFixed(1)}" y2="${yMean.toFixed(1)}" stroke="var(--accent)" stroke-opacity="0.55" stroke-dasharray="4 3"/>
    <path d="${dLine}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <text x="${pad.l}" y="${H - 6}" fill="var(--text-3)" font-size="10">${esc(dates[0])}</text>
    <text x="${W - pad.r}" y="${H - 6}" text-anchor="end" fill="var(--text-3)" font-size="10">${esc(dates[dates.length - 1])}</text>
    <line id="rCross" x1="0" x2="0" y1="${pad.t}" y2="${pad.t + ih}" stroke="var(--text-3)" stroke-dasharray="2 2" opacity="0"/>
    <circle id="rDot" cx="0" cy="0" r="4" fill="var(--accent)" stroke="var(--card-solid)" stroke-width="2" opacity="0"/>`;
  drawIn(svg, key);
  registerChart(svg, "Historical Spread (bp)", "Trade Structurer");

  const cross = svg.querySelector("#rCross"), dot = svg.querySelector("#rDot");
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (e.clientX - r.left - pad.l) / iw));
    const idx = Math.round(frac * (values.length - 1));
    const vx = x(idx), vy = y(values[idx]);
    const z = std > 1e-6 ? (values[idx] - mean) / std : 0;
    cross.setAttribute("x1", vx); cross.setAttribute("x2", vx); cross.setAttribute("opacity", "1");
    dot.setAttribute("cx", vx); dot.setAttribute("cy", vy); dot.setAttribute("opacity", "1");
    tip.innerHTML = `<b>${esc(dates[idx])}</b><div>${values[idx].toFixed(1)} bp <span class="muted">(${z.toFixed(2)}σ)</span></div>`;
    tip.style.left = Math.min(r.width - 75, Math.max(75, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => {
    cross.setAttribute("opacity", "0");
    dot.setAttribute("opacity", "0");
    tip.style.opacity = "0";
  };
}

function drawCashChart(schedule, key) {
  const svg = $("bCashSvg"), tip = $("bCashTip");
  if (!svg || !schedule?.length) return;
  const W = svg.clientWidth || 520, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 14, b: 28, l: 52};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const maxV = Math.max(100, ...schedule.map(r => Math.max(0, r.couponPayout) + Math.max(0, r.principalProfit))) * 1.15;
  const step = iw / schedule.length;
  const bw = Math.min(34, step * 0.62);

  let out = [0, 0.5, 1].map(f => {
    const v = maxV * f, gy = pad.t + ih - f * ih;
    return `<line x1="${pad.l}" x2="${W - pad.r}" y1="${gy.toFixed(1)}" y2="${gy.toFixed(1)}" stroke="var(--line)"/>`
      + `<text x="${pad.l - 6}" y="${(gy + 3.5).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${fmtUsd(v)}</text>`;
  }).join("");

  schedule.forEach((r, i) => {
    const cx = pad.l + i * step + step / 2;
    const x0 = cx - bw / 2;
    const cH = (Math.max(0, r.couponPayout) / maxV) * ih;
    const pH = (Math.max(0, r.principalProfit) / maxV) * ih;
    const yC = pad.t + ih - cH;
    const yP = yC - pH;
    out += `<rect x="${x0.toFixed(1)}" y="${yC.toFixed(1)}" width="${bw.toFixed(1)}" height="${cH.toFixed(1)}" rx="3" fill="var(--accent)" opacity="0.9"/>`;
    if (pH > 0.5) {
      out += `<rect x="${x0.toFixed(1)}" y="${yP.toFixed(1)}" width="${bw.toFixed(1)}" height="${pH.toFixed(1)}" rx="3" fill="var(--up)" opacity="0.88"/>`;
    }
    out += `<text x="${cx.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="var(--text-3)" font-size="10">${esc(r.period.split(" ")[0])}</text>`;
  });

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  drawIn(svg, key);
  registerChart(svg, "Bond Carry & Pull-to-Par Schedule", "Trade Structurer");

  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const idx = Math.max(0, Math.min(schedule.length - 1, Math.floor(((e.clientX - r.left - pad.l) / iw) * schedule.length)));
    const row = schedule[idx];
    tip.innerHTML = `<b>${esc(row.period)}</b>`
      + `<div>Coupon: ${fmtUsd(row.couponPayout)}</div>`
      + `<div>Pull-to-par: ${fmtSignedUsd(row.principalProfit)}</div>`
      + `<div>Econ. profit: <b>${fmtSignedUsd(row.economicCarryProfit)}</b></div>`;
    tip.style.left = Math.min(r.width - 80, Math.max(80, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => { tip.style.opacity = "0"; };
}

function getRatesPayload() {
  return {
    mode: "rates",
    structure_type: $("rType").value,
    legs: state.legs.map(l => ({...l})),
    target_dv01: +$("rDv01").value || 10000,
    horizon_months: +$("rHorizon").value || 6,
    fx_hedge: $("rFxHedge").checked ? {enabled: true, pair: "USDCAD", hedge_pct: 100} : null,
  };
}

function getBondPayload() {
  const manual = $("bManualToggle").checked;
  return {
    mode: "bond",
    source: manual ? "manual" : state.bondSource,
    identifier: manual ? null : state.bondIdentifier,
    name: $("bName").value.trim() || "Bond Trade",
    orig_notional: +$("bNotional").value || 1000000,
    active_factor: +$("bFactor").value || 1.0,
    clean_price: +$("bPrice").value || 100.0,
    coupon_pct: +$("bCoupon").value || 4.5,
    amort_pct_annual: +$("bAmort").value || 0.0,
    ytm_pct: +$("bYtm").value || 5.0,
    mod_dur: +$("bDur").value || 6.0,
    horizon_months: +$("bHorizon").value || 12,
    hedge_future: $("bFuture").value,
    fx_hedge: $("bFxOn").checked ? {enabled: true, pair: "USDCAD", hedge_pct: 100, dynamic_amort: true} : null,
    polymarket_slug: $("bPolySlug").value.trim() || null,
  };
}

async function priceRates() {
  showError("");
  try {
    const d = await postJSON("/api/structurer/price", getRatesPayload());
    state.lastRatesResult = d;
    const s = d.summary;

    tweenNumber($("rkLevel"), s.currentLevelBp, v => fmtBpPlain(v, 1), 480);
    $("rkLevelSub").textContent = `1M: ${fmtBp(s.chg1mBp)} · 3M: ${fmtBp(s.chg3mBp)}`;
    $("rkZ").className = `v ${clsVal(-s.zScore2y)}`;
    tweenNumber($("rkZ"), s.zScore2y, fmtZ, 480);
    $("rkZSub").textContent = `${s.percentile2y.toFixed(0)}th percentile (μ ${s.mean2yBp.toFixed(0)} bp)`;
    $("rkCarryLbl").textContent = `${d.horizonMonths}M Carry + Roll`;
    $("rkCarry").className = `v ${clsVal(s.totalCarryRollUsd)}`;
    tweenNumber($("rkCarry"), s.totalCarryRollUsd, fmtSignedUsd, 520);
    $("rkCarrySub").textContent = `Carry ${fmtSignedUsd(s.carryUsd)} · Roll ${fmtSignedUsd(s.rollUsd)}`;
    $("rkBe").className = `v ${clsVal(s.breakevenBp)}`;
    tweenNumber($("rkBe"), s.breakevenBp, v => fmtBp(v, 1), 480);
    $("rkBeSub").textContent = `Net DV01: ${fmtUsd(d.netDv01)}/bp`;

    $("rLegsTbl").innerHTML = `<thead><tr><th>Leg</th><th class="num">Yield</th><th class="num">Mod Dur</th><th class="num">DV01</th><th class="num">Notional</th><th class="num">Carry</th><th class="num">Roll</th><th class="num">Total</th></tr></thead><tbody>`
      + d.legs.map(l => `<tr>
        <td><b>${esc(l.curve)} ${esc(l.tenor)}</b> <span class="muted">${esc(l.sideLabel)}</span></td>
        <td class="num">${l.yieldPct.toFixed(2)}%</td>
        <td class="num">${l.modDur.toFixed(2)}</td>
        <td class="num ${clsVal(l.dv01)}">${fmtUsd(l.dv01)}</td>
        <td class="num">${fmtUsd(l.notional)}</td>
        <td class="num ${clsVal(l.carryUsd)}">${fmtSignedUsd(l.carryUsd)}</td>
        <td class="num ${clsVal(l.rollUsd)}">${fmtSignedUsd(l.rollUsd)}</td>
        <td class="num ${clsVal(l.totalUsd)}"><b>${fmtSignedUsd(l.totalUsd)}</b></td>
      </tr>`).join("") + `</tbody>`;

    $("rHistMeta").textContent = `2Y range: ${s.min2yBp.toFixed(0)} to ${s.max2yBp.toFixed(0)} bp`;
    const chartKey = `${d.structureType}:${state.legs.map(l => l.curve + l.tenor + l.side).join(",")}`;
    drawSpreadChart(d.history.dates, d.history.values, s.mean2yBp, s.std2yBp, chartKey);

    $("rMacroTbl").innerHTML = `<thead><tr><th>Event / Shock</th><th class="num">Est. Spread Δ</th><th class="num">Est. P&amp;L</th></tr></thead><tbody>`
      + d.macroRisk.map(m => `<tr><td>${esc(m.event)}</td><td class="num">±${m.estSpreadBp.toFixed(1)} bp</td><td class="num">±${fmtUsd(m.estPnlUsd)}</td></tr>`).join("") + `</tbody>`;

    const sm = d.shockMatrix;
    $("rShockTbl").innerHTML = `<thead><tr><th>Parallel \\ Spread</th>${sm.spreadShocks.map(x => `<th class="num">${x > 0 ? "+" : ""}${x} bp</th>`).join("")}</tr></thead><tbody>`
      + sm.rows.map(r => `<tr><td><b>${r.parallelBp > 0 ? "+" : ""}${r.parallelBp} bp</b></td>`
        + r.pnls.map(v => `<td class="num ${v > 0 ? "tw-heat-pos" : v < 0 ? "tw-heat-neg" : ""}">${fmtSignedUsd(v)}</td>`).join("") + `</tr>`).join("") + `</tbody>`;
  } catch (e) {
    $("rkLevelSub").textContent = e.message;
  }
}

async function loadLiveBond(idRaw) {
  const id = String(idRaw || "").trim().toUpperCase();
  if (!id) return;
  const msg = $("bLookupMsg");
  msg.textContent = `Looking up ${id} from live API…`;
  try {
    const isIsin = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(id);
    const data = isIsin
      ? await getJSON(`/api/bonds/isin/${encodeURIComponent(id)}`)
      : await getJSON(`/api/screener/bond/${encodeURIComponent(id)}`);
    state.bondSource = isIsin ? "isin" : "cusip";
    state.bondIdentifier = id;
    $("bManualToggle").checked = false;
    $("bSourceBadge").textContent = `Live ${state.bondSource.toUpperCase()}`;
    $("bName").value = data.name || id;
    $("bPrice").value = data.mid ?? data.last ?? data.price ?? 100;
    $("bCoupon").value = data.coupon ?? 4.5;
    $("bYtm").value = data.ytm ?? 5.0;
    $("bDur").value = data.modDuration ?? data.modDur ?? data.duration ?? 5.0;
    msg.textContent = `Loaded live quote for ${id}.`;
    priceBond();
  } catch {
    msg.textContent = `${id} was not found in the live API. Switch to Manual term sheet to enter custom terms.`;
  }
}

async function priceBond() {
  showError("");
  try {
    const d = await postJSON("/api/structurer/price", getBondPayload());
    state.lastBondResult = d;
    $("bSourceBadge").textContent = d.sourceLabel;
    const p = d.position, s = d.summary, fh = d.futuresHedge;

    tweenNumber($("bkOutlay"), p.capitalOutlay, fmtUsd, 480);
    $("bkOutlaySub").textContent = `Active ${fmtUsd(p.activeNotional)} @ ${p.cleanPrice.toFixed(2)}%`;
    tweenNumber($("bkDv01"), p.bondDv01, v => `${fmtUsd(v)}/bp`, 480);
    $("bkDv01Sub").textContent = `G-Spread ${p.spreadBps.toFixed(0)} bp vs ${p.benchYieldPct.toFixed(2)}%`;
    $("bkCarryLbl").textContent = `${d.horizonMonths}M Carry + Pull-to-Par`;
    $("bkCarry").className = `v ${clsVal(s.horizonCarryProfit)}`;
    tweenNumber($("bkCarry"), s.horizonCarryProfit, fmtSignedUsd, 520);
    $("bkCarrySub").textContent = `${s.horizonCarryPct.toFixed(2)}% of outlay`;
    $("bkBe").className = `v ${clsVal(s.breakevenWideningBp)}`;
    tweenNumber($("bkBe"), s.breakevenWideningBp, v => fmtBp(v, 1), 480);
    $("bkBeSub").textContent = fh ? `Hedge: Short ${fh.contracts}× ${fh.symbol.replace("=F", "")}` : "Unhedged duration";

    $("bStructCards").innerHTML = `
      <div class="st-leg-card">
        <div class="muted">1. Long Bond Leg</div>
        <b>${esc(d.name)}</b>
        <div>Outlay ${fmtUsd(p.capitalOutlay)} · Cpn ${p.couponPct.toFixed(2)}% · Amort ${p.amortAnnualPct.toFixed(2)}%/yr</div>
      </div>
      ${fh ? `<div class="st-leg-card">
        <div class="muted">2. Duration Hedge</div>
        <b>Short ${fh.contracts}× ${esc(fh.name)}</b>
        <div>Ratio ${fh.exactRatio} · Margin ~${fmtUsd(fh.marginUsd)} · Residual DV01 ${fmtUsd(fh.residualDv01)}</div>
      </div>` : ""}
      ${d.fxHedge ? `<div class="st-leg-card">
        <div class="muted">3. Rolling FX Forward</div>
        <b>Sell USD / Buy CAD (${fmtUsd(d.fxHedge.initialNotional)})</b>
        <div>Spot ${d.fxHedge.spot.toFixed(4)} · Short-rate diff ${d.fxHedge.shortDiffPct.toFixed(2)}% · Dynamic step-down</div>
      </div>` : ""}`;
    riseChildren($("bStructCards"));

    $("bScenTbl").innerHTML = `<thead><tr><th>Scenario</th><th class="num">Δ Spread</th><th class="num">New Px</th><th class="num">Spread P&amp;L</th><th class="num">Carry</th><th class="num">Total Return</th></tr></thead><tbody>`
      + d.scenarios.map(x => `<tr>
        <td><b>${esc(x.label)}</b></td>
        <td class="num">${fmtBp(x.spreadDeltaBp, 0)}</td>
        <td class="num">${x.newPrice.toFixed(2)}</td>
        <td class="num ${clsVal(x.spreadPnlUsd)}">${fmtSignedUsd(x.spreadPnlUsd)}</td>
        <td class="num ${clsVal(x.carryProfitUsd)}">${fmtSignedUsd(x.carryProfitUsd)}</td>
        <td class="num ${clsVal(x.totalPnlUsd)}"><b>${fmtSignedUsd(x.totalPnlUsd)} (${x.totalReturnPct.toFixed(2)}%)</b></td>
      </tr>`).join("") + `</tbody>`;

    $("bSchedTbl").innerHTML = `<thead><tr><th>Period</th><th class="num">Start</th><th class="num">Amort</th><th class="num">Pull-to-Par</th><th class="num">Coupon</th><th class="num">Total Cash</th><th class="num">Econ. Profit</th></tr></thead><tbody>`
      + d.schedule.map(r => `<tr>
        <td><b>${esc(r.period)}</b></td>
        <td class="num">${fmtUsd(r.startingNotional)}</td>
        <td class="num">${fmtUsd(r.principalAmort)}</td>
        <td class="num ${clsVal(r.principalProfit)}">${fmtSignedUsd(r.principalProfit)}</td>
        <td class="num">${fmtUsd(r.couponPayout)}</td>
        <td class="num">${fmtUsd(r.totalCashPayout)}</td>
        <td class="num ${clsVal(r.economicCarryProfit)}"><b>${fmtSignedUsd(r.economicCarryProfit)}</b></td>
      </tr>`).join("") + `</tbody>`;

    drawCashChart(d.schedule, `${d.name}:${p.cleanPrice}:${p.amortAnnualPct}:${p.couponPct}`);

    const cat = $("bCatalystCard");
    if (d.catalyst) {
      cat.hidden = false;
      cat.innerHTML = `<div class="card-h"><h2>Live catalyst odds — ${esc(d.catalyst.title)}</h2></div>`
        + (d.catalyst.markets || []).map(m => `<div class="bi-row"><span>${esc(m.question || m.title)}</span><b>${m.yes != null ? (m.yes * 100).toFixed(1) + "%" : "—"}</b></div>`).join("");
    } else {
      cat.hidden = true;
    }
  } catch (e) {
    $("bkOutlaySub").textContent = e.message;
  }
}

// ---------- Saved Trade Ideas
function statusClass(s) {
  if (s === "Pitch Ready") return "pitch";
  if (s === "Watching") return "watching";
  return "";
}

function renderIdeas() {
  const grid = $("ideasGrid");
  $("stIdeasCnt").textContent = String(state.ideas.length);
  const f = state.ideaFilter;
  const q = ($("ideasSearch")?.value || "").trim().toLowerCase();
  const list = state.ideas.filter(it => {
    if (f === "rates" || f === "bond") { if (it.mode !== f) return false; }
    else if (f !== "all") { if (it.status !== f) return false; }
    if (q) {
      const hay = `${it.title} ${it.thesis} ${it.catalyst} ${(it.tags || []).join(" ")}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  if (!list.length) {
    grid.innerHTML = `<div class="card st-empty" style="grid-column:1/-1">
      <b>${state.ideas.length ? "No matching trade ideas" : "No saved trade ideas yet"}</b>
      <span>${state.ideas.length ? "Try clearing your search or switching filter chips." : "Structure a Rates/FX or Bond trade and click Save idea to build your interview pitch book."}</span>
    </div>`;
    return;
  }

  grid.innerHTML = list.map(it => {
    const snap = it.snapshot || {};
    const dt = (it.updatedAt || it.createdAt || "").slice(0, 10);
    return `<article class="st-idea-card" data-id="${esc(it.id)}">
      <div class="st-idea-h">
        <h3>${esc(it.title)}</h3>
        <div class="st-idea-pills">
          <span class="st-status-pill">${it.mode === "bond" ? "Bond" : "Rates"}</span>
          <span class="st-status-pill ${statusClass(it.status)}">${esc(it.status || "Watching")}</span>
        </div>
      </div>
      <div class="st-idea-kpis">
        <div><span>${esc(snap.k1Label || "Level")}</span><b>${esc(snap.k1Val || "—")}</b></div>
        <div><span>${esc(snap.k2Label || "Carry")}</span><b>${esc(snap.k2Val || "—")}</b></div>
        <div><span>${esc(snap.k3Label || "Breakeven")}</span><b>${esc(snap.k3Val || "—")}</b></div>
      </div>
      ${it.thesis ? `<p class="st-idea-thesis">${esc(it.thesis)}</p>` : ""}
      <div class="st-idea-meta">
        <div class="st-idea-tags">${(it.tags || []).map(t => `<span class="st-idea-tag">${esc(t)}</span>`).join("")}</div>
        <span>${esc(dt)}</span>
      </div>
      <div class="st-idea-actions">
        <button class="btn-sm id-load" type="button">Load</button>
        <button class="btn-sm id-blotter" type="button">Log to blotter</button>
        <button class="btn-sm id-dup" type="button">Duplicate</button>
        <button class="btn-sm id-del" type="button" style="margin-left:auto">Delete</button>
      </div>
    </article>`;
  }).join("");

  grid.querySelectorAll(".st-idea-card").forEach(card => {
    const idea = state.ideas.find(x => x.id === card.dataset.id);
    if (!idea) return;
    card.querySelector(".id-load").addEventListener("click", () => loadIdeaIntoStructurer(idea));
    card.querySelector(".id-blotter").addEventListener("click", async () => {
      try {
        const isBond = idea.mode === "bond";
        await postJSON("/api/structurer/blotter", {
          title: idea.title,
          mode: idea.mode,
          structure_type: isBond ? "bond_spread" : (idea.payload?.structure_type || "spread"),
          thesis: idea.thesis || "",
          catalyst: idea.catalyst || "",
          targetDv01: isBond ? 1000 : (idea.payload?.target_dv01 || 10000),
          legs: isBond ? [] : (idea.payload?.legs || []),
          bondSpec: isBond ? idea.payload : null,
        });
        showToast(`Logged "${idea.title}" to Paper Blotter`);
        switchTab("blotter");
      } catch (e) { showError(e.message); }
    });
    card.querySelector(".id-dup").addEventListener("click", async () => {
      try {
        await postJSON("/api/structurer/ideas", {
          title: `${idea.title} (copy)`,
          mode: idea.mode,
          status: "Draft",
          thesis: idea.thesis || "",
          catalyst: idea.catalyst || "",
          tags: idea.tags || [],
          payload: idea.payload || {},
          snapshot: idea.snapshot || {},
        });
        showToast("Duplicated trade idea");
        loadIdeas();
      } catch (e) { showError(e.message); }
    });
    card.querySelector(".id-del").addEventListener("click", async () => {
      await fetch(`/api/structurer/ideas/${encodeURIComponent(idea.id)}`, {method: "DELETE"});
      if (state.activeIdeaId === idea.id) setActiveIdea(null, "");
      showToast("Deleted trade idea");
      loadIdeas();
    });
  });
}

async function loadIdeas() {
  try {
    const d = await getJSON("/api/structurer/ideas");
    state.ideas = d.ideas || [];
    renderIdeas();
  } catch {
    renderIdeas();
  }
}

function loadIdeaIntoStructurer(idea) {
  const p = idea.payload || {};
  setActiveIdea(idea.id, idea.title);
  if (idea.mode === "bond") {
    state.bondSource = p.source || "manual";
    state.bondIdentifier = p.identifier || null;
    $("bManualToggle").checked = (p.source || "manual") === "manual";
    $("bName").value = p.name || idea.title;
    $("bNotional").value = p.orig_notional ?? 1000000;
    $("bFactor").value = p.active_factor ?? 1.0;
    $("bPrice").value = p.clean_price ?? 100.0;
    $("bCoupon").value = p.coupon_pct ?? 4.5;
    $("bAmort").value = p.amort_pct_annual ?? 0.0;
    $("bYtm").value = p.ytm_pct ?? 5.0;
    $("bDur").value = p.mod_dur ?? 6.0;
    $("bHorizon").value = String(p.horizon_months ?? 12); syncSelect($("bHorizon"));
    $("bFuture").value = p.hedge_future || "ZN=F"; syncSelect($("bFuture"));
    $("bFxOn").checked = Boolean(p.fx_hedge?.enabled);
    $("bPolySlug").value = p.polymarket_slug || "";
    switchTab("bond");
    priceBond();
  } else {
    state.activePreset = "";
    $("rType").value = p.structure_type || "custom"; syncSelect($("rType"));
    $("rDv01").value = p.target_dv01 ?? 10000;
    $("rHorizon").value = String(p.horizon_months ?? 6); syncSelect($("rHorizon"));
    $("rFxHedge").checked = Boolean(p.fx_hedge?.enabled);
    state.legs = (p.legs || []).map(l => ({...l}));
    renderPresets();
    renderLegsEditor();
    switchTab("rates");
    priceRates();
  }
  showToast(`Loaded "${idea.title}"`);
}

function openIdeaModal() {
  const isBond = state.tab === "bond";
  const cur = state.ideas.find(x => x.id === state.activeIdeaId);
  $("iModalTitle").textContent = cur ? "Update trade idea" : "Save trade idea";
  $("iTitle").value = cur ? cur.title : (isBond ? ($("bName").value || "Bond Trade") : `Rates ${$("rType").value.toUpperCase()} Trade`);
  $("iStatus").value = cur ? cur.status : "Watching";
  syncSelect($("iStatus"));
  $("iThesis").value = cur ? (cur.thesis || "") : "";
  $("iCatalyst").value = cur ? (cur.catalyst || "") : "";
  $("iTags").value = cur ? (cur.tags || []).join(", ") : (isBond ? "Bond, Sovereign" : "Rates, US–CA");
  $("stIdeaSave").textContent = cur ? "Update idea" : "Save idea";
  $("stIdeaSaveNew").hidden = !cur;
  const m = $("stIdeaModal");
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("show"));
}

function closeIdeaModal() {
  const m = $("stIdeaModal");
  m.classList.remove("show");
  setTimeout(() => { m.hidden = true; }, 220);
}

async function saveIdea(asNew = false) {
  const isBond = state.tab === "bond";
  const payload = isBond ? getBondPayload() : getRatesPayload();
  const r = isBond ? state.lastBondResult : state.lastRatesResult;
  const snapshot = isBond
    ? {
        k1Label: "Outlay", k1Val: r ? fmtUsd(r.position?.capitalOutlay) : "—",
        k2Label: "Carry", k2Val: r ? fmtSignedUsd(r.summary?.horizonCarryProfit) : "—",
        k3Label: "Breakeven", k3Val: r ? fmtBp(r.summary?.breakevenWideningBp) : "—",
      }
    : {
        k1Label: "Spread", k1Val: r ? fmtBpPlain(r.summary?.currentLevelBp) : "—",
        k2Label: "Carry+Roll", k2Val: r ? fmtSignedUsd(r.summary?.totalCarryRollUsd) : "—",
        k3Label: "Breakeven", k3Val: r ? fmtBp(r.summary?.breakevenBp) : "—",
      };
  const tags = $("iTags").value.split(",").map(x => x.trim()).filter(Boolean);
  try {
    const savedRec = await postJSON("/api/structurer/ideas", {
      id: asNew ? null : state.activeIdeaId,
      title: $("iTitle").value.trim() || "Untitled Idea",
      mode: isBond ? "bond" : "rates",
      status: $("iStatus").value || "Watching",
      thesis: $("iThesis").value.trim(),
      catalyst: $("iCatalyst").value.trim(),
      tags,
      payload,
      snapshot,
    });
    setActiveIdea(savedRec.id, savedRec.title);
    closeIdeaModal();
    await loadIdeas();
    showToast(asNew || !state.activeIdeaId ? `Saved "${savedRec.title}"` : `Updated "${savedRec.title}"`);
  } catch (e) {
    showError(e.message);
  }
}

// ---------- Paper Blotter
async function loadBlotter() {
  showError("");
  try {
    const d = await getJSON("/api/structurer/blotter");
    const s = d.summary;
    tweenNumber($("blkOpen"), s.openCount, v => String(Math.round(v)), 360);
    $("blkOpenSub").textContent = `${s.closedCount} closed`;
    tweenNumber($("blkDv01"), s.netDv01, v => `${fmtUsd(v)}/bp`, 420);
    $("blkUnrl").className = `v ${clsVal(s.unrealizedPnlUsd)}`;
    tweenNumber($("blkUnrl"), s.unrealizedPnlUsd, fmtSignedUsd, 480);
    $("blkCarry").textContent = `Est. daily carry ${fmtSignedUsd(s.dailyCarryUsd)}`;
    $("blkReal").className = `v ${clsVal(s.realizedPnlUsd)}`;
    tweenNumber($("blkReal"), s.realizedPnlUsd, fmtSignedUsd, 480);

    $("blTbl").innerHTML = `<thead><tr><th>Trade</th><th>Status</th><th class="num">Entry</th><th class="num">Current</th><th class="num">Move</th><th class="num">Carry</th><th class="num">MTM</th><th class="num">Net P&amp;L</th><th>Actions</th></tr></thead><tbody>`
      + d.trades.map(t => `<tr>
        <td><b>${esc(t.title)}</b><div class="muted" style="font-size:11.5px">${esc(t.catalyst || t.entryDate)}</div></td>
        <td><span class="chip">${esc(t.status)}</span></td>
        <td class="num">${t.entryLevelBp != null ? t.entryLevelBp.toFixed(1) : "—"}</td>
        <td class="num">${t.currentLevelBp != null ? t.currentLevelBp.toFixed(1) : "—"}</td>
        <td class="num ${clsVal(t.moveBp)}">${t.moveBp != null ? fmtBp(t.moveBp) : "—"}</td>
        <td class="num ${clsVal(t.carryPnlUsd)}">${fmtSignedUsd(t.carryPnlUsd)}</td>
        <td class="num ${clsVal(t.mtmPnlUsd)}">${fmtSignedUsd(t.mtmPnlUsd)}</td>
        <td class="num ${clsVal(t.totalPnlUsd)}"><b>${fmtSignedUsd(t.totalPnlUsd)}</b></td>
        <td style="white-space:nowrap;display:flex;gap:6px">
          ${(t.mode === "rates" && t.legs?.length) || t.bondSpec ? `<button class="btn-sm bl-open" data-id="${esc(t.id)}" type="button">Open</button>` : ""}
          ${t.status === "open" ? `<button class="btn-sm bl-close" data-id="${esc(t.id)}" type="button">Close</button>` : ""}
          <button class="btn-sm bl-del" data-id="${esc(t.id)}" type="button">Delete</button>
        </td>
      </tr>`).join("") + `</tbody>`;

    $("blTbl").querySelectorAll(".bl-open").forEach(btn => btn.addEventListener("click", () => {
      const t = d.trades.find(x => x.id === btn.dataset.id);
      if (!t) return;
      if (t.mode === "bond" && t.bondSpec) {
        loadIdeaIntoStructurer({id: null, title: t.title, mode: "bond", payload: t.bondSpec});
      } else if (t.legs?.length) {
        loadIdeaIntoStructurer({id: null, title: t.title, mode: "rates", payload: {structure_type: t.structure_type, target_dv01: t.targetDv01, legs: t.legs}});
      }
    }));
    $("blTbl").querySelectorAll(".bl-close").forEach(btn => btn.addEventListener("click", async () => {
      await fetch(`/api/structurer/blotter/${encodeURIComponent(btn.dataset.id)}/close`, {method: "POST"});
      loadBlotter();
    }));
    $("blTbl").querySelectorAll(".bl-del").forEach(btn => btn.addEventListener("click", async () => {
      await fetch(`/api/structurer/blotter/${encodeURIComponent(btn.dataset.id)}`, {method: "DELETE"});
      loadBlotter();
    }));
  } catch (e) {
    if (String(e.message).includes("404")) {
      showError("The Trade Structurer backend routes aren't loaded yet on this running server. Restart GoodWill (restart.ps1) and reload this page.");
    }
  }
}

function openModal() {
  const m = $("stLogModal");
  $("mTitle").value = state.tab === "bond" ? ($("bName").value || "Bond Trade") : `Rates ${$("rType").value.toUpperCase()}`;
  m.hidden = false;
  requestAnimationFrame(() => m.classList.add("show"));
}
function closeModal() {
  const m = $("stLogModal");
  m.classList.remove("show");
  setTimeout(() => { m.hidden = true; }, 220);
}

async function doExport(format) {
  const pricing = state.tab === "bond" ? state.lastBondResult : state.lastRatesResult;
  if (!pricing) { showError("Price a trade first before exporting."); return; }
  const mode = state.tab === "bond" ? "bond" : "rates";
  const title = mode === "bond" ? ($("bName").value || "Bond Trade") : `Rates ${$("rType").value.toUpperCase()} Trade`;
  const res = await fetch("/api/structurer/export", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({format, title, thesis: "", mode, pricing}),
  });
  if (!res.ok) { showError("Export failed — confirm the server has been restarted with the new routes."); return; }
  const blob = await res.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `trade-idea.${format}`;
  a.click();
  URL.revokeObjectURL(a.href);
}

initHeader();

// Enhance all static selects with custom glass popover dropdowns
enhanceSelect($("rType"));
enhanceSelect($("rHorizon"));
enhanceSelect($("bUstPick"), {searchable: true, fullWidth: true});
enhanceSelect($("bHorizon"));
enhanceSelect($("bFuture"));
enhanceSelect($("iStatus"), {fullWidth: true, dotFn: v => v === "Pitch Ready" ? "up" : v === "Watching" ? "accent" : ""});

// Wire tabs & buttons
document.querySelectorAll("#stTabs button").forEach(b => b.addEventListener("click", () => switchTab(b.dataset.tab)));
$("rAddLeg").addEventListener("click", () => { state.legs.push({curve: "US", tenor: "5Y", side: 1}); state.activePreset = ""; renderPresets(); renderLegsEditor(); });
$("rPriceBtn").addEventListener("click", priceRates);
$("bPriceBtn").addEventListener("click", priceBond);
$("bLoadBtn").addEventListener("click", () => loadLiveBond($("bLookup").value));
$("bUstPick").addEventListener("change", e => { if (e.target.value) loadLiveBond(e.target.value); });
$("blRefreshBtn").addEventListener("click", loadBlotter);
$("stExpXlsx").addEventListener("click", () => doExport("xlsx"));
$("stExpPptx").addEventListener("click", () => doExport("pptx"));

// Saved Ideas wiring
$("stSaveIdeaBtn").addEventListener("click", openIdeaModal);
$("ideasNewBtn").addEventListener("click", openIdeaModal);
$("stActiveIdeaClear").addEventListener("click", () => setActiveIdea(null, ""));
$("stIdeaClose").addEventListener("click", closeIdeaModal);
$("stIdeaCancel").addEventListener("click", closeIdeaModal);
$("stIdeaModal").addEventListener("click", e => { if (e.target === $("stIdeaModal")) closeIdeaModal(); });
$("stIdeaSave").addEventListener("click", () => saveIdea(false));
$("stIdeaSaveNew").addEventListener("click", () => saveIdea(true));
document.querySelectorAll("#iQuickTags button").forEach(b => {
  b.addEventListener("click", () => {
    const tag = b.dataset.tag;
    const cur = $("iTags").value.split(",").map(x => x.trim()).filter(Boolean);
    if (!cur.includes(tag)) cur.push(tag);
    $("iTags").value = cur.join(", ");
  });
});
document.querySelectorAll("#ideasFilters button").forEach(b => {
  b.addEventListener("click", () => {
    document.querySelectorAll("#ideasFilters button").forEach(x => x.classList.toggle("on", x === b));
    state.ideaFilter = b.dataset.f;
    renderIdeas();
  });
});
$("ideasSearch").addEventListener("input", renderIdeas);

// Log to Blotter modal wiring
$("stLogBtn").addEventListener("click", openModal);
$("stLogClose").addEventListener("click", closeModal);
$("stLogCancel").addEventListener("click", closeModal);
$("stLogModal").addEventListener("click", e => { if (e.target === $("stLogModal")) closeModal(); });
document.addEventListener("keydown", e => {
  if (e.key === "Escape") {
    if (!$("stLogModal").hidden) closeModal();
    if (!$("stIdeaModal").hidden) closeIdeaModal();
  }
});
$("stLogSave").addEventListener("click", async () => {
  const isBond = state.tab === "bond";
  try {
    await postJSON("/api/structurer/blotter", {
      title: $("mTitle").value.trim() || "Trade Idea",
      mode: isBond ? "bond" : "rates",
      structure_type: isBond ? "bond_spread" : $("rType").value,
      thesis: $("mThesis").value.trim(),
      catalyst: $("mCatalyst").value.trim(),
      targetDv01: isBond ? (state.lastBondResult?.position?.bondDv01 || 1000) : (+$("rDv01").value || 10000),
      entryLevelBp: isBond ? null : (state.lastRatesResult?.summary?.currentLevelBp ?? null),
      entryPrice: isBond ? (state.lastBondResult?.position?.cleanPrice ?? null) : null,
      targetBp: +$("mTarget").value || 15,
      stopBp: +$("mStop").value || -10,
      legs: isBond ? [] : state.legs,
      bondSpec: isBond ? getBondPayload() : null,
    });
    closeModal();
    showToast("Logged trade to Paper Blotter");
    switchTab("blotter");
  } catch (e) {
    showError(e.message);
  }
});

(async () => {
  renderPresets();
  renderLegsEditor();
  loadIdeas();
  try {
    state.universe = await getJSON("/api/structurer/universe");
    const ustPick = $("bUstPick");
    for (const r of (state.universe.liveTreasuries || [])) {
      const opt = document.createElement("option");
      opt.value = r.cusip;
      opt.textContent = `${r.name} · ${r.ytm.toFixed(2)}% (Dur ${r.modDur})`;
      ustPick.appendChild(opt);
    }
    syncSelect(ustPick);
    renderPresets();
    renderLegsEditor();
  } catch {
    showError("The Trade Structurer backend routes aren't loaded yet on this running server. Restart GoodWill (restart.ps1) and reload this page.");
  }

  const qs = new URLSearchParams(location.search);
  if (location.hash === "#blotter" || qs.get("tab") === "blotter") {
    switchTab("blotter");
  } else if (location.hash === "#ideas" || qs.get("tab") === "ideas") {
    switchTab("ideas");
  } else if (qs.get("isin") || qs.get("cusip") || qs.get("mode") === "bond") {
    switchTab("bond");
    if (qs.get("isin")) { $("bLookup").value = qs.get("isin"); loadLiveBond(qs.get("isin")); }
    else if (qs.get("cusip")) { $("bLookup").value = qs.get("cusip"); loadLiveBond(qs.get("cusip")); }
    else priceBond();
  } else {
    priceRates();
  }
})();
