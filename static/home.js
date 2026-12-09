import {drawChart, fcstPill, relAt, relAttr} from "/lib/charts.js";
import {$, PRIVATE, RANGE_LABEL, ago, calRegionChips, calRegions, cls, compact, esc, etParts, getJSON, marketOpen, money, num, onPrivacy, pct, quoteUrl, refetchIfStale, signed} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, flash, replay, riseChildren, setPill, tweenNumber} from "/lib/motion.js";
import {accessPill, openOutlets, readAttr} from "/lib/news.js";

// Home page: the big news, what's coming up, headlines, a chart of any ticker, and a portfolio glance.

const H = {symbol: localStorage.getItem("homeChart") || "^GSPC", range: localStorage.getItem("homeRange") || "6M",
           quote: null, hist: null, news: null, region: "All", calendar: null, earnings: null, agenda: "all"};
const DAY_MS = 86400000;

// ---------- greeting + portfolio glance
function renderHello() {
  const p = etParts(), h = +p.hour;
  $("hHello").textContent = h < 5 ? "Good evening" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  $("hDate").textContent = new Date().toLocaleDateString("en-CA", {weekday: "long", month: "long", day: "numeric", timeZone: "America/Toronto"});
  const open = marketOpen();
  $("mktDot").classList.toggle("open", open);
  $("mktText").textContent = open ? "Markets open" : "Markets closed";
}
async function loadPortfolio() {
  try {
    const d = await getJSON("/api/portfolio");
    let total = 0, day = 0;
    for (const h of d.holdings) if (h.valueCad != null) { total += h.valueCad; day += h.dayChange * h.fx; }
    H.port = {total, day};
    renderPortfolio();
  } catch { /* the glance is optional */ }
}
function renderPortfolio() {
  if (!H.port) return;
  const {total, day} = H.port, p = total - day ? day / (total - day) * 100 : 0;
  tweenNumber($("hTotal"), total, x => money(x) + " CAD", 900, $("hTotal")._val ?? (REDUCED ? null : 0));
  $("hDay").textContent = PRIVATE ? pct(p) + " today" : `${signed(day)} (${pct(p)}) today`;
  $("hDay").className = cls(day);
}

// ---------- the big news (click a story: every outlet covering it, marked free / metered / paywall)
let BIG = [];
document.addEventListener("click", e => {
  const a = e.target.closest("#bigNews a[data-story]");
  if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
  e.preventDefault();
  if (BIG[+a.dataset.story]) openOutlets(BIG[+a.dataset.story]);
});
async function loadBigNews(first) {
  try {
    const d = await getJSON("/api/bignews");
    refetchIfStale(d, "bignews", () => loadBigNews(false));
    $("bigMethod").textContent = d.method;
    $("bigUpdated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"});
    const href = l => /^https:\/\//.test(l || "") ? l : "#";
    const [lead, ...rest] = d.items;
    if (!lead) { $("bigNews").innerHTML = `<div class="empty">No stories right now.</div>`; return; }
    BIG = d.items;
    const meta = m => `<div class="meta"><span class="reg">${m.outlets} outlets ›</span><span>·</span><span>${esc(m.source)}</span><span>·</span><span>${m.published ? ago(m.published) : ""}</span>${m.regions.length > 1 ? `<span>·</span><span>US + Canada</span>` : ""}</div>`;
    $("bigNews").innerHTML = `
      <article class="big-lead">
        <a href="${esc(href(lead.link))}" data-story="0" title="Pick an outlet to read">${meta(lead)}<h3>${esc(lead.title)}</h3></a>
        <ul class="big-rel">${lead.related.slice(0, 4).map(r => `<li><a href="${esc(href(r.link))}" target="_blank" rel="noopener noreferrer"${readAttr(r.title, r.source)}>${accessPill(r.access)}<b>${esc(r.source)}</b> ${esc(r.title)}</a></li>`).join("")}</ul>
        ${lead.fullCoverage ? `<a class="more" href="${esc(href(lead.fullCoverage))}" target="_blank" rel="noopener noreferrer">Full coverage ›</a>` : ""}
      </article>
      ${rest.map((m, i) => `<a class="big-item" href="${esc(href(m.link))}" data-story="${i + 1}" title="Pick an outlet to read">
        <span class="big-n">${i + 2}</span><div>${meta(m)}<h4>${esc(m.title)}</h4>
        ${m.related[0] ? `<p>Also: ${esc(m.related.slice(0, 3).map(r => r.source).join(", "))}</p>` : ""}</div></a>`).join("")}`;
    if (first) riseChildren($("bigNews"), 8);
  } catch { $("bigNews").innerHTML = `<div class="empty">Couldn't load the big news.</div>`; }
}

