import {drawChart} from "/lib/charts.js";
import {$, PRIVATE, RANGE_LABEL, cls, esc, getJSON, logoImg, marketOpen, money, num, onPrivacy, pct, qty, quoteUrl, signed} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {REDUCED, replay, riseChildren, setPill, tweenNumber} from "/lib/motion.js";

// Portfolio page: holdings and portfolio indicators (performance vs benchmarks, risk, exposure, concentration,
// today's contributors). Helpers, header, privacy, the top bar and charts live in common.js.
export const S = {account: "All", metric: "day", range: localStorage.getItem("pfRange") || "1Y", portfolio: null, hist: null, prevPx: {}};
const TYPE_COLORS = {"Equity ETF": "#0a84ff", "High yield": "#5e5ce6", "Stocks": "#30d158", "Gold": "#d4a72c"};
const CCY_COLORS = {CAD: "#ff453a", USD: "#0a84ff"};
const ACCT_COLORS = ["#30d158", "#ff9f0a", "#64d2ff", "#bf5af2"];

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
function pxFlash(key, v) {
  const before = S.prevPx[key]; S.prevPx[key] = v;
  return before == null || v == null || before === v || REDUCED ? "" : v > before ? "flash-up" : "flash-down";
}

// ---------- holdings
function visibleHoldings() {
  const rows = S.portfolio.holdings.filter(h => S.account === "All" || h.account === S.account);
  const merged = {};
  for (const h of rows) {  // combine the same ticker across accounts
    const m = merged[h.ticker] ??= {...h, quantity: 0, cost: 0, value: 0, valueCad: 0, dayChange: 0, accounts: [], byAccount: {}};
    m.quantity += h.quantity; m.cost += h.cost; m.accounts.push(h.account);
    if (h.value != null) { m.value += h.value; m.valueCad += h.valueCad; m.dayChange += h.dayChange; m.byAccount[h.account] = (m.byAccount[h.account] || 0) + h.valueCad; }
    else m.error = h.error;
  }
  const list = Object.values(merged).map(m => ({...m,
    gain: m.value - m.cost, gainPct: m.cost ? (m.value / m.cost - 1) * 100 : null,
    gainCad: (m.value - m.cost) * m.fx, dayCad: m.dayChange * m.fx}));
  const total = list.reduce((a, m) => a + (m.valueCad || 0), 0);
  list.forEach(m => m.weight = total ? m.valueCad / total * 100 : 0);
  return {list: list.sort((a, b) => b.valueCad - a.valueCad), total};
}

function renderPortfolio(anim) {
  if (!S.portfolio) return;
  if (anim === "rise") S.prevPx = {};
  const {list, total} = visibleHoldings();
  const day = list.reduce((a, m) => a + (m.dayCad || 0), 0);
  const gain = list.reduce((a, m) => a + (m.gainCad || 0), 0);
  const cost = list.reduce((a, m) => a + m.cost * m.fx, 0);
  $("heroLabel").textContent = S.account === "All" ? "Total portfolio value" : S.account + " account value";
  tweenNumber($("total"), total, money, $("total")._val == null ? 1100 : 600, $("total")._val ?? (REDUCED ? null : 0));
  $("dayTotal").textContent = PRIVATE ? pct(total - day ? day / (total - day) * 100 : 0) : `${signed(day)} (${pct(total - day ? day / (total - day) * 100 : 0)})`;
  $("dayTotal").className = cls(day);
  $("gainTotal").textContent = PRIVATE ? pct(cost ? gain / cost * 100 : 0) : `${signed(gain)} (${pct(cost ? gain / cost * 100 : 0)})`;
  $("gainTotal").className = cls(gain);
  $("fxNote").textContent = S.portfolio.usdcad ? `USD/CAD ${num(S.portfolio.usdcad, 4)}` : "";

  const byType = {};
  list.forEach(m => byType[m.type] = (byType[m.type] || 0) + m.valueCad);
  $("alloc").innerHTML = Object.entries(byType).map(([t, v]) => `<div style="flex:${v};background:${TYPE_COLORS[t] || "#888"}"></div>`).join("");
  $("legend").innerHTML = Object.entries(byType).map(([t, v]) =>
    `<span><i style="background:${TYPE_COLORS[t] || "#888"}"></i>${esc(t)} ${num(v / total * 100, 1)}%</span>`).join("");
  if (anim === "rise") replay($("alloc"), "grow");

  $("rows").innerHTML = list.map(m => {
    const val = S.metric === "day" ? [m.dayPct, pct(m.dayPct)] : S.metric === "gain" ? [m.gainPct, pct(m.gainPct)] : [null, num(m.weight, 1) + "%"];
    const q = m.ticker === "GOLD" ? num(m.quantity, 4) + " oz" : num(m.quantity, m.quantity % 1 ? 4 : 0) + " shares";
    const qSym = m.symbol === "GOLD" ? "GC=F" : m.symbol;
    return `<a class="row" href="${quoteUrl(qSym)}" title="Open ${esc(m.ticker)}">
      <div class="logo" style="background:${esc(m.color)}">${esc(m.logo)}${logoImg(qSym, 36, "fill")}</div>
      <div><div class="t">${esc(m.ticker)}</div><div class="s">${qty(q)}${m.accounts.length > 1 ? " · " + m.accounts.length + " accounts" : ""}</div></div>
      <div class="r"><div class="val ${pxFlash("row:" + m.ticker, m.valueCad)}">${m.error ? "—" : money(m.valueCad)}</div><span class="pill ${cls(val[0])}">${m.error ? "no quote" : val[1]}</span></div></a>`;
  }).join("");
  if (anim === "rise") riseChildren($("rows"));
  if (anim === "swap") replay($("rows"), "swap");
  renderIndicators(list, total, anim === "rise");
}

