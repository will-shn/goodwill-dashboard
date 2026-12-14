import {drawChart} from "/lib/charts.js";
import {$, cls, compact, esc, getJSON, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {mkDec, mkRowClicks} from "/mkt.js";
import {drawIn} from "/lib/motion.js";

// Quote page extras, by instrument kind (/api/instr/info, /seasonality, /analysis):
//   FX pairs:  converter, the two currencies and their central banks, related pairs
//   Futures:   contract specs with the value of one contract, futures curve (term structure), related commodities
//   Crypto:    related coins
//   Everything: seasonality (monthly returns by year)
//   Stocks:    analyst ratings and price targets, earnings (estimate vs actual), estimates, rating changes, ownership, peers
// quote.js calls QX.render(data) once the quote has loaded.

export const QX = (() => {
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let done = false;
  const card = (title, body, sub = "", id = "") => `<section class="card"${id ? ` id="${id}"` : ""}><div class="card-h"><h2>${title}</h2>${sub ? `<span class="muted">${sub}</span>` : ""}</div>${body}</section>`;
  const fmtD = s => s ? new Date(s + "T12:00:00").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"}) : "—";

  // ---------- related instruments: live prices from /api/quotes
  async function related(el, syms, names = {}) {
    if (!syms?.length) { el.closest("section").hidden = true; return; }
    try {
      const d = await getJSON("/api/quotes?symbols=" + encodeURIComponent(syms.join(",")));
      el.innerHTML = d.items.filter(r => r.price != null).map(r => `<a class="rel-row" href="${quoteUrl(r.symbol)}">
        <span><b>${esc(names[r.symbol] || r.symbol)}</b><span class="mk-sym">${esc(r.symbol)}</span></span>
        <span class="num">${num(r.price, mkDec(r.price, /=X$/.test(r.symbol) ? "fx" : /-USD$/.test(r.symbol) ? "crypto" : ""))}</span>
        <span class="pill ${cls(r.changePct)}">${pct(r.changePct)}</span></a>`).join("") || `<div class="empty">No prices.</div>`;
    } catch { el.innerHTML = `<div class="empty">Couldn't load.</div>`; }
  }
  const relName = s => {
    const m = /^([A-Z]{3})([A-Z]{3})?=X$/.exec(s);
    if (m) return m[2] ? `${m[1]}/${m[2]}` : `USD/${m[1]}`;
    return s;
  };

  // ---------- FX
  function fx(d, info) {
    const b = info.base, q = info.quote, p = d.price;
    if (!b || !q || p == null) return "";
    const pip = q.code === "JPY" || p > 20 ? 0.01 : 0.0001;
    return `<div class="qx-grid">
      ${card("Convert", `<div class="cv-row"><input type="number" id="qxAmt" value="1000" min="0" step="any"><span class="cv-code">${b.code}</span></div>
        <button class="cv-swap" id="qxSwap" aria-label="Swap direction">⇅</button>
        <div class="cv-row"><output id="qxOut"></output><span class="cv-code" id="qxTo">${q.code}</span></div>
        <div class="muted">1 ${b.code} = ${num(p, mkDec(p, "fx"))} ${q.code} · 1 ${q.code} = ${num(1 / p, mkDec(1 / p, "fx"))} ${b.code}</div>`, "At the latest rate")}
      ${card("About this pair", `<div class="kv two">
        <div><span>Base currency</span><b>${esc(b.name)} (${b.code})</b></div><div><span>Quote currency</span><b>${esc(q.name)} (${q.code})</b></div>
        <div><span>Base central bank</span><b>${esc(b.bank || "—")}</b></div><div><span>Quote central bank</span><b>${esc(q.bank || "—")}</b></div>
        <div><span>Quoted as</span><b>${q.code} per 1 ${b.code}</b></div><div><span>One pip</span><b>${pip} ${q.code}</b></div>
        <div><span>Pip value, 100,000 ${b.code}</span><b>${num(pip * 100000, 2)} ${q.code}</b></div>
        <div><span>Today's range</span><b>${d.stats.dayLow && d.stats.dayHigh > d.stats.dayLow ? `${num((d.stats.dayHigh - d.stats.dayLow) / pip, 0)} pips` : "—"}</b></div></div>
        <div class="footnote">A rising price means the ${esc(b.name.toLowerCase())} is strengthening against the ${esc(q.name.toLowerCase())}. Rate differentials between the two central banks usually drive the trend: see FX vs its drivers on the <a href="/cc.html">FX &amp; Commodities</a> page.</div>`)}
      ${card("Related pairs", `<div class="rel" id="qxRel"><div class="empty">Loading…</div></div>`)}
    </div>`;
  }
  function fxWire(d) {
    if (!$("qxAmt")) return;
    let inv = false;
    const go = () => {
      const a = +$("qxAmt").value || 0, r = inv ? 1 / d.price : d.price;
      $("qxOut").textContent = num(a * r, a * r >= 1 ? 2 : 4);
    };
    $("qxAmt").oninput = go;
    $("qxSwap").onclick = () => { inv = !inv; const b = $("qxAmt").nextElementSibling, q = $("qxTo"); [b.textContent, q.textContent] = [q.textContent, b.textContent]; go(); };
    go();
  }

  // ---------- futures
  function contractValue(spec, price) {
    const size = parseFloat(String(spec.size).replace(/,/g, ""));
    if (!size || price == null) return null;
    return price * size * (/cents/i.test(spec.unit) ? 0.01 : 1);
  }
  function future(d, info) {
    const s = info.spec, cv = contractValue(s, d.price);
    const curve = info.curve || [];
    let shape = "";
    if (curve.length > 2) {
      const ch = (curve.at(-1).price / curve[0].price - 1) * 100;
      shape = ch > 0.5 ? ["Contango", "flat", "Later months cost more: usually ample near-term supply, or the cost of storing it."]
        : ch < -0.5 ? ["Backwardation", "up", "Near months cost more than later ones: usually a tight market right now."] : ["Flat", "flat", "Little difference between near and later months."];
    }
    return `<div class="qx-grid">
      ${card("Contract", `<div class="kv two">
        <div><span>Exchange</span><b>${esc(s.exchange)}</b></div><div><span>Group</span><b>${esc(s.group)}</b></div>
        <div><span>Contract size</span><b>${esc(s.size)}</b></div><div><span>Quoted in</span><b>${esc(s.unit)}</b></div>
        <div><span>Minimum tick</span><b>${esc(s.tick)}</b></div><div><span>One contract at this price</span><b>${cv ? "$" + compact(cv) : "—"}</b></div></div>
        <div class="footnote">${esc(s.note)} The price here is the front (nearest) month, rolled by Yahoo Finance. Contract details as published by the exchange; check them before trading.</div>`)}
      ${card("Futures curve", curve.length > 1 ? `<div class="qx-badge">${shape ? `<span class="badge ${shape[1]}">${shape[0]}</span> <span class="muted">${shape[2]}</span>` : ""}</div>
        <div class="chart-wrap"><svg class="qx-curve" id="qxCurve"></svg><div class="tip" id="qxCurveTip"></div></div>
        <div class="lg"><span><i style="background:var(--accent)"></i>Today</span><span><i style="background:var(--text-3)"></i>A week ago</span></div>
        <div class="f-scroll"><table class="mk qx-ct"><thead><tr><th>Month</th><th>Contract</th><th class="num">Price</th><th class="num">vs front</th><th class="num">1W</th></tr></thead><tbody>
        ${curve.map(c => `<tr><td>${new Date(c.month + "T12:00:00").toLocaleDateString("en-CA", {month: "short", year: "numeric"})}</td><td class="muted">${esc(c.symbol)}</td><td class="num">${num(c.price, mkDec(c.price))}</td>
          <td class="num ${cls(c.price - curve[0].price)}">${pct((c.price / curve[0].price - 1) * 100)}</td><td class="num ${cls(c.weekAgo ? c.price - c.weekAgo : null)}">${c.weekAgo ? pct((c.price / c.weekAgo - 1) * 100) : "—"}</td></tr>`).join("")}</tbody></table></div>`
        : `<div class="empty">No contract prices for the curve.</div>`, "Next 12 listed contract months")}
      ${card("Related commodities", `<div class="rel" id="qxRel"><div class="empty">Loading…</div></div>`)}
    </div>`;
  }
  function curveDraw(curve) {
    const svg = $("qxCurve");
    if (!svg || curve.length < 2) return;
    const W = svg.clientWidth || 500, H = 200, L = 46, R = 10, T = 10, B = 24;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const all = curve.flatMap(c => [c.price, c.weekAgo]).filter(x => x != null);
    let lo = Math.min(...all), hi = Math.max(...all); const pad = (hi - lo) * 0.12 || hi * 0.01; lo -= pad; hi += pad;
    const X = i => L + i / (curve.length - 1) * (W - L - R), Y = v => T + (1 - (v - lo) / (hi - lo)) * (H - T - B);
    const path = k => curve.map((c, i) => c[k] == null ? "" : `${i && curve[i - 1][k] != null ? "L" : "M"}${X(i).toFixed(1)} ${Y(c[k]).toFixed(1)}`).join(" ");
    const ticks = niceTicksQ(lo, hi, 4), dd = mkDec(hi);
    svg.innerHTML = ticks.map(t => `<line class="grid-l" x1="${L}" x2="${W - R}" y1="${Y(t)}" y2="${Y(t)}"/><text class="ax" x="${L - 6}" y="${Y(t) + 3}" text-anchor="end">${num(t, dd > 2 ? dd : t % 1 ? 1 : 0)}</text>`).join("")
      + curve.map((c, i) => i % Math.ceil(curve.length / 6) ? "" : `<text class="ax" x="${X(i)}" y="${H - 6}" text-anchor="middle">${new Date(c.month + "T12:00:00").toLocaleDateString("en-CA", {month: "short"})} ${c.month.slice(2, 4)}</text>`).join("")
      + `<path d="${path("weekAgo")}" fill="none" stroke="var(--text-3)" stroke-width="1.5" stroke-dasharray="4 3"/>`
      + `<path d="${path("price")}" fill="none" stroke="var(--accent)" stroke-width="2.2"/>`
      + curve.map((c, i) => `<circle cx="${X(i)}" cy="${Y(c.price)}" r="3" fill="var(--accent)"/>`).join("");
    drawIn(svg, curve[0].symbol);
    const tip = $("qxCurveTip");
    svg.onmousemove = e => {
      const r = svg.getBoundingClientRect(), i = Math.max(0, Math.min(curve.length - 1, Math.round(((e.clientX - r.left) / r.width * W - L) / (W - L - R) * (curve.length - 1))));
      const c = curve[i];
      tip.innerHTML = `<b>${esc(c.symbol)}</b><br>${num(c.price, mkDec(c.price))}${c.weekAgo ? ` <span class="muted">· week ago ${num(c.weekAgo, mkDec(c.weekAgo))}</span>` : ""}`;
      tip.style.left = Math.min(Math.max(X(i) / W * r.width, 80), r.width - 80) + "px"; tip.style.opacity = 1;
    };
    svg.onmouseleave = () => { tip.style.opacity = 0; };
  }
  function niceTicksQ(lo, hi, n) {
    const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
    const step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag, out = [];
    for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(+t.toFixed(10));
    return out;
  }

  // ---------- seasonality
  async function seasonality(sym) {
    const el = $("qxSeason");
    try {
      const d = await getJSON("/api/instr/seasonality?symbol=" + encodeURIComponent(sym));
      refetchIfStale(d, "qx-season", () => seasonality(sym), 6000);
      if (!d.years.length) { el.closest("section").hidden = true; return; }
      const bp = d.unit === "bp", f = v => v == null ? "" : bp ? `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 0)}` : `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)}`;
      const scale = bp ? 40 : 8, bg = v => v == null ? "" : `background:color-mix(in srgb,var(${v >= 0 ? "--up" : "--down"}) ${Math.round(Math.min(1, Math.abs(v) / scale) * 55)}%,transparent)`;
      const max = Math.max(...d.stats.map(s => Math.abs(s.avg || 0))) || 1;
      const [cy, cm] = d.current;
      el.innerHTML = `<div class="ss-bars">${d.stats.map((s, i) => `<div class="ss-b" title="${MON[i]}: average ${f(s.avg)}${d.unit}, up in ${num(s.up, 0)}% of ${s.n} years">
          <div class="ss-col"><i class="${(s.avg || 0) >= 0 ? "up" : "down"}" style="height:${Math.abs(s.avg || 0) / max * 50}%;${(s.avg || 0) >= 0 ? "bottom:50%" : "top:50%"}"></i></div>
          <span>${MON[i]}</span><b class="${cls(s.avg)}">${f(s.avg)}</b><small>${s.up == null ? "" : num(s.up, 0) + "% up"}</small></div>`).join("")}</div>
        <div class="f-scroll"><table class="ss-t"><thead><tr><th></th>${MON.map(m => `<th>${m}</th>`).join("")}<th>Year</th></tr></thead><tbody>
        ${d.years.map(y => {
          const tot = bp ? y.m.reduce((s, v) => s + (v || 0), 0) : (y.m.reduce((s, v) => s * (1 + (v || 0) / 100), 1) - 1) * 100;
          return `<tr><th>${y.y}</th>${y.m.map((v, i) => `<td style="${bg(v)}" class="${y.y === cy && i + 1 === cm ? "ss-now" : ""}">${f(v)}</td>`).join("")}<td class="ss-yr ${cls(tot)}">${f(tot)}</td></tr>`;
        }).join("")}</tbody></table></div>
        <div class="footnote">Change over each calendar month, ${bp ? "in basis points" : "in %"}, from month-end closes. Bars: the average for that month over the years shown (the current, unfinished month, outlined, is left out). Past patterns often don't repeat.</div>`;
    } catch { el.innerHTML = `<div class="empty">Not enough history.</div>`; }
  }

  // ---------- stocks: analysts, earnings, ownership, peers
  async function analysis(d) {
    const box = $("qxAnalysis");
    try {
      const a = await getJSON("/api/instr/analysis?symbol=" + encodeURIComponent(d.yahoo || d.symbol));
      refetchIfStale(a, "qx-analysis", () => analysis(d), 8000);
      const cur = d.currency || "", P = v => v == null ? "—" : num(v);
      const parts = [];
      // ratings
      const rc = a.recs?.[0];
      if (rc || a.targets) {
        const tot = rc ? rc.strongBuy + rc.buy + rc.hold + rc.sell + rc.strongSell : 0;
        const seg = [["strongBuy", "Strong buy", "var(--up)"], ["buy", "Buy", "color-mix(in srgb,var(--up) 55%,var(--chip))"], ["hold", "Hold", "var(--text-3)"], ["sell", "Sell", "color-mix(in srgb,var(--down) 55%,var(--chip))"], ["strongSell", "Strong sell", "var(--down)"]];
        const word = {strong_buy: "Strong buy", buy: "Buy", hold: "Hold", underperform: "Underperform", sell: "Sell", none: "—"}[a.rating?.key] || "—";
        const t = a.targets, up = t?.mean && d.price ? (t.mean / d.price - 1) * 100 : null;
        const tpos = v => t && t.high > t.low ? Math.max(0, Math.min(100, (v - t.low) / (t.high - t.low) * 100)) : 50;
        parts.push(card("Analyst ratings", `
          <div class="an-top"><div><div class="muted">Consensus</div><div class="an-word ${a.rating?.mean ? (a.rating.mean <= 2.5 ? "up" : a.rating.mean >= 3.5 ? "down" : "") : ""}">${word}</div>
            <div class="muted">${a.rating?.analysts ? a.rating.analysts + " analysts" : ""}${a.rating?.mean ? " · score " + num(a.rating.mean, 1) + " (1 = strong buy, 5 = sell)" : ""}</div></div></div>
          ${rc && tot ? `<div class="an-bar">${seg.map(([k, , c]) => rc[k] ? `<i style="flex:${rc[k]};background:${c}" title="${rc[k]}"></i>` : "").join("")}</div>
            <div class="an-lg">${seg.map(([k, l, c]) => `<span><i style="background:${c}"></i>${l} <b>${rc[k]}</b></span>`).join("")}</div>
            <div class="an-hist">${a.recs.slice().reverse().map(r => { const n = r.strongBuy + r.buy + r.hold + r.sell + r.strongSell || 1;
              return `<div><div class="an-col">${seg.map(([k, , c]) => `<i style="height:${r[k] / n * 100}%;background:${c}"></i>`).join("")}</div><span>${r.period === "0m" ? "Now" : r.period.replace("m", " mo")}</span></div>`; }).join("")}</div>` : ""}
          ${t && t.mean ? `<h3 class="qx-h3">12-month price target</h3>
            <div class="pt"><div class="pt-track"><em class="pt-mean" style="left:${tpos(t.mean)}%"></em><em class="pt-cur" style="left:${tpos(d.price)}%"></em></div>
            <div class="pt-l"><span>Low <b>${P(t.low)}</b></span><span>Average <b>${P(t.mean)}</b></span><span>High <b>${P(t.high)}</b></span></div></div>
            <div class="muted">Average target ${P(t.mean)} ${esc(cur)}: <b class="${cls(up)}">${pct(up)}</b> from ${P(d.price)}. Marker: <span class="pt-key cur"></span> current price, <span class="pt-key mean"></span> average target.</div>` : ""}`));
      }
      // earnings
      if (a.earnings?.length) {
        const E = a.earnings, vals = E.flatMap(e => [e.est, e.act]).filter(v => v != null);
        const lo = Math.min(...vals), hi = Math.max(...vals), sp = hi - lo || Math.abs(hi) || 1;
        const Y = v => 8 + (1 - (v - lo + sp * 0.1) / (sp * 1.2)) * 124;
        const beats = E.filter(e => e.act != null && e.est != null), nb = beats.filter(e => e.act >= e.est).length;
        parts.push(card("Earnings", `<div class="ep">${E.map(e => `<div class="ep-q" title="${fmtD(e.date)}: estimate ${P(e.est)}, actual ${P(e.act)}${e.surprise != null ? ", surprise " + pct(e.surprise) : ""}">
            <div class="ep-plot">${e.est != null ? `<i class="ep-est" style="top:${Y(e.est)}px"></i>` : ""}${e.act != null ? `<i class="ep-act ${e.est != null && e.act < e.est ? "miss" : ""}" style="top:${Y(e.act)}px"></i>` : ""}</div>
            <span>${e.date.slice(0, 7).replace("-", " ").replace(/^(\d{4}) (\d\d)$/, (_, y, m) => MON[+m - 1] + " " + y.slice(2))}</span>
            <b class="${e.act == null ? "" : e.act >= e.est ? "up" : "down"}">${e.act == null ? "Next" : e.surprise != null ? pct(e.surprise) : ""}</b></div>`).join("")}</div>
          <div class="lg"><span><i class="ep-key est"></i>Estimate</span><span><i class="ep-key act"></i>Beat</span><span><i class="ep-key miss"></i>Missed</span>${beats.length ? `<span class="muted">Beat ${nb} of the last ${beats.length}</span>` : ""}</div>
          ${a.next ? `<div class="kv two" style="margin-top:12px"><div><span>Next report</span><b>${fmtD(a.next.date)}</b></div><div><span>EPS estimate</span><b>${P(a.next.epsAvg)} <small class="muted">(${P(a.next.epsLow)}–${P(a.next.epsHigh)})</small></b></div>
            ${a.next.revAvg ? `<div><span>Revenue estimate</span><b>${compact(a.next.revAvg)}</b></div>` : ""}</div>` : ""}
          ${a.estimates?.length ? `<h3 class="qx-h3">EPS estimates</h3><div class="f-scroll"><table class="mk"><thead><tr><th>Period</th><th class="num">Average</th><th class="num">Low</th><th class="num">High</th><th class="num">Year ago</th><th class="num">Growth</th><th class="num">Analysts</th></tr></thead><tbody>
            ${a.estimates.map(e => `<tr><td>${({"0q": "This quarter", "+1q": "Next quarter", "0y": "This year", "+1y": "Next year"})[e.period] || esc(e.period)}</td><td class="num"><b>${P(e.avg)}</b></td><td class="num">${P(e.low)}</td><td class="num">${P(e.high)}</td><td class="num">${P(e.yearAgo)}</td><td class="num ${cls(e.growth)}">${e.growth == null ? "—" : pct(e.growth * 100)}</td><td class="num">${e.n == null ? "—" : num(e.n, 0)}</td></tr>`).join("")}</tbody></table></div>` : ""}`));
      }
      // rating changes
      if (a.changes?.length) {
        parts.push(card("Upgrades and downgrades", `<div class="f-scroll"><table class="mk"><thead><tr><th>Date</th><th>Firm</th><th>Action</th><th>Rating</th><th class="num">Target</th><th>Source</th></tr></thead><tbody>
          ${a.changes.map(c => {
            const act = {up: ["Upgrade", "up"], down: ["Downgrade", "down"], main: ["Maintained", "flat"], init: ["Initiated", "flat"], reit: ["Reiterated", "flat"]}[c.action] || [c.action, "flat"];
            const srcCell = c.url
              ? `<a class="btn-xs" href="${esc(c.url)}" data-read="1" data-title="${esc(c.storyTitle || "")}" data-source="${esc(c.storySource || "")}" title="${esc(c.storyTitle || "Open in Reader")}">Read</a> <a class="btn-xs" href="${esc(c.url)}" target="_blank" rel="noopener noreferrer" title="Open in browser">↗</a>`
              : c.searchUrl ? `<a class="btn-xs muted" href="${esc(c.searchUrl)}" target="_blank" rel="noopener noreferrer" title="Search news coverage">Search ↗</a>` : "—";
            return `<tr><td>${fmtD(c.date)}</td><td>${esc(c.firm)}</td><td><span class="pill ${act[1]}">${esc(act[0])}</span></td><td>${c.from && c.from !== c.to ? `<span class="muted">${esc(c.from)} →</span> ` : ""}${esc(c.to)}</td>
            <td class="num">${c.pt ? P(c.pt) : "—"}${c.pt && c.ptPrior ? ` <small class="${cls(c.pt - c.ptPrior)}">${c.pt > c.ptPrior ? "▲" : c.pt < c.ptPrior ? "▼" : ""}</small>` : ""}</td>
            <td>${srcCell}</td></tr>`;
          }).join("")}</tbody></table></div>
          <div class="footnote">Broker research notes are private client reports; Read / ↗ opens public news coverage of each rating call.</div>`));
      }
      // ownership
      const h = a.holders || {};
      if (h.institutionsPercentHeld != null || a.institutions?.length) {
        parts.push(card("Ownership", `<div class="kv two"><div><span>Held by insiders</span><b>${h.insidersPercentHeld == null ? "—" : num(h.insidersPercentHeld * 100, 1) + "%"}</b></div>
          <div><span>Held by institutions</span><b>${h.institutionsPercentHeld == null ? "—" : num(h.institutionsPercentHeld * 100, 1) + "%"}</b></div>
          <div><span>Institutions</span><b>${h.institutionsCount == null ? "—" : num(h.institutionsCount, 0)}</b></div><div><span>Institutions, % of float</span><b>${h.institutionsFloatPercentHeld == null ? "—" : num(h.institutionsFloatPercentHeld * 100, 1) + "%"}</b></div></div>
          ${a.institutions?.length ? `<h3 class="qx-h3">Top institutional holders</h3><div class="f-scroll"><table class="mk"><thead><tr><th>Holder</th><th class="num">% held</th><th class="num">Value</th><th class="num">Change</th></tr></thead><tbody>
          ${a.institutions.map(i => `<tr><td>${esc(i.holder)}</td><td class="num">${i.pct == null ? "—" : num(i.pct * 100, 2) + "%"}</td><td class="num">${compact(i.value)}</td><td class="num ${cls(i.chg)}">${i.chg == null ? "—" : pct(i.chg * 100)}</td></tr>`).join("")}</tbody></table></div>
          <div class="footnote">From 13F filings, as of ${fmtD(a.institutions[0].date)}. Change is in shares held since the previous filing.</div>` : ""}`));
      }
      // peers
      if (a.peers?.length) {
        parts.push(card("Peers", `<div class="f-scroll"><table class="mk" id="qxPeers"><thead><tr><th>Company</th><th class="num">Price</th><th class="num">Today</th><th class="num">Mkt cap</th><th class="num">P/E</th><th class="num">52W</th></tr></thead><tbody>
          ${a.peers.map(p => `<tr data-s="${esc(p.s)}" tabindex="0"><td><b>${esc(p.s)}</b><span class="mk-sym">${esc(p.n)}</span></td><td class="num">${num(p.regularMarketPrice)}</td><td class="num ${cls(p.regularMarketChangePercent)}">${pct(p.regularMarketChangePercent)}</td>
            <td class="num">${compact(p.marketCap)}</td><td class="num">${p.peRatioLtm == null ? "—" : num(p.peRatioLtm, 1)}</td><td class="num ${cls(p.fiftyTwoWeekChangePercent)}">${pct(p.fiftyTwoWeekChangePercent)}</td></tr>`).join("")}</tbody></table></div>
          <div class="footnote">Largest companies in the same industry${a.industry ? " (" + esc(a.industry) + ")" : ""}, from the screener.</div>`));
      }
      box.innerHTML = parts.length ? `<div class="qx-grid two">${parts.join("")}</div>` : "";
      if ($("qxPeers")) mkRowClicks($("qxPeers"));
      load13fHolders(d.yahoo || d.symbol, box);
    } catch { box.innerHTML = ""; }
  }

  async function load13fHolders(sym, box, retry = true) {
    try {
      const d = await getJSON("/api/13f/holders?symbol=" + encodeURIComponent(sym));
      const existing = $("qx13fCard");
      if (existing) existing.remove();
      if (d.holders?.length) {
        const badge = {new: ["New", "up"], added: ["Added", "up"], trimmed: ["Trimmed", "down"], exited: ["Exited", "down"], same: ["Held", "flat"]};
        const html = card("Funds that hold this (13F)", `<div class="f-scroll"><table class="mk"><thead><tr>
          <th>Superinvestor</th><th>Action</th><th class="num">Weight</th><th class="num">Value</th><th class="num">Share chg</th><th class="num">Filed</th>
          </tr></thead><tbody>${d.holders.map(h => {
            const b = badge[h.status] || badge.same;
            const chg = h.status === "new" ? `<span class="up">New</span>` : h.status === "exited" ? `<span class="down">−100%</span>` : h.shareChg == null ? "—" : `<span class="${cls(h.shareChg)}">${pct(h.shareChg)}</span>`;
            return `<tr><td><a href="/equities.html?view=superinvestors&cik=${h.cik}"><b>${esc(h.name)}</b></a></td>
              <td><span class="pill ${b[1]}">${b[0]}</span></td>
              <td class="num">${h.weight ? num(h.weight, 2) + "%" : "—"}</td>
              <td class="num">${h.value ? "$" + compact(h.value) : "—"}</td>
              <td class="num">${chg}</td>
              <td class="num muted">${fmtD(h.filingDate)}</td></tr>`;
          }).join("")}</tbody></table></div>
          <div class="footnote">From tracked SEC 13F-HR filings (up to 45-day lag). <a href="/equities.html?view=superinvestors">View all superinvestors ›</a></div>`, "", "qx13fCard");
        const grid = box.querySelector(".qx-grid") || box;
        grid.insertAdjacentHTML("beforeend", html);
      }
      if (d.pending > 0 && retry) {
        setTimeout(() => load13fHolders(sym, box, false), 4000);
      }
    } catch {}
  }

  async function cotCard(sym) {
    const el = $("qxCot");
    if (!el) return;
    try {
      const d = await getJSON("/api/cross/cot?symbol=" + encodeURIComponent(sym));
      const c = d.contract;
      if (!c) { el.innerHTML = ""; return; }
      const sigCls = c.signal === "Crowded Long" ? "up" : c.signal === "Crowded Short" ? "down" : "flat";
      el.innerHTML = card(
        `CFTC Positioning (COT): ${c.name}`,
        `<div class="pf-tiles" style="margin-bottom:10px">
          <div class="pf-t"><span>Net speculative</span><b class="${cls(c.netSpec)}">${c.netSpec >= 0 ? "+" : "−"}${num(Math.abs(c.netSpec), 0)}</b><small>1W chg ${c.chg1w >= 0 ? "+" : "−"}${num(Math.abs(c.chg1w), 0)} contracts</small></div>
          <div class="pf-t"><span>Net % of Open Interest</span><b class="${cls(c.pctOi)}">${pct(c.pctOi)}</b><small>Total OI ${compact(c.openInterest)}</small></div>
          <div class="pf-t"><span>3-year percentile</span><b>${num(c.percentile3y, 0)}%</b><small><span class="badge ${sigCls}">${esc(c.signal)}</span></small></div>
          <div class="pf-t"><span>Commercial hedger net</span><b>${c.netComm != null ? (c.netComm >= 0 ? "+" : "−") + compact(Math.abs(c.netComm)) : "—"}</b><small>Report date ${esc(c.reportDate)}</small></div>
        </div>
        <div class="chart-wrap"><svg class="chart" id="qxCotChart" preserveAspectRatio="none"></svg><div class="tip" id="qxCotTip"></div></div>
        <div class="footnote">Weekly CFTC Commitment of Traders report. <a href="/crossasset.html">Compare all contracts on Cross-Asset ›</a></div>`,
        `As of ${c.reportDate}`
      );
      if (c.series?.length) {
        drawChart($("qxCotChart"), $("qxCotTip"), c.series.map(p => ({t: p.t, c: p.pctOi})), {
          height: 190, animate: true, name: `${c.name} Net % OI`, title: `${c.name} COT Net % OI`,
          decimals: 1, color: c.pctOi >= 0 ? "#30d158" : "#ff453a", baseline: 0, baselineLabel: "0%",
        });
      }
    } catch { el.innerHTML = ""; }
  }

  async function render(d) {
    if (done) return;
    done = true;
    const top = $("qxTop"), bottom = $("qxBottom"), sym = d.yahoo || d.symbol;
    const isMac = d.quoteType === "MACRO";
    bottom.innerHTML = `<div id="qxAnalysis"></div><div id="qxCot"></div>` + (isMac ? "" : card("Seasonality", `<div id="qxSeason"><div class="empty">Loading…</div></div>`, "Monthly returns by year"));
    if (!isMac) seasonality(d.symbol);
    cotCard(d.symbol);
    if (d.quoteType === "EQUITY") analysis(d);
    if (!["CURRENCY", "FUTURE", "CRYPTOCURRENCY"].includes(d.quoteType)) return;
    let info;
    try { info = await getJSON("/api/instr/info?symbol=" + encodeURIComponent(d.symbol)); } catch { return; }
    if (info.kind === "fx") { top.innerHTML = fx(d, info); fxWire(d); }
    else if (info.kind === "future") { top.innerHTML = future(d, info); curveDraw(info.curve || []); window.addEventListener("resize", () => curveDraw(info.curve || [])); }
    else if (info.kind === "crypto") top.innerHTML = `<div class="qx-grid">${card("Related coins", `<div class="rel" id="qxRel"><div class="empty">Loading…</div></div>`)}</div>`;
    else return;
    if ($("qxRel")) related($("qxRel"), info.related, info.names || Object.fromEntries((info.related || []).map(s => [s, relName(s)])));
  }
  return {render};
})();