// ---------- coming up: macro releases + earnings, next 7 days
function dayLabel(iso) {
  const p = etParts(), today = `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
  const diff = Math.round((new Date(iso + "T12:00:00") - new Date(today + "T12:00:00")) / DAY_MS);
  const d = new Date(iso + "T12:00:00").toLocaleDateString("en-CA", {weekday: "long", month: "short", day: "numeric"});
  return {diff, text: diff === 0 ? "Today · " + d : diff === 1 ? "Tomorrow · " + d : d};
}
function renderAgenda(anim) {
  if (!H.calendar && !H.earnings) return;
  const rows = [];
  for (const e of H.calendar?.events || []) if (e.importance !== "l") rows.push({kind: "macro", date: e.date, time: e.time, e});
  for (const e of H.earnings || []) rows.push({kind: "earn", date: e.date, time: "", e});
  const byDay = {};
  for (const r of rows) {
    const {diff} = dayLabel(r.date);
    if (diff < 0 || diff > 7 || (H.agenda !== "all" && r.kind !== H.agenda) || !calRegions().includes(r.e.country)) continue;
    (byDay[r.date] ??= []).push(r);
  }
  const days = Object.keys(byDay).sort();
  const nowMin = +etParts().hour * 60 + +etParts().minute;
  $("agenda").innerHTML = days.map(day => {
    const {diff, text} = dayLabel(day);
    const items = byDay[day].sort((a, b) => (a.kind === "earn") - (b.kind === "earn") || (a.time || "").padStart(5, "0").localeCompare((b.time || "").padStart(5, "0")) || (b.e.held - a.e.held));
    return `<div class="ag-day"><div class="cal-day">${esc(text)}</div>${items.map(r => {
      if (r.kind === "macro") {
        const rel = !r.e.actual && (REL.items || []).find(x => x.kind === "data" && x.actual != null && x.name === r.e.name && x.date === r.e.date);
        if (rel) r = {...r, e: {...r.e, actual: rel.actual, vsFcst: rel.vsFcst, good: rel.good}};
        const [hh, mm] = r.time.split(":").map(Number), past = diff === 0 && hh * 60 + mm <= nowMin;
        return `<div class="ag ${past ? "past" : ""}${r.e.key ? " has-hist" : ""}"${relAttr(r.e)}><span class="ag-t">${esc(r.time)}</span><span class="flag">${esc(r.e.country)}</span>
          <span class="ag-n"><i class="imp ${r.e.importance}"></i>${esc(r.e.name)}</span>
          <span class="ag-v"${r.e.forecastMore ? ` title="Also expected: ${esc(r.e.forecastMore)}"` : ""}>${r.e.actual ? `<b>${esc(r.e.actual)}</b>${r.e.forecast ? ` vs ${esc(r.e.forecast)} ${fcstPill(r.e)}` : ` · prev. ${esc(r.e.prev)}`}` : r.e.forecast ? `Fcst ${esc(r.e.forecast)}${r.e.prev && !r.e.feed ? ` · prev. ${esc(r.e.prev)}` : ""}` : r.e.forecastMore ? `Fcst ${esc(r.e.forecastMore.split(" · ")[0])}` : r.e.prev ? `Prev. ${esc(r.e.prev)}` : ""}${(r.e.actual || r.e.prev) && r.e.unit ? ` <small>${esc(r.e.unit)}</small>` : ""}</span></div>`;
      }
      const e = r.e;
      // once it has reported (found by Just released), show the result instead of the estimate
      const got = (REL.items || []).find(x => x.kind === "earn" && x.symbol === e.symbol && x.date === e.date);
      const s = got?.surprise, verdict = s == null ? "" : s >= 1 ? `<span class="pill up">Beat</span>` : s <= -1 ? `<span class="pill down">Missed</span>` : `<span class="pill flat">In line</span>`;
      const val = got ? `EPS <b>${num(got.eps)}</b> vs ${num(got.est ?? e.epsEst)} ${verdict}` : e.epsEst != null ? `EPS est. ${num(e.epsEst)}` : "";
      return `<a class="ag earn ${got ? "past" : ""}" href="${quoteUrl(e.symbol)}"><span class="ag-t">${got ? (got.when === "Before open" ? "Pre-mkt" : got.when === "After close" ? "After" : "Day") : e.estimated ? "Est." : "—"}</span><span class="flag">${esc(e.country)}</span>
        <span class="ag-n"><b class="tkr">${esc(e.symbol.replace(".TO", ""))}</b>${esc(e.name)} earnings${e.held ? ' <b class="held">Held</b>' : ""}</span>
        <span class="ag-v">${val}</span></a>`;
    }).join("")}</div>`;
  }).join("") || `<div class="empty">Nothing scheduled in the next 7 days.</div>`;
  if (anim) riseChildren($("agenda"), 8);
}
// ---------- just released: data prints + earnings from the last 3 days, newest first
const REL = {items: null, filter: "all", all: false, SHOW: 6};
function renderReleased(anim) {
  if (!REL.items) return;
  const regions = calRegions();
  const rows = REL.items.filter(r => regions.includes(r.country) && (REL.filter === "all" || r.kind === REL.filter));
  // summary: how earnings came in against estimates, and how many data releases
  const earn = rows.filter(r => r.kind === "earn" && r.surprise != null);
  const beat = earn.filter(r => r.surprise >= 1).length, miss = earn.filter(r => r.surprise <= -1).length;
  const data = rows.filter(r => r.kind === "data").length;
  $("relSum").innerHTML = rows.length ? [
    data ? `<span><b>${data}</b> data release${data > 1 ? "s" : ""}</span>` : "",
    earn.length ? `<span><b>${earn.length}</b> earnings: <b class="up">${beat} beat</b> · <b class="down">${miss} missed</b> · ${earn.length - beat - miss} in line</span>` : "",
  ].filter(Boolean).join("") : "";
  const shown = REL.all ? rows : rows.slice(0, REL.SHOW);
  const ext = (href, text, cls = "", extra = "") => /^https:\/\//.test(href || "") ? `<a class="${cls}" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${extra}>${text}</a>` : "";
  const news = n => n ? ext(n.link, `<b>${esc(n.source)}</b> ${esc(n.title)}`, "rel-news", readAttr(n.title, n.source)) : "";
  let html = "", lastDay = "";
  for (const r of shown) {
    if (r.date !== lastDay) {
      const {diff, text} = dayLabel(r.date);
      html += `<div class="cal-day">${esc(diff === -1 ? "Yesterday · " + text : text)}</div>`;
      lastDay = r.date;
    }
    if (r.kind === "data") {
      const v = r.actual != null ? `<b${r.actualFrom ? ` title="From ${esc(r.actualFrom)} that agree; the official rate shows tomorrow"` : ""}>${esc(r.actual)}</b>${r.actualFrom ? `<small class="muted"> news</small>` : ""} <span class="muted">${r.forecast ? `vs ${esc(r.forecast)}` : `prev. ${esc(r.prev ?? "—")}`}</span>${r.forecast ? " " + fcstPill(r) : ""}`
        : r.feed ? `${r.forecast ? `Fcst ${esc(r.forecast)} · ` : ""}prev. ${esc(r.prev ?? "—")}`
        // a rate decision before the official series has the new rate (the next day): what the news says it did
        : r.move ? `<span class="pill flat" title="From the first news story; the rate itself shows tomorrow">${{hike: "Hiked", cut: "Cut", hold: "Held"}[r.move]}</span> <span class="muted">${r.forecast ? `fcst ${esc(r.forecast)} · ` : ""}prev. ${esc(r.prev ?? "—")}</span>`
        : r.prev != null ? `<span class="muted">Pending · ${r.forecast ? `fcst ${esc(r.forecast)} · ` : ""}prev. ${esc(r.prev)}</span>` : `<span class="muted">Out</span>`;
      html += `<div class="rel${r.key ? " has-hist" : ""}"${relAttr(r)}><div class="rel-top"><span class="rel-t">${esc(r.time)}</span><span class="flag">${esc(r.country)}</span>
        <span class="rel-n" title="${esc(r.name)}"><i class="imp ${r.importance}"></i>${esc(r.name)}${r.unit ? ` <small class="unit">${esc(r.unit)}</small>` : ""}</span><span class="rel-v">${v}</span></div>
        <div class="rel-links">${r.forecast && r.actual != null ? `<span class="rel-fc">${[r.prev != null ? `Prev. ${esc(r.prev)}` : "", r.forecastMore ? `expected ${esc(r.forecastMore)}` : ""].filter(Boolean).join(" · ")}</span>` : r.forecastMore ? `<span class="rel-fc">Also expected: ${esc(r.forecastMore)}</span>` : ""}${news(r.news)}${r.source ? ext(r.source.url, esc(r.source.label) + " ›", "rel-src") : ""}</div></div>`;
    } else {
      const s = r.surprise, sp = s == null ? "" : Math.abs(s).toFixed(Math.abs(s) < 10 ? 1 : 0) + "%";
      const verdict = s == null ? "" : s >= 1 ? `<span class="pill up">Beat ${sp}</span>`
        : s <= -1 ? `<span class="pill down">Missed ${sp}</span>` : `<span class="pill flat">In line</span>`;
      html += `<div class="rel"><div class="rel-top"><span class="rel-t">${r.when === "Before open" ? "Pre-mkt" : r.when === "After close" ? "After" : "Day"}</span><span class="flag">${esc(r.country)}</span>
        <a class="rel-n" href="${quoteUrl(r.symbol)}" title="${esc(r.name)}"><b class="tkr">${esc(r.symbol.replace(".TO", ""))}</b>${esc(r.name)}${r.held ? ' <b class="held">Held</b>' : ""}</a>
        <span class="rel-v"><b>${num(r.eps)}</b>${r.est != null ? ` <span class="muted">vs ${num(r.est)}</span>` : ""} ${verdict}</span></div>
        <div class="rel-links">${news(r.news)}<a class="rel-src" href="${quoteUrl(r.symbol)}">Quote ›</a></div></div>`;
    }
  }
  $("released").innerHTML = html || `<div class="empty">Nothing released in the last 3 days for these regions.</div>`;
  $("relMore").hidden = rows.length <= REL.SHOW;
  $("relMore").textContent = REL.all ? "Show fewer" : `Show all ${rows.length}`;
  if (anim) riseChildren($("released"), 8);
}
async function loadReleased(first) {
  try {
    const d = await getJSON("/api/released");
    refetchIfStale(d, "released", () => loadReleased(false), 10000);
    REL.items = d.items; renderReleased(first); renderAgenda(false);
  }
  catch { if (!REL.items) $("released").innerHTML = `<div class="empty">Couldn't load recent releases.</div>`; }
}