// ---------- snapshot indicators: exposure, concentration, contributors
function bar(parts, anim) {  // parts: [[label, value, color]]
  const tot = parts.reduce((a, p) => a + p[1], 0) || 1;
  return `<div class="ex-bar ${anim ? "grow" : ""}">${parts.map(([, v, c]) => `<div style="flex:${v};background:${c}"></div>`).join("")}</div>
    <div class="ex-lg">${parts.map(([l, v, c]) => `<span><i style="background:${c}"></i>${esc(l)} ${num(v / tot * 100, 1)}%</span>`).join("")}</div>`;
}
export const tile = (label, value, note = "", tone = "") => `<div class="pf-t"><span>${esc(label)}</span><b class="${tone}">${value}</b>${note ? `<small>${note}</small>` : ""}</div>`;

function renderIndicators(list, total, anim) {
  const live = list.filter(m => !m.error && m.valueCad);
  // exposure: asset type, currency (gold and holdings marked exposure: "USD" count as USD), account
  const sum = f => { const o = {}; live.forEach(m => f(m, o)); return o; };
  const byType = sum((m, o) => o[m.type] = (o[m.type] || 0) + m.valueCad);
  const byCcy = sum((m, o) => { const c = m.exposure || (m.ticker === "GOLD" ? "USD" : m.currency); o[c] = (o[c] || 0) + m.valueCad; });
  const byAcct = sum((m, o) => Object.entries(m.byAccount).forEach(([a, v]) => o[a] = (o[a] || 0) + v));
  $("expo").innerHTML = `<div class="ex-h">Asset type</div>${bar(Object.entries(byType).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v, TYPE_COLORS[k] || "#888"]), anim)}
    <div class="ex-h">Currency (gold and unhedged US funds count as USD)</div>${bar(Object.entries(byCcy).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, v, CCY_COLORS[k] || "#888"]), anim)}
    ${S.account === "All" ? `<div class="ex-h">Account</div>${bar(Object.entries(byAcct).sort((a, b) => b[1] - a[1]).map(([k, v], i) => [k, v, ACCT_COLORS[i % 4]]), anim)}` : ""}`;

  // concentration
  const w = live.map(m => m.weight / 100).sort((a, b) => b - a);
  const hhi = w.reduce((a, x) => a + x * x, 0), top = live[0];
  const usd = (byCcy.USD || 0) / (total || 1) * 100;
  const cost = live.reduce((a, m) => a + m.cost * m.fx, 0), gain = live.reduce((a, m) => a + m.gainCad, 0);
  $("conc").innerHTML = [
    tile("Positions", String(live.length), `${new Set(live.flatMap(m => m.accounts)).size} account(s)`),
    tile("Largest position", top ? `${num(top.weight, 1)}%` : "—", top ? esc(top.ticker) : ""),
    tile("Top 3 weight", `${num(w.slice(0, 3).reduce((a, x) => a + x, 0) * 100, 1)}%`),
    tile("Effective holdings", hhi ? num(1 / hhi, 1) : "—", "1 ÷ sum of squared weights: how many equal positions it behaves like"),
    tile("USD exposure", `${num(usd, 1)}%`, "Moves with USD/CAD"),
    tile("Unrealized gain", PRIVATE ? pct(cost ? gain / cost * 100 : 0) : signed(gain), PRIVATE ? "" : `${pct(cost ? gain / cost * 100 : 0)} on ${money(cost)} cost`, cls(gain)),
  ].join("");

  // today's contributors (CAD)
  const ctb = live.map(m => ({t: m.ticker, v: m.dayCad, p: m.dayPct})).sort((a, b) => b.v - a.v);
  const mx = Math.max(...ctb.map(c => Math.abs(c.v)), 1e-9);
  $("contrib").innerHTML = ctb.map((c, i) => {
    const wd = Math.abs(c.v) / mx * 50;
    return `<div class="ctb" style="--i:${i}"><b>${esc(c.t)}</b>
      <span class="mv-track"><em class="${c.v >= 0 ? "up" : "down"} ${anim && !REDUCED ? "grow" : ""}" style="${c.v >= 0 ? "left:50%" : `left:${50 - wd}%`};width:${wd}%"></em></span>
      <span class="num ${cls(c.v)}">${PRIVATE ? pct(c.p) : signed(c.v)}</span></div>`;
  }).join("") || `<div class="empty">No prices yet.</div>`;
}

// ---------- performance + risk (True Wealthsimple TWR / Value vs Deposits, or backtested current holdings)
let histToken = 0;
let wsConnected = false;
S.pMode = localStorage.getItem("pfMode") || "twr";

