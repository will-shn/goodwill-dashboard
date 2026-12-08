// Pure chart logic (static/tchart-ext.js): formulas, alignment, anchored VWAP, replay slicing, paper trades.
// Run: node tests/test_chart.js
"use strict";
const assert = require("assert");
const path = require("path");
const {pathToFileURL} = require("url");
let X;

const near = (a, b, tol = 1e-4) => assert.ok(a != null && Math.abs(a - b) <= tol, `${a} != ${b}`);
const syms = text => X.tokenize(text).filter(t => t.k === "sym").map(t => t.v);
const DAY = 86400;
const ny = (y, m, d) => Date.UTC(y, m - 1, d, 5) / 1000;     // midnight in New York (EST)
const utc = (y, m, d) => Date.UTC(y, m - 1, d) / 1000;       // midnight UTC (crypto)

const T = {};

// ---------------------------------------------------------------- tokenizer and parser
T.test_hyphen_between_letters_stays_in_symbol = () => {
  assert.deepStrictEqual(syms("BTC-USD"), ["BTC-USD"]);
  assert.deepStrictEqual(syms("BRK-B/SPY"), ["BRK-B", "SPY"]);
  assert.strictEqual(X.isFormula("BTC-USD"), false);
  assert.strictEqual(X.isFormula("BRK-B"), false);
};
T.test_spaced_hyphen_is_subtraction = () => {
  const toks = X.tokenize("CL=F - GC=F");
  assert.deepStrictEqual(toks.map(t => t.k), ["sym", "op", "sym"]);
  assert.deepStrictEqual(syms("XLY-1"), ["XLY"]);
  assert.strictEqual(X.isFormula("CL=F - GC=F"), true);
};
T.test_numbers_and_symbols_starting_with_digits = () => {
  const toks = X.tokenize("2*0700.HK/7203.T*42.5");
  assert.deepStrictEqual(toks.map(t => [t.k, t.v]), [["num", 2], ["op", "*"], ["sym", "0700.HK"], ["op", "/"], ["sym", "7203.T"], ["op", "*"], ["num", 42.5]]);
};
T.test_lowercase_symbols_upper_cased = () => {
  assert.deepStrictEqual(syms("gc=f/si=f"), ["GC=F", "SI=F"]);
};
T.test_precedence_and_brackets = () => {
  const p = X.parseFormula("2*RB=F*42+HO=F*42-3*CL=F");
  assert.deepStrictEqual(p.symbols, ["RB=F", "HO=F", "CL=F"]);
  near(X.evalAst(p.ast, s => ({"RB=F": 2, "HO=F": 2.5, "CL=F": 70})[s]), 63);
  const q = X.parseFormula("(A + B) / -(2)");
  near(X.evalAst(q.ast, s => ({A: 3, B: 5})[s]), -4);
};
T.test_ratio_detection = () => {
  assert.strictEqual(X.parseFormula("GC=F/SI=F").ratio, true);
  assert.strictEqual(X.parseFormula("(GC=F)/(SI=F)").ratio, true);
  assert.strictEqual(X.parseFormula("2*A/B").ratio, false);
  assert.strictEqual(X.parseFormula("A/2").ratio, false);
};
T.test_parse_errors_are_readable = () => {
  for (const [text, msg] of [["", /empty/i], ["(A", /\)/], ["A +", /ends/i], ["A B", /"B"/], ["2*3", /symbol/i], ["A $ B", /"\$"/]]) {
    assert.throws(() => X.parseFormula(text), e => msg.test(e.message), text);
  }
  assert.strictEqual(X.isFormula("m:CPI"), false);
  assert.strictEqual(X.isFormula("AAPL"), false);
  assert.strictEqual(X.isFormula("^GSPTSE/^GSPC"), true);
};

// ---------------------------------------------------------------- alignment and evaluation
const bars = (t, c, extra = {}) => ({t, o: extra.o || c, h: extra.h || c, l: extra.l || c, c, v: extra.v || c.map(() => 0), tz: extra.tz || "America/New_York", interval: extra.interval || "1d", intraday: !!extra.intraday});

