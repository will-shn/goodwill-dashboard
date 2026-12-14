import {$, cls, compact, esc, fmtD, getJSON, logoImg, num, refetchIfStale} from "/lib/format.js";
import {mkRowClicks} from "/mkt.js";
import {drawIn} from "/lib/motion.js";

// Earnings hub (Equities page, ?view=earnings): the coming weeks' reports for your stocks, your watchlist and the
// large US and Canadian names, each with what the options market prices against how the stock usually moves, its beat
// record, its last 8 reactions and post-earnings drift; then the results of the last 10 days. Data: /api/earnings-hub.
(() => {
  const S = {data: null, who: localStorage.getItem("eh:who") || "all", days: +(localStorage.getItem("eh:days") || 42),
             rwho: localStorage.getItem("eh:rwho") || "all", inited: false};
  const WHEN = {bmo: "Before open", amc: "After close", dmh: "During the session"};
  const DOW = d => new Date(d + "T12:00:00Z").toLocaleDateString("en-CA", {weekday: "short", month: "short", day: "numeric", timeZone: "UTC"});
  const sgn = (x, d = 1) => x == null ? "—" : Math.abs(x) < 0.5 * 10 ** -d ? num(0, d) + "%" : (x >= 0 ? "+" : "−") + num(Math.abs(x), d) + "%";
  const pm = (x, d = 1) => x == null ? "—" : "±" + num(x, d) + "%";
  const yours = r => r.held || r.mine;

  function weekLabel(iso) {  // "This week" / "Next week" / "Week of Jan 11"
    const d = new Date(iso + "T12:00:00Z"), now = new Date();
    const monday = x => { const t = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth(), x.getUTCDate())); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t; };
    const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12));
    const wk = Math.round((monday(d) - monday(today)) / (7 * 864e5));
    if (wk <= 0) return "This week";
    if (wk === 1) return "Next week";
    return "Week of " + monday(d).toLocaleDateString("en-CA", {month: "short", day: "numeric", timeZone: "UTC"});
  }

  // last 8 reactions, oldest on the left: a bar per report, up/down coloured, outlined when the company missed
  function bars(hist) {
    const h = (hist || []).filter(x => x.move != null).slice(0, 8).reverse();
    if (!h.length) return `<span class="muted">—</span>`;
    const W = 8 * 11, H = 26, max = Math.max(4, ...h.map(x => Math.abs(x.move)));
    return `<svg class="eh-bars" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Last ${h.length} earnings reactions">
      <line x1="0" x2="${W}" y1="${H / 2}" y2="${H / 2}" class="eh-zero"/>
      ${h.map((x, i) => {
        const len = Math.max(1.5, Math.abs(x.move) / max * (H / 2 - 1)), y = x.move >= 0 ? H / 2 - len : H / 2;
        const tip = `${fmtD(x.date)}: ${sgn(x.move)} the next session` + (x.act != null ? ` · EPS ${num(x.act)}${x.est != null ? ` vs ${num(x.est)} est.` : ""}` : "")
          + (x.beat === false ? " (missed)" : x.beat ? " (beat)" : "");
        return `<rect x="${i * 11 + 1.5}" y="${y}" width="8" height="${len}" rx="1.5" class="${x.move >= 0 ? "up" : "down"}${x.beat === false ? " miss" : ""}"><title>${esc(tip)}</title></rect>`;
      }).join("")}</svg>`;
  }

  function beatCell(st, hist) {
    if (!st?.rated) return `<span class="muted">—</span>`;
    const dots = (hist || []).filter(x => x.beat != null).slice(0, 8).reverse()
      .map(x => `<i class="${x.beat ? "b" : "m"}" title="${esc(fmtD(x.date))}: ${x.beat ? "beat" : "missed"}${x.surprise != null ? ` by ${num(Math.abs(x.surprise), 1)}%` : ""}"></i>`).join("");
    return `<div class="eh-beat"><b>${st.beats}/${st.rated}</b><span class="eh-dots">${dots}</span></div>`
      + (st.avgSurprise != null ? `<div class="eh-sub">median surprise ${sgn(st.avgSurprise)}</div>` : "");
  }

  function impliedCell(r) {
    const im = r.implied;
    if (!im || im.pct == null) {
      const why = r.country === "CA" ? "No option chains for Canadian listings on Yahoo" : r.daysTo > 21 ? "Shown from three weeks before the report" : "No usable option quotes";
      return `<span class="muted" title="${why}">—</span>`;
    }
    const x = im.vsUsual, tag = x == null ? "" : x >= 1.25 ? `<span class="badge eh-hot">${num(x, 1)}× usual</span>` : x <= 0.8 ? `<span class="badge eh-cool">${num(x, 1)}× usual</span>` : `<span class="badge flat">${num(x, 1)}× usual</span>`;
    const how = im.method === "split"
      ? `Event-only move: the ${fmtD(im.expiry)} options' implied variance less the ${fmtD(im.preExpiry)} options' (no report in them), as an expected absolute move.`
      : `The ${fmtD(im.expiry)} at-the-money straddle ÷ price (the report is before the next expiry, ${im.daysAfter} day${im.daysAfter === 1 ? "" : "s"} after it).`;
    return `<div title="${esc(how)}"><b>${pm(im.pct)}</b> ${tag}</div><div class="eh-sub">to ${esc(fmtD(im.expiry).replace(/, \d{4}$/, ""))} expiry</div>`;
  }

  function row(r) {
    const badges = (r.held ? `<span class="pill acc">Held</span>` : "") + (!r.held && r.mine ? `<span class="pill acc eh-w">Watchlist</span>` : "");
    const st = r.stats || {};
    const when = r.when ? WHEN[r.when] : "Time not announced";
    const days = r.daysTo <= 0 ? (r.daysTo === 0 ? "today" : "yesterday") : r.daysTo === 1 ? "tomorrow" : `in ${r.daysTo} days`;
    const drift = st.avgDrift;
    return `<tr data-s="${esc(r.symbol)}" tabindex="0">
      <td><div class="eh-co">${logoImg(r.symbol, 22, "sm")}<div><div><b>${esc(r.symbol)}</b> ${badges}</div><span class="mk-sym">${esc(r.name)}</span></div></div></td>
      <td><div>${esc(DOW(r.date))}${r.estimated ? ` <span class="muted" title="Yahoo shows a date range: not confirmed">(est.)</span>` : ""}</div><div class="eh-sub">${esc(when)} · ${days}</div></td>
      <td class="num">${r.epsEst == null ? "—" : num(r.epsEst)}${r.revEst ? `<div class="eh-sub">rev. ${compact(r.revEst)}</div>` : ""}</td>
      <td>${beatCell(st, r.history)}</td>
      <td class="num" title="Average size of the next-session move after the last ${st.n || 0} reports (median ${pm(st.medAbsMove)})"><b>${pm(st.avgAbsMove)}</b>${st.upRate != null ? `<div class="eh-sub">up ${num(st.upRate, 0)}% of the time</div>` : ""}</td>
      <td class="num">${impliedCell(r)}</td>
      <td>${bars(r.history)}</td>
      <td class="num ${drift != null && Math.abs(drift) < 0.05 ? "flat" : cls(drift)}" title="After the reaction day, how far the stock kept going over the next 4 sessions, on average: + = the move continued, − = it partly reversed">${sgn(drift)}</td>
    </tr>`;
  }

  function renderSummary(list) {
    const two = list.filter(r => r.daysTo <= 14), mine = list.filter(yours);
    const priced = list.filter(r => r.implied?.pct != null);
    const big = priced.slice().sort((a, b) => b.implied.pct - a.implied.pct)[0];
    const rich = priced.filter(r => (r.implied.vsUsual || 0) >= 1.25);
    const nextMine = mine.find(r => r.daysTo >= 0);
    const tile = (k, v, s) => `<div class="card eh-tile"><div class="muted">${k}</div><div class="eh-big">${v}</div><div class="eh-sub">${s}</div></div>`;
    $("ehTiles").innerHTML =
      tile("Next two weeks", `${two.length} report${two.length === 1 ? "" : "s"}`, `${two.filter(yours).length} of yours (held or on your watchlist)`)
      + tile("Next of yours", nextMine ? `${esc(nextMine.symbol)}` : "None soon", nextMine ? `${esc(DOW(nextMine.date))} · ${esc(nextMine.when ? WHEN[nextMine.when].toLowerCase() : "time not announced")}` : `in the next ${S.data.window} days`)
      + tile("Biggest priced move", big ? `${esc(big.symbol)} ${pm(big.implied.pct)}` : "—", big ? `usual ${pm(big.stats?.avgAbsMove)} · ${esc(DOW(big.date))}` : "US names, from option prices")
      + tile("Priced above usual", priced.length ? `${rich.length} of ${priced.length}` : "—", rich.length ? rich.slice(0, 4).map(r => esc(r.symbol)).join(", ") : "options pricing a bigger move than the last 8 reports");
  }

  function renderUpcoming() {
    const all = S.data.upcoming || [];
    let list = all.filter(r => r.daysTo <= S.days);
    renderSummary(all);
    if (S.who === "mine") list = list.filter(yours);
    const body = $("ehRows");
    if (!list.length) {
      body.innerHTML = `<tr><td colspan="8"><div class="empty">${S.who === "mine" ? "None of your stocks or watchlist names report in this window." : "No reports in this window."}</div></td></tr>`;
      return;
    }
    let wk = "", html = "";
    for (const r of list) {
      const w = weekLabel(r.date);
      if (w !== wk) { wk = w; html += `<tr class="eh-wk"><td colspan="8">${esc(w)}</td></tr>`; }
      html += row(r);
    }
    body.innerHTML = html;
    body.querySelectorAll("tr[data-s]").forEach(tr => drawIn(tr.querySelector(".eh-bars"), "once:eh:" + tr.dataset.s));
  }

  function renderRecent() {
    let list = S.data.recent || [];
    if (S.rwho === "mine") list = list.filter(yours);
    $("ehRecent").innerHTML = list.length ? list.map(r => {
      const badge = r.held ? `<span class="pill acc">Held</span>` : r.mine ? `<span class="pill acc eh-w">Watchlist</span>` : "";
      const res = r.beat == null ? `<span class="muted">—</span>` : `<span class="badge ${r.beat ? "up" : "down"}">${r.beat ? "Beat" : "Missed"}</span>`;
      return `<tr data-s="${esc(r.symbol)}" tabindex="0">
        <td><div class="eh-co">${logoImg(r.symbol, 22, "sm")}<div><div><b>${esc(r.symbol)}</b> ${badge}</div><span class="mk-sym">${esc(r.name)}</span></div></div></td>
        <td>${esc(DOW(r.date))}<div class="eh-sub">${esc(r.when ? WHEN[r.when] : "—")}</div></td>
        <td class="num">${num(r.eps)}<div class="eh-sub">est. ${r.est == null ? "—" : num(r.est)}</div></td>
        <td>${res}${r.surprise != null ? ` <span class="${cls(r.surprise)}">${sgn(r.surprise)}</span>` : ""}</td>
        <td class="num ${cls(r.reaction)}" title="Close before the report to the close of the first session after it">${r.reaction == null ? `<span class="muted" title="The session after the report hasn't closed yet">pending</span>` : `<b>${sgn(r.reaction)}</b>`}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="5"><div class="empty">${S.rwho === "mine" ? "None of your stocks or watchlist names reported in the last 10 days." : "No results in the last 10 days."}</div></td></tr>`;
  }

  function render() {
    if (!S.data) return;
    renderUpcoming();
    renderRecent();
    $("ehAsOf").textContent = "Updated " + new Date(S.data.asOf).toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"})
      + (S.data.stale ? " · refreshing…" : "");
  }

  // .ics for your names' reports (all-day events), for a calendar app
  function exportIcs() {
    const list = (S.data?.upcoming || []).filter(yours);
    if (!list.length) return;
    const txt = v => String(v).replace(/[\\;,]/g, m => "\\" + m);  // RFC 5545 text escaping
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
    const ev = list.map(r => {
      const d = r.date.replace(/-/g, ""), next = new Date(r.date + "T12:00:00Z"); next.setUTCDate(next.getUTCDate() + 1);
      const what = `${r.symbol} earnings${r.when ? " (" + WHEN[r.when].toLowerCase() + ")" : ""}`;
      const desc = [`EPS estimate ${r.epsEst ?? "—"}`, r.stats?.avgAbsMove != null ? `usual move ±${r.stats.avgAbsMove}%` : "",
                    r.implied?.pct != null ? `options price ±${r.implied.pct}%` : ""].filter(Boolean).join(" · ");
      return ["BEGIN:VEVENT", `UID:${r.symbol}-${d}@goodwill`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${d}`,
              `DTEND;VALUE=DATE:${next.toISOString().slice(0, 10).replace(/-/g, "")}`, `SUMMARY:${txt(what)}`,
              `DESCRIPTION:${txt(desc)}`, "END:VEVENT"].join("\r\n");
    });
    const ics = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//GoodWill//Earnings//EN", ...ev, "END:VCALENDAR"].join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([ics], {type: "text/calendar"}));
    a.download = "earnings.ics"; a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  }

  async function load() {
    try {
      S.data = await getJSON("/api/earnings-hub");
      render();
      refetchIfStale(S.data, "earnhub", load, 8000);
    } catch (e) {
      $("ehRows").innerHTML = `<tr><td colspan="8"><div class="empty">Couldn't load the earnings calendar (${esc(String(e.message || e))}).</div></td></tr>`;
    }
  }

  function seg(id, attr, cur, set) {
    const el = $(id);
    el.querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset[attr] === String(cur)));
    el.onclick = e => {
      const b = e.target.closest("button"); if (!b) return;
      set(b.dataset[attr]);
      el.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      render();
    };
  }

  window.initEarnView = () => {
    if (S.inited) return;
    S.inited = true;
    seg("ehWho", "w", S.who, v => { S.who = v; localStorage.setItem("eh:who", v); });
    seg("ehWin", "d", S.days, v => { S.days = +v; localStorage.setItem("eh:days", v); });
    seg("ehRWho", "w", S.rwho, v => { S.rwho = v; localStorage.setItem("eh:rwho", v); });
    $("ehIcs").onclick = exportIcs;
    mkRowClicks($("ehTable")); mkRowClicks($("ehRecentT"));
    load();
  };
  // equities.js picks the view before this script has loaded: open it here when the page starts on it
  if (new URLSearchParams(location.search).get("view") === "earnings") window.initEarnView();
})();
