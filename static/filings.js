import {$, cls, compact, esc, getJSON, num, pct, quoteUrl, refetchIfStale} from "/lib/format.js";
import {openExternal} from "/lib/news.js";

// Stock-only Quote page panels:
//   1) Summary strip (#qEarnBar): Next earnings release countdown + consensus & one-click 10-K / 10-Q / 8-K downloads
//   2) Filings & Insiders tab (#pane-filings): Featured SEC reports, filterable EDGAR filings with local downloads, Form 4 insider activity
//   3) Peer Comps tab (#pane-comps): Industry trading multiples, peer median/mean implied share price, custom peer editor

export const FilingsPanel = (() => {
  let curSym = null, secData = null, secPromise = null, activeFilter = "all";
  let compsSym = null, compsData = null;

  const fmtDate = iso => {
    if (!iso) return "—";
    const d = new Date(iso + "T12:00:00Z");
    return isNaN(d) ? iso : d.toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"});
  };

  // Rendering the latest filings as PDFs runs a headless Edge for seconds per document, so it waits until you have
  // stayed on the quote 8 s: hopping through equities queued 4-5 renders for every page passed through. (A download
  // before then renders on demand.)
  const prewarmed = new Set();
  function prewarmPdfs(sym) {
    if (prewarmed.has(sym)) return;
    prewarmed.add(sym);
    setTimeout(() => fetch(`/api/sec/prewarm?symbol=${encodeURIComponent(sym)}`).catch(() => {}), 8000);
  }

  function wirePdfDownloads(root) {
    if (!root) return;
    root.querySelectorAll("a[download]").forEach(a => {
      if (a._pdfWired) return;
      a._pdfWired = true;
      a.addEventListener("click", async ev => {
        ev.preventDefault();
        if (a.dataset.busy) return;
        const origText = a.textContent;
        a.dataset.busy = "1";
        a.textContent = "Preparing PDF…";
        a.style.opacity = "0.7";
        try {
          const r = await fetch(a.href);
          if (!r.ok) throw new Error(r.status);
          const blob = await r.blob();
          const cd = r.headers.get("Content-Disposition") || "";
          const m = cd.match(/filename="([^"]+)"/i);
          const fname = m ? m[1] : (a.getAttribute("download") || "filing.pdf");
          const u = URL.createObjectURL(blob);
          const tmp = document.createElement("a");
          tmp.href = u; tmp.download = fname;
          document.body.appendChild(tmp); tmp.click(); tmp.remove();
          setTimeout(() => URL.revokeObjectURL(u), 2000);
        } catch {
          a.textContent = "Retry download";
          setTimeout(() => { a.textContent = origText; }, 2000);
          return;
        } finally {
          delete a.dataset.busy;
          a.style.opacity = "";
        }
        a.textContent = origText;
      });
    });
  }

  function fetchSec(sym) {
    if (curSym === sym && secPromise) return secPromise;
    curSym = sym; secData = null;
    secPromise = getJSON(`/api/sec/overview?symbol=${encodeURIComponent(sym)}`).then(d => {
      if (curSym === sym) {
        secData = d;
        refetchIfStale(d, "sec:" + sym, () => { secPromise = null; initSummary(sym); if (!$("pane-filings").hidden) showFilings(sym); });
      }
      return d;
    });
    return secPromise;
  }

  function earnCountdownPill(days) {
    if (days == null) return "";
    if (days === 0) return `<span class="pill up">Today</span>`;
    if (days === 1) return `<span class="pill up">Tomorrow</span>`;
    return `<span class="pill ${days <= 14 ? "up" : "flat"}">In ${days} days</span>`;
  }

  async function initSummary(sym) {
    const bar = $("qEarnBar");
    if (!bar) return;
    try {
      const d = await fetchSec(sym);
      if (curSym !== sym) return;
      const e = d.earnings || {}, lat = d.latest || {};
      const hasEarn = !!(e.nextDate || e.lastDate);
      const dlBtns = [
        lat.annual && [`⬇ ${lat.annual.form}`, lat.annual],
        lat.quarterly && [`⬇ ${lat.quarterly.form}`, lat.quarterly],
        (lat.earnings8k || lat.current) && [`⬇ ${(lat.earnings8k || lat.current).isEarningsRelease ? "Earnings 8-K" : (lat.earnings8k || lat.current).form}`, lat.earnings8k || lat.current],
        lat.proxy && ["⬇ Proxy (14A)", lat.proxy],
      ].filter(Boolean);

      if (!hasEarn && !dlBtns.length) { bar.hidden = true; return; }
      bar.hidden = false;

      const earnHtml = e.nextDate
        ? `<div class="qe-earn">
            <span class="qe-k">Next earnings</span>
            <b>${esc(fmtDate(e.nextDate))}${e.nextDateEnd ? " – " + esc(fmtDate(e.nextDateEnd)) : ""}</b>
            ${e.timing ? `<span class="muted">(${esc(e.timing)})</span>` : ""}
            ${earnCountdownPill(e.daysUntil)}
            ${e.epsAvg != null ? `<span class="muted">· EPS est. <b>$${num(e.epsAvg, 2)}</b></span>` : ""}
            ${e.revAvg != null ? `<span class="muted">· Rev est. <b>$${compact(e.revAvg)}</b></span>` : ""}
          </div>`
        : e.lastDate
          ? `<div class="qe-earn"><span class="qe-k">Last earnings</span><b>${esc(fmtDate(e.lastDate))}</b>
              ${e.lastActualEps != null ? `<span class="muted">· EPS <b>$${num(e.lastActualEps, 2)}</b>${e.lastEstimateEps != null ? ` vs $${num(e.lastEstimateEps, 2)}` : ""}</span>` : ""}
              ${e.lastSurprisePct != null ? `<span class="pill ${cls(e.lastSurprisePct)}">${pct(e.lastSurprisePct)}</span>` : ""}</div>`
          : `<div class="qe-earn"><span class="qe-k">SEC Filings</span><span class="muted">${esc(d.secEntity || d.name)}</span></div>`;

      const dlHtml = dlBtns.length
        ? `<div class="qe-dls">
            ${dlBtns.map(([lbl, f]) => `<a class="btn-xs qe-dl" href="${esc(f.downloadUrl)}" download="${esc(f.fileName)}" title="Download ${esc(f.form)} filed ${esc(f.filingDate)}">${esc(lbl)}</a>`).join("")}
            <a class="linkbtn" href="#filings">Filings &amp; Insiders ›</a>
          </div>`
        : `<div class="qe-dls"><a class="linkbtn" href="#filings">Earnings &amp; Filings ›</a></div>`;

      bar.innerHTML = earnHtml + dlHtml;
      wirePdfDownloads(bar);
      if (d.secAvailable) prewarmPdfs(sym);
    } catch {
      bar.hidden = true;
    }
  }

  async function showFilings(sym) {
    const box = $("filingsBody");
    if (!box) return;
    if (!secData || curSym !== sym) box.innerHTML = `<div class="card"><div class="empty">Loading SEC EDGAR filings &amp; Form 4 insider trades…</div></div>`;
    try {
      const d = await fetchSec(sym);
      if (curSym !== sym) return;
      renderFilingsPane(d);
    } catch (err) {
      box.innerHTML = `<div class="card error">Couldn't load SEC filings right now (${esc(err.message)}).</div>`;
    }
  }

  function renderFilingsPane(d) {
    const box = $("filingsBody");
    const e = d.earnings || {}, lat = d.latest || {}, ins = d.insiders || {trades: [], summary: null};

    // 1. Next Earnings card
    const earnCard = `<section class="card">
      <div class="card-h"><h2>Earnings release schedule &amp; consensus</h2>${e.daysUntil != null ? earnCountdownPill(e.daysUntil) : ""}</div>
      <div class="pf-tiles">
        <div class="pf-t"><span>Next report date</span><b>${e.nextDate ? esc(fmtDate(e.nextDate)) : "TBA"}</b><small>${esc([e.timing, e.nextDateEnd ? "Window to " + fmtDate(e.nextDateEnd) : ""].filter(Boolean).join(" · ") || "Estimated from Yahoo calendar")}</small></div>
        <div class="pf-t"><span>Consensus EPS</span><b>${e.epsAvg != null ? "$" + num(e.epsAvg, 2) : "—"}</b><small>${e.epsLow != null && e.epsHigh != null ? `Range $${num(e.epsLow, 2)} – $${num(e.epsHigh, 2)}` : ""}</small></div>
        <div class="pf-t"><span>Consensus revenue</span><b>${e.revAvg != null ? "$" + compact(e.revAvg) : "—"}</b><small>${e.revLow != null && e.revHigh != null ? `Range $${compact(e.revLow)} – $${compact(e.revHigh)}` : ""}</small></div>
        <div class="pf-t"><span>Last reported (${e.lastDate ? esc(fmtDate(e.lastDate)) : "—"})</span>
          <b class="${cls(e.lastSurprisePct)}">${e.lastActualEps != null ? "$" + num(e.lastActualEps, 2) : "—"}</b>
          <small>${e.lastSurprisePct != null ? `Surprise ${pct(e.lastSurprisePct)} vs $${num(e.lastEstimateEps, 2)}` : ""}</small></div>
      </div>
    </section>`;

    if (!d.secAvailable) {
      box.innerHTML = earnCard + `<section class="card" style="margin-top:16px"><div class="empty">${esc(d.secReason || "No SEC EDGAR filings available for this issuer.")}</div></section>`;
      return;
    }

    // 2. Ready-to-download Featured SEC Reports (10-K, 10-Q, Earnings 8-K, Proxy)
    const featSpecs = [
      ["Latest Annual Report", lat.annual, "Full audited 10-K / 20-F / 40-F annual filing"],
      ["Latest Quarterly Report", lat.quarterly, "Unaudited 10-Q quarterly financial statements"],
      ["Latest Earnings / 8-K Release", lat.earnings8k || lat.current, (lat.earnings8k ? "Item 2.02 Results of Operations" : "Current material event report")],
      ["Latest Proxy Statement", lat.proxy, "Executive compensation, board & shareholder proposals"],
    ].filter(([, f]) => f);

    const featHtml = `<section class="card" style="margin-top:16px">
      <div class="card-h">
        <div><h2>Ready-to-download SEC reports</h2><div class="muted">${esc(d.secEntity)} · CIK ${esc(d.cik)}</div></div>
        <a class="linkbtn" href="${esc(d.edgarPage)}" data-ext="${esc(d.edgarPage)}">EDGAR company page ↗</a>
      </div>
      <div class="sec-feat-grid">
        ${featSpecs.map(([title, f, sub]) => `<div class="sec-feat">
          <div class="sec-feat-top"><span class="badge flat">${esc(f.form)}</span><span class="muted">Filed ${esc(fmtDate(f.filingDate))}</span></div>
          <b>${esc(title)}</b>
          <small class="muted">${f.reportDate ? `Period end ${esc(fmtDate(f.reportDate))} · ` : ""}${esc(sub)}${f.sizeKb ? ` · ${num(f.sizeKb, 0)} KB` : ""}</small>
          <div class="sec-feat-acts">
            <a class="btn-sm primary" href="${esc(f.downloadUrl)}" download="${esc(f.fileName)}">⬇ ${esc(f.form)} PDF</a>
            <a class="btn-sm" href="${esc(f.secUrl)}" data-ext="${esc(f.secUrl)}">SEC.gov ↗</a>
            ${/^10-[KQ]$/.test(f.form) && (f === lat.annual || f === lat.quarterly) ? `<button class="btn-sm" data-chg="${esc(f.form)}" title="Compare with the previous ${esc(f.form)}: redline of Risk Factors and MD&amp;A, the quarter's numbers and an AI summary">What changed?</button>` : ""}
          </div>
        </div>`).join("")}
      </div>
    </section>`;

    // 3. Filterable All Filings table
    const cats = [["all", "All filings"], ["annual", "10-K / Annual"], ["quarterly", "10-Q / Quarterly"], ["current", "8-K / Releases"], ["proxy", "Proxy & 13D/G"], ["insider", "Form 4"]];
    const rows = (d.filings || []).filter(f => activeFilter === "all" || f.category === activeFilter);
    const tblHtml = `<section class="card" style="margin-top:16px">
      <div class="card-h">
        <h2>SEC EDGAR filings (${rows.length})</h2>
        <div class="chips small" id="secCatChips">${cats.map(([k, lbl]) => `<button data-cat="${k}" class="${activeFilter === k ? "on" : ""}">${lbl}</button>`).join("")}</div>
      </div>
      <div class="pf-tbl-wrap">
        <table class="pf-tbl">
          <thead><tr><th>Form</th><th>Filing date</th><th>Period end</th><th style="text-align:left">Details / Items</th><th>Size</th><th>Actions</th></tr></thead>
          <tbody>${rows.map(f => `<tr>
            <td><span class="badge ${f.isEarningsRelease ? "up" : "flat"}">${esc(f.form)}</span></td>
            <td>${esc(f.filingDate)}</td>
            <td>${esc(f.reportDate || "—")}</td>
            <td style="text-align:left;white-space:normal;max-width:420px">${esc(f.description)}${f.items?.length ? ` <span class="muted">· ${esc(f.items.join("; "))}</span>` : ""}</td>
            <td>${f.sizeKb ? num(f.sizeKb, 0) + " KB" : "—"}</td>
            <td>
              <a class="btn-xs primary" href="${esc(f.downloadUrl)}" download="${esc(f.fileName)}">⬇ ${f.fileName?.endsWith(".pdf") ? "PDF" : "Download"}</a>
              <a class="btn-xs" href="${esc(f.secUrl)}" data-ext="${esc(f.secUrl)}">View ↗</a>
            </td>
          </tr>`).join("") || `<tr><td colspan="6" class="empty">No filings in this category.</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;

    // 4. Form 4 Insider Activity
    const s = ins.summary;
    const sumHtml = s ? `<div class="pf-tiles" style="margin-bottom:12px">
      <div class="pf-t"><span>Open-market buys (180d)</span><b class="${s.buyCount > 0 ? "up" : ""}">${s.buyCount} trade${s.buyCount === 1 ? "" : "s"}</b><small>${s.buyValue ? "$" + compact(s.buyValue) : "$0"} · ${s.distinctBuyers} insider(s)</small></div>
      <div class="pf-t"><span>Cluster buying signal</span><b class="${s.clusterBuy ? "up" : ""}">${s.clusterBuy ? "Active (2+ buyers)" : "None"}</b><small>2+ distinct officers/directors buying</small></div>
      <div class="pf-t"><span>Open-market sales (180d)</span><b class="${s.sellCount > 0 ? "down" : ""}">${s.sellCount} trade${s.sellCount === 1 ? "" : "s"}</b><small>${s.sellValue ? "$" + compact(s.sellValue) : "$0"}</small></div>
    </div>` : "";

    const insHtml = `<section class="card" style="margin-top:16px">
      <div class="card-h"><div><h2>Insider transactions (Form 4)</h2><div class="muted">Parsed directly from recent SEC Form 4 XML ownership filings</div></div></div>
      ${sumHtml}
      <div class="pf-tbl-wrap">
        <table class="pf-tbl">
          <thead><tr><th>Trade date</th><th style="text-align:left">Insider &amp; role</th><th>Type</th><th>Shares</th><th>Price</th><th>Value</th><th>Post-trade sh.</th><th>Filing</th></tr></thead>
          <tbody>${(ins.trades || []).map(t => {
            const tone = t.code === "P" ? "up" : t.code === "S" ? "down" : "";
            return `<tr>
              <td>${esc(t.date)}</td>
              <td style="text-align:left"><b>${esc(t.owner)}</b> <small class="muted">${esc(t.role)}</small></td>
              <td class="${tone}"><b>${esc(t.label)}</b>${t.plan10b5 ? ` <small class="muted">(10b5-1)</small>` : ""}</td>
              <td>${num(t.shares, 0)}</td>
              <td>${t.price != null ? "$" + num(t.price, 2) : "—"}</td>
              <td class="${tone}">${t.value != null ? "$" + compact(t.value) : "—"}</td>
              <td>${t.sharesAfter != null ? compact(t.sharesAfter) : "—"}</td>
              <td><a class="btn-xs" href="${esc(t.secUrl)}" data-ext="${esc(t.secUrl)}">Form 4 ↗</a></td>
            </tr>`;
          }).join("") || `<tr><td colspan="8" class="empty">No recent non-derivative Form 4 transactions found.</td></tr>`}</tbody>
        </table>
      </div>
    </section>`;

    box.innerHTML = earnCard + featHtml + `<div id="secChgBox"></div>` + tblHtml + insHtml;
    wirePdfDownloads(box);
    if (d.secAvailable) prewarmPdfs(d.symbol);
    box.querySelectorAll("[data-ext]").forEach(a => a.onclick = ev => { ev.preventDefault(); openExternal(a.dataset.ext); });
    box.querySelector("#secCatChips")?.addEventListener("click", ev => {
      const b = ev.target.closest("button[data-cat]");
      if (!b) return;
      activeFilter = b.dataset.cat;
      renderFilingsPane(d);
    });
    box.querySelectorAll("button[data-chg]").forEach(b => b.onclick = () => openChg(d.symbol, b.dataset.chg));
    if (chg && chg.sym === d.symbol) drawChg(); else chg = null;
  }

  // ---------- "What changed?" (latest 10-K / 10-Q against the previous one of the same form)
  // chg: {sym, form, data, err, loading, sum, sumErr, sumLoading, sec, kind, hideNums}
  let chg = null;
  const getDetail = url => fetch(url).then(async r => {
    if (r.ok) return r.json();
    const j = await r.json().catch(() => ({}));
    throw new Error(j.detail || `HTTP ${r.status}`);
  });
  const KIND_LBL = {added: "Added", removed: "Removed", changed: "Reworded"};
  const KIND_TONE = {added: "up", removed: "down", changed: "flat"};

  async function openChg(sym, form) {
    const same = chg && chg.sym === sym && chg.form === form && (chg.data || chg.loading);
    if (!same) chg = {sym, form, loading: true, sec: "risk", kind: "all", hideNums: true};
    drawChg();
    $("secChgBox")?.scrollIntoView({behavior: REDUCED_MOTION() ? "auto" : "smooth", block: "start"});
    if (same) return;
    const me = chg;
    try { me.data = await getDetail(`/api/sec/changes?symbol=${encodeURIComponent(sym)}&form=${encodeURIComponent(form)}`); }
    catch (e) { me.err = e.message; }
    me.loading = false;
    if (chg === me) drawChg();
  }
  function REDUCED_MOTION() { return matchMedia("(prefers-reduced-motion: reduce)").matches; }

  async function loadSummary() {
    const me = chg;
    me.sumLoading = true; me.sumErr = null;
    drawChg();
    try { me.sum = await getDetail(`/api/sec/changes/summary?symbol=${encodeURIComponent(me.sym)}&form=${encodeURIComponent(me.form)}`); }
    catch (e) { me.sumErr = e.message; }
    me.sumLoading = false;
    if (chg === me) drawChg();
  }

  const money = (v, eps) => v == null ? "—" : eps ? "$" + num(v, 2) : (v < 0 ? "−$" : "$") + compact(Math.abs(v));
  const DERIVED_TIP = "Worked out from year-to-date or annual totals (for example Q4 = full year − first nine months). For EPS this is approximate, because the share count changes during the year.";
  function cell(v, derived, eps) {
    return `${derived && v != null ? `<span class="chg-der" title="${DERIVED_TIP}">≈</span>` : ""}${money(v, eps)}`;
  }
  const chgCell = x => x == null ? `<td class="muted">—</td>` : `<td class="${cls(x)}">${pct(x * 100)}</td>`;

  function numbersHtml(d) {
    if (d.numbersError) return `<div class="muted chg-note">The quarter's numbers aren't available (${esc(d.numbersError)}).</div>`;
    const rows = (d.numbers || []).filter(r => r.cur != null || r.prev != null);
    if (!rows.length) return `<div class="muted chg-note">No quarterly numbers in the SEC's XBRL data for this period.</div>`;
    const q = d.form === "10-K" ? "Q4" : "Quarter";
    return `<div class="pf-tbl-wrap"><table class="pf-tbl chg-nums">
      <thead><tr><th style="text-align:left">Quarter to ${esc(fmtDate(d.cur.period))}</th><th>${q}</th><th>Previous quarter</th><th>Change</th><th>Year ago</th><th>Change</th></tr></thead>
      <tbody>${rows.map(r => {
        const eps = r.unit === "eps";
        return `<tr><td style="text-align:left">${esc(r.label)}</td><td><b>${cell(r.cur, r.derived.cur, eps)}</b></td><td>${cell(r.prev, r.derived.prev, eps)}</td>${chgCell(r.chgPrev)}<td>${cell(r.yoy, r.derived.yoy, eps)}</td>${chgCell(r.chgYoy)}</tr>`;
      }).join("")}</tbody></table></div>
      <div class="muted chg-note">From the SEC's XBRL company facts. <span class="chg-der">≈</span> = ${esc(DERIVED_TIP.replace(/^Worked/, "worked"))}</div>`;
  }

  function itemBody(it) {
    if (it.kind === "added") return `<ins>${esc(it.text)}</ins>`;
    if (it.kind === "removed") return `<del>${esc(it.text)}</del>`;
    return (it.segs || []).map(s => s.op === "eq" ? esc(s.text) : s.op === "del" ? `<del>${esc(s.text)}</del>` : `<ins>${esc(s.text)}</ins>`).join(" ");
  }
  const allItems = d => d.sections.flatMap(s => (s.items || []).map(it => ({...it, sec: s.key})));

  // A short quote of a change for an AI point: added/removed text from the start; a reworded paragraph from a few
  // words before its first edit, with the edits marked, so the quote shows what actually changed.
  function snippet(it, max = 240) {
    const cut = t => t.length > max ? esc(t.slice(0, max)) + "…" : esc(t);
    if (it.kind !== "changed") return cut(it.text);
    const segs = it.segs || [], k = segs.findIndex(s => s.op !== "eq");
    if (k < 0) return cut(it.text);
    const before = segs.slice(0, k).map(s => s.text).join(" ").split(" ").filter(Boolean);
    let out = (before.length > 8 ? "…" : "") + esc(before.slice(-8).join(" ")), n = Math.min(before.length, 8) * 6;
    for (let j = k; j < segs.length; j++) {
      const s = segs[j], room = max - n;
      if (room <= 0) { out += "…"; break; }
      const cutHere = s.text.length > room, t = cutHere ? s.text.slice(0, room) : s.text;
      out += " " + (s.op === "eq" ? esc(t) : `<${s.op}>${esc(t)}</${s.op}>`) + (cutHere ? "…" : "");
      if (cutHere) break;
      n += t.length + 1;
    }
    return out;
  }

  function summaryHtml(d) {
    const s = chg.sum, byId = new Map(allItems(d).map(it => [it.id, it]));
    const btn = s && !chg.sumErr ? "" : `<button class="btn-sm primary" id="chgSum" ${chg.sumLoading ? "disabled" : ""}>${chg.sumLoading ? "Summarizing…" : chg.sumErr ? "Try again" : "Summarize with AI"}</button>`;
    let body = "";
    if (chg.sumErr) body = `<div class="error chg-note">Couldn't summarize: ${esc(chg.sumErr)}</div>`;
    else if (s) {
      body = s.points.length ? `<ol class="chg-pts">${s.points.map(p => {
        const cited = p.refs.map(r => byId.get(r)).filter(Boolean);
        return `<li><span class="badge flat">${esc(p.kind)}</span> ${esc(p.text)}
          <div class="chg-cites">${cited.slice(0, 3).map(it => `<a href="#" class="chg-cite" data-ref="${it.id}" title="Show this change in the redline">
            <span class="badge ${KIND_TONE[it.kind]}">${KIND_LBL[it.kind]} #${it.id}</span> ${snippet(it)}</a>`).join("")}
            ${cited.length > 3 ? `<span class="muted">and ${cited.length - 3} more: ${cited.slice(3).map(it => `<a href="#" data-ref="${it.id}">#${it.id}</a>`).join(" ")}</span>` : ""}</div></li>`;
      }).join("")}</ol>` : `<div class="muted chg-note">No points came back that cite a change.</div>`;
      if (s.tone) body += `<div class="chg-note"><b>Tone:</b> ${esc(s.tone)}</div>`;
      if (s.model) body += `<div class="muted chg-note">Drafted by ${esc(s.model)} from the changed paragraphs only. Check each point against the change quoted under it.</div>`;
    }
    return `<div class="chg-ai"><div class="chg-ai-h"><div><b>AI summary</b> <span class="muted">Gemini reads only the changed paragraphs (not number-only edits); each point quotes the change it's based on.</span></div>${btn}</div>${body}</div>`;
  }

  function redlineHtml(d) {
    const sec = d.sections.find(s => s.key === chg.sec) || d.sections[0];
    const tabs = `<div class="seg" id="chgSecs">${d.sections.map(s => `<button data-sec="${s.key}" class="${s.key === sec.key ? "on" : ""}">${esc(s.title)}${s.stats ? ` <small>${s.stats.added + s.stats.removed + s.stats.changed}</small>` : ""}</button>`).join("")}</div>`;
    if (!sec.stats) return tabs + `<div class="empty chg-note">${esc(sec.note || "This section wasn't found.")}</div>`;
    const st = sec.stats;
    let items = sec.items.filter(it => chg.kind === "all" || it.kind === chg.kind);
    if (chg.hideNums) items = items.filter(it => !it.numbersOnly);
    const kinds = [["all", "All"], ["added", `Added ${st.added}`], ["removed", `Removed ${st.removed}`], ["changed", `Reworded ${st.changed}`]];
    return `${tabs}
      <div class="chg-filter">
        <div class="chips small" id="chgKinds">${kinds.map(([k, l]) => `<button data-kind="${k}" class="${chg.kind === k ? "on" : ""}">${l}</button>`).join("")}</div>
        <label class="chg-hide"><input type="checkbox" id="chgHideNums" ${chg.hideNums ? "checked" : ""}> Hide number-only edits (${st.numbersOnly})</label>
      </div>
      <div class="muted chg-note">${st.same} paragraph${st.same === 1 ? "" : "s"} unchanged · ${sec.paragraphs.prev} paragraphs before, ${sec.paragraphs.cur} now. Lines under eight words (headings, page numbers) are left out.</div>
      <div class="chg-list">${items.map(it => `<div class="chg-it" id="chg-${it.id}">
          <div class="chg-it-h"><span class="badge ${KIND_TONE[it.kind]}">${KIND_LBL[it.kind]}</span>${it.numbersOnly ? ` <span class="muted">numbers only</span>` : ""}<span class="muted">#${it.id}</span></div>
          <p>${itemBody(it)}</p></div>`).join("") || `<div class="empty">Nothing matches this filter.</div>`}</div>`;
  }

  function jumpTo(id) {
    const d = chg.data, it = d && allItems(d).find(x => x.id === id);
    if (!it) return;
    chg.sec = it.sec; chg.kind = "all";
    if (it.numbersOnly) chg.hideNums = false;
    drawChg();
    const el = document.getElementById("chg-" + id);
    if (!el) return;
    el.scrollIntoView({behavior: REDUCED_MOTION() ? "auto" : "smooth", block: "center"});
    el.classList.remove("flash"); void el.offsetWidth; el.classList.add("flash");
  }

  function drawChg() {
    const box = $("secChgBox");
    if (!box) return;
    if (!chg) { box.innerHTML = ""; return; }
    const d = chg.data, kind = chg.form === "10-K" ? "annual report" : "quarterly report";
    const sub = d ? `Filed ${esc(fmtDate(d.cur.filed))} (period to ${esc(fmtDate(d.cur.period))}) <a href="#" data-ext="${esc(d.cur.url)}">open ↗</a>
        vs the ${esc(d.form)} filed ${esc(fmtDate(d.prev.filed))} (period to ${esc(fmtDate(d.prev.period))}) <a href="#" data-ext="${esc(d.prev.url)}">open ↗</a>` : `Latest ${esc(chg.form)} against the previous ${esc(chg.form)}`;
    let body;
    if (chg.loading) body = `<div class="empty">Reading both ${esc(chg.form)}s from SEC EDGAR… the first comparison of a filing takes up to a minute.</div>`;
    else if (chg.err) body = `<div class="error chg-note">Couldn't compare the filings: ${esc(chg.err)}</div>`;
    else body = `<h3 class="chg-h3">The quarter's numbers</h3>${numbersHtml(d)}
      <h3 class="chg-h3">What the text says now</h3>${summaryHtml(d)}${redlineHtml(d)}`;
    box.innerHTML = `<section class="card chg-card" style="margin-top:16px">
      <div class="card-h"><div><h2>What changed in the ${kind}</h2><div class="muted">${sub}</div></div>
        <div class="chg-acts">${d ? `<button class="btn-sm" id="chgAsk" title="Open the assistant to ask about this filing">Ask about this filing</button>` : ""}
          <button class="btn-sm" id="chgClose" title="Close">Close</button></div></div>
      ${body}</section>`;
    box.querySelectorAll("[data-ext]").forEach(a => a.onclick = ev => { ev.preventDefault(); openExternal(a.dataset.ext); });
    $("chgClose").onclick = () => { chg = null; drawChg(); };
    const ask = $("chgAsk");
    if (ask) ask.onclick = () => window.askAi && window.askAi(`In ${chg.sym}'s latest ${chg.form} (filed ${d.cur.filed}), `);
    if (!d) return;
    const sumB = $("chgSum");
    if (sumB) sumB.onclick = loadSummary;
    box.querySelectorAll("[data-ref]").forEach(a => a.onclick = ev => { ev.preventDefault(); jumpTo(+a.dataset.ref); });
    $("chgSecs")?.addEventListener("click", ev => { const b = ev.target.closest("button[data-sec]"); if (b) { chg.sec = b.dataset.sec; chg.kind = "all"; drawChg(); } });
    $("chgKinds")?.addEventListener("click", ev => { const b = ev.target.closest("button[data-kind]"); if (b) { chg.kind = b.dataset.kind; drawChg(); } });
    const hide = $("chgHideNums");
    if (hide) hide.onchange = () => { chg.hideNums = hide.checked; drawChg(); };
  }

  // ---------- Peer Comps Tab (#pane-comps)
  async function showComps(sym, customPeers = null) {
    const box = $("compsBody");
    if (!box) return;
    const savedKey = "comps:peers:" + sym;
    const peersParam = customPeers ?? localStorage.getItem(savedKey) ?? "";
    if (!compsData || compsSym !== sym || customPeers !== null) {
      box.innerHTML = `<div class="card"><div class="empty">Loading industry peer multiples…</div></div>`;
    }
    try {
      compsSym = sym;
      const qs = `symbol=${encodeURIComponent(sym)}` + (peersParam ? `&peers=${encodeURIComponent(peersParam)}` : "");
      compsData = await getJSON(`/api/dcf/comps?${qs}`);
      if (compsSym !== sym) return;
      renderCompsPane(sym, compsData, peersParam);
    } catch (err) {
      box.innerHTML = `<div class="card error">Couldn't load peer comparables (${esc(err.message)}).</div>`;
    }
  }

  function renderCompsPane(sym, d, peersParam) {
    const box = $("compsBody");
    if (!d.available) {
      box.innerHTML = `<div class="card"><div class="empty">${esc(d.reason || "No peer comparables available.")}</div></div>`;
      return;
    }
    const t = d.target, peers = d.peers || [], med = d.median || {}, avg = d.mean || {}, imp = d.implied || {};
    const stats = d.stats || {};
    const ccy = t.currency || d.currency || "USD";
    const mixed = peers.some(p => p.currency && p.currency !== ccy);
    const fmtM = x => x == null ? "NM" : num(x, 1) + "x";   // a missing multiple is NM, as in the Excel sheet
    const fmtP = x => x == null ? "—" : num(x, 1) + "%";
    // LTM | NTM pairs, in the same order as the Excel comps sheet (NTM EBITDA is derived, hence the *)
    const PAIRS = [["EV / Revenue", "evSales", "evSalesNtm", ""], ["EV / EBITDA", "evEbitda", "evEbitdaNtm", "*"], ["P / E", "pe", "peNtm", ""]];
    const STATS = [["min", "Minimum"], ["q1", "25th percentile"], ["mean", "Mean"], ["median", "Median"], ["q3", "75th percentile"], ["max", "Maximum"]];
    const impTile = (label, pxVal, multTxt) => {
      const upside = (pxVal != null && t.price) ? (pxVal / t.price - 1) * 100 : null;
      return `<div class="pf-t"><span>${esc(label)}</span><b class="${cls(upside)}">${pxVal != null ? "$" + num(pxVal, 2) : "—"}</b><small>${upside != null ? `${pct(upside)} vs $${num(t.price, 2)} (${multTxt})` : multTxt}</small></div>`;
    };
    const multCells = (r, bold = false) => PAIRS.map(([, l, n]) => {
      const w = v => bold ? `<b>${fmtM(v)}</b>` : fmtM(v);
      return `<td class="comps-l${r[l] == null ? " comps-nm" : ""}">${w(r[l])}</td><td class="comps-n${r[n] == null ? " comps-nm" : ""}">${w(r[n])}</td>`;
    }).join("");

    const rowHtml = (r, isTarget = false) => `<tr class="${isTarget ? "comps-tgt" : ""}">
      <td><a href="${quoteUrl(r.symbol)}"><b>${esc(r.symbol)}</b></a></td>
      <td style="text-align:left">${esc((r.name || "").slice(0, 28))}</td>
      ${mixed ? `<td>${esc(r.currency || "")}</td>` : ""}
      <td>${r.price != null ? "$" + num(r.price, 2) : "—"}</td>
      <td>${r.marketCap != null ? "$" + compact(r.marketCap) : "—"}</td>
      <td>${r.ev != null ? "$" + compact(r.ev) : "—"}</td>
      ${multCells(r)}
      <td class="${cls(r.revGrowth)}">${fmtP(r.revGrowth)}</td>
      <td>${fmtP(r.ebitdaMargin)}</td>
      <td>${fmtP(r.roe)}</td>
    </tr>`;
    const lead = mixed ? 6 : 5;  // columns before the multiples
    // stats rows over peers only; operating ratios only have a mean and median
    const statRow = ([k, label]) => {
      const op = key => k === "median" ? fmtP(med[key]) : k === "mean" ? fmtP(avg[key]) : "";
      const vals = Object.fromEntries(PAIRS.flatMap(([, l, n]) => [[l, stats[l]?.[k]], [n, stats[n]?.[k]]]));
      return `<tr class="comps-sum${k === "min" ? " comps-sum-first" : ""}"><td></td><td style="text-align:left">${k === "median" ? "<b>Peer median</b>" : "Peer " + label.toLowerCase()}</td>${"<td></td>".repeat(lead - 2)}
        ${multCells(vals, k === "median")}<td>${op("revGrowth")}</td><td>${op("ebitdaMargin")}</td><td>${op("roe")}</td></tr>`;
    };

    const tiles = PAIRS.flatMap(([label, l, n, star]) => [
      impTile(`${label} · LTM`, imp[l], `peer median ${fmtM(med[l])}`),
      impTile(`${label} · NTM${star}`, imp[n], `peer median ${fmtM(med[n])}`),
    ]).join("");
    const peerSyms = peers.map(p => p.symbol).join(", ");
    box.innerHTML = `<section class="card">
      <div class="card-h top-align">
        <div><h2>Implied valuation from peer median multiples</h2>${d.cdr ? `<div class="muted">${esc(d.cdr.symbol)} is a Canadian depositary receipt: these are ${esc(d.cdr.under)}'s comps, per ${esc(d.cdr.under)} share in USD${d.cdr.ratio ? `. One CDR is worth ${num(d.cdr.ratio, 4)} of a share's value (today's CDR/share price ratio; CDRs are currency-hedged), so upside is the same` : ""}.</div>` : ""}<div class="muted">${esc(t.industry || t.sector || "Industry peers")} · ${esc(ccy)} · Also included as a live formula sheet (${esc(sym.split(".")[0])}_Comps) in Export model to Excel, which can feed the DCF's exit multiple</div></div>
      </div>
      <div class="pf-tiles comps-tiles">
        ${tiles}
        <div class="pf-t"><span>Current share price</span><b>$${num(t.price, 2)}</b><small>Mkt cap $${compact(t.marketCap)} · EV $${compact(t.ev)}</small></div>
      </div>
    </section>
    <section class="card" style="margin-top:16px">
      <div class="card-h top-align">
        <h2>Public trading comparables (${peers.length} peers)</h2>
        <form id="compsPeerForm" class="pf-sim-ctrls">
          <input class="in-sm" id="compsPeersIn" style="width:280px" value="${esc(peersParam || peerSyms)}" placeholder="Peer tickers, comma-separated">
          <button type="submit" class="btn-sm primary">Update peers</button>
          ${peersParam ? `<button type="button" class="btn-sm" id="compsResetBtn">Auto peers</button>` : ""}
        </form>
      </div>
      <div class="pf-tbl-wrap">
        <table class="pf-tbl comps-tbl">
          <thead>
            <tr><th rowspan="2">Ticker</th><th rowspan="2" style="text-align:left">Company</th>${mixed ? `<th rowspan="2">Ccy</th>` : ""}<th rowspan="2">Price</th><th rowspan="2">Mkt Cap</th><th rowspan="2">EV</th>
              ${PAIRS.map(([label]) => `<th colspan="2" class="comps-grp">${label}</th>`).join("")}
              <th rowspan="2">Rev Gr.</th><th rowspan="2">EBITDA Mgn</th><th rowspan="2">ROE</th></tr>
            <tr>${PAIRS.map(([, , , star]) => `<th class="comps-l">LTM</th><th class="comps-n">NTM${star}</th>`).join("")}</tr>
          </thead>
          <tbody>
            ${peers.map(p => rowHtml(p, false)).join("")}
            ${STATS.map(statRow).join("")}
            ${rowHtml(t, true)}
          </tbody>
        </table>
      </div>
      <div class="muted comps-note">${esc(d.ntmNote || "")} NM = not meaningful (denominator ≤ 0, negative, or above 40x revenue / 90x EBITDA / 100x earnings); excluded from the statistics.${mixed ? ` Each row is in its own trading currency (Ccy); multiples don't depend on currency.` : ""}</div>
    </section>`;

    // the DCF tab's exit multiple follows the peer list, so tell it when the peers change
    window.dispatchEvent(new CustomEvent("comps:updated", {detail: {symbol: sym, data: d}}));

    box.querySelector("#compsPeerForm")?.addEventListener("submit", ev => {
      ev.preventDefault();
      const val = box.querySelector("#compsPeersIn").value.trim();
      localStorage.setItem("comps:peers:" + sym, val);
      showComps(sym, val);
    });
    box.querySelector("#compsResetBtn")?.addEventListener("click", () => {
      localStorage.removeItem("comps:peers:" + sym);
      showComps(sym, "");
    });
  }

  return {initSummary, showFilings, showComps};
})();
window.FilingsPanel = FilingsPanel;
