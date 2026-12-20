import {registerChart} from "/lib/export.js";
import {$, cls, esc, getJSON, marketOpen, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const CR = {d: null, range: "2Y", mode: "ig_hy"};
const DAYS = {"1Y": 252, "2Y": 504, "5Y": 1260};

function drawMulti(svg, tip, labels, series, unit = " bp", dec = 0) {
  if (!svg || !labels.length) return;
  const W = svg.clientWidth || 560, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 16, b: 26, l: 44};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const all = series.flatMap(s => s.vals).filter(v => v != null && isFinite(v));
  if (!all.length) return;
  let lo = Math.min(...all), hi = Math.max(...all);
  const sp = Math.max(1e-3, hi - lo);
  lo -= sp * 0.08; hi += sp * 0.08;
  const xAt = i => pad.l + (labels.length === 1 ? iw / 2 : (i / (labels.length - 1)) * iw);
  const yAt = v => pad.t + ih - ((v - lo) / (hi - lo)) * ih;

  let out = "";
  for (let k = 0; k <= 4; k++) {
    const v = lo + (hi - lo) * (k / 4), y = yAt(v);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(v, dec)}</text>`;
  }
  const step = Math.max(1, Math.floor((labels.length - 1) / 4));
  labels.forEach((l, i) => {
    if (i % step === 0 || i === labels.length - 1) {
      out += `<text x="${xAt(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="10">${esc(l.slice(0, 7))}</text>`;
    }
  });
  for (const s of series) {
    let d = "";
    s.vals.forEach((v, i) => { if (v != null) d += `${d ? "L" : "M"}${xAt(i).toFixed(1)} ${yAt(v).toFixed(1)} `; });
    if (d) out += `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2" stroke-linejoin="round"/>`;
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  if (tip) {
    svg.onmousemove = e => {
      const r = svg.getBoundingClientRect();
      const idx = Math.max(0, Math.min(labels.length - 1, Math.round(((e.clientX - r.left - pad.l) / iw) * (labels.length - 1))));
      tip.innerHTML = `<b>${esc(labels[idx])}</b>` + series.map(s => s.vals[idx] != null ? `<div>${esc(s.name)}: ${num(s.vals[idx], dec)}${esc(unit)}</div>` : "").join("");
      tip.style.left = Math.min(r.width - 70, Math.max(70, e.clientX - r.left)) + "px";
      tip.style.opacity = "1";
    };
    svg.onmouseleave = () => { tip.style.opacity = "0"; };
  }
}

function drawOasChart() {
  const hist = (CR.d?.history || []).slice(-(DAYS[CR.range] || 504));
  const thin = hist.filter((_, i, a) => i % Math.max(1, Math.floor(a.length / 240)) === 0 || i === a.length - 1);
  const series = CR.mode === "ig_hy"
    ? [{name: "US IG", color: "var(--accent)", vals: thin.map(x => x.ig)}, {name: "US HY", color: "#ff9f0a", vals: thin.map(x => x.hy)}]
    : [
        {name: "US IG", color: "var(--accent)", vals: thin.map(x => x.ig)},
        {name: "BBB", color: "var(--up)", vals: thin.map(x => x.bbb)},
        {name: "US HY", color: "#ff9f0a", vals: thin.map(x => x.hy)},
        {name: "CCC", color: "var(--down)", vals: thin.map(x => x.ccc)},
      ];
  $("crLegend").innerHTML = series.map(s => `<span><i style="background:${s.color}"></i>${esc(s.name)}</span>`).join("");
  drawMulti($("crSvg"), $("crTip"), thin.map(x => x.t), series, " bp", 0);
  registerChart($("crSvg"), `Credit OAS (${CR.range})`, "Credit");
}

