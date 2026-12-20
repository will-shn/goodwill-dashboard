import {registerChart} from "/lib/export.js";
import {$, cls, esc, getJSON, marketOpen, num} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const LAB = {dur: 6, data: null};
const STRAT_COLORS = {"Bullet": "var(--accent)", "Barbell": "var(--up)", "Ladder": "#ff9f0a"};

function drawKrdChart(strategies) {
  const svg = $("krdSvg"), tip = $("krdTip");
  if (!svg || !strategies?.length) return;
  const pillars = ["2Y", "5Y", "10Y", "20Y", "30Y"];
  const W = svg.clientWidth || 560, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 16, b: 26, l: 38};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const maxK = Math.max(1, ...strategies.flatMap(s => pillars.map(p => s.krd?.[p] || 0))) * 1.15;
  const grpW = iw / pillars.length;
  const bw = Math.min(22, (grpW - 16) / strategies.length);

  let out = "";
  for (let k = 0; k <= 4; k++) {
    const v = maxK * (k / 4), y = pad.t + ih - (v / maxK) * ih;
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(v, 1)}</text>`;
  }
  pillars.forEach((p, pi) => {
    const gx = pad.l + pi * grpW + grpW / 2;
    out += `<text x="${gx.toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="11">${p}</text>`;
    strategies.forEach((s, si) => {
      const val = Math.max(0, s.krd?.[p] || 0);
      const h = (val / maxK) * ih;
      const x = gx - (strategies.length * bw) / 2 + si * bw;
      const y = pad.t + ih - h;
      const col = STRAT_COLORS[s.name] || "var(--accent)";
      out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${(bw - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${col}" opacity="0.88"/>`;
    });
  });
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, "Key-Rate Duration Profile", "Bond Lab");

  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const pi = Math.max(0, Math.min(pillars.length - 1, Math.floor(((e.clientX - r.left - pad.l) / iw) * pillars.length)));
    const p = pillars[pi];
    tip.innerHTML = `<b>${p} Pillar KRD</b>` + strategies.map(s => `<div>${esc(s.name)}: ${num(s.krd?.[p] || 0, 2)}</div>`).join("");
    tip.style.left = Math.min(r.width - 70, Math.max(70, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => { tip.style.opacity = "0"; };
}

function renderStrategies(d) {
  const list = d.strategies || [];
  $("labMeta").textContent = `Duration-matched around ${num(d.targetDur, 2)} years ($1,000,000 notional)`;
  $("stratSummary").innerHTML = `<thead><tr><th scope="col">Strategy</th><th scope="col">YTM</th><th scope="col">Coupon</th><th scope="col">ModDur</th><th scope="col">Convexity</th><th scope="col">DV01 ($1M)</th></tr></thead><tbody>`
    + list.map(s => `<tr>
      <td><b>${esc(s.name)}</b></td>
      <td><b>${num(s.ytm, 3)}%</b></td>
      <td class="muted">${num(s.coupon, 3)}%</td>
      <td>${num(s.modDur, 2)}</td>
      <td><b>${num(s.convexity, 1)}</b></td>
      <td>$${num(s.dv01, 0)}</td>
    </tr>`).join("") + "</tbody>";

  $("stratLegs").innerHTML = list.map(s => `<div style="padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--chip)">
    <div style="font-weight:600;font-size:13px;margin-bottom:6px">${esc(s.name)} Legs</div>
    ${(s.legs || []).map(l => `<div style="display:flex;justify-content:space-between;font-size:12px;padding:3px 0">
      <a class="more" style="margin:0" href="/bond.html?cusip=${encodeURIComponent(l.cusip)}">${esc(l.cusip)}</a>
      <span class="muted">${num(l.years, 1)}Y · ${num(l.ytm, 2)}%</span>
      <b>${num(l.weight, 1)}%</b>
    </div>`).join("")}
  </div>`).join("");

  const scenNames = (list[0]?.scenarios || []).map(x => x.name);
  $("scenMatrix").innerHTML = `<thead><tr><th scope="col">Scenario</th>${list.map(s => `<th scope="col">${esc(s.name)}</th>`).join("")}</tr></thead><tbody>`
    + scenNames.map((sn, idx) => `<tr>
      <td><b>${esc(sn)}</b></td>
      ${list.map(s => {
        const sc = s.scenarios[idx] || {pnl: 0, retPct: 0};
        const c = sc.pnl >= 0 ? "tw-heat-pos" : "tw-heat-neg";
        const hi = Math.min(28, Math.round(Math.abs(sc.retPct) * 3));
        return `<td class="${c}" style="--hi:${hi}%">${sc.pnl >= 0 ? "+" : "−"}$${num(Math.abs(sc.pnl), 0)} <span class="muted">(${sc.retPct >= 0 ? "+" : "−"}${num(Math.abs(sc.retPct), 2)}%)</span></td>`;
      }).join("")}
    </tr>`).join("") + "</tbody>";

  drawKrdChart(list);
}

async function loadPresets(dur) {
  LAB.dur = dur;
  try {
    const d = await getJSON(`/api/lab/presets?target_dur=${dur}`);
    LAB.data = d;
    renderStrategies(d);
  } catch {}
}

async function runCalc() {
  const body = {
    years: +$("cYears").value || 10,
    coupon: +$("cCpn").value || 0,
    ytm: +$("cYtm").value || 0,
    face: +$("cFace").value || 100000,
    horizonMonths: +$("cMonths").value || 12,
    reinvestRate: +$("cReinv").value || 0,
    exitYield: +$("cExit").value || 0,
  };
  const r = await fetch("/api/lab/calc", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  if (!r.ok) return;
  const d = await r.json();
  const h = d.horizon || {};
  $("cOut").innerHTML = [
    ["Clean / Par Price", num(d.price, 4)],
    ["Yield to Maturity", num(d.ytm, 3) + "%"],
    ["Current Yield", num(d.currentYield, 3) + "%"],
    ["Modified Duration", num(d.modDur, 2)],
    ["Convexity", num(d.convexity, 1)],
    ["DV01 (on face)", "$" + num(d.dv01, 2)],
    [`Exit Price (${h.months}M)`, num(h.exitPrice, 4)],
    ["Coupon + Reinvestment", "$" + num(h.couponIncome, 2)],
    ["Price Gain / Loss", `${h.priceGain >= 0 ? "+" : "−"}$${num(Math.abs(h.priceGain), 2)}`],
    ["Horizon Total Return", `${h.totalReturnPct >= 0 ? "+" : "−"}${num(Math.abs(h.totalReturnPct), 2)}% (${num(h.annualizedPct, 2)}% ann.)`],
  ].map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join("");
}

$("labTabs").addEventListener("click", e => {
  const b = e.target.closest("button[data-t]"); if (!b) return;
  document.querySelectorAll("#labTabs button").forEach(x => x.classList.toggle("on", x === b));
  $("pane-strat").hidden = b.dataset.t !== "strat";
  $("pane-calc").hidden = b.dataset.t !== "calc";
  if (b.dataset.t === "strat" && LAB.data) drawKrdChart(LAB.data.strategies);
});

$("durTargets").addEventListener("click", e => {
  const b = e.target.closest("button[data-d]"); if (!b) return;
  document.querySelectorAll("#durTargets button").forEach(x => x.classList.toggle("on", x === b));
  loadPresets(+b.dataset.d);
});

$("cRun").onclick = runCalc;

initHeader();
marketOpen();
loadPresets(6);
runCalc();
