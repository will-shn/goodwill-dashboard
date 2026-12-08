"use strict";
// Pure logic for the advanced chart (tchart.js): custom formulas, bar alignment, anchored VWAP, replay slicing and the
// paper-trading engine. No DOM here, so tests/test_chart.js runs it under plain Node.
const TCX = (() => {
  // ================================================================ formulas
  // Symbols, numbers, + - * /, brackets. A hyphen with a letter on each side stays in the symbol (BTC-USD, BRK-B);
  // subtracting one symbol from another needs spaces (CL=F - GC=F).
  const SYMCH = /[A-Za-z0-9.=^_&]/, LETTER = /[A-Za-z]/;
  function tokenize(text) {
    const s = String(text ?? ""), out = [];
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (/\s/.test(ch)) { i++; continue; }
      if ("+-*/".includes(ch)) { out.push({k: "op", v: ch}); i++; continue; }
      if (ch === "(" || ch === ")") { out.push({k: ch, v: ch}); i++; continue; }
      if (!SYMCH.test(ch)) throw new Error(`Unexpected "${ch}" in the formula`);
      let j = i;
      while (j < s.length && (SYMCH.test(s[j]) || (s[j] === "-" && LETTER.test(s[j - 1] || "") && LETTER.test(s[j + 1] || "")))) j++;
      const w = s.slice(i, j);
      out.push(/^(\d+\.?\d*|\.\d+)$/.test(w) ? {k: "num", v: parseFloat(w)} : {k: "sym", v: w.toUpperCase()});
      i = j;
    }
    return out;
  }
  function isFormula(text) {
    try { return tokenize(text).some(t => t.k !== "sym" && t.k !== "num"); } catch { return false; }
  }
  function parseFormula(text) {
    const toks = tokenize(text);
    if (!toks.length) throw new Error("Empty formula");
    let i = 0;
    const peek = () => toks[i], next = () => toks[i++];
    const expr = () => {
      let a = term();
      while (peek() && peek().k === "op" && (peek().v === "+" || peek().v === "-")) { const op = next().v; a = {op, a, b: term()}; }
      return a;
    };
    const term = () => {
      let a = factor();
      while (peek() && peek().k === "op" && (peek().v === "*" || peek().v === "/")) { const op = next().v; a = {op, a, b: factor()}; }
      return a;
    };
    const factor = () => {
      const t = next();
      if (!t) throw new Error("The formula ends early");
      if (t.k === "num") return {num: t.v};
      if (t.k === "sym") return {sym: t.v};
      if (t.k === "op" && t.v === "-") return {neg: factor()};
      if (t.k === "(") {
        const e = expr();
        if (!peek() || peek().k !== ")") throw new Error('Missing ")" in the formula');
        next();
        return e;
      }
      throw new Error(`Unexpected "${t.v}" in the formula`);
    };
    const ast = expr();
    if (i < toks.length) throw new Error(`Unexpected "${toks[i].v}" in the formula`);
    const symbols = [];
    const walk = n => { if (n.sym && !symbols.includes(n.sym)) symbols.push(n.sym); if (n.a) walk(n.a); if (n.b) walk(n.b); if (n.neg) walk(n.neg); };
    walk(ast);
    if (!symbols.length) throw new Error("A formula needs at least one symbol");
    if (symbols.length > 8) throw new Error("Up to 8 symbols in a formula");
    return {ast, symbols, ratio: ast.op === "/" && !!ast.a.sym && !!ast.b.sym};
  }
  function evalAst(n, get) {
    if (n.num != null) return n.num;
    if (n.sym) return get(n.sym);
    if (n.neg) return -evalAst(n.neg, get);
    const a = evalAst(n.a, get), b = evalAst(n.b, get);
    return n.op === "+" ? a + b : n.op === "-" ? a - b : n.op === "*" ? a * b : a / b;
  }

  // ================================================================ alignment
  // Intraday bars match on the exact time; daily, weekly and monthly bars match on the day, week or month, so a
  // New York midnight bar meets a UTC-midnight crypto bar (and Tokyo or Sydney) on the same date.
  const dayOf = t => Math.floor((t + 43200) / 86400);
  function keyFn(interval) {
    if (interval === "1d") return dayOf;
    if (interval === "1wk") return t => Math.floor((dayOf(t) + 3) / 7);
    if (interval === "1mo") return t => { const d = new Date(dayOf(t) * 86400000); return d.getUTCFullYear() * 12 + d.getUTCMonth(); };
    return t => t;
  }
  function alignBars(legs, order, interval) {
    const key = keyFn(interval), idx = {};
    for (const s of order) { const m = new Map(); legs[s].t.forEach((t, i) => m.set(key(t), i)); idx[s] = m; }
    const first = legs[order[0]], t = [], out = Object.fromEntries(order.map(s => [s, {o: [], h: [], l: [], c: []}]));
    first.t.forEach(tt => {
      const k = key(tt);
      if (!order.every(s => idx[s].has(k))) return;
      t.push(tt);
      for (const s of order) { const j = idx[s].get(k), L = legs[s], o = out[s]; o.o.push(L.o[j]); o.h.push(L.h[j]); o.l.push(L.l[j]); o.c.push(L.c[j]); }
    });
    return {t, legs: out};
  }
  function evalFormula(parsed, aligned) {
    const r = {t: [], o: [], h: [], l: [], c: [], v: []}, L = aligned.legs;
    aligned.t.forEach((tt, i) => {
      const at = f => evalAst(parsed.ast, s => L[s][f][i]);
      const c = at("c");
      const o = parsed.ratio ? at("o") : c, h = parsed.ratio ? at("h") : c, l = parsed.ratio ? at("l") : c;
      if (![o, h, l, c].every(Number.isFinite)) return;
      r.t.push(tt); r.o.push(o); r.h.push(h); r.l.push(l); r.c.push(c); r.v.push(0);
    });
    return r;
  }
  async function formulaBars(text, interval, fetchBars) {
    const parsed = parseFormula(text);
    const got = await Promise.all(parsed.symbols.map(s => fetchBars(s, interval).then(d => d, () => null)));
    const bad = parsed.symbols.find((s, i) => !got[i] || !got[i].t || !got[i].t.length);
    if (bad) throw new Error(`No bars for ${bad}`);
    const legs = Object.fromEntries(parsed.symbols.map((s, i) => [s, got[i]])), first = got[0];
    const iv = first.interval || interval;
    const r = evalFormula(parsed, alignBars(legs, parsed.symbols, iv));
    if (!r.t.length) throw new Error("The symbols have no bars in common");
    return {symbol: text, interval: iv, tz: first.tz || "UTC", intraday: !!first.intraday, ...r, formula: true, ratio: parsed.ratio, legs: parsed.symbols};
  }

  // ================================================================ anchored VWAP
  // VWAP = Σ(typical price × volume) / Σ volume from the anchor bar; σ is the volume-weighted standard deviation.
  function avwap(d, i0) {
    const n = d.c.length, mk = () => new Array(n).fill(null), r = {v: mk(), u1: mk(), l1: mk(), u2: mk(), l2: mk()};
    let pv = 0, vv = 0, p2 = 0;
    for (let i = Math.max(0, i0); i < n; i++) {
      const tp = (d.h[i] + d.l[i] + d.c[i]) / 3, vol = d.v[i] || 0;
      pv += tp * vol; vv += vol; p2 += tp * tp * vol;
      if (!vv) continue;
      const m = pv / vv, sd = Math.sqrt(Math.max(0, p2 / vv - m * m));
      r.v[i] = m; r.u1[i] = m + sd; r.l1[i] = m - sd; r.u2[i] = m + 2 * sd; r.l2[i] = m - 2 * sd;
    }
    return r;
  }

  // ================================================================ replay
  function sliceBars(d, n) {
    const out = {...d, n};
    for (const k of Object.keys(d)) if (Array.isArray(d[k]) && d[k].length === d.n) out[k] = d[k].slice(0, n);
    return out;
  }
  // Paper trades: orders placed on the cursor bar fill at the next bar's open. Positions can be long or short.
  function rpNew(start) { return {start, cursor: start, pos: 0, avg: 0, realized: 0, pending: [], fills: [], closed: [], note: ""}; }
  function rpOrder(st, side, size) { st.pending.push({side, size: size || null}); st.note = ""; }
  function trade(st, side, qty, price, t) {
    const sgn = side === "buy" ? 1 : -1;
    let left = qty;
    if (st.pos && Math.sign(st.pos) !== sgn) {
      const q = Math.min(left, Math.abs(st.pos)), long = st.pos > 0;
      const pnl = (long ? price - st.avg : st.avg - price) * q;
      st.realized += pnl;
      st.closed.push({side: long ? "long" : "short", qty: q, entry: st.avg, exit: price, pnl, entryT: st.openT, exitT: t});
      st.pos += sgn * q; left -= q;
      if (!st.pos) st.avg = 0;
    }
    if (left > 0) {
      if (!st.pos) st.openT = t;
      st.avg = (st.avg * Math.abs(st.pos) + price * left) / (Math.abs(st.pos) + left);
      st.pos += sgn * left;
    }
    const f = {side, qty, price, t};
    st.fills.push(f);
    return f;
  }
  function rpStep(st, d) {
    if (st.cursor >= d.n - 1) return null;
    st.cursor++;
    const px = d.o[st.cursor], t = d.t[st.cursor], fills = [];
    for (const o of st.pending) {
      let side = o.side, qty;
      if (side === "close") {
        if (!st.pos) continue;
        side = st.pos > 0 ? "sell" : "buy"; qty = Math.abs(st.pos);
      } else qty = o.size.mode === "dollars" ? Math.floor(o.size.value / px) : o.size.value;
      if (!(qty > 0)) { st.note = "Order too small for one unit at the next open"; continue; }
      fills.push(trade(st, side, qty, px, t));
    }
    st.pending = [];
    return fills;
  }
  function rpStats(st, lastClose) {
    const unrealized = st.pos ? (lastClose - st.avg) * st.pos : 0, wins = st.closed.filter(c => c.pnl > 0).length;
    const cost = st.closed.reduce((s, c) => s + c.entry * c.qty, 0);
    return {pos: st.pos, avg: st.avg, realized: st.realized, unrealized, total: st.realized + unrealized,
      trades: st.closed.length, wins, winRate: st.closed.length ? wins / st.closed.length : null,
      ret: cost ? st.realized / cost * 100 : null};
  }

  return {tokenize, isFormula, parseFormula, evalAst, alignBars, evalFormula, formulaBars, avwap, sliceBars,
    rpNew, rpOrder, rpStep, rpStats};
})();
if (typeof module !== "undefined" && module.exports) module.exports = TCX;
else window.TCX = TCX;
