import {registerChart} from "/lib/export.js";
import {$, cls, compact, esc, getJSON, marketOpen, num, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const AU = {d: null, term: "", filter: "all"};

function drawDemandChart() {
  const svg = $("auHistSvg"), tip = $("auHistTip");
  const rows = AU.d?.termHistory?.[AU.term] || [];
  if (!svg || !rows.length) { if (svg) svg.innerHTML = ""; return; }
  const W = svg.clientWidth || 560, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 40, b: 26, l: 38};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const xAt = i => pad.l + (rows.length === 1 ? iw / 2 : (i / (rows.length - 1)) * iw);
  const btcs = rows.map(r => r.bidToCover);
  let bLo = Math.min(...btcs) - 0.15, bHi = Math.max(...btcs) + 0.15;
  const yB = v => pad.t + ih - ((v - bLo) / (bHi - bLo)) * ih;
  const yP = v => pad.t + ih - (Math.max(0, Math.min(100, v)) / 100) * ih;

  let out = "";
  for (let k = 0; k <= 4; k++) {
    const y = pad.t + ih * (k / 4);
    const bv = bHi - (bHi - bLo) * (k / 4);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(bv, 2)}×</text>`;
    out += `<text x="${W - pad.r + 5}" y="${(y + 4).toFixed(1)}" fill="var(--text-3)" font-size="10">${100 - k * 25}%</text>`;
  }
  const step = Math.max(1, Math.floor((rows.length - 1) / 4));
  rows.forEach((r, i) => {
    if (i % step === 0 || i === rows.length - 1) {
      out += `<text x="${xAt(i).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="10">${esc(r.auctionDate.slice(2, 7))}</text>`;
    }
  });
  const path = (fn, col) => {
    const d = rows.map((r, i) => `${i ? "L" : "M"}${xAt(i).toFixed(1)} ${fn(r).toFixed(1)}`).join(" ");
    return `<path d="${d}" fill="none" stroke="${col}" stroke-width="2" stroke-linejoin="round"/>`;
  };
  out += path(r => yP(r.dealerPct), "var(--text-3)");
  out += path(r => yP(r.indirectPct), "var(--up)");
  out += path(r => yB(r.bidToCover), "var(--accent)");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, `${AU.term} Auction Demand`, "Auctions");

  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const idx = Math.max(0, Math.min(rows.length - 1, Math.round(((e.clientX - r.left - pad.l) / iw) * (rows.length - 1))));
    const x = rows[idx];
    tip.innerHTML = `<b>${esc(x.auctionDate)} (${esc(x.grade)})</b><div>BTC: ${num(x.bidToCover, 2)}× · Yield: ${x.highYield != null ? num(x.highYield, 3) + "%" : "—"}</div><div>Indirect: ${num(x.indirectPct, 1)}% · Direct: ${num(x.directPct, 1)}% · Dealer: ${num(x.dealerPct, 1)}%</div>`;
    tip.style.left = Math.min(r.width - 90, Math.max(90, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => { tip.style.opacity = "0"; };
}

function drawWallChart() {
  const svg = $("auWallSvg"), tip = $("auWallTip");
  const rows = AU.d?.supply?.byYear || [];
  if (!svg || !rows.length) return;
  const W = svg.clientWidth || 560, H = svg.clientHeight || 220;
  const pad = {t: 14, r: 14, b: 26, l: 46};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const hi = Math.max(...rows.map(r => r.billions), 1) * 1.1;
  const bw = Math.max(10, iw / rows.length - 6);
  let out = "";
  for (let k = 0; k <= 4; k++) {
    const v = hi * (k / 4), y = pad.t + ih - (v / hi) * ih;
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)" stroke-width="1"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">$${num(v / 1000, 1)}T</text>`;
  }
  rows.forEach((r, i) => {
    const x = pad.l + (i + 0.5) * (iw / rows.length) - bw / 2;
    const h = (r.billions / hi) * ih;
    const y = pad.t + ih - h;
    out += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="var(--accent)" opacity="0.85"/>`;
    out += `<text x="${(x + bw / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="10">${esc(r.year)}</text>`;
  });
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, "US Treasury Maturity Wall", "Auctions");

  svg.onmousemove = e => {
    const r = svg.getBoundingClientRect();
    const idx = Math.max(0, Math.min(rows.length - 1, Math.floor(((e.clientX - r.left - pad.l) / iw) * rows.length)));
    const x = rows[idx];
    tip.innerHTML = `<b>${esc(x.year)}</b><div>Maturing: $${num(x.billions, 0)}B</div>`;
    tip.style.left = Math.min(r.width - 70, Math.max(70, e.clientX - r.left)) + "px";
    tip.style.opacity = "1";
  };
  svg.onmouseleave = () => { tip.style.opacity = "0"; };
}

