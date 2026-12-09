import {drawChart} from "/lib/charts.js";
import {$, RANGE_LABEL, cls, compact, esc, getJSON, marketOpen, num, pct, quoteUrl} from "/lib/format.js";
import {flash, replay, setPill, tweenNumber} from "/lib/motion.js";

// Switchable market card for the Fixed income page, like Home's chart card: any Yahoo symbol (yield, index, ETF, FX…)
// or a single US Treasury by CUSIP. Treasuries use the bond screener's TreasuryDirect prices, with a daily yield history
// built from TreasuryDirect's daily price tables (/api/screener/bond/{cusip}/history).
const QC_QUICK = [["^TNX", "US 10Y"], ["^FVX", "US 5Y"], ["^TYX", "US 30Y"], ["^IRX", "US 13-week"], ["CA10Y", "Canada 10Y"],
                  ["TLT", "TLT"], ["IEF", "IEF"], ["XBB.TO", "XBB"]];
const QC_RANGES = {yahoo: ["1D", "5D", "1M", "6M", "YTD", "1Y", "5Y"], ust: ["5D", "1M", "6M", "YTD", "1Y"]};
const isCusip = s => /^912[0-9A-Z]{6}$/.test(s);
let QC_OTR = null;  // on-the-run Treasuries for the picker, loaded once