// When to ask for Just released: 30 s after each release time in Coming up, every 2 minutes for the 20 minutes after
// one (a rate decision's number arrives with the headlines over that time), else every 10 minutes. A 15-second tick
// decides, so a sleeping or hidden page catches up as soon as it's back instead of at its next 10-minute timer.
let relAsked = Date.now();
function releasedTick() {
  const now = Date.now(), times = (H.calendar?.events || []).filter(e => e.importance !== "l").map(relAt).filter(t => !isNaN(t));
  const justOut = times.some(t => t + 30000 > relAsked && t + 30000 <= now);   // came out since we last asked
  const recent = times.some(t => now >= t && now - t < 20 * 60000);
  if (justOut || (recent && now - relAsked >= 2 * 60000) || now - relAsked >= 10 * 60000) {
    relAsked = now;
    loadReleased();
  }
}

async function loadAgenda(first) {
  const [cal, earn] = await Promise.allSettled([getJSON("/api/calendar"), getJSON("/api/earnings")]);
  if (cal.status === "fulfilled") H.calendar = cal.value;
  if (earn.status === "fulfilled") H.earnings = earn.value.items;
  refetchIfStale({stale: cal.value?.stale || earn.value?.stale}, "agenda", () => loadAgenda(false));
  renderAgenda(first);
}

