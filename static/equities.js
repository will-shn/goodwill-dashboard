import {drawChart, relAttr} from "/lib/charts.js";
import {$, RANGE_LABEL, ago, calRegionChips, calRegions, cls, compact, esc, etParts, getJSON, marketOpen, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, replay, riseChildren, setPill} from "/lib/motion.js";
import {readAttr} from "/lib/news.js";

// Equities page: an editable watchlist (starts as your holdings), a chart of the selected name, the economic
// calendar (five region toggles) and news. Helpers, header, privacy, the top bar and charts live in common.js.
const E = {items: [], custom: false, selected: localStorage.getItem("eqSel"), sort: "list", range: "1M",
           quotes: {}, prevPx: {}, calendar: null, news: null, region: "All"};
const KIND_COLORS = {equity: "#30d158", index: "#0a84ff", fx: "#64d2ff", crypto: "#ff9f0a", commodity: "#d4a72c", yield: "#bf5af2"};
const shortSym = s => s.replace(/\.(TO|NE|V|CN)$/, "").replace(/=F$|=X$/, "").replace(/^\^/, "");

function etToDate(dateStr, timeStr) {  // "2026-12-04","8:30" in Toronto time -> Date
  const [y, m, d] = dateStr.split("-").map(Number), [h, mi] = timeStr.split(":").map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi), p = etParts(new Date(guess));
  return new Date(guess - (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - guess));
}
function segment(id, attr, onPick) {
  $(id).querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
    $(id).querySelectorAll("button").forEach(x => x.classList.remove("on"));
    b.classList.add("on"); onPick(b.dataset[attr]);
  }));
}
function marketStatus() {
  const open = marketOpen();
  $("mktDot").classList.toggle("open", open);
  $("mktText").textContent = open ? "Markets open · close 4:00 PM ET" : "Markets closed · open 9:30 AM ET";
  return open;
}

// ---------- watchlist
function flashCls(key, v) {
  const before = E.prevPx[key]; E.prevPx[key] = v;
  return before == null || v == null || before === v || REDUCED ? "" : v > before ? "flash-up" : "flash-down";
}
function renderWatch(anim) {
  const list = E.sort === "chg" ? [...E.items].sort((a, b) => (b.changePct ?? -1e9) - (a.changePct ?? -1e9)) : E.items;
  if (!E.selected || !E.items.some(i => i.symbol === E.selected)) E.selected = E.items[0]?.symbol;
  $("wRows").innerHTML = list.map(i => `<div class="row w-row ${i.symbol === E.selected ? "sel" : ""}" data-s="${esc(i.symbol)}">
      <div class="logo" style="background:${KIND_COLORS[i.kind] || "#3a3a3c"}">${esc(shortSym(i.symbol).slice(0, 2))}</div>
      <div style="min-width:0"><div class="t">${esc(shortSym(i.symbol))}${i.held ? ' <b class="held">Held</b>' : ""}</div><div class="s w-name">${esc(i.name)}</div></div>
      <div class="r"><div class="val ${flashCls(i.symbol, i.price)}">${i.error ? "—" : num(i.price, i.price < 10 ? 4 : 2)}</div><span class="pill ${cls(i.changePct)}">${i.error ? "no quote" : pct(i.changePct)}</span></div>
      <button class="w-x" data-x="${esc(i.symbol)}" aria-label="Remove ${esc(i.symbol)}" title="Remove">✕</button></div>`).join("")
    || `<div class="empty">Your watchlist is empty. Add something above.</div>`;
  $("wReset").hidden = !E.custom;
  const up = E.items.filter(i => i.changePct > 0).length, down = E.items.filter(i => i.changePct < 0).length;
  const avg = E.items.filter(i => i.changePct != null).reduce((a, i, _, arr) => a + i.changePct / arr.length, 0);
  $("breadth").innerHTML = `${E.items.length} names · <b class="up">${up} up</b> · <b class="down">${down} down</b> · average move <b class="${cls(avg)}">${pct(avg)}</b>`;
  if (anim === "rise") riseChildren($("wRows"));
  if (anim === "swap") replay($("wRows"), "swap");
  renderDetail();
}
async function loadWatch(first) {
  try {
    const d = await getJSON("/api/watchlist");
    E.items = d.items; E.custom = d.custom;
    renderWatch(first ? "rise" : undefined);
    if (first) loadChart();
    $("updated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit", second: "2-digit"});
  } catch { $("updated").textContent = "Price update failed — retrying"; }
}
async function saveWatch(items) {
  const r = await fetch("/api/watchlist", {method: "PUT", headers: {"Content-Type": "application/json"},
    body: JSON.stringify({items: items.map(i => ({symbol: i.symbol, name: i.name}))})});
  if (!r.ok) throw new Error(await r.text());
  const d = await r.json(); E.items = d.items; E.custom = d.custom;
}
async function addSymbol(symbol, name) {
  if (E.items.some(i => i.symbol === symbol)) { E.selected = symbol; renderWatch(); loadChart(); return; }
  await saveWatch([...E.items, {symbol, name}]);
  E.selected = symbol; localStorage.setItem("eqSel", symbol);
  renderWatch(); loadChart();
  replay($("wRows").querySelector(`[data-s="${CSS.escape(symbol)}"]`), "changed");
}
async function removeSymbol(symbol) {
  const row = $("wRows").querySelector(`[data-s="${CSS.escape(symbol)}"]`);
  if (row && !REDUCED) { row.classList.add("leaving"); await new Promise(r => setTimeout(r, 220)); }
  await saveWatch(E.items.filter(i => i.symbol !== symbol));
  renderWatch(); loadChart();
}