async function loadHistory(animate = true) {
  const token = ++histToken, range = S.range, account = S.account;
  window.loadRiskLab?.(range, account);  // pfrisk.js: same window and account as this card
  const useWs = wsConnected && S.pMode !== "backtest";
  try {
    let d;
    if (useWs) {
      try {
        d = await getJSON(`/api/wealthsimple/history?range=${range}&account=${encodeURIComponent(account)}&mode=${S.pMode}`);
      } catch {
        d = await getJSON(`/api/portfolio/history?range=${range}&account=${encodeURIComponent(account)}`);
      }
    } else {
      d = await getJSON(`/api/portfolio/history?range=${range}&account=${encodeURIComponent(account)}`);
    }
    if (token !== histToken) return;
    S.hist = d;
    drawPerf(animate);
    const st = d.stats, spx = st.benchmarks["^GSPC"], tsx = st.benchmarks["^GSPTSE"], lab = RANGE_LABEL[range] || range.replace("Y", " years");
    const isWsEq = d.source === "wealthsimple" && d.mode === "equity";
    const isWsTwr = d.source === "wealthsimple" && d.mode === "twr";
    if ($("pSub")) {
      $("pSub").textContent = isWsEq
        ? "Actual Wealthsimple account equity vs cumulative net deposits (CAD)"
        : isWsTwr
          ? "True Wealthsimple Time-Weighted Return (TWR) vs S&P 500 and S&P/TSX"
          : "Your current holdings backtested vs the S&P 500 and S&P/TSX";
    }
    if (isWsEq) {
      $("pRet").textContent = PRIVATE ? pct(st.return) : signed(st.dollarGain || 0);
      $("pRet").className = "price " + cls(st.dollarGain || 0);
      setPill($("pVs"), PRIVATE ? `TWR ${pct(st.return)} · ${lab}` : `Net deposits ${money(st.netDeposits || 0)} · TWR ${pct(st.return)}`, cls(st.dollarGain || 0));
    } else {
      $("pRet").textContent = pct(st.return);
      $("pRet").className = "price " + cls(st.return);
      const diff = st.return - spx.return;
      setPill($("pVs"), `${diff >= 0 ? "+" : "−"}${num(Math.abs(diff), 1)} pts vs S&P 500 · ${lab}`, cls(diff));
    }
    $("pNote").textContent = d.note;
    $("riskWin").textContent = `Over ${lab.replace(/^past /, "the past ")} · ${st.days} trading days`;
    const f = x => x == null ? "—" : num(x, 2);
    $("risk").innerHTML = [
      tile("Volatility (annualized)", `${num(st.vol, 1)}%`, `S&P 500 ${num(spx.vol, 1)}% · TSX ${num(tsx.vol, 1)}%`),
      tile("Max drawdown", `${num(st.maxDrawdown, 1)}%`, `Now ${num(st.drawdownNow, 1)}% from the peak`, "down"),
      tile("Beta vs S&P 500", f(spx.beta), `Correlation ${f(spx.corr)}`),
      tile("Beta vs S&P/TSX", f(tsx.beta), `Correlation ${f(tsx.corr)}`),
      tile("Best day", pct(st.bestDay.pct), esc(st.bestDay.date), "up"),
      tile("Worst day", pct(st.worstDay.pct), esc(st.worstDay.date), "down"),
      tile("S&P 500 return", pct(spx.return), "USD, price only", cls(spx.return)),
      tile("S&P/TSX return", pct(tsx.return), "Price only", cls(tsx.return)),
    ].join("");
    if (animate) riseChildren($("risk"));
  } catch {
    $("pNote").textContent = "Couldn't load price history right now.";
  }
}
function drawPerf(animate) {
  const d = S.hist; if (!d || !d.points?.length) return;
  const lg = $("pLegend");
  if (d.source === "wealthsimple" && d.mode === "equity") {
    if (lg) lg.innerHTML = `<span><i style="background:var(--accent)"></i>Account value (CAD)</span><span><i style="background:#8e8e93"></i>Net deposits</span>`;
    const k = PRIVATE ? 100 / Math.max(d.points[0].c, 1) : 1;
    const pts = d.points.map(p => ({t: p.t, c: p.c * k}));
    drawChart($("pChart"), $("pTip"), pts, {height: 320, animate, name: PRIVATE ? "Account value (indexed)" : "Account value (CAD)", title: "Wealthsimple account equity vs net deposits", decimals: PRIVATE ? 1 : 0, color: "#5b8ec9",
      lines: [{name: PRIVATE ? "Net deposits (indexed)" : "Net deposits (CAD)", values: d.points.map(p => (p.dep || 0) * k), color: "#8e8e93", animate}]});
    return;
  }
  const isTwr = d.source === "wealthsimple";
  if (lg) lg.innerHTML = `<span><i style="background:var(--accent)"></i>${isTwr ? "True TWR (growth of 100)" : "Your holdings"}</span><span><i style="background:#ff9f0a"></i>S&amp;P 500</span><span><i style="background:#ff453a"></i>S&amp;P/TSX</span>`;
  // hide-$ mode or TWR shows growth of 100 instead of dollar values
  const k = (PRIVATE || isTwr) ? 100 / Math.max(d.points[0].c, 1e-6) : 1;
  const pts = d.points.map(p => ({t: p.t, c: p.c * k}));
  drawChart($("pChart"), $("pTip"), pts, {height: 320, animate, name: isTwr ? "True TWR (100 = start)" : (PRIVATE ? "Portfolio (growth of 100)" : "Portfolio (CAD)"), title: "Portfolio vs benchmarks", decimals: (PRIVATE || isTwr) ? 1 : 0, color: "#5b8ec9",
    lines: [{name: "S&P 500", values: d.points.map(p => p["^GSPC"] * k), color: "#ff9f0a", animate}, {name: "S&P/TSX", values: d.points.map(p => p["^GSPTSE"] * k), color: "#ff453a", animate}]});
}

