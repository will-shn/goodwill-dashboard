import {$, cls, compact, esc, flagImg, getJSON, logoImg, marketOpen, num, quoteUrl, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";

const ST = {
  asset: location.hash === "#bond-etfs" ? "bondetfs" : location.hash === "#corporates" ? "corps" : "ust",
  market: "us",
  quick: "all",
  sort: "years",
  dir: "asc",
  rows: [],
  total: 0,
  timer: null,
};

const UST_COLS = [
  ["s", "CUSIP", "string"],
  ["n", "Security", "string"],
  ["sec", "Type", "string"],
  ["fam", "Status", "string"],
  ["ytm", "YTM %", "number"],
  ["ytmChange", "1D (bp)", "number"],
  ["spreadToCurve", "vs Curve", "number"],
  ["price", "Price", "number"],
  ["coupon", "Coupon", "number"],
  ["years", "Years", "number"],
  ["duration", "ModDur", "number"],
  ["dv01", "DV01 / $1M", "number"],
  ["outstanding", "Outst.", "number"],
];

const ETF_COLS = [
  ["s", "Symbol", "string"],
  ["n", "Name", "string"],
  ["sec", "Sector", "string"],
  ["regularMarketPrice", "Price", "number"],
  ["regularMarketChangePercent", "1D %", "number"],
  ["dividendYield", "Yield %", "number"],
  ["netExpenseRatio", "ER %", "number"],
  ["fundNetAssets", "AUM", "number"],
  ["trailingYtdReturn", "YTD %", "number"],
  ["fiftyTwoWeekChangePercent", "1Y %", "number"],
  ["pctInvGrade", "IG %", "number"],
  ["pctHighYield", "HY %", "number"],
];

const CORP_COLS = [
  ["isin", "ISIN", "string"],
  ["issuer", "Issuer / Bond", "string"],
  ["rating", "Rating", "string"],
  ["currency", "CCY", "string"],
  ["price", "Price", "number"],
  ["ytm", "YTM %", "number"],
  ["gSpread", "G-Spread", "number"],
  ["coupon", "Coupon", "number"],
  ["maturity", "Maturity", "string"],
  ["modDur", "ModDur", "number"],
  ["outstanding", "Outst.", "number"],
];

const UST_QUICK = [
  ["all", "All Treasuries"],
  ["otr", "On the run"],
  ["Bill", "Bills"],
  ["Note", "Notes"],
  ["Bond", "Bonds"],
  ["TIPS", "TIPS"],
  ["FRN", "FRNs"],
  ["cheap", "Cheap > +3 bp"],
];

function payload() {
  const filters = [], sectors = [], families = [];
  if (ST.asset === "ust") {
    if (["Bill", "Note", "Bond", "TIPS", "FRN"].includes(ST.quick)) sectors.push(ST.quick);
    if (ST.quick === "otr") families.push("On the run");
    const yrMin = parseFloat($("fYrMin").value), yrMax = parseFloat($("fYrMax").value);
    const ytmMin = parseFloat($("fYtmMin").value), ytmMax = parseFloat($("fYtmMax").value);
    if (!isNaN(yrMin)) filters.push({f: "years", min: yrMin});
    if (!isNaN(yrMax)) filters.push({f: "years", max: yrMax});
    if (!isNaN(ytmMin)) filters.push({f: "ytm", min: ytmMin});
    if (!isNaN(ytmMax)) filters.push({f: "ytm", max: ytmMax});
    if (ST.quick === "cheap") filters.push({f: "spreadToCurve", min: 3.0});
  }
  const cols = (ST.asset === "ust" ? UST_COLS.slice(4) : ETF_COLS.slice(3)).map(c => c[0]);
  return {
    asset: ST.asset,
    market: ST.asset === "ust" ? "us" : ST.market,
    sectors,
    families,
    filters,
    cols,
    sort: ST.sort,
    asc: ST.dir === "asc",
    size: 500,
    offset: 0,
  };
}

function renderQuick() {
  $("scMarket").hidden = ST.asset !== "bondetfs";
  $("scRangeRow").style.display = ST.asset === "ust" ? "flex" : "none";
  if (ST.asset === "ust") {
    $("scQuick").innerHTML = UST_QUICK.map(([id, lbl]) =>
      `<button class="${ST.quick === id ? "on" : ""}" data-q="${id}">${esc(lbl)}</button>`
    ).join("");
  } else if (ST.asset === "corps") {
    $("scQuick").innerHTML = [
      ["all", "All Global Bonds"], ["corp", "Corporate"], ["sov", "Sovereign"],
      ["IG", "Investment Grade"], ["HY", "High Yield"], ["EM", "Emerging Markets"], ["USD", "USD Only"], ["EUR", "EUR Only"],
    ].map(([id, lbl]) => `<button class="${ST.quick === id ? "on" : ""}" data-q="${id}">${esc(lbl)}</button>`).join("");
  } else {
    $("scQuick").innerHTML = ["all", "Government", "Corporate", "High yield", "Inflation-protected", "Global & emerging", "Ultrashort & money market"].map(s =>
      `<button class="${ST.quick === s ? "on" : ""}" data-q="${esc(s)}">${s === "all" ? "All sectors" : esc(s)}</button>`
    ).join("");
  }
}

function renderHead() {
  const cols = ST.asset === "ust" ? UST_COLS : ST.asset === "corps" ? CORP_COLS : ETF_COLS;
  $("scHead").innerHTML = `<tr>${cols.map(([id, lbl, tp]) => {
    const sorted = ST.sort === id;
    const aria = sorted ? `aria-sort="${ST.dir === "asc" ? "ascending" : "descending"}"` : "";
    return `<th scope="col" data-type="${tp}" ${aria}><button type="button" class="th-sort" data-col="${id}">${esc(lbl)}</button></th>`;
  }).join("")}</tr>`;
}

function renderRows() {
  const q = ($("scQuery").value || "").trim().toLowerCase();
  let rows = ST.rows;
  if (ST.asset === "ust") {
    if (ST.quick === "otr") rows = rows.filter(r => r.fam === "On the run");
    if (["Bill", "Note", "Bond", "TIPS", "FRN"].includes(ST.quick)) rows = rows.filter(r => r.sec === ST.quick);
  } else if (ST.asset === "corps") {
    if (ST.quick === "corp") rows = rows.filter(r => !r.isSovereign);
    else if (ST.quick === "sov") rows = rows.filter(r => r.isSovereign);
    else if (["IG", "HY", "EM"].includes(ST.quick)) rows = rows.filter(r => r.grade === ST.quick);
    else if (["USD", "EUR"].includes(ST.quick)) rows = rows.filter(r => r.currency === ST.quick);
    rows = [...rows].sort((a, b) => {
      const av = a[ST.sort], bv = b[ST.sort];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      return (av < bv ? -1 : av > bv ? 1 : 0) * (ST.dir === "asc" ? 1 : -1);
    });
  } else if (ST.quick !== "all") {
    rows = rows.filter(r => (r.sec || "").toLowerCase().includes(ST.quick.toLowerCase()));
  }
  if (q) {
    rows = rows.filter(r =>
      (r.s || r.isin || "").toLowerCase().includes(q)
      || (r.n || r.name || "").toLowerCase().includes(q)
      || (r.ind || r.issuer || r.equityTicker || "").toLowerCase().includes(q)
    );
  }
  $("scCount").textContent = `${rows.length} shown of ${ST.total}`;

  if (!rows.length) {
    $("scBody").innerHTML = `<tr><td colspan="13" class="empty">No securities match these filters.</td></tr>`;
    return;
  }

  if (ST.asset === "ust") {
    $("scBody").innerHTML = rows.map(r => {
      const v = r.v || {};
      const bpC = v.ytmChange == null ? "—" : `${v.ytmChange >= 0 ? "+" : "−"}${num(Math.abs(v.ytmChange), 1)}`;
      const spC = v.spreadToCurve == null ? "—" : `${v.spreadToCurve >= 0 ? "+" : "−"}${num(Math.abs(v.spreadToCurve), 1)} bp`;
      return `<tr style="cursor:pointer" data-href="/bond.html?cusip=${encodeURIComponent(r.s)}">
        <td><b>${esc(r.s)}</b></td>
        <td>${esc(r.n)}</td>
        <td class="muted">${esc(r.sec)}</td>
        <td class="muted">${esc(r.fam)}</td>
        <td><b>${v.ytm != null ? num(v.ytm, 3) + "%" : "—"}</b></td>
        <td class="${cls(v.ytmChange == null ? null : -v.ytmChange)}">${bpC}</td>
        <td class="${cls(v.spreadToCurve)}">${spC}</td>
        <td>${v.price != null ? num(v.price, 3) : "—"}</td>
        <td>${v.coupon != null ? num(v.coupon, 3) + "%" : "—"}</td>
        <td>${v.years != null ? num(v.years, 2) : "—"}</td>
        <td>${v.duration != null ? num(v.duration, 2) : "—"}</td>
        <td class="muted">${v.dv01 != null ? "$" + num(v.dv01, 0) : "—"}</td>
        <td class="muted">${v.outstanding != null ? "$" + compact(v.outstanding) : "—"}</td>
      </tr>`;
    }).join("");
  } else if (ST.asset === "corps") {
    $("scBody").innerHTML = rows.map(r => {
      const icon = r.equityTicker ? logoImg(r.equityTicker, 18) : flagImg((r.countryCode || "").toLowerCase(), 16);
      return `<tr style="cursor:pointer" data-href="/bond.html?isin=${encodeURIComponent(r.isin)}">
        <td><b>${esc(r.isin)}</b></td>
        <td style="text-align:left"><span style="display:inline-flex;align-items:center;gap:6px">${icon}<span><b>${esc(r.issuer || r.shortName)}</b><div class="muted" style="font-size:11px">${esc(r.shortName || r.name)}</div></span></span></td>
        <td><span class="chip" style="font-size:11px">${esc(r.rating || "—")}</span></td>
        <td class="muted">${esc(r.currency)}</td>
        <td><b>${r.price != null ? num(r.price, 2) : "—"}</b></td>
        <td><b>${r.ytm != null ? num(r.ytm, 2) + "%" : "—"}</b></td>
        <td>${r.gSpread != null ? `${num(r.gSpread, 0)} bp` : "—"}</td>
        <td>${r.coupon != null ? num(r.coupon, 3) + "%" : "—"}</td>
        <td class="muted">${esc(r.maturity || "—")}</td>
        <td>${r.modDur != null ? num(r.modDur, 2) : "—"}</td>
        <td class="muted">${r.outstanding ? compact(r.outstanding) : "—"}</td>
      </tr>`;
    }).join("");
  } else {
    $("scBody").innerHTML = rows.map(r => {
      const v = r.v || {};
      const ch = v.regularMarketChangePercent, ytd = v.trailingYtdReturn, r1y = v.fiftyTwoWeekChangePercent;
      return `<tr style="cursor:pointer" data-href="${quoteUrl(r.s)}">
        <td><b>${esc(r.s)}</b></td>
        <td>${esc(r.n)}</td>
        <td class="muted">${esc(r.sec)}</td>
        <td>${v.regularMarketPrice != null ? num(v.regularMarketPrice, 2) : "—"}</td>
        <td class="${cls(ch)}">${ch != null ? `${ch >= 0 ? "+" : "−"}${num(Math.abs(ch), 2)}%` : "—"}</td>
        <td><b>${v.dividendYield != null ? num(v.dividendYield, 2) + "%" : "—"}</b></td>
        <td class="muted">${v.netExpenseRatio != null ? num(v.netExpenseRatio, 2) + "%" : "—"}</td>
        <td class="muted">${v.fundNetAssets != null ? "$" + compact(v.fundNetAssets) : "—"}</td>
        <td class="${cls(ytd)}">${ytd != null ? `${ytd >= 0 ? "+" : "−"}${num(Math.abs(ytd), 1)}%` : "—"}</td>
        <td class="${cls(r1y)}">${r1y != null ? `${r1y >= 0 ? "+" : "−"}${num(Math.abs(r1y), 1)}%` : "—"}</td>
        <td class="muted">${v.pctInvGrade != null ? num(v.pctInvGrade, 0) + "%" : "—"}</td>
        <td class="muted">${v.pctHighYield != null ? num(v.pctHighYield, 0) + "%" : "—"}</td>
      </tr>`;
    }).join("");
  }
}

async function runScreen() {
  $("scBody").innerHTML = `<tr><td colspan="13" class="empty">Loading…</td></tr>`;
  try {
    if (ST.asset === "corps") {
      const d = await getJSON("/api/bonds/corporates");
      ST.rows = d.rows || [];
      ST.total = d.count || ST.rows.length;
      $("scMeta").textContent = `${ST.total} Corporate & Sovereign Bonds · Börse Frankfurt / Onvista · ${d.asOf || ""}`;
      renderHead();
      renderRows();
      refetchIfStale(d, "corps", runScreen);
      return;
    }
    const r = await fetch("/api/screener/run", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify(payload()),
    });
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    ST.rows = d.rows || [];
    ST.total = d.total || ST.rows.length;
    const pDate = d.info?.priceDate ? ` · Prices ${d.info.priceDate}` : "";
    $("scMeta").textContent = `${ST.total} ${ST.asset === "ust" ? "US Treasuries" : "Bond ETFs"}${pDate}`;
    renderHead();
    renderRows();
    refetchIfStale(d, "screener", runScreen);
  } catch {
    $("scBody").innerHTML = `<tr><td colspan="13" class="empty">Failed to load screener universe.</td></tr>`;
  }
}

