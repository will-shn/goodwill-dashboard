import {$, cls, compact, esc, getJSON, logoImg, num, pct} from "/lib/format.js";

/* 13F Superinvestors view on Equities page */
(() => {
  const STATUS_BADGE = {
    new: ["New", "up"],
    added: ["Added", "up"],
    trimmed: ["Trimmed", "down"],
    exited: ["Exited", "down"],
    same: ["Unchanged", "flat"],
  };

  let inited = false;
  let funds = [];
  let activeCik = null;
  let activeFund = null;
  let statusFilter = "all";
  let holdQuery = "";
  let showLimit = 100;
  let sortCol = "value";
  let sortAsc = false;
  let pollTimer = null;
  let fundTimer = null;

  const fmtVal = v => v ? "$" + compact(v) : "—";
  const fmtD = s => s ? new Date(s + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"}) : "—";

  async function loadFunds() {
    const d = await getJSON("/api/13f/funds");
    funds = d.funds || [];
    $("f13Count") && ($("f13Count").textContent = `${funds.length} funds`);
    renderFundsList();
    if (!activeCik && funds.length) {
      const urlCik = Number(new URLSearchParams(location.search).get("cik"));
      const initial = funds.find(f => f.cik === urlCik) || funds[0];
      if (initial) selectFund(initial.cik);
    }
    if (funds.some(f => !f.loaded)) {
      clearTimeout(pollTimer);
      pollTimer = setTimeout(() => { loadFunds(); loadOverlap(); }, 3000);
    }
  }

  function renderFundsList() {
    const el = $("f13Funds");
    if (!el) return;
    if (!funds.length) { el.innerHTML = `<div class="empty">No funds tracked. Search above to add one.</div>`; return; }
    el.innerHTML = funds.map(f => {
      const on = f.cik === activeCik ? " on" : "";
      const meta = f.loaded
        ? `${fmtVal(f.stockTotal)} · ${f.positionsCount} pos · ${esc(f.period || "")}`
        : `Loading from EDGAR…`;
      const top = f.loaded && f.topHoldings?.length
        ? `<div class="f13-top">${f.topHoldings.slice(0, 4).map(h => `<span>${esc(h.ticker || h.name.split(" ")[0])}</span>`).join("")}</div>`
        : "";
      return `<div class="f13-fund${on}" data-cik="${f.cik}">
        <div class="f13-fund-h">
          <b>${esc(f.name)}</b>
          <button class="f13-del" data-del="${f.cik}" title="Remove fund" aria-label="Remove ${esc(f.name)}">×</button>
        </div>
        <div class="f13-fund-meta">${meta}</div>
        ${top}
      </div>`;
    }).join("");
    el.querySelectorAll(".f13-fund").forEach(row => row.addEventListener("click", e => {
      if (e.target.closest(".f13-del")) return;
      selectFund(Number(row.dataset.cik));
    }));
    el.querySelectorAll(".f13-del").forEach(btn => btn.addEventListener("click", async e => {
      e.stopPropagation();
      const cik = Number(btn.dataset.del);
      funds = funds.filter(f => f.cik !== cik);
      await fetch("/api/13f/funds", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({funds: funds.map(f => ({cik: f.cik, name: f.name}))})});
      if (activeCik === cik) activeCik = funds[0]?.cik || null;
      renderFundsList();
      if (activeCik) selectFund(activeCik);
      loadOverlap();
    }));
  }

  async function selectFund(cik, silent = false) {
    clearTimeout(fundTimer);
    activeCik = cik;
    if (!silent) {
      showLimit = 100;
      renderFundsList();
      const wrap = $("f13TableWrap");
      if (wrap) wrap.innerHTML = `<div class="empty">Loading 13F holdings…</div>`;
    }
    try {
      const d = await getJSON(`/api/13f/fund/${cik}`);
      if (activeCik !== cik) return;
      activeFund = d;
      renderFundDetail();
      if (d.mappingPending || d.stale) {
        fundTimer = setTimeout(() => { if (activeCik === cik) selectFund(cik, true); }, 4000);
      }
    } catch (e) {
      const wrap = $("f13TableWrap");
      if (!silent && wrap) wrap.innerHTML = `<div class="empty">${esc(e.message || "Failed to load fund")}</div>`;
    }
  }

  function renderFundDetail() {
    const d = activeFund;
    if (!d) return;
    $("f13FundTitle").textContent = d.name || d.manager;
    const lag = d.filingDate ? `Filed ${fmtD(d.filingDate)}` : "";
    const prev = d.prevPeriod ? ` · vs ${d.prevPeriod}` : "";
    const mapNote = d.mappingPending ? " · Resolving tickers…" : "";
    $("f13FundMeta").textContent = `Period ${d.period || "—"} · ${lag}${prev} · Equity ${fmtVal(d.stockTotal)}${mapNote}`;

    const opt = $("f13Options");
    const put = d.options?.Put || 0, call = d.options?.Call || 0;
    if (opt) {
      if (put || call) {
        opt.hidden = false;
        opt.textContent = `Options (excluded from stock weights): Put ${fmtVal(put)} · Call ${fmtVal(call)}`;
      } else opt.hidden = true;
    }

    const hq = holdQuery.trim().toLowerCase();
    let rows = (d.positions || []).filter(p => {
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (!hq) return true;
      return (p.ticker || "").toLowerCase().includes(hq)
        || (p.name || "").toLowerCase().includes(hq)
        || (p.cusip || "").toLowerCase().includes(hq);
    });
    rows = [...rows].sort((a, b) => {
      const dir = sortAsc ? 1 : -1;
      if (sortCol === "name") return dir * (a.ticker || a.name).localeCompare(b.ticker || b.name);
      if (sortCol === "weight") return dir * ((a.weight || 0) - (b.weight || 0));
      if (sortCol === "shares") return dir * ((a.shares || 0) - (b.shares || 0));
      if (sortCol === "shareChg") return dir * ((a.shareChg ?? -9999) - (b.shareChg ?? -9999));
      return dir * ((a.value || 0) - (b.value || 0));
    });

    const wrap = $("f13TableWrap");
    if (!rows.length) {
      wrap.innerHTML = `<div class="empty">No positions match this filter.</div>`;
      return;
    }
    const totalRows = rows.length;
    const visible = rows.slice(0, showLimit);
    const th = (k, label, num = true) => `<th class="${num ? "num" : ""} sortable" data-col="${k}">${label}${sortCol === k ? (sortAsc ? " ▲" : " ▼") : ""}</th>`;
    wrap.innerHTML = `<table class="mk f13-tbl"><thead><tr>
      ${th("name", "Holding", false)}
      <th>Action</th>
      ${th("weight", "Weight")}
      ${th("value", "Value")}
      ${th("shares", "Shares")}
      ${th("shareChg", "Share chg")}
    </tr></thead><tbody>${visible.map(p => {
      const b = STATUS_BADGE[p.status] || STATUS_BADGE.same;
      const symCell = p.ticker
        ? `<div class="scr-sym-a">${logoImg(p.ticker, 22, "sm")}<div><a class="f13-sym" href="/quote.html?s=${encodeURIComponent(p.ticker)}"><b>${esc(p.ticker)}</b></a><span class="mk-sym">${esc(p.name)}</span></div></div>`
        : `<b>${esc(p.name)}</b><span class="mk-sym">${esc(p.cusip)}</span>`;
      const chg = p.status === "new" ? `<span class="up">New</span>`
        : p.status === "exited" ? `<span class="down">−100%</span>`
        : p.shareChg == null ? "—"
        : `<span class="${cls(p.shareChg)}">${pct(p.shareChg)}</span>`;
      return `<tr>
        <td>${symCell}</td>
        <td><span class="pill ${b[1]}">${b[0]}</span></td>
        <td class="num">${p.weight ? num(p.weight, 2) + "%" : "—"}</td>
        <td class="num">${fmtVal(p.value)}</td>
        <td class="num">${p.shares ? num(p.shares, 0) : "—"}</td>
        <td class="num">${chg}</td>
      </tr>`;
    }).join("")}</tbody></table>${totalRows > showLimit ? `<div style="text-align:center;padding:12px 0"><button class="btn-sm" id="f13More">Show all ${totalRows} holdings</button></div>` : ""}`;

    $("f13More")?.addEventListener("click", () => { showLimit = totalRows; renderFundDetail(); });

    wrap.querySelectorAll("th.sortable").forEach(el => el.addEventListener("click", () => {
      const col = el.dataset.col;
      if (sortCol === col) sortAsc = !sortAsc;
      else { sortCol = col; sortAsc = col === "name"; }
      renderFundDetail();
    }));
  }

  async function loadOverlap() {
    const el = $("f13Overlap");
    if (!el) return;
    try {
      const d = await getJSON("/api/13f/overlap");
      $("f13OverlapNote") && ($("f13OverlapNote").textContent = d.pending ? `${d.pending} funds loading…` : `${d.items.length} matches`);
      if (!d.items.length) {
        el.innerHTML = `<div class="empty">${d.pending ? "Loading fund data…" : "No tracked funds hold stocks in your portfolio or watchlist."}</div>`;
        return;
      }
      el.innerHTML = d.items.slice(0, 12).map(it => {
        const tag = it.inHoldings ? `<span class="pill flat">Held</span>` : `<span class="pill flat">Watch</span>`;
        const holders = it.holders.map(h => {
          const b = STATUS_BADGE[h.status] || STATUS_BADGE.same;
          return `<span class="f13-ov-chip" title="${esc(h.name)}: ${b[0]} (${num(h.weight, 1)}%)">${esc(h.name.split(" ")[0])} <small class="${b[1]}">${b[0]}</small></span>`;
        }).join("");
        return `<div class="f13-ov-row">
          <div class="f13-ov-top"><a href="/quote.html?s=${encodeURIComponent(it.symbol)}"><b>${esc(it.symbol)}</b></a> ${tag}</div>
          <div class="f13-ov-chips">${holders}</div>
        </div>`;
      }).join("");
    } catch {
      el.innerHTML = `<div class="empty">Unable to load overlap.</div>`;
    }
  }

  function initSearch() {
    const inp = $("f13Search"), res = $("f13SearchRes");
    if (!inp || !res) return;
    let timer = null;
    inp.addEventListener("input", () => {
      clearTimeout(timer);
      const q = inp.value.trim();
      if (q.length < 2) { res.hidden = true; return; }
      timer = setTimeout(async () => {
        try {
          const d = await getJSON(`/api/13f/search?q=${encodeURIComponent(q)}`);
          if (!d.results?.length) { res.innerHTML = `<div class="empty">No 13F filers found</div>`; res.hidden = false; return; }
          res.innerHTML = d.results.map(r => `<div class="sr" data-cik="${r.cik}" data-name="${esc(r.name)}">
            <span class="sr-sym">${r.cik}</span><span class="sr-name">${esc(r.name)}</span><span class="sr-ex">Add</span>
          </div>`).join("");
          res.hidden = false;
          res.querySelectorAll(".sr").forEach(el => el.addEventListener("click", async () => {
            const cik = Number(el.dataset.cik), name = el.dataset.name;
            res.hidden = true;
            inp.value = "";
            if (!funds.some(f => f.cik === cik)) {
              funds.push({cik, name, loaded: false});
              await fetch("/api/13f/funds", {method: "PUT", headers: {"Content-Type": "application/json"}, body: JSON.stringify({funds: funds.map(f => ({cik: f.cik, name: f.name}))})});
            }
            activeCik = cik;
            await loadFunds();
            await selectFund(cik);
            loadOverlap();
          }));
        } catch { res.hidden = true; }
      }, 280);
    });
    document.addEventListener("click", e => { if (!e.target.closest(".w-add")) res.hidden = true; });
  }

  window.init13fView = () => {
    if (inited) return;
    inited = true;
    $("f13Filter")?.querySelectorAll("button").forEach(b => b.addEventListener("click", () => {
      $("f13Filter").querySelectorAll("button").forEach(x => x.classList.remove("on"));
      b.classList.add("on");
      statusFilter = b.dataset.s;
      renderFundDetail();
    }));
    $("f13HoldSearch")?.addEventListener("input", e => {
      holdQuery = e.target.value;
      renderFundDetail();
    });
    initSearch();
    loadFunds();
    loadOverlap();
  };
  if (new URLSearchParams(location.search).get("view") === "superinvestors") {
    window.init13fView();
  }
})();