// ---------- loading + polling
async function refreshPortfolio() {
  try {
    const first = !S.portfolio;
    S.portfolio = await getJSON("/api/portfolio");
    if (first) { buildAccounts(); resetSimFromPortfolio(); }
    renderPortfolio(first ? "rise" : undefined);
    $("updated").textContent = "Updated " + new Date(S.portfolio.asOf).toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit", second: "2-digit"});
  } catch { $("updated").textContent = "Price update failed — retrying"; }
}

initHeader();
onPrivacy(() => { renderPortfolio(); drawPerf(false); });
// account switcher, built from the accounts in holdings.json (hidden when there's only one)
function buildAccounts() {
  const el = $("accounts"), accts = [...new Set(S.portfolio.holdings.map(h => h.account))];
  el.hidden = accts.length < 2;
  if (el.hidden) return;
  el.innerHTML = [["All", "All accounts"], ...accts.map(a => [a, a])].map(([v, t]) => `<button class="${v === "All" ? "on" : ""}" data-a="${esc(v)}">${esc(t)}</button>`).join("");
  if (el._ind) el.prepend(el._ind);  // keep the sliding highlight
  segment("accounts", "a", v => { S.account = v; renderPortfolio("rise"); loadHistory(); });
}
segment("metric", "m", v => { S.metric = v; renderPortfolio("swap"); });
document.querySelectorAll("#pRanges button").forEach(b => b.classList.toggle("on", b.dataset.r === S.range));
segment("pRanges", "r", v => { S.range = v; localStorage.setItem("pfRange", v); loadHistory(); });
let resizeT;
window.addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => drawPerf(false), 150); });

marketStatus(); refreshPortfolio(); loadHistory();
let lastPfPoll = Date.now();
setInterval(() => { if (document.visibilityState === "visible" && marketStatus()) { lastPfPoll = Date.now(); refreshPortfolio(); } }, 15000);
setInterval(() => { if (document.visibilityState === "visible") { lastPfPoll = Date.now(); refreshPortfolio(); } }, 5 * 60000);
setInterval(() => { if (document.visibilityState === "visible") loadHistory(false); }, 30 * 60000);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && Date.now() - lastPfPoll > 30000) {
    lastPfPoll = Date.now(); refreshPortfolio();
  }
});

// ---------- Attribution, Dividends & Lots
let ATTR = null;
async function loadAttribution() {
  try {
    ATTR = await getJSON(`/api/portfolio/attribution?account=${encodeURIComponent(S.account)}`);
    renderAttribution();
  } catch {
    $("attrTable").innerHTML = `<div class="empty">Couldn't load attribution right now.</div>`;
  }
}