$("scAsset").addEventListener("click", e => {
  const b = e.target.closest("button[data-a]"); if (!b) return;
  ST.asset = b.dataset.a;
  ST.quick = "all";
  ST.sort = ST.asset === "ust" ? "years" : ST.asset === "corps" ? "ytm" : "fundNetAssets";
  ST.dir = ST.asset === "ust" ? "asc" : "desc";
  document.querySelectorAll("#scAsset button").forEach(x => x.classList.toggle("on", x === b));
  location.hash = ST.asset === "bondetfs" ? "#bond-etfs" : ST.asset === "corps" ? "#corporates" : "#treasuries";
  renderQuick();
  runScreen();
});

$("scMarket").addEventListener("click", e => {
  const b = e.target.closest("button[data-m]"); if (!b) return;
  ST.market = b.dataset.m;
  document.querySelectorAll("#scMarket button").forEach(x => x.classList.toggle("on", x === b));
  runScreen();
});

$("scQuick").addEventListener("click", e => {
  const b = e.target.closest("button[data-q]"); if (!b) return;
  const prev = ST.quick;
  ST.quick = b.dataset.q;
  renderQuick();
  if (ST.quick === "cheap" || prev === "cheap") runScreen();
  else renderRows();
});

$("scHead").addEventListener("click", e => {
  const b = e.target.closest("button[data-col]"); if (!b) return;
  const col = b.dataset.col;
  if (ST.sort === col) ST.dir = ST.dir === "asc" ? "desc" : "asc";
  else { ST.sort = col; ST.dir = ["s", "n", "sec", "fam", "years", "isin", "issuer", "maturity"].includes(col) ? "asc" : "desc"; }
  if (ST.asset === "corps") { renderHead(); renderRows(); }
  else runScreen();
});