// ---------- headlines (all regions mixed)
function renderHeadlines(anim) {
  if (!H.news) return;
  $("regions").innerHTML = ["All", ...H.news.regions].map(r => `<button class="${r === H.region ? "on" : ""}">${esc(r)}</button>`).join("");
  $("regions").querySelectorAll("button").forEach(b => b.onclick = () => { H.region = b.textContent; renderHeadlines(true); });
  const items = H.news.items.filter(i => H.region === "All" ? true
    : H.region === "My holdings" ? i.region === "My holdings" || i.alsoMine : i.region === H.region).slice(0, 30);
  $("headlines").innerHTML = items.map(i => {
    const href = /^https:\/\//.test(i.link) ? i.link : "#";
    return `<a class="news" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${readAttr(i.title, i.source)}>
      <div class="meta"><span class="reg">${esc(i.region)}</span><span>·</span><span>${esc(i.source)}</span><span>·</span><span>${i.published ? ago(i.published) : ""}</span></div>
      <h3>${esc(i.title)}</h3>${(i.tickers || []).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</a>`;
  }).join("") || `<div class="empty">No stories.</div>`;
  if (anim) riseChildren($("headlines"), 8);
}
async function loadHeadlines(first) {
  try {
    H.news = await getJSON("/api/news");
    refetchIfStale(H.news, "news", () => loadHeadlines(false));
    renderHeadlines(first);
    $("newsUpdated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"});
  } catch { $("headlines").innerHTML = `<div class="empty">Couldn't load headlines.</div>`; }
}