function renderAttribution() {
  if (!ATTR) return;
  const t = ATTR.totals;
  $("attrTiles").innerHTML = [
    tile("Price P&L", PRIVATE ? "—" : signed(t.priceGainCad), "Underlying asset return", cls(t.priceGainCad)),
    tile("FX P&L (USD/CAD)", PRIVATE ? "—" : signed(t.fxGainCad), `USD/CAD ${num(ATTR.usdcad, 4)}`, cls(t.fxGainCad)),
    tile("Dividends received", PRIVATE ? "—" : signed(t.dividendCad), "Since purchase", t.dividendCad > 0 ? "up" : ""),
    tile("Annual income (TTM)", PRIVATE ? `${num(t.portfolioYield, 2)}%` : money(t.annualDividendCad), `Yield ${num(t.portfolioYield, 2)}%`),
    tile("Realized P&L", PRIVATE ? "—" : signed(t.realizedGainCad), "From sell lots", cls(t.realizedGainCad)),
    tile("Total return", PRIVATE ? "—" : signed(t.totalReturnCad), "Price + FX + Div + Realized", cls(t.totalReturnCad)),
  ].join("");

  const rows = ATTR.holdings;
  if (!rows.length) { $("attrTable").innerHTML = `<div class="empty">No holdings.</div>`; return; }
  $("attrTable").innerHTML = `<table class="pf-tbl">
    <thead><tr><th>Ticker</th><th>Qty</th><th>Avg cost</th><th>Price P&amp;L</th><th>FX P&amp;L</th><th>Dividends</th><th>Yield</th><th>Total return</th><th>Lots</th></tr></thead>
    <tbody>${rows.map(r => {
      const nLots = (r.lots || []).length;
      return `<tr>
        <td><a href="${quoteUrl(r.symbol === "GOLD" ? "GC=F" : r.symbol)}"><b>${esc(r.ticker)}</b></a> <span class="muted">${esc(r.exposure)}</span></td>
        <td>${qty(num(r.quantity, r.quantity % 1 ? 4 : 0))}</td>
        <td>${money(r.avgCost)}</td>
        <td class="${cls(r.priceGainCad)}">${PRIVATE ? "—" : signed(r.priceGainCad)}</td>
        <td class="${cls(r.fxGainCad)}">${PRIVATE ? "—" : signed(r.fxGainCad)}</td>
        <td class="${r.dividendCad > 0 ? "up" : ""}">${PRIVATE ? "—" : signed(r.dividendCad)}</td>
        <td>${num(r.dividendYield, 2)}%</td>
        <td class="${cls(r.totalReturnCad)}">${PRIVATE ? pct(r.totalReturnPct) : `${signed(r.totalReturnCad)} (${pct(r.totalReturnPct)})`}</td>
        <td><button class="btn-xs lot-toggle" data-sym="${esc(r.symbol)}" data-acct="${esc(r.account)}">${nLots ? `${nLots} lot${nLots > 1 ? "s" : ""}` : "+ Lot"}</button></td>
      </tr>
      <tr class="lot-sub" id="lots-${esc(r.symbol)}-${esc(r.account)}" hidden><td colspan="9">${renderLotsSub(r)}</td></tr>`;
    }).join("")}</tbody></table>`;

  $("attrTable").querySelectorAll(".lot-toggle").forEach(b => b.addEventListener("click", () => {
    const sub = $(`lots-${b.dataset.sym}-${b.dataset.acct}`);
    if (sub) sub.hidden = !sub.hidden;
  }));
  $("attrTable").querySelectorAll(".lot-del").forEach(b => b.addEventListener("click", async () => {
    try {
      await fetch(`/api/portfolio/lots/${encodeURIComponent(b.dataset.sym)}/${encodeURIComponent(b.dataset.id)}?account=${encodeURIComponent(b.dataset.acct)}`, {method: "DELETE"});
      refreshPortfolio(); loadAttribution(); loadHistory(false);
    } catch {}
  }));
  $("attrTable").querySelectorAll(".lot-add-inline").forEach(b => b.addEventListener("click", () => openLotModal(b.dataset.sym, b.dataset.acct)));
}

function renderLotsSub(r) {
  const lots = r.lots || [];
  const tbl = lots.length ? `<table class="pf-subtbl"><thead><tr><th>Date</th><th>Type</th><th>Qty</th><th>Price</th><th>Fees</th><th></th></tr></thead><tbody>
    ${lots.map(l => `<tr><td>${esc(l.date)}</td><td>${esc((l.type || "buy").toUpperCase())}</td><td>${qty(num(l.quantity, 4))}</td><td>${money(l.price)}</td><td>${money(l.fees || 0)}</td>
      <td><button class="btn-xs edit-only lot-del" data-sym="${esc(r.symbol)}" data-acct="${esc(r.account)}" data-id="${esc(l.id)}">✕</button></td></tr>`).join("")}
  </tbody></table>` : `<span class="muted">Aggregate position (${qty(num(r.quantity, 4))} @ ${money(r.avgCost)}). Add a lot to track FIFO history.</span>`;
  return `<div class="lot-box">${tbl}<button class="btn-xs edit-only lot-add-inline" data-sym="${esc(r.symbol)}" data-acct="${esc(r.account)}">+ Add lot for ${esc(r.ticker)}</button></div>`;
}

function openLotModal(sym = "", acct = "Portfolio") {
  $("lotSym").value = sym;
  $("lotAcct").value = acct || "Portfolio";
  $("lotDate").value = new Date().toISOString().slice(0, 10);
  $("lotQty").value = "";
  $("lotPx").value = "";
  $("lotFees").value = "0";
  $("lotModal").hidden = false;
}
$("addLotBtn").onclick = () => openLotModal("", S.account === "All" ? "Portfolio" : S.account);
$("lotClose").onclick = () => { $("lotModal").hidden = true; };
$("lotModal").onclick = e => { if (e.target === $("lotModal")) $("lotModal").hidden = true; };
$("lotForm").onsubmit = async e => {
  e.preventDefault();
  const payload = {
    symbol: $("lotSym").value.trim().toUpperCase(),
    type: $("lotType").value,
    date: $("lotDate").value,
    quantity: parseFloat($("lotQty").value),
    price: parseFloat($("lotPx").value),
    fees: parseFloat($("lotFees").value) || 0,
    account: $("lotAcct").value.trim() || "Portfolio",
  };
  const res = await fetch("/api/portfolio/lots", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(payload)});
  if (!res.ok) { const err = await res.json().catch(() => ({})); alert(err.detail || "Could not save lot"); return; }
  $("lotModal").hidden = true;
  refreshPortfolio(); loadAttribution(); loadHistory(false);
};