// search box that adds to the watchlist
function initAdd() {
  const input = $("wAdd"), box = $("wResults");
  let t, results = [], active = 0;
  const close = () => { box.hidden = true; };
  const draw = () => {
    box.innerHTML = results.map((r, i) => `<button class="sr ${i === active ? "act" : ""}" data-i="${i}"><span class="sr-sym">${esc(r.symbol)}</span><span class="sr-name">${esc(r.name)}</span>
      <span class="sr-ex">${E.items.some(x => x.symbol === r.symbol) ? '<b class="held">Added</b>' : ""}${esc([r.exchange, r.type].filter(Boolean).join(" · "))}</span></button>`).join("")
      || `<div class="sr-empty">No matches</div>`;
    box.hidden = false;
  };
  const pick = async i => {
    const r = results[i]; if (!r) return;
    input.value = ""; close();
    try { await addSymbol(r.symbol === "GOLD" ? "GC=F" : r.symbol, r.name); } catch (e) { alert("Couldn't add: " + e.message); }
  };
  input.addEventListener("input", () => {
    clearTimeout(t);
    const q = input.value.trim(); if (!q) { close(); return; }
    t = setTimeout(async () => {
      try { results = (await getJSON(`/api/search?q=${encodeURIComponent(q)}`)).results; active = 0; if (input.value.trim() === q) draw(); } catch {}
    }, 180);
  });
  input.addEventListener("keydown", e => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); active = (active + (e.key === "ArrowDown" ? 1 : -1) + results.length) % Math.max(1, results.length); draw(); }
    else if (e.key === "Enter") { e.preventDefault(); if (!box.hidden && results.length) pick(active); }
    else if (e.key === "Escape") { close(); input.blur(); }
  });
  box.addEventListener("mousedown", e => { const b = e.target.closest(".sr"); if (b) { e.preventDefault(); pick(+b.dataset.i); } });
  input.addEventListener("blur", () => setTimeout(close, 150));
}