// ---------- chart of any ticker
const isRateQ = () => H.quote?.quoteType === "YIELD" || /^\^(TNX|TYX|FVX|IRX)$/.test(H.symbol);
const decQ = () => H.quote?.quoteType === "CURRENCY" ? 4 : 2;
const pxQ = x => x == null ? "—" : isRateQ() ? num(x, 3) + "%" : num(x, decQ());
async function loadQuote() {
  const sym = H.symbol;
  try {
    const q = await getJSON("/api/quote?symbol=" + encodeURIComponent(sym));
    if (sym !== H.symbol) return;
    H.quote = q;
    $("cName").textContent = `${q.name} · ${q.symbol}`;
    $("cLink").href = quoteUrl(q.symbol);
    const el = $("cPrice"), before = el._val;
    tweenNumber(el, q.price, pxQ, 600);
    if (before != null && q.price !== before && el._sym === sym) flash(el, q.price > before);
    el._sym = sym;
    $("cTime").textContent = (q.marketState === "REGULAR" ? "Live" : "Closed") + (q.currency && !isRateQ() ? " · " + q.currency : "");
    const st = q.stats || {};
    const rows = [["Day range", st.dayLow != null ? `${pxQ(st.dayLow)} – ${pxQ(st.dayHigh)}` : null],
      ["52-week range", st.fiftyTwoWeekLow != null ? `${pxQ(st.fiftyTwoWeekLow)} – ${pxQ(st.fiftyTwoWeekHigh)}` : null],
      ["Previous close", q.prev != null ? pxQ(q.prev) : null], ["Volume", st.volume ? compact(st.volume) : null],
      ["Market cap", st.marketCap ? compact(st.marketCap) : null]].filter(r => r[1]);
    $("cStats").innerHTML = rows.slice(0, 4).map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("");
    showRangeChange();
  } catch {
    $("cName").textContent = sym + " · not found";
    $("cPrice").textContent = "—"; $("cStats").innerHTML = "";
  }
}
let chartToken = 0;
async function loadChart(animate = true) {
  const t = ++chartToken, sym = H.symbol, range = H.range;
  try {
    const h = await getJSON(`/api/history?symbol=${encodeURIComponent(sym)}&range=${range}`);
    if (t !== chartToken) return;
    H.hist = h; drawHomeChart(animate);
  } catch { $("cChart").innerHTML = ""; }
}
function drawHomeChart(animate = false) {
  if (!H.hist) return;
  const q = H.quote, oneDay = H.range === "1D" && q?.prev != null && !isRateQ();
  drawChart($("cChart"), $("cTip"), H.hist.points, {height: 300, volume: true, name: H.quote?.name || H.symbol, title: `${H.quote?.name || H.symbol} · ${H.range}`, intraday: ["1D", "5D"].includes(H.range), oneDay: H.range === "1D", sessionEnd: H.hist.sessionEnd, decimals: decQ(),
    baseline: oneDay ? q.prev : null, baselineLabel: oneDay ? "Prev. close " + pxQ(q.prev) : null,
    animate, live: H.range === "1D" && q?.marketState === "REGULAR"});
  showRangeChange();
}
function showRangeChange() {
  const p = H.hist?.points || [], q = H.quote;
  let v = null;
  if (H.range === "1D" && q) v = isRateQ() ? q.change * 100 : q.changePct;
  else if (p.length > 1) v = isRateQ() ? (p.at(-1).c - p[0].c) * 100 : (p.at(-1).c / p[0].c - 1) * 100;
  setPill($("cChg"), v == null ? "" : `${isRateQ() ? `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} bp` : pct(v)} ${RANGE_LABEL[H.range]}`, cls(v));
}
function setSymbol(sym) {
  H.symbol = sym; localStorage.setItem("homeChart", sym);
  H.quote = null; H.hist = null; $("cPrice")._val = null;
  closePicker(); loadQuote(); loadChart(true);
}

