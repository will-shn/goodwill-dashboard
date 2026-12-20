import {registerChart} from "/lib/export.js";
import {$, cls, esc, flagImg, getJSON, marketOpen, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const SV = {d: null, grp: "all", base: "USD", quoteCodes: new Set(["US", "AR", "BR", "MX", "TR", "CO", "ZA", "DE", "FR", "IT", "GB"])};

function renderTable() {
  const rows = (SV.d?.countries || []).filter(c => SV.grp === "all" || c.group === SV.grp);
  const key = SV.base === "USD" ? "pickupUsd" : "pickupCad";
  $("svTable").innerHTML = `<thead><tr><th scope="col">Country</th><th scope="col">10Y Yield</th><th scope="col">Policy</th><th scope="col">CPI</th><th scope="col">Real 10Y</th><th scope="col">Hedged (${SV.base})</th><th scope="col">Pickup</th><th scope="col">Debt/GDP</th><th scope="col">Fiscal Bal</th><th scope="col">REER (z)</th></tr></thead><tbody>`
    + rows.map(c => {
      const pk = c[key];
      const pBp = pk?.pickupBp;
      const hi = pBp != null ? Math.min(28, Math.round(Math.abs(pBp) / 10)) : 0;
      const pCls = pBp == null ? "" : pBp >= 0 ? "tw-heat-pos" : "tw-heat-neg";
      const hasPage = SV.quoteCodes.has(c.code);
      return `<tr${hasPage ? ` class="click" data-cc="${esc(c.code)}"` : ""}>
        <td>${flagImg(c.code.toLowerCase(), 16)} <b>${esc(c.name)}</b> <span class="muted">${esc(c.ccy)}</span>${hasPage ? ` <span class="chip" style="font-size:10px;padding:1px 6px">Bonds ›</span>` : ""}</td>
        <td><b>${c.y10 != null ? num(c.y10, 2) + "%" : "—"}</b></td>
        <td class="muted">${c.policyRate != null ? num(c.policyRate, 2) + "%" : "—"}</td>
        <td class="muted">${c.cpi != null ? num(c.cpi, 1) + "%" : "—"}</td>
        <td class="${cls(c.real10)}">${c.real10 != null ? num(c.real10, 2) + "%" : "—"}</td>
        <td>${pk ? num(pk.hedgedYield, 2) + "%" : "—"}</td>
        <td class="${pCls}" style="--hi:${hi}%">${pBp != null ? `${pBp >= 0 ? "+" : "−"}${num(Math.abs(pBp), 0)} bp` : "—"}</td>
        <td class="muted">${c.debtGdp != null ? num(c.debtGdp, 0) + "%" : "—"}</td>
        <td class="${cls(c.fiscalBal)}">${c.fiscalBal != null ? num(c.fiscalBal, 1) + "%" : "—"}</td>
        <td class="muted">${c.reer != null ? `${num(c.reer, 1)} (${c.reerZ >= 0 ? "+" : ""}${num(c.reerZ, 1)})` : "—"}</td>
      </tr>`;
    }).join("") + "</tbody>";
  $("svTable").querySelectorAll("tr.click[data-cc]").forEach(tr => {
    tr.onclick = () => { location.href = `/country.html?c=${encodeURIComponent(tr.dataset.cc)}`; };
  });
}

function drawEmChart() {
  const svg = $("emSvg"), tip = $("emTip");
  const pts = SV.d?.em?.series || [];
  if (!svg || !pts.length) return;
  const W = svg.clientWidth || 560, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 16, b: 26, l: 42};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const lines = [
    {sym: "EMB", name: "EMB (Hard)", color: "var(--accent)"},
    {sym: "EMLC", name: "EMLC (Local)", color: "var(--up)"},
    {sym: "CEMB", name: "CEMB (Corp)", color: "#ff9f0a"},
  ];
  const all = lines.flatMap(l => pts.map(p => p[l.sym])).filter(v => v != null);
  if (!all.length) return;
  let lo = Math.min(...all), hi = Math.max(...all);
  const sp = Math.max(1, hi - lo);
  lo -= sp * 0.08; hi += sp * 0.08;
  const xAt = i => pad.l + (pts.length === 1 ? iw / 2 : (i / (pts.length - 1)) * iw);
  const yAt = v => pad.t + ih - ((v - lo) / (hi - lo)) * ih;

  let out = "";
  for (let k = 0; k <= 4; k++) {
    const v = lo + (hi - lo) * (k / 4), y = yAt(v);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(v, 1)}%</text>`;
  }
  const step = Math.max(1, Math.floor((pts.length - 1) / 4));
  pts.forEach((p, i) => {
    if (i % step === 0 || i === pts.length - 1) out += `<text x="${xAt(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="10">${esc(p.t.slice(0, 7))}</text>`;
  });
  lines.forEach(l => {
    let d = "";
    pts.forEach((p, i) => { if (p[l.sym] != null) d += `${d ? "L" : "M"}${xAt(i).toFixed(1)} ${yAt(p[l.sym]).toFixed(1)} `; });
    if (d) out += `<path d="${d}" fill="none" stroke="${l.color}" stroke-width="2"/>`;
  });
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, "EM Hard vs Local Debt (1Y)", "Sovereigns");

  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const idx = Math.max(0, Math.min(pts.length - 1, Math.round(((e.clientX - r.left - pad.l) / iw) * (pts.length - 1))));
    const p = pts[idx];
    tip.innerHTML = `<b>${esc(p.t)}</b>` + lines.map(l => p[l.sym] != null ? `<div>${esc(l.name)}: ${p[l.sym] >= 0 ? "+" : "−"}${num(Math.abs(p[l.sym]), 2)}%</div>` : "").join("");
    tip.style.left = Math.min(r.width - 70, Math.max(70, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => { tip.style.opacity = "0"; };
}

async function load() {
  try {
    const d = await getJSON("/api/sovereigns/overview");
    SV.d = d;
    refetchIfStale(d, "sovereigns", load);
    $("svMeta").textContent = `OECD/FRED, BIS SDMX & IMF WEO · As of ${d.asOf}`;
    $("svSpreads").innerHTML = (d.spreads || []).map(s => `<div class="tw-kpi">
      <div class="k">${esc(s.label)}</div>
      <div class="v">${s.bp >= 0 ? "+" : "−"}${num(Math.abs(s.bp), 0)} bp</div>
      <div class="d muted">10Y sovereign spread</div>
    </div>`).join("");
    renderTable();
    drawEmChart();

    $("emTable").innerHTML = `<thead><tr><th scope="col">Symbol</th><th scope="col">Name</th><th scope="col">Type</th><th scope="col">Price</th><th scope="col">1M</th><th scope="col">1Y</th></tr></thead><tbody>`
      + (d.em?.rows || []).map(r => `<tr style="cursor:pointer" data-href="${quoteUrl(r.symbol)}">
        <td><b>${esc(r.symbol)}</b></td>
        <td>${esc(r.name)}</td>
        <td class="muted">${esc(r.kind)}</td>
        <td>${num(r.price, 2)}</td>
        <td class="${cls(r.r1m)}">${r.r1m != null ? `${r.r1m >= 0 ? "+" : "−"}${num(Math.abs(r.r1m), 2)}%` : "—"}</td>
        <td class="${cls(r.r1y)}"><b>${r.r1y != null ? `${r.r1y >= 0 ? "+" : "−"}${num(Math.abs(r.r1y), 2)}%` : "—"}</b></td>
      </tr>`).join("") + "</tbody>";
    $("emTable").onclick = e => { const tr = e.target.closest("tr[data-href]"); if (tr) location.href = tr.dataset.href; };
  } catch {
    $("svMeta").textContent = "Failed to load global sovereigns";
  }
}

$("svGrp").addEventListener("click", e => {
  const b = e.target.closest("button[data-g]"); if (!b) return;
  SV.grp = b.dataset.g;
  document.querySelectorAll("#svGrp button").forEach(x => x.classList.toggle("on", x === b));
  renderTable();
});
$("svBase").addEventListener("click", e => {
  const b = e.target.closest("button[data-b]"); if (!b) return;
  SV.base = b.dataset.b;
  document.querySelectorAll("#svBase button").forEach(x => x.classList.toggle("on", x === b));
  renderTable();
});

async function loadCountryBar() {
  try {
    const res = await getJSON("/api/sovereigns/countries");
    const list = res.countries || [];
    SV.quoteCodes = new Set(list.map(c => c.code));
    const el = $("svCountryBar");
    if (el) {
      el.innerHTML = `<span class="muted" style="font-size:12px;align-self:center;margin-right:4px">Country bond quotes:</span>`
        + list.map(c => `<a class="chip-link" href="/country.html?c=${encodeURIComponent(c.code)}">${flagImg(c.code.toLowerCase(), 14)} ${esc(c.name)} <span class="muted">${esc(c.sp)}</span></a>`).join("");
    }
  } catch {}
}

initHeader();
marketOpen();
loadCountryBar();
load();
