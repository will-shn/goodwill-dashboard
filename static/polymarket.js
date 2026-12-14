import {$, cls, esc, getJSON, num} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {drawIn} from "/lib/motion.js";

/* Polymarket Analyzer — quote-style page with multi-outcome probability chart */
(() => {
  initHeader();
  const COLORS = ["#0a84ff", "#30d158", "#ff9f0a", "#bf5af2", "#ff453a", "#64d2ff"];
  const slug = new URLSearchParams(location.search).get("slug") || "";
  let EV = null;
  let RANGE = "1M";
  let HIST = {};
  const HIDDEN = new Set();

  const fmtVol = v => !v ? "—" : v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + Math.round(v);
  const fmtPp = v => v == null ? "—" : `${v >= 0 ? "+" : "−"}${num(Math.abs(v), 1)} pp`;
  const fmtDt = iso => iso ? new Date(iso).toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric"}) : "—";

  function chartOutcomes() {
    if (!EV?.outcomes?.length) return [];
    // For binary Yes/No markets, plot Yes by default (No is 100 - Yes)
    if (EV.outcomes.length === 2 && EV.outcomes[0].label.toLowerCase() === "yes" && EV.outcomes[1].label.toLowerCase() === "no") {
      return [EV.outcomes[0]];
    }
    return EV.outcomes.slice(0, 5);
  }

  function renderHeader() {
    document.title = `${EV.title} · Polymarket`;
    $("pmTitle").textContent = EV.title;
    $("pmEnd").textContent = EV.endDate ? `Resolves ${fmtDt(EV.endDate)}` : "";
    $("pmExt").href = EV.url;
    const lead = EV.outcomes?.[0];
    if (lead) {
      $("pmLead").textContent = `${num(lead.prob, 1)}%`;
      const c = $("pmLeadChg");
      if (lead.chg1d != null) {
        c.textContent = fmtPp(lead.chg1d) + " (24h)";
        c.className = "pill " + cls(lead.chg1d);
      } else {
        c.textContent = "";
        c.className = "pill flat";
      }
      $("pmLeadLbl").textContent = lead.label;
    }
    $("pmStats").innerHTML = [
      ["Total volume", fmtVol(EV.volume)],
      ["24h volume", fmtVol(EV.volume24hr)],
      ["Liquidity", fmtVol(EV.liquidity)],
      ["End date", fmtDt(EV.endDate)],
      ["Status", EV.closed ? "Closed" : "Active"],
    ].map(([k, v]) => `<div><span>${k}</span><b>${esc(v)}</b></div>`).join("");
    $("pmRules").textContent = EV.description || "No resolution description provided.";
  }

  function renderTable() {
    const outs = EV.outcomes || [];
    $("pmOutCount").textContent = `${outs.length} outcomes`;
    $("pmTbody").innerHTML = outs.map((o, i) => {
      const odds = o.prob > 0.05 ? `${(100 / o.prob).toFixed(2)}×` : "—";
      const ba = (o.bestBid != null && o.bestAsk != null) ? `${num(o.bestBid, 1)} / ${num(o.bestAsk, 1)}¢` : "—";
      const w = Math.max(2, Math.min(100, o.prob || 0));
      return `<tr>
        <td><b>${esc(o.label)}</b><div class="pm-track" style="margin-top:4px;max-width:220px"><i class="${i === 0 ? "hi" : ""}" style="width:${w}%"></i></div></td>
        <td class="num"><b>${num(o.prob, 1)}%</b></td>
        <td class="num ${cls(o.chg1d)}">${fmtPp(o.chg1d)}</td>
        <td class="num ${cls(o.chg1w)}">${fmtPp(o.chg1w)}</td>
        <td class="num">${odds}</td>
        <td class="num muted">${ba}</td>
        <td class="num muted">${fmtVol(o.volume)}</td>
      </tr>`;
    }).join("");
  }

  function renderLegend() {
    const outs = chartOutcomes();
    $("pmLeg").innerHTML = outs.map((o, i) => {
      const off = HIDDEN.has(o.tokenId) ? " off" : "";
      return `<button type="button" class="${off}" data-tid="${esc(o.tokenId)}"><i style="background:${COLORS[i % COLORS.length]}"></i>${esc(o.label)} <b>${num(o.prob, 1)}%</b></button>`;
    }).join("");
    $("pmLeg").querySelectorAll("button").forEach(b => b.onclick = () => {
      const tid = b.dataset.tid;
      if (HIDDEN.has(tid)) HIDDEN.delete(tid); else HIDDEN.add(tid);
      renderLegend();
      drawChart();
    });
  }

  function drawChart() {
    const svg = $("pmChart"), tip = $("pmTip");
    const outs = chartOutcomes().filter(o => !HIDDEN.has(o.tokenId));
    const W = svg.clientWidth || 760, H = 330;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const pad = {t: 16, r: 48, b: 28, l: 12};
    const pw = W - pad.l - pad.r, ph = H - pad.t - pad.b;

    const allPts = outs.flatMap(o => HIST[o.tokenId] || []);
    if (!allPts.length) {
      svg.innerHTML = `<text x="${W / 2}" y="${H / 2}" text-anchor="middle" fill="var(--text-3)" font-size="13">No price history available for this range</text>`;
      return;
    }
    const tMin = Math.min(...allPts.map(p => p.t)), tMax = Math.max(...allPts.map(p => p.t));
    const tSpan = (tMax - tMin) || 1;
    const pMin = 0, pMax = 100;
    const X = t => pad.l + ((t - tMin) / tSpan) * pw;
    const Y = p => pad.t + (1 - (p - pMin) / (pMax - pMin)) * ph;

    let grid = "";
    for (const yv of [0, 25, 50, 75, 100]) {
      const y = Y(yv);
      grid += `<line x1="${pad.l}" y1="${y}" x2="${W - pad.r}" y2="${y}" stroke="var(--line)" stroke-dasharray="${yv === 50 ? "4 4" : ""}"/>`;
      grid += `<text x="${W - pad.r + 6}" y="${y + 4}" fill="var(--text-3)" font-size="11">${yv}%</text>`;
    }
    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const ts = tMin + (tSpan * i) / ticks;
      const d = new Date(ts * 1000);
      const lbl = RANGE === "1D" ? d.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"}) : d.toLocaleDateString("en-CA", {month: "short", day: "numeric"});
      grid += `<text x="${X(ts)}" y="${H - 6}" text-anchor="${i === 0 ? "start" : i === ticks ? "end" : "middle"}" fill="var(--text-3)" font-size="11">${lbl}</text>`;
    }

    const fullOuts = chartOutcomes();
    let lines = "";
    for (const o of outs) {
      const pts = HIST[o.tokenId] || [];
      if (pts.length < 2) continue;
      const cIdx = fullOuts.findIndex(x => x.tokenId === o.tokenId);
      const col = COLORS[cIdx % COLORS.length];
      const d = pts.map((p, idx) => `${idx === 0 ? "M" : "L"}${X(p.t).toFixed(1)},${Y(p.p).toFixed(1)}`).join("");
      lines += `<path d="${d}" fill="none" stroke="${col}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`;
    }
    svg.innerHTML = grid + lines + `<line id="pmCross" x1="0" y1="${pad.t}" x2="0" y2="${H - pad.b}" stroke="var(--text-3)" stroke-dasharray="3 3" visibility="hidden"/>`;
    drawIn(svg, `${EV?.slug || EV?.id || ""}|${RANGE}|${outs.map(o => o.tokenId).join(",")}`);

    const cross = svg.querySelector("#pmCross");
    svg.onmousemove = e => {
      const rect = svg.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const ratio = Math.max(0, Math.min(1, (mx - pad.l) / pw));
      const tCur = tMin + ratio * tSpan;
      const cx = X(tCur);
      cross.setAttribute("x1", cx); cross.setAttribute("x2", cx); cross.setAttribute("visibility", "visible");
      const dtStr = new Date(tCur * 1000).toLocaleString("en-CA", {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"});
      const rows = outs.map(o => {
        const pts = HIST[o.tokenId] || [];
        if (!pts.length) return "";
        let best = pts[0], bd = Math.abs(pts[0].t - tCur);
        for (const p of pts) { const d = Math.abs(p.t - tCur); if (d < bd) { bd = d; best = p; } }
        const cIdx = fullOuts.findIndex(x => x.tokenId === o.tokenId);
        return `<div class="pm-a-tip-r"><span style="color:${COLORS[cIdx % COLORS.length]}">● ${esc(o.label)}</span><b>${num(best.p, 1)}%</b></div>`;
      }).join("");
      tip.innerHTML = `<div class="muted" style="font-size:11px;margin-bottom:4px">${dtStr}</div>${rows}`;
      tip.hidden = false;
      tip.style.left = Math.min(W - 190, Math.max(8, cx + 12)) + "px";
      tip.style.top = "14px";
    };
    svg.onmouseleave = () => { cross.setAttribute("visibility", "hidden"); tip.hidden = true; };
  }

  async function loadHistory() {
    const tids = chartOutcomes().map(o => o.tokenId).filter(Boolean);
    if (!tids.length) { drawChart(); return; }
    try {
      const d = await getJSON(`/api/polymarket/history?tokens=${encodeURIComponent(tids.join(","))}&range=${RANGE}`);
      HIST = d.series || {};
      drawChart();
    } catch { drawChart(); }
  }

  async function loadEvent() {
    if (!slug) {
      $("pmErr").hidden = false;
      $("pmErr").textContent = "No Polymarket event specified. Search above or pick one from Prediction Markets.";
      $("pmTitle").textContent = "Polymarket Analyzer";
      return;
    }
    try {
      EV = await getJSON(`/api/polymarket/event?slug=${encodeURIComponent(slug)}`);
      $("pmErr").hidden = true;
      renderHeader();
      renderTable();
      renderLegend();
      loadHistory();
      $("updated") && ($("updated").textContent = "Live");
    } catch (e) {
      $("pmErr").hidden = false;
      $("pmErr").textContent = `Could not load Polymarket event "${slug}".`;
    }
  }

  // Event search switcher
  (() => {
    const inp = $("pmFind"), res = $("pmFindRes");
    let t = null;
    inp.addEventListener("input", () => {
      clearTimeout(t);
      const q = inp.value.trim();
      if (q.length < 2) { res.hidden = true; return; }
      t = setTimeout(async () => {
        try {
          const d = await getJSON(`/api/polymarket/search?q=${encodeURIComponent(q)}`);
          if (!d.events?.length) { res.innerHTML = `<div class="empty">No active markets found</div>`; res.hidden = false; return; }
          res.innerHTML = d.events.map(ev => `<a class="sr" href="/polymarket.html?slug=${encodeURIComponent(ev.slug)}">
            <span class="sr-sym">${fmtVol(ev.volume)}</span><span class="sr-name">${esc(ev.title)}</span><span class="sr-ex">Open</span>
          </a>`).join("");
          res.hidden = false;
        } catch { res.hidden = true; }
      }, 260);
    });
    document.addEventListener("click", e => { if (!e.target.closest(".pm-a-search")) res.hidden = true; });
  })();

  $("pmRanges").querySelectorAll("button").forEach(b => b.onclick = () => {
    $("pmRanges").querySelectorAll("button").forEach(x => x.classList.remove("on"));
    b.classList.add("on");
    RANGE = b.dataset.r;
    loadHistory();
  });
  $("pmPop")?.addEventListener("click", () => {
    window.popOutWindow?.(`/polymarket.html?slug=${encodeURIComponent(slug)}`, "polymarket", EV?.title || "Polymarket");
  });
  window.addEventListener("resize", () => { if (EV) drawChart(); });

  loadEvent();
})();
