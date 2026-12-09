import {$, cls, esc, getJSON, num, pct, refetchIfStale} from "/lib/format.js";
import {setPill} from "/lib/motion.js";
import {openExternal} from "/lib/news.js";

// Financials, Segments & Debt and Valuation (DCF) tabs on the Quote page (stocks only): quote.html?s=MSFT#financials.
// Full statements from Yahoo, segments and debt from SEC EDGAR, a driver-based three-statement forecast and a DCF that
// recompute as you type, and an Excel export with live formulas (xlsx_model.py). compute() below mirrors the Excel
// formulas: keep the two in step. Wrapped in a function so its names don't clash with quote.js; quote.js drives it
// through window.FinPanel.show(symbol, tab).
(() => {
let SYM = "";
const N = 5;  // forecast years
const F = {fin: null, sec: null, comps: null, a: null, defaults: null, tab: "fin", stmt: "income", period: "annual", out: null, loading: null};
const KEY = s => "dcf:v1:" + s;

// ---------- formatting
const fm = (v, d = 0) => v == null || !isFinite(v) ? "—" : Math.abs(v) < 0.5 / 10 ** d ? "–" : v < 0 ? `(${num(-v, d)})` : num(v, d);
const fp = (v, d = 1) => v == null || !isFinite(v) ? "—" : v < 0 ? `(${num(-v * 100, d)}%)` : num(v * 100, d) + "%";
const fx = v => v == null || !isFinite(v) ? "—" : num(v, 1) + "x";
const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const avg = xs => { const v = xs.filter(x => x != null && isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0; };
const safe = (a, b) => b ? a / b : 0;
const fyLabel = d => "FY" + d.slice(0, 4);
const qLabel = d => new Date(d + "T00:00:00").toLocaleDateString("en-CA", {month: "short", year: "numeric"});
function addYears(d, n) {  // "2026-06-30" -> "2027-06-30" (Feb 29 -> 28), like xlsx_model._add_years
  let [y, m, day] = d.split("-").map(Number); y += n; if (m === 2 && day === 29) day = 28;
  return `${y}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
const days = (a, b) => (Date.parse(a + "T00:00:00Z") - Date.parse(b + "T00:00:00Z")) / 86400000;
const today = () => new Date().toLocaleDateString("en-CA");

// ---------- SEC line matching (a fiscal year end can move a few days in 52/53-week years)
function matchVal(vals, d) {
  let best = null;
  for (const [k, v] of Object.entries(vals || {})) {
    const gap = Math.abs(days(k, d));
    if (gap <= 10 && (!best || gap < best[0])) best = [gap, v];
  }
  return best ? best[1] : null;
}
const lineKey = l => `${l.axis}|${l.member}`;
function lineRow(l) { return F.sec?.axes?.[l.axis]?.rows.find(r => r.member === l.member); }

// principal due in each forecast year (the 10-K's maturity table, matched by fiscal year), as the workbook's debt
// schedule reads it from the Debt sheet; 0 where the filing gives none
function maturities() {
  const d = F.sec?.available ? F.sec.debt || {} : {}, pe = F.sec?.periodEnd ? +F.sec.periodEnd.slice(0, 4) : null;
  const last = +F.fin.base.years.at(-1).slice(0, 4);
  return [...Array(N).keys()].map(k => { const n = last + k + 1 - pe; return pe != null && n >= 1 && n <= 5 ? d["y" + n] ?? 0 : 0; });
}

// ---------- defaults from history
function defaults() {
  const b = F.fin.base, B = b.lines, H = b.years.length, last = H - 1;
  const rec = (f, n = 3) => avg([...Array(Math.min(n, H)).keys()].map(k => f(last - k)));
  const cagrN = Math.min(3, H - 1);
  const cagr = cagrN > 0 && B.rev[last - cagrN] > 0 ? (B.rev[last] / B.rev[last - cagrN]) ** (1 / cagrN) - 1 : 0.05;
  const fade = (start, end) => [...Array(N).keys()].map(k => start + (end - start) * k / (N - 1));
  const g0 = clamp(cagr, -0.1, 0.3);
  const ca = i => B.ca[i] - B.cash[i] - B.ar[i] - B.inv[i], cl = i => B.cl[i] - B.ap[i] - B.debt_st[i];
  const flat = v => Array(N).fill(+v.toFixed(4));
  // interest rate on the average of opening and closing debt, as the debt schedule charges it
  const debtAvg = last > 0 ? (B.debt_st[last - 1] + B.debt_lt[last - 1] + B.debt_st[last] + B.debt_lt[last]) / 2 : 0;
  const kd = debtAvg > 0 ? clamp(B.int_exp[last] / debtAvg, 0, 0.15) : 0.05;
  const ky = last > 0 && B.cash[last - 1] > 0 ? clamp(B.int_inc[last] / B.cash[last - 1], 0, 0.08) : 0;
  const tax = clamp(rec(i => safe(B.tax[i], B.pretax[i])), 0, 0.35);
  const gp = i => B.rev[i] - B.cogs[i];
  const drivers = {
    growth: fade(g0, Math.min(g0, 0.04)).map(x => +x.toFixed(4)),
    gm: flat(safe(gp(last), B.rev[last])), rnd: flat(safe(B.rnd[last], B.rev[last])), sga: flat(safe(B.sga[last], B.rev[last])),
    oopex: flat(safe(gp(last) - B.rnd[last] - B.sga[last] - B.ebit[last], B.rev[last])),
    da: flat(safe(B.da[last], B.rev[last])), sbc: flat(safe(B.sbc[last], B.rev[last])),
    // capex is lumpy (build-out years): start at last year's ratio and fade to the 3-year average
    capex: fade(safe(B.capex[last], B.rev[last]), rec(i => safe(B.capex[i], B.rev[i]))).map(v => +v.toFixed(4)),
    acq: flat(0), tax: flat(tax),
    // working capital held at last year's ratios, so year one has no artificial swing in cash
    ar: flat(safe(B.ar[last], B.rev[last])), inv: flat(safe(B.inv[last], B.cogs[last])), oca: flat(safe(ca(last), B.rev[last])),
    ap: flat(safe(B.ap[last], B.cogs[last])), ocl: flat(safe(cl(last), B.rev[last])),
    div: flat(clamp(rec(i => safe(B.div[i], B.ni[i])), 0, 1.5)), buy: flat(clamp(rec(i => safe(B.buy[i], B.ni[i])), 0, 1.5)),
    // new debt: by default each year's maturities are refinanced, so debt stays flat
    kd: flat(kd), ky: flat(ky), issue: maturities().map(v => +v.toFixed(1)),
  };
  const rf = F.fin.rf?.value ?? 0.045;
  const shares = F.fin.sharesOut ? F.fin.sharesOut / 1e6 : B.shares[last];
  const leases = F.sec?.available && F.sec.debt?.financeLeases != null ? F.sec.debt.financeLeases : (F.fin.bridge?.leases || 0);
  // revenue build: by default the business segments, when they add up to reported revenue
  let lines = [];
  const segs = F.sec?.axes?.segment?.rows || [];
  const yr = b.years[last];
  const segVals = segs.map(r => matchVal(r.vals, yr)).filter(v => v != null);
  if (segVals.length >= 2 && segVals.length === segs.filter(r => matchVal(r.vals, yr) != null).length
      && Math.abs(segVals.reduce((a, x) => a + x, 0) / B.rev[last] - 1) < 0.01)
    lines = segs.filter(r => matchVal(r.vals, yr) != null).map(r => ({axis: "segment", member: r.member}));
  const lineGrowth = {};
  for (const l of lines) lineGrowth[lineKey(l)] = defaultLineGrowth(l);
  return {
    drivers, lines, lineGrowth, midyear: true, valDate: today(),
    wacc: {rf, rfSource: F.fin.rf?.source ? `${F.fin.rf.source}, ${F.fin.rf.date}` : "", beta: clamp(F.fin.beta ?? 1, 0.3, 3),
           erp: 0.0423, kdPre: kd || rf + 0.01, tax, wd: null},
    // exit multiple source, as in the workbook's G16: 1 = peer median LTM EV / EBITDA, 2 = peer median NTM, 3 = typed
    tv: {method: "gordon", g: 0.025, multiple: +clamp(F.fin.evEbitda ?? 12, 5, 30).toFixed(1), source: 1},
    bridge: {debt: B.debt_st[last] + B.debt_lt[last], leases, minority: F.fin.bridge?.minority || 0, cash: B.cash[last],
             shares, price: F.fin.price || 0},
  };
}
function defaultLineGrowth(l) {
  const r = lineRow(l), yrs = F.fin.base.years, last = yrs.length - 1;
  const now = r && matchVal(r.vals, yrs[last]), then = r && last >= 2 && matchVal(r.vals, yrs[last - 2]);
  const g0 = now && then > 0 ? clamp((now / then) ** 0.5 - 1, -0.2, 0.5) : 0.05;
  return [...Array(N).keys()].map(k => +(g0 + (Math.min(g0, 0.04) - g0) * k / (N - 1)).toFixed(4));
}

// ---------- the model (same formulas as the Excel workbook)
const KEYS = ["rev", "cogs", "gp", "rnd", "sga", "oopex", "ebit", "da", "ebitda", "int_exp", "int_inc", "onop", "pretax", "tax",
  "mino", "ni", "shares", "eps", "sbc", "capex", "acq", "div", "buy", "cash", "ar", "inv", "oca", "tca", "ppe", "gwi", "onca",
  "ta", "ap", "debt_st", "ocl", "tcl", "debt_lt", "oncl", "tl", "eq", "tle", "check", "nwc", "cfo", "cfi", "cff", "netchg", "cf_debt",
  "ds_open", "ds_repay", "ds_issue", "ds_close"];
// the exit EV / EBITDA in use: the peer median the source picks, or the typed multiple when that median is NM or
// the comps aren't loaded (the workbook's G13: IF(ISNUMBER(CHOOSE(G16, LTM, NTM, H16)), ..., H16))
const SRC_LABEL = {1: "peer median LTM", 2: "peer median NTM", 3: "typed"};
function multipleFor(a, comps) {
  const src = +a.tv.source || 1;
  const m = src === 1 ? comps?.median?.evEbitda : src === 2 ? comps?.median?.evEbitdaNtm : null;
  return m != null && isFinite(m) ? m : a.tv.multiple;
}
function compute(a) {
  const b = F.fin.base, B = b.lines, H = b.years.length, T = H + N, D = a.drivers;
  const x = Object.fromEntries(KEYS.map(k => [k, Array(T).fill(null)]));
  for (let i = 0; i < H; i++) {
    const v = k => B[k][i];
    x.rev[i] = v("rev"); x.cogs[i] = v("cogs"); x.gp[i] = x.rev[i] - x.cogs[i]; x.rnd[i] = v("rnd"); x.sga[i] = v("sga");
    x.ebit[i] = v("ebit"); x.oopex[i] = x.gp[i] - x.rnd[i] - x.sga[i] - x.ebit[i]; x.da[i] = v("da"); x.ebitda[i] = x.ebit[i] + x.da[i];
    x.int_exp[i] = v("int_exp"); x.int_inc[i] = v("int_inc"); x.pretax[i] = v("pretax");
    x.onop[i] = x.pretax[i] - x.ebit[i] + x.int_exp[i] - x.int_inc[i]; x.tax[i] = v("tax"); x.ni[i] = v("ni");
    x.mino[i] = x.pretax[i] - x.tax[i] - x.ni[i]; x.shares[i] = v("shares"); x.eps[i] = safe(x.ni[i], x.shares[i]);
    for (const k of ["sbc", "capex", "acq", "div", "buy", "cash", "ar", "inv", "ppe", "gwi", "ap", "debt_st", "debt_lt"]) x[k][i] = v(k);
    x.oca[i] = v("ca") - x.cash[i] - x.ar[i] - x.inv[i]; x.tca[i] = x.cash[i] + x.ar[i] + x.inv[i] + x.oca[i];
    x.onca[i] = v("ta") - x.tca[i] - x.ppe[i] - x.gwi[i]; x.ta[i] = x.tca[i] + x.ppe[i] + x.gwi[i] + x.onca[i];
    x.ocl[i] = v("cl") - x.ap[i] - x.debt_st[i]; x.tcl[i] = x.ap[i] + x.debt_st[i] + x.ocl[i];
    x.oncl[i] = v("tl") - x.tcl[i] - x.debt_lt[i]; x.tl[i] = x.tcl[i] + x.debt_lt[i] + x.oncl[i];
    x.eq[i] = x.ta[i] - x.tl[i]; x.tle[i] = x.tl[i] + x.eq[i]; x.check[i] = x.ta[i] - x.tle[i];
  }
  // revenue build
  let build = null;
  if (a.lines.length) {
    build = {lines: a.lines.map(l => {
      const r = lineRow(l), vals = Array(T).fill(null), g = a.lineGrowth[lineKey(l)] || Array(N).fill(0);
      for (let i = 0; i < H; i++) vals[i] = r ? matchVal(r.vals, b.years[i]) : null;
      for (let i = H; i < T; i++) vals[i] = (vals[i - 1] || 0) * (1 + g[i - H]);
      return {l, label: r?.label || l.member, vals};
    }), other: Array(T).fill(0), total: Array(T).fill(0)};
    for (let i = 0; i < T; i++) {
      const s = build.lines.reduce((acc, ln) => acc + (ln.vals[i] || 0), 0);
      build.other[i] = i < H ? x.rev[i] - s : build.other[i - 1];
      build.total[i] = s + build.other[i];
    }
  }
  const due = maturities();
  for (let i = 0; i < H; i++) x.ds_close[i] = x.debt_st[i] + x.debt_lt[i];
  for (let i = H; i < T; i++) {
    const k = i - H, d = key => D[key]?.[k] ?? 0, p = key => x[key][i - 1];
    // debt schedule: opening debt, less the principal due this year (never more than is owed), plus new issuance
    x.ds_open[i] = p("debt_st") + p("debt_lt"); x.ds_repay[i] = -Math.min(x.ds_open[i], due[k]); x.ds_issue[i] = d("issue");
    x.ds_close[i] = x.ds_open[i] + x.ds_repay[i] + x.ds_issue[i];
    x.rev[i] = build ? build.total[i] : p("rev") * (1 + d("growth"));
    x.cogs[i] = x.rev[i] * (1 - d("gm")); x.gp[i] = x.rev[i] - x.cogs[i];
    x.rnd[i] = x.rev[i] * d("rnd"); x.sga[i] = x.rev[i] * d("sga"); x.oopex[i] = x.rev[i] * d("oopex");
    x.ebit[i] = x.gp[i] - x.rnd[i] - x.sga[i] - x.oopex[i]; x.da[i] = x.rev[i] * d("da"); x.ebitda[i] = x.ebit[i] + x.da[i];
    x.int_exp[i] = (x.ds_open[i] + x.ds_close[i]) / 2 * d("kd"); x.int_inc[i] = p("cash") * d("ky"); x.onop[i] = 0;
    x.pretax[i] = x.ebit[i] - x.int_exp[i] + x.int_inc[i] + x.onop[i]; x.tax[i] = x.pretax[i] * d("tax"); x.mino[i] = 0;
    x.ni[i] = x.pretax[i] - x.tax[i] - x.mino[i]; x.shares[i] = p("shares"); x.eps[i] = safe(x.ni[i], x.shares[i]);
    x.sbc[i] = x.rev[i] * d("sbc"); x.capex[i] = x.rev[i] * d("capex"); x.acq[i] = x.rev[i] * d("acq");
    x.div[i] = x.ni[i] * d("div"); x.buy[i] = x.ni[i] * d("buy");
    x.ar[i] = x.rev[i] * d("ar"); x.inv[i] = x.cogs[i] * d("inv"); x.oca[i] = x.rev[i] * d("oca");
    x.ppe[i] = p("ppe") + x.capex[i] - x.da[i]; x.gwi[i] = p("gwi") + x.acq[i]; x.onca[i] = p("onca");
    x.ap[i] = x.cogs[i] * d("ap"); x.debt_st[i] = p("debt_st"); x.ocl[i] = x.rev[i] * d("ocl");
    x.debt_lt[i] = x.ds_close[i] - x.debt_st[i]; x.oncl[i] = p("oncl");
    x.nwc[i] = -((x.ar[i] + x.inv[i] + x.oca[i]) - (p("ar") + p("inv") + p("oca"))) + ((x.ap[i] + x.ocl[i]) - (p("ap") + p("ocl")));
    x.cfo[i] = x.ni[i] + x.da[i] + x.sbc[i] + x.nwc[i]; x.cfi[i] = -x.capex[i] - x.acq[i];
    x.cf_debt[i] = x.ds_repay[i] + x.ds_issue[i]; x.cff[i] = x.cf_debt[i] - x.div[i] - x.buy[i]; x.netchg[i] = x.cfo[i] + x.cfi[i] + x.cff[i];
    x.cash[i] = p("cash") + x.netchg[i];
    x.tca[i] = x.cash[i] + x.ar[i] + x.inv[i] + x.oca[i]; x.ta[i] = x.tca[i] + x.ppe[i] + x.gwi[i] + x.onca[i];
    x.tcl[i] = x.ap[i] + x.debt_st[i] + x.ocl[i]; x.tl[i] = x.tcl[i] + x.debt_lt[i] + x.oncl[i];
    x.eq[i] = p("eq") + x.ni[i] + x.sbc[i] - x.div[i] - x.buy[i]; x.tle[i] = x.tl[i] + x.eq[i]; x.check[i] = x.ta[i] - x.tle[i];
  }
  // WACC
  const w = a.wacc, br = a.bridge;
  const ke = w.rf + w.beta * w.erp, kdA = w.kdPre * (1 - w.tax);
  const E = br.price * br.shares, Dv = br.debt + br.leases, wdm = safe(Dv, E + Dv);
  const wd = w.wd == null || w.wd === "" ? wdm : w.wd, wacc = (1 - wd) * ke + wd * kdA;
  // DCF
  const yrs = b.years, fye = [...Array(N).keys()].map(k => addYears(yrs[H - 1], k + 1));
  const u = [...Array(N).keys()].map(k => {
    const i = H + k, t = D.tax[k], nopat = x.ebit[i] * (1 - t);
    return {fye: fye[k], ebit: x.ebit[i], t, nopat, da: x.da[i], capex: -x.capex[i], nwc: x.nwc[i],
            ufcf: nopat + x.da[i] - x.capex[i] + x.nwc[i], ebitda: x.ebitda[i]};
  });
  let end = 0;
  u.forEach((r, k) => {
    r.frac = k === 0 ? clamp(days(r.fye, a.valDate) / 365, 0, 1) : 1;
    end += r.frac; r.end = end;
    r.period = a.midyear ? r.end - r.frac / 2 : r.end;
  });
  const value = (wv, tvFn) => {
    const pv = u.reduce((s, r) => s + r.ufcf * r.frac / (1 + wv) ** r.period, 0);
    const tvPv = tvFn(wv) / (1 + wv) ** u[N - 1].end;
    const ev = pv + tvPv;
    return {pv, tvPv, ev, per: safe(ev - br.debt - br.leases - br.minority + br.cash, br.shares)};
  };
  const last = u[N - 1];
  const tvG = (wv, g = a.tv.g) => last.ufcf * (1 + g) / (wv - g);
  const mult = multipleFor(a, F.comps);
  const tvX = (wv, m = mult) => last.ebitda * m;
  const vg = value(wacc, tvG), vx = value(wacc, tvX);
  const pick = {gordon: vg, exit: vx, avg: {ev: (vg.ev + vx.ev) / 2, tvPv: (vg.tvPv + vx.tvPv) / 2, pv: vg.pv}}[a.tv.method] || vg;
  const equity = pick.ev - br.debt - br.leases - br.minority + br.cash;
  const per = safe(equity, br.shares);
  const sens = (fn, colVals) => [-3, -2, -1, 0, 1, 2, 3].map(s => {
    const wv = wacc + s * 0.005;
    return {w: wv, vals: colVals.map(c => { const r = value(wv, v => fn(v, c)).per; return isFinite(r) ? r : null; })};
  });
  const gCols = [-2, -1, 0, 1, 2].map(s => a.tv.g + s * 0.005), xCols = [-2, -1, 0, 1, 2].map(s => mult + s);
  return {mult, x, build, H, T, fye, u, ke, kdA, wdm, wd, wacc, E, Dv, vg, vx, pick, equity, per,
          upside: safe(per, br.price) - 1, tvG: tvG(wacc), tvX: tvX(wacc),
          impliedMult: safe(tvG(wacc), last.ebitda), impliedG: (tvX(wacc) * wacc - last.ufcf) / (tvX(wacc) + last.ufcf),
          sensG: {cols: gCols, rows: sens(tvG, gCols)}, sensX: {cols: xCols, rows: sens(tvX, xCols)}};
}

// ---------- page head
function renderHead() {
  const f = F.fin;
  $("fAsOf").textContent = f.asOf ? "Statements pulled " + new Date(f.asOf).toLocaleString("en-CA", {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"}) : "";
  $("xlsBtn").title = "Export the model to Excel" + ($("fAsOf").textContent ? ` (${$("fAsOf").textContent.toLowerCase()})` : "");
  const notes = [];
  if (f.financialSector) notes.push("This is a financial company (bank, insurer or broker). A free-cash-flow DCF doesn't suit it: read the statements, and treat the model as rough.");
  if (f.base?.missing?.length) notes.push("Yahoo doesn't report " + f.base.missing.join(", ") + " for this company; those lines are zero in the model.");
  if (f.cdr) notes.push(`${SYM} is a Canadian depositary receipt of ${f.cdr.under}. The model values the company with ${f.cdr.under}'s beta and EV/EBITDA, and counts its ${num(f.cdr.underShares / 1e6, 0)}M shares as ${num(f.sharesOut / 1e6, 0)}M CDRs (÷ ${f.cdr.ratio.toFixed(4)}, the CDR/share price ratio when the statements were pulled), so every value is per CDR and compares with the CDR's price. CDRs are currency-hedged, so no exchange rate is needed.`);
  else if (f.financialCurrency && f.financialCurrency !== f.currency) notes.push(`Statements are in ${f.financialCurrency} but the stock trades in ${f.currency}: convert the share price before comparing the implied value.`);
  $("fNote").hidden = !notes.length;
  $("fNote").innerHTML = notes.map(esc).join("<br>");
}

// ---------- Financials tab
function renderStatement() {
  const st = F.fin[F.period][F.stmt];
  const q = F.period === "quarterly";
  if (!st.cols.length) { $("finTable").innerHTML = `<tr><td class="empty">Yahoo has no ${F.period} data for this statement.</td></tr>`; return; }
  const cols = st.cols.map(d => q ? qLabel(d) : fyLabel(d));
  const cell = (v, unit) => v == null ? "—" : unit === "ps" ? fm(v, 2) : unit === "pct" ? fp(v) : fm(v / 1e6, 0);
  $("finTable").innerHTML = `<thead><tr><th></th>${cols.map(c => `<th>${esc(c)}</th>`).join("")}</tr></thead><tbody>`
    + st.rows.map(r => r.head ? `<tr class="h"><td colspan="${cols.length + 1}">${esc(r.head)}</td></tr>`
      : `<tr class="${r.bold ? "b" : ""}"><td style="padding-left:${10 + 16 * (r.indent || 0)}px">${esc(r.label)}</td>${r.vals.map(v => `<td>${cell(v, r.unit)}</td>`).join("")}</tr>`).join("")
    + "</tbody>";
  $("finNote").textContent = `${F.fin.financialCurrency || ""} millions except per-share figures; shares in millions. Source: Yahoo Finance. Lines Yahoo reports that aren't in the standard layout are listed at the end.`;
}

// ---------- Segments tab
function renderSegments() {
  const s = F.sec;
  if (!s) { $("segBody").innerHTML = `<div class="card empty">Loading SEC filings…</div>`; return; }
  if (!s.available) {
    $("segBody").innerHTML = `<div class="card empty">${esc(s.reason || "No SEC data.")} The model will forecast total revenue, and the Excel export leaves out the Segments and Debt sheets.</div>`;
    return;
  }
  const years = s.years, yrsModel = F.fin.base.years, lastModel = yrsModel[yrsModel.length - 1];
  const chosen = new Set(F.a.lines.map(lineKey));
  const table = (title, axis, rows, pick) => `<section class="card"><div class="card-h"><h2>${esc(title)}</h2>${pick ? `<span class="muted">Tick lines to build revenue from them</span>` : ""}</div>
    <div class="f-scroll"><table class="fin"><thead><tr>${pick ? "<th></th>" : ""}<th></th>${years.map(y => `<th>${fyLabel(y)}</th>`).join("")}</tr></thead><tbody>
    ${rows.map(r => {
      const usable = pick && matchVal(r.vals, lastModel) != null, k = `${axis}|${r.member}`;
      return `<tr>${pick ? `<td class="ck">${usable ? `<input type="checkbox" data-line="${esc(k)}" ${chosen.has(k) ? "checked" : ""} aria-label="Use ${esc(r.label)}">` : ""}</td>` : ""}<td>${esc(r.label)}</td>${years.map(y => `<td>${fm(r.vals[y])}</td>`).join("")}</tr>`;
    }).join("")}</tbody></table></div>
    ${axis === "product" ? `<div class="footnote">Companies tag parents and their parts on this axis, so rows overlap: pick lines that don't double count.</div>` : ""}</section>`;
  const ax = s.axes || {};
  let html = "";
  if (ax.segment) html += table("Revenue by business segment", "segment", ax.segment.rows, true);
  if (s.segmentOI?.length) {
    const marg = s.segmentOI.map(r => {
      const rev = ax.segment?.rows.find(x => x.member === r.member);
      return {...r, label: r.label + " – margin", vals: Object.fromEntries(Object.entries(r.vals).map(([y, v]) => [y, rev?.vals[y] ? v / rev.vals[y] * 100 : null]))};
    });
    html += table("Operating income by segment", "oi", s.segmentOI, false).replace("</tbody>",
      marg.map(r => `<tr class="muted-row"><td>${esc(r.label)}</td>${years.map(y => `<td>${r.vals[y] == null ? "—" : num(r.vals[y], 1) + "%"}</td>`).join("")}</tr>`).join("") + "</tbody>");
  }
  if (ax.product) html += table("Revenue by product / service", "product", ax.product.rows, true);
  if (ax.geography) html += table("Revenue by geography", "geography", ax.geography.rows, true);
  if (!html) html = `<div class="card empty">${esc(s.company)}'s filings don't tag revenue by segment, product or geography.</div>`;
  const d = s.debt || {};
  if (Object.keys(d).length) {
    const yr = +s.periodEnd.slice(0, 4);
    const mats = [["y1", 1], ["y2", 2], ["y3", 3], ["y4", 4], ["y5", 5]].filter(([k]) => d[k] != null).map(([k, n]) => [`FY${yr + n}`, d[k]]);
    if (d.after != null) mats.push([`FY${yr + 6}+`, d.after]);
    const other = [["longTermDebt", "Long-term debt, carrying value (incl. current)"], ["commercialPaper", "Commercial paper"],
      ["shortTermBorrowings", "Short-term borrowings"], ["financeLeases", "Finance lease liabilities"], ["operatingLeases", "Operating lease liabilities"]]
      .filter(([k]) => d[k] != null);
    html += `<section class="card"><div class="card-h"><h2>Debt</h2><span class="muted">${s.periodEnd} · $M</span></div><div class="debt-grid">
      ${mats.length ? `<div><div class="muted">Principal due</div><div class="kv">${mats.map(([k, v]) => `<div>${k}<b>${fm(v)}</b></div>`).join("")}</div></div>` : ""}
      <div><div class="muted">Balances</div><div class="kv">${other.map(([k, l]) => `<div>${l}<b>${fm(d[k])}</b></div>`).join("")}</div></div></div>
      <div class="footnote">The model's debt schedule repays these maturities each year and adds the new debt issuance driver (by default the maturities are refinanced, so debt stays flat). Finance leases are subtracted in the EV bridge; operating leases aren't, because their cost is already in EBIT.</div></section>`;
  }
  html += `<div class="footnote src">Source: SEC EDGAR XBRL for ${esc(s.company)} (CIK ${s.cik}) · ${s.filings.map(f => `<a href="#" data-open="${esc(f.url)}">${esc(f.form)} ${esc(f.period)}</a>`).join(" · ")}</div>`;
  $("segBody").innerHTML = html;
  $("segBody").querySelectorAll("input[data-line]").forEach(cb => cb.onchange = () => {
    const [axis, member] = cb.dataset.line.split("|");
    if (cb.checked) {
      F.a.lines.push({axis, member});
      F.a.lineGrowth[cb.dataset.line] ||= defaultLineGrowth({axis, member});
    } else F.a.lines = F.a.lines.filter(l => lineKey(l) !== cb.dataset.line);
    save(); renderModel(true);
  });
  $("segBody").querySelectorAll("a[data-open]").forEach(a => a.onclick = e => { e.preventDefault(); openExternal(a.dataset.open); });
}

// ---------- Model & DCF tab
const DRIVERS = [["growth", "Revenue growth"], ["gm", "Gross margin"], ["rnd", "R&D % revenue"], ["sga", "SG&A % revenue"],
  ["oopex", "Other operating expenses % revenue"], ["da", "D&A % revenue"], ["sbc", "Stock-based comp % revenue"],
  ["capex", "Capex % revenue"], ["acq", "Acquisitions % revenue"], ["tax", "Effective tax rate"],
  ["ar", "Receivables % revenue"], ["inv", "Inventory % cost of revenue"], ["oca", "Other current assets % revenue"],
  ["ap", "Payables % cost of revenue"], ["ocl", "Other current liabilities % revenue"], ["div", "Dividends % net income"],
  ["buy", "Buybacks % net income"], ["kd", "Interest rate on debt (average balance)"], ["ky", "Interest yield on cash"], ["issue", "New debt issuance ($M)"]];
function histRatio(key, x, i) {
  const p = k => x[k][i - 1];
  switch (key) {
    case "growth": return i ? safe(x.rev[i], p("rev")) - 1 : null;
    case "gm": return safe(x.gp[i], x.rev[i]);
    case "tax": return safe(x.tax[i], x.pretax[i]);
    case "inv": case "ap": return safe(x[key][i], x.cogs[i]);
    case "div": case "buy": return safe(x[key][i], x.ni[i]);
    case "kd": return i ? safe(x.int_exp[i], (p("debt_st") + p("debt_lt") + x.debt_st[i] + x.debt_lt[i]) / 2) : null;
    case "ky": return i ? safe(x.int_inc[i], p("cash")) : null;
    case "issue": return null;  // the statements report only the net change in debt
    default: return safe(x[key][i], x.rev[i]);
  }
}
const yearHead = o => `<thead><tr><th></th>${F.fin.base.years.map(d => `<th>${fyLabel(d)}A</th>`).join("")}${o.fye.map(d => `<th class="fc">${fyLabel(d)}E</th>`).join("")}</tr></thead>`;
const inp = (attr, v, pctv = true) => `<input class="cell-in" ${attr} value="${v == null ? "" : pctv ? +(v * 100).toFixed(2) : +(+v).toFixed(1)}" inputmode="decimal">`;

function renderInputs() {
  const o = F.out, a = F.a, H = o.H;
  $("drvTable").innerHTML = yearHead(o) + "<tbody>" + DRIVERS.map(([k, label]) => {
    const isPct = k !== "issue";
    const hist = [...Array(H).keys()].map(i => { const v = histRatio(k, o.x, i); return `<td>${v == null ? "" : isPct ? fp(v) : fm(v)}</td>`; }).join("");
    const fc = k === "growth" && a.lines.length
      ? [...Array(N).keys()].map(j => `<td class="fc">${fp(histRatio("growth", o.x, H + j))}</td>`).join("")
      : a.drivers[k].map((v, j) => `<td class="fc">${inp(`data-d="${k}" data-j="${j}"`, v, isPct)}</td>`).join("");
    return `<tr><td>${esc(label)}${k === "growth" && a.lines.length ? ' <span class="muted">(from revenue build)</span>' : ""}</td>${hist}${fc}</tr>`;
  }).join("") + "</tbody>";
  $("drvTable").querySelectorAll("input[data-d]").forEach(el => el.oninput = () => {
    const v = parseFloat(el.value);
    if (!isFinite(v)) return;
    a.drivers[el.dataset.d][+el.dataset.j] = el.dataset.d === "issue" ? v : v / 100;
    save(); renderOutputs();
  });
  // revenue build growth inputs
  $("buildCard").hidden = !o.build;
  if (o.build) {
    $("buildTable").innerHTML = yearHead(o) + "<tbody>" + o.build.lines.map(ln => {
      const k = lineKey(ln.l), g = a.lineGrowth[k];
      return `<tr class="b"><td>${esc(ln.label)} <span class="muted">${esc(ln.l.axis)}</span></td>${ln.vals.map((v, i) => `<td class="${i >= H ? "fc" : ""}" data-bv="${esc(k)}|${i}">${fm(v)}</td>`).join("")}</tr>
        <tr><td class="sub">Growth</td>${[...Array(H).keys()].map(i => `<td class="muted">${i && ln.vals[i - 1] ? fp(ln.vals[i] / ln.vals[i - 1] - 1) : ""}</td>`).join("")}${g.map((v, j) => `<td class="fc">${inp(`data-g="${esc(k)}" data-j="${j}"`, v)}</td>`).join("")}</tr>`;
    }).join("") + `<tr><td>Other / unallocated</td>${o.build.other.map((v, i) => `<td class="${i >= H ? "fc" : ""}" data-bo="${i}">${fm(v)}</td>`).join("")}</tr>
      <tr class="b t"><td>Total revenue</td>${o.build.total.map((v, i) => `<td class="${i >= H ? "fc" : ""}" data-bt="${i}">${fm(v)}</td>`).join("")}</tr></tbody>`;
    $("buildTable").querySelectorAll("input[data-g]").forEach(el => el.oninput = () => {
      const v = parseFloat(el.value);
      if (!isFinite(v)) return;
      a.lineGrowth[el.dataset.g][+el.dataset.j] = v / 100;
      save(); renderOutputs();
    });
  }
  // WACC + terminal forms
  const w = a.wacc, br = a.bridge;
  const field = (label, attr, v, pctv = true, note = "") => `<label><span>${label}${note ? ` <i class="muted">${note}</i>` : ""}</span>${inp(attr, v, pctv)}</label>`;
  $("waccForm").innerHTML = field("Risk-free rate", 'data-w="rf"', w.rf) + field("Beta", 'data-w="beta" data-raw="1"', w.beta, false)
    + field("Equity risk premium", 'data-w="erp"', w.erp) + `<label><span>Cost of equity</span><b id="wKe"></b></label>`
    + field("Pre-tax cost of debt", 'data-w="kdPre"', w.kdPre) + field("Tax rate", 'data-w="tax"', w.tax)
    + field("Target debt weight", 'data-w="wd"', w.wd, true, "blank = market") + `<label><span>Debt weight used</span><b id="wWd"></b></label>`;
  $("waccForm").querySelector('[data-w="beta"]').value = (+w.beta).toFixed(2);
  $("tvForm").innerHTML = field("Terminal growth", 'data-t="g"', a.tv.g)
    + `<label><span>Exit multiple from</span><div class="seg sm" id="multSrc"><button data-s="1">Peer LTM</button><button data-s="2">Peer NTM</button><button data-s="3">Typed</button></div></label>`
    + field("Typed exit EV / EBITDA", 'data-t="multiple" data-raw="1"', a.tv.multiple, false)
    + `<label><span>Exit EV / EBITDA used</span><b id="multUsed"></b></label>`
    + `<label><span>Valuation date</span><input class="cell-in date" type="date" id="valDate" value="${a.valDate}"></label>`
    + `<label><span>Mid-year discounting</span><input type="checkbox" id="midyear" ${a.midyear ? "checked" : ""}></label>`
    + field("Debt ($M)", 'data-b="debt" data-raw="1"', br.debt, false) + field("Lease liabilities ($M)", 'data-b="leases" data-raw="1"', br.leases, false)
    + field("Minority interest ($M)", 'data-b="minority" data-raw="1"', br.minority, false) + field("Cash & ST investments ($M)", 'data-b="cash" data-raw="1"', br.cash, false)
    + field("Shares outstanding (M)", 'data-b="shares" data-raw="1"', br.shares, false) + field("Share price", 'data-b="price" data-raw="1"', br.price, false);
  $("tvForm").querySelector('[data-b="price"]').value = (+br.price).toFixed(2);
  const bind = (sel, obj, attr) => document.querySelectorAll(sel).forEach(el => el.oninput = () => {
    const raw = el.value.trim(), k = el.dataset[attr];
    if (raw === "" && k === "wd") obj[k] = null;
    else { const v = parseFloat(raw); if (!isFinite(v)) return; obj[k] = el.dataset.raw ? v : v / 100; }
    save(); renderOutputs();
  });
  bind("#waccForm input[data-w]", w, "w"); bind("#tvForm input[data-t]", a.tv, "t"); bind("#tvForm input[data-b]", br, "b");
  $("valDate").onchange = () => { if ($("valDate").value) { a.valDate = $("valDate").value; save(); renderOutputs(); } };
  $("midyear").onchange = () => { a.midyear = $("midyear").checked; save(); renderOutputs(); };
  $("multSrc").querySelectorAll("button").forEach(b => b.onclick = () => { a.tv.source = +b.dataset.s; save(); renderOutputs(); });
  $("tvMethod").querySelectorAll("button").forEach(b => { b.classList.toggle("on", b.dataset.m === a.tv.method);
    b.onclick = () => { a.tv.method = b.dataset.m; $("tvMethod").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); save(); renderOutputs(); }; });
  $("wNote").textContent = w.rfSource ? `Risk-free: ${w.rfSource}. ERP default: NYU Stern Jan-2026 US ERP (4.23%, as in your MSFT model). Beta: Yahoo.` : "";
}

function renderOutputs() {
  const o = F.out = compute(F.a), a = F.a, x = o.x, H = o.H;
  // valuation card
  $("vPrice").textContent = isFinite(o.per) ? num(o.per) : "—";
  setPill($("vUp"), isFinite(o.upside) ? pct(o.upside * 100) : "—", cls(o.upside));
  $("vCur").textContent = `vs ${num(a.bridge.price)} ${F.fin.currency || ""}`;
  const tvShare = safe(o.pick.tvPv, o.pick.ev);
  $("vStats").innerHTML = [["Enterprise value ($M)", fm(o.pick.ev)], ["Equity value ($M)", fm(o.equity)],
    ["PV of forecast FCF", fm(o.vg.pv)], ["Terminal value % of EV", fp(tvShare)],
    ["EV – perpetuity", fm(o.vg.ev)], ["EV – exit multiple", fm(o.vx.ev)],
    ["Exit multiple implied by perpetuity", fx(o.impliedMult)], ["Growth implied by exit multiple", fp(o.impliedG)]]
    .map(([k, v]) => `<div>${k}<b>${v}</b></div>`).join("");
  $("wOut").textContent = fp(o.wacc, 2);
  if ($("multSrc")) {
    const src = +a.tv.source || 1, med = src === 1 ? F.comps?.median?.evEbitda : src === 2 ? F.comps?.median?.evEbitdaNtm : null;
    const fell = src !== 3 && (med == null || !isFinite(med));
    $("multSrc").querySelectorAll("button").forEach(b => b.classList.toggle("on", +b.dataset.s === src));
    $("tvForm").querySelector('[data-t="multiple"]').disabled = src !== 3;
    $("multUsed").textContent = `${fx(o.mult)} · ${fell ? (F.comps ? "typed (peer median is NM)" : F.comps === false ? "typed (no peer comps)" : "typed (peers loading…)") : SRC_LABEL[src]}`;
  }
  if ($("wKe")) { $("wKe").textContent = fp(o.ke, 2); $("wWd").textContent = fp(o.wd); }
  if (a.tv.g >= o.wacc) $("wOut").textContent += " ≤ g!";
  // projections
  const rows = [["h", "Income statement"], ["rev", "Revenue", 1], ["gp", "Gross profit"], ["ebit", "EBIT", 1], ["%ebit", "EBIT margin"],
    ["ebitda", "EBITDA"], ["int_exp", "Interest expense"], ["int_inc", "Interest income"], ["pretax", "Pre-tax income"], ["tax", "Tax"],
    ["ni", "Net income", 1], ["eps", "Diluted EPS"],
    ["h", "Cash flow (projected)"], ["nwc", "Change in working capital"], ["cfo", "Cash from operations", 1], ["capex", "Capex"],
    ["acq", "Acquisitions"], ["div", "Dividends"], ["buy", "Buybacks"], ["netchg", "Net change in cash", 1],
    ["h", "Balance sheet"], ["cash", "Cash & ST investments"], ["tca", "Total current assets"], ["ppe", "Net PP&E"], ["ta", "Total assets", 1],
    ["debt", "Total debt"], ["tl", "Total liabilities"], ["eq", "Total equity", 1], ["check", "Balance check"],
    ["h", "Debt schedule"], ["ds_open", "Opening debt"], ["ds_repay", "Scheduled principal repayments"], ["ds_issue", "New debt issuance"],
    ["ds_close", "Closing debt", 1], ["int_exp", "Interest expense (average debt × rate)"],
    ["h", "Unlevered free cash flow"], ["u:nopat", "NOPAT"], ["u:da", "Plus: D&A"], ["u:capex", "Less: capex"], ["u:nwc", "Change in working capital (cash effect)"],
    ["u:ufcf", "Unlevered FCF", 1], ["u:period", "Discount period"], ["u:pv", "PV of FCF", 1]];
  const colsN = H + N;
  $("projTable").innerHTML = yearHead(o) + "<tbody>" + rows.map(([k, label, bold]) => {
    if (k === "h") return `<tr class="h"><td colspan="${colsN + 1}">${label}</td></tr>`;
    let vals;
    if (k.startsWith("u:")) {
      const f = k.slice(2);
      vals = Array(H).fill(null).concat(o.u.map(r => f === "pv" ? r.ufcf * r.frac / (1 + o.wacc) ** r.period : r[f]));
      return `<tr class="${bold ? "b" : ""}"><td>${label}</td>${vals.map((v, i) => `<td class="${i >= H ? "fc" : ""}">${v == null ? "" : f === "period" ? num(v, 2) : fm(v)}</td>`).join("")}</tr>`;
    }
    if (k === "%ebit") vals = x.ebit.map((v, i) => safe(v, x.rev[i]));
    else if (k === "debt") vals = x.debt_st.map((v, i) => v + x.debt_lt[i]);
    else vals = x[k];
    const f = v => v == null ? "" : k === "%ebit" ? fp(v) : k === "eps" ? fm(v, 2) : k === "check" ? (Math.abs(v) < 0.01 ? "✓" : fm(v, 2)) : fm(v);
    const neg = ["capex", "acq", "div", "buy"].includes(k) ? -1 : 1;
    return `<tr class="${bold ? "b" : ""}"><td>${label}</td>${vals.map((v, i) => `<td class="${i >= H ? "fc" : ""}">${["nwc", "cfo", "netchg"].includes(k) && i < H ? "" : f(v == null ? null : v * neg)}</td>`).join("")}</tr>`;
  }).join("") + "</tbody>";
  const bad = x.check.some(v => Math.abs(v) > 0.01);
  $("checkNote").textContent = bad ? "Balance sheet doesn't balance – check the inputs" : "Balance sheet balances in every year ✓";
  $("checkNote").className = bad ? "down" : "muted";
  // live revenue build cells
  if (o.build) {
    o.build.lines.forEach(ln => ln.vals.forEach((v, i) => { const c = $("buildTable").querySelector(`[data-bv="${CSS.escape(lineKey(ln.l) + "|" + i)}"]`); if (c) c.textContent = fm(v); }));
    o.build.other.forEach((v, i) => { const c = $("buildTable").querySelector(`[data-bo="${i}"]`); if (c) c.textContent = fm(v); });
    o.build.total.forEach((v, i) => { const c = $("buildTable").querySelector(`[data-bt="${i}"]`); if (c) c.textContent = fm(v); });
  }
  if (a.lines.length) {  // growth row in the drivers table is an output then
    const r = $("drvTable").querySelector("tbody tr");
    if (r) [...r.children].slice(1 + H).forEach((td, j) => { td.textContent = fp(histRatio("growth", x, H + j)); });
  }
  // sensitivities
  const sensTable = (s, colFmt) => `<thead><tr><th>WACC</th>${s.cols.map(c => `<th>${colFmt(c)}</th>`).join("")}</tr></thead><tbody>`
    + s.rows.map((r, k) => `<tr><td class="b">${fp(r.w)}</td>${r.vals.map((v, j) => `<td class="${k === 3 && j === 2 ? "mid" : ""} ${v != null && v > a.bridge.price ? "up" : "down"}">${v == null ? "—" : num(v)}</td>`).join("")}</tr>`).join("") + "</tbody>";
  $("sensG").innerHTML = sensTable(o.sensG, c => fp(c));
  $("sensX").innerHTML = sensTable(o.sensX, c => fx(c));
}
function renderModel(rebuildInputs) {
  F.out = compute(F.a);
  if (rebuildInputs) renderInputs();
  renderOutputs();
}

// ---------- state
function save() {
  const {symbol, ...rest} = F.a;
  localStorage.setItem(KEY(SYM), JSON.stringify({...rest, lastFY: F.fin.base.years.at(-1)}));
}
function load() {
  F.defaults = defaults();
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(KEY(SYM))); } catch { /* ignore */ }
  // a new fiscal year (a new 10-K) resets to fresh defaults; otherwise keep your edits
  if (saved && saved.lastFY === F.fin.base.years.at(-1)) {
    const d = F.defaults;
    // models saved before the debt schedule had a net issuance driver: the same net change is that plus the maturities
    if (saved.drivers?.debt && !saved.drivers.issue) saved.drivers.issue = saved.drivers.debt.map((v, k) => +(v + d.drivers.issue[k]).toFixed(1));
    if (saved.drivers) delete saved.drivers.debt;
    F.a = {...d, ...saved, drivers: {...d.drivers, ...saved.drivers}, wacc: {...d.wacc, ...saved.wacc},
           tv: {...d.tv, ...saved.tv}, bridge: {...d.bridge, ...saved.bridge}, lineGrowth: {...saved.lineGrowth}};
    delete F.a.lastFY;
  } else F.a = structuredClone(F.defaults);
  F.a.symbol = SYM;
}

