import {registerChart} from "/lib/export.js";
import {$, cls, esc, flagImg, getJSON, marketOpen, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const PARAMS = new URLSearchParams(location.search);
const CODE = (PARAMS.get("c") || "AR").trim().toUpperCase();
const CT = {d: null, mode: "spread", sortCol: "years", sortDir: 1};

const fmtAmt = (v, ccy = "USD") => {
  if (v == null || isNaN(v) || v <= 0) return "—";
  if (v >= 1e12) return `${ccy} ${num(v / 1e12, 2)}T`;
  if (v >= 1e9) return `${ccy} ${num(v / 1e9, 1)}B`;
  if (v >= 1e6) return `${ccy} ${num(v / 1e6, 0)}M`;
  return `${ccy} ${num(v, 0)}`;
};
const outCls = o => /pos/i.test(o || "") ? "up" : /neg/i.test(o || "") ? "down" : "muted";
const bondHref = b => b.isin ? `/bond.html?isin=${encodeURIComponent(b.isin)}` : b.cusip ? `/bond.html?cusip=${encodeURIComponent(b.cusip)}` : quoteUrl(b.name);

function renderKpis() {
  const d = CT.d, k = d.kpis || {}, r = d.ratings || {};
  const ytwRange = (k.ytwMin != null && k.ytwMax != null) ? `${num(k.ytwMin, 1)}–${num(k.ytwMax, 1)}%` : "—";
  const spRange = (k.spreadMin != null && k.spreadMax != null) ? `${num(k.spreadMin, 0)}–${num(k.spreadMax, 0)} bp` : "—";
  const matSpan = (k.maturityMin && k.maturityMax) ? `mature ${k.maturityMin}–${k.maturityMax}` : "";

  $("ctKpis").innerHTML = `
    <div class="tw-kpi ct-rat-kpi">
      <div class="k">Issuer Ratings</div>
      <div class="ct-rats">
        <div><b>${esc(r.moodys || "—")}</b><span class="muted">Moody's</span><em class="${outCls(r.moodysOut)}">${esc(r.moodysOut || "")}</em></div>
        <div><b>${esc(r.sp || "—")}</b><span class="muted">S&amp;P</span><em class="${outCls(r.spOut)}">${esc(r.spOut || "")}</em></div>
        <div><b>${esc(r.fitch || "—")}</b><span class="muted">Fitch</span><em class="${outCls(r.fitchOut)}">${esc(r.fitchOut || "")}</em></div>
      </div>
    </div>
    <div class="tw-kpi">
      <div class="k">Yield to Worst <span class="muted" style="float:right">${k.bondCount || 0} bonds</span></div>
      <div class="v">${esc(ytwRange)}</div>
      <div class="d muted">${k.ytwLowBond ? `Low ${esc(k.ytwLowBond)} · High ${esc(k.ytwHighBond)}` : "—"}</div>
    </div>
    <div class="tw-kpi">
      <div class="k">G-Spread <span class="muted" style="float:right">${esc(d.benchmarkLabel || "vs UST")}</span></div>
      <div class="v">${esc(spRange)}</div>
      <div class="d muted">Each bond against benchmark curve</div>
    </div>
    <div class="tw-kpi">
      <div class="k">Outstanding</div>
      <div class="v">${esc(fmtAmt(k.totalOutstanding, d.currency))}</div>
      <div class="d muted">${k.bondCount || 0} ${esc(d.currency)} bonds${matSpan ? " · " + matSpan : ""}</div>
    </div>`;
}

function drawScatter() {
  const d = CT.d, svg = $("scSvg"), tip = $("scTip");
  if (!d || !svg) return;
  const isSpread = CT.mode === "spread";
  $("scTitle").textContent = `${d.currency} ${isSpread ? "G-Spread" : "Yield to Worst"} by Duration`;

  const pts = (d.bonds || []).filter(b => b.modDur != null && (isSpread ? b.gSpread != null : b.ytm != null));
  if (!pts.length) {
    svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="12">No ${isSpread ? "G-spread" : "yield"} data for this country</text>`;
    return;
  }
  const W = svg.clientWidth || 560, H = svg.clientHeight || 280;
  const pad = {t: 18, r: 22, b: 34, l: 52};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;

  const xs = pts.map(b => b.modDur);
  const ys = pts.map(b => isSpread ? b.gSpread : b.ytm);
  const maxOut = Math.max(...pts.map(b => b.outstanding || 0), 1);
  let xLo = Math.max(0, Math.min(...xs) - 0.4), xHi = Math.max(...xs) + 0.5;
  let yLo = Math.min(...ys), yHi = Math.max(...ys);
  const ySp = Math.max(isSpread ? 40 : 0.4, yHi - yLo);
  yLo -= ySp * 0.14; yHi += ySp * 0.14;

  const xAt = x => pad.l + ((x - xLo) / Math.max(0.1, xHi - xLo)) * iw;
  const yAt = y => pad.t + ih - ((y - yLo) / Math.max(0.1, yHi - yLo)) * ih;

  let out = "";
  for (let i = 0; i <= 4; i++) {
    const v = yLo + (yHi - yLo) * (i / 4), y = yAt(v);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 7}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${isSpread ? num(v, 0) : num(v, 1) + "%"}</text>`;
  }
  for (let i = 0; i <= 4; i++) {
    const v = xLo + (xHi - xLo) * (i / 4), x = xAt(v);
    out += `<line x1="${x.toFixed(1)}" x2="${x.toFixed(1)}" y1="${pad.t}" y2="${H - pad.b}" stroke="var(--line)" stroke-dasharray="2 3" opacity="0.5"/>`;
    out += `<text x="${x.toFixed(1)}" y="${H - 12}" text-anchor="middle" fill="var(--text-3)" font-size="10">${num(v, 1)}y</text>`;
  }
  out += `<text x="${W - pad.r}" y="${H - 2}" text-anchor="end" fill="var(--text-3)" font-size="10">MODIFIED DURATION · YR</text>`;

  // Smooth curve through sorted duration points
  const sorted = [...pts].sort((a, b) => a.modDur - b.modDur);
  const pathD = sorted.map((b, i) => `${i ? "L" : "M"}${xAt(b.modDur).toFixed(1)} ${yAt(isSpread ? b.gSpread : b.ytm).toFixed(1)}`).join(" ");
  out += `<path d="${pathD}" fill="none" stroke="var(--accent)" stroke-width="1.4" opacity="0.35"/>`;

  pts.forEach((b, idx) => {
    const cx = xAt(b.modDur), cy = yAt(isSpread ? b.gSpread : b.ytm);
    const r = b.outstanding ? Math.max(4.5, Math.min(12, 4 + Math.sqrt(b.outstanding / maxOut) * 8)) : 6;
    out += `<circle class="ct-dot" data-idx="${idx}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="var(--accent)" fill-opacity="0.28" stroke="var(--text)" stroke-width="1.6" style="cursor:pointer"/>`;
  });

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, {
    title: `${d.name} ${isSpread ? "G-Spread" : "Yield"} by Duration`,
    sub: `${d.currency} · ${sorted.length} bonds`,
    kind: "line",
    x: sorted.map(b => `${b.shortName || b.isin || b.cusip || ""} (${num(b.modDur, 2)}y)`),
    series: [{name: isSpread ? "G-Spread (bp)" : "YTM (%)", values: sorted.map(b => isSpread ? b.gSpread : b.ytm)}],
    suffix: isSpread ? " bp" : "%",
    dec: isSpread ? 0 : 2,
  });

  svg.querySelectorAll(".ct-dot").forEach(el => {
    const b = pts[+el.dataset.idx];
    el.addEventListener("mouseenter", e => {
      const rect = svg.getBoundingClientRect();
      tip.innerHTML = `<b>${esc(b.shortName || b.name)}</b>`
        + `<div class="muted">${esc(b.isin || b.cusip || "")} · Mat ${esc(b.maturity || "—")}</div>`
        + `<div>Price: <b>${b.price != null ? num(b.price, 2) : "—"}</b> · YTM: <b>${b.ytm != null ? num(b.ytm, 2) + "%" : "—"}</b></div>`
        + `<div>Mod. Dur: <b>${num(b.modDur, 2)}y</b>${b.gSpread != null ? ` · G-Spread: <b>${num(b.gSpread, 0)} bp</b>` : ""}</div>`
        + (b.outstanding ? `<div>Outstanding: <b>${esc(fmtAmt(b.outstanding, d.currency))}</b></div>` : "");
      tip.style.left = Math.min(rect.width - 110, Math.max(90, e.clientX - rect.left)) + "px";
      tip.style.opacity = "1";
    });
    el.addEventListener("mouseleave", () => { tip.style.opacity = "0"; });
    el.addEventListener("click", () => { location.href = bondHref(b); });
  });
}