// ---------- detail chart
function renderDetail() {
  const i = E.items.find(x => x.symbol === E.selected);
  if (!i) return;
  $("dName").textContent = `${i.name} · ${i.symbol}`;
  $("dLink").href = quoteUrl(i.symbol);
  $("dPrice").textContent = i.error ? "—" : num(i.price, i.price < 10 ? 4 : 2) + (i.currency && i.kind === "equity" ? " " + i.currency : "");
  showRangeChange(i);
  const q = E.quotes[i.symbol];
  $("dDcf").hidden = q?.quoteType !== "EQUITY";  // stocks only
  $("dDcf").href = "/quote.html?s=" + encodeURIComponent(q?.yahoo || i.symbol) + "#financials";
  const st = q?.stats || {};
  const big = x => x == null ? "—" : compact(x);
  const rng = (a, b) => a == null || b == null ? "—" : `${num(a)} – ${num(b)}`;
  $("dStats").innerHTML = [
    ["Previous close", st.previousClose != null ? num(st.previousClose) : num(i.prev)], ["Day range", rng(st.dayLow, st.dayHigh)],
    ["52-week range", rng(st.fiftyTwoWeekLow, st.fiftyTwoWeekHigh)], ["Volume", big(st.volume)],
    ["Market cap", big(st.marketCap)], ["P/E (trailing)", st.trailingPE != null ? num(st.trailingPE, 1) : "—"],
  ].map(([k, v]) => `<div>${k}<b>${esc(v)}</b></div>`).join("");
  if (!q) loadQuote(i.symbol);
}
async function loadQuote(sym) {
  if (E.quotes[sym] !== undefined) return;
  E.quotes[sym] = null;
  try { E.quotes[sym] = await getJSON(`/api/quote?symbol=${encodeURIComponent(sym)}`); if (E.selected === sym) renderDetail(); }
  catch { E.quotes[sym] = {stats: {}}; }
}
E.rangeChange = null;
function showRangeChange(i) {
  const rc = E.rangeChange, useRange = E.range !== "1D" && rc && rc.symbol === i.symbol && rc.range === E.range;
  const v = useRange ? rc.pct : i.changePct;
  setPill($("dChg"), `${pct(v)} ${useRange ? RANGE_LABEL[E.range] : "today"}`, cls(v));
}
let chartToken = 0;
async function loadChart(animate = true) {
  const i = E.items.find(x => x.symbol === E.selected);
  if (!i) { $("chart").innerHTML = ""; return; }
  const token = ++chartToken;
  try {
    const data = await getJSON(`/api/history?symbol=${encodeURIComponent(i.symbol)}&range=${E.range}`);
    if (token !== chartToken) return;
    drawChart($("chart"), $("tip"), data.points, {name: i.name || i.symbol, title: `${i.name || i.symbol} · ${E.range}`, volume: false, baseline: E.range === "1D" ? i.prev : null, intraday: ["1D", "5D"].includes(E.range), oneDay: E.range === "1D", sessionEnd: data.sessionEnd,
      animate, live: E.range === "1D" && marketOpen(), decimals: i.price < 10 ? 4 : 2});
    const p = data.points;
    E.rangeChange = p.length > 1 ? {symbol: i.symbol, range: E.range, pct: (p.at(-1).c / p[0].c - 1) * 100} : null;
    showRangeChange(i);
  } catch { $("chart").innerHTML = ""; }
}

