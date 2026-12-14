import {$, cls, compact, esc, num} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {drawIn} from "/lib/motion.js";

// Treasury page: /bond.html?cusip=XXXXXXXXX, opened from the screener's Treasuries list.
// Data: /api/screener/bond/{cusip} (TreasuryDirect prices and auctions; measures computed in bonds.py).
const CUSIP = (new URLSearchParams(location.search).get("cusip") || "").trim().toUpperCase();
const B = {d: null, face: Math.max(100, +localStorage.getItem("bondFace") || 10000), allFlows: false};
const KIND = {Bill: "Treasury bill", Note: "Treasury note", Bond: "Treasury bond", TIPS: "TIPS (inflation-protected)", FRN: "Floating-rate note"};
const day = s => s ? new Date(s.slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"}) : "—";
const dayMs = ms => ms == null ? "—" : new Date(ms).toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"});
const bp = x => x == null ? "—" : `${x >= 0 ? "+" : "−"}${num(Math.abs(x), 1)} bp`;
const usd = (x, d = 2) => x == null || isNaN(x) ? "—" : (x < 0 ? "−$" : "$") + num(Math.abs(x), d);
const bigUsd = x => x == null ? "—" : "$" + compact(x);
const p32 = p => {  // Treasury quote convention: whole points and 32nds, "+" for a half 32nd
  const w = Math.floor(p), t = (p - w) * 32, ti = Math.floor(t + 1e-9);
  return `${w}-${String(ti).padStart(2, "0")}${t - ti >= 0.5 - 1e-6 ? "+" : ""}`;
};
const yieldName = k => k === "TIPS" ? "Real yield" : k === "FRN" ? "Current rate" : k === "Bill" ? "Bond-equivalent yield" : "Yield to maturity";
const kv = rows => rows.filter(r => r[1] != null && r[1] !== "—").map(([k, v, c]) => `<div><span>${esc(k)}</span><b class="${c || ""}">${esc(v)}</b></div>`).join("");

function niceStep(span, n) {
  const raw = span / Math.max(1, n), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
}
function ticks(lo, hi, n) {
  const s = niceStep(hi - lo, n), out = [];
  for (let k = Math.ceil(lo / s); k * s <= hi + 1e-9; k++) out.push(+(k * s).toFixed(10));
  return {list: out, dec: Math.max(0, -Math.floor(Math.log10(s) + 1e-9))};
}

// ---------- header and side cards
function renderHead() {
  const d = B.d, v = d.v, k = d.type;
  document.title = `${d.name} · ${d.cusip}`;
  $("bCusip").textContent = d.cusip;
  $("bType").textContent = KIND[k] || k;
  $("bTerm").textContent = [d.term && `${d.term} original term`, d.status].filter(Boolean).join(" · ");
  $("bName").textContent = d.name.replace(" · ", ", due ");
  $("bYield").textContent = v.ytm == null ? "—" : num(v.ytm, 3) + "%";
  $("bChg").textContent = v.ytmChange == null ? "" : bp(v.ytmChange);
  $("bChg").className = "pill " + cls(v.ytmChange == null ? null : -v.ytmChange);  // yields up = prices down
  $("bChg").hidden = v.ytmChange == null;
  $("bPx").innerHTML = `Price <b>${num(v.price, 4)}</b> <span class="muted">(${p32(v.price)})</span>`
    + (v.priceChange != null ? ` <span class="${cls(v.priceChange)}">${v.priceChange >= 0 ? "+" : "−"}${num(Math.abs(v.priceChange), 4)}</span>` : "");
  $("bTime").textContent = `${yieldName(k)} · TreasuryDirect end-of-day prices for ${day(d.priceDate)}` + (d.prevDate ? `; change from ${day(d.prevDate)}` : "");
  $("bSide").innerHTML = `<div class="muted">Matures</div><div class="ext-p">${day(d.maturityDate)}</div><div class="muted">in ${num(v.years, 2)} years</div>`;
  const note = k === "TIPS" ? "TIPS principal rises with CPI. The price and yield here are real (before inflation); cash flows are per $100 of inflation-adjusted principal, so actual dollar payments are larger by the index ratio."
    : k === "FRN" ? `The coupon resets every week to the 13-week bill auction rate${d.issue?.spread != null ? ` plus a fixed spread of ${num(d.issue.spread, 3)}%` : ""}, paid quarterly. The rate shown is the current one, and the price stays close to 100.`
    : "";
  $("bNote").hidden = !note; $("bNote").textContent = note;
}

function renderStats() {
  const d = B.d, v = d.v, k = d.type;
  $("bStats").innerHTML = kv([
    [yieldName(k), v.ytm != null ? num(v.ytm, 3) + "%" : null],
    ["Change today", v.ytmChange != null ? bp(v.ytmChange) : null, cls(v.ytmChange == null ? null : -v.ytmChange)],
    ["Coupon", k === "Bill" ? "None (sold at a discount)" : v.coupon != null ? num(v.coupon, 3) + "%" : null],
    ["Current yield", v.currentYield != null ? num(v.currentYield, 3) + "%" : null],
    ["Clean price", num(v.price, 4)],
    ["Accrued interest", v.accrued != null ? num(v.accrued, 4) : null],
    ["Full price", d.dirty != null ? num(d.dirty, 4) : null],
    ["Modified duration", v.duration != null ? num(v.duration, 2) : null],
    ["Convexity", v.convexity != null ? num(v.convexity, 2) : null],
    ["DV01 per $1M", v.dv01 != null ? usd(v.dv01, 0) : null],
    ["Years to maturity", num(v.years, 2)],
    ["Next coupon", d.nextCoupon ? day(d.nextCoupon) : null],
    ["Outstanding", v.outstanding ? bigUsd(v.outstanding) : null],
    ["First issued", v.issued ? dayMs(v.issued) : null],
  ]);
  const i = d.issue || {};
  $("bIssue").innerHTML = kv([
    ["CUSIP", d.cusip], ["Series", i.series], ["Original term", i.originalTerm || d.term], ["Latest auction", i.description],
    ["Dated date", i.datedDate ? day(i.datedDate) : null], ["Original issue", i.originalIssueDate ? day(i.originalIssueDate) : null],
    ["Maturity", day(d.maturityDate)], ["Interest paid", i.frequency || (d.type === "Bill" ? "At maturity" : null)],
    ["First interest payment", i.firstInterestPaymentDate ? day(i.firstInterestPaymentDate) : null],
    ["Spread over index", i.spread != null ? num(i.spread, 3) + "%" : null], ["Index", i.frnIndex],
    ["Reference CPI at dating", i.refCpiOnDatedDate != null ? num(i.refCpiOnDatedDate, 5) : null],
    ["Strippable", i.strippable ? i.strippable + (i.corpusCusip ? ` (corpus ${i.corpusCusip})` : "") : null],
    ["Callable", i.callable], ["Minimum", i.minimum ? usd(i.minimum, 0) + " face" : null],
  ]) || `<div class="empty">No issue details from TreasuryDirect.</div>`;
  $("bNear").innerHTML = d.nearby.map(r => `<a class="b-near" href="/bond.html?cusip=${encodeURIComponent(r.s)}">
      <span><b>${esc(r.n.replace(" · ", ", "))}</b><span class="muted">${esc(r.s)}${r.otr ? " · on the run" : ""}</span></span>
      <span class="b-near-r"><b>${num(r.ytm, 3)}%</b><span class="${cls(r.ytmChange == null ? null : -r.ytmChange)}">${r.ytmChange == null ? "" : bp(r.ytmChange)}</span></span></a>`).join("")
    || `<div class="empty">No other issues.</div>`;
}

// ---------- holding calculator, scenarios, cash flows
function renderMoney() {
  const d = B.d, v = d.v, f = B.face / 100, k = d.type;
  $("holdCard").hidden = !d.flows;
  if (d.flows) {
    const cpns = d.flows.reduce((s, x) => s + x.coupon, 0) * f, cost = (d.dirty ?? v.price) * f;
    $("bHold").innerHTML = kv([
      ["Cost incl. accrued", usd(cost)],
      ["of which accrued", v.accrued ? usd(v.accrued * f) : null],
      [k === "Bill" ? "Discount earned" : "Interest per year", k === "Bill" ? usd(B.face - cost) : v.coupon != null ? usd(v.coupon * B.face / 100) : null],
      ["Interest still to come", k === "Bill" ? null : usd(cpns)],
      ["Repaid at maturity", usd(B.face, 0)],
      ["Price gain to par", k === "Bill" ? null : usd(B.face - v.price * f), k === "Bill" ? "" : cls(B.face - v.price * f)],
      ["Value of a 1 bp move", v.dv01 != null ? usd(v.dv01 * B.face / 1e6) : null],
      ["Total still to receive", usd(cpns + B.face)],
    ]);
  }
  $("pyCard").hidden = !d.scenarios;
  if (d.scenarios) {
    const rows = [...d.scenarios.filter(s => s.bp < 0), {bp: 0, ytm: v.ytm, price: v.price}, ...d.scenarios.filter(s => s.bp > 0)];
    $("scenTable").innerHTML = `<thead><tr><th>Yield change</th><th>Yield</th><th>Price</th><th>Price change</th><th>On ${usd(B.face, 0)} face</th></tr></thead><tbody>`
      + rows.map(s => { const ch = s.price - v.price; return `<tr class="${s.bp === 0 ? "b" : ""}"><td>${s.bp === 0 ? "Today" : bp(s.bp)}</td><td>${num(s.ytm, 3)}%</td><td>${num(s.price, 3)}</td>
        <td class="${cls(ch)}">${s.bp === 0 ? "—" : (ch >= 0 ? "+" : "−") + num(Math.abs(ch / v.price * 100), 2) + "%"}</td><td class="${cls(ch)}">${s.bp === 0 ? "—" : usd(ch * f)}</td></tr>`; }).join("") + "</tbody>";
  }
  $("cfCard").hidden = !d.flows;
  if (d.flows) {
    const all = d.flows, show = B.allFlows ? all : all.slice(0, 12);
    const tot = all.reduce((a, x) => ({c: a.c + x.coupon, p: a.p + x.principal, pv: a.pv + x.pv}), {c: 0, p: 0, pv: 0});
    $("cfSub").textContent = `Per ${usd(B.face, 0)} face · ${all.length} payment${all.length === 1 ? "" : "s"} left`;
    $("cfTable").innerHTML = `<thead><tr><th>Date</th><th>Interest</th><th>Principal</th><th>Total</th><th>Present value</th></tr></thead><tbody>`
      + show.map(x => `<tr><td>${day(x.date)}</td><td>${x.coupon ? usd(x.coupon * f) : "—"}</td><td>${x.principal ? usd(x.principal * f) : "—"}</td><td>${usd((x.coupon + x.principal) * f)}</td><td>${usd(x.pv * f)}</td></tr>`).join("")
      + `<tr class="b t"><td>All ${all.length}</td><td>${usd(tot.c * f)}</td><td>${usd(tot.p * f)}</td><td>${usd((tot.c + tot.p) * f)}</td><td>${usd(tot.pv * f)}</td></tr></tbody>`;
    $("cfMore").hidden = all.length <= 12;
    $("cfMore").textContent = B.allFlows ? "Show fewer" : `Show all ${all.length} payments`;
  }
}

function renderAuctions() {
  const a = B.d.auctions || [], k = B.d.type;
  $("aucCard").hidden = !a.length;
  if (!a.length) return;
  $("aucSub").textContent = `${a.length} auction${a.length === 1 ? "" : "s"} · ${a.filter(x => x.reopening).length} reopening${a.filter(x => x.reopening).length === 1 ? "" : "s"}`;
  const hi = x => k === "FRN" ? (x.highMargin != null ? num(x.highMargin, 3) + "%" : "—") : k === "Bill" ? (x.highRate != null ? num(x.highRate, 3) + "%" : "—") : (x.highYield != null ? num(x.highYield, 3) + "%" : "—");
  const share = x => x == null ? "—" : num(x, 1) + "%";
  $("aucTable").innerHTML = `<thead><tr><th>Auction</th><th>Issued</th><th>Term</th><th></th><th>Offered</th><th>Accepted</th>
      <th title="${k === "FRN" ? "High discount margin" : k === "Bill" ? "Investment rate (bond-equivalent) at the high discount rate" : "High yield"}">${k === "FRN" ? "High margin" : k === "Bill" ? "High rate" : "High yield"}</th>
      <th>Price</th><th>Bid-to-cover</th><th title="Share of bids at the high yield that were filled">At high</th><th>Indirect</th><th>Direct</th><th>Dealers</th></tr></thead><tbody>`
    + a.map(x => `<tr><td>${day(x.auctionDate)}</td><td>${day(x.issueDate)}</td><td>${esc(x.term || "")}</td><td class="muted">${x.reopening ? "Reopening" : "Original"}</td>
      <td>${x.offering ? bigUsd(x.offering) : "—"}</td><td>${x.accepted ? bigUsd(x.accepted) : "—"}</td><td>${hi(x)}</td><td>${x.price != null ? num(x.price, 4) : "—"}</td>
      <td>${x.bidToCover != null ? num(x.bidToCover, 2) + "×" : "—"}</td><td>${share(x.allottedAtHigh)}</td><td>${share(x.indirect)}</td><td>${share(x.direct)}</td><td>${share(x.dealers)}</td></tr>`).join("")
    + "</tbody>";
}

// ---------- charts (plain SVG)
function svgFrame(svg, H) {
  const W = Math.max(320, svg.clientWidth || svg.parentElement.clientWidth || 640);
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("height", H);
  return W;
}
function drawCurve() {
  const svg = $("curveSvg"), d = B.d, pts = d.curve.filter(p => p.years > 0);
  if (!pts.length) { svg.innerHTML = ""; return; }
  const H = 300, W = svgFrame(svg, H), L = 46, R = 16, T = 14, Bt = 30;
  const maxY = Math.max(...pts.map(p => p.years)), sx = y => L + Math.sqrt(Math.max(0, y) / maxY) * (W - L - R);
  let lo = Math.min(...pts.map(p => p.ytm)), hi = Math.max(...pts.map(p => p.ytm));
  const pad = (hi - lo) * 0.08 || 0.25; lo -= pad; hi += pad;
  const sy = v => T + (hi - v) / (hi - lo) * (H - T - Bt);
  const yt = ticks(lo, hi, 5), xt = [0.25, 0.5, 1, 2, 3, 5, 7, 10, 20, 30].filter(y => y <= maxY * 1.001);
  let s = `<g class="b-grid">${yt.list.map(v => `<line x1="${L}" x2="${W - R}" y1="${sy(v)}" y2="${sy(v)}"/>`).join("")}${xt.map(y => `<line x1="${sx(y)}" x2="${sx(y)}" y1="${T}" y2="${H - Bt}"/>`).join("")}</g>`;
  s += `<g class="b-ax">${yt.list.map(v => `<text x="${L - 6}" y="${sy(v) + 4}" text-anchor="end">${num(v, yt.dec)}%</text>`).join("")}`
    + `${xt.map(y => `<text x="${sx(y)}" y="${H - Bt + 18}" text-anchor="middle">${y < 1 ? y * 12 + "M" : y + "Y"}</text>`).join("")}</g>`;
  const otr = pts.filter(p => p.otr).sort((a, b) => a.years - b.years);
  if (otr.length > 1) s += `<polyline class="b-otr" points="${otr.map(p => `${sx(p.years)},${sy(p.ytm)}`).join(" ")}"/>`;
  const dot = (p, cl, r) => `<a href="/bond.html?cusip=${encodeURIComponent(p.s)}"><circle class="${cl}" cx="${sx(p.years)}" cy="${sy(p.ytm)}" r="${r}"><title>${esc(p.n)}  ·  ${p.s}\n${num(p.ytm, 3)}% · ${num(p.years, 2)} years${p.otr ? " · on the run" : ""}</title></circle></a>`;
  s += pts.filter(p => !p.otr && p.s !== d.cusip).map(p => dot(p, "b-pt", 2.6)).join("");
  s += otr.filter(p => p.s !== d.cusip).map(p => dot(p, "b-pt otr", 4)).join("");
  const me = pts.find(p => p.s === d.cusip);
  if (me) {
    const x = sx(me.years), y = sy(me.ytm), left = x > W * 0.7;
    s += `<circle class="b-pt this" cx="${x}" cy="${y}" r="6.5"/><text class="b-me" x="${x + (left ? -10 : 10)}" y="${y - 10}" text-anchor="${left ? "end" : "start"}">${num(me.ytm, 3)}%</text>`;
  }
  svg.innerHTML = s;
  drawIn(svg, d.cusip);
  $("curveSub").textContent = `${pts.length} ${d.type === "TIPS" ? "TIPS" : d.type === "FRN" ? "FRNs" : "bills, notes and bonds"}`;
}
function drawPY() {
  const d = B.d, c = d.pyCurve, v = d.v, svg = $("pySvg");
  if (!c) return;
  const H = 260, W = svgFrame(svg, H), L = 52, R = 16, T = 12, Bt = 30;
  const x0 = c[0].ytm, x1 = c[c.length - 1].ytm;
  let lo = Math.min(...c.map(p => p.price)), hi = Math.max(...c.map(p => p.price));
  const pad = (hi - lo) * 0.06 || 0.5; lo -= pad; hi += pad;
  const sx = x => L + (x - x0) / (x1 - x0) * (W - L - R), sy = p => T + (hi - p) / (hi - lo) * (H - T - Bt);
  const yt = ticks(lo, hi, 5), xt = ticks(x0, x1, 8);
  let s = `<g class="b-grid">${yt.list.map(p => `<line x1="${L}" x2="${W - R}" y1="${sy(p)}" y2="${sy(p)}"/>`).join("")}${xt.list.map(x => `<line x1="${sx(x)}" x2="${sx(x)}" y1="${T}" y2="${H - Bt}"/>`).join("")}</g>`;
  s += `<g class="b-ax">${yt.list.map(p => `<text x="${L - 6}" y="${sy(p) + 4}" text-anchor="end">${num(p, yt.dec)}</text>`).join("")}${xt.list.map(x => `<text x="${sx(x)}" y="${H - Bt + 18}" text-anchor="middle">${num(x, xt.dec)}%</text>`).join("")}</g>`;
  if (v.duration != null && d.dirty != null) {  // tangent: dP ≈ −D × full price × dy
    const slope = -v.duration * d.dirty / 100, a = Math.max(x0, v.ytm - 3), b = Math.min(x1, v.ytm + 3);
    s += `<line class="b-tan" x1="${sx(a)}" y1="${sy(v.price + slope * (a - v.ytm))}" x2="${sx(b)}" y2="${sy(v.price + slope * (b - v.ytm))}"/>`;
  }
  s += `<polyline class="b-py" points="${c.map(p => `${sx(p.ytm)},${sy(p.price)}`).join(" ")}"/>`;
  s += `<circle class="b-pt this" cx="${sx(v.ytm)}" cy="${sy(v.price)}" r="5.5"><title>Today: ${num(v.ytm, 3)}% · ${num(v.price, 3)}</title></circle>`;
  svg.innerHTML = `<defs><clipPath id="pyClip"><rect x="${L}" y="${T}" width="${W - L - R}" height="${H - T - Bt}"/></clipPath></defs>`
    + s.replace('<line class="b-tan"', '<line clip-path="url(#pyClip)" class="b-tan"');
  drawIn(svg, d.cusip);
}

// ---------- load
async function load() {
  if (!/^[0-9A-Z]{9}$/.test(CUSIP)) { $("bName").textContent = "No CUSIP"; $("bError").hidden = false; $("bError").textContent = "Open a Treasury from the screener's Treasuries list."; return; }
  try {
    const r = await fetch("/api/screener/bond/" + encodeURIComponent(CUSIP));
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.status);
    B.d = await r.json();
  } catch (e) {
    $("bName").textContent = CUSIP;
    $("bError").hidden = false;
    $("bError").textContent = `Couldn't load ${CUSIP}: ${e.message}. Only outstanding marketable Treasuries with a TreasuryDirect price today can be opened.`;
    return;
  }
  $("bBody").hidden = false;
  renderHead(); renderStats(); renderMoney(); renderAuctions(); drawCurve(); drawPY();
  $("bSrc").textContent = "Prices: TreasuryDirect FedInvest end-of-day prices. Issue details and auctions: TreasuryDirect. Outstanding: Monthly Statement of the Public Debt. Yields, duration, convexity and cash flows are computed here (street convention, semiannual compounding).";
  if (B.d.stale && (load.n = (load.n || 0) + 1) < 4) setTimeout(load, 8000);  // prices were refreshing: check back
}

initHeader();
$("bFace").value = B.face;
$("bFace").addEventListener("input", e => {
  const f = Math.round(+e.target.value / 100) * 100;
  if (!(f >= 100)) return;
  B.face = f; localStorage.setItem("bondFace", f);
  if (B.d) renderMoney();
});
$("cfMore").onclick = () => { B.allFlows = !B.allFlows; renderMoney(); };
window.addEventListener("resize", () => { if (B.d) { drawCurve(); drawPY(); } });
$("backLink").addEventListener("click", e => {
  if (document.referrer && new URL(document.referrer).origin === location.origin && history.length > 1) { e.preventDefault(); history.back(); }
});
load();