// ticker picker
const QUICK = [["^GSPC", "S&P 500"], ["^GSPTSE", "S&P/TSX"], ["^IXIC", "Nasdaq"], ["^DJI", "Dow"], ["BTC-USD", "Bitcoin"],
               ["CAD=X", "USD/CAD"], ["GC=F", "Gold"], ["XEQT.TO", "XEQT"]];
function openPicker() {
  $("picker").hidden = false; replay($("picker"), "rise");
  $("pickQuick").innerHTML = QUICK.map(([s, l]) => `<button data-s="${esc(s)}" class="${s === H.symbol ? "on" : ""}">${esc(l)}</button>`).join("");
  $("pickResults").innerHTML = "";
  $("pickInput").value = ""; $("pickInput").focus();
}
function closePicker() { $("picker").hidden = true; }
function initPicker() {
  $("cChange").onclick = () => $("picker").hidden ? openPicker() : closePicker();
  $("pickQuick").addEventListener("click", e => { const b = e.target.closest("button[data-s]"); if (b) setSymbol(b.dataset.s); });
  $("pickResults").addEventListener("click", e => { const b = e.target.closest("[data-s]"); if (b) setSymbol(b.dataset.s); });
  let timer, token = 0;
  $("pickInput").addEventListener("input", () => {
    clearTimeout(timer);
    const q = $("pickInput").value.trim();
    if (!q) { $("pickResults").innerHTML = ""; return; }
    timer = setTimeout(async () => {
      const t = ++token;
      try {
        const d = await getJSON("/api/search?q=" + encodeURIComponent(q));
        if (t !== token) return;
        $("pickResults").innerHTML = d.results.map(r => `<button class="sr" data-s="${esc(r.symbol)}"><span class="sr-sym">${esc(r.symbol)}</span>
          <span class="sr-name">${esc(r.name)}</span><span class="sr-ex">${esc([r.exchange, r.type].filter(Boolean).join(" · "))}</span></button>`).join("")
          || `<div class="sr-empty">No matches</div>`;
      } catch { /* ignore */ }
    }, 200);
  });
  $("pickInput").addEventListener("keydown", e => {
    if (e.key === "Escape") closePicker();
    if (e.key === "Enter") { const first = $("pickResults").querySelector("[data-s]"); setSymbol(first ? first.dataset.s : $("pickInput").value.trim().toUpperCase()); }
  });
}

