import {registerChart} from "/lib/export.js";
import {$, cls, esc, getJSON, marketOpen, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {drawIn} from "/lib/motion.js";

// Global Macro Atlas (/global.html)
(() => {
  const STORE_KEY = "gw_global_v1";
  const PHASE_COLOR = {
    Expansion: "#4cc38a",
    Slowdown: "#ff9f0a",
    Recovery: "#5b8ec9",
    Contraction: "#e5484d",
  };
  const CMP_PALETTE = ["#0a84ff", "#4cc38a", "#ff9f0a", "#af52de"];

  const loadPrefs = () => {
    try { return JSON.parse(localStorage.getItem(STORE_KEY) || "{}"); } catch { return {}; }
  };
  const prefs = loadPrefs();

  const GL = {
    data: null,
    quadMetric: prefs.quadMetric || "cli",
    quadMom: prefs.quadMom || "3m",
    quadReg: prefs.quadReg || "All",
    scReg: prefs.scReg || "All",
    scTier: prefs.scTier || "All",
    scCols: prefs.scCols || "overview",
    scSort: prefs.scSort || "gdpCur",
    scAsc: Boolean(prefs.scAsc),
    compare: Array.isArray(prefs.compare) && prefs.compare.length ? prefs.compare.slice(0, 4) : ["USA", "CAN", "DEU"],
    cmpSeries: prefs.cmpSeries || "cli",
  };

  function savePrefs() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        quadMetric: GL.quadMetric,
        quadMom: GL.quadMom,
        quadReg: GL.quadReg,
        scReg: GL.scReg,
        scTier: GL.scTier,
        scCols: GL.scCols,
        scSort: GL.scSort,
        scAsc: GL.scAsc,
        compare: GL.compare,
        cmpSeries: GL.cmpSeries,
      }));
    } catch {}
  }

  function mktStatus() {
    const open = marketOpen();
    $("mktDot").classList.toggle("open", open);
    $("mktText").textContent = open ? "Markets open" : "Markets closed";
  }

  // ---------- Helpers
  function byIso(iso3) {
    return (GL.data?.countries || []).find(c => c.iso3 === iso3) || null;
  }

  function fmtVal(v, dec = 1, suffix = "", signed = false) {
    if (v == null || !Number.isFinite(v)) return "—";
    const abs = num(Math.abs(v), dec);
    const s = v < 0 ? "−" + abs : (signed && v > 0 ? "+" + abs : abs);
    return s + suffix;
  }

  function phaseOf(c, metric, momWin) {
    const lvl = metric === "cli" ? c.cli : c.bci;
    const mom = metric === "cli" ? (momWin === "6m" ? c.cli6m : c.cli3m) : (momWin === "6m" ? c.bci6m : c.bci3m);
    if (lvl == null || mom == null) return null;
    if (lvl >= 100) return mom >= 0 ? "Expansion" : "Slowdown";
    return mom >= 0 ? "Recovery" : "Contraction";
  }

  function quartileInc(sorted, q) {
    if (sorted.length === 1) return sorted[0];
    const pos = q * (sorted.length - 1);
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  }

  function computeStats(rows, fields) {
    const stats = {};
    for (const f of fields) {
      const vals = rows.map(r => r[f]).filter(v => v != null && Number.isFinite(v)).sort((a, b) => a - b);
      if (!vals.length) {
        stats[f] = {min: null, p25: null, mean: null, median: null, p75: null, max: null};
      } else {
        stats[f] = {
          min: vals[0],
          p25: quartileInc(vals, 0.25),
          mean: vals.reduce((a, b) => a + b, 0) / vals.length,
          median: quartileInc(vals, 0.5),
          p75: quartileInc(vals, 0.75),
          max: vals[vals.length - 1],
        };
      }
    }
    return stats;
  }

  function selectCountry(iso3) {
    if (!byIso(iso3)) return;
    if (!GL.compare.includes(iso3)) {
      if (GL.compare.length >= 4) GL.compare[GL.compare.length - 1] = iso3;
      else GL.compare.push(iso3);
    } else if (GL.compare[0] !== iso3) {
      // Promote clicked country to primary position (first pill)
      GL.compare = [iso3, ...GL.compare.filter(x => x !== iso3)];
    }
    savePrefs();
    renderQuadrant();
    renderScorecard();
    renderCompare();
  }

  function toggleCompare(iso3) {
    if (!byIso(iso3)) return;
    if (GL.compare.includes(iso3)) {
      if (GL.compare.length > 1) GL.compare = GL.compare.filter(x => x !== iso3);
    } else {
      if (GL.compare.length >= 4) GL.compare.shift();
      GL.compare.push(iso3);
    }
    savePrefs();
    renderQuadrant();
    renderScorecard();
    renderCompare();
  }

  // ---------- 1. Global Cycle Quadrant (Hero SVG)
  function renderQuadrant() {
    const d = GL.data; if (!d) return;
    const metric = GL.quadMetric, momWin = GL.quadMom, reg = GL.quadReg;
    const pts = [];
    for (const c of d.countries) {
      const x = metric === "cli" ? c.cli : c.bci;
      const y = metric === "cli" ? (momWin === "6m" ? c.cli6m : c.cli3m) : (momWin === "6m" ? c.bci6m : c.bci3m);
      if (x == null || y == null) continue;
      pts.push({c, x, y, phase: phaseOf(c, metric, momWin), active: reg === "All" || c.region === reg});
    }

    const metricLabel = metric === "cli" ? "OECD Composite Leading Indicator" : "OECD Business Confidence Index";
    const momLabel = momWin === "6m" ? "6M change" : "3M change";
    $("quadSub").textContent = `${metricLabel} level vs. ${momLabel} (${pts.length} economies); click any country to inspect`;

    const svg = $("quadChart"), tip = $("quadTip");
    if (!pts.length) {
      svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="13">No cycle series available right now</text>`;
      $("phaseStrip").innerHTML = "";
      return;
    }

    const W = svg.clientWidth || 960, H = 400, L = 58, R = 28, T = 26, B = 38;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);

    const xs = pts.map(p => p.x), ys = pts.map(p => p.y);
    const padX = Math.max(0.6, (Math.max(...xs) - Math.min(...xs)) * 0.14);
    const padY = Math.max(0.25, (Math.max(...ys) - Math.min(...ys)) * 0.18);
    const xMin = Math.min(99.2, Math.min(...xs) - padX);
    const xMax = Math.max(100.8, Math.max(...xs) + padX);
    const yMin = Math.min(-0.4, Math.min(...ys) - padY);
    const yMax = Math.max(0.4, Math.max(...ys) + padY);

    const X = v => L + ((v - xMin) / (xMax - xMin)) * (W - L - R);
    const Y = v => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);
    const x100 = X(100), y0 = Y(0);

    let html = "";
    // Subtle quadrant corner tints (very low opacity neutral/semantic) & hairlines
    html += `<rect x="${x100.toFixed(1)}" y="${T}" width="${Math.max(0, W - R - x100).toFixed(1)}" height="${Math.max(0, y0 - T).toFixed(1)}" fill="#4cc38a" fill-opacity="0.035"/>`;
    html += `<rect x="${L}" y="${y0.toFixed(1)}" width="${Math.max(0, x100 - L).toFixed(1)}" height="${Math.max(0, H - B - y0).toFixed(1)}" fill="#e5484d" fill-opacity="0.035"/>`;

    // Gridlines
    for (let i = 0; i <= 4; i++) {
      const yv = yMin + (yMax - yMin) * (i / 4);
      const yy = Y(yv);
      html += `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/>`;
      html += `<text class="gl-ax" x="${L - 8}" y="${(yy + 4).toFixed(1)}" text-anchor="end">${fmtVal(yv, 2, "", true)}</text>`;
    }
    for (let i = 0; i <= 4; i++) {
      const xv = xMin + (xMax - xMin) * (i / 4);
      const xx = X(xv);
      html += `<line class="grid-l" x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${T}" y2="${H - B}"/>`;
      html += `<text class="gl-ax" x="${xx.toFixed(1)}" y="${H - B + 16}" text-anchor="middle">${num(xv, 1)}</text>`;
    }

    // Center axes (x=100, y=0)
    html += `<line class="gl-axis-ref" x1="${x100.toFixed(1)}" x2="${x100.toFixed(1)}" y1="${T}" y2="${H - B}"/>`;
    html += `<line class="gl-axis-ref" x1="${L}" x2="${W - R}" y1="${y0.toFixed(1)}" y2="${y0.toFixed(1)}"/>`;

    // Quadrant labels
    html += `<text class="gl-q-lbl" x="${W - R - 8}" y="${T + 16}" text-anchor="end">Expansion</text>`;
    html += `<text class="gl-q-lbl" x="${W - R - 8}" y="${H - B - 8}" text-anchor="end">Slowdown</text>`;
    html += `<text class="gl-q-lbl" x="${L + 8}" y="${T + 16}" text-anchor="start">Recovery</text>`;
    html += `<text class="gl-q-lbl" x="${L + 8}" y="${H - B - 8}" text-anchor="start">Contraction</text>`;
    html += `<text class="gl-ax-title" x="${W - R}" y="${H - 4}" text-anchor="end">Level (100 = long-run trend)</text>`;

    // De-overlap labels simply by nudging vertically when points sit close
    const placed = [];
    const sortedPts = [...pts].sort((a, b) => (a.active === b.active ? a.x - b.x : a.active ? 1 : -1));
    for (const p of sortedPts) {
      const cx = X(p.x), cy = Y(p.y);
      const isCmp = GL.compare.includes(p.c.iso3);
      const col = p.active ? (PHASE_COLOR[p.phase] || "var(--accent)") : "var(--text-3)";
      const op = p.active ? 1 : 0.25;
      const r = isCmp ? 6.5 : 5;

      let ly = cy - 9;
      for (const prev of placed) {
        if (Math.abs(prev.x - cx) < 34 && Math.abs(prev.y - ly) < 12) {
          ly = cy + 15;
          break;
        }
      }
      placed.push({x: cx, y: ly});

      html += `<g class="gl-dot-g" data-iso="${esc(p.c.iso3)}" style="opacity:${op}">`;
      if (isCmp) {
        html += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="10" fill="none" stroke="${col}" stroke-width="1.5" stroke-opacity="0.55"/>`;
      }
      html += `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${col}" stroke="var(--card-solid)" stroke-width="1.5"/>`;
      html += `<text class="gl-dot-lbl${isCmp ? " on" : ""}" x="${cx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle">${esc(p.c.iso3)}</text>`;
      html += `</g>`;
    }

    svg.innerHTML = html;

    // Bind hover & click on dots
    svg.querySelectorAll(".gl-dot-g").forEach(g => {
      const iso = g.dataset.iso;
      const pt = pts.find(p => p.c.iso3 === iso);
      if (!pt) return;
      g.addEventListener("mouseenter", e => {
        const c = pt.c;
        tip.innerHTML = `
          <div class="gl-tip-h"><b>${esc(c.name)}</b> <span class="muted">${esc(c.region)}</span></div>
          <div>Phase: <b>${esc(pt.phase || "—")}</b></div>
          <div>Level: <b>${num(pt.x, 2)}</b> · ${momLabel}: <b class="${cls(pt.y)}">${fmtVal(pt.y, 2, "", true)}</b></div>
          <div class="muted">GDP ${fmtVal(c.gdpCur, 1, "%")} · CPI ${fmtVal(c.cpiLive, 1, "%")} · Real rate ${fmtVal(c.realRate, 2, "%", true)}</div>
        `;
        tip.style.display = "block";
        const rect = svg.parentElement.getBoundingClientRect();
        const gx = e.clientX - rect.left + 12;
        const gy = e.clientY - rect.top - 12;
        tip.style.left = Math.min(rect.width - 220, Math.max(8, gx)) + "px";
        tip.style.top = Math.max(8, gy) + "px";
      });
      g.addEventListener("mouseleave", () => { tip.style.display = "none"; });
      g.addEventListener("click", () => selectCountry(iso));
    });

    // Phase summary strip
    const groups = {Expansion: [], Slowdown: [], Recovery: [], Contraction: []};
    for (const p of pts) {
      if (p.active && groups[p.phase]) groups[p.phase].push(p.c.iso3);
    }
    $("phaseStrip").innerHTML = ["Expansion", "Slowdown", "Recovery", "Contraction"].map(ph => {
      const list = groups[ph];
      return `<div class="gl-phase-card">
        <div class="gl-phase-h"><span class="gl-pdot" style="background:${PHASE_COLOR[ph]}"></span><span>${ph}</span><b>${list.length}</b></div>
        <div class="gl-phase-list">${list.length ? list.map(s => `<button class="gl-iso-chip" data-iso="${esc(s)}">${esc(s)}</button>`).join("") : '<span class="muted">None</span>'}</div>
      </div>`;
    }).join("");
    $("phaseStrip").querySelectorAll(".gl-iso-chip").forEach(b => {
      b.addEventListener("click", () => selectCountry(b.dataset.iso));
    });
  }

  // ---------- 2. Regional Comps Summary
  function renderRegionalComps() {
    const d = GL.data; if (!d) return;
    const sum = d.regionalSummary || [];
    const cols = [
      {k: "gdpCur", lbl: "GDP YoY", dec: 1, suf: "%"},
      {k: "cpiLive", lbl: "CPI YoY", dec: 1, suf: "%"},
      {k: "unemp", lbl: "Unemp.", dec: 1, suf: "%"},
      {k: "policyRate", lbl: "Policy", dec: 2, suf: "%"},
      {k: "realRate", lbl: "Real rate", dec: 2, suf: "%", signed: true, color: true},
      {k: "y10", lbl: "10Y yield", dec: 2, suf: "%"},
      {k: "debtGdp", lbl: "Debt/GDP", dec: 0, suf: "%"},
      {k: "fiscalBal", lbl: "Fiscal/GDP", dec: 1, suf: "%", signed: true, color: true},
      {k: "currAcctGdp", lbl: "CA/GDP", dec: 1, suf: "%", signed: true, color: true},
      {k: "reerVs10yPct", lbl: "REER vs 10Y", dec: 1, suf: "%", signed: true},
      {k: "etfYtd", lbl: "ETF YTD", dec: 1, suf: "%", signed: true, color: true},
    ];
    $("regCompsTable").innerHTML = `<table class="pf-tbl gl-tbl">
      <thead><tr><th>Region / Tier (Median)</th><th class="num">N</th>${cols.map(c => `<th class="num">${esc(c.lbl)}</th>`).join("")}</tr></thead>
      <tbody>${sum.map((row, idx) => {
        const isTier = row.kind === "tier";
        const isOn = GL.scReg === row.label || (row.label === "Developed (DM)" && GL.scTier === "DM") || (row.label === "Emerging (EM)" && GL.scTier === "EM");
        const sep = idx > 0 && isTier && sum[idx - 1].kind !== "tier" ? " gl-sep-row" : "";
        return `<tr class="gl-reg-row${isOn ? " on" : ""}${sep}" data-label="${esc(row.label)}" data-kind="${esc(row.kind)}">
          <td><b>${esc(row.label)}</b></td>
          <td class="num muted">${row.count}</td>
          ${cols.map(c => {
            const v = row.medians?.[c.k];
            const tone = c.color && v != null ? cls(v) : "";
            return `<td class="num ${tone}">${fmtVal(v, c.dec, c.suf, c.signed)}</td>`;
          }).join("")}
        </tr>`;
      }).join("")}</tbody></table>`;

    $("regCompsTable").querySelectorAll(".gl-reg-row").forEach(tr => {
      tr.addEventListener("click", () => {
        const lbl = tr.dataset.label, kind = tr.dataset.kind;
        if (kind === "region") {
          GL.scReg = GL.scReg === lbl ? "All" : lbl;
          GL.scTier = "All";
        } else if (lbl === "Developed (DM)") {
          GL.scTier = GL.scTier === "DM" ? "All" : "DM";
          GL.scReg = "All";
        } else if (lbl === "Emerging (EM)") {
          GL.scTier = GL.scTier === "EM" ? "All" : "EM";
          GL.scReg = "All";
        } else {
          GL.scReg = "All";
          GL.scTier = "All";
        }
        syncSegs();
        savePrefs();
        renderRegionalComps();
        renderScorecard();
      });
    });
  }

  // ---------- 3. Country Comps Scorecard
  const COL_SETS = {
    overview: [
      {k: "cli", lbl: "OECD CLI", dec: 1, suf: ""},
      {k: "cli3m", lbl: "CLI 3M", dec: 2, suf: "", signed: true, color: true},
      {k: "gdpCur", lbl: "GDP YoY", dec: 1, suf: "%"},
      {k: "cpiLive", lbl: "CPI YoY", dec: 1, suf: "%"},
      {k: "unemp", lbl: "Unemp.", dec: 1, suf: "%"},
      {k: "policyRate", lbl: "Policy", dec: 2, suf: "%"},
      {k: "realRate", lbl: "Real rate", dec: 2, suf: "%", signed: true, color: true},
      {k: "y10", lbl: "10Y yield", dec: 2, suf: "%"},
      {k: "etfYtd", lbl: "ETF YTD", dec: 1, suf: "%", signed: true, color: true},
    ],
    rates: [
      {k: "policyRate", lbl: "Policy rate", dec: 2, suf: "%"},
      {k: "cpiLive", lbl: "CPI YoY", dec: 1, suf: "%"},
      {k: "realRate", lbl: "Real rate", dec: 2, suf: "%", signed: true, color: true},
      {k: "y10", lbl: "10Y yield", dec: 2, suf: "%"},
      {k: "termSpread", lbl: "10Y − Policy", dec: 2, suf: "%", signed: true, color: true},
      {k: "reer", lbl: "BIS REER", dec: 1, suf: ""},
      {k: "reerVs10yPct", lbl: "REER vs 10Y", dec: 1, suf: "%", signed: true},
    ],
    fiscal: [
      {k: "gdpCur", lbl: "GDP YoY", dec: 1, suf: "%"},
      {k: "gdpNext", lbl: "GDP Next Yr", dec: 1, suf: "%"},
      {k: "debtGdp", lbl: "Debt/GDP", dec: 0, suf: "%"},
      {k: "fiscalBal", lbl: "Fiscal/GDP", dec: 1, suf: "%", signed: true, color: true},
      {k: "currAcctGdp", lbl: "CA/GDP", dec: 1, suf: "%", signed: true, color: true},
      {k: "fxResMonths", lbl: "FX Res (mo)", dec: 1, suf: ""},
      {k: "tradeGdpPct", lbl: "Trade/GDP", dec: 0, suf: "%"},
    ],
    markets: [
      {k: "etfPrice", lbl: "ETF Price", dec: 2, suf: ""},
      {k: "etf1m", lbl: "ETF 1M", dec: 1, suf: "%", signed: true, color: true},
      {k: "etfYtd", lbl: "ETF YTD", dec: 1, suf: "%", signed: true, color: true},
      {k: "etf1y", lbl: "ETF 1Y", dec: 1, suf: "%", signed: true, color: true},
      {k: "gdpUsdT", lbl: "GDP ($T)", dec: 2, suf: ""},
      {k: "gdppcK", lbl: "GDP/cap ($k)", dec: 1, suf: ""},
      {k: "workingAgePct", lbl: "Work age %", dec: 1, suf: "%"},
    ],
  };

  function filteredCountries() {
    const all = GL.data?.countries || [];
    return all.filter(c => {
      if (GL.scReg !== "All" && c.region !== GL.scReg) return false;
      if (GL.scTier !== "All" && c.group !== GL.scTier) return false;
      return true;
    });
  }

  function renderScorecard() {
    const d = GL.data; if (!d) return;
    const cols = COL_SETS[GL.scCols] || COL_SETS.overview;
    const rows = filteredCountries().sort((a, b) => {
      const av = a[GL.scSort], bv = b[GL.scSort];
      if (av == null && bv == null) return a.name.localeCompare(b.name);
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === "string") return GL.scAsc ? av.localeCompare(bv) : bv.localeCompare(av);
      return GL.scAsc ? av - bv : bv - av;
    });

    $("scSub").textContent = `${rows.length} economies · click any column to sort · click + to compare (up to 4)`;

    const stats = computeStats(rows, cols.map(c => c.k));
    const statRows = [
      {key: "min", lbl: "Minimum"},
      {key: "p25", lbl: "25th percentile"},
      {key: "mean", lbl: "Mean"},
      {key: "median", lbl: "Median", bold: true},
      {key: "p75", lbl: "75th percentile"},
      {key: "max", lbl: "Maximum"},
    ];

    const arrow = k => GL.scSort === k ? (GL.scAsc ? " ↑" : " ↓") : "";

    $("scorecardTable").innerHTML = `<table class="pf-tbl gl-tbl">
      <thead><tr>
        <th style="width:32px"></th>
        <th class="gl-sort" data-k="name">Country${arrow("name")}</th>
        <th class="gl-sort" data-k="region">Region${arrow("region")}</th>
        <th>Phase</th>
        ${cols.map(c => `<th class="num gl-sort" data-k="${esc(c.k)}">${esc(c.lbl)}${arrow(c.k)}</th>`).join("")}
        <th class="num">ETF</th>
      </tr></thead>
      <tbody>
        ${rows.map(c => {
          const isCmp = GL.compare.includes(c.iso3);
          const ph = c.phase;
          return `<tr class="gl-sc-row${isCmp ? " on" : ""}" data-iso="${esc(c.iso3)}">
            <td><button class="gl-pin${isCmp ? " on" : ""}" data-iso="${esc(c.iso3)}" title="${isCmp ? "Remove from compare" : "Add to compare"}">${isCmp ? "✓" : "+"}</button></td>
            <td>
              <div class="gl-c-cell">
                <img class="gl-flag" src="/api/flag/${esc(c.iso2.toLowerCase())}" alt="" width="18" height="13" loading="lazy">
                <b>${esc(c.name)}</b>
                <span class="muted">${esc(c.iso3)}</span>
              </div>
            </td>
            <td class="muted">${esc(c.region)} <span class="gl-tier">${esc(c.group)}</span></td>
            <td>${ph ? `<span class="gl-phase-tag"><span class="gl-pdot" style="background:${PHASE_COLOR[ph]}"></span>${esc(ph)}</span>` : '<span class="muted">—</span>'}</td>
            ${cols.map(col => {
              const v = c[col.k];
              const tone = col.color && v != null ? cls(v) : "";
              return `<td class="num ${tone}">${fmtVal(v, col.dec, col.suf, col.signed)}</td>`;
            }).join("")}
            <td class="num"><a class="more" href="${quoteUrl(c.etf)}">${esc(c.etf)}</a></td>
          </tr>`;
        }).join("")}
      </tbody>
      <tfoot>
        ${statRows.map((sr, i) => `<tr class="gl-stat-row${i === 0 ? " first" : ""}${sr.bold ? " med" : ""}">
          <td></td>
          <td colspan="3">${esc(sr.lbl)}</td>
          ${cols.map(col => {
            const v = stats[col.k]?.[sr.key];
            return `<td class="num">${fmtVal(v, col.dec, col.suf, col.signed)}</td>`;
          }).join("")}
          <td></td>
        </tr>`).join("")}
      </tfoot>
    </table>`;

    $("scorecardTable").querySelectorAll("th.gl-sort").forEach(th => {
      th.addEventListener("click", () => {
        const k = th.dataset.k;
        if (GL.scSort === k) GL.scAsc = !GL.scAsc;
        else { GL.scSort = k; GL.scAsc = k === "name" || k === "region"; }
        savePrefs();
        renderScorecard();
      });
    });

    $("scorecardTable").querySelectorAll(".gl-pin").forEach(btn => {
      btn.addEventListener("click", e => {
        e.stopPropagation();
        toggleCompare(btn.dataset.iso);
      });
    });

    $("scorecardTable").querySelectorAll(".gl-sc-row").forEach(tr => {
      tr.addEventListener("click", e => {
        if (e.target.closest("a, button")) return;
        selectCountry(tr.dataset.iso);
      });
    });
  }

  function exportCsv() {
    const cols = COL_SETS[GL.scCols] || COL_SETS.overview;
    const rows = filteredCountries();
    const header = ["ISO3", "Country", "Region", "Tier", "Phase", ...cols.map(c => c.lbl), "ETF"];
    const lines = [header.join(",")];
    for (const c of rows) {
      const vals = [
        c.iso3,
        `"${String(c.name).replace(/"/g, '""')}"`,
        `"${c.region}"`,
        c.group,
        c.phase || "",
        ...cols.map(col => c[col.k] != null ? c[col.k] : ""),
        c.etf,
      ];
      lines.push(vals.join(","));
    }
    const blob = new Blob([lines.join("\n")], {type: "text/csv;charset=utf-8"});
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `goodwill-global-comps-${GL.scReg.toLowerCase().replace(/\s+/g, "-")}.csv`;
    document.body.append(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 30000);
  }

  // ---------- 4. Country Dossier & Head-to-Head Compare
  function renderCompare() {
    const d = GL.data; if (!d) return;
    const selected = GL.compare.map(byIso).filter(Boolean);
    if (!selected.length && d.countries.length) {
      selected.push(d.countries[0]);
      GL.compare = [d.countries[0].iso3];
    }

    // Pills
    $("cmpPills").innerHTML = selected.map((c, idx) => `
      <span class="gl-cmp-pill">
        <span class="gl-pdot" style="background:${CMP_PALETTE[idx % CMP_PALETTE.length]}"></span>
        <img src="/api/flag/${esc(c.iso2.toLowerCase())}" alt="" width="15" height="11">
        <b>${esc(c.iso3)}</b>
        ${selected.length > 1 ? `<button class="gl-pill-x" data-iso="${esc(c.iso3)}" aria-label="Remove ${esc(c.name)}">×</button>` : ""}
      </span>
    `).join("");

    $("cmpPills").querySelectorAll(".gl-pill-x").forEach(b => {
      b.addEventListener("click", () => toggleCompare(b.dataset.iso));
    });

    // Dropdown
    const addSel = $("cmpAdd");
    const avail = d.countries.filter(c => !GL.compare.includes(c.iso3));
    addSel.innerHTML = `<option value="">+ Add country…</option>` + avail.map(c => `<option value="${esc(c.iso3)}">${esc(c.name)} (${esc(c.iso3)})</option>`).join("");
    addSel.disabled = GL.compare.length >= 4;

    const primary = selected[0];
    const regSum = (d.regionalSummary || []).find(r => r.label === primary?.region);

    const sections = [
      {title: "Cyclical pulse", rows: [
        {k: "cli", lbl: "OECD CLI", dec: 2, suf: ""},
        {k: "cli3m", lbl: "CLI 3M momentum", dec: 2, suf: "", signed: true, color: true},
        {k: "bci", lbl: "Business confidence", dec: 2, suf: ""},
        {k: "cci", lbl: "Consumer confidence", dec: 2, suf: ""},
        {k: "gdpCur", lbl: `GDP growth (${d.year})`, dec: 1, suf: "%"},
        {k: "gdpNext", lbl: `GDP growth (${d.nextYear})`, dec: 1, suf: "%"},
        {k: "cpiLive", lbl: "Inflation (CPI / HICP)", dec: 1, suf: "%"},
        {k: "unemp", lbl: "Unemployment", dec: 1, suf: "%"},
      ]},
      {title: "Monetary & rates", rows: [
        {k: "policyRate", lbl: "Policy rate", dec: 2, suf: "%"},
        {k: "realRate", lbl: "Real policy rate", dec: 2, suf: "%", signed: true, color: true},
        {k: "y10", lbl: "10Y govt yield", dec: 2, suf: "%"},
        {k: "termSpread", lbl: "10Y − Policy spread", dec: 2, suf: "%", signed: true, color: true},
      ]},
      {title: "Structural & external", rows: [
        {k: "debtGdp", lbl: "Gross debt / GDP", dec: 0, suf: "%"},
        {k: "fiscalBal", lbl: "Fiscal balance / GDP", dec: 1, suf: "%", signed: true, color: true},
        {k: "currAcctGdp", lbl: "Current acct / GDP", dec: 1, suf: "%", signed: true, color: true},
        {k: "fxResMonths", lbl: "FX reserves (months)", dec: 1, suf: ""},
        {k: "workingAgePct", lbl: "Working-age pop (15–64)", dec: 1, suf: "%"},
        {k: "tradeGdpPct", lbl: "Trade openness / GDP", dec: 0, suf: "%"},
        {k: "gdpUsdT", lbl: "Nominal GDP ($T)", dec: 2, suf: ""},
      ]},
      {title: "Market link", rows: [
        {k: "reerVs10yPct", lbl: "BIS REER vs 10Y avg", dec: 1, suf: "%", signed: true},
        {k: "etf1m", lbl: "Country ETF 1M", dec: 1, suf: "%", signed: true, color: true},
        {k: "etfYtd", lbl: "Country ETF YTD", dec: 1, suf: "%", signed: true, color: true},
        {k: "etf1y", lbl: "Country ETF 1Y", dec: 1, suf: "%", signed: true, color: true},
      ]},
    ];

    $("cmpTable").innerHTML = `<table class="pf-tbl gl-tbl gl-cmp-tbl">
      <thead><tr>
        <th>Metric</th>
        ${selected.map(c => `<th class="num">${esc(c.name)}</th>`).join("")}
        <th class="num muted">${primary ? esc(primary.region) + " med" : "Reg med"}</th>
      </tr></thead>
      <tbody>
        <tr>
          <td>Equity ETF / CCY</td>
          ${selected.map(c => `<td class="num"><a class="more" href="${quoteUrl(c.etf)}">${esc(c.etf)}</a> <span class="muted">${esc(c.ccy)}</span></td>`).join("")}
          <td class="num muted">—</td>
        </tr>
        ${sections.map(sec => `
          <tr class="gl-sec-hdr"><td colspan="${selected.length + 2}">${esc(sec.title)}</td></tr>
          ${sec.rows.map(r => {
            const med = regSum?.medians?.[r.k];
            return `<tr>
              <td>${esc(r.lbl)}</td>
              ${selected.map(c => {
                const v = c[r.k];
                const tone = r.color && v != null ? cls(v) : "";
                return `<td class="num ${tone}">${fmtVal(v, r.dec, r.suf, r.signed)}</td>`;
              }).join("")}
              <td class="num muted">${fmtVal(med, r.dec, r.suf, r.signed)}</td>
            </tr>`;
          }).join("")}
        `).join("")}
      </tbody>
    </table>`;

    renderCompareChart(selected);
  }

  function renderCompareChart(selected) {
    const svg = $("cmpChart"), tip = $("cmpTip"), leg = $("cmpLegend");
    const kind = GL.cmpSeries;
    const field = kind === "cli" ? "cliSeries" : (kind === "bci" ? "bciSeries" : "reerSeries");
    const titles = {
      cli: "OECD Composite Leading Indicator (24M)",
      bci: "OECD Business Confidence Index (24M)",
      reer: "BIS Real Effective Exchange Rate (24M)",
    };
    $("cmpChartTitle").textContent = titles[kind] || "24-month trajectory";

    const activeSeries = selected
      .map((c, idx) => ({c, col: CMP_PALETTE[idx % CMP_PALETTE.length], pts: c[field] || []}))
      .filter(s => s.pts.length > 1);

    if (!activeSeries.length) {
      svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="13">No ${kind.toUpperCase()} history for selected countries</text>`;
      leg.innerHTML = "";
      return;
    }

    // Union of sorted dates
    const dateSet = new Set();
    for (const s of activeSeries) for (const p of s.pts) dateSet.add(p.t);
    const dates = [...dateSet].sort();
    const dateIdx = new Map(dates.map((t, i) => [t, i]));

    const allVals = activeSeries.flatMap(s => s.pts.map(p => p.v));
    const lo = Math.min(...allVals), hi = Math.max(...allVals);
    const pad = (hi - lo) * 0.1 || 1;
    const yMin = lo - pad, yMax = hi + pad;

    const W = svg.clientWidth || 560, H = 300, L = 46, R = 16, T = 16, B = 28;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const X = i => L + (i / Math.max(1, dates.length - 1)) * (W - L - R);
    const Y = v => T + (1 - (v - yMin) / (yMax - yMin)) * (H - T - B);

    let html = "";
    for (let k = 0; k <= 4; k++) {
      const v = yMin + (yMax - yMin) * (k / 4);
      const y = Y(v);
      html += `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}"/>`;
      html += `<text class="gl-ax" x="${L - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end">${num(v, 1)}</text>`;
    }
    if (yMin < 100 && yMax > 100) {
      const y100 = Y(100);
      html += `<line class="gl-axis-ref" x1="${L}" x2="${W - R}" y1="${y100.toFixed(1)}" y2="${y100.toFixed(1)}"/>`;
    }
    const tickIdxs = [0, Math.floor((dates.length - 1) / 2), dates.length - 1];
    for (const ti of tickIdxs) {
      const anchor = ti === 0 ? "start" : (ti === dates.length - 1 ? "end" : "middle");
      html += `<text class="gl-ax" x="${X(ti).toFixed(1)}" y="${H - 6}" text-anchor="${anchor}">${esc(dates[ti])}</text>`;
    }

    for (const s of activeSeries) {
      const dPath = s.pts.map((p, idx) => `${idx ? "L" : "M"}${X(dateIdx.get(p.t)).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(" ");
      html += `<path d="${dPath}" fill="none" stroke="${s.col}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
    html += `<line id="cmpCross" class="gl-axis-ref" x1="0" x2="0" y1="${T}" y2="${H - B}" style="display:none"/>`;
    svg.innerHTML = html;
    drawIn(svg, kind + ":" + activeSeries.map(s => s.c.iso3).join(","));

    leg.innerHTML = activeSeries.map(s => {
      const last = s.pts[s.pts.length - 1];
      return `<span><i style="background:${s.col}"></i>${esc(s.c.iso3)} (${num(last.v, 1)})</span>`;
    }).join("");

    // Register for Excel/PPTX export
    const exportSeries = activeSeries.map(s => {
      const byT = new Map(s.pts.map(p => [p.t, p.v]));
      return {name: s.c.name, values: dates.map(t => byT.has(t) ? byT.get(t) : null)};
    });
    registerChart(svg, {title: titles[kind], x: dates, series: exportSeries, dec: 2});

    // Hover crosshair
    const cross = $("cmpCross");
    svg.onmousemove = e => {
      const rect = svg.getBoundingClientRect();
      const mx = ((e.clientX - rect.left) / rect.width) * W;
      const idx = Math.max(0, Math.min(dates.length - 1, Math.round(((mx - L) / (W - L - R)) * (dates.length - 1))));
      const dt = dates[idx];
      const cx = X(idx);
      if (cross) {
        cross.setAttribute("x1", cx.toFixed(1));
        cross.setAttribute("x2", cx.toFixed(1));
        cross.style.display = "block";
      }
      const lines = activeSeries.map(s => {
        const pt = s.pts.find(p => p.t === dt);
        return `<div><span class="gl-pdot" style="background:${s.col}"></span> <b>${esc(s.c.iso3)}</b>: ${pt ? num(pt.v, 2) : "—"}</div>`;
      }).join("");
      tip.innerHTML = `<div class="muted" style="margin-bottom:2px">${esc(dt)}</div>${lines}`;
      tip.style.display = "block";
      tip.style.left = Math.min(rect.width - 170, Math.max(8, e.clientX - rect.left + 12)) + "px";
      tip.style.top = "10px";
    };
    svg.onmouseleave = () => {
      tip.style.display = "none";
      if (cross) cross.style.display = "none";
    };
  }

  // ---------- Controls & Boot
  function syncSegs() {
    const sync = (id, attr, val) => {
      const el = $(id);
      if (!el) return;
      el.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset[attr] === val));
    };
    sync("quadMetric", "m", GL.quadMetric);
    sync("quadMom", "w", GL.quadMom);
    sync("quadReg", "r", GL.quadReg);
    sync("scReg", "r", GL.scReg);
    sync("scTier", "g", GL.scTier);
    sync("scCols", "c", GL.scCols);
    sync("cmpSeries", "s", GL.cmpSeries);
  }

  function bindSeg(id, attr, prop, cb) {
    const el = $(id);
    if (!el) return;
    el.querySelectorAll("button").forEach(b => {
      b.addEventListener("click", () => {
        GL[prop] = b.dataset[attr];
        syncSegs();
        savePrefs();
        cb();
      });
    });
  }

  async function loadAtlas() {
    try {
      const d = await getJSON("/api/global/atlas");
      GL.data = d;
      $("glAsOf").textContent = `Updated through ${d.asOf} · ${d.countries.length} economies · 5 regions`;
      renderQuadrant();
      renderRegionalComps();
      renderScorecard();
      renderCompare();
      refetchIfStale(d, "global-atlas", loadAtlas);
    } catch {
      $("regCompsTable").innerHTML = `<div class="empty">Couldn't load Global Macro Atlas right now.</div>`;
      $("scorecardTable").innerHTML = `<div class="empty">Couldn't load country scorecard right now.</div>`;
    }
  }

  initHeader();
  mktStatus();
  syncSegs();

  bindSeg("quadMetric", "m", "quadMetric", renderQuadrant);
  bindSeg("quadMom", "w", "quadMom", renderQuadrant);
  bindSeg("quadReg", "r", "quadReg", renderQuadrant);
  bindSeg("scReg", "r", "scReg", () => { renderRegionalComps(); renderScorecard(); });
  bindSeg("scTier", "g", "scTier", () => { renderRegionalComps(); renderScorecard(); });
  bindSeg("scCols", "c", "scCols", renderScorecard);
  bindSeg("cmpSeries", "s", "cmpSeries", () => {
    const selected = GL.compare.map(byIso).filter(Boolean);
    renderCompareChart(selected);
  });

  $("cmpAdd").addEventListener("change", e => {
    if (e.target.value) {
      selectCountry(e.target.value);
      e.target.value = "";
    }
  });
  $("glCsvBtn").addEventListener("click", exportCsv);

  window.addEventListener("resize", () => {
    if (GL.data) {
      renderQuadrant();
      renderCompareChart(GL.compare.map(byIso).filter(Boolean));
    }
  });

  loadAtlas();
})();