// ---------- What-if & Rebalance Simulator
const SIM = {mode: "weight", items: [], result: null};
function resetSimFromPortfolio() {
  if (!S.portfolio) return;
  const {list} = visibleHoldings();
  SIM.items = list.map(m => ({
    symbol: m.symbol, ticker: m.ticker, quantity: +m.quantity.toFixed(4),
    targetWeight: +m.weight.toFixed(2), currency: m.currency, exposure: m.exposure, type: m.type,
  }));
  renderSimRows();
}

function renderSimRows() {
  const isW = SIM.mode === "weight";
  $("simRows").innerHTML = `<table class="pf-tbl">
    <thead><tr><th>Symbol</th><th>${isW ? "Target %" : "Shares"}</th><th>Sim value</th><th></th></tr></thead>
    <tbody>${SIM.items.map((it, idx) => {
      const simH = SIM.result?.holdings?.find(h => h.symbol === it.symbol);
      return `<tr>
        <td><b>${esc(it.ticker || it.symbol)}</b></td>
        <td><input class="in-xs sim-val" data-i="${idx}" type="number" step="any" min="0" value="${isW ? it.targetWeight : it.quantity}"></td>
        <td>${simH ? (PRIVATE ? `${num(simH.weight, 1)}%` : `${money(simH.valueCad)} (${num(simH.weight, 1)}%)`) : "—"}</td>
        <td><button class="btn-xs sim-rm" data-i="${idx}">✕</button></td>
      </tr>`;
    }).join("")}</tbody></table>
    ${isW ? `<div class="muted sim-sum">Total weight: <b>${num(SIM.items.reduce((a, x) => a + (+x.targetWeight || 0), 0), 1)}%</b> (normalized on simulate)</div>` : ""}`;

  $("simRows").querySelectorAll(".sim-val").forEach(inp => inp.addEventListener("input", () => {
    const it = SIM.items[+inp.dataset.i];
    if (isW) it.targetWeight = parseFloat(inp.value) || 0;
    else it.quantity = parseFloat(inp.value) || 0;
    const sumEl = $("simRows").querySelector(".sim-sum b");
    if (sumEl) sumEl.textContent = num(SIM.items.reduce((a, x) => a + (+x.targetWeight || 0), 0), 1) + "%";
  }));
  $("simRows").querySelectorAll(".sim-rm").forEach(b => b.addEventListener("click", () => {
    SIM.items.splice(+b.dataset.i, 1); renderSimRows();
  }));
}

async function runSimulation() {
  if (!SIM.items.length) return;
  $("simRunBtn").textContent = "Running…";
  try {
    const res = await fetch("/api/portfolio/simulate", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({items: SIM.items, mode: SIM.mode, range: S.range, account: S.account}),
    });
    if (!res.ok) { const e = await res.json().catch(() => ({})); alert(e.detail || "Simulation failed"); return; }
    SIM.result = await res.json();
    renderSimRows();
    renderSimResult();
  } finally { $("simRunBtn").textContent = "Simulate"; }
}

function renderSimResult() {
  const d = SIM.result; if (!d) return;
  const c = d.current, s = d.sim;
  const cmp = (label, cv, sv, fmt, inv = false) => {
    const diff = (sv != null && cv != null) ? sv - cv : null;
    const tone = diff == null || Math.abs(diff) < 1e-6 ? "" : ((inv ? diff < 0 : diff > 0) ? "up" : "down");
    return tile(label, `${fmt(sv)}`, `Current ${fmt(cv)}`, tone);
  };
  $("simTiles").innerHTML = [
    cmp("Return", c.return, s.return, pct),
    cmp("Volatility", c.vol, s.vol, x => num(x, 1) + "%", true),
    cmp("Max drawdown", c.maxDrawdown, s.maxDrawdown, x => num(x, 1) + "%", false),
    cmp("Beta vs S&P 500", c.betaSpx, s.betaSpx, x => x == null ? "—" : num(x, 2)),
    cmp("Effective holdings", c.effectiveHoldings, s.effectiveHoldings, x => num(x, 1)),
    cmp("USD exposure", c.usdPct, s.usdPct, x => num(x, 1) + "%"),
  ].join("");

  const k = PRIVATE && d.points.length ? 100 / d.points[0].cur : 1;
  const pts = d.points.map(p => ({t: p.t, c: p.cur * k}));
  drawChart($("simChart"), $("simTip"), pts, {
    height: 220, animate: true, name: PRIVATE ? "Current (100)" : "Current (CAD)",
    title: "Current vs Simulated", decimals: PRIVATE ? 1 : 0, color: "#0a84ff",
    lines: [{name: "Simulated", values: d.points.map(p => p.sim * k), color: "#bf5af2", animate: true}],
  });
}

segment("simMode", "m", m => { SIM.mode = m; renderSimRows(); });
$("simEqBtn").onclick = () => {
  if (!SIM.items.length) return;
  const w = +(100 / SIM.items.length).toFixed(2);
  SIM.mode = "weight";
  $("simMode").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.m === "weight"));
  SIM.items.forEach(it => it.targetWeight = w);
  renderSimRows();
  runSimulation();
};
$("simResetBtn").onclick = () => { resetSimFromPortfolio(); SIM.result = null; $("simTiles").innerHTML = ""; $("simChart").innerHTML = ""; };
$("simRunBtn").onclick = runSimulation;