// ---------- start
function init() {
  initHeader();
  renderHello();
  onPrivacy(renderPortfolio);
  initPicker();
  document.querySelectorAll("#cRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === H.range));
  $("cRanges").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    document.querySelectorAll("#cRanges button").forEach(x => x.classList.toggle("on", x === b));
    H.range = b.dataset.r; localStorage.setItem("homeRange", H.range); loadChart(true);
  });
  calRegionChips($("agendaRegions"), () => { renderAgenda(true); renderReleased(true); });
  $("relFilter").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    document.querySelectorAll("#relFilter button").forEach(x => x.classList.toggle("on", x === b));
    REL.filter = b.dataset.f; REL.all = false; renderReleased(true);
  });
  $("relMore").onclick = () => { REL.all = !REL.all; renderReleased(false); };
  $("agendaFilter").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    document.querySelectorAll("#agendaFilter button").forEach(x => x.classList.toggle("on", x === b));
    H.agenda = b.dataset.f; renderAgenda(true);
  });
  let rt;
  addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => drawHomeChart(false), 150); });

  loadPortfolio(); loadBigNews(true); loadReleased(true); loadAgenda(true); loadHeadlines(true); initMorningBrief();
  loadQuote().then(() => loadChart(true));

  setInterval(() => { renderHello(); if (marketOpen()) { loadQuote(); loadPortfolio(); if (H.range === "1D") loadChart(false); } }, 15000);
  setInterval(() => { loadBigNews(); loadHeadlines(); }, 5 * 60000);
  setInterval(() => { loadAgenda(); }, 30 * 60000);
  setInterval(releasedTick, 15000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) releasedTick(); });
  setInterval(() => renderAgenda(), 60000);  // grey out releases as they pass
}
init();