// ---------- calendar (five region toggles, shared with Home)
function renderCalendar() {
  if (!E.calendar) return;
  const now = Date.now(), regions = calRegions();
  const evs = E.calendar.events.filter(e => regions.includes(e.country)).map(e => ({...e, at: etToDate(e.date, e.time)}));
  const next = evs.find(e => e.importance === "h" && e.at > now);
  if (next) {
    const same = evs.filter(e => e.importance === "h" && +e.at === +next.at).map(e => `${e.country} ${e.name}`);
    const ms = next.at - now, dd = Math.floor(ms / 864e5), hh = Math.floor(ms % 864e5 / 36e5), mm = Math.floor(ms % 36e5 / 6e4);
    $("next").innerHTML = `<div><div class="muted">Next high-impact event</div><b>${esc(same.join(" + "))}</b>
      <div class="muted">${next.at.toLocaleString("en-CA", {weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"})}</div></div>
      <div class="cd">${dd ? dd + "d " : ""}${hh}h ${mm}m</div>`;
  } else $("next").innerHTML = `<div class="muted">No high-impact events in the next 30 days.</div>`;
  // Actual / Forecast / Previous: the server decides which print is this event's actual (see build_calendar)
  const cell = (v, c = "") => `<span class="num ${c}">${v == null ? `<span class="dash">—</span>` : esc(v)}</span>`;
  let html = "", lastDay = "";
  const today = new Date().toLocaleDateString("en-CA");
  for (const e of evs) {
    const day = e.at.toLocaleDateString("en-CA", {weekday: "short", month: "short", day: "numeric"});
    if (day !== lastDay) { html += `<div class="cal-day">${esc(day)}${e.date === today ? " · today" : ""}</div>`; lastDay = day; }
    html += `<div class="ev ${e.at < now ? "past" : ""}${e.key ? " has-hist" : ""}"${relAttr(e)}><span class="flag">${esc(e.country)}</span><span class="time">${esc(e.time)}</span>
      <span class="name"><span class="imp ${e.importance}"></span>${esc(e.name)}${e.unit ? ` <small class="unit">${esc(e.unit)}</small>` : ""}</span>
      ${cell(e.actual, "last")}${cell(e.forecast, "fcst")}${cell(e.prev)}</div>`;
  }
  $("cal").innerHTML = html || `<div class="empty">Nothing scheduled for these regions.</div>`;
  $("calNote").textContent = [...E.calendar.notes, "Consensus forecasts cover the current week only: euro-area, UK and Japanese data (listed without actuals) and the main US and Canadian releases (jobs, inflation, GDP, retail sales, rate decisions). For central banks, actual and previous are the policy rate after and before the decision. Times ET."].join(" ");
}

// ---------- news
function renderNews(anim) {
  if (!E.news) return;
  $("regions").innerHTML = ["All", ...E.news.regions].map(r => `<button class="${r === E.region ? "on" : ""}">${esc(r)}</button>`).join("");
  $("regions").querySelectorAll("button").forEach(b => b.onclick = () => { E.region = b.textContent; renderNews(true); });
  const items = E.news.items.filter(i => E.region === "All" ? i.region !== "My holdings"
    : E.region === "My holdings" ? i.region === "My holdings" || i.alsoMine : i.region === E.region).slice(0, 60);
  $("newsList").innerHTML = items.map(newsItem).join("") || `<div class="empty">No stories in the last two days.</div>`;
  if (anim) { $("newsList").scrollTop = 0; riseChildren($("newsList"), 8); }
}
function newsItem(i) {
  const href = /^https:\/\//.test(i.link) ? i.link : "#";
  return `<a class="news" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${readAttr(i.title, i.source)}>
    <div class="meta">${i.region ? `<span class="reg">${esc(i.region)}</span><span>·</span>` : ""}<span>${esc(i.source)}</span><span>·</span><span>${i.published ? ago(i.published) : ""}</span></div>
    <h3>${esc(i.title)}</h3>${(i.tickers || []).map(t => `<span class="tag">${esc(t)}</span>`).join("")}</a>`;
}
async function refreshCalendar() {
  try { const first = !E.calendar; E.calendar = await getJSON("/api/calendar"); refetchIfStale(E.calendar, "cal", refreshCalendar); renderCalendar(); if (first) riseChildren($("cal"), 10); } catch {}
}
async function refreshNews() {
  try { const first = !E.news; E.news = await getJSON("/api/news"); refetchIfStale(E.news, "news", refreshNews); renderNews(first); $("newsUpdated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"}); } catch {}
}