async function load() {
  try {
    const d = await getJSON("/api/credit/overview");
    CR.d = d;
    refetchIfStale(d, "credit", load);
    $("crMeta").textContent = `ICE BofA Indices & Credit ETFs · As of ${d.asOf}`;
    const s = d.summary || {};
    $("crKpis").innerHTML = [
      ["US IG OAS", s.igOas != null ? num(s.igOas, 0) + " bp" : "—", s.igYield != null ? `Eff. Yield: ${num(s.igYield, 2)}%` : ""],
      ["US HY OAS", s.hyOas != null ? num(s.hyOas, 0) + " bp" : "—", s.hyYield != null ? `Eff. Yield: ${num(s.hyYield, 2)}%` : ""],
      ["HY − IG Spread", s.hyMinusIg != null ? num(s.hyMinusIg, 0) + " bp" : "—", "Quality compression"],
      ["CCC − BB Distress", s.cccMinusBb != null ? num(s.cccMinusBb, 0) + " bp" : "—", `BBB − A: ${s.bbbMinusA != null ? num(s.bbbMinusA, 0) + " bp" : "—"}`],
      ["Chicago Fed NFCI", s.nfci != null ? num(s.nfci, 2) : "—", s.sloosPct != null ? `SLOOS Tightening: ${num(s.sloosPct, 1)}%` : ""],
    ].map(([k, v, sub]) => `<div class="tw-kpi"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div><div class="d muted">${esc(sub)}</div></div>`).join("");

    drawOasChart();

    const cond = d.conditions || [];
    drawMulti($("condSvg"), $("condTip"), cond.map(x => x.t), [
      {name: "NFCI", color: "var(--accent)", vals: cond.map(x => x.nfci)},
      {name: "STLFSI", color: "#ff9f0a", vals: cond.map(x => x.stlfsi)},
    ], "", 2);
    registerChart($("condSvg"), "Financial Conditions (NFCI & FSI)", "Credit");

    const bpCell = v => v == null ? "—" : `<span class="${cls(-v)}">${v >= 0 ? "+" : "−"}${num(Math.abs(v), 0)} bp</span>`;
    $("crTierTable").innerHTML = `<thead><tr><th scope="col">Tier</th><th scope="col">OAS</th><th scope="col">1W Δ</th><th scope="col">1M Δ</th><th scope="col">1Y Δ</th><th scope="col">5Y Low–High</th><th scope="col">5Y Range</th><th scope="col">5Y %ile</th><th scope="col">z-score</th></tr></thead><tbody>`
      + (d.tiers || []).map(t => `<tr>
        <td><b>${esc(t.label)}</b></td>
        <td><b>${num(t.oasBp, 0)} bp</b></td>
        <td>${bpCell(t.chg1wBp)}</td>
        <td>${bpCell(t.chg1mBp)}</td>
        <td>${bpCell(t.chg1yBp)}</td>
        <td class="muted">${num(t.min5y, 0)}–${num(t.max5y, 0)}</td>
        <td><div class="tw-range-bar"><i style="left:${Math.max(4, Math.min(96, t.pct5y))}%"></i></div></td>
        <td>${num(t.pct5y, 0)}%</td>
        <td class="muted">${t.z5y != null ? num(t.z5y, 2) : "—"}</td>
      </tr>`).join("") + "</tbody>";

    const pctCell = v => v == null ? "—" : `<span class="${cls(v)}">${v >= 0 ? "+" : "−"}${num(Math.abs(v), 2)}%</span>`;
    $("crEtfTable").innerHTML = `<thead><tr><th scope="col">Symbol</th><th scope="col">Name</th><th scope="col">Sector</th><th scope="col">Proxy</th><th scope="col">Price</th><th scope="col">1M Tot</th><th scope="col">1M Spread</th><th scope="col">YTD Tot</th><th scope="col">YTD Spread</th><th scope="col">1Y Tot</th><th scope="col">1Y Spread</th></tr></thead><tbody>`
      + (d.etfs || []).map(e => `<tr style="cursor:pointer" data-href="${quoteUrl(e.symbol)}">
        <td><b>${esc(e.symbol)}</b></td>
        <td>${esc(e.name)}</td>
        <td class="muted">${esc(e.sector)}</td>
        <td class="muted">${esc(e.proxy)}</td>
        <td>${num(e.price, 2)}</td>
        <td>${pctCell(e.r1m)}</td>
        <td><b>${pctCell(e.ex1m)}</b></td>
        <td>${pctCell(e.rytd)}</td>
        <td><b>${pctCell(e.exYtd)}</b></td>
        <td>${pctCell(e.r1y)}</td>
        <td><b>${pctCell(e.ex1y)}</b></td>
      </tr>`).join("") + "</tbody>";

    $("crEtfTable").onclick = e => {
      const tr = e.target.closest("tr[data-href]");
      if (tr) location.href = tr.dataset.href;
    };
  } catch {
    $("crMeta").textContent = "Failed to load credit spreads";
  }
}

$("crSeries").addEventListener("click", e => {
  const b = e.target.closest("button[data-s]"); if (!b) return;
  CR.mode = b.dataset.s;
  document.querySelectorAll("#crSeries button").forEach(x => x.classList.toggle("on", x === b));
  drawOasChart();
});
$("crRange").addEventListener("click", e => {
  const b = e.target.closest("button[data-r]"); if (!b) return;
  CR.range = b.dataset.r;
  document.querySelectorAll("#crRange button").forEach(x => x.classList.toggle("on", x === b));
  drawOasChart();
});

initHeader();
marketOpen();
load();