// ---------- Morning Market Brief + Voice Briefing (Gemini 3.8 TTS, synced with persistent BriefPlayer)
function initMorningBrief() {
  const card = $("briefCard");
  if (!card) return;
  const MB = {brief: null, speedIdx: 0, busy: false};
  const SPEEDS = [1, 1.25, 1.5];

  const savedVoice = localStorage.getItem("brief:voice");
  if (savedVoice && [...$("mbVoice").options].some(o => o.value === savedVoice)) $("mbVoice").value = savedVoice;

  function setCollapsed(col) {
    card.classList.toggle("collapsed", col);
    $("mbBody").hidden = col;
    localStorage.setItem("brief:collapsed", col ? "1" : "0");
  }
  setCollapsed(localStorage.getItem("brief:collapsed") === "1");
  $("mbCollapse").onclick = () => setCollapsed(!card.classList.contains("collapsed"));

  function currentKey() {
    if (!MB.brief) return null;
    const ver = String(MB.brief.generatedAt || "").replace(/[^0-9A-Za-z]/g, "");
    return `brief-${MB.brief.date}-${ver}-${$("mbVoice").value || "Kore"}`;
  }

  function syncFromPlayer(ps) {
    if (!MB.brief || !ps) return;
    const active = ps.key && ps.key === currentKey();
    if (!active) {
      $("mbPlay").disabled = false;
      $("mbPlayIc").textContent = "▶";
      $("mbPlayTxt").textContent = "Listen";
      $("mbEq").hidden = true;
      $("mbPlay").classList.remove("playing");
      $("mbProg").hidden = true;
      return;
    }
    $("mbPlay").disabled = ps.loading;
    $("mbPlayIc").textContent = ps.loading ? "…" : (ps.playing ? "⏸" : "▶");
    $("mbPlayTxt").textContent = ps.loading ? "Generating voice…" : (ps.playing ? "Pause" : (ps.time > 0 && ps.time < ps.duration ? "Resume" : "Listen"));
    $("mbEq").hidden = !ps.playing;
    $("mbPlay").classList.toggle("playing", ps.playing);
    $("mbProg").hidden = !(ps.duration > 0);
    if (ps.duration > 0) $("mbProgFill").style.width = Math.min(100, (ps.time / ps.duration) * 100).toFixed(1) + "%";
    const sIdx = SPEEDS.indexOf(ps.rate);
    if (sIdx >= 0) { MB.speedIdx = sIdx; $("mbSpeed").textContent = ps.rate + "×"; }
  }

  if (window.BriefPlayer) {
    const unsub = window.BriefPlayer.subscribe(syncFromPlayer);
    addEventListener("pagehide", unsub, {once: true});
  }

  function renderBrief(b) {
    MB.brief = b;
    $("mbRegime").textContent = b.regime || "";
    $("mbRegime").hidden = !b.regime;
    $("mbMeta").textContent = `${b.generatedAt || ""} · ${b.model || "Gemini"}`;
    $("mbPlay").hidden = false;
    $("mbVoice").hidden = false;
    $("mbSpeed").hidden = false;
    $("mbRefresh").hidden = false;
    const bullets = (b.bullets || []).map(it =>
      `<li><span class="mb-tag">${esc(it.tag || "Note")}</span><span>${esc(it.text || "")}</span></li>`
    ).join("");
    $("mbBody").innerHTML = `
      <div class="mb-hl">${esc(b.headline || "")}</div>
      <ul class="mb-list">${bullets}</ul>`;
    if (window.BriefPlayer) syncFromPlayer(window.BriefPlayer.state());
  }

  async function fetchBrief(params = "") {
    if (MB.busy) return;
    MB.busy = true;
    if (params) {
      setCollapsed(false);
      $("mbBody").innerHTML = `<div class="mb-loading"><span class="chat-dots"><i></i><i></i><i></i></span><span>Synthesizing Canadian &amp; US rates, equities, Europe &amp; Iran…</span></div>`;
      $("mbRefresh").disabled = true;
    }
    try {
      const v = encodeURIComponent($("mbVoice").value || "Kore");
      const sep = params ? "&" : "?";
      const res = await fetch("/api/chat/brief" + params + sep + "voice=" + v);
      const d = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(d.detail || `HTTP ${res.status}`);
      if (d.ready && d.brief) {
        if (params.includes("force=1") && window.BriefPlayer) window.BriefPlayer.close();
        renderBrief(d.brief);
      } else if (params) {
        $("mbBody").innerHTML = `<div class="mb-cta"><span class="muted">Could not generate brief yet.</span><button type="button" class="btn-sm primary" id="mbGenBtn">Retry</button></div>`;
        $("mbGenBtn").onclick = () => fetchBrief("?generate=1");
      }
    } catch (e) {
      if (params) {
        $("mbBody").innerHTML = `<div class="mb-cta"><span class="muted">Error: ${esc(e.message || "Failed to generate brief")}</span><button type="button" class="btn-sm primary" id="mbGenBtn">Retry</button></div>`;
        $("mbGenBtn").onclick = () => fetchBrief("?generate=1");
      }
    } finally {
      MB.busy = false;
      $("mbRefresh").disabled = false;
    }
  }

  $("mbGenBtn").onclick = () => fetchBrief("?generate=1");
  $("mbRefresh").onclick = () => fetchBrief("?force=1");
  $("mbVoice").onchange = () => {
    const v = $("mbVoice").value;
    localStorage.setItem("brief:voice", v);
    if (window.BriefPlayer) syncFromPlayer(window.BriefPlayer.state());
    if (MB.brief) fetch("/api/chat/brief?voice=" + encodeURIComponent(v)).catch(() => {});
  };
  $("mbSpeed").onclick = () => {
    MB.speedIdx = (MB.speedIdx + 1) % SPEEDS.length;
    const sp = SPEEDS[MB.speedIdx];
    $("mbSpeed").textContent = sp + "×";
    window.BriefPlayer?.setRate(sp);
  };
  $("mbProg").onclick = e => {
    const r = $("mbProg").getBoundingClientRect();
    window.BriefPlayer?.seekTo((e.clientX - r.left) / r.width);
  };

  $("mbPlay").onclick = async () => {
    if (!MB.brief || !window.BriefPlayer) return;
    const voice = $("mbVoice").value || "Kore";
    const key = currentKey();
    // Read the exact headline + bullets shown on screen so audio matches text word-for-word
    const spoken = [
      MB.brief.headline,
      ...(MB.brief.bullets || []).map(b => `${b.tag}. ${b.text}`),
    ].filter(Boolean).join(" ");
    try {
      await window.BriefPlayer.start({
        key,
        title: MB.brief.headline || "Morning Market Brief",
        script: spoken,
        voice,
        rate: SPEEDS[MB.speedIdx],
      });
    } catch (e) {
      $("mbMeta").textContent = "Voice error: " + (e.message || "failed");
    }
  };

  // Non-blocking check: load today's cached brief instantly if already generated
  fetchBrief("");
}
