import {registerChart} from "/lib/export.js";
import {$, esc, getJSON, num} from "/lib/format.js";
import {REDUCED} from "/lib/motion.js";

// Quote › Valuation: the stock's P/E, EV/EBITDA, EV/Sales, P/S, P/B and FCF yield over 5 or 10 years, against its
// own average ±1σ (/api/valuation-history). dcf.js calls ValHist.show(symbol) when the Valuation tab opens.
(() => {
const V = {sym: null, d: null, mult: localStorage.getItem("vh:mult") || "pe", win: localStorage.getItem("vh:win") || "5y"};
const ORDER = ["pe", "evEbitda", "evSales", "ps", "pb", "fcfYield"];

const fmtM = (m, v) => v == null ? "n.m." : m.kind === "yield" ? num(v, 2) + "%" : num(v, 1) + "×";
const px = v => v == null ? "—" : num(v, 2) + (V.d.currency && V.d.currency !== "USD" ? " " + V.d.currency : "");

function verdict(m, s) {
  // a yield is cheap when high; a multiple when low
  const z = m.kind === "yield" ? -s.z : s.z;
  const [cls, word] = z >= 1 ? ["down", "Rich"] : z <= -1 ? ["up", "Cheap"] : ["", "In line"];
  const cheaper = m.kind === "yield" ? s.pct : 100 - s.pct;  // share of weeks it was more expensive than today
  return `<span class="pill ${cls}">${word} · ${s.z >= 0 ? "+" : "−"}${num(Math.abs(s.z), 1)}σ</span>
    <span class="muted">${esc(m.label)} ${fmtM(m, s.current)} against an average of ${fmtM(m, s.mean)} since ${esc(s.from.slice(0, 4))}.
    It was more expensive than today in ${cheaper}% of those weeks.</span>`;
}

function draw(m, s) {
  const svg = $("vhChart"), tip = $("vhTip"), H = 240, padT = 12, padB = 20, padR = 74;
  const W = svg.clientWidth || 700;
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const i0 = V.d.dates.findIndex(d => d >= s.from);
  const dates = V.d.dates.slice(i0), vals = m.values.slice(i0);
  const ys = vals.filter(v => v != null).concat([s.lo, s.hi]);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  const padY = (hi - lo) * 0.08 || 1; lo -= padY; hi += padY;
  const X = i => i / Math.max(dates.length - 1, 1) * (W - padR), Y = v => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  let d = "", pen = false;
  vals.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? "L" : "M"}${X(i).toFixed(1)} ${Y(v).toFixed(1)}`; pen = true; });
  const years = [];
  dates.forEach((t, i) => { if (i && t.slice(0, 4) !== dates[i - 1].slice(0, 4)) years.push([i, t.slice(0, 4)]); });
  const step = Math.ceil(years.length / 6);
  const label = (v, txt, cls) => `<text x="${W - padR + 6}" y="${(Y(v) + 4).toFixed(1)}" font-size="11" class="${cls}">${txt}</text>`;
  const last = vals.length - 1, lv = vals[last];
  svg.innerHTML = `
    <rect x="0" y="${Y(s.hi).toFixed(1)}" width="${W - padR}" height="${Math.max(Y(s.lo) - Y(s.hi), 0).toFixed(1)}" class="vh-band"/>
    <line x1="0" x2="${W - padR}" y1="${Y(s.mean).toFixed(1)}" y2="${Y(s.mean).toFixed(1)}" class="vh-mean"/>
    <line x1="0" x2="${W - padR}" y1="${Y(s.hi).toFixed(1)}" y2="${Y(s.hi).toFixed(1)}" class="vh-sd"/>
    <line x1="0" x2="${W - padR}" y1="${Y(s.lo).toFixed(1)}" y2="${Y(s.lo).toFixed(1)}" class="vh-sd"/>
    ${label(s.mean, "Avg " + fmtM(m, s.mean), "vh-lab")}${label(s.hi, "+1σ " + fmtM(m, s.hi), "vh-lab2")}${label(s.lo, "−1σ " + fmtM(m, s.lo), "vh-lab2")}
    ${years.filter((_, k) => k % step === 0).map(([i, y]) => `<text x="${X(i).toFixed(1)}" y="${H - 4}" font-size="10" text-anchor="middle" class="vh-lab2">${y}</text>`).join("")}
    <path d="${d}" fill="none" class="vh-line ${REDUCED ? "" : "ln-draw"}" pathLength="1" stroke-width="2" stroke-linejoin="round"/>
    ${lv != null ? `<circle cx="${X(last).toFixed(1)}" cy="${Y(lv).toFixed(1)}" r="3.5" class="vh-dot"/>` : ""}
    <line class="cx" y1="0" y2="${H - padB}" stroke="var(--text-3)" opacity="0"/><circle class="cd vh-dot" r="4" opacity="0"/>`;
  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect(), mx = (e.clientX - r.left) / r.width * W;
    const i = Math.max(0, Math.min(dates.length - 1, Math.round(mx / (W - padR) * (dates.length - 1))));
    const x = X(i), v = vals[i];
    const cx = svg.querySelector(".cx"), cd = svg.querySelector(".cd");
    cx.setAttribute("x1", x); cx.setAttribute("x2", x); cx.setAttribute("opacity", 1);
    if (v != null) { cd.setAttribute("cx", x); cd.setAttribute("cy", Y(v)); cd.setAttribute("opacity", 1); } else cd.setAttribute("opacity", 0);
    const when = new Date(dates[i] + "T12:00").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"});
    tip.innerHTML = `<b>${esc(m.label)} ${fmtM(m, v)}</b> · ${when}`;
    tip.style.left = Math.min(Math.max(x / W * r.width, 90), r.width - 90) + "px"; tip.style.opacity = 1;
  };
  svg.onmouseleave = () => { tip.style.opacity = 0; svg.querySelectorAll(".cx,.cd").forEach(n => n.setAttribute("opacity", 0)); };
  registerChart(svg, {title: `${V.sym} ${m.label} history`, sub: `Weekly, ${V.win.toUpperCase()}; trailing twelve months`, kind: "line",
    x: dates, dec: 2, series: [{name: m.label, values: vals}, {name: "Average", values: dates.map(() => s.mean)},
      {name: "+1σ", values: dates.map(() => s.hi)}, {name: "−1σ", values: dates.map(() => s.lo)}]});
}

function render() {
  const d = V.d, keys = ORDER.filter(k => d.multiples[k]);
  if (!d.multiples[V.mult]) V.mult = keys[0];
  $("vhMult").innerHTML = keys.map(k => `<button data-m="${k}" class="${k === V.mult ? "on" : ""}">${esc(d.multiples[k].label)}</button>`).join("");
  $("vhMult").querySelectorAll("button").forEach(b => b.onclick = () => { V.mult = b.dataset.m; localStorage.setItem("vh:mult", V.mult); render(); });
  const m = d.multiples[V.mult];
  // a 10-year window falls back to what there is (Yahoo-only listings have ~4 years)
  const s = m.stats[V.win] || m.stats["10y"] || m.stats["5y"];
  $("vhWin").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.w === V.win));
  if (!s) {
    $("vhVerdict").innerHTML = `<span class="muted">${esc(m.label)} isn't meaningful today (losses, or too extreme to average). Pick another multiple.</span>`;
    $("vhStats").innerHTML = ""; $("vhChart").innerHTML = "";
  } else {
    $("vhVerdict").innerHTML = verdict(m, s);
    draw(m, s);
    const up = s.impliedAtMean != null && d.price ? (s.impliedAtMean / d.price - 1) * 100 : null;
    $("vhStats").innerHTML = [
      ["Current", fmtM(m, s.current)], ["Average", fmtM(m, s.mean)], ["Median", fmtM(m, s.median)],
      ["±1σ range", `${fmtM(m, s.lo)} – ${fmtM(m, s.hi)}`], ["Low / high", `${fmtM(m, s.min)} – ${fmtM(m, s.max)}`],
      ["Price at average", s.impliedAtMean == null ? "—" : `${px(s.impliedAtMean)} <span class="${up >= 0 ? "up" : "down"}">(${up >= 0 ? "+" : "−"}${num(Math.abs(up), 0)}%)</span>`],
    ].map(([k, v]) => `<div><span>${k}</span><b>${v}</b></div>`).join("");
  }
  const shortHist = d.dates.length < 300;
  const when = d.source.startsWith("SEC") ? "each counted from the day it was filed" : "each counted from 90 days after the year end";
  $("vhNote").innerHTML = `${esc(d.source)}: trailing-twelve-month figures, ${when} (latest period ${esc(d.lastPeriod)}).
    ${d.cdr ? `A Canadian depositary receipt: the multiples are ${esc(d.cdr.under)}'s own, from its US prices; Price at average is per CDR (${esc(d.cdr.under)}'s × ${d.cdr.ratio.toFixed(4)}, today's CDR/share price ratio; CDRs are currency-hedged). `
      : d.finCcy && d.finCcy !== d.currency ? `Reported in ${esc(d.finCcy)}, converted at each week's ${esc(d.finCcy)}/${esc(d.currency)} rate. ` : ""}
    ${shortHist ? "Only about " + Math.round(d.dates.length / 52) + " years of statements are available for this listing. " : ""}
    n.m. = not meaningful (losses, or an extreme multiple left out of the average). Price at average holds today's fundamentals${m.kind === "ev" ? " and net debt" : ""} fixed.`;
}

async function load(sym) {
  V.sym = sym; V.d = null;
  $("vhMain").hidden = true; $("vhMsg").hidden = false; $("vhMsg").textContent = "Loading valuation history…";
  $("vhMult").innerHTML = "";
  let d;
  try { d = await getJSON("/api/valuation-history?symbol=" + encodeURIComponent(sym)); }
  catch { d = {available: false, reason: "The server didn't answer."}; }
  if (V.sym !== sym) return;
  if (!d.available) { $("vhMsg").textContent = `No valuation history for ${sym}: ${d.reason || "not available"}`; return; }
  V.d = d;
  $("vhMsg").hidden = true; $("vhMain").hidden = false;
  render();
}

$("vhWin").querySelectorAll("button").forEach(b => b.onclick = () => {
  V.win = b.dataset.w; localStorage.setItem("vh:win", V.win);
  if (V.d) render();
});
let resizeT;
addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (V.d && !$("vhMain").hidden) render(); }, 150); });

window.ValHist = {show(sym) { if (sym && sym !== V.sym) load(sym); }};
})();