function renderRecent() {
  const list = (AU.d?.recent || []).filter(r => AU.filter === "all" || r.securityType === AU.filter);
  $("auRecTable").innerHTML = `<thead><tr><th scope="col">Auction Date</th><th scope="col">CUSIP</th><th scope="col">Security</th><th scope="col">Size</th><th scope="col">High Yield</th><th scope="col">vs Prior</th><th scope="col">BTC</th><th scope="col">Indirect</th><th scope="col">Direct</th><th scope="col">Dealer</th><th scope="col">Grade</th></tr></thead><tbody>`
    + (list.map(r => `<tr>
      <td class="muted">${esc(r.auctionDate)}</td>
      <td><a class="more" style="margin:0" href="/bond.html?cusip=${encodeURIComponent(r.cusip)}">${esc(r.cusip)}</a></td>
      <td><b>${esc(r.securityTerm)} ${esc(r.securityType)}</b>${r.reopening ? ' <span class="muted">Reopen</span>' : ""}</td>
      <td class="muted">${r.offeringAmount ? "$" + compact(r.offeringAmount) : "—"}</td>
      <td><b>${r.highYield != null ? num(r.highYield, 3) + "%" : "—"}</b></td>
      <td class="${cls(r.yieldChgBp == null ? null : -r.yieldChgBp)}">${r.yieldChgBp != null ? `${r.yieldChgBp >= 0 ? "+" : "−"}${num(Math.abs(r.yieldChgBp), 1)} bp` : "—"}</td>
      <td>${num(r.bidToCover, 2)}×</td>
      <td>${num(r.indirectPct, 1)}%</td>
      <td class="muted">${num(r.directPct, 1)}%</td>
      <td class="muted">${num(r.dealerPct, 1)}%</td>
      <td><span class="tw-grade ${esc(r.grade)}">${esc(r.grade)}</span></td>
    </tr>`).join("") || `<tr><td colspan="11" class="empty">No auctions found.</td></tr>`) + "</tbody>";
}

async function load() {
  try {
    const d = await getJSON("/api/auctions/overview");
    AU.d = d;
    refetchIfStale(d, "auctions", load);
    $("auMeta").textContent = `TreasuryDirect & FiscalData · As of ${d.asOf}`;
    const s = d.summary || {};
    const nxt = s.nextAuction;
    $("auKpis").innerHTML = [
      ["Next Auction", nxt ? `${nxt.securityTerm} ${nxt.securityType}` : "—", nxt ? `${nxt.auctionDate}${nxt.offeringAmount ? " · $" + compact(nxt.offeringAmount) : ""}` : ""],
      ["Avg Bid-to-Cover", s.avgBidToCover != null ? num(s.avgBidToCover, 2) + "×" : "—", "Last 12 Notes/Bonds/TIPS"],
      ["Avg Indirect Takedown", s.avgIndirectPct != null ? num(s.avgIndirectPct, 1) + "%" : "—", "Foreign & institutional"],
      ["Marketable Debt", s.totalDebtT != null ? "$" + num(s.totalDebtT, 2) + "T" : "—", s.wamYears != null ? `WAM: ${num(s.wamYears, 2)} yrs` : ""],
      ["T-Bill Share", s.billSharePct != null ? num(s.billSharePct, 1) + "%" : "—", "Of marketable debt"],
    ].map(([k, v, sub]) => `<div class="tw-kpi"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div><div class="d muted">${esc(sub)}</div></div>`).join("");

    const terms = Object.keys(d.termHistory || {});
    const sel = $("auTermSel");
    sel.innerHTML = terms.map(t => `<option value="${esc(t)}">${esc(t)}</option>`).join("");
    AU.term = terms.includes("10-Year Note") ? "10-Year Note" : (terms[0] || "");
    sel.value = AU.term;
    drawDemandChart();
    drawWallChart();

    $("auTypeTable").innerHTML = `<thead><tr><th>Type</th><th>Outstanding</th><th>Share</th></tr></thead><tbody>`
      + (d.supply?.byType || []).map(t => `<tr><td><b>${esc(t.type)}</b></td><td>$${num(t.trillions, 2)}T</td><td class="muted">${num(t.pct, 1)}%</td></tr>`).join("") + "</tbody>";

    $("auUpTable").innerHTML = `<thead><tr><th scope="col">Auction Date</th><th scope="col">Issue Date</th><th scope="col">Security</th><th scope="col">CUSIP</th><th scope="col">Offering</th><th scope="col">Status</th></tr></thead><tbody>`
      + ((d.upcoming || []).map(u => `<tr>
        <td><b>${esc(u.auctionDate)}</b></td>
        <td class="muted">${esc(u.issueDate)}</td>
        <td><b>${esc(u.securityTerm)} ${esc(u.securityType)}</b></td>
        <td class="muted">${esc(u.cusip || "TBD")}</td>
        <td>${u.offeringAmount ? "$" + compact(u.offeringAmount) : "—"}</td>
        <td class="muted">${u.reopening ? "Reopening" : "New issue"}</td>
      </tr>`).join("") || `<tr><td colspan="6" class="empty">No upcoming auctions announced.</td></tr>`) + "</tbody>";

    renderRecent();
  } catch {
    $("auMeta").textContent = "Failed to load auction data";
  }
}

$("auTermSel").onchange = e => { AU.term = e.target.value; drawDemandChart(); };
$("auFilter").addEventListener("click", e => {
  const b = e.target.closest("button[data-f]"); if (!b) return;
  AU.filter = b.dataset.f;
  document.querySelectorAll("#auFilter button").forEach(x => x.classList.toggle("on", x === b));
  renderRecent();
});

initHeader();
marketOpen();
load();