function drawMaturityWall() {
  const d = CT.d, svg = $("mwSvg"), tip = $("mwTip");
  const wall = d?.maturityWall || [];
  if (!svg) return;
  $("mwUnit").textContent = `${d.currency} B`;
  if (!wall.length) {
    svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="12">No principal maturity schedule available</text>`;
    return;
  }
  const W = svg.clientWidth || 560, H = svg.clientHeight || 280;
  const pad = {t: 18, r: 16, b: 32, l: 46};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const maxP = Math.max(...wall.map(w => w.principal), 0.1);
  const yHi = maxP * 1.15;
  const yAt = v => pad.t + ih - (v / yHi) * ih;
  const barSlot = iw / wall.length;
  const barW = Math.max(6, Math.min(34, barSlot * 0.68));

  let out = "";
  for (let i = 0; i <= 4; i++) {
    const v = yHi * (i / 4), y = yAt(v);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 6}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(v, v >= 10 ? 0 : 1)}</text>`;
  }

  const labelStep = Math.max(1, Math.ceil(wall.length / 12));
  wall.forEach((w, idx) => {
    const cx = pad.l + idx * barSlot + barSlot / 2;
    const x = cx - barW / 2;
    const y = yAt(w.principal);
    const h = Math.max(2, pad.t + ih - y);
    out += `<rect class="mw-bar" data-idx="${idx}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="var(--up)" fill-opacity="0.82" style="cursor:pointer"/>`;
    if (idx % labelStep === 0 || idx === wall.length - 1) {
      out += `<text x="${cx.toFixed(1)}" y="${H - 10}" text-anchor="middle" fill="var(--text-3)" font-size="10">'${String(w.year).slice(-2)}</text>`;
    }
  });

  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  registerChart(svg, {
    title: `${d.name} Principal Due by Year`,
    sub: `${d.currency} Billions`,
    kind: "bar",
    x: wall.map(w => String(w.year)),
    series: [{name: `Principal (${d.currency} B)`, values: wall.map(w => w.principal)}],
    suffix: ` ${d.currency} B`,
    dec: 2,
  });

  svg.querySelectorAll(".mw-bar").forEach(el => {
    const w = wall[+el.dataset.idx];
    el.addEventListener("mouseenter", e => {
      const rect = svg.getBoundingClientRect();
      const list = (w.bonds || []).slice(0, 5).map(b => `<div class="muted">${esc(b.name)} · ${esc(b.maturity || "")}</div>`).join("");
      tip.innerHTML = `<b>${w.year} · ${esc(d.currency)} ${num(w.principal, 2)}B</b><div>${w.count} bond${w.count === 1 ? "" : "s"} maturing</div>${list}`;
      tip.style.left = Math.min(rect.width - 110, Math.max(90, e.clientX - rect.left)) + "px";
      tip.style.opacity = "1";
    });
    el.addEventListener("mouseleave", () => { tip.style.opacity = "0"; });
  });
}

