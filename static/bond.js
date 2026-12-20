import {drawChart} from "/lib/charts.js";
import {registerChart} from "/lib/export.js";
import {$, ago, ccyFlagImg, cls, compact, esc, flagCodeFor, flagImg, getJSON, isCusip, isIsin, logoImg, marketOpen, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {openArticle} from "/lib/news.js";

const PARAMS = new URLSearchParams(location.search);
const RAW_ISIN = (PARAMS.get("isin") || "").trim().toUpperCase();
const RAW_CUSIP = (PARAMS.get("cusip") || "").trim().toUpperCase();
const RAW_SYM = (PARAMS.get("s") || "").trim();
const ISIN = RAW_ISIN || (isIsin(RAW_SYM) ? RAW_SYM.toUpperCase() : "");
const CUSIP = ISIN ? "" : (RAW_CUSIP || (isCusip(RAW_SYM) ? RAW_SYM.toUpperCase() : ""));
const SYM = (ISIN || CUSIP) ? "" : (RAW_SYM || "^TNX");

const KIND = {Bill: "Treasury bill", Note: "Treasury note", Bond: "Treasury bond", TIPS: "TIPS", FRN: "Floating-rate note"};
const day = s => s ? new Date(s.slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"}) : "—";
const dayMs = ms => ms == null ? "—" : new Date(ms).toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"});
const bp = x => x == null ? "—" : `${x >= 0 ? "+" : "−"}${num(Math.abs(x), 1)} bp`;
const usd = (x, d = 2) => x == null || isNaN(x) ? "—" : (x < 0 ? "−$" : "$") + num(Math.abs(x), d);
const p32 = p => {
  const w = Math.floor(p), t = (p - w) * 32, ti = Math.floor(t + 1e-9);
  return `${w}-${String(ti).padStart(2, "0")}${t - ti >= 0.5 - 1e-6 ? "+" : ""}`;
};
const kv = rows => rows.filter(r => r[1] != null && r[1] !== "—").map(([k, v, c]) => `<div><span>${esc(k)}</span><b class="${c || ""}">${esc(v)}</b></div>`).join("");

// ================== CUSIP MODE ==================
const B = {d: null, face: Math.max(100, +localStorage.getItem("bondFace") || 10000), allFlows: false, histRange: "1M"};

function repriceAtShift(shiftBp) {
  const d = B.d, v = d.v;
  if (!d.flows || v.ytm == null) return null;
  const y0 = v.ytm / 100, dy = shiftBp / 1e4, y = y0 + dy;
  if (y <= -0.05) return null;
  const acc = v.accrued || 0;
  let newClean = v.price;
  if (d.type === "Bill") {
    const days = Math.max(1, Math.round(v.years * 365));
    const t = days / 365;
    newClean = days <= 182 ? 100 / (1 + t * y) : 100 / (1 + t * y + (t / 2 - 0.25) * y * y);
  } else {
    const settle = new Date(d.priceDate + "T12:00:00Z");
    const dirty = d.flows.reduce((sum, f) => {
      const yrs = Math.max(0.001, (new Date(f.date + "T12:00:00Z") - settle) / (365.25 * 86400000));
      return sum + (f.coupon + f.principal) / Math.pow(1 + y / 2, yrs * 2);
    }, 0);
    newClean = dirty - acc;
  }
  const chgPx = newClean - v.price;
  const durEstPx = v.price - v.price * (v.duration || 0) * dy;
  const convGain = newClean - durEstPx;
  const f = B.face / 100;
  return {newYield: v.ytm + shiftBp / 100, newClean, chgPx, durEstPx, convGain, pnl: chgPx * f};
}

function updateShockSimulator() {
  const shift = +$("shockSlider").value;
  $("shockVal").textContent = `${shift >= 0 ? "+" : "−"}${Math.abs(shift)} bp`;
  const res = repriceAtShift(shift);
  if (!res) return;
  $("shockOut").innerHTML = kv([
    ["Shifted Yield", num(res.newYield, 3) + "%"],
    ["Repriced Clean Price", num(res.newClean, 3)],
    ["Duration-Only Est.", num(res.durEstPx, 3)],
    ["Convexity Gain", `${res.convGain >= 0 ? "+" : "−"}${num(Math.abs(res.convGain), 3)} (${usd(res.convGain * B.face / 100)})`, cls(res.convGain)],
    [`P&L on ${usd(B.face, 0)}`, usd(res.pnl), cls(res.pnl)],
  ]);
}

function drawCusipCurve() {
  const d = B.d, svg = $("curveSvg");
  const pts = d.curve || [];
  if (!pts.length || !svg) return;
  const W = svg.clientWidth || 560, H = 200;
  const pad = {t: 14, r: 16, b: 26, l: 40};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const maxX = Math.sqrt(Math.max(...pts.map(p => p.years), 1));
  const ys = pts.map(p => p.ytm);
  let lo = Math.min(...ys), hi = Math.max(...ys);
  const sp = Math.max(0.2, hi - lo);
  lo -= sp * 0.1; hi += sp * 0.1;
  const xAt = yr => pad.l + (Math.sqrt(Math.max(0, yr)) / maxX) * iw;
  const yAt = y => pad.t + ih - ((y - lo) / (hi - lo)) * ih;

  let out = "";
  for (let k = 0; k <= 4; k++) {
    const v = lo + (hi - lo) * (k / 4), y = yAt(v);
    out += `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="var(--line)"/>`;
    out += `<text x="${pad.l - 5}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="var(--text-3)" font-size="10">${num(v, 2)}</text>`;
  }
  for (const yr of [0.25, 1, 2, 5, 10, 20, 30]) {
    if (Math.sqrt(yr) <= maxX * 1.02) {
      out += `<text x="${xAt(yr).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--text-3)" font-size="10">${yr < 1 ? "3M" : yr + "Y"}</text>`;
    }
  }
  pts.forEach(p => {
    const isThis = p.s === d.cusip;
    if (isThis) return;
    out += `<circle cx="${xAt(p.years).toFixed(1)}" cy="${yAt(p.ytm).toFixed(1)}" r="${p.otr ? 4 : 2.5}" fill="${p.otr ? "var(--text)" : "var(--text-3)"}" opacity="${p.otr ? 0.85 : 0.4}" style="cursor:pointer" data-cusip="${esc(p.s)}"><title>${esc(p.n)} · ${num(p.ytm, 3)}%</title></circle>`;
  });
  const me = pts.find(p => p.s === d.cusip);
  if (me) {
    out += `<circle cx="${xAt(me.years).toFixed(1)}" cy="${yAt(me.ytm).toFixed(1)}" r="6" fill="var(--accent)" stroke="var(--card-solid)" stroke-width="2"/>`;
  }
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.innerHTML = out;
  svg.onclick = e => {
    const c = e.target.closest("[data-cusip]");
    if (c) location.href = `/bond.html?cusip=${encodeURIComponent(c.dataset.cusip)}`;
  };
}

async function loadCusipHistory() {
  try {
    const h = await getJSON(`/api/screener/bond/${encodeURIComponent(CUSIP)}/history?range=${B.histRange}`);
    if (h.points?.length) {
      drawChart($("cHistSvg"), $("cHistTip"), h.points, {yAxis: true, decimals: 3});
      registerChart($("cHistSvg"), `${CUSIP} Yield History`, "Bonds");
    } else if (h.loading) {
      setTimeout(loadCusipHistory, 2500);
    }
  } catch {}
}

async function initCusip() {
  $("backLink").href = "/bonds.html#treasuries";
  $("backLink").textContent = "‹ Back to US Treasuries";
  try {
    const d = await getJSON(`/api/screener/bond/${encodeURIComponent(CUSIP)}`);
    B.d = d;
    const v = d.v, k = d.type;
    document.title = `${d.name} · ${d.cusip} · T-Will`;
    $("bSym").textContent = d.cusip;
    $("bType").textContent = KIND[k] || k;
    $("bTerm").textContent = [d.term && `${d.term} term`, d.status].filter(Boolean).join(" · ");
    $("bFlag").innerHTML = flagImg("us", 34);
    $("bName").textContent = d.name.replace(" · ", ", due ");
    $("bMainVal").textContent = v.ytm != null ? num(v.ytm, 3) + "%" : "—";
    $("bChg").textContent = v.ytmChange != null ? bp(v.ytmChange) : "";
    $("bChg").className = "pill " + cls(v.ytmChange == null ? null : -v.ytmChange);
    $("bChg").hidden = v.ytmChange == null;
    if (v.spreadToCurve != null) {
      $("bSpread").hidden = false;
      $("bSpread").textContent = `${v.spreadToCurve >= 0 ? "+" : "−"}${num(Math.abs(v.spreadToCurve), 1)} bp ${v.spreadToCurve >= 0 ? "cheap" : "rich"} vs curve`;
      $("bSpread").className = "pill " + cls(v.spreadToCurve);
    }
    $("bSubVal").innerHTML = `Price <b>${num(v.price, 4)}</b> <span class="muted">(${p32(v.price)})</span>`;
    $("bTime").textContent = `TreasuryDirect FedInvest EOD · ${day(d.priceDate)}`;
    $("bSide").innerHTML = `<div class="muted">Matures</div><div class="ext-p">${day(d.maturityDate)}</div><div class="muted">${num(v.years, 2)} years</div>`;

    $("cusipBody").hidden = false;
    $("bStats").innerHTML = kv([
      ["Yield to maturity", v.ytm != null ? num(v.ytm, 3) + "%" : null],
      ["Spread vs curve", v.spreadToCurve != null ? bp(v.spreadToCurve) : null, cls(v.spreadToCurve)],
      ["Coupon", k === "Bill" ? "Discount" : v.coupon != null ? num(v.coupon, 3) + "%" : null],
      ["Clean price", num(v.price, 4)],
      ["Accrued interest", v.accrued != null ? num(v.accrued, 4) : null],
      ["Full price", d.dirty != null ? num(d.dirty, 4) : null],
      ["Modified duration", v.duration != null ? num(v.duration, 2) : null],
      ["Convexity", v.convexity != null ? num(v.convexity, 2) : null],
      ["DV01 per $1M", v.dv01 != null ? usd(v.dv01, 0) : null],
      ["Outstanding", v.outstanding ? "$" + compact(v.outstanding) : null],
    ]);
    const i = d.issue || {};
    $("bIssue").innerHTML = kv([
      ["CUSIP", d.cusip], ["Original term", i.originalTerm || d.term], ["Dated date", i.datedDate ? day(i.datedDate) : null],
      ["Original issue", i.originalIssueDate ? day(i.originalIssueDate) : null], ["Frequency", i.frequency],
      ["Strippable", i.strippable], ["Callable", i.callable],
    ]) || `<div class="empty">No issue details.</div>`;

    $("bNear").innerHTML = (d.nearby || []).map(r => `<a class="b-near" href="/bond.html?cusip=${encodeURIComponent(r.s)}">
      <span><b>${esc(r.n.replace(" · ", ", "))}</b><span class="muted">${esc(r.s)}${r.otr ? " · on the run" : ""}</span></span>
      <span class="b-near-r"><b>${num(r.ytm, 3)}%</b></span></a>`).join("") || `<div class="empty">No nearby issues.</div>`;

    const f = B.face / 100;
    $("holdCard").hidden = !d.flows;
    if (d.flows) {
      const renderHold = () => {
        const fac = B.face / 100;
        const cpns = d.flows.reduce((s, x) => s + x.coupon, 0) * fac;
        $("bHold").innerHTML = kv([
          ["Cost incl. accrued", usd((d.dirty ?? v.price) * fac)],
          ["Annual coupon", v.coupon != null ? usd(v.coupon * B.face / 100) : null],
          ["Remaining coupons", usd(cpns)],
          ["1 bp DV01", v.dv01 != null ? usd(v.dv01 * B.face / 1e6) : null],
        ]);
      };
      $("bFace").value = B.face;
      $("bFace").oninput = () => { B.face = Math.max(100, +$("bFace").value || 100); localStorage.setItem("bondFace", B.face); renderHold(); updateShockSimulator(); };
      renderHold();
    }

    $("pyCard").hidden = !d.scenarios;
    if (d.scenarios) {
      updateShockSimulator();
      $("shockSlider").oninput = updateShockSimulator;
      $("shockReset").onclick = () => { $("shockSlider").value = 0; updateShockSimulator(); };
      const rows = [...d.scenarios.filter(s => s.bp < 0), {bp: 0, ytm: v.ytm, price: v.price}, ...d.scenarios.filter(s => s.bp > 0)];
      $("scenTable").innerHTML = `<thead><tr><th>Shift</th><th>Yield</th><th>Price</th><th>Price Δ %</th></tr></thead><tbody>`
        + rows.map(s => {
          const ch = s.price - v.price;
          return `<tr class="${s.bp === 0 ? "b" : ""}"><td>${s.bp === 0 ? "Today" : bp(s.bp)}</td><td>${num(s.ytm, 3)}%</td><td>${num(s.price, 3)}</td><td class="${cls(ch)}">${s.bp === 0 ? "—" : `${ch >= 0 ? "+" : "−"}${num(Math.abs(ch / v.price * 100), 2)}%`}</td></tr>`;
        }).join("") + "</tbody>";
    }

    $("cfCard").hidden = !d.flows;
    if (d.flows) {
      const show = d.flows.slice(0, 12);
      $("cfSub").textContent = `${d.flows.length} payments remaining`;
      $("cfTable").innerHTML = `<thead><tr><th>Date</th><th>Interest</th><th>Principal</th><th>PV</th></tr></thead><tbody>`
        + show.map(x => `<tr><td>${day(x.date)}</td><td>${usd(x.coupon * f)}</td><td>${usd(x.principal * f)}</td><td>${usd(x.pv * f)}</td></tr>`).join("") + "</tbody>";
    }

    if (d.auctions?.length) {
      $("aucCard").hidden = false;
      $("aucSub").textContent = `${d.auctions.length} auction(s)`;
      $("aucTable").innerHTML = `<thead><tr><th>Issue Date</th><th>High Yield</th><th>BTC</th><th>Indirect %</th><th>Dealer %</th><th>Accepted</th></tr></thead><tbody>`
        + d.auctions.map(a => `<tr><td>${day(a.issueDate)}</td><td>${a.highYield != null ? num(a.highYield, 3) + "%" : "—"}</td><td>${a.bidToCover != null ? num(a.bidToCover, 2) + "×" : "—"}</td><td>${a.indirectPct != null ? num(a.indirectPct, 1) + "%" : "—"}</td><td>${a.dealerPct != null ? num(a.dealerPct, 1) + "%" : "—"}</td><td>${a.accepted ? "$" + compact(a.accepted) : "—"}</td></tr>`).join("") + "</tbody>";
    }

    drawCusipCurve();
    loadCusipHistory();
    $("cHistRanges").addEventListener("click", e => {
      const b = e.target.closest("button[data-r]"); if (!b) return;
      B.histRange = b.dataset.r;
      document.querySelectorAll("#cHistRanges button").forEach(x => x.classList.toggle("on", x === b));
      loadCusipHistory();
    });
  } catch {
    $("bError").hidden = false;
    $("bError").textContent = `Could not load Treasury CUSIP ${CUSIP}.`;
  }
}

// ================== ETF / BENCHMARK MODE ==================
const S = {range: "1M", bench: "", q: null};
const BENCH_PROXY = {HYG: "IEI", JNK: "IEI", SJNK: "SHY", BKLN: "SHY", LQD: "IEF", VCIT: "IEI", VCSH: "SHY", EMB: "IEF", VWOB: "IEF", TLT: "IEF", IEF: "SHY", AGG: "IEI", BND: "IEI"};

async function loadSymChart() {
  try {
    const calls = [getJSON(`/api/history?symbol=${encodeURIComponent(SYM)}&range=${S.range}`)];
    if (S.bench) calls.push(getJSON(`/api/history?symbol=${encodeURIComponent(S.bench)}&range=${S.range}`).catch(() => null));
    const [main, cmp] = await Promise.all(calls);
    const pts = main.points || [];
    if (pts.length) {
      const lines = [];
      if (cmp?.points?.length) {
        const cPts = cmp.points, c0 = cPts[0].c || 1, p0 = pts[0].c || 1;
        const cMap = new Map(cPts.map(x => [String(x.t).slice(0, 10), x.c]));
        const aligned = pts.map((p, i) => {
          const hit = cMap.get(String(p.t).slice(0, 10)) ?? cPts[Math.min(cPts.length - 1, Math.round(i / Math.max(1, pts.length - 1) * (cPts.length - 1)))].c;
          return hit != null ? (hit / c0) * p0 : null;
        });
        lines.push({values: aligned, color: "#ff9f0a", dash: "5 3"});
      }
      drawChart($("sChart"), $("sTip"), pts, {yAxis: true, decimals: S.q?.dec ?? 2, oneDay: S.range === "1D", lines});
      registerChart($("sChart"), `${SYM} (${S.range})`, "Bond Quote");
    }
  } catch {}
}

async function initSymbol() {
  $("backLink").href = "/bonds.html#bond-etfs";
  $("backLink").textContent = "‹ Back to Bond ETFs";
  try {
    const q = await getJSON(`/api/quote?symbol=${encodeURIComponent(SYM)}`);
    S.q = q;
    document.title = `${q.shortName || SYM} · ${SYM} · T-Will`;
    $("bSym").textContent = q.symbol;
    $("bType").textContent = q.quoteType || "Fixed Income";
    const fc = flagCodeFor(SYM, q.name);
    if (fc) $("bFlag").innerHTML = flagImg(fc, 34);
    $("bName").textContent = q.name || q.shortName || SYM;

    const isBp = q.unit === "bp", isPct = q.quoteType === "YIELD" || q.unit === "%";
    $("bMainVal").textContent = q.price != null ? (isBp ? num(q.price, 0) + " bp" : isPct ? num(q.price, 2) + "%" : num(q.price, 2)) : "—";
    const diff = q.prev != null && q.price != null ? (isBp ? q.price - q.prev : isPct ? (q.price - q.prev) * 100 : (q.price / q.prev - 1) * 100) : null;
    $("bChg").hidden = diff == null;
    if (diff != null) {
      $("bChg").textContent = `${diff >= 0 ? "+" : "−"}${num(Math.abs(diff), isPct || isBp ? 1 : 2)}${isPct || isBp ? " bp" : "%"}`;
      $("bChg").className = "pill " + cls((isPct || isBp) ? -diff : diff);
    }
    $("bTime").textContent = [q.exchange, q.marketState].filter(Boolean).join(" · ");
    $("symBody").hidden = false;

    const r = q.technicals?.returns || {};
    $("sStats").innerHTML = kv([
      ["1M Change", r["1M"] != null ? num(r["1M"], 2) + (q.technicals?.returnsUnit || "%") : null],
      ["6M Change", r["6M"] != null ? num(r["6M"], 2) + (q.technicals?.returnsUnit || "%") : null],
      ["YTD Change", r["YTD"] != null ? num(r["YTD"], 2) + (q.technicals?.returnsUnit || "%") : null],
      ["1Y Change", r["1Y"] != null ? num(r["1Y"], 2) + (q.technicals?.returnsUnit || "%") : null],
      ["52W High", q.fiftyTwoWeekHigh != null ? num(q.fiftyTwoWeekHigh, 2) : null],
      ["52W Low", q.fiftyTwoWeekLow != null ? num(q.fiftyTwoWeekLow, 2) : null],
      ["Yield", q.yield != null ? num(q.yield * 100, 2) + "%" : null],
      ["Expense Ratio", q.annualReportExpenseRatio != null ? num(q.annualReportExpenseRatio * 100, 2) + "%" : null],
    ]);

    const peers = ["TLT", "IEF", "SHY", "TIP", "LQD", "HYG", "EMB", "XBB.TO", "^TNX", "^MOVE"].filter(p => p !== SYM).slice(0, 7);
    $("sPeers").innerHTML = peers.map(p => `<a class="b-near" href="${quoteUrl(p)}"><span><b>${esc(p)}</b></span><span class="muted">Open ›</span></a>`).join("");

    // Rate vs Spread attribution for Bond ETFs
    const proxy = BENCH_PROXY[SYM.toUpperCase()];
    if (proxy && proxy !== SYM.toUpperCase()) {
      getJSON(`/api/quote?symbol=${encodeURIComponent(proxy)}`).then(pq => {
        const pr = pq.technicals?.returns || {};
        const wins = ["1M", "6M", "YTD", "1Y"].filter(w => r[w] != null && pr[w] != null);
        if (!wins.length) return;
        $("sAttrCard").hidden = false;
        $("sAttrSub").textContent = `Total return vs duration proxy ${proxy}`;
        $("sAttrTable").innerHTML = `<thead><tr><th>Window</th><th>${esc(SYM)} Total</th><th>Rate (${esc(proxy)})</th><th>Excess Spread</th></tr></thead><tbody>`
          + wins.map(w => {
            const ex = r[w] - pr[w];
            return `<tr><td><b>${w}</b></td><td class="${cls(r[w])}">${num(r[w], 2)}%</td><td class="muted">${num(pr[w], 2)}%</td><td class="${cls(ex)}"><b>${ex >= 0 ? "+" : "−"}${num(Math.abs(ex), 2)}%</b></td></tr>`;
          }).join("") + "</tbody>";
      }).catch(() => {});
    }

    getJSON(`/api/symbol-news?symbol=${encodeURIComponent(SYM)}`).then(nd => {
      const items = (nd.items || []).slice(0, 6);
      $("sNews").innerHTML = items.map((n, i) => `<div style="padding:8px 0;border-top:${i ? "1px solid var(--line)" : "0"};cursor:pointer" data-i="${i}">
        <div style="font-weight:500;font-size:13px">${esc(n.title)}</div>
        <div class="muted" style="font-size:12px;margin-top:2px">${esc(n.source || "")}${n.published ? " · " + ago(n.published) : ""}</div>
      </div>`).join("") || `<div class="empty">No recent headlines.</div>`;
      $("sNews").querySelectorAll("[data-i]").forEach(el => {
        el.onclick = () => { const n = items[+el.dataset.i]; openArticle({link: n.link, title: n.title, source: n.source}); };
      });
    }).catch(() => { $("sNews").innerHTML = `<div class="empty">No news available.</div>`; });

    loadSymChart();
    $("sRanges").addEventListener("click", e => {
      const b = e.target.closest("button[data-r]"); if (!b) return;
      S.range = b.dataset.r;
      document.querySelectorAll("#sRanges button").forEach(x => x.classList.toggle("on", x === b));
      loadSymChart();
    });
    $("sBench").onchange = e => { S.bench = e.target.value; loadSymChart(); };
  } catch {
    $("bError").hidden = false;
    $("bError").textContent = `Could not load ${SYM}.`;
  }
}

// ================== ISIN MODE (Corporate & Sovereign Bonds) ==================
const IB = {d: null, range: "1Y", metric: "price", face: Math.max(1000, +localStorage.getItem("iBondFace") || 100000)};

const fmtOutst = (v, ccy = "USD") => v == null ? "—" : `${Number(v).toLocaleString("en-CA", {maximumFractionDigits: 0})} ${ccy}`;

function biSection(title, rows) {
  const body = rows.filter(r => r[1] != null && r[1] !== "").map(([k, v, clsName]) =>
    `<div class="bi-row"><span>${esc(k)}</span><b class="${clsName || ""}">${esc(v)}</b></div>`
  ).join("");
  return `<div class="bi-sec"><div class="bi-h">${esc(title)}</div>${body}</div>`;
}

function renderBondInfoGrid(d) {
  const pc = d.principalCoupon || {}, cv = d.conventions || {}, iss = d.issuance || {}, ob = d.obligor || {}, an = d.analytics || {};
  const rat = ob.ratings || {};
  const matStr = pc.maturityDate ? `${day(pc.maturityDate)} @ ${num(pc.redemptionPrice || 100, 0)}%` : "—";
  const cpnStr = pc.coupon != null ? `${num(pc.coupon, 3)}%${pc.nextPayDate ? " / " + day(pc.nextPayDate) : ""}` : "—";
  const datedStr = [pc.datedDate && day(pc.datedDate), pc.firstCoupon && day(pc.firstCoupon)].filter(Boolean).join(" / ") || "—";
  const issDatePx = [iss.issueDate && day(iss.issueDate), iss.issuePrice != null && num(iss.issuePrice, 3) + "%"].filter(Boolean).join(" / ") || "—";
  const spStr = an.gSpread != null ? `${num(an.gSpread, 0)} bp${an.benchmarkName ? " (" + an.benchmarkName + ")" : ""}` : "—";

  const col1 = biSection("Principal / Coupon Information", [
    ["Maturity Date / Redemption", matStr],
    ["Principal / Coupon Currency", `${pc.currency || d.currency} / ${pc.currency || d.currency}`],
    ["Coupon Type", pc.couponType || "Fixed"],
    ["Coupon Frequency", pc.couponFrequency || "Semiannually"],
    ["Current Coupon / Next Pay", cpnStr],
    ["Dated / First Coupon", datedStr],
    ["Amount Outstanding", fmtOutst(pc.amountOutstanding, pc.currency || d.currency)],
    ["Par Value / Min. Denom.", pc.parValue ? `${num(pc.parValue, 2)} ${pc.currency || d.currency}` : "—"],
    ["Floating Rate Note", pc.floatingRate ? "Yes" : "No"],
    ["Callable / Perpetual", `${pc.callable ? "Yes" : "No"} / ${pc.perpetual ? "Yes" : "No"}`],
  ]) + biSection("Market Conventions", [
    ["Day Count Basis", cv.dayCount || "30 / 360"],
    ["Settlement", cv.settlement || "Trade + 1 Business Days"],
    ["Yield Method", an.yieldMethod || "ISMA"],
  ]) + biSection("Bond Type", [
    ["Instrument / Structure Type", cv.instrumentType || "Note"],
    ["Market Sector", cv.marketSector || "—"],
    ["Security Type", cv.securityType || "—"],
  ]);

  const col2 = biSection("Issuance Details", [
    ["Issue Date / Price", issDatePx],
    ["Live G-Spread", spStr],
    ["Country of Risk", iss.countryOfRisk || "—"],
    ["Country of Issue", iss.countryOfIssue || "—"],
    ["Market of Issue", iss.marketOfIssue || "Global"],
    ["Original Issue Amount", fmtOutst(iss.issueVolume, iss.issueCurrency || d.currency)],
  ]) + biSection("More Bond Information", [
    ["Rank (Seniority)", cv.seniority || "Senior Unsecured"],
    ["Primary Exchange", d.exchange || "—"],
    ["In Default", pc.inDefault ? "Yes" : "No"],
    ["Clean / Dirty Price", `${d.quote?.last != null ? num(d.quote.last, 3) : "—"} / ${an.dirtyPrice != null ? num(an.dirtyPrice, 3) : "—"}`],
    ["Accrued Interest", an.accrued != null ? num(an.accrued, 4) + "%" : "—"],
    ["Modified / Macaulay Dur.", `${an.modDur != null ? num(an.modDur, 2) + "y" : "—"} / ${an.macDur != null ? num(an.macDur, 2) + "y" : "—"}`],
    ["Convexity / DV01", `${an.convexity != null ? num(an.convexity, 2) : "—"} / ${an.dv01 != null ? num(an.dv01, 4) : "—"}`],
  ]);

  const col3 = biSection("Obligor (Issuer)", [
    ["Name", ob.name || "—", "bi-accent"],
    ["Issuer Type", ob.issuerType || "—"],
    ["Domicile", ob.domicile || "—"],
    ["Jurisdiction", ob.jurisdiction || "—"],
    ["Legal Entity Identifier (LEI)", ob.lei || "—"],
    ["Economic Sector", ob.sector || "—"],
    ["Industry", ob.industry || "—"],
    ["Equity Market Cap", ob.marketCap ? "$" + compact(ob.marketCap) : null],
  ]) + biSection("Ratings", [
    ["Moody's", [rat.moodys, rat.moodysOut].filter(Boolean).join(" · ") || "—"],
    ["S&P", [rat.sp, rat.spOut].filter(Boolean).join(" · ") || "—"],
    ["Fitch", [rat.fitch, rat.fitchOut].filter(Boolean).join(" · ") || "—"],
  ]) + biSection("Identifiers", [
    ["ISIN", d.isin],
    ["CUSIP", d.cusip || "—"],
    ["WKN", d.wkn || "—"],
    ["Bloomberg FIGI", d.figi || "—"],
    ["Ticker", d.bbgTicker || "—"],
  ]);

  return `<div class="bi-col">${col1}</div><div class="bi-col">${col2}</div><div class="bi-col">${col3}</div>`;
}

function drawIsinChart() {
  const d = IB.d, svg = $("iChart"), tip = $("iTip");
  if (!d || !svg) return;
  const all = d.history || [];
  const daysBack = {"1M": 35, "3M": 95, "6M": 190, "1Y": 370, "3Y": 1110, "5Y": 1850, "MAX": 99999}[IB.range] || 370;
  const cutoff = new Date(Date.now() - daysBack * 86400000).toISOString().slice(0, 10);
  let pts = all.filter(p => p.d >= cutoff);
  if (pts.length < 2) pts = all;
  const isYtm = IB.metric === "ytm";
  const series = pts
    .map(p => ({t: new Date(p.d + "T12:00:00Z").getTime(), c: isYtm ? p.ytm : p.p}))
    .filter(p => p.c != null);

  if (series.length < 2) {
    svg.innerHTML = `<text x="50%" y="50%" text-anchor="middle" fill="var(--text-3)" font-size="12">Not enough historical points for this window</text>`;
    $("iRangeChg").textContent = "—";
    return;
  }
  const first = series[0].c, last = series[series.length - 1].c;
  const delta = last - first;
  const chgPct = first ? (delta / first) * 100 : 0;
  $("iRangeChg").textContent = isYtm ? `${delta >= 0 ? "+" : "−"}${num(Math.abs(delta) * 100, 1)} bp` : pct(chgPct);
  $("iRangeChg").className = "pill " + (isYtm ? "flat" : cls(delta));
  drawChart(svg, tip, series, {
    height: 260,
    yAxis: true,
    decimals: isYtm ? 2 : 3,
    animate: true,
  });
  registerChart(svg, {
    title: `${d.shortName || d.isin} ${isYtm ? "YTM" : "Price"} (${IB.range})`,
    sub: d.isin,
    kind: "line",
    x: pts.filter(p => (isYtm ? p.ytm : p.p) != null).map(p => p.d),
    series: [{name: isYtm ? "YTM (%)" : "Clean Price", values: series.map(p => p.c)}],
    suffix: isYtm ? "%" : "",
    dec: isYtm ? 2 : 3,
  });
}

function updateIsinHold() {
  const d = IB.d; if (!d) return;
  const face = Math.max(1000, +$("iFace").value || 100000);
  IB.face = face;
  localStorage.setItem("iBondFace", String(face));
  const f = face / 100;
  const px = d.quote?.last || 0, acc = d.analytics?.accrued || 0, cpn = d.principalCoupon?.coupon || 0;
  const dv01 = d.analytics?.dv01 != null ? d.analytics.dv01 * f : (d.analytics?.modDur != null ? (px + acc) * d.analytics.modDur * 0.0001 * f : null);
  $("iHold").innerHTML = kv([
    ["Clean Value", `${d.currency} ${num(px * f, 2)}`],
    ["Accrued Interest", acc ? `${d.currency} ${num(acc * f, 2)}` : "—"],
    ["Dirty Cost", `${d.currency} ${num((px + acc) * f, 2)}`],
    ["Annual Coupon", cpn ? `${d.currency} ${num(cpn * f, 2)}` : "—"],
    ["DV01 (per 1 bp)", dv01 != null ? `${d.currency} ${num(dv01, 2)}` : "—"],
  ]);
}

function updateIsinShock() {
  const d = IB.d; if (!d) return;
  const shift = +$("iShockSlider").value;
  $("iShockVal").textContent = `${shift >= 0 ? "+" : "−"}${Math.abs(shift)} bp`;
  const px = d.quote?.last, ytm = d.analytics?.ytm, dur = d.analytics?.modDur, conv = d.analytics?.convexity || 0;
  if (px == null || dur == null) return;
  const dy = shift / 1e4;
  const pctChg = (-dur * dy + 0.5 * conv * dy * dy);
  const newPx = px * (1 + pctChg);
  const durOnly = px * (1 - dur * dy);
  const convGain = newPx - durOnly;
  const pnl = (newPx - px) * (IB.face / 100);
  $("iShockOut").innerHTML = kv([
    ["Shifted YTM", ytm != null ? num(ytm + shift / 100, 3) + "%" : "—"],
    ["Repriced Clean Price", num(newPx, 3)],
    ["Duration-Only Est.", num(durOnly, 3)],
    ["Convexity Effect", `${convGain >= 0 ? "+" : "−"}${num(Math.abs(convGain), 3)}`, cls(convGain)],
    [`P&L on ${d.currency} ${num(IB.face, 0)}`, `${pnl >= 0 ? "+" : "−"}${d.currency} ${num(Math.abs(pnl), 0)}`, cls(pnl)],
  ]);
  const shifts = [-150, -100, -50, -25, 0, 25, 50, 100, 150];
  $("iScenTable").innerHTML = `<thead><tr><th>Yield Shift</th><th>New YTM</th><th>Clean Price</th><th>Price Chg %</th><th>Est. P&amp;L</th></tr></thead><tbody>`
    + shifts.map(s => {
      const ddy = s / 1e4, pc = (-dur * ddy + 0.5 * conv * ddy * ddy), np = px * (1 + pc), pl = (np - px) * (IB.face / 100);
      return `<tr class="${s === 0 ? "hl" : ""}"><td><b>${s >= 0 ? "+" : "−"}${Math.abs(s)} bp</b></td><td>${ytm != null ? num(ytm + s / 100, 2) + "%" : "—"}</td><td>${num(np, 2)}</td><td class="${cls(pc)}">${pct(pc * 100)}</td><td class="${cls(pl)}">${pl >= 0 ? "+" : "−"}${num(Math.abs(pl), 0)}</td></tr>`;
    }).join("") + "</tbody>";
}

async function initIsin() {
  try {
    const d = await getJSON(`/api/bonds/isin/${encodeURIComponent(ISIN)}`);
    IB.d = d;
    refetchIfStale(d, `isin:${ISIN}`, initIsin);

    const q = d.quote || {}, an = d.analytics || {}, ob = d.obligor || {}, pc = d.principalCoupon || {};
    document.title = `${d.shortName || d.isin} · Bond Quote · T-Will`;
    $("backLink").href = d.isSovereign && d.countryCode ? `/country.html?c=${encodeURIComponent(d.countryCode)}` : "/bonds.html";
    $("backLink").textContent = d.isSovereign && d.countryCode ? `‹ Back to ${d.countryCode} government bonds` : "‹ Back to Bond Screener";

    $("bSym").textContent = d.bbgTicker || d.isin;
    $("bType").textContent = d.isSovereign ? "Sovereign Bond" : "Corporate Bond";
    if (an.gSpread != null) {
      $("bSpread").hidden = false;
      $("bSpread").textContent = `${an.gSpread >= 0 ? "+" : ""}${num(an.gSpread, 0)} bp${an.benchmarkName ? " vs " + an.benchmarkName : " G-Spread"}`;
    }
    $("bTerm").innerHTML = `${esc(d.currency || "USD")} ${ccyFlagImg(d.currency, 15)} · ${esc(d.isin)}`;
    // Logo for corporate bonds (just like GoodWill stock quote!), flag for sovereign bonds
    $("bFlag").innerHTML = d.equityTicker ? logoImg(d.equityTicker, 38, "lg") : flagImg((d.countryCode || "").toLowerCase(), 38);
    $("bName").textContent = d.name;

    $("bMainVal").textContent = q.last != null ? num(q.last, 3) : "—";
    $("bChg").textContent = q.changePct != null ? pct(q.changePct) : "0.00%";
    $("bChg").className = "pill " + cls(q.changePct);
    $("bSubVal").textContent = [
      an.ytm != null ? `${num(an.ytm, 2)}% YTM` : null,
      pc.coupon != null ? `${num(pc.coupon, 3)}% Coupon` : null,
      pc.maturityDate ? `Mat ${day(pc.maturityDate)}` : null,
    ].filter(Boolean).join(" · ");
    $("bTime").textContent = `${d.exchange || "Frankfurt / gettex"} · As of ${day(d.asOf)} · ${d.source}`;

    $("bSide").innerHTML = (q.bid != null || q.ask != null)
      ? `<div class="muted">Bid / Ask (${esc(d.currency)})</div><div class="ext-p">${q.bid != null ? num(q.bid, 3) : "—"} / ${q.ask != null ? num(q.ask, 3) : "—"}</div>`
        + (q.high1Y && q.low1Y ? `<div class="muted" style="font-size:12px;margin-top:2px">52W: ${num(q.low1Y, 2)} – ${num(q.high1Y, 2)}</div>` : "")
      : "";

    $("isinBody").hidden = false;

    // Right-side tab link (Country Quote for sovereigns, or Issuer Rating badge)
    $("iTabsR").innerHTML = d.isSovereign && d.countryCode
      ? `<a class="btn" href="/country.html?c=${encodeURIComponent(d.countryCode)}">${esc(d.countryCode)} Sovereign Curve ›</a>`
      : (ob.ratings?.sp && ob.ratings.sp !== "—" ? `<span class="chip">S&amp;P ${esc(ob.ratings.sp)}</span><span class="chip">Moody's ${esc(ob.ratings.moodys)}</span>` : "");

    // Bond Information 3-column grid (both on Overview and dedicated tab)
    const infoHtml = renderBondInfoGrid(d);
    $("iBondInfo").innerHTML = infoHtml;
    $("iBondInfoFull").innerHTML = infoHtml;
    $("iInfoSrc").textContent = d.source;
    $("iInfoFullSrc").textContent = d.source;

    // Performance grid (matching GoodWill quote.js!)
    const pf = d.performance || {};
    const pfKeys = [["1D", "1D"], ["1W", "1W"], ["1M", "1M"], ["3M", "3M"], ["6M", "6M"], ["YTD", "YTD"], ["1Y", "1Y"], ["3Y", "3Y"], ["5Y", "5Y"]];
    $("iPerf").innerHTML = pfKeys.map(([k, lbl]) => {
      const v = pf[k];
      return `<div class="perf-i"><span>${lbl}</span><b class="${cls(v)}">${v != null ? pct(v) : "—"}</b></div>`;
    }).join("");
    $("iVola").textContent = pf.vola1Y != null ? `1Y Vol ${num(pf.vola1Y, 1)}%` : "";

    // Key analytics
    $("iStats").innerHTML = kv([
      ["YTM", an.ytm != null ? num(an.ytm, 3) + "%" : null],
      ["Current Yield", an.currentYield != null ? num(an.currentYield, 3) + "%" : null],
      ["G-Spread", an.gSpread != null ? `${num(an.gSpread, 0)} bp` : null],
      ["Mod. Dur.", an.modDur != null ? num(an.modDur, 2) + " yrs" : null],
      ["Mac. Dur.", an.macDur != null ? num(an.macDur, 2) + " yrs" : null],
      ["Convexity", an.convexity != null ? num(an.convexity, 2) : null],
      ["DV01 / 100", an.dv01 != null ? num(an.dv01, 4) : null],
      ["Accrued", an.accrued != null ? num(an.accrued, 3) + "%" : null],
      ["Dirty Price", an.dirtyPrice != null ? num(an.dirtyPrice, 3) : null],
      ["Time to Mat.", an.years != null ? num(an.years, 2) + " yrs" : null],
    ]);

    // Holding calculator
    $("iFaceCcy").textContent = d.currency === "EUR" ? "€" : d.currency === "GBP" ? "£" : "$";
    $("iFace").value = IB.face;
    $("iFace").oninput = () => { updateIsinHold(); updateIsinShock(); };
    updateIsinHold();
    updateIsinShock();

    // About Obligor + Related Bonds
    const peersHtml = (d.peers || []).map(p =>
      `<a class="b-near" href="/bond.html?isin=${encodeURIComponent(p.isin)}"><span><b>${esc(p.isin)}</b></span><span class="muted">Open ›</span></a>`
    ).join("");
    if (ob.summary || peersHtml) {
      $("iAboutCard").hidden = false;
      $("iAbout").innerHTML = (ob.summary ? `<p class="muted" style="font-size:12.5px;line-height:1.5;margin:0 0 12px">${esc(ob.summary)}</p>` : "")
        + (peersHtml ? `<div class="muted" style="font-size:11px;text-transform:uppercase;letter-spacing:.05em;margin-bottom:6px">Other bonds from this issuer</div>${peersHtml}` : "");
    }

    // Venues table
    const venues = q.venues || [];
    $("iVenues").innerHTML = `<thead><tr><th>Exchange</th><th>Last</th><th>Bid</th><th>Ask</th><th>Bid Size</th><th>Date</th></tr></thead><tbody>`
      + (venues.length ? venues.map(v => `<tr>
          <td><b>${esc(v.exchange)}</b></td>
          <td><b>${v.last != null ? num(v.last, 3) : "—"}</b></td>
          <td>${v.bid != null ? num(v.bid, 3) : "—"}</td>
          <td>${v.ask != null ? num(v.ask, 3) : "—"}</td>
          <td class="muted">${v.volBid ? compact(v.volBid) : "—"}</td>
          <td class="muted">${esc(v.asOf || "—")}</td>
        </tr>`).join("") : `<tr><td colspan="6" class="empty">No venue breakdown available</td></tr>`) + "</tbody>";

    // Coupon schedule
    const cpns = d.coupons || [];
    const upcoming = cpns.filter(c => c.future);
    const shownCpns = upcoming.length ? upcoming.slice(0, 24) : cpns.slice(-12);
    $("iCpnSub").textContent = `${upcoming.length} upcoming · ${cpns.length} total`;
    $("iCoupons").innerHTML = `<thead><tr><th>Period Start</th><th>Pay Date</th><th>Rate %</th><th>Status</th></tr></thead><tbody>`
      + (shownCpns.length ? shownCpns.map(c => `<tr>
          <td class="muted">${day(c.start)}</td>
          <td><b>${day(c.end)}</b></td>
          <td>${c.rate != null ? num(c.rate, 3) + "%" : "—"}</td>
          <td><span class="chip" style="font-size:10px">${c.future ? "Upcoming" : "Paid"}</span></td>
        </tr>`).join("") : `<tr><td colspan="4" class="empty">No coupon schedule available</td></tr>`) + "</tbody>";

    // Wire tabs, chart controls, shock slider
    $("iTabs").addEventListener("click", e => {
      const b = e.target.closest("button[data-t]"); if (!b) return;
      const t = b.dataset.t;
      $("iTabs").querySelectorAll("button[data-t]").forEach(x => x.classList.toggle("on", x === b));
      ["overview", "info", "venues", "shock"].forEach(p => { $("iPane-" + p).hidden = p !== t; });
      if (t === "overview") drawIsinChart();
    });
    $("iRanges").addEventListener("click", e => {
      const b = e.target.closest("button[data-r]"); if (!b) return;
      IB.range = b.dataset.r;
      $("iRanges").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      drawIsinChart();
    });
    $("iMetric").addEventListener("click", e => {
      const b = e.target.closest("button[data-m]"); if (!b) return;
      IB.metric = b.dataset.m;
      $("iMetric").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      drawIsinChart();
    });
    $("iShockSlider").oninput = updateIsinShock;
    $("iShockReset").onclick = () => { $("iShockSlider").value = 0; updateIsinShock(); };
    addEventListener("resize", () => { if (IB.d && !$("iPane-overview").hidden) drawIsinChart(); });

    drawIsinChart();
  } catch (e) {
    $("bError").hidden = false;
    $("bError").textContent = `Could not load bond ISIN ${ISIN}: ${e.message}`;
  }
}

initHeader();
marketOpen();
if (ISIN) initIsin();
else if (CUSIP) initCusip();
else initSymbol();