$("scBody").addEventListener("click", e => {
  const tr = e.target.closest("tr[data-href]");
  if (tr) location.href = tr.dataset.href;
});

$("scQuery").addEventListener("input", () => renderRows());
["fYrMin", "fYrMax", "fYtmMin", "fYtmMax"].forEach(id => {
  $(id).addEventListener("input", () => {
    clearTimeout(ST.timer);
    ST.timer = setTimeout(runScreen, 300);
  });
});

$("scReset").onclick = () => {
  ["scQuery", "fYrMin", "fYrMax", "fYtmMin", "fYtmMax"].forEach(id => { $(id).value = ""; });
  ST.quick = "all";
  renderQuick();
  runScreen();
};

$("scCsv").onclick = async () => {
  const r = await fetch("/api/screener/csv", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload()),
  });
  if (!r.ok) return;
  const blob = await r.blob();
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `twill-${ST.asset}.csv`;
  a.click();
};

window.ScreenerPanel = {
  applyAction(act) {
    if (act.asset === "bondetfs" || act.asset === "ust") {
      ST.asset = act.asset;
      document.querySelectorAll("#scAsset button").forEach(x => x.classList.toggle("on", x.dataset.a === ST.asset));
    }
    if (act.market) ST.market = act.market;
    renderQuick();
    runScreen();
  },
};

initHeader();
marketOpen();
document.querySelectorAll("#scAsset button").forEach(x => x.classList.toggle("on", x.dataset.a === ST.asset));
renderQuick();
runScreen();