function renderTable() {
  const d = CT.d;
  const rows = [...(d.bonds || [])].sort((a, b) => {
    const av = a[CT.sortCol], bv = b[CT.sortCol];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return (av < bv ? -1 : av > bv ? 1 : 0) * CT.sortDir;
  });
  $("tbCount").textContent = `${rows.length} tracked`;
  const th = (col, label) => `<th scope="col" data-sort="${col}" style="cursor:pointer">${label}${CT.sortCol === col ? (CT.sortDir > 0 ? " ▲" : " ▼") : ""}</th>`;
  $("ctTable").innerHTML = `<thead><tr>
    ${th("shortName", "Bond")}${th("coupon", "Coupon")}${th("maturity", "Maturity")}
    ${th("price", "Price")}${th("ytm", "YTM")}${th("modDur", "Dur. Y")}
    ${th("gSpread", "G-Spread (bp)")}${th("outstanding", `Outst. (${esc(d.currency)})`)}
  </tr></thead><tbody>` + rows.map(b => `
    <tr class="click" data-href="${esc(bondHref(b))}">
      <td><b>${esc(b.shortName || b.name)}</b><div class="muted" style="font-size:11px">${esc(b.isin || b.cusip || "")}</div></td>
      <td>${b.coupon != null ? num(b.coupon, 3) + "%" : "—"}</td>
      <td class="muted">${esc(b.maturity || "—")}</td>
      <td><b>${b.price != null ? num(b.price, 2) : "—"}</b></td>
      <td class="${b.ytm != null && b.ytm >= 8 ? "up" : ""}"><b>${b.ytm != null ? num(b.ytm, 2) + "%" : "—"}</b></td>
      <td>${b.modDur != null ? num(b.modDur, 2) : "—"}</td>
      <td>${b.gSpread != null ? num(b.gSpread, 0) : "—"}</td>
      <td class="muted">${b.outstanding ? fmtAmt(b.outstanding, "") : "—"}</td>
    </tr>`).join("") + "</tbody>";

  $("ctTable").querySelectorAll("th[data-sort]").forEach(el => {
    el.onclick = () => {
      if (CT.sortCol === el.dataset.sort) CT.sortDir *= -1;
      else { CT.sortCol = el.dataset.sort; CT.sortDir = 1; }
      renderTable();
    };
  });
  $("ctTable").querySelectorAll("tr.click").forEach(tr => {
    tr.onclick = () => { location.href = tr.dataset.href; };
  });
}