// ---------- wiring
initHeader();
initAdd();
$("wRows").addEventListener("click", e => {
  const x = e.target.closest(".w-x");
  if (x) { e.stopPropagation(); removeSymbol(x.dataset.x).catch(err => alert("Couldn't remove: " + err.message)); return; }
  const r = e.target.closest(".w-row"); if (!r) return;
  E.selected = r.dataset.s; localStorage.setItem("eqSel", E.selected);
  E.rangeChange = null; renderWatch(); loadChart();
});
$("wRows").addEventListener("dblclick", e => { const r = e.target.closest(".w-row"); if (r && !e.target.closest(".w-x")) location.href = quoteUrl(r.dataset.s); });
$("wReset").onclick = async () => {
  if (!confirm("Reset the watchlist to your holdings?")) return;
  const d = await (await fetch("/api/watchlist", {method: "DELETE"})).json();
  E.items = d.items; E.custom = d.custom; renderWatch("rise"); loadChart();
};
segment("wSort", "s", v => { E.sort = v; renderWatch("swap"); });
segment("ranges", "r", v => { E.range = v; loadChart(); });
calRegionChips($("ctry"), () => { renderCalendar(); riseChildren($("cal"), 10); });
let resizeT;
window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => loadChart(false), 150); });

marketStatus(); loadWatch(true); refreshCalendar(); refreshNews();
setInterval(() => { if (marketStatus()) loadWatch(); }, 15000);   // live-ish prices while open
setInterval(() => loadWatch(), 5 * 60000);
setInterval(refreshNews, 5 * 60000);
setInterval(refreshCalendar, 30 * 60000);
setInterval(renderCalendar, 30000);                                // countdown

// ---------- Equities sub-views (Watchlist & News vs Heatmap & Movers vs Superinvestors)
const EQ_VIEWS = {  // view -> [page title, heading, address]
  watchlist: ["Equities", "Watchlist", "/equities.html"],
  market: ["Market Heatmap & Movers · Equities", "Market heatmap & movers", "/equities.html?view=market"],
  earnings: ["Earnings · Equities", "Earnings", "/equities.html?view=earnings"],
  superinvestors: ["Superinvestors (13F) · Equities", "Superinvestors (13F)", "/equities.html?view=superinvestors"],
};
function _eqViewFromUrl() {
  const v = new URLSearchParams(location.search).get("view");
  return EQ_VIEWS[v] ? v : "watchlist";
}
let EQ_VIEW = _eqViewFromUrl();
function applyEqView(view, push = false) {
  EQ_VIEW = EQ_VIEWS[view] ? view : "watchlist";
  const [title, heading, url] = EQ_VIEWS[EQ_VIEW];
  if ($("eqTitle")) $("eqTitle").textContent = heading;
  document.title = title;
  $("eqWatchView") && ($("eqWatchView").hidden = EQ_VIEW !== "watchlist");
  $("eqMarketView") && ($("eqMarketView").hidden = EQ_VIEW !== "market");
  $("eqEarnView") && ($("eqEarnView").hidden = EQ_VIEW !== "earnings");
  $("eq13fView") && ($("eq13fView").hidden = EQ_VIEW !== "superinvestors");
  document.querySelectorAll("#eqSubnav a[data-view]").forEach(a => a.classList.toggle("on", a.dataset.view === EQ_VIEW));
  if (push) history.pushState({view: EQ_VIEW}, "", url);
  window.syncNav?.();
  if (EQ_VIEW === "superinvestors") window.init13fView?.();
  if (EQ_VIEW === "earnings") window.initEarnView?.();
  requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
}
window.onSubViewChange = v => applyEqView(v, true);
document.querySelectorAll("#eqSubnav a[data-view]").forEach(a => a.addEventListener("click", e => {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
  e.preventDefault();
  applyEqView(a.dataset.view, true);
}));
window.addEventListener("popstate", () => applyEqView(_eqViewFromUrl(), false));
applyEqView(EQ_VIEW, false);