// ---------- tabs and loading
function showTab(t) {
  F.tab = t;
  for (const k of ["fin", "seg", "dcf"]) $("tab-" + k).hidden = k !== t || !F.fin?.equity;
  if (t === "dcf" && F.fin?.equity) window.ValHist?.show(SYM);  // valhist.js: loads on first view of the tab
}
async function exportXlsx() {
  const btn = $("xlsBtn"), label = btn.innerHTML;  // innerHTML: the label has a part narrow screens hide
  btn.disabled = true; btn.textContent = "Building workbook…";
  try {
    // the Comps tab's own peer list, so the workbook's comps sheet (and the exit multiple it feeds) match the page
    const body = {...F.a, peers: localStorage.getItem("comps:peers:" + SYM) || ""};
    const r = await fetch("/api/dcf/export", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.statusText);
    const blob = await r.blob(), name = (r.headers.get("Content-Disposition") || "").match(/filename="([^"]+)"/)?.[1] || `${SYM}_Model.xlsx`;
    const el = document.createElement("a");
    el.href = URL.createObjectURL(blob); el.download = name; document.body.append(el); el.click();
    setTimeout(() => { URL.revokeObjectURL(el.href); el.remove(); }, 2000);
    btn.textContent = "Downloaded ✓"; setTimeout(() => { btn.innerHTML = label; }, 1800);
  } catch (e) {
    btn.textContent = "Export failed: " + (e.message || "error"); setTimeout(() => { btn.innerHTML = label; }, 2500);
  } finally { btn.disabled = false; }
}
async function loadAll() {
  $("fError").hidden = false; $("fError").className = "card empty"; $("fError").textContent = `Loading ${SYM}'s financial statements…`;
  let fin;
  try { fin = await getJSON("/api/dcf/financials?symbol=" + encodeURIComponent(SYM)); }
  catch { $("fError").className = "error card"; $("fError").textContent = `Couldn't load financials for ${SYM}.`; return; }
  $("fError").hidden = true; $("fError").className = "error card";
  if (!fin.equity) {
    $("fError").hidden = false;
    const kind = {ETF: "an ETF", MUTUALFUND: "a fund", INDEX: "an index", CURRENCY: "a currency", CRYPTOCURRENCY: "a crypto asset",
                  FUTURE: "a futures contract"}[fin.quoteType] || "not a stock";
    $("fError").textContent = `Financials and valuation are for stocks only. ${SYM} is ${kind}.`;
    return;
  }
  F.fin = fin;
  showTab(F.tab);
  if (!fin.base?.years?.length) {
    renderHead(); renderStatement();
    $("fError").hidden = false; $("fError").textContent = "Yahoo doesn't have complete annual statements for this company, so the model can't be built.";
    return;
  }
  renderHead(); renderStatement();
  // SEC data first (it sets default lines and lease figures), but don't hold the page for it
  const secP = getJSON("/api/dcf/sec?symbol=" + encodeURIComponent(SYM)).catch(() => ({available: false, reason: "SEC EDGAR didn't answer."}));
  const sec = await Promise.race([secP, new Promise(r => setTimeout(() => r(null), 2500))]);
  F.sec = sec;
  load(); renderSegments(); renderModel(true);
  $("xlsBtn").disabled = false;
  if (!sec) {
    F.sec = await secP;
    const hadSaved = !!localStorage.getItem(KEY(SYM));
    if (!hadSaved) load();  // fresh defaults now that segments and leases are known
    renderSegments(); renderModel(true);
  }
  loadComps();
  const pend = window.consumeAiAction?.("update_dcf");
  if (pend && (!pend.symbol || pend.symbol.toUpperCase() === SYM)) applyDcfAction(pend);
  refetchIfStale(fin, "dcf-fin", refreshFin, 8000);
}
async function loadComps() {  // peer medians for the exit multiple (same request and peers as the Comps tab)
  const peers = localStorage.getItem("comps:peers:" + SYM) || "";
  try {
    const d = await getJSON(`/api/dcf/comps?symbol=${encodeURIComponent(SYM)}` + (peers ? `&peers=${encodeURIComponent(peers)}` : ""));
    F.comps = d.available ? d : false;  // false: no peers for this listing (null: still loading)
  } catch { F.comps = false; }
  if (F.a) renderOutputs();
}
// the Comps tab announces new peer lists, so the exit multiple follows them
window.addEventListener("comps:updated", e => {
  if (!SYM || e.detail?.symbol !== SYM) return;
  F.comps = e.detail.data?.available ? e.detail.data : false;
  if (F.a) renderOutputs();
});
async function refreshFin() {  // the server answered from an old copy: pick up the rebuilt one quietly
  try {
    const f = await getJSON("/api/dcf/financials?symbol=" + encodeURIComponent(SYM));
    if (!f.stale && f.base?.years?.length) { F.fin = f; renderHead(); renderStatement(); renderModel(true); }
    refetchIfStale(f, "dcf-fin", refreshFin, 8000);
  } catch { /* keep what's shown */ }
}