// Symbol search for simulator
(() => {
  const inp = $("simSearch"), box = $("simSearchResults");
  let timer = null, tok = 0;
  inp.addEventListener("input", () => {
    clearTimeout(timer);
    const q = inp.value.trim();
    if (!q) { box.hidden = true; return; }
    timer = setTimeout(async () => {
      const t = ++tok;
      try {
        const d = await getJSON("/api/search?q=" + encodeURIComponent(q));
        if (t !== tok) return;
        box.hidden = false;
        box.innerHTML = d.results.slice(0, 6).map(r => `<button type="button" class="sr" data-sym="${esc(r.symbol)}" data-name="${esc(r.name)}">
          <span class="sr-sym">${esc(r.symbol)}</span><span class="sr-name">${esc(r.name)}</span></button>`).join("") || `<div class="sr-empty">No matches</div>`;
        box.querySelectorAll("button.sr").forEach(b => b.onclick = () => {
          const sym = b.dataset.sym;
          if (!SIM.items.some(x => x.symbol === sym)) {
            SIM.items.push({symbol: sym, ticker: sym.split(".")[0], quantity: 100, targetWeight: 10});
            renderSimRows();
          }
          inp.value = ""; box.hidden = true;
        });
      } catch { box.hidden = true; }
    }, 200);
  });
  document.addEventListener("click", e => { if (!e.target.closest(".pf-sim-add")) box.hidden = true; });
})();

onPrivacy(() => { renderAttribution(); renderSimRows(); if (SIM.result) renderSimResult(); });
loadAttribution();

