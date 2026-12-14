import {drawChart} from "/lib/charts.js";
import {registerChart} from "/lib/export.js";
import {$, cls, esc, getJSON, marketOpen, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {drawIn} from "/lib/motion.js";

// Cross-Asset & Regimes page (/crossasset.html)
(() => {
  const CA = {
    corr: null, corrWin: "90D", regKey: "spx_tlt",
    liq: null,
    cot: null, cotGrp: "All", cotSel: null,
    sov: null, sovSort: "gdpCur", sovAsc: false,
  };

  function mktStatus() {
    const open = marketOpen();
    $("mktDot").classList.toggle("open", open);
    $("mktText").textContent = open ? "Markets open" : "Markets closed";
  }

  // ---------- 1. Correlations & Regimes
  async function loadCorrelations() {
    try {
      const d = await getJSON("/api/cross/correlations");
      CA.corr = d;
      $("caAsOf").textContent = `Updated through ${d.asOf}`;
      renderCorrMatrix();
      renderRegimeChart();
      refetchIfStale(d, "cross-corr", loadCorrelations);
    } catch {
      $("corrMatrix").innerHTML = `<div class="empty">Couldn't load cross-asset correlations right now.</div>`;
    }
  }

  function corrBg(v, diag) {
    if (diag) return "background:var(--bg);color:var(--muted)";
    if (v == null) return "";
    const a = Math.round(Math.min(Math.abs(v), 1) * 42);
    const col = v >= 0 ? "#0a84ff" : "#ff453a";
    return `background:color-mix(in srgb, ${col} ${a}%, transparent)`;
  }

  function renderCorrMatrix() {
    const d = CA.corr; if (!d) return;
    const assets = d.assets || [], mat = d.matrices?.[CA.corrWin] || [];
    $("corrMatrix").innerHTML = `<table class="pf-tbl corr-tbl">
      <thead><tr><th>Asset</th>${assets.map(a => `<th title="${esc(a.label)}">${esc(a.symbol.replace(".TO", "").replace("-Y.NYB", "").replace("=F", "").replace("=X", "").replace("-USD", ""))}</th>`).join("")}</tr></thead>
      <tbody>${assets.map((a, i) => `<tr>
        <td><a href="${quoteUrl(a.symbol)}"><b>${esc(a.label)}</b></a></td>
        ${assets.map((b, j) => {
          const v = mat[i]?.[j];
          return `<td style="${corrBg(v, i === j)}">${v != null ? num(v, 2) : "—"}</td>`;
        }).join("")}
      </tr>`).join("")}</tbody></table>`;
  }

  function renderRegimeChart() {
    const pts = CA.corr?.regimes?.[CA.regKey] || [];
    const svg = $("regChart"), tip = $("regTip");
    if (!pts.length) { svg.innerHTML = ""; return; }
    const seriesPts = pts.map(p => ({t: p.t, c: p.v}));
    const titles = {
      spx_tlt: "S&P 500 vs US 20Y+ Treasuries (60D corr)",
      spx_dxy: "S&P 500 vs US Dollar Index (60D corr)",
      spx_gold: "S&P 500 vs Gold (60D corr)",
      oil_cad: "WTI Crude vs USD/CAD (60D corr)",
    };
    drawChart(svg, tip, seriesPts, {
      height: 220, animate: true, name: titles[CA.regKey] || "60D Correlation",
      title: titles[CA.regKey] || "Rolling 60D Correlation", decimals: 2, color: "#0a84ff",
      baseline: 0, baselineLabel: "0.00",
    });
  }

  // ---------- 2. US Net Liquidity & Plumbing
  async function loadLiquidity() {
    try {
      const d = await getJSON("/api/cross/liquidity");
      CA.liq = d;
      renderLiquidity();
      refetchIfStale(d, "cross-liq", loadLiquidity);
    } catch {
      $("liqTiles").innerHTML = `<div class="empty">Couldn't load liquidity series right now.</div>`;
    }
  }

  function renderLiquidity() {
    const d = CA.liq; if (!d) return;
    const p = d.plumbing || {};
    const tile = (l, v, s = "", tone = "") => `<div class="pf-t"><span>${esc(l)}</span><b class="${tone}">${v}</b>${s ? `<small>${esc(s)}</small>` : ""}</div>`;
    $("liqTiles").innerHTML = [
      tile("US Net Liquidity", p.netLiquidityT != null ? "$" + num(p.netLiquidityT, 2) + "T" : "—",
           p.netLiqChg4wB != null ? `${p.netLiqChg4wB >= 0 ? "+" : "−"}$${num(Math.abs(p.netLiqChg4wB), 0)}B over 4 wks` : "WALCL − TGA − RRP", cls(p.netLiqChg4wB)),
      tile("Fed Balance Sheet", p.fedAssetsT != null ? "$" + num(p.fedAssetsT, 2) + "T" : "—", "Total SOMA / WALCL"),
      tile("Treasury TGA Cash", p.tgaB != null ? "$" + num(p.tgaB, 0) + "B" : "—", p.tgaDate ? `As of ${p.tgaDate}` : "Daily Treasury Statement"),
      tile("NY Fed ON RRP", p.onRrpB != null ? "$" + num(p.onRrpB, 1) + "B" : "—", p.onRrpDate ? `As of ${p.onRrpDate}` : "Overnight Reverse Repo"),
      tile("SOFR / Spread", p.sofr != null ? num(p.sofr, 2) + "%" : "—",
           [p.sofrVolB != null ? `Vol $${num(p.sofrVolB, 0)}B` : "", p.sofrEffrBp != null ? `SOFR−EFFR ${p.sofrEffrBp >= 0 ? "+" : ""}${p.sofrEffrBp} bp` : ""].filter(Boolean).join(" · ")),
      tile("US Public Debt", p.usDebtT != null ? "$" + num(p.usDebtT, 2) + "T" : "—",
           p.usPublicDebtT != null ? `$${num(p.usPublicDebtT, 2)}T held by public` : "Debt to the Penny"),
    ].join("");

    const pts = d.series || [];
    const svg = $("liqChart"), tip = $("liqTip");
    if (pts.length < 5) { svg.innerHTML = ""; return; }
    const W = svg.clientWidth || 860, H = 300, L = 54, R = 56, T = 14, Bm = 26;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const aVals = pts.map(x => x.netLiq), bVals = pts.map(x => x.spx);
    const padRange = arr => { const lo = Math.min(...arr), hi = Math.max(...arr), pad = (hi - lo) * 0.08 || 1; return [lo - pad, hi + pad]; };
    const [la, ha] = padRange(aVals), [lb, hb] = padRange(bVals);
    const X = i => L + (i / (pts.length - 1)) * (W - L - R);
    const YA = v => T + (1 - (v - la) / (ha - la)) * (H - T - Bm);
    const YB = v => T + (1 - (v - lb) / (hb - lb)) * (H - T - Bm);
    const pathA = pts.map((x, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${YA(x.netLiq).toFixed(1)}`).join(" ");
    const pathB = pts.map((x, i) => `${i ? "L" : "M"}${X(i).toFixed(1)} ${YB(x.spx).toFixed(1)}`).join(" ");

    let grid = "";
    for (let k = 0; k <= 4; k++) {
      const va = la + (ha - la) * (k / 4), vb = lb + (hb - lb) * (k / 4), y = YA(va);
      grid += `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${y}" y2="${y}"/>`
            + `<text class="ax" x="${L - 6}" y="${y + 3}" text-anchor="end" style="fill:#0a84ff">$${num(va, 2)}T</text>`
            + `<text class="ax" x="${W - R + 6}" y="${y + 3}" style="fill:#ff9f0a">${num(vb, 0)}</text>`;
    }
    const step = Math.max(1, Math.floor(pts.length / 6));
    for (let i = 0; i < pts.length; i += step) {
      grid += `<text class="ax" x="${X(i)}" y="${H - 6}" text-anchor="middle">${esc(pts[i].t.slice(0, 7))}</text>`;
    }
    svg.innerHTML = grid
      + `<path d="${pathB}" fill="none" stroke="#ff9f0a" stroke-width="1.8" stroke-linejoin="round"/>`
      + `<path d="${pathA}" fill="none" stroke="#0a84ff" stroke-width="2.2" stroke-linejoin="round"/>`
      + `<line class="cx" y1="${T}" y2="${H - Bm}" stroke="var(--text-3)" opacity="0"/>`;
    drawIn(svg, "liq");

    registerChart(svg, {
      title: "US Net Liquidity vs S&P 500", kind: "line", x: pts.map(x => x.t), dec: 2,
      series: [{name: "US Net Liquidity ($T)", values: aVals}, {name: "S&P 500", values: bVals, axis: 2}],
    });

    svg.onmousemove = e => {
      const rect = svg.getBoundingClientRect(), relX = (e.clientX - rect.left) / rect.width * W;
      const idx = Math.max(0, Math.min(pts.length - 1, Math.round((relX - L) / (W - L - R) * (pts.length - 1))));
      const row = pts[idx], cx = svg.querySelector(".cx");
      cx.setAttribute("x1", X(idx)); cx.setAttribute("x2", X(idx)); cx.setAttribute("opacity", 1);
      tip.innerHTML = `<b>${esc(row.t)}</b><br><span style="color:#0a84ff">●</span> Net Liquidity <b>$${num(row.netLiq, 2)}T</b> <small class="muted">(Fed $${num(row.fed, 2)}T − TGA $${num(row.tga, 2)}T − RRP $${num(row.rrp, 2)}T)</small><br><span style="color:#ff9f0a">●</span> S&amp;P 500 <b>${num(row.spx, 0)}</b>`;
      tip.style.left = Math.min(Math.max(X(idx) / W * rect.width, 120), rect.width - 120) + "px";
      tip.style.opacity = 1;
    };
    svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelector(".cx")?.setAttribute("opacity", 0); };
  }

  // ---------- 3. CFTC COT Positioning
  async function loadCot() {
    try {
      const d = await getJSON("/api/cross/cot");
      CA.cot = d;
      if (d.reportDate) $("cotSub").textContent = `CFTC report as of ${d.reportDate} · Non-commercial (speculative) net positioning`;
      CA.cotSel = d.contracts?.[0]?.code || null;
      renderCot();
      refetchIfStale(d, "cross-cot", loadCot);
    } catch {
      $("cotTable").innerHTML = `<div class="empty">Couldn't load CFTC positioning data right now.</div>`;
    }
  }

  function renderCot() {
    const d = CA.cot; if (!d) return;
    const rows = (d.contracts || []).filter(c => CA.cotGrp === "All" || c.group === CA.cotGrp);
    if (!rows.some(r => r.code === CA.cotSel) && rows.length) CA.cotSel = rows[0].code;

    $("cotTable").innerHTML = `<table class="pf-tbl">
      <thead><tr><th>Contract</th><th>Net Spec</th><th>1W Chg</th><th>% OI</th><th>3Y Pctile</th><th>Signal</th></tr></thead>
      <tbody>${rows.map(r => {
        const sigCls = r.signal === "Crowded Long" ? "up" : r.signal === "Crowded Short" ? "down" : "flat";
        return `<tr class="cot-row ${r.code === CA.cotSel ? "comps-tgt" : ""}" data-code="${esc(r.code)}" style="cursor:pointer">
          <td><b>${esc(r.name)}</b> <small class="muted">${esc(r.group)}</small></td>
          <td class="${cls(r.netSpec)}">${r.netSpec >= 0 ? "+" : "−"}${num(Math.abs(r.netSpec), 0)}</td>
          <td class="${cls(r.chg1w)}">${r.chg1w >= 0 ? "+" : "−"}${num(Math.abs(r.chg1w), 0)}</td>
          <td class="${cls(r.pctOi)}">${pct(r.pctOi)}</td>
          <td><div class="pct-bar"><i style="width:${r.percentile3y}%"></i></div> <small>${num(r.percentile3y, 0)}%</small></td>
          <td><span class="badge ${sigCls}">${esc(r.signal)}</span></td>
        </tr>`;
      }).join("")}</tbody></table>`;

    $("cotTable").querySelectorAll(".cot-row").forEach(tr => tr.onclick = () => {
      CA.cotSel = tr.dataset.code;
      renderCot();
    });
    renderCotChart();
  }

  function renderCotChart() {
    const c = (CA.cot?.contracts || []).find(x => x.code === CA.cotSel);
    if (!c || !c.series?.length) { $("cotChart").innerHTML = ""; return; }
    $("cotChartTitle").innerHTML = `<b>${esc(c.name)}</b> — Net Speculative % of Open Interest (3Y weekly) · <a href="${quoteUrl(c.symbols[0])}">Open quote ›</a>`;
    drawChart($("cotChart"), $("cotTip"), c.series.map(p => ({t: p.t, c: p.pctOi})), {
      height: 240, animate: true, name: `${c.name} Net % OI`, title: `${c.name} COT Net % OI`,
      decimals: 1, color: c.pctOi >= 0 ? "#30d158" : "#ff453a", baseline: 0, baselineLabel: "0%",
    });
  }

  // ---------- 4. Global Sovereign Scorecard
  async function loadSovereign() {
    try {
      const d = await getJSON("/api/cross/sovereign");
      CA.sov = d;
      $("sovSub").textContent = `${d.source} · ${d.year} & ${d.nextYear} forecasts (click any column header to sort)`;
      renderSovereign();
      refetchIfStale(d, "cross-sov", loadSovereign);
    } catch {
      $("sovTable").innerHTML = `<div class="empty">Couldn't load IMF sovereign scorecard right now.</div>`;
    }
  }

  function renderSovereign() {
    const d = CA.sov; if (!d) return;
    const cols = [
      ["gdpCur", `GDP ${d.year}`],
      ["gdpNext", `GDP ${d.nextYear}`],
      ["cpiCur", `CPI ${d.year}`],
      ["cpiNext", `CPI ${d.nextYear}`],
      ["unemp", "Unemp."],
      ["debtGdp", "Debt / GDP"],
      ["currAcctGdp", "Curr. Acct / GDP"],
    ];
    const rows = [...(d.rows || [])].sort((a, b) => {
      const va = a[CA.sovSort] ?? -999, vb = b[CA.sovSort] ?? -999;
      return CA.sovAsc ? va - vb : vb - va;
    });
    const fPct = (v, signedMode = false) => v == null ? "—" : (signedMode ? pct(v) : num(v, 1) + "%");
    $("sovTable").innerHTML = `<table class="pf-tbl">
      <thead><tr><th>Economy</th>${cols.map(([k, lbl]) => `<th data-sk="${k}" style="cursor:pointer">${esc(lbl)}${CA.sovSort === k ? (CA.sovAsc ? " ▲" : " ▼") : ""}</th>`).join("")}</tr></thead>
      <tbody>${rows.map(r => `<tr>
        <td><b>${esc(r.country)}</b> <span class="muted">${esc(r.currency)}</span></td>
        <td class="${cls(r.gdpCur)}"><b>${fPct(r.gdpCur)}</b></td>
        <td class="${cls(r.gdpNext)}">${fPct(r.gdpNext)}</td>
        <td>${fPct(r.cpiCur)}</td>
        <td>${fPct(r.cpiNext)}</td>
        <td>${fPct(r.unemp)}</td>
        <td class="${r.debtGdp > 100 ? "down" : ""}">${fPct(r.debtGdp)}</td>
        <td class="${cls(r.currAcctGdp)}">${fPct(r.currAcctGdp, true)}</td>
      </tr>`).join("")}</tbody></table>`;

    $("sovTable").querySelectorAll("th[data-sk]").forEach(th => th.onclick = () => {
      const k = th.dataset.sk;
      if (CA.sovSort === k) CA.sovAsc = !CA.sovAsc; else { CA.sovSort = k; CA.sovAsc = false; }
      renderSovereign();
    });
  }

  // ---------- Init & Wire
  initHeader();
  mktStatus();
  $("corrWin").addEventListener("click", e => {
    const b = e.target.closest("button[data-w]"); if (!b) return;
    $("corrWin").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    CA.corrWin = b.dataset.w; renderCorrMatrix();
  });
  $("regPick").addEventListener("click", e => {
    const b = e.target.closest("button[data-k]"); if (!b) return;
    $("regPick").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    CA.regKey = b.dataset.k; renderRegimeChart();
  });
  $("cotGrp").addEventListener("click", e => {
    const b = e.target.closest("button[data-g]"); if (!b) return;
    $("cotGrp").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
    CA.cotGrp = b.dataset.g; renderCot();
  });

  loadCorrelations();
  loadLiquidity();
  loadCot();
  loadSovereign();
  window.addEventListener("resize", () => { if (CA.corr) renderRegimeChart(); if (CA.liq) renderLiquidity(); if (CA.cot) renderCotChart(); });
})();