T.test_align_intraday_exact_times = () => {
  const a = X.alignBars({A: bars([100, 200, 300], [1, 2, 3], {intraday: true}), B: bars([200, 300, 400], [5, 6, 7], {intraday: true})}, ["A", "B"], "5m");
  assert.deepStrictEqual(a.t, [200, 300]);
  assert.deepStrictEqual(a.legs.A.c, [2, 3]);
  assert.deepStrictEqual(a.legs.B.c, [5, 6]);
};
T.test_align_daily_by_day_across_time_zones = () => {
  const A = bars([ny(2026, 1, 2), ny(2026, 1, 5), ny(2026, 1, 6)], [10, 11, 12]);          // Fri, Mon, Tue
  const B = bars([utc(2026, 1, 2), utc(2026, 1, 3), utc(2026, 1, 4), utc(2026, 1, 5), utc(2026, 1, 6)], [1, 2, 3, 4, 5], {tz: "UTC"});
  const a = X.alignBars({A, B}, ["A", "B"], "1d");
  assert.deepStrictEqual(a.t, [ny(2026, 1, 2), ny(2026, 1, 5), ny(2026, 1, 6)]);
  assert.deepStrictEqual(a.legs.B.c, [1, 4, 5]);
};
T.test_align_weekly_by_week = () => {
  const A = bars([ny(2026, 1, 5), ny(2026, 1, 12)], [10, 11], {interval: "1wk"});
  const B = bars([utc(2026, 1, 5), utc(2026, 1, 12), utc(2026, 1, 19)], [1, 2, 3], {interval: "1wk", tz: "UTC"});
  assert.deepStrictEqual(X.alignBars({A, B}, ["A", "B"], "1wk").legs.B.c, [1, 2]);
};
T.test_ratio_keeps_ohlc = () => {
  const A = bars([1, 2, 3], [10.5, 12.5, 14.5], {o: [10, 12, 14], h: [11, 13, 15], l: [9, 11, 13], intraday: true});
  const B = bars([1, 2, 3], [5, 6, 7], {o: [5, 6, 7], h: [5.5, 6.5, 7.5], l: [4.5, 5.5, 6.5], intraday: true});
  const p = X.parseFormula("A/B"), r = X.evalFormula(p, X.alignBars({A, B}, p.symbols, "5m"));
  assert.deepStrictEqual(r.o, [2, 2, 2]);
  near(r.h[0], 2); near(r.l[1], 2); near(r.c[0], 2.1); near(r.c[1], 12.5 / 6); near(r.c[2], 14.5 / 7);
  assert.ok(r.v.every(x => x === 0));
};
T.test_other_formula_is_close_line = () => {
  const legs = {"RB=F": bars([1], [2], {o: [9]}), "HO=F": bars([1], [2.5]), "CL=F": bars([1], [70])};
  const p = X.parseFormula("2*RB=F*42+HO=F*42-3*CL=F"), r = X.evalFormula(p, X.alignBars(legs, p.symbols, "1d"));
  near(r.c[0], 63); near(r.o[0], 63); near(r.h[0], 63); near(r.l[0], 63);
};
T.test_divide_by_zero_bar_dropped = () => {
  const A = bars([1, 2], [5, 6], {intraday: true}), B = bars([1, 2], [5, 4], {intraday: true});
  const p = X.parseFormula("1/(A - B)"), r = X.evalFormula(p, X.alignBars({A, B}, p.symbols, "5m"));
  assert.deepStrictEqual(r.t, [2]);
  near(r.c[0], 0.5);
};
T.test_formula_bars_shape_and_dedupe = async () => {
  const calls = [];
  const fetchBars = async (s, iv) => { calls.push(s); return bars([ny(2026, 1, 5), ny(2026, 1, 6)], s === "NVDA" ? [180, 190] : [90, 95]); };
  const d = await X.formulaBars("nvda/amd + NVDA/AMD", "1d", fetchBars);
  assert.deepStrictEqual(calls.sort(), ["AMD", "NVDA"]);
  assert.strictEqual(d.symbol, "nvda/amd + NVDA/AMD");
  assert.strictEqual(d.formula, true);
  assert.strictEqual(d.ratio, false);
  assert.strictEqual(d.interval, "1d");
  assert.strictEqual(d.tz, "America/New_York");
  near(d.c[0], 4); near(d.c[1], 4);
};
T.test_formula_bars_names_the_failing_leg = async () => {
  const fetchBars = async s => { if (s === "NOPE") throw new Error("404"); return bars([1], [1]); };
  await assert.rejects(X.formulaBars("SPY/NOPE", "1d", fetchBars), /NOPE/);
};
T.test_formula_bars_no_common_bars = async () => {
  const fetchBars = async s => bars(s === "A" ? [ny(2026, 1, 5)] : [ny(2026, 2, 5)], [1]);
  await assert.rejects(X.formulaBars("A/B", "1d", fetchBars), /in common/);
};

// ---------------------------------------------------------------- anchored VWAP
T.test_avwap_hand_calc_five_bars = () => {
  const d = {h: [11, 12, 13, 12, 14], l: [9, 10, 11, 10, 12], c: [10, 11, 12, 11, 13], v: [100, 200, 100, 0, 100]};
  const r = X.avwap(d, 1);
  assert.strictEqual(r.v[0], null);
  near(r.v[1], 11); near(r.u1[1], 11);
  near(r.v[2], 34 / 3); near(r.u1[2], 34 / 3 + Math.sqrt(2 / 9));
  near(r.v[3], 34 / 3);
  near(r.v[4], 11.75); near(r.u1[4], 11.75 + Math.sqrt(0.6875)); near(r.l2[4], 11.75 - 2 * Math.sqrt(0.6875));
};
T.test_avwap_waits_for_volume = () => {
  const r = X.avwap({h: [2, 2], l: [2, 2], c: [2, 2], v: [0, 10]}, 0);
  assert.strictEqual(r.v[0], null);
  near(r.v[1], 2);
};