// ---------- Wealthsimple local read-only sync
(function initWealthsimple() {
  const modal = $("wsModal"), form = $("wsForm"), tokForm = $("wsTokenForm"), connView = $("wsConnectedView");
  const tabs = $("wsTabs"), syncBtn = $("wsSyncBtn"), manageBtn = $("wsManageBtn"), metaEl = $("wsMeta");
  const msgEl = $("wsMsg"), tokMsgEl = $("wsTokMsg"), otpRow = $("wsOtpRow"), submitBtn = $("wsSubmitBtn"), tokSubmitBtn = $("wsTokSubmitBtn");
  if (!modal || !syncBtn) return;

  let WS_ST = {connected: false, hasBackup: false, accounts: []};
  let activeTab = "token";

  function setMsg(el, text, isErr = false) {
    if (!text) { el.hidden = true; el.textContent = ""; return; }
    el.hidden = false;
    el.className = "ws-msg" + (isErr ? " err" : "");
    el.textContent = text;
  }

  function showTab(tab) {
    activeTab = tab;
    tabs.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.tab === tab));
    tokForm.hidden = tab !== "token";
    form.hidden = tab !== "password";
    setMsg(msgEl, ""); setMsg(tokMsgEl, "");
  }
  tabs.onclick = e => { const b = e.target.closest("button[data-tab]"); if (b) showTab(b.dataset.tab); };

  function relTime(iso) {
    if (!iso) return "";
    const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (sec < 60) return "just now";
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`;
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`;
    return `${Math.floor(sec / 86400)}d ago`;
  }

  function renderStatus() {
    if (WS_ST.connected) {
      syncBtn.textContent = "Sync Wealthsimple";
      manageBtn.hidden = false;
      metaEl.hidden = false;
      const parts = [];
      if (WS_ST.lastSynced) parts.push("Synced " + relTime(WS_ST.lastSynced));
      if (WS_ST.holdingCount) parts.push(`${WS_ST.holdingCount} holdings`);
      if (WS_ST.accountCount) parts.push(`${WS_ST.accountCount} accts`);
      metaEl.textContent = parts.join(" · ");
    } else {
      syncBtn.textContent = "Connect Wealthsimple";
      manageBtn.hidden = !WS_ST.hasBackup;
      metaEl.hidden = true;
    }
  }

  async function refreshStatus() {
    try {
      WS_ST = await getJSON("/api/wealthsimple/status");
      const was = wsConnected;
      wsConnected = !!WS_ST.connected;
      const pm = $("pMode");
      if (pm) {
        pm.hidden = !wsConnected;
        pm.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.pm === S.pMode));
        if (wsConnected && !pm._wired) {
          pm._wired = true;
          segment("pMode", "pm", v => { S.pMode = v; localStorage.setItem("pfMode", v); loadHistory(); });
        }
      }
      renderStatus();
      if (wsConnected && !was) loadHistory(false);
    } catch {}
  }

  function reloadAllPortfolio() {
    S.account = "All";
    S.portfolio = null;
    refreshPortfolio();
    loadHistory();
    loadAttribution();
    refreshStatus();
  }

  function openModal(mode) {
    setMsg(msgEl, ""); setMsg(tokMsgEl, "");
    $("wsPass").value = "";
    $("wsOtp").value = "";
    $("wsTokenIn").value = "";
    otpRow.hidden = true;
    submitBtn.disabled = false;
    submitBtn.textContent = "Sign in & Sync";
    tokSubmitBtn.disabled = false;
    tokSubmitBtn.textContent = "Connect & Sync";
    if (mode === "manage" && WS_ST.connected) {
      $("wsModalTitle").textContent = "Wealthsimple Connection";
      connView.hidden = false;
      tabs.hidden = true;
      tokForm.hidden = true;
      form.hidden = true;
      $("wsRestoreBtn").hidden = !WS_ST.hasBackup;
      const accts = WS_ST.accounts || [];
      $("wsAcctsSummary").innerHTML = accts.length
        ? accts.map(a => `<div class="ws-acct-row"><b>${esc(a.name)}</b><span class="muted">${a.positions} positions${a.cash > 0 ? ` · Cash ${money(a.cash)}${a.currency ? " " + esc(a.currency) : ""}` : ""}</span></div>`).join("")
        : `<div class="muted">Connected (${WS_ST.holdingCount || 0} holdings synced).</div>`;
    } else {
      $("wsModalTitle").textContent = "Connect Wealthsimple";
      connView.hidden = true;
      tabs.hidden = false;
      showTab(activeTab);
    }
    modal.hidden = false;
    if (!tokForm.hidden) setTimeout(() => $("wsTokenIn").focus(), 40);
    else if (!form.hidden) setTimeout(() => $("wsEmail").focus(), 40);
  }

  async function runSync() {
    const prev = syncBtn.textContent;
    syncBtn.disabled = true;
    syncBtn.textContent = "Syncing…";
    try {
      const r = await fetch("/api/wealthsimple/sync", {method: "POST"});
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || "Sync failed");
      if (d.status === "login_required") {
        openModal("login");
        setMsg(activeTab === "token" ? tokMsgEl : msgEl, d.message || "Session expired — please reconnect.", true);
        return;
      }
      modal.hidden = true;
      reloadAllPortfolio();
    } catch (err) {
      openModal("login");
      setMsg(activeTab === "token" ? tokMsgEl : msgEl, err.message || "Sync failed", true);
    } finally {
      syncBtn.disabled = false;
      syncBtn.textContent = WS_ST.connected ? "Sync Wealthsimple" : prev;
    }
  }

  syncBtn.onclick = () => { if (WS_ST.connected) runSync(); else openModal("login"); };
  manageBtn.onclick = () => openModal(WS_ST.connected ? "manage" : "login");
  $("wsClose").onclick = $("wsCancelBtn").onclick = $("wsTokCancelBtn").onclick = () => { modal.hidden = true; };
  modal.onclick = e => { if (e.target === modal) modal.hidden = true; };
  $("wsModalSyncBtn").onclick = () => runSync();

  $("wsDisconnectBtn").onclick = async () => {
    const restore = WS_ST.hasBackup && confirm("Disconnect Wealthsimple and restore your previous model portfolio?");
    try {
      await fetch("/api/wealthsimple/disconnect", {
        method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({restoreBackup: !!restore}),
      });
      modal.hidden = true;
      if (restore) reloadAllPortfolio(); else refreshStatus();
    } catch (err) { setMsg(msgEl, err.message || "Disconnect failed", true); }
  };

  $("wsRestoreBtn").onclick = async () => {
    if (!confirm("Restore your original model portfolio (holdings.backup.json)?")) return;
    try {
      const r = await fetch("/api/wealthsimple/restore-backup", {method: "POST"});
      if (!r.ok) throw new Error((await r.json()).detail || "Restore failed");
      modal.hidden = true;
      reloadAllPortfolio();
    } catch (err) { setMsg(msgEl, err.message || "Restore failed", true); }
  };

  tokForm.onsubmit = async e => {
    e.preventDefault();
    setMsg(tokMsgEl, "");
    tokSubmitBtn.disabled = true;
    tokSubmitBtn.textContent = "Connecting & syncing…";
    try {
      const r = await fetch("/api/wealthsimple/token", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({token: $("wsTokenIn").value.trim()}),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || "Could not connect with token");
      modal.hidden = true;
      reloadAllPortfolio();
    } catch (err) {
      setMsg(tokMsgEl, err.message || "Connection failed", true);
    } finally {
      tokSubmitBtn.disabled = false;
      tokSubmitBtn.textContent = "Connect & Sync";
    }
  };

  form.onsubmit = async e => {
    e.preventDefault();
    setMsg(msgEl, "");
    submitBtn.disabled = true;
    submitBtn.textContent = "Signing in…";
    try {
      const r = await fetch("/api/wealthsimple/login", {
        method: "POST",
        headers: {"Content-Type": "application/json"},
        body: JSON.stringify({
          email: $("wsEmail").value.trim(),
          password: $("wsPass").value,
          otp: otpRow.hidden ? null : $("wsOtp").value.trim(),
        }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.detail || "Sign-in failed");
      if (d.status === "otp_required") {
        otpRow.hidden = false;
        setMsg(msgEl, d.message || "Enter your 6-digit 2FA code.");
        submitBtn.textContent = "Verify & Sync";
        setTimeout(() => $("wsOtp").focus(), 40);
        return;
      }
      modal.hidden = true;
      reloadAllPortfolio();
    } catch (err) {
      setMsg(msgEl, err.message || "Sign-in failed", true);
      submitBtn.textContent = otpRow.hidden ? "Sign in & Sync" : "Verify & Sync";
    } finally {
      submitBtn.disabled = false;
    }
  };

  refreshStatus();
})();
