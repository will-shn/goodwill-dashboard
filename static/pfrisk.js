import {drawChart} from "/lib/charts.js";
import {$, esc, num} from "/lib/format.js";
import {S, tile} from "/portfolio.js";

// Portfolio › Risk lab (/api/portfolio/risk): Sharpe and Sortino, up/down capture, each holding's share of risk next to
// its weight, the correlation matrix and a rolling beta. portfolio.js calls loadRiskLab() whenever the Performance
// window or the account changes, so both cards always describe the same days.
(() => {
let token = 0;
const f2 = x => x == null ? "—" : num(x, 2);
const pc = (x, d = 1) => x == null ? "—" : num(Math.abs(x) < 0.5 * 10 ** -d ? 0 : x, d) + "%";  // no "-0.0%"

function contribBars(rows) {
  const max = Math.max(...rows.map(r => Math.max(r.weight || 0, r.risk || 0)), 1);
  return rows.map(r => {
    const over = (r.risk || 0) - (r.weight || 0);
    const flag = over >= 3 && r.risk >= 1.5 * r.weight ? `<span class="pill down rl-flag">${num(r.risk / Math.max(r.weight, 0.01), 1)}× its weight</span>` : "";
    const w = Math.max(r.weight || 0, 0) / max * 100, k = Math.max(r.risk || 0, 0) / max * 100;
    return `<div class="rl-row" title="${esc(r.name)}: ${pc(r.weight)} of the money, ${pc(r.risk)} of the risk. Volatility ${pc(r.vol)} a year; beta to your portfolio ${f2(r.betaPf)}.">
      <div class="rl-name"><a href="/quote.html?s=${encodeURIComponent(r.symbol === "GOLD" ? "GC=F" : r.symbol)}">${esc(r.symbol)}</a>${flag}</div>
      <div class="rl-bars"><div class="rl-bar rl-w" style="width:${w.toFixed(1)}%"></div><div class="rl-bar rl-r" style="width:${k.toFixed(1)}%"></div></div>
      <div class="rl-vals"><span>${pc(r.weight)}</span><b>${pc(r.risk)}</b></div>
    </div>`;
  }).join("");
}

function heatmap(c) {
  const n = c.symbols.length;
  if (n < 2) return `<div class="empty">Needs two or more holdings.</div>`;
  // diverging: blue (move apart) ↔ gray (unrelated) ↔ red (move together); 70% max so the numbers stay readable
  const bg = v => v == null ? "var(--chip)" : `color-mix(in srgb, ${v >= 0 ? "var(--rl-pos)" : "var(--rl-neg)"} ${Math.round(Math.min(Math.abs(v), 1) * 70)}%, var(--rl-mid))`;
  const head = `<tr><th></th>${c.symbols.map(s => `<th title="${esc(s)}">${esc(s.replace(/\.(TO|NE|V)$/, ""))}</th>`).join("")}</tr>`;
  const body = c.symbols.map((s, i) => `<tr><th>${esc(s.replace(/\.(TO|NE|V)$/, ""))}</th>${c.matrix[i].map((v, j) =>
    `<td style="background:${i === j ? "var(--chip)" : bg(v)}" title="${esc(s)} · ${esc(c.symbols[j])}: ${v == null ? "n/a" : num(v, 2)}">${i === j ? "" : v == null ? "—" : num(v, 2)}</td>`).join("")}</tr>`).join("");
  return `<table class="rl-hm">${head}${body}</table>
    <div class="rl-scale"><span>−1 move opposite</span><i></i><span>+1 move together</span></div>`;
}

function render(d) {
  const p = d.portfolio, spx = d.capture["^GSPC"], tsx = d.capture["^GSPTSE"];
  const betaNow = d.rollingBeta.points.at(-1)?.c;
  const capTone = c => c.up != null && c.down != null ? (c.up > c.down ? "up" : c.up < c.down ? "down" : "") : "";
  $("rlTiles").innerHTML = [
    tile("Sharpe ratio", f2(p.sharpe), `Excess return ${pc(p.excessReturn)} a year over ${esc(d.rf.label.split(" (")[0])} ${pc(d.rf.rate, 2)}`, p.sharpe >= 1 ? "up" : p.sharpe < 0 ? "down" : ""),
    tile("Sortino ratio", f2(p.sortino), "Like Sharpe, counting only downside swings", p.sortino >= 1 ? "up" : p.sortino < 0 ? "down" : ""),
    tile("Max drawdown", pc(p.maxDrawdown, 2), `Current ${pc(p.currentDrawdown, 2)} · Peak ${esc(d.drawdown?.peakDate || "—")}`, p.maxDrawdown != null && p.maxDrawdown < -10 ? "down" : ""),
    tile("1D 95% VaR", pc(p.var95Pct, 2), `Expected shortfall (CVaR): ${pc(p.cvar95Pct, 2)} · 99% VaR: ${pc(p.var99Pct, 2)}`, "down"),
    tile("Capture vs S&P 500", `${pc(spx.up, 0)} / ${pc(spx.down, 0)}`, `Up days / down days (${spx.upDays} / ${spx.downDays})`, capTone(spx)),
    tile("Capture vs S&P/TSX", `${pc(tsx.up, 0)} / ${pc(tsx.down, 0)}`, `Up days / down days (${tsx.upDays} / ${tsx.downDays})`, capTone(tsx)),
    tile("Diversification ratio", f2(p.divRatio), `Behaves like ${num(p.effBets, 1)} independent bet${p.effBets >= 1.05 ? "s" : ""} across ${p.holdings} holdings`),
    tile("Beta now", f2(betaNow), "Last 3 months vs the S&P 500"),
  ].join("");
  $("rlContrib").innerHTML = contribBars(d.contrib);
  $("rlCorr").innerHTML = heatmap(d.corr);
  const pts = d.rollingBeta.points;
  if (pts.length > 2) {
    drawChart($("rlBeta"), $("rlBetaTip"), pts, {height: 160, baseline: 1, baselineLabel: "β = 1 (moves with the market)", color: "#0a84ff",
      name: "Beta", title: "Rolling 3-month beta to the S&P 500", decimals: 2});
  } else {
    $("rlBeta").innerHTML = "";
  }
  const ddPts = d.drawdown?.points || [];
  if (ddPts.length > 2 && $("rlDd")) {
    drawChart($("rlDd"), $("rlDdTip"), ddPts, {height: 150, baseline: 0, baselineLabel: "0% (high-water mark)", color: "#e5484d",
      name: "Drawdown", title: "Underwater drawdown (%)", decimals: 2, unit: "%"});
  } else if ($("rlDd")) {
    $("rlDd").innerHTML = "";
  }
  const span = d.since ? `since purchase (${d.since})` : `from ${d.from}`;
  $("rlSub").textContent = `Where your portfolio's risk comes from · ${d.days} trading days ${span}`;
  $("rlNote").textContent = `${d.note} Capture: your average return on the benchmark's up (down) days as a share of its own; above 100% on up days and below 100% on down days is the good corner. Sharpe and Sortino use ${d.rf.label}, averaged over the window.`;
}

window.loadRiskLab = async (range, account) => {
  const t = ++token;
  if (!$("riskLab")) return;
  $("rlMsg").hidden = false; $("rlMsg").textContent = "Loading risk statistics…";
  let d;
  try {
    const r = await fetch(`/api/portfolio/risk?range=${encodeURIComponent(range)}&account=${encodeURIComponent(account)}`);
    d = await r.json();
    if (!r.ok) throw new Error(d.detail || r.statusText);
  } catch (e) {
    if (t !== token) return;
    $("rlMain").hidden = true;
    $("rlMsg").textContent = /30 trading days/.test(e.message) ? "Risk statistics need at least 30 trading days: pick a longer window above."
      : `Couldn't load risk statistics (${e.message || "error"}).`;
    return;
  }
  if (t !== token) return;
  $("rlMsg").hidden = true; $("rlMain").hidden = false;
  render(d);
};
// portfolio.js may have run its first loadHistory() before this file defined loadRiskLab: start with its window then
if (!token && typeof S !== "undefined") window.loadRiskLab(S.range, S.account);
})();