// ---------------------------------------------------------------- replay
T.test_slice_bars_cuts_every_per_bar_array = () => {
  const fmt = {};
  const d = {n: 5, t: [1, 2, 3, 4, 5], c: [1, 2, 3, 4, 5], haC: [1, 1, 1, 1, 1], lv: [6, 4, 4, 4, 4], fmt, step: 1, tz: "UTC", interval: "1d"};
  const s = X.sliceBars(d, 3);
  assert.strictEqual(s.n, 3);
  assert.deepStrictEqual(s.t, [1, 2, 3]);
  assert.deepStrictEqual(s.haC, [1, 1, 1]);
  assert.strictEqual(s.fmt, fmt);
  assert.strictEqual(s.step, 1);
  assert.strictEqual(d.t.length, 5);
};

const RD = {n: 6, t: [10, 20, 30, 40, 50, 60], o: [10, 11, 12, 13, 14, 15], c: [10.5, 11.5, 12.5, 13.5, 14.5, 15.5]};

T.test_paper_buy_fills_at_next_open = () => {
  const st = X.rpNew(1);
  X.rpOrder(st, "buy", {mode: "shares", value: 10});
  assert.strictEqual(st.pos, 0);
  const fills = X.rpStep(st, RD);
  assert.strictEqual(st.cursor, 2);
  assert.strictEqual(fills.length, 1);
  assert.deepStrictEqual([fills[0].side, fills[0].qty, fills[0].price, fills[0].t], ["buy", 10, 12, 30]);
  assert.strictEqual(st.pos, 10); assert.strictEqual(st.avg, 12);
};
T.test_paper_dollars_size_whole_units = () => {
  const st = X.rpNew(1);
  X.rpOrder(st, "buy", {mode: "dollars", value: 100});
  const f = X.rpStep(st, RD);
  assert.strictEqual(f[0].qty, 8);
  const st2 = X.rpNew(1);
  X.rpOrder(st2, "buy", {mode: "dollars", value: 5});
  assert.deepStrictEqual(X.rpStep(st2, RD), []);
  assert.match(st2.note, /too small/i);
};
T.test_paper_close_and_stats = () => {
  const st = X.rpNew(1);
  X.rpOrder(st, "buy", {mode: "shares", value: 10}); X.rpStep(st, RD);       // 10 @ 12
  X.rpOrder(st, "close"); X.rpStep(st, RD);                                   // out @ 13
  assert.strictEqual(st.pos, 0);
  assert.strictEqual(st.closed.length, 1);
  assert.deepStrictEqual([st.closed[0].side, st.closed[0].entry, st.closed[0].exit, st.closed[0].pnl], ["long", 12, 13, 10]);
  X.rpOrder(st, "sell", {mode: "shares", value: 5}); X.rpStep(st, RD);       // short 5 @ 14
  const s = X.rpStats(st, 14.5);
  near(s.unrealized, -2.5); near(s.realized, 10); near(s.total, 7.5);
  assert.strictEqual(s.trades, 1); near(s.winRate, 1); near(s.ret, 10 / 120 * 100);
};
T.test_paper_flip_long_to_short = () => {
  const st = X.rpNew(1);
  X.rpOrder(st, "buy", {mode: "shares", value: 10}); X.rpStep(st, RD);       // 10 @ 12
  X.rpOrder(st, "sell", {mode: "shares", value: 15}); X.rpStep(st, RD);      // 10 out @ 13, short 5 @ 13
  assert.strictEqual(st.pos, -5); assert.strictEqual(st.avg, 13);
  assert.strictEqual(st.closed[0].pnl, 10);
  X.rpOrder(st, "close"); X.rpStep(st, RD);                                   // cover 5 @ 14
  assert.strictEqual(st.closed[1].side, "short"); assert.strictEqual(st.closed[1].pnl, -5);
  near(X.rpStats(st, 14).winRate, 0.5);
};
T.test_paper_step_stops_at_last_bar = () => {
  const st = X.rpNew(5);
  X.rpOrder(st, "buy", {mode: "shares", value: 1});
  assert.strictEqual(X.rpStep(st, RD), null);
  assert.strictEqual(st.cursor, 5);
  assert.strictEqual(st.pos, 0);
};
T.test_paper_close_when_flat_does_nothing = () => {
  const st = X.rpNew(1);
  X.rpOrder(st, "close");
  assert.deepStrictEqual(X.rpStep(st, RD), []);
};

(async () => {
  X = (await import(pathToFileURL(path.join(__dirname, "..", "static", "tchart-ext.js")).href)).TCX;
  let fail = 0;
  for (const [name, fn] of Object.entries(T)) {
    try { await fn(); console.log("ok  ", name); }
    catch (e) { fail++; console.log("FAIL", name, "\n     ", e.message); }
  }
  console.log(`${Object.keys(T).length - fail}/${Object.keys(T).length} passed`);
  process.exit(fail ? 1 : 0);
})();