function quoteCard(el, key, def) {
  const C = {sym: localStorage.getItem(key) || def, range: localStorage.getItem(key + "R") || "6M", quote: null, bond: null, hist: null, tok: 0, poll: 0};
  const id = k => key + k;
  el.classList.add("qc");
  el.innerHTML = `
    <div class="card-h top-align"><div style="min-width:0">
      <div class="h-sym"><span class="muted" data-name>—</span> <button class="linkbtn" data-change>Change</button></div>
      <div class="price-line"><span class="price" data-price>—</span><span class="pill flat" data-chg></span></div>
      <div class="muted" data-time></div></div></div>
    <div class="picker" data-picker hidden>
      <input class="search" placeholder="Yield, index or ticker, or a Treasury (CUSIP, maturity, coupon)" autocomplete="off" spellcheck="false">
      <div class="pick-quick" data-quick></div>
      <div class="pick-results" data-results></div>
    </div>
    <div class="seg" data-ranges></div>
    <div class="chart-wrap"><svg class="chart tall" id="${id("Chart")}" preserveAspectRatio="none"></svg><div class="tip" id="${id("Tip")}"></div></div>
    <div class="footnote" data-note></div>
    <div class="kv two" data-stats></div>
    <a class="more" data-link href="#">Full details ›</a>`;
  const $q = s => el.querySelector(s);
  const ust = () => isCusip(C.sym);
  const isRate = () => ust() || C.quote?.quoteType === "YIELD" || /^\^(TNX|TYX|FVX|IRX)$/.test(C.sym);
  const dec = () => C.quote?.quoteType === "CURRENCY" ? 4 : 2;
  const px = x => x == null ? "—" : isRate() ? num(x, 3) + "%" : num(x, dec());
  const bp = v => `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} bp`;
  const day = s => new Date(s + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"});

  function ranges() {
    const list = QC_RANGES[ust() ? "ust" : "yahoo"];
    if (!list.includes(C.range)) C.range = ust() ? "1M" : "6M";
    $q("[data-ranges]").innerHTML = list.map(r => `<button data-r="${r}" class="${r === C.range ? "on" : ""}">${r}</button>`).join("");
  }
  function stats(rows) { $q("[data-stats]").innerHTML = rows.filter(r => r[1]).slice(0, 4).map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join(""); }
  function setPrice(v) {
    const p = $q("[data-price]"), before = p._val;
    tweenNumber(p, v, px, 600);
    if (before != null && v !== before && p._sym === C.sym) flash(p, v > before);
    p._sym = C.sym;
  }

  async function loadQuote() {
    const sym = C.sym;
    try {
      if (ust()) {
        const b = await getJSON("/api/screener/bond/" + encodeURIComponent(sym));
        if (sym !== C.sym) return;
        C.bond = b; C.quote = null;
        const v = b.v;
        $q("[data-name]").textContent = `${b.name.replace(" · ", ", due ")} · ${b.cusip}`;
        $q("[data-link]").href = "/bond.html?cusip=" + encodeURIComponent(sym);
        setPrice(v.ytm);
        $q("[data-time]").textContent = `${b.type === "TIPS" ? "Real yield" : b.type === "FRN" ? "Current rate" : "Yield"} · TreasuryDirect close, ${day(b.priceDate)}`;
        stats([["Price", `${num(v.price, 3)}`], ["Coupon", b.type === "Bill" ? "None (discount)" : v.coupon != null ? num(v.coupon, 3) + "%" : null],
               ["Matures", day(b.maturityDate)], ["Duration", v.duration != null ? num(v.duration, 2) : null], ["Outstanding", v.outstanding ? "$" + compact(v.outstanding) : null]]);
      } else {
        const q = await getJSON("/api/quote?symbol=" + encodeURIComponent(sym));
        if (sym !== C.sym) return;
        C.quote = q; C.bond = null;
        $q("[data-name]").textContent = `${q.name} · ${q.symbol}`;
        $q("[data-link]").href = quoteUrl(q.symbol);
        setPrice(q.price);
        $q("[data-time]").textContent = (q.marketState === "REGULAR" ? "Live" : "Closed") + (q.currency && !isRate() ? " · " + q.currency : "");
        const st = q.stats || {};
        // Yahoo sends 0 for a closed index's day range (and sometimes a 52-week low), which isn't a real level
        stats([["Day range", st.dayLow > 0 && st.dayHigh > 0 ? `${px(st.dayLow)} – ${px(st.dayHigh)}` : null],
               ["52-week range", st.fiftyTwoWeekLow > 0 && st.fiftyTwoWeekHigh > 0 ? `${px(st.fiftyTwoWeekLow)} – ${px(st.fiftyTwoWeekHigh)}` : null],
               ["Previous close", q.prev != null ? px(q.prev) : null], ["Volume", st.volume ? compact(st.volume) : null],
               ["Market cap", st.marketCap ? compact(st.marketCap) : null]]);
      }
      rangeChange();
    } catch {
      if (sym !== C.sym) return;
      $q("[data-name]").textContent = sym + " · not found";
      $q("[data-price]").textContent = "—"; $q("[data-price]")._val = null; $q("[data-stats]").innerHTML = ""; $q("[data-time]").textContent = "";
    }
  }

  async function loadChart(animate = true) {
    const t = ++C.tok, sym = C.sym, range = C.range;
    clearTimeout(C.poll);
    try {
      const h = ust() ? await getJSON(`/api/screener/bond/${encodeURIComponent(sym)}/history?range=${range}`)
        : await getJSON(`/api/history?symbol=${encodeURIComponent(sym)}&range=${range}`);
      if (t !== C.tok) return;
      C.hist = h; draw(animate);
      const note = ust() && h.loading ? `Building this history from TreasuryDirect's daily prices: ${h.loading} of ${h.days} days still to fetch (once only, shared by every Treasury).` : "";
      $q("[data-note]").textContent = note;
      if (ust() && h.loading) C.poll = setTimeout(() => { if (t === C.tok) loadChart(false); }, 5000);
    } catch { if (t === C.tok) $q(".chart").innerHTML = ""; }
  }
  function draw(animate = false) {
    if (!C.hist) return;
    const q = C.quote, name = C.bond?.name || q?.name || C.sym, oneDay = !ust() && C.range === "1D" && q?.prev != null && !isRate();
    drawChart($(id("Chart")), $(id("Tip")), C.hist.points, {height: 300, volume: !ust(), name, title: `${name} · ${C.range}`,
      intraday: !ust() && ["1D", "5D"].includes(C.range), oneDay: !ust() && C.range === "1D", sessionEnd: C.hist.sessionEnd, decimals: isRate() ? 3 : dec(),
      baseline: oneDay ? q.prev : null, baselineLabel: oneDay ? "Prev. close " + px(q.prev) : null,
      animate, live: !ust() && C.range === "1D" && q?.marketState === "REGULAR"});
    rangeChange();
  }
  function rangeChange() {
    const p = C.hist?.points || [], q = C.quote;
    let v = null;
    if (!ust() && C.range === "1D" && q) v = isRate() ? q.change * 100 : q.changePct;
    else if (p.length > 1) v = isRate() ? (p.at(-1).c - p[0].c) * 100 : (p.at(-1).c / p[0].c - 1) * 100;
    // A Treasury's first point can be well after the range start: history still filling, or a newly issued security
    const back = {"5D": 7, "1M": 31, "6M": 183, "1Y": 366}[C.range], now = new Date();
    const start = back ? new Date(now - back * 864e5) : new Date(Date.UTC(now.getFullYear(), 0, 1));
    const late = p.length && new Date(p[0].t) - start > 6 * 864e5;
    const span = ust() && late ? "since " + new Date(p[0].t).toLocaleDateString("en-US", {month: "short", day: "numeric", timeZone: "UTC"}) : RANGE_LABEL[C.range] || C.range;
    setPill($q("[data-chg]"), v == null ? "" : `${isRate() ? bp(v) : pct(v)} ${span}`, cls(v));
  }
  function setSymbol(sym) {
    sym = String(sym || "").trim();
    if (!sym) return;
    if (isCusip(sym.toUpperCase())) sym = sym.toUpperCase();
    C.sym = sym; localStorage.setItem(key, sym);
    C.quote = C.bond = C.hist = null; $q("[data-price]")._val = null; $q("[data-note]").textContent = "";
    closePicker(); ranges(); loadQuote(); loadChart(true);
  }

  // ---- picker: quick yields, on-the-run Treasuries, and search across tickers and Treasuries
  async function openPicker() {
    $q("[data-picker]").hidden = false; replay($q("[data-picker]"), "rise");
    const quick = () => QC_QUICK.map(([s, l]) => `<button data-s="${esc(s)}" class="${s === C.sym ? "on" : ""}">${esc(l)}</button>`).join("")
      + (QC_OTR || []).map(r => `<button data-s="${esc(r.s)}" class="${r.s === C.sym ? "on" : ""}" title="${esc(r.n)}">${esc(r.ind.replace("-Year", "Y").replace("-Week", "W"))} ${esc(r.sec.toLowerCase())}</button>`).join("");
    $q("[data-quick]").innerHTML = quick();
    $q("[data-results]").innerHTML = "";
    const inp = $q("[data-picker] input"); inp.value = ""; inp.focus();
    if (!QC_OTR) {
      try {
        const d = await fetch("/api/screener/run", {method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify({asset: "ust", market: "us", families: ["On the run"], sectors: ["Bill", "Note", "Bond"], sort: "maturity", asc: true, size: 30})}).then(r => r.json());
        QC_OTR = (d.rows || []).filter(r => r.ind && !/Cash management/.test(r.ind));
        $q("[data-quick]").innerHTML = quick();
      } catch { QC_OTR = []; }
    }
  }
  function closePicker() { $q("[data-picker]").hidden = true; }
  $q("[data-change]").onclick = () => $q("[data-picker]").hidden ? openPicker() : closePicker();
  el.addEventListener("click", e => {
    const b = e.target.closest("[data-picker] [data-s]");
    if (b) { setSymbol(b.dataset.s); return; }
    const r = e.target.closest("[data-ranges] button");
    if (r) {
      C.range = r.dataset.r; localStorage.setItem(key + "R", C.range);
      $q("[data-ranges]").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === r));
      loadChart(true);
    }
  });
  let timer, token = 0;
  const inp = $q("[data-picker] input");
  inp.addEventListener("input", () => {
    clearTimeout(timer);
    const q = inp.value.trim();
    if (!q) { $q("[data-results]").innerHTML = ""; return; }
    timer = setTimeout(async () => {
      const t = ++token;
      const [tick, bonds] = await Promise.all([
        getJSON("/api/search?q=" + encodeURIComponent(q)).then(d => d.results || []).catch(() => []),
        fetch("/api/screener/run", {method: "POST", headers: {"Content-Type": "application/json"},
          body: JSON.stringify({asset: "ust", market: "us", q, sort: "maturity", asc: true, size: 6})}).then(r => r.json()).then(d => d.rows || []).catch(() => [])]);
      if (t !== token) return;
      const row = (s, name, right) => `<button class="sr" data-s="${esc(s)}"><span class="sr-sym">${esc(s)}</span><span class="sr-name">${esc(name)}</span><span class="sr-ex">${esc(right)}</span></button>`;
      $q("[data-results]").innerHTML = bonds.map(r => row(r.s, r.n.replace(" · ", ", due "), "US Treasury" + (r.fam === "On the run" ? " · on the run" : ""))).join("")
        + tick.map(r => row(r.symbol, r.name, [r.exchange, r.type].filter(Boolean).join(" · "))).join("")
        || `<div class="sr-empty">No matches</div>`;
    }, 200);
  });
  inp.addEventListener("keydown", e => {
    if (e.key === "Escape") closePicker();
    if (e.key === "Enter") { const first = $q("[data-results] [data-s]"); setSymbol(first ? first.dataset.s : inp.value.trim().toUpperCase()); }
  });

  ranges(); loadQuote(); loadChart(true);
  window.addEventListener("resize", () => draw(false));
  setInterval(() => { if (!ust() && marketOpen()) { loadQuote(); if (C.range === "1D") loadChart(false); } }, 15000);
  return C;
}

document.querySelectorAll("[data-qcard]").forEach(el => quoteCard(el, el.dataset.qcard, el.dataset.def));