async function loadSwitcher() {
  try {
    const res = await getJSON("/api/sovereigns/countries");
    $("ctSwitch").innerHTML = (res.countries || []).map(c =>
      `<a class="chip-link ${c.code === CODE ? "on" : ""}" href="/country.html?c=${encodeURIComponent(c.code)}">${flagImg(c.code.toLowerCase(), 14)} ${esc(c.code)}</a>`
    ).join("");
  } catch {}
}

async function load() {
  try {
    const d = await getJSON(`/api/sovereigns/country/${encodeURIComponent(CODE)}`);
    if (!d || !d.code) return;
    $("ctError").hidden = true;
    CT.d = d;
    refetchIfStale(d, `country:${CODE}`, load);
    document.title = `${d.name} Bonds · T-Will`;
    $("ctFlag").innerHTML = flagImg(d.code.toLowerCase(), 34);
    $("ctTitle").textContent = `${d.name} government bonds`;
    $("ctCode").textContent = d.code;
    $("ctSub").textContent = `Sovereign · ${d.officialName} · ${d.source}`;
    $("ctAsOf").innerHTML = `<div class="muted">Prices as of</div><div style="font-weight:600;margin-top:2px">${esc(d.asOf || "—")}</div>`;
    renderKpis();
    drawScatter();
    drawMaturityWall();
    renderTable();
  } catch (e) {
    $("ctError").hidden = false;
    $("ctError").textContent = `Could not load sovereign bonds for ${CODE}: ${e.message}`;
  }
}

initHeader();
$("mktDot").classList.toggle("open", marketOpen());
$("mktText").textContent = marketOpen() ? "Market open" : "Market closed";
$("scMode").addEventListener("click", e => {
  const b = e.target.closest("button[data-m]"); if (!b) return;
  CT.mode = b.dataset.m;
  $("scMode").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
  drawScatter();
});
addEventListener("resize", () => { if (CT.d) { drawScatter(); drawMaturityWall(); } });
loadSwitcher();
load();