function normRate(v) {
  const x = +v;
  if (!isFinite(x)) return null;
  return Math.abs(x) > 1 ? x / 100 : x;
}

function applyDcfVec(targetArr, val) {
  const arr = Array.isArray(val) ? val : [val];
  if (!arr.length) return;
  for (let j = 0; j < N; j++) {
    const raw = arr[Math.min(j, arr.length - 1)];
    const n = normRate(raw);
    if (n != null) targetArr[j] = +n.toFixed(4);
  }
}

function applyDcfAction(act) {
  if (!act || !F.a) return false;
  if (act.reset) {
    localStorage.removeItem(KEY(SYM));
    load();
    renderSegments();
    renderModel(true);
    return true;
  }
  if (act.wacc_rf != null) { const n = normRate(act.wacc_rf); if (n != null) F.a.wacc.rf = n; }
  if (act.wacc_beta != null && isFinite(+act.wacc_beta)) F.a.wacc.beta = clamp(+act.wacc_beta, 0.1, 4);
  if (act.wacc_erp != null) { const n = normRate(act.wacc_erp); if (n != null) F.a.wacc.erp = n; }
  if (act.wacc_kd != null) { const n = normRate(act.wacc_kd); if (n != null) F.a.wacc.kdPre = n; }
  // the AI tool says "multiple"; the page and the workbook call that method "exit"
  const tvm = {gordon: "gordon", multiple: "exit", exit: "exit", avg: "avg"}[act.tv_method];
  if (tvm) F.a.tv.method = tvm;
  if (act.tv_g != null) { const n = normRate(act.tv_g); if (n != null) F.a.tv.g = n; }
  if (act.tv_multiple != null && isFinite(+act.tv_multiple)) { F.a.tv.multiple = +act.tv_multiple; F.a.tv.source = 3; }
  if (act.rev_growth != null) applyDcfVec(F.a.drivers.growth, act.rev_growth);
  if (act.gm != null) applyDcfVec(F.a.drivers.gm, act.gm);
  if (act.capex != null) applyDcfVec(F.a.drivers.capex, act.capex);
  save();
  renderModel(true);
  return true;
}

$("stmt").querySelectorAll("button").forEach(b => b.onclick = () => { F.stmt = b.dataset.s; $("stmt").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); renderStatement(); });
$("period").querySelectorAll("button").forEach(b => b.onclick = () => { F.period = b.dataset.p; $("period").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b)); renderStatement(); });
$("xlsBtn").onclick = exportXlsx;
$("resetBtn").onclick = () => { localStorage.removeItem(KEY(SYM)); load(); renderSegments(); renderModel(true); };
// quote.js calls this when a Financials / Segments & Debt / Valuation tab is opened; data loads on first use
window.FinPanel = {
  show(sym, tab) {
    if (!SYM) { SYM = (sym || "").toUpperCase(); F.loading = loadAll(); }
    showTab(tab);
  },
  applyAction(act) {
    return applyDcfAction(act);
  },
};
})();

export const FinPanel = window.FinPanel;
