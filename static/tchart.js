import {$, cls, compact, esc, getJSON, marketOpen, num} from "/lib/format.js";
import {REDUCED, animate, initSegs, setPill, softEase} from "/lib/motion.js";
import {TCX} from "/tchart-ext.js";

// Advanced chart for the quote page's Chart tab. Canvas candlesticks with volume; 8 intervals (1m to 1M); candle,
// hollow, Heikin Ashi, bar, line, area and baseline types; linear, log and percent scales; comparison symbols;
// 24 indicators with editable settings; drawing tools (saved per symbol); pan, zoom, pane resizing and full screen.
// Bars come from /api/bars (Yahoo, split-adjusted); every indicator is computed here.
export const TChart = (() => {
  // ================================================================ indicator maths (arrays; null = no value)
  const nulls = n => new Array(n).fill(null);
  function sma(a, n) {
    const o = nulls(a.length); let s = 0, k = 0;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (v == null) { s = 0; k = 0; continue; }
      s += v; k++;
      if (k > n) { s -= a[i - n]; k = n; }
      if (k === n) o[i] = s / n;
    }
    return o;
  }
  function ema(a, n, alpha = 2 / (n + 1)) {
    const o = nulls(a.length); let e = null, s = 0, k = 0;
    for (let i = 0; i < a.length; i++) {
      const v = a[i];
      if (v == null) continue;
      if (e == null) { s += v; if (++k === n) { e = s / n; o[i] = e; } }
      else { e += alpha * (v - e); o[i] = e; }
    }
    return o;
  }
  const rma = (a, n) => ema(a, n, 1 / n);
  function wma(a, n) {
    const o = nulls(a.length), den = n * (n + 1) / 2;
    for (let i = n - 1; i < a.length; i++) {
      let s = 0;
      for (let j = 0; j < n; j++) { const v = a[i - j]; if (v == null) { s = null; break; } s += v * (n - j); }
      if (s != null) o[i] = s / den;
    }
    return o;
  }
  function roll(a, n, f) {
    const o = nulls(a.length);
    outer: for (let i = n - 1; i < a.length; i++) {
      const w = a.slice(i - n + 1, i + 1);
      for (const v of w) if (v == null) continue outer;
      o[i] = f(w);
    }
    return o;
  }
  const mean = w => w.reduce((s, v) => s + v, 0) / w.length;
  const hh = (a, n) => roll(a, n, w => Math.max(...w));
  const ll = (a, n) => roll(a, n, w => Math.min(...w));
  const sum = (a, n) => roll(a, n, w => w.reduce((s, v) => s + v, 0));
  const stdev = (a, n) => roll(a, n, w => { const m = mean(w); return Math.sqrt(mean(w.map(v => (v - m) ** 2))); });
  const zip = (f, ...A) => A[0].map((_, i) => { for (const a of A) if (a[i] == null) return null; return f(...A.map(a => a[i])); });
  const shift = (a, k) => k >= 0 ? nulls(k).concat(a) : a.slice(-k).concat(nulls(-k));
  const trueRange = d => d.c.map((_, i) => i ? Math.max(d.h[i] - d.l[i], Math.abs(d.h[i] - d.c[i - 1]), Math.abs(d.l[i] - d.c[i - 1])) : d.h[i] - d.l[i]);
  const atr = (d, n) => rma(trueRange(d), n);
  function src(d, k) {
    if (k === "open") return d.o;
    if (k === "high") return d.h;
    if (k === "low") return d.l;
    if (k === "hl2") return d.c.map((_, i) => (d.h[i] + d.l[i]) / 2);
    if (k === "hlc3") return d.c.map((c, i) => (d.h[i] + d.l[i] + c) / 3);
    if (k === "ohlc4") return d.c.map((c, i) => (d.o[i] + d.h[i] + d.l[i] + c) / 4);
    return d.c;
  }
  function rsi(a, n) {
    const g = nulls(a.length), l = nulls(a.length);
    for (let i = 1; i < a.length; i++) if (a[i] != null && a[i - 1] != null) {
      const ch = a[i] - a[i - 1]; g[i] = Math.max(ch, 0); l[i] = Math.max(-ch, 0);
    }
    const ag = rma(g, n), al = rma(l, n);
    return ag.map((x, i) => x == null || al[i] == null ? null : al[i] === 0 ? 100 : 100 - 100 / (1 + x / al[i]));
  }
  const stochOf = (x, H, L) => zip((v, h, l) => h === l ? 50 : 100 * (v - l) / (h - l), x, H, L);
  function psar(d, start, inc, max) {
    const n = d.c.length, o = nulls(n);
    if (n < 3) return o;
    let up = d.c[1] >= d.c[0], af = start, ep = up ? d.h[0] : d.l[0], sar = up ? d.l[0] : d.h[0];
    for (let i = 1; i < n; i++) {
      sar += af * (ep - sar);
      if (up) {
        sar = Math.min(sar, d.l[i - 1], d.l[Math.max(0, i - 2)]);
        if (d.l[i] < sar) { up = false; sar = ep; ep = d.l[i]; af = start; }
        else if (d.h[i] > ep) { ep = d.h[i]; af = Math.min(af + inc, max); }
      } else {
        sar = Math.max(sar, d.h[i - 1], d.h[Math.max(0, i - 2)]);
        if (d.h[i] > sar) { up = true; sar = ep; ep = d.h[i]; af = start; }
        else if (d.l[i] < ep) { ep = d.l[i]; af = Math.min(af + inc, max); }
      }
      o[i] = sar;
    }
    return o;
  }
  function supertrend(d, n, m) {
    const r = atr(d, n), len = d.c.length, upL = nulls(len), dnL = nulls(len);
    let fu = null, fl = null, dir = 1;
    for (let i = 0; i < len; i++) {
      if (r[i] == null) continue;
      const mid = (d.h[i] + d.l[i]) / 2, bu = mid + m * r[i], bl = mid - m * r[i], pc = d.c[i - 1];
      fu = fu == null || bu < fu || pc > fu ? bu : fu;
      fl = fl == null || bl > fl || pc < fl ? bl : fl;
      if (dir === 1 && d.c[i] < fl) dir = -1; else if (dir === -1 && d.c[i] > fu) dir = 1;
      if (dir === 1) upL[i] = fl; else dnL[i] = fu;
    }
    return {lines: [{v: upL, c: UPC, name: "Up"}, {v: dnL, c: DNC, name: "Down"}]};
  }
  function vwap(d, dev, c) {
    const n = d.c.length, v = nulls(n), up = nulls(n), lo = nulls(n);
    if (!d.intraday) return {lines: [], note: "VWAP resets each session: pick an intraday interval"};
    if (!d.v.some(x => x > 0)) return {lines: [], note: "No volume for this symbol"};
    let pv = 0, vv = 0, p2 = 0, key = null;
    for (let i = 0; i < n; i++) {
      if (d.dayKey[i] !== key) { key = d.dayKey[i]; pv = vv = p2 = 0; }
      const tp = (d.h[i] + d.l[i] + d.c[i]) / 3;
      pv += tp * d.v[i]; vv += d.v[i]; p2 += tp * tp * d.v[i];
      if (!vv) continue;
      v[i] = pv / vv;
      if (dev) { const sd = Math.sqrt(Math.max(0, p2 / vv - v[i] ** 2)); up[i] = v[i] + dev * sd; lo[i] = v[i] - dev * sd; }
    }
    const lines = [{v, c, name: "VWAP"}];
    if (dev) lines.push({v: up, c: "#43a047", name: "Upper"}, {v: lo, c: "#43a047", name: "Lower"});
    return {lines, fills: dev ? [{a: up, b: lo, c: "#43a047"}] : [], breakOn: "day"};
  }
  function adx(d, n) {
    const len = d.c.length, pdm = nulls(len), mdm = nulls(len), tr = trueRange(d).map((x, i) => i ? x : null);
    for (let i = 1; i < len; i++) {
      const u = d.h[i] - d.h[i - 1], dn = d.l[i - 1] - d.l[i];
      pdm[i] = u > dn && u > 0 ? u : 0; mdm[i] = dn > u && dn > 0 ? dn : 0;
    }
    const t = rma(tr, n), p = zip((a, b) => b ? 100 * a / b : 0, rma(pdm, n), t), m = zip((a, b) => b ? 100 * a / b : 0, rma(mdm, n), t);
    const dx = zip((a, b) => a + b ? 100 * Math.abs(a - b) / (a + b) : 0, p, m);
    return {lines: [{v: rma(dx, n), c: "#ff6d00", name: "ADX"}, {v: p, c: UPC, name: "+DI"}, {v: m, c: DNC, name: "−DI"}], levels: [25]};
  }
  function mfi(d, n) {
    const tp = src(d, "hlc3");
    const pos = tp.map((x, i) => i && x > tp[i - 1] ? x * d.v[i] : 0), neg = tp.map((x, i) => i && x < tp[i - 1] ? x * d.v[i] : 0);
    return zip((a, b) => b === 0 ? (a === 0 ? 50 : 100) : 100 - 100 / (1 + a / b), sum(pos, n), sum(neg, n));
  }
  function aroon(d, n) {
    const len = d.c.length, up = nulls(len), dn = nulls(len);
    for (let i = n; i < len; i++) {
      let hi = i, lo = i;
      for (let j = i - n; j <= i; j++) { if (d.h[j] >= d.h[hi]) hi = j; if (d.l[j] <= d.l[lo]) lo = j; }
      up[i] = 100 * (n - (i - hi)) / n; dn[i] = 100 * (n - (i - lo)) / n;
    }
    return {lines: [{v: up, c: "#ff6d00", name: "Up"}, {v: dn, c: "#2962ff", name: "Down"}], fixed: [0, 100], levels: [70, 30]};
  }

  // ================================================================ indicator catalogue
  const UPC = "#26a69a", DNC = "#ef5350";
  const P = (k, label, v, o = {}) => ({k, label, v, ...o});
  const SRC = P("src", "Source", "close", {opts: ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"]});
  const band = (m, s, k) => [zip((a, b) => a + k * b, m, s), zip((a, b) => a - k * b, m, s)];
  const IND = {
    vol: {name: "Volume", short: "Vol", kind: "volume", params: [P("ma", "Average length (0 = none)", 20, {min: 0})],
      calc: (d, p) => !d.v.some(x => x > 0) ? {lines: [], note: "none reported for this symbol"}
        : {lines: p.ma ? [{v: sma(d.v, p.ma), c: "#ff9800", name: "Avg"}] : [], fmt: "big"}},
    sma: {name: "Moving average (simple)", short: "SMA", kind: "overlay", params: [P("len", "Length", 50), SRC],
      calc: (d, p, c) => ({lines: [{v: sma(src(d, p.src), p.len), c}]})},
    ema: {name: "Moving average (exponential)", short: "EMA", kind: "overlay", params: [P("len", "Length", 21), SRC],
      calc: (d, p, c) => ({lines: [{v: ema(src(d, p.src), p.len), c}]})},
    wma: {name: "Moving average (weighted)", short: "WMA", kind: "overlay", params: [P("len", "Length", 20), SRC],
      calc: (d, p, c) => ({lines: [{v: wma(src(d, p.src), p.len), c}]})},
    bb: {name: "Bollinger Bands", short: "BB", kind: "overlay", params: [P("len", "Length", 20), P("mult", "Standard deviations", 2, {step: 0.1, min: 0.1}), SRC],
      calc: (d, p, c) => {
        const s = src(d, p.src), m = sma(s, p.len), [up, lo] = band(m, stdev(s, p.len), p.mult);
        return {lines: [{v: m, c: "#ff9800", name: "Basis"}, {v: up, c, name: "Upper"}, {v: lo, c, name: "Lower"}], fills: [{a: up, b: lo, c}]};
      }},
    kc: {name: "Keltner Channels", short: "KC", kind: "overlay", params: [P("len", "Length", 20), P("mult", "Multiplier", 2, {step: 0.1, min: 0.1}), P("atr", "ATR length", 10)],
      calc: (d, p, c) => {
        const m = ema(d.c, p.len), [up, lo] = band(m, atr(d, p.atr), p.mult);
        return {lines: [{v: m, c, name: "Basis"}, {v: up, c, name: "Upper"}, {v: lo, c, name: "Lower"}], fills: [{a: up, b: lo, c}]};
      }},
    dc: {name: "Donchian Channels", short: "DC", kind: "overlay", params: [P("len", "Length", 20)],
      calc: (d, p, c) => {
        const up = hh(d.h, p.len), lo = ll(d.l, p.len);
        return {lines: [{v: up, c, name: "Upper"}, {v: zip((a, b) => (a + b) / 2, up, lo), c: "#ff9800", name: "Basis"}, {v: lo, c, name: "Lower"}], fills: [{a: up, b: lo, c}]};
      }},
    ichi: {name: "Ichimoku Cloud", short: "Ichimoku", kind: "overlay", params: [P("conv", "Conversion line", 9), P("base", "Base line", 26), P("span", "Leading span B", 52), P("disp", "Displacement", 26)],
      calc: (d, p) => {
        const mid = n => zip((a, b) => (a + b) / 2, hh(d.h, n), ll(d.l, n)), ten = mid(p.conv), kij = mid(p.base), k = p.disp - 1;
        const A = shift(zip((a, b) => (a + b) / 2, ten, kij), k), B = shift(mid(p.span), k);
        return {lines: [{v: ten, c: "#2962ff", name: "Conversion"}, {v: kij, c: "#b71c1c", name: "Base"}, {v: shift(d.c, -k), c: "#43a047", name: "Lagging"},
          {v: A, c: "#66bb6a", name: "Span A", w: 1}, {v: B, c: "#ef5350", name: "Span B", w: 1}], fills: [{a: A, b: B, c: "#43a047", c2: "#ef5350"}]};
      }},
    psar: {name: "Parabolic SAR", short: "SAR", kind: "overlay",
      params: [P("start", "Start", 0.02, {step: 0.01, min: 0.001}), P("inc", "Increment", 0.02, {step: 0.01, min: 0.001}), P("max", "Maximum", 0.2, {step: 0.01, min: 0.01})],
      calc: (d, p, c) => ({dots: [{v: psar(d, p.start, p.inc, p.max), c}]})},
    st: {name: "Supertrend", short: "Supertrend", kind: "overlay", params: [P("atr", "ATR length", 10), P("mult", "Factor", 3, {step: 0.1, min: 0.1})],
      calc: (d, p) => supertrend(d, p.atr, p.mult)},
    vwap: {name: "VWAP (session)", short: "VWAP", kind: "overlay", params: [P("dev", "Bands, std. dev. (0 = none)", 0, {step: 0.5, min: 0})],
      calc: (d, p, c) => vwap(d, p.dev, c)},
    rsi: {name: "Relative Strength Index", short: "RSI", kind: "pane", params: [P("len", "Length", 14), SRC],
      calc: (d, p, c) => ({lines: [{v: rsi(src(d, p.src), p.len), c}], levels: [70, 30], band: [30, 70], fixed: [0, 100]})},
    macd: {name: "MACD", short: "MACD", kind: "pane", params: [P("fast", "Fast length", 12), P("slow", "Slow length", 26), P("sig", "Signal length", 9), SRC],
      calc: (d, p) => {
        const s = src(d, p.src), m = zip((a, b) => a - b, ema(s, p.fast), ema(s, p.slow)), sg = ema(m, p.sig), h = zip((a, b) => a - b, m, sg);
        const col = i => h[i] >= 0 ? (h[i - 1] != null && h[i] < h[i - 1] ? "#b2dfdb" : UPC) : (h[i - 1] != null && h[i] > h[i - 1] ? "#ffcdd2" : DNC);
        return {hist: {v: h, col, name: "Histogram"}, lines: [{v: m, c: "#2962ff", name: "MACD"}, {v: sg, c: "#ff6d00", name: "Signal"}], levels: [0]};
      }},
    stoch: {name: "Stochastic", short: "Stoch", kind: "pane", params: [P("k", "%K length", 14), P("sk", "%K smoothing", 1), P("d", "%D smoothing", 3)],
      calc: (d, p) => {
        const K = sma(stochOf(d.c, hh(d.h, p.k), ll(d.l, p.k)), p.sk);
        return {lines: [{v: K, c: "#2962ff", name: "%K"}, {v: sma(K, p.d), c: "#ff6d00", name: "%D"}], levels: [80, 20], band: [20, 80], fixed: [0, 100]};
      }},
    stochrsi: {name: "Stochastic RSI", short: "Stoch RSI", kind: "pane", params: [P("sk", "K", 3), P("sd", "D", 3), P("rsi", "RSI length", 14), P("st", "Stochastic length", 14), SRC],
      calc: (d, p) => {
        const r = rsi(src(d, p.src), p.rsi), K = sma(stochOf(r, hh(r, p.st), ll(r, p.st)), p.sk);
        return {lines: [{v: K, c: "#2962ff", name: "K"}, {v: sma(K, p.sd), c: "#ff6d00", name: "D"}], levels: [80, 20], band: [20, 80], fixed: [0, 100]};
      }},
    atr: {name: "Average True Range", short: "ATR", kind: "pane", params: [P("len", "Length", 14)],
      calc: (d, p, c) => ({lines: [{v: atr(d, p.len), c}], fmt: "price"})},
    adx: {name: "ADX / Directional Movement", short: "ADX", kind: "pane", params: [P("len", "Length", 14)], calc: (d, p) => adx(d, p.len)},
    cci: {name: "Commodity Channel Index", short: "CCI", kind: "pane", params: [P("len", "Length", 20)],
      calc: (d, p, c) => {
        const tp = src(d, "hlc3"), m = sma(tp, p.len), md = roll(tp, p.len, w => { const mu = mean(w); return mean(w.map(v => Math.abs(v - mu))); });
        return {lines: [{v: zip((x, mu, dv) => dv ? (x - mu) / (0.015 * dv) : 0, tp, m, md), c}], levels: [100, -100], band: [-100, 100]};
      }},
    willr: {name: "Williams %R", short: "%R", kind: "pane", params: [P("len", "Length", 14)],
      calc: (d, p, c) => ({lines: [{v: zip((x, h, l) => h === l ? -50 : -100 * (h - x) / (h - l), d.c, hh(d.h, p.len), ll(d.l, p.len)), c}],
        levels: [-20, -80], band: [-80, -20], fixed: [-100, 0]})},
    obv: {name: "On-Balance Volume", short: "OBV", kind: "pane", params: [],
      calc: (d, p, c) => { let s = 0; return {lines: [{v: d.c.map((x, i) => (s += i ? Math.sign(x - d.c[i - 1]) * d.v[i] : 0)), c}], fmt: "big"}; }},
    mfi: {name: "Money Flow Index", short: "MFI", kind: "pane", params: [P("len", "Length", 14)],
      calc: (d, p, c) => ({lines: [{v: mfi(d, p.len), c}], levels: [80, 20], band: [20, 80], fixed: [0, 100]})},
    roc: {name: "Rate of Change", short: "ROC", kind: "pane", params: [P("len", "Length", 9), SRC],
      calc: (d, p, c) => { const s = src(d, p.src); return {lines: [{v: s.map((x, i) => i >= p.len && s[i - p.len] ? 100 * (x / s[i - p.len] - 1) : null), c}], levels: [0]}; }},
    cmf: {name: "Chaikin Money Flow", short: "CMF", kind: "pane", params: [P("len", "Length", 20)],
      calc: (d, p, c) => {
        const mfv = d.c.map((x, i) => d.h[i] === d.l[i] ? 0 : ((x - d.l[i]) - (d.h[i] - x)) / (d.h[i] - d.l[i]) * d.v[i]);
        return {lines: [{v: zip((a, b) => b ? a / b : 0, sum(mfv, p.len), sum(d.v, p.len)), c}], levels: [0]};
      }},
    aroon: {name: "Aroon", short: "Aroon", kind: "pane", params: [P("len", "Length", 14)], calc: (d, p) => aroon(d, p.len)},
  };

  // ================================================================ settings and state
  const AXW = 74, XH = 26, FONT = "11px Inter, system-ui, sans-serif";
  const PAL = ["#2962ff", "#e91e63", "#ff9800", "#00bcd4", "#9c27b0", "#43a047", "#fbc02d", "#795548", "#607d8b"];
  const INTERVALS = [["1m", "1m"], ["5m", "5m"], ["15m", "15m"], ["30m", "30m"], ["1h", "1H"], ["1d", "1D"], ["1wk", "1W"], ["1mo", "1M"]];
  const IVL = Object.fromEntries(INTERVALS);
  const RANGES = [["1D", "5m", "day"], ["5D", "15m", 5], ["1M", "1h", 30], ["3M", "1d", 91], ["6M", "1d", 182], ["YTD", "1d", "ytd"],
                  ["1Y", "1d", 365], ["5Y", "1wk", 1826], ["All", "1mo", "all"]];
  const TYPES = [["candles", "Candles"], ["hollow", "Hollow candles"], ["ha", "Heikin Ashi"], ["bars", "Bars (OHLC)"], ["line", "Line"], ["area", "Area"], ["baseline", "Baseline"]];
  const TOOLS = [["cursor", "Crosshair", 0], ["trend", "Trend line (Alt+T)", 2], ["ray", "Ray", 2], ["hline", "Horizontal line (Alt+H)", 1], ["vline", "Vertical line", 1],
                 ["rect", "Rectangle", 2], ["fib", "Fibonacci retracement (Alt+F)", 2], ["measure", "Measure: price, % and time between two points", 2], ["text", "Text note", 1],
                 ["avwap", "Anchored VWAP: click a bar to anchor (Alt+V)", 1]];
  const NPTS = Object.fromEntries(TOOLS.map(t => [t[0], t[2]]));
  const FIB = [[0, "#787b86"], [0.236, "#f23645"], [0.382, "#ff9800"], [0.5, "#4caf50"], [0.618, "#089981"], [0.786, "#00bcd4"], [1, "#787b86"], [1.618, "#2962ff"]];
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const DEF = {interval: "1d", type: "candles", scale: "lin", range: "1Y", paneH: 0,
               studies: [{key: "vol", p: {ma: 20}}, {key: "sma", p: {len: 50, src: "close"}, color: "#2962ff"}, {key: "sma", p: {len: 200, src: "close"}, color: "#e91e63"}]};
  const S_ = svg => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${svg}</svg>`;
  const ic = {
    cursor: S_('<path d="M12 3v18M3 12h18"/>'),
    trend: S_('<path d="M5 19L19 5"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="5" r="2"/>'),
    ray: S_('<path d="M5 17L22 7"/><circle cx="5" cy="17" r="2"/><circle cx="12" cy="13" r="2"/>'),
    hline: S_('<path d="M2 12h20"/><circle cx="12" cy="12" r="2"/>'),
    vline: S_('<path d="M12 2v20"/><circle cx="12" cy="12" r="2"/>'),
    rect: S_('<rect x="4" y="6" width="16" height="12" rx="1"/>'),
    fib: S_('<path d="M3 5h18M3 10h18M3 14h18M3 19h18"/>'),
    measure: S_('<path d="M4 20V4M4 20h16"/><path d="M8 16l8-8M16 8h-4M16 8v4"/>'),
    text: S_('<path d="M5 7V5h14v2M12 5v14M9 19h6"/>'),
    magnet: S_('<path d="M6 3v8a6 6 0 0 0 12 0V3"/><path d="M6 7h4M14 7h4"/>'),
    eye: S_('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>'),
    eyeoff: S_('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><path d="M3 3l18 18"/>'),
    trash: S_('<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>'),
    gear: S_('<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>'),
    x: S_('<path d="M6 6l12 12M18 6L6 18"/>'),
    fx: S_('<path d="M10 4c-2 0-3 1-3 3v13M4 10h6"/><path d="M14 11l6 7M20 11l-6 7"/>'),
    plus: S_('<path d="M12 5v14M5 12h14"/>'),
    reset: S_('<path d="M4 12a8 8 0 1 0 2.4-5.7L4 8.6"/><path d="M4 4v4.6h4.6"/>'),
    fs: S_('<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>'),
    fsx: S_('<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>'),
    cal: S_('<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 10h18"/>'),
    replay: S_('<path d="M11 6l-6 6 6 6M19 6l-6 6 6 6"/>'),
    play: S_('<path d="M7 5l12 7-12 7z"/>'),
    pause: S_('<path d="M8 5v14M16 5v14"/>'),
    step: S_('<path d="M6 5l9 7-9 7z"/><path d="M18 5v14"/>'),
    avwap: S_('<path d="M6 3v18"/><path d="M6 15c3-1 5-6 8-6s4 3 6 2"/><path d="M3 21h6"/>'),
  };

  let S, D = null, OUT = [], CMP = [], DRAW = [], EVENTS = [], SEL = -1, PENDING = null, TOOL = "cursor";
  let AV = [], AVO = [];  // anchored VWAPs for this symbol ({t, color, bands, hidden}) and their computed lines
  let RP = null, FULL = null;  // bar replay: its state, and the full bars while replay shows only the past
  let FILLS = null, FILL_HITS = [];  // your Wealthsimple fills for this symbol (journal.py), and their spots on screen
  let root, stage, cv, ctx, legs, pop, sym = null, meta = {}, loadTok = 0, raf = 0, dpr = 1;
  let W = 0, H = 0, PW = 0, SH = 0, panes = [], syncT = null;
  const V = {a: 0, b: 100};
  const M = {x: 0, y: 0, in: false, drag: null};
  const q = s => root.querySelector(s);
  const readJSON = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
  const defaults = k => Object.fromEntries(IND[k].params.map(p => [p.k, p.v]));
  const BUILTIN_TPLS = [
    {name: "Clean", type: "candles", studies: [{key: "vol", p: {ma: 20}}]},
    {name: "Trend (EMA 20/50/200 + MACD)", type: "candles", studies: [
      {key: "vol", p: {ma: 20}}, {key: "ema", p: {len: 20, src: "close"}, color: "#ff9f0a"},
      {key: "ema", p: {len: 50, src: "close"}, color: "#2962ff"}, {key: "ema", p: {len: 200, src: "close"}, color: "#e91e63"},
      {key: "macd", p: {fast: 12, slow: 26, sig: 9}},
    ]},
    {name: "Momentum (BB + RSI + Stoch)", type: "candles", studies: [
      {key: "vol", p: {ma: 20}}, {key: "bb", p: {len: 20, mult: 2, src: "close"}, color: "#2962ff"},
      {key: "rsi", p: {len: 14, src: "close"}, color: "#9c27b0"}, {key: "stoch", p: {k: 14, d: 3, sm: 3}},
    ]},
    {name: "Mean Reversion (BB + VWAP + CCI)", type: "candles", studies: [
      {key: "vol", p: {ma: 20}}, {key: "bb", p: {len: 20, mult: 2, src: "close"}, color: "#2962ff"},
      {key: "vwap", p: {bands: true}}, {key: "cci", p: {len: 20}, color: "#00bcd4"},
    ]},
  ];
  function loadSettings() {
    S = {showEvents: true, ext: true, split: "1x1", ...DEF, ...readJSON("tc:v1", {})};
    S.studies = (S.studies || []).filter(st => IND[st.key]).map(st => ({...st, p: {...defaults(st.key), ...st.p}}));
    S.yman = null;
  }
  const save = () => localStorage.setItem("tc:v1", JSON.stringify({interval: S.interval, type: S.type, scale: S.scale, range: S.range, paneH: S.paneH,
    hideDraw: S.hideDraw, magnet: S.magnet, showEvents: S.showEvents, ext: S.ext, split: S.split, rpSpeed: S.rpSpeed, rpMode: S.rpMode, rpSize: S.rpSize, studies: S.studies.map(({key, p, color, hidden}) => ({key, p, color, hidden}))}));
  const saveSym = () => {
    localStorage.setItem("tc:cmp:" + sym, JSON.stringify(CMP.map(c => ({sym: c.sym, color: c.color}))));
    localStorage.setItem("tc:draw:" + sym, JSON.stringify(DRAW.map(({type, pts, text}) => ({type, pts, text}))));
    localStorage.setItem("tc:avwap:" + sym, JSON.stringify(AV));
  };
  const nextColor = used => PAL.find(c => !used.includes(c)) || PAL[used.length % PAL.length];

  // ================================================================ formatting
  const decFor = v => Math.abs(v) < 1 && !meta.rate ? 4 : meta.dec ?? 2;
  const fmtP = v => v == null || !isFinite(v) ? "—" : num(v, decFor(v));
  const fmtPct = v => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "−") + num(Math.abs(v), 2) + "%";
  const fmtBy = (f, v) => v == null || !isFinite(v) ? "—" : f === "price" ? fmtP(v) : f === "big" ? compact(v) : num(v, 2);
  const pad2 = x => String(x).padStart(2, "0");
  const stepDec = step => Math.max(0, Math.min(6, -Math.floor(Math.log10(step) + 1e-9)));
  function partsOf(d, t) {
    if (!d.intraday) {  // daily+ bars sit at local midnight: noon UTC of that instant is the same calendar day everywhere
      const x = new Date((t + 43200) * 1000);
      return {Y: x.getUTCFullYear(), Mo: x.getUTCMonth(), Dd: x.getUTCDate(), H: 0, Mi: 0, Wd: x.getUTCDay()};
    }
    const p = {}; for (const x of d.fmt.formatToParts(new Date(t * 1000))) p[x.type] = x.value;
    return {Y: +p.year, Mo: +p.month - 1, Dd: +p.day, H: +p.hour % 24, Mi: +p.minute, Wd: WD.indexOf(p.weekday)};
  }
  function fmtTime(t) {
    const p = partsOf(D, t), date = `${WD[p.Wd]} ${p.Dd} ${MON[p.Mo]} '${String(p.Y).slice(2)}`;
    return D.interval === "1mo" ? `${MON[p.Mo]} ${p.Y}` : D.intraday ? `${date}  ${pad2(p.H)}:${pad2(p.Mi)}` : date;
  }
  const tickLabel = i => D.lv[i] >= 6 ? String(D.Y[i]) : D.lv[i] === 5 ? MON[D.Mo[i]] : D.lv[i] === 4 ? String(D.Dd[i]) : `${pad2(D.H[i])}:${pad2(D.Mi[i])}`;
  function rgba(hex, a) {
    const h = String(hex).replace("#", "");
    if (h.length !== 6) return hex;
    const n = parseInt(h, 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
  }
  function colors() {
    const cs = getComputedStyle(document.documentElement), g = k => cs.getPropertyValue(k).trim(), dark = document.documentElement.dataset.theme === "dark";
    return {up: g("--up") || UPC, down: g("--down") || DNC, t2: g("--text-2"), t3: g("--text-3"), bg: g("--card-solid") || "#fff", dark,
      grid: dark ? "rgba(255,255,255,.055)" : "rgba(0,0,0,.055)", line: dark ? "rgba(255,255,255,.14)" : "rgba(0,0,0,.14)",
      cross: dark ? "rgba(255,255,255,.4)" : "rgba(0,0,0,.4)", tag: dark ? "#4a4e59" : "#363a45"};
  }

  // ================================================================ data
  function prep(d) {
    const n = d.t.length;
    d.n = n;
    try { d.fmt = new Intl.DateTimeFormat("en-US", {timeZone: d.tz, weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23"}); }
    catch { d.tz = "UTC"; d.fmt = new Intl.DateTimeFormat("en-US", {timeZone: "UTC", weekday: "short", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", hourCycle: "h23"}); }
    for (const k of ["Y", "Mo", "Dd", "H", "Mi", "dayKey", "lv"]) d[k] = new Array(n);
    for (let i = 0; i < n; i++) {
      const p = partsOf(d, d.t[i]);
      d.Y[i] = p.Y; d.Mo[i] = p.Mo; d.Dd[i] = p.Dd; d.H[i] = p.H; d.Mi[i] = p.Mi; d.dayKey[i] = p.Y * 10000 + p.Mo * 100 + p.Dd;
      // how big a boundary this bar starts: year 6, month 5, day 4, hour 3, half hour 2, quarter hour 1
      d.lv[i] = !i || p.Y !== d.Y[i - 1] ? 6 : p.Mo !== d.Mo[i - 1] ? 5 : d.dayKey[i] !== d.dayKey[i - 1] ? 4 : p.H !== d.H[i - 1] ? 3 : p.Mi % 30 === 0 ? 2 : p.Mi % 15 === 0 ? 1 : 0;
    }
    const diffs = [];
    for (let i = Math.max(1, n - 30); i < n; i++) diffs.push(d.t[i] - d.t[i - 1]);
    diffs.sort((a, b) => a - b);
    d.step = diffs[diffs.length >> 1] || 86400;
    d.haO = new Array(n); d.haC = new Array(n); d.haH = new Array(n); d.haL = new Array(n);
    for (let i = 0; i < n; i++) {
      d.haC[i] = (d.o[i] + d.h[i] + d.l[i] + d.c[i]) / 4;
      d.haO[i] = i ? (d.haO[i - 1] + d.haC[i - 1]) / 2 : (d.o[i] + d.c[i]) / 2;
      d.haH[i] = Math.max(d.h[i], d.haO[i], d.haC[i]); d.haL[i] = Math.min(d.l[i], d.haO[i], d.haC[i]);
    }
    return d;
  }
  function calc(k) {
    const st = S.studies[k];
    try { OUT[k] = IND[st.key].calc(D, st.p, st.color || PAL[0]); }
    catch (e) { console.warn("indicator", st.key, e); OUT[k] = {lines: [], note: "couldn't compute"}; }
  }
  const calcAll = () => { OUT = []; if (D) S.studies.forEach((_, k) => calc(k)); calcAv(); };
  // anchored VWAP from each anchor's bar: daily-type bars match the anchor's day, intraday bars its time
  const dayN = t => Math.floor((t + 43200) / 86400);
  const AVPAL = ["#ff9800", "#9c27b0", "#00bcd4", "#e91e63", "#43a047", "#2962ff"];
  function calcAv() {
    AVO = [];
    if (!D || !window.TCX) return;
    const vol = D.v && D.v.some(x => x > 0);
    AVO = AV.map(a => {
      if (!vol) return {note: D.formula ? "no volume for a formula" : "no volume for this symbol"};
      const at = D.intraday ? t => t >= a.t : t => dayN(t) >= dayN(a.t);
      if (D.intraday ? a.t < D.t[0] : dayN(a.t) < dayN(D.t[0])) return {note: "anchor is before the loaded bars"};
      const i0 = D.t.findIndex(at);
      if (i0 < 0) return {note: "anchor is after the last bar"};
      return {...TCX.avwap(D, i0), i0};
    });
  }
  function addAnchor(i) {
    if (!D || AV.length >= 8) return;
    i = Math.max(0, Math.min(D.n - 1, Math.round(i)));
    AV.push({t: D.t[i], color: AVPAL.find(c => !AV.some(a => a.color === c)) || AVPAL[AV.length % AVPAL.length], bands: 0});
    saveSym(); calcAv(); buildLegend(); schedule();
  }
  // a compare symbol's closes lined up with the main bars (last close at or before each bar; by day for daily bars)
  function align(cd) {
    const out = nulls(D.n), key = (d, i) => D.intraday ? d.t[i] : Math.floor((d.t[i] + 43200) / 86400);
    let j = -1;
    for (let i = 0; i < D.n; i++) {
      const k = key(D, i);
      while (j + 1 < cd.t.length && key(cd, j + 1) <= k) j++;
      if (j >= 0) out[i] = cd.c[j];
    }
    return out;
  }
  function idxToT(fi) {
    const t = D.t, n = D.n;
    if (n < 2) return t[0];
    if (fi <= 0) return t[0] + fi * (t[1] - t[0]);
    if (fi >= n - 1) return t[n - 1] + (fi - (n - 1)) * D.step;
    const i = Math.floor(fi);
    return t[i] + (fi - i) * (t[i + 1] - t[i]);
  }
  function tToIdx(tt) {
    const t = D.t, n = D.n;
    if (n < 2) return 0;
    if (tt <= t[0]) return (tt - t[0]) / (t[1] - t[0]);
    if (tt >= t[n - 1]) return n - 1 + (tt - t[n - 1]) / D.step;
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (t[m] <= tt) lo = m; else hi = m; }
    return lo + (tt - t[lo]) / (t[hi] - t[lo]);
  }

  // a formula (GC=F/SI=F, 2*RB=F*42+HO=F*42-3*CL=F) is built here from each leg's bars (tchart-ext.js)
  const isF = s => !!window.TCX && TCX.isFormula(s);
  // ext: pre-market and after-hours bars too (the Ext. hours button; intraday intervals, US stocks and ETFs)
  const barsFor = (s, iv, ext = false) => isF(s) ? TCX.formulaBars(s, iv, (x, i) => getJSON(`/api/bars?symbol=${encodeURIComponent(x)}&interval=${i}`))
    : getJSON(`/api/bars?symbol=${encodeURIComponent(s)}&interval=${iv}${ext ? "&ext=1" : ""}`);
  async function loadBars(iv, how = {}) {
    const tok = ++loadTok;
    if (RP || RPICK) endReplay(true);
    msg("Loading…");
    let d;
    try { d = await barsFor(sym, iv, S.ext); }
    catch (e) { if (tok === loadTok) msg(isF(sym) ? `${e.message} (${IVL[iv] || iv}). Check the symbols or try another interval.` : `No ${IVL[iv] || iv} bars for ${sym}. Try another interval.`); return; }
    if (tok !== loadTok) return;
    const keep = D && how.keep ? [idxToT(V.a), idxToT(V.b)] : null;
    D = prep(d);
    S.interval = d.interval;
    calcAll();
    revealIn();
    S.yman = null;
    if (how.range) setRange(how.range);
    else if (how.custom) setCustomRange(how.custom[0], how.custom[1]);
    else if (keep) {
      V.a = Math.max(-5, tToIdx(keep[0])); V.b = tToIdx(keep[1]);
      if (V.b - V.a < 10 || V.b < 5 || V.a > D.n - 5) defaultView(); else clampView();
    } else defaultView();
    save(); ui(); buildLegend(); msg("");
    schedule();
    CMP.forEach(c => { c.v = null; c.raw = null; c.err = false; });
    await Promise.all(CMP.map(c => loadCmp(c, tok)));
  }
  async function loadCmp(c, tok = loadTok) {
    try {
      const d = await barsFor(c.sym, D.interval);
      if (tok !== loadTok || !CMP.includes(c)) return;
      c.raw = d; c.v = align(d); c.err = false;
    } catch { c.err = true; }
    buildLegend(); schedule();
  }
  function defaultView() {
    if (S.range === "custom") S.range = null;
    const r = RANGES.find(x => x[0] === S.range);
    if (r && r[1] === D.interval) { setRange(r); return; }
    V.b = D.n + 4; V.a = Math.max(0, D.n - 160) - 0.5; clampView();
  }
  function setRange(r) {
    const n = D.n, span = r[2];
    let start = 0;
    if (span === "day") { start = n - 1; while (start > 0 && D.dayKey[start - 1] === D.dayKey[n - 1]) start--; }
    else if (span === "ytd") start = Math.max(0, D.Y.indexOf(D.Y[n - 1]));
    else if (span !== "all") { const t0 = D.t[n - 1] - span * 86400; start = Math.max(0, D.t.findIndex(t => t >= t0)); }
    const w = n - start;
    V.a = start - 0.5; V.b = n - 0.5 + Math.max(1, Math.round(w * 0.04));
    clampView();
  }
  function setCustomRange(t0, t1) {
    if (!D || !D.n) return;
    let i0 = D.t.findIndex(t => t >= t0);
    if (i0 < 0) i0 = D.n - 1;
    let i1 = D.n - 1;
    while (i1 > i0 && D.t[i1] > t1) i1--;
    const w = Math.max(1, i1 - i0 + 1);
    V.a = i0 - 0.5;
    V.b = i1 + 0.5 + Math.max(0.5, Math.min(6, Math.round(w * 0.03)));
    clampView();
  }
  function clampView() {
    const n = D.n; let w = V.b - V.a;
    const minW = Math.min(5, Math.max(2, n)), maxW = Math.max(minW, n * 1.15 + 20);
    if (w < minW) { const m = (V.a + V.b) / 2; V.a = m - minW / 2; V.b = m + minW / 2; w = minW; }
    if (w > maxW) { V.a = V.b - maxW; w = maxW; }
    if (V.b < 3) { V.b = 3; V.a = 3 - w; }
    if (V.a > n - 3) { V.a = n - 3; V.b = V.a + w; }
  }

  // ================================================================ geometry
  const bw = () => PW / (V.b - V.a);
  const xOf = i => (i - V.a) * bw();
  const iOf = x => V.a + x / bw();
  function layout() {
    const subs = S.studies.map((st, k) => ({st, k})).filter(x => IND[x.st.key].kind === "pane"), avail = H - XH;
    let sh = S.paneH || Math.round(Math.min(150, Math.max(80, avail * 0.2)));
    if (subs.length) sh = Math.max(40, Math.min(sh, Math.floor(avail * 0.65 / subs.length)));
    SH = sh;
    const mh = avail - sh * subs.length;
    panes = [{main: true, top: 0, h: mh}, ...subs.map((x, j) => ({st: x.st, k: x.k, top: mh + j * sh, h: sh}))];
  }
  const paneAt = y => panes.find(p => y >= p.top && y < p.top + p.h) || null;
  function niceStep(span, count) {
    const raw = span / Math.max(1, count), p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
    return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
  }
  function priceTicks(p) {
    let cands = [], step = null;
    if (p.log) {
      const a = Math.exp(p.lo), b = Math.exp(p.hi);
      for (let e = Math.floor(Math.log10(a)) - 1; e <= Math.ceil(Math.log10(b)); e++)
        for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 7, 8, 9]) { const v = m * 10 ** e; if (v >= a && v <= b) cands.push([p.y(Math.log(v)), v]); }
    } else {
      step = niceStep(p.hi - p.lo, p.h / 42);
      for (let k = Math.ceil(p.lo / step); k * step <= p.hi; k++) cands.push([p.y(k * step), k * step]);
    }
    cands.sort((a, b) => b[0] - a[0]);
    const out = []; let last = Infinity;
    for (const [y, v] of cands) if (last - y >= 24 && y > p.top + 7 && y < p.top + p.h - 7) { out.push({y, v}); last = y; }
    return {ticks: out, step};
  }
  function timeTicks(i0, i1) {
    // biggest boundaries first (years, then months, days, hours), each kept if it has room
    const gap = 70;
    let L = 0;
    for (; L < 6; L++) { let cnt = 0; for (let i = i0; i <= i1; i++) if (D.lv[i] >= L) cnt++; if (cnt * gap <= PW * 4) break; }
    const cand = [];
    for (let i = i0; i <= i1; i++) if (D.lv[i] >= L) { const x = xOf(i); if (x >= 18 && x <= PW - 18) cand.push([i, x, D.lv[i]]); }
    cand.sort((a, b) => b[2] - a[2] || a[0] - b[0]);
    const xs = [], out = [];
    for (const [i, x] of cand) if (xs.every(v => Math.abs(v - x) >= gap)) { out.push(i); xs.push(x); }
    return out.sort((a, b) => a - b);
  }

  // ================================================================ rendering
  const schedule = () => { if (!raf) raf = requestAnimationFrame(draw); };
  // draw-in: a freshly loaded series sweeps in from the left (REV is the revealed share of the plot width)
  let REV = 1, revStop = null;
  function revealIn() {
    if (REDUCED) return;
    revStop?.(); REV = 0;
    let t = 0;
    revStop = animate(dt => {
      t += dt; REV = softEase(Math.min(1, t / 0.9)); schedule();
      if (t < 0.9) return;
      REV = 1; revStop = null; return false;
    });
  }
  function strokeArr(arr, from, to, yf, breakDay) {
    ctx.beginPath(); let pen = false;
    for (let i = from; i <= to && i < arr.length; i++) {
      const v = arr[i];
      if (v == null || (breakDay && i > 0 && i < D.n && D.dayKey[i] !== D.dayKey[i - 1])) pen = false;
      if (v == null) continue;
      const x = xOf(i), y = yf(v);
      if (pen) ctx.lineTo(x, y); else { ctx.moveTo(x, y); pen = true; }
    }
    ctx.stroke();
  }
  function fillBetween(A, B, from, to, yf, col, col2) {
    let seg = [], segCol = col;
    const flush = () => {
      if (seg.length > 1) {
        ctx.beginPath();
        seg.forEach(([x, ya], k) => k ? ctx.lineTo(x, ya) : ctx.moveTo(x, ya));
        for (let k = seg.length - 1; k >= 0; k--) ctx.lineTo(seg[k][0], seg[k][2]);
        ctx.closePath(); ctx.fillStyle = segCol; ctx.fill();
      }
      seg = [];
    };
    for (let i = from; i <= to && i < A.length; i++) {
      if (A[i] == null || B[i] == null) { flush(); continue; }
      const cc = col2 && A[i] < B[i] ? col2 : col, pt = [xOf(i), yf(A[i]), yf(B[i])];
      if (seg.length && cc !== segCol) { const last = seg[seg.length - 1]; flush(); seg.push(last); }
      segCol = cc; seg.push(pt);
    }
    flush();
  }
  function tag(y, text, bg, fg) {
    ctx.fillStyle = bg;
    ctx.beginPath(); ctx.roundRect ? ctx.roundRect(PW + 1, y - 9, AXW - 3, 18, 3) : ctx.rect(PW + 1, y - 9, AXW - 3, 18); ctx.fill();
    ctx.fillStyle = fg; ctx.textAlign = "left"; ctx.fillText(text, PW + 6, y);
  }

  function draw() {
    raf = 0;
    if (!D || W < 50 || H < 80) return;
    const c = colors(), n = D.n;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.font = FONT; ctx.textBaseline = "middle"; ctx.lineJoin = "round"; ctx.lineCap = "butt";
    PW = W - AXW;
    layout();
    const i0 = Math.max(0, Math.floor(V.a)), i1 = Math.min(n - 1, Math.ceil(V.b)), iEnd = Math.ceil(V.b) + 1, bW = bw();
    const ticks = i1 >= i0 ? timeTicks(i0, i1) : [];
    ctx.strokeStyle = c.grid; ctx.lineWidth = 1; ctx.beginPath();
    for (const i of ticks) { const x = Math.round(xOf(i)) + .5; ctx.moveTo(x, 0); ctx.lineTo(x, H - XH); }
    ctx.stroke();
    // pre-market and after-hours bars (Ext. hours on): a light band behind them, the full height of the chart
    if (D.x) {
      ctx.fillStyle = c.dark ? "rgba(255,255,255,.075)" : "rgba(0,0,0,.055)";
      for (let i = i0; i <= i1; i++) {
        if (!D.x[i]) continue;
        let j = i;
        while (j + 1 <= i1 && D.x[j + 1]) j++;
        const x0 = Math.max(0, xOf(i) - bW / 2), x1 = Math.min(PW, xOf(j) + bW / 2);
        if (x1 > x0) ctx.fillRect(x0, 0, x1 - x0, H - XH);
        i = j;
      }
    }
    const tags = [];
    for (const p of panes) p.main ? drawMain(p, c, i0, i1, iEnd, bW, tags) : drawSub(p, c, i0, i1, iEnd, bW, tags);
    ctx.strokeStyle = c.line; ctx.lineWidth = 1; ctx.beginPath();
    ctx.moveTo(PW + .5, 0); ctx.lineTo(PW + .5, H - XH); ctx.moveTo(0, H - XH + .5); ctx.lineTo(W, H - XH + .5);
    for (const p of panes) if (!p.main) { ctx.moveTo(0, p.top + .5); ctx.lineTo(W, p.top + .5); }
    ctx.stroke();
    ctx.fillStyle = c.t2; ctx.textAlign = "center";
    for (const i of ticks) { ctx.font = D.lv[i] >= 5 ? "600 " + FONT : FONT; ctx.fillText(tickLabel(i), xOf(i), H - XH / 2); }
    ctx.font = FONT;
    for (const t of tags) tag(t.y, t.text, t.bg, t.fg);
    crosshair(c);
    for (const p of panes) { const el = legs.querySelector(`.tc-leg[data-p="${p.main ? "main" : p.k}"]`); if (el) el.style.top = (p.top + 4) + "px"; }
    legendValues();
    const diff = i1 > i0 ? (D.c[i1] - D.c[i0]) : null;
    const chg = i1 > i0 && D.c[i0] ? (D.c[i1] / D.c[i0] - 1) * 100 : null;
    let chgText = "";
    if (diff != null) {
      if (meta.macro && meta.chgUnit && meta.chgUnit !== "pct") {
        const cu = meta.chgUnit, v = cu === "bp" && meta.unit === "%" ? diff * 100 : diff;
        const sgn = v >= 0 ? "+" : "−";
        chgText = (cu === "bp" ? `${sgn}${num(Math.abs(v), 0)} bp` : cu === "pp" ? `${sgn}${num(Math.abs(v), 1)} pp` : `${sgn}${num(Math.abs(v), decFor(v))}`) + " in view";
      } else if (meta.rate) {
        chgText = `${diff >= 0 ? "+" : "−"}${num(Math.abs(diff) * 100, 0)} bp in view`;
      } else if (chg != null) {
        chgText = fmtPct(chg) + " in view";
      }
    }
    setPill(q("#tcChg"), chgText, meta.macro && meta.chgUnit !== "pct" ? "flat" : cls(diff));
  }

  function drawMain(p, c, i0, i1, iEnd, bW, tags) {
    const n = D.n, from = Math.max(0, i0 - 1), to = iEnd;
    const pct = S.scale === "pct" || CMP.length > 0, log = !pct && S.scale === "log";
    const base = D.c[i0];
    p.pct = pct; p.log = log;
    p.fwd = pct ? v => (v / base - 1) * 100 : log ? v => Math.log(Math.max(v, 1e-9)) : v => v;
    p.inv = pct ? y => base * (1 + y / 100) : log ? Math.exp : y => y;
    // a formula other than a plain A/B has only closes: draw it as a line whatever the chart type
    const T = D.formula && !D.ratio && !["line", "area", "baseline"].includes(S.type) ? "line" : S.type, ha = T === "ha", lineType = ["line", "area", "baseline"].includes(T);
    const O = ha ? D.haO : D.o, Hh = ha ? D.haH : D.h, Lw = ha ? D.haL : D.l, C = ha ? D.haC : D.c;
    for (const cp of CMP) { cp.base = null; if (cp.v) for (let i = i0; i <= i1; i++) if (cp.v[i] != null) { cp.base = cp.v[i]; break; } }
    const cmpY = cp => (cp.v && cp.base) ? v => (v / cp.base - 1) * 100 : null;
    const volK = S.studies.findIndex(s => s.key === "vol" && !s.hidden);
    if (S.yman) { p.lo = S.yman.lo; p.hi = S.yman.hi; }
    else {
      let lo = Infinity, hi = -Infinity;
      const inc = v => { if (v != null && isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
      for (let i = i0; i <= i1; i++) { inc(p.fwd(lineType ? D.c[i] : Hh[i])); inc(p.fwd(lineType ? D.c[i] : Lw[i])); }
      S.studies.forEach((st, k) => {
        const o = OUT[k];
        if (!o || st.hidden || IND[st.key].kind !== "overlay") return;
        for (const l of [...(o.lines || []), ...(o.dots || [])]) for (let i = i0; i <= Math.min(iEnd, l.v.length - 1); i++) if (l.v[i] != null) inc(p.fwd(l.v[i]));
      });
      for (const cp of CMP) { const f = cmpY(cp); if (f) for (let i = i0; i <= i1; i++) if (cp.v[i] != null) inc(f(cp.v[i])); }
      AVO.forEach((o, j) => { if (o.v && !AV[j].hidden) for (let i = i0; i <= Math.min(i1, o.v.length - 1); i++) if (o.v[i] != null) inc(p.fwd(o.v[i])); });
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      if (hi - lo < 1e-9) { hi += Math.abs(hi) * 0.01 || 1; lo -= Math.abs(lo) * 0.01 || 1; }
      const span = hi - lo;
      p.lo = lo - span * (volK >= 0 ? 0.2 : 0.08); p.hi = hi + span * 0.08;
    }
    p.y = v => p.top + (p.hi - v) / (p.hi - p.lo) * p.h;
    p.v = y => p.hi - (y - p.top) / p.h * (p.hi - p.lo);
    const Y = v => p.y(p.fwd(v));
    // grid and price labels
    const {ticks, step} = priceTicks(p);
    ctx.strokeStyle = c.grid; ctx.lineWidth = 1; ctx.beginPath();
    for (const t of ticks) { const y = Math.round(t.y) + .5; ctx.moveTo(0, y); ctx.lineTo(PW, y); }
    ctx.stroke();
    ctx.fillStyle = c.t2; ctx.textAlign = "left";
    for (const t of ticks) ctx.fillText(pct ? fmtPct(t.v) : num(t.v, step ? Math.max(decFor(t.v), Math.min(6, stepDec(step))) : decFor(t.v)), PW + 6, t.y);

    ctx.save(); ctx.beginPath(); ctx.rect(0, p.top, PW * REV, p.h); ctx.clip();
    // volume, in the bottom fifth
    if (volK >= 0) {
      let mv = 0;
      for (let i = i0; i <= i1; i++) if (D.v[i] > mv) mv = D.v[i];
      if (mv > 0) {
        const vh = p.h * 0.18, vb = p.top + p.h, w = Math.max(1, Math.round(bW * 0.7));
        for (const up of [true, false]) {
          ctx.fillStyle = rgba(up ? c.up : c.down, c.dark ? .32 : .28);
          for (let i = i0; i <= i1; i++) {
            if ((D.c[i] >= D.o[i]) !== up) continue;
            const hgt = D.v[i] / mv * vh;
            ctx.fillRect(Math.round(xOf(i) - w / 2), vb - hgt, w, hgt);
          }
        }
        const ma = OUT[volK]?.lines?.[0];
        if (ma) { ctx.strokeStyle = ma.c; ctx.lineWidth = 1; strokeArr(ma.v, from, to, v => vb - v / mv * vh); }
      }
    }
    // indicator fills under the price
    S.studies.forEach((st, k) => {
      const o = OUT[k];
      if (o && !st.hidden && IND[st.key].kind === "overlay") for (const f of o.fills || []) fillBetween(f.a, f.b, from, to, Y, rgba(f.c, .09), f.c2 && rgba(f.c2, .09));
    });
    // price
    if (lineType) {
      const line = new Path2D();
      for (let i = i0; i <= i1; i++) i === i0 ? line.moveTo(xOf(i), Y(D.c[i])) : line.lineTo(xOf(i), Y(D.c[i]));
      if (T === "area") {
        const f = new Path2D(line); f.lineTo(xOf(i1), p.top + p.h); f.lineTo(xOf(i0), p.top + p.h); f.closePath();
        const g = ctx.createLinearGradient(0, p.top, 0, p.top + p.h); g.addColorStop(0, rgba("#2962ff", .28)); g.addColorStop(1, rgba("#2962ff", 0));
        ctx.fillStyle = g; ctx.fill(f);
        ctx.strokeStyle = "#2962ff"; ctx.lineWidth = 2; ctx.stroke(line);
      } else if (T === "baseline") {
        const by = Y(D.c[i0]), f = new Path2D(line); f.lineTo(xOf(i1), by); f.lineTo(xOf(i0), by); f.closePath();
        for (const [up, y0, y1] of [[true, p.top, by], [false, by, p.top + p.h]]) {
          ctx.save(); ctx.beginPath(); ctx.rect(0, y0, PW, y1 - y0); ctx.clip();
          ctx.fillStyle = rgba(up ? c.up : c.down, .14); ctx.fill(f);
          ctx.strokeStyle = up ? c.up : c.down; ctx.lineWidth = 2; ctx.stroke(line);
          ctx.restore();
        }
        ctx.strokeStyle = c.cross; ctx.setLineDash([2, 3]); ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(0, Math.round(by) + .5); ctx.lineTo(PW, Math.round(by) + .5); ctx.stroke(); ctx.setLineDash([]);
      } else { ctx.strokeStyle = "#2962ff"; ctx.lineWidth = 2; ctx.stroke(line); }
    } else {
      const bodyW = Math.max(1, Math.round(bW * 0.7)), thin = bW < 2.5, tk = Math.max(1, Math.round(bW * 0.35));
      for (const up of [true, false]) {
        ctx.strokeStyle = ctx.fillStyle = up ? c.up : c.down;
        ctx.lineWidth = T === "bars" && bW > 8 ? 1.5 : 1;
        const path = new Path2D();
        for (let i = i0; i <= i1; i++) {
          const isUp = T === "hollow" ? (i ? C[i] >= C[i - 1] : C[i] >= O[i]) : C[i] >= O[i];
          if (isUp !== up) continue;
          const x = Math.round(xOf(i)) + .5, yh = Y(Hh[i]), yl = Y(Lw[i]), yo = Y(O[i]), yc = Y(C[i]);
          if (T === "bars") {
            path.moveTo(x, yh); path.lineTo(x, yl);
            path.moveTo(x - tk, Math.round(yo) + .5); path.lineTo(x, Math.round(yo) + .5);
            path.moveTo(x, Math.round(yc) + .5); path.lineTo(x + tk, Math.round(yc) + .5);
            continue;
          }
          if (thin) { path.moveTo(x, yh); path.lineTo(x, Math.max(yl, yh + 1)); continue; }
          const top = Math.min(yo, yc), bh = Math.max(1, Math.abs(yc - yo)), bx = Math.round(x - .5 - bodyW / 2);
          if (T === "hollow" && C[i] >= O[i]) {
            path.moveTo(x, yh); path.lineTo(x, top); path.moveTo(x, top + bh); path.lineTo(x, yl);
            path.rect(bx + .5, Math.round(top) + .5, Math.max(1, bodyW - 1), Math.max(1, Math.round(bh) - 1));
          } else {
            path.moveTo(x, yh); path.lineTo(x, yl);
            ctx.fillRect(bx, Math.round(top), bodyW, Math.max(1, Math.round(bh)));
          }
        }
        ctx.stroke(path);
      }
    }
    // indicator lines and dots
    S.studies.forEach((st, k) => {
      const o = OUT[k];
      if (!o || st.hidden || IND[st.key].kind !== "overlay") return;
      for (const l of o.lines || []) { ctx.strokeStyle = l.c; ctx.lineWidth = l.w || 1.5; strokeArr(l.v, from, to, Y, o.breakOn === "day"); }
      for (const d of o.dots || []) {
        ctx.fillStyle = d.c; const r = Math.max(1.2, Math.min(2.5, bW * 0.22));
        ctx.beginPath();
        for (let i = from; i <= Math.min(to, d.v.length - 1); i++) if (d.v[i] != null) { const x = xOf(i), y = Y(d.v[i]); ctx.moveTo(x + r, y); ctx.arc(x, y, r, 0, 7); }
        ctx.fill();
      }
    });
    // anchored VWAPs, with optional ±1σ / ±2σ bands and a flag under the anchor bar
    AVO.forEach((o, j) => {
      const a = AV[j];
      if (!o.v || a.hidden) return;
      const f0 = Math.max(from, o.i0);
      if (a.bands) {
        fillBetween(o.u1, o.l1, f0, to, Y, rgba(a.color, .07));
        ctx.strokeStyle = a.color; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
        for (const b of a.bands >= 2 ? [o.u1, o.l1, o.u2, o.l2] : [o.u1, o.l1]) strokeArr(b, f0, to, Y);
        ctx.setLineDash([]);
      }
      ctx.strokeStyle = a.color; ctx.lineWidth = 1.8; strokeArr(o.v, f0, to, Y);
      if (o.i0 >= i0 && o.i0 <= i1) {
        const x = xOf(o.i0), yb = Y(D.l[o.i0]) + 6;
        ctx.fillStyle = a.color; ctx.beginPath(); ctx.moveTo(x, yb); ctx.lineTo(x - 5, yb + 8); ctx.lineTo(x + 5, yb + 8); ctx.closePath(); ctx.fill();
      }
    });
    // compared symbols
    for (const cp of CMP) {
      const f = cmpY(cp);
      if (!f) continue;
      ctx.strokeStyle = cp.color; ctx.lineWidth = 1.8;
      strokeArr(cp.v, from, Math.min(to, n - 1), v => p.y(f(v)));
      const lv = cp.v[n - 1];
      if (lv != null) tags.push({y: p.y(f(lv)), text: fmtPct(f(lv)), bg: cp.color, fg: "#fff"});
    }
    // last price
    const last = D.c[n - 1], prev = n > 1 ? D.c[n - 2] : last, lc = last >= prev ? c.up : c.down, ly = Y(last);
    ctx.strokeStyle = lc; ctx.lineWidth = 1; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(0, Math.round(ly) + .5); ctx.lineTo(PW, Math.round(ly) + .5); ctx.stroke(); ctx.setLineDash([]);
    if (ly >= p.top && ly <= p.top + p.h) tags.push({y: ly, text: pct ? fmtPct(p.fwd(last)) : fmtP(last), bg: lc, fg: "#fff"});
    // drawings
    if (!S.hideDraw) DRAW.forEach((dr, k) => drawShape(dr, p, c, k === SEL || dr === PENDING, tags));
    if (RP) drawReplay(p, c, i0, i1, Y, tags);
    // event markers (Earnings, Dividends, Macro)
    if (S.showEvents && !D.intraday && EVENTS.length) drawEvents(p, c, i0, i1);
    FILL_HITS = [];
    if (S.showEvents && FILLS && (FILLS.fills.length || FILLS.open.length)) drawFills(p, c, i0, i1, Y, tags);
    ctx.restore();
  }

  // buy / sell arrows at each fill's price and time; dashed target and stop for open trades (notes from the Journal)
  function drawFills(p, c, i0, i1, Y, tags) {
    const tMin = D.t[i0] - 86400, tMax = RP ? D.t[D.n - 1] : D.t[i1] + 86400 * 2;
    let hovered = null;
    for (const f of FILLS.fills) {
      if (f.t < tMin || f.t > tMax || !(f.price > 0)) continue;
      const fi = tToIdx(f.t), x = xOf(D.intraday ? fi : Math.floor(fi + 1e-6)), y = Y(f.price);
      if (x < 6 || x > PW - 6 || y < p.top || y > p.top + p.h) continue;
      const buy = f.side === "buy", col = buy ? c.up : c.down, d = buy ? 1 : -1;  // tip at the price
      ctx.fillStyle = col; ctx.strokeStyle = c.dark ? "#000" : "#fff"; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x - 6, y + 11 * d); ctx.lineTo(x + 6, y + 11 * d); ctx.closePath(); ctx.fill(); ctx.stroke();
      const hy = y + 7 * d;
      FILL_HITS.push({f, x, y: hy});
      if (M.in && Math.hypot(M.x - x, M.y - hy) <= 9) hovered = {f, x, y, col, d};
    }
    for (const o of FILLS.open) {
      for (const [lv, col, tag] of [[o.target, c.up, "Target"], [o.stop, c.down, "Stop"]]) {
        if (!(lv > 0)) continue;
        const y = Math.round(Y(lv)) + .5;
        if (y < p.top || y > p.top + p.h) continue;
        ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash([6, 4]);
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(PW, y); ctx.stroke(); ctx.setLineDash([]);
        tags.push({y, text: `${tag} ${fmtP(lv)}`, bg: col, fg: "#fff"});
      }
    }
    if (hovered) {
      const {f, x, y, col, d} = hovered;
      const lines = [`${f.side === "buy" ? "Bought" : "Sold"} ${num(f.qty, f.qty % 1 ? 4 : 0)} @ ${fmtP(f.price)}`, `${f.date}${f.account ? " · " + f.account : ""} · click for notes`];
      labelBox(lines, x, d > 0 ? y + 16 : y - 56, col);
    }
  }
  function openFill(h) {
    pop._keep = performance.now();
    const f = h.f, n = (FILLS.notes || {})[f.trade] || {};
    const row = (k, v) => v || v === 0 ? `<div class="tc-fill-r"><span>${k}</span><b>${esc(String(v))}</b></div>` : "";
    showPop(null, `<h4>${f.side === "buy" ? "Bought" : "Sold"} ${esc(sym)} · ${esc(f.date)}</h4>`
      + row("Shares", num(f.qty, f.qty % 1 ? 4 : 0)) + row("Price", fmtP(f.price)) + row("Account", f.account)
      + row("Tag", n.tag) + row("Target", n.target != null ? fmtP(n.target) : "") + row("Stop", n.stop != null ? fmtP(n.stop) : "")
      + (n.thesis ? `<p class="tc-fill-p"><b>Thesis</b> ${esc(n.thesis)}</p>` : "") + (n.outcome ? `<p class="tc-fill-p"><b>Outcome</b> ${esc(n.outcome)}</p>` : "")
      + (n.thesis || n.outcome || n.tag ? "" : `<p class="tc-fill-p muted">No notes for this trade yet.</p>`)
      + `<a class="tc-btn on tc-fill-a" href="/portfolio.html?trade=${encodeURIComponent(f.trade)}#journal">Open in Journal ›</a>`);
    const R = root.getBoundingClientRect(), S0 = stage.getBoundingClientRect();
    pop.style.left = Math.max(8, Math.min(R.width - pop.offsetWidth - 8, S0.left - R.left + h.x - pop.offsetWidth / 2)) + "px";
    pop.style.top = Math.max(8, S0.top - R.top + h.y + 14) + "px";
  }
  async function loadFills(s) {
    try {
      const d = await getJSON(`/api/journal/fills?symbol=${encodeURIComponent(s)}`);
      if (s !== sym) return;
      d.fills.forEach(f => { f.t = Date.parse(`${f.date}T${f.time || "12:00"}:00Z`) / 1000; });
      FILLS = d;
      schedule();
    } catch { FILLS = null; }
  }

  // ================================================================ bar replay + paper trades
  // Replay shows bars only up to the cursor (indicators are recomputed on that slice); paper orders fill at the next
  // bar's open (tchart-ext.js). Nothing here touches a real account. Sessions are kept in tc:replay:v1.
  let RPICK = false;
  const RP_KEY = "tc:replay:v1";
  const sgnP = v => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "−") + num(Math.abs(v), 2);
  const pctOrDash = v => v == null ? "—" : num(v * 100, 0) + "%";
  function pickReplay() {
    if (RP) { endReplay(true, q("#tcReplay")); return; }
    if (!D || D.n < 3) return;
    if (PENDING) cancelDraw();
    setTool("cursor");
    RPICK = !RPICK; rpUI();
  }
  function startReplay(i) {
    if (!D || D.n < 3) return;
    if (RP) endReplay(true);
    RPICK = false;
    i = Math.max(1, Math.min(D.n - 2, Math.round(i)));
    FULL = D;
    RP = Object.assign(TCX.rpNew(i), {sym, interval: D.interval, timer: 0});
    const w = V.b - V.a;
    D = TCX.sliceBars(FULL, i + 1); calcAll();
    V.b = i + Math.max(3, w * 0.25); V.a = V.b - w; S.range = null; S.yman = null; clampView();
    const grid = q("#tcGrid");  // other-interval split panes would show the future: hide them while replaying
    if (grid) { grid.className = "tc-main-grid split-1x1"; q("#tcSplits").hidden = true; }
    q('[data-rp="size"]').value = S.rpSize || 10;
    rpUI(); ui(); schedule(); requestAnimationFrame(resize);
  }
  function rpStep() {
    if (!RP) return;
    const fills = TCX.rpStep(RP, FULL);
    if (fills === null) { rpPause(); RP.note = "End of the data. Exit to see the summary"; rpUI(); return; }
    D = TCX.sliceBars(FULL, RP.cursor + 1); calcAll();
    for (const c of CMP) if (c.raw && (!c.v || c.v.length < D.n)) c.v = align(c.raw);
    if (RP.cursor > V.b - 2) { V.a += 1; V.b += 1; }
    rpUI(); schedule();
  }
  function rpPause() { if (RP?.timer) { clearInterval(RP.timer); RP.timer = 0; } rpUI(); }
  function rpPlay() {
    if (!RP) return;
    if (RP.timer) { rpPause(); return; }
    RP.timer = setInterval(rpStep, 1000 / (S.rpSpeed || 3)); rpUI();
  }
  function rpOrder(side) {
    if (!RP) return;
    const v = parseFloat(q('[data-rp="size"]').value);
    if (side !== "close" && !(v > 0)) { RP.note = "Enter a size first"; rpUI(); return; }
    if (side !== "close") { S.rpSize = v; save(); }
    TCX.rpOrder(RP, side, side === "close" ? null : {mode: S.rpMode || "shares", value: v});
    rpUI();
  }
  function rpUI() {
    const bar = q("#tcRp");
    if (!bar) return;
    bar.hidden = !RP && !RPICK;
    bar.classList.toggle("picking", RPICK && !RP);
    q("#tcReplay").classList.toggle("on", !!RP || RPICK);
    if (!RP) return;
    const s = TCX.rpStats(RP, D.c[D.n - 1]), mode = S.rpMode || "shares";
    bar.querySelector('[data-rp="play"]').innerHTML = RP.timer ? ic.pause : ic.play;
    bar.querySelector('[data-rp="speed"]').value = S.rpSpeed || 3;
    bar.querySelector('[data-rp="spdv"]').textContent = (S.rpSpeed || 3) + " bars/s";
    bar.querySelector('[data-rp="date"]').textContent = fmtTime(D.t[D.n - 1]);
    bar.querySelectorAll("[data-m]").forEach(b => b.classList.toggle("on", b.dataset.m === mode));
    const pend = RP.pending.map(o => o.side === "close" ? "Close" : `${o.side === "buy" ? "Buy" : "Sell"} ${o.size.mode === "dollars" ? "$" + num(o.size.value, 0) : num(o.size.value, 0) + " sh"}`).join(", ");
    const pos = s.pos ? `${s.pos > 0 ? "Long" : "Short"} ${num(Math.abs(s.pos), 0)} @ ${fmtP(s.avg)}` : "Flat";
    bar.querySelector('[data-rp="pnl"]').innerHTML = `${pos} · P&amp;L <b class="${cls(s.total)}">${sgnP(s.total)}</b>`
      + ` (open ${sgnP(s.unrealized)}) · ${s.trades} closed trade${s.trades === 1 ? "" : "s"}${s.trades ? ` · win rate ${pctOrDash(s.winRate)}` : ""}`
      + (pend ? ` · <span class="tc-rp-pend">Pending: ${esc(pend)} at the next open</span>` : "") + (RP.note ? ` · ${esc(RP.note)}` : "");
  }
  function endReplay(saveIt = true, anchor = null) {
    if (!RP) { if (RPICK) { RPICK = false; rpUI(); } return; }
    rpPause();
    const st = RP, full = FULL, stats = TCX.rpStats(st, full.c[st.cursor]);
    RP = null; FULL = null; RPICK = false;
    D = full; calcAll();
    for (const c of CMP) if (c.raw) c.v = align(c.raw);
    if (saveIt && st.fills.length) {
      const all = readJSON(RP_KEY, []);
      all.unshift({sym: st.sym, interval: st.interval, from: full.t[st.start], to: full.t[st.cursor], fills: st.fills.length, closed: st.closed,
        trades: stats.trades, winRate: stats.winRate, ret: stats.ret, realized: stats.realized, unrealized: stats.unrealized, total: stats.total, savedAt: Date.now()});
      localStorage.setItem(RP_KEY, JSON.stringify(all.slice(0, 50)));
    }
    rpUI(); renderSplits(); clampView(); ui(); schedule();
    if (anchor) showReplaySummary(anchor, st, stats);
  }
  function showReplaySummary(anchor, st, s) {
    const day = t => new Date(t * 1000).toISOString().slice(0, 10);
    const rows = st.closed.map(c => `<tr><td>${c.side === "long" ? "Long" : "Short"}</td><td>${num(c.qty, 0)}</td><td>${fmtP(c.entry)}</td><td>${fmtP(c.exit)}</td><td class="${cls(c.pnl)}">${sgnP(c.pnl)}</td></tr>`).join("");
    const past = readJSON(RP_KEY, []).slice(0, 6);
    showPop(anchor, `<div class="tc-pop-h">Replay summary · ${esc(st.sym)}</div>
      <div class="tc-rp-sum"><span>Trades <b>${s.trades}</b></span><span>Win rate <b>${pctOrDash(s.winRate)}</b></span>
        <span>Return <b class="${cls(s.ret)}">${s.ret == null ? "—" : fmtPct(s.ret)}</b></span><span>P&amp;L <b class="${cls(s.total)}">${sgnP(s.total)}</b></span></div>
      ${rows ? `<table class="tc-rp-t"><tr><th></th><th>Qty</th><th>Entry</th><th>Exit</th><th>P&amp;L</th></tr>${rows}</table>` : `<div class="tc-note">No closed trades.</div>`}
      ${s.pos ? `<div class="tc-note">Still ${s.pos > 0 ? "long" : "short"} ${num(Math.abs(s.pos), 0)} at the end (${sgnP(s.unrealized)} open, in the P&amp;L but not the trade count).</div>` : ""}
      <div class="tc-note">Return is closed-trade P&amp;L over the cost of those trades. Paper only: no orders were placed.</div>
      ${past.length ? `<h4>Recent sessions</h4>` + past.map(r => `<div class="tc-item"><span>${esc(r.sym)} · ${esc(IVL[r.interval] || r.interval)} · ${day(r.from)} → ${day(r.to)}</span>
        <span class="tc-cnt">${r.trades} trades · ${pctOrDash(r.winRate)} · ${r.ret == null ? "—" : fmtPct(r.ret)}</span></div>`).join("") : ""}`);
  }
  function drawReplay(p, c, i0, i1, Y, tags) {
    for (const f of RP.fills) {
      const i = Math.round(tToIdx(f.t));
      if (i < i0 - 1 || i > i1 + 1) continue;
      const x = xOf(i), y = Y(f.price), up = f.side === "buy";
      ctx.fillStyle = up ? c.up : c.down; ctx.beginPath();
      ctx.moveTo(x, y); ctx.lineTo(x - 6, y + (up ? 10 : -10)); ctx.lineTo(x + 6, y + (up ? 10 : -10)); ctx.closePath(); ctx.fill();
    }
    if (!RP.pos) return;
    const s = TCX.rpStats(RP, D.c[D.n - 1]), y = Y(RP.avg), col = s.unrealized >= 0 ? c.up : c.down;
    ctx.strokeStyle = col; ctx.lineWidth = 1; ctx.setLineDash([6, 4]); ctx.beginPath(); ctx.moveTo(0, Math.round(y) + .5); ctx.lineTo(PW, Math.round(y) + .5); ctx.stroke(); ctx.setLineDash([]);
    labelBox([`${RP.pos > 0 ? "Long" : "Short"} ${num(Math.abs(RP.pos), 0)} · ${sgnP(s.unrealized)}`], PW - 90, y - 12, col);
    tags.push({y, text: fmtP(RP.avg), bg: col, fg: "#fff"});
  }

  function drawEvents(p, c, i0, i1) {
    const tMin = D.t[i0] - 86400, tMax = RP ? D.t[D.n - 1] : D.t[i1] + 86400;
    const evCol = {E: "#2962ff", D: "#30d158", M: "#ff9f0a"};
    const y = p.top + p.h - 14;
    let hovered = null;
    for (const ev of EVENTS) {
      if (ev.t < tMin || ev.t > tMax) continue;
      const x = xOf(tToIdx(ev.t));
      if (x < 8 || x > PW - 8) continue;
      const col = evCol[ev.kind] || "#888";
      ctx.fillStyle = c.dark ? "#1c1c1e" : "#fff";
      ctx.strokeStyle = col; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(x, y, 8, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      ctx.fillStyle = col; ctx.font = "600 10px Inter, system-ui, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(ev.kind, x, y + 0.5);
      if (M.in && Math.hypot(M.x - x, M.y - y) <= 10) hovered = {ev, x, y, col};
    }
    ctx.font = FONT;
    if (hovered) {
      const {ev, x, col} = hovered;
      labelBox([`${ev.date} · ${ev.label}`, ev.detail || ""].filter(Boolean), x, y - (ev.detail ? 48 : 32), col);
    }
  }

  function drawSub(p, c, i0, i1, iEnd, bW, tags) {
    const o = OUT[p.k] || {}, from = Math.max(0, i0 - 1), to = iEnd, hidden = p.st.hidden;
    let lo = Infinity, hi = -Infinity;
    if (o.fixed) [lo, hi] = o.fixed;
    else {
      const inc = v => { if (v != null && isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
      for (const l of o.lines || []) for (let i = i0; i <= i1; i++) inc(l.v[i]);
      if (o.hist) { inc(0); for (let i = i0; i <= i1; i++) inc(o.hist.v[i]); }
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      if (hi - lo < 1e-12) { hi += 1; lo -= 1; }
      const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
    }
    p.lo = lo; p.hi = hi; p.fwd = p.inv = v => v;
    const top = p.top + 6, h = p.h - 12;  // a little room so lines don't touch the separators
    p.y = v => top + (hi - v) / (hi - lo) * h;
    p.v = y => hi - (y - top) / h * (hi - lo);
    p.fmt = o.fmt || "num";
    const step = niceStep(hi - lo, p.h / 34);
    const ticks = [];
    for (let k = Math.ceil(lo / step); k * step <= hi; k++) { const y = p.y(k * step); if (y > p.top + 8 && y < p.top + p.h - 6) ticks.push([y, k * step]); }
    ctx.strokeStyle = c.grid; ctx.lineWidth = 1; ctx.beginPath();
    for (const [y] of ticks) { ctx.moveTo(0, Math.round(y) + .5); ctx.lineTo(PW, Math.round(y) + .5); }
    ctx.stroke();
    ctx.fillStyle = c.t2; ctx.textAlign = "left";
    for (const [y, v] of ticks) ctx.fillText(p.fmt === "big" ? compact(v) : p.fmt === "price" ? fmtP(v) : num(v, stepDec(step)), PW + 6, y);
    if (hidden) return;
    ctx.save(); ctx.beginPath(); ctx.rect(0, p.top + 1, PW * REV, p.h - 1); ctx.clip();
    if (o.band) { ctx.fillStyle = rgba("#7e57c2", .08); const ya = p.y(o.band[1]), yb = p.y(o.band[0]); ctx.fillRect(0, ya, PW, yb - ya); }
    ctx.strokeStyle = c.t3; ctx.setLineDash([3, 4]); ctx.lineWidth = 1; ctx.beginPath();
    for (const lv of o.levels || []) { const y = Math.round(p.y(lv)) + .5; ctx.moveTo(0, y); ctx.lineTo(PW, y); }
    ctx.stroke(); ctx.setLineDash([]);
    if (o.hist) {
      const w = Math.max(1, Math.round(bW * 0.6)), y0 = p.y(0);
      for (let i = i0; i <= i1; i++) {
        const v = o.hist.v[i];
        if (v == null) continue;
        const y = p.y(v); ctx.fillStyle = o.hist.col(i);
        ctx.fillRect(Math.round(xOf(i) - w / 2), Math.min(y, y0), w, Math.max(1, Math.abs(y - y0)));
      }
    }
    for (const l of o.lines || []) { ctx.strokeStyle = l.c; ctx.lineWidth = 1.5; strokeArr(l.v, from, to, p.y); }
    ctx.restore();
    for (const l of o.lines || []) {
      const v = l.v[D.n - 1];
      if (v != null) tags.push({y: Math.max(p.top + 9, Math.min(p.top + p.h - 9, p.y(v))), text: fmtBy(p.fmt, v), bg: l.c, fg: "#fff"});
    }
  }

  function crosshair(c) {
    if (!M.in || M.x > PW || M.y > H - XH || (M.drag && M.drag.mode === "sep")) return;
    const i = Math.round(iOf(M.x)), x = Math.round(xOf(i)) + .5, p = paneAt(M.y);
    if (SPLIT_STATE.length && i >= 0 && i < D.n) { syncT = D.t[i]; SPLIT_STATE.forEach(drawSplitPane); }
    ctx.strokeStyle = c.cross; ctx.lineWidth = 1; ctx.setLineDash([4, 4]); ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, H - XH);
    if (p) { const y = Math.round(M.y) + .5; ctx.moveTo(0, y); ctx.lineTo(PW, y); }
    ctx.stroke(); ctx.setLineDash([]);
    if (p && p.v) {
      const v = p.v(M.y);
      tag(M.y, p.main ? (p.pct ? fmtPct(v) : fmtP(p.inv(v))) : fmtBy(p.fmt, v), c.tag, "#fff");
    }
    const s = fmtTime(i >= 0 && i < D.n ? D.t[i] : idxToT(i)), w = ctx.measureText(s).width + 16;
    const bx = Math.max(0, Math.min(PW - w, x - w / 2));
    ctx.fillStyle = c.tag; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(bx, H - XH + 3, w, XH - 6, 3) : ctx.rect(bx, H - XH + 3, w, XH - 6); ctx.fill();
    ctx.fillStyle = "#fff"; ctx.textAlign = "center"; ctx.fillText(s, bx + w / 2, H - XH / 2);
  }

  // ---------------------------------------------------------------- drawings
  const ptPx = (pt, p) => [xOf(tToIdx(pt.t)), p.y(p.fwd(pt.p))];
  function rayEnd(x1, y1, x2, y2, p) {
    if (Math.abs(x2 - x1) < 1e-6) return [x1, y2 > y1 ? p.top + p.h : p.top];
    const ex = x2 > x1 ? PW : 0;
    return [ex, y1 + (ex - x1) * (y2 - y1) / (x2 - x1)];
  }
  function spanText(dt) {
    dt = Math.abs(dt);
    if (dt < 86400) { const h = Math.floor(dt / 3600), m = Math.round(dt % 3600 / 60); return h ? `${h}h ${m}m` : `${m}m`; }
    const d = Math.round(dt / 86400);
    return d >= 365 ? `${num(d / 365.25, 1)}y` : `${d}d`;
  }
  function labelBox(lines, cx, cy, bg, fg = "#fff") {
    ctx.font = "500 " + FONT;
    const w = Math.max(...lines.map(s => ctx.measureText(s).width)) + 16, h = lines.length * 16 + 8;
    const x = Math.max(4, Math.min(PW - w - 4, cx - w / 2));
    ctx.fillStyle = bg; ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, cy, w, h, 4) : ctx.rect(x, cy, w, h); ctx.fill();
    ctx.fillStyle = fg; ctx.textAlign = "center";
    lines.forEach((s, k) => ctx.fillText(s, x + w / 2, cy + 12 + k * 16));
    ctx.font = FONT;
  }
  function drawShape(dr, p, c, sel, tags) {
    const col = "#2962ff", pts = dr.pts.map(pt => ptPx(pt, p)), [x1, y1] = pts[0], [x2, y2] = pts[1] || pts[0];
    const seg = (a, b, cc, d) => { ctx.beginPath(); ctx.moveTo(a, b); ctx.lineTo(cc, d); ctx.stroke(); };
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = 1.5; ctx.setLineDash([]);
    switch (dr.type) {
      case "trend": seg(x1, y1, x2, y2); break;
      case "ray": { const [ex, ey] = rayEnd(x1, y1, x2, y2, p); seg(x1, y1, ex, ey); break; }
      case "hline": seg(0, y1, PW, y1); tags.push({y: y1, text: (dr.text ? dr.text + " " : "") + (p.pct ? fmtPct(p.fwd(dr.pts[0].p)) : fmtP(dr.pts[0].p)), bg: col, fg: "#fff"}); break;
      case "vline": seg(x1, p.top, x1, p.top + p.h); break;
      case "rect": {
        ctx.fillStyle = rgba(col, .12); ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        break;
      }
      case "fib": {
        const pa = dr.pts[0].p, pb = (dr.pts[1] || dr.pts[0]).p, xa = Math.min(x1, x2), xb = Math.max(x1, x2);
        let prevY = null;
        for (const [lvl, lc] of FIB) {
          const price = pb + (pa - pb) * lvl, y = p.y(p.fwd(price));
          if (prevY != null) { ctx.fillStyle = rgba(lc, .07); ctx.fillRect(xa, Math.min(y, prevY), xb - xa, Math.abs(y - prevY)); }
          prevY = y;
          ctx.strokeStyle = lc; ctx.lineWidth = 1; seg(xa, y, xb, y);
          ctx.fillStyle = lc; ctx.textAlign = "left"; ctx.fillText(`${lvl} (${fmtP(price)})`, xa + 4, y - 7);
        }
        ctx.strokeStyle = rgba(col, .5); ctx.setLineDash([4, 4]); seg(x1, y1, x2, y2); ctx.setLineDash([]);
        break;
      }
      case "measure": {
        const a = dr.pts[0], b = dr.pts[1] || a, up = b.p >= a.p, mc = up ? "#2962ff" : DNC;
        ctx.fillStyle = rgba(mc, .14); ctx.fillRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
        ctx.strokeStyle = mc; ctx.lineWidth = 1.2;
        const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
        seg(mx, y1, mx, y2); seg(x1, my, x2, my);
        const bars = Math.round(tToIdx(b.t) - tToIdx(a.t)), d = b.p - a.p;
        labelBox([`${d >= 0 ? "+" : "−"}${fmtP(Math.abs(d))} (${fmtPct(a.p ? d / a.p * 100 : 0)})`, `${bars} bars, ${spanText(b.t - a.t)}`],
          mx, (up ? Math.min(y1, y2) - 46 : Math.max(y1, y2) + 6), mc);
        break;
      }
      case "text": {
        ctx.font = "500 12px Inter, system-ui, sans-serif";
        const w = ctx.measureText(dr.text || "").width + 12;
        dr._w = w;
        ctx.fillStyle = rgba(col, .16); ctx.fillRect(x1, y1 - 11, w, 22);
        ctx.fillStyle = c.dark ? "#cfd8ff" : "#1a3ea8"; ctx.textAlign = "left"; ctx.fillText(dr.text || "", x1 + 6, y1);
        ctx.font = FONT;
        break;
      }
    }
    if (sel) for (const [x, y] of pts) {
      ctx.beginPath(); ctx.arc(x, y, 4.5, 0, 7); ctx.fillStyle = c.bg; ctx.fill(); ctx.strokeStyle = col; ctx.lineWidth = 1.5; ctx.stroke();
    }
  }
  function segDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / L)) : 0;
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  }
  function hitShape(x, y) {
    const p = panes[0];
    if (!p || S.hideDraw) return null;
    for (let k = DRAW.length - 1; k >= 0; k--) {
      const dr = DRAW[k], pts = dr.pts.map(pt => ptPx(pt, p));
      for (let j = 0; j < pts.length; j++) if (Math.hypot(pts[j][0] - x, pts[j][1] - y) < 8) return {k, pt: j};
      const [x1, y1] = pts[0], [x2, y2] = pts[1] || pts[0];
      const inBox = (a, b, cc, d, m = 4) => x >= Math.min(a, cc) - m && x <= Math.max(a, cc) + m && y >= Math.min(b, d) - m && y <= Math.max(b, d) + m;
      let on = false;
      if (dr.type === "trend") on = segDist(x, y, x1, y1, x2, y2) < 6;
      else if (dr.type === "ray") { const [ex, ey] = rayEnd(x1, y1, x2, y2, p); on = segDist(x, y, x1, y1, ex, ey) < 6; }
      else if (dr.type === "hline") on = Math.abs(y - y1) < 6;
      else if (dr.type === "vline") on = Math.abs(x - x1) < 6;
      else if (dr.type === "rect" || dr.type === "measure") on = inBox(x1, y1, x2, y2);
      else if (dr.type === "fib") on = inBox(x1, y1, x2, y2) && FIB.some(([lvl]) => Math.abs(p.y(p.fwd(dr.pts[1].p + (dr.pts[0].p - dr.pts[1].p) * lvl)) - y) < 6);
      else if (dr.type === "text") on = x >= x1 && x <= x1 + (dr._w || 60) && Math.abs(y - y1) < 12;
      if (on) return {k, pt: null};
    }
    return null;
  }
  function ptAt(x, y) {
    const p = panes[0], i = Math.round(iOf(x)), t = i >= 0 && i < D.n ? D.t[i] : idxToT(i);
    y = Math.max(p.top, Math.min(p.top + p.h, y));
    let price = p.inv(p.v(y));
    if (S.magnet && i >= 0 && i < D.n) {
      let best = Infinity;
      for (const v of [D.o[i], D.h[i], D.l[i], D.c[i]]) { const d = Math.abs(p.y(p.fwd(v)) - y); if (d < best) { best = d; price = v; } }
    }
    return {t, p: price};
  }
  function startDraw(x, y) {
    const pt = ptAt(x, y);
    if (PENDING) { PENDING.pts[PENDING.pts.length - 1] = pt; finishDraw(); return; }
    const dr = {type: TOOL, pts: NPTS[TOOL] === 1 ? [pt] : [pt, {...pt}]};
    if (TOOL === "text") {
      const t = prompt("Note text");
      if (!t || !t.trim()) { setTool("cursor"); return; }
      dr.text = t.trim().slice(0, 200);
    }
    DRAW.push(dr); SEL = DRAW.length - 1;
    if (NPTS[TOOL] === 1) { finishDraw(); return; }
    PENDING = dr; M.drag = {mode: "newdraw", x0: x, y0: y};
  }
  function finishDraw() { PENDING = null; setTool("cursor"); saveSym(); schedule(); }
  function cancelDraw() {
    if (PENDING) { DRAW.splice(DRAW.indexOf(PENDING), 1); PENDING = null; SEL = -1; }
    setTool("cursor"); schedule();
  }

  // ================================================================ legend
  const studyLabel = st => st.key === "vol" ? "Volume" : [IND[st.key].short, ...IND[st.key].params.map(p => st.p[p.k])].join(" ");
  function buildLegend() {
    if (!legs) return;
    const row = (k, st) => `<div class="tc-row${st.hidden ? " off" : ""}" data-k="${k}"><span class="tc-nm">${esc(studyLabel(st))}</span><span class="tc-v"></span>
      <span class="tc-btns"><button data-a="hide" title="${st.hidden ? "Show" : "Hide"}">${st.hidden ? ic.eyeoff : ic.eye}</button>${IND[st.key].params.length ? `<button data-a="edit" title="Settings">${ic.gear}</button>` : ""}<button data-a="del" title="Remove">${ic.x}</button></span></div>`;
    let main = `<div class="tc-leg" data-p="main"><div class="tc-l0"><b>${esc(sym)}</b><span class="tc-m">${esc([IVL[D?.interval || S.interval], meta.exchange].filter(Boolean).join(" · "))}</span><span class="tc-ohlc"></span></div>`;
    S.studies.forEach((st, k) => { if (IND[st.key].kind !== "pane") main += row(k, st); });
    CMP.forEach((cp, j) => {
      main += `<div class="tc-row" data-c="${j}"><i style="background:${cp.color}"></i><span class="tc-nm">${esc(cp.sym)}</span><span class="tc-v">${cp.err ? "not found" : cp.v ? "" : "loading…"}</span>
        <span class="tc-btns"><button data-a="cdel" title="Remove">${ic.x}</button></span></div>`;
    });
    AV.forEach((a, j) => {
      main += `<div class="tc-row${a.hidden ? " off" : ""}" data-av="${j}"><i style="background:${a.color}"></i><span class="tc-nm">AVWAP ${esc(D ? fmtTime(a.t) : "")}</span><span class="tc-v"></span>
        <span class="tc-btns"><button data-a="avbands" title="Bands: off → ±1σ → ±1σ and ±2σ">σ${a.bands ? a.bands : ""}</button><label class="tc-clr" title="Colour"><input type="color" data-a="avcolor" value="${a.color}"></label>
        <button data-a="avhide" title="${a.hidden ? "Show" : "Hide"}">${a.hidden ? ic.eyeoff : ic.eye}</button><button data-a="avdel" title="Remove">${ic.x}</button></span></div>`;
    });
    legs.innerHTML = main + "</div>" + S.studies.map((st, k) => IND[st.key].kind === "pane" ? `<div class="tc-leg" data-p="${k}">${row(k, st)}</div>` : "").join("");
  }
  function legendValues() {
    const n = D.n, i = M.in && M.x < PW ? Math.max(0, Math.min(n - 1, Math.round(iOf(M.x)))) : n - 1;
    const ohlc = legs.querySelector(".tc-ohlc");
    if (ohlc) {
      const k = D.c[i] >= D.o[i] ? "up" : "down", ch = i ? D.c[i] - D.c[i - 1] : null;
      ohlc.innerHTML = `O<b class="${k}">${fmtP(D.o[i])}</b> H<b class="${k}">${fmtP(D.h[i])}</b> L<b class="${k}">${fmtP(D.l[i])}</b> C<b class="${k}">${fmtP(D.c[i])}</b>`
        + (ch == null ? "" : ` <b class="${cls(ch)}">${ch >= 0 ? "+" : "−"}${num(Math.abs(ch), decFor(D.c[i]))} (${fmtPct(ch / D.c[i - 1] * 100)})</b>`);
    }
    legs.querySelectorAll(".tc-row[data-k]").forEach(r => {
      const k = +r.dataset.k, st = S.studies[k], o = OUT[k], el = r.querySelector(".tc-v");
      if (!o || !el || !st) return;
      if (o.note) { el.textContent = o.note; return; }
      const f = x => fmtBy(o.fmt || (IND[st.key].kind === "pane" ? "num" : "price"), x), parts = [];
      if (st.key === "vol") parts.push(`<b>${compact(D.v[i])}</b>`);
      if (o.hist) parts.push(`<b style="color:${o.hist.col(i)}">${f(o.hist.v[i])}</b>`);
      for (const l of [...(o.lines || []), ...(o.dots || [])]) parts.push(`<b style="color:${l.c}">${f(l.v[i])}</b>`);
      el.innerHTML = parts.join(" ");
    });
    legs.querySelectorAll(".tc-row[data-av]").forEach(r => {
      const j = +r.dataset.av, o = AVO[j], el = r.querySelector(".tc-v");
      if (!o || !el) return;
      if (o.note) { el.textContent = o.note; return; }
      el.innerHTML = o.v[i] == null ? "—" : `<b>${fmtP(o.v[i])}</b>` + (AV[j].bands ? `±1σ ${fmtP(o.u1[i] - o.v[i])}` : "");
    });
    legs.querySelectorAll(".tc-row[data-c]").forEach(r => {
      const cp = CMP[+r.dataset.c];
      if (!cp?.v) return;
      const v = cp.v[i];
      r.querySelector(".tc-v").innerHTML = v == null ? "—" : `<b>${fmtP(v)}</b>${cp.base ? ` <b class="${cls(v - cp.base)}">${fmtPct((v / cp.base - 1) * 100)}</b>` : ""}`;
    });
  }

  // ================================================================ pop-ups
  function showPop(anchor, html) {
    pop.classList.remove("tc-ctxpop");
    pop.innerHTML = html; pop.hidden = false; pop.oninput = null; pop.onclick = null; pop.onkeydown = null;
    if (anchor) {
      const r = anchor.getBoundingClientRect(), R = root.getBoundingClientRect();
      pop.style.left = Math.max(8, Math.min(R.width - pop.offsetWidth - 8, r.left - R.left)) + "px";
      const below = r.bottom - R.top + 6, h = pop.offsetHeight;
      pop.style.top = (below + h > R.height - 8 ? Math.max(8, r.top - R.top - h - 6) : below) + "px";
    }
  }
  // (the click that follows the pointerdown which opened a fill's notes mustn't close them again)
  const closePop = () => { if (pop && !pop.hidden && !(pop._keep && performance.now() - pop._keep < 500)) { pop.hidden = true; pop.innerHTML = ""; } };
  // right-click on the price pane: alert, line, copy, AVWAP, replay, reset at the price and bar under the mouse
  function openCtx(cx, cy, price, i) {
    const dp = decFor(price), px = +price.toFixed(dp), pTxt = fmtP(px);
    const items = [
      !isF(sym) && !meta.macro && ["alert", `Add alert at ${pTxt}`],
      ["hline", `Horizontal line at ${pTxt}`],
      ["copy", `Copy price ${pTxt}`],
      ["avwap", "Anchor VWAP here"],
      ["replay", RP ? "Restart replay here" : "Start replay here"],
      ["reset", "Reset view"],
    ].filter(Boolean);
    showPop({getBoundingClientRect: () => ({left: cx, right: cx, top: cy, bottom: cy})},
      items.map(([k, l]) => `<button class="tc-item" data-ctx="${k}"><span>${esc(l)}</span></button>`).join("") + `<div class="tc-note" data-ctxmsg hidden></div>`);
    pop.classList.add("tc-ctxpop");
    const note = t => { const m = pop.querySelector("[data-ctxmsg]"); m.textContent = t; m.hidden = false; };
    pop.onclick = async e => {
      const b = e.target.closest("[data-ctx]");
      if (!b) return;
      const k = b.dataset.ctx;
      if (k === "alert") {
        const op = px >= D.c[D.n - 1] ? ">=" : "<=";
        try {
          const r = await fetch("/api/alerts", {method: "POST", headers: {"Content-Type": "application/json"},
            body: JSON.stringify({symbol: sym, kind: meta.rate ? "yield" : "price", op, target: px, note: "From the chart"})});
          if (!r.ok) throw new Error(String(r.status));
          note(`Alert set: ${sym} ${op === ">=" ? "≥" : "≤"} ${pTxt}. Manage it under the bell.`);
          setTimeout(closePop, 1600);
        } catch { note("Couldn't add the alert."); }
      } else if (k === "hline") { DRAW.push({type: "hline", pts: [{t: D.t[i], p: px}]}); saveSym(); closePop(); schedule(); }
      else if (k === "copy") {
        let ok = false;
        try { await navigator.clipboard.writeText(String(px)); ok = true; }
        catch {  // the async clipboard can be blocked (embedded browsers): fall back to a selected textarea
          const ta = document.createElement("textarea");
          ta.value = String(px); ta.style.cssText = "position:fixed;opacity:0;top:0;left:0";
          document.body.appendChild(ta); ta.select();
          try { ok = document.execCommand("copy"); } catch { ok = false; }
          ta.remove();
        }
        note(ok ? `Copied ${px}` : "Clipboard not available."); if (ok) setTimeout(closePop, 900);
      } else if (k === "avwap") { addAnchor(i); closePop(); }
      else if (k === "replay") { closePop(); startReplay(i); }
      else if (k === "reset") { S.yman = null; defaultView(); ui(); schedule(); closePop(); }
    };
  }
  function openIndicators(anchor) {
    const groups = [["On the price chart", k => IND[k].kind !== "pane"], ["In a pane below", k => IND[k].kind === "pane"]];
    const count = k => S.studies.filter(s => s.key === k).length;
    const render = () => groups.map(([h, f]) => `<h4>${h}</h4>` + Object.keys(IND).filter(f).map(k =>
      // a click turns an indicator on, or off (every copy) when it's on; "+" adds another copy with its own settings
      `<button class="tc-item${count(k) ? " on" : ""}" data-add="${k}" data-q="${esc((IND[k].name + " " + IND[k].short).toLowerCase())}" title="${count(k) ? "Remove" + (count(k) > 1 ? " all " + count(k) : "") : "Add"}"><span>${esc(IND[k].name)}</span><span class="tc-cnt">${count(k) ? "✓" + (count(k) > 1 ? " ×" + count(k) : "") : ""}${count(k) && k !== "vol" ? `<span class="tc-more" data-more="${k}" role="button" title="Add another ${esc(IND[k].name)} with its own settings">+</span>` : ""}</span></button>`).join("")).join("");
    showPop(anchor, `<input class="tc-in" type="search" placeholder="Search indicators" data-iq><div data-list>${render()}</div>`);
    const inp = pop.querySelector("[data-iq]"), list = pop.querySelector("[data-list]");
    inp.focus();
    const filter = () => {
      const t = inp.value.trim().toLowerCase();
      list.querySelectorAll("[data-add]").forEach(b => { b.hidden = t && !b.dataset.q.includes(t); });
      list.querySelectorAll("h4").forEach(h => { let n = h.nextElementSibling, any = false; while (n && n.tagName !== "H4") { if (!n.hidden) any = true; n = n.nextElementSibling; } h.hidden = !any; });
    };
    pop.oninput = filter;
    pop.onclick = e => {
      const more = e.target.closest("[data-more]"), b = e.target.closest("[data-add]");
      if (!b) return;
      if (more || !count(b.dataset.add)) addStudy(b.dataset.add);
      else removeStudies(b.dataset.add);
      list.innerHTML = render(); filter();
    };
  }
  function addStudy(key) {
    if (key === "vol" && S.studies.some(s => s.key === "vol")) return;
    const st = {key, p: defaults(key), color: nextColor(S.studies.map(s => s.color).filter(Boolean))};
    S.studies.push(st); calc(S.studies.length - 1);
    save(); buildLegend(); schedule();
  }
  function removeStudies(key) {
    for (let k = S.studies.length - 1; k >= 0; k--) if (S.studies[k].key === key) { S.studies.splice(k, 1); OUT.splice(k, 1); }
    save(); buildLegend(); schedule();
  }
  function removeStudy(k) { S.studies.splice(k, 1); OUT.splice(k, 1); save(); buildLegend(); closePop(); schedule(); }
  function editStudy(k, anchor) {
    const st = S.studies[k], def = IND[st.key];
    const field = p => p.opts
      ? `<select data-p="${p.k}">${p.opts.map(o => `<option${o === st.p[p.k] ? " selected" : ""}>${o}</option>`).join("")}</select>`
      : `<input type="number" data-p="${p.k}" value="${st.p[p.k]}" step="${p.step || 1}" min="${p.min ?? 1}">`;
    showPop(anchor, `<div class="tc-pop-h">${esc(def.name)}</div>` + def.params.map(p => `<label><span>${esc(p.label)}</span>${field(p)}</label>`).join("")
      + (def.kind === "volume" || ["ichi", "macd", "stoch", "stochrsi", "adx", "aroon", "st"].includes(st.key) ? "" : `<label><span>Colour</span><input type="color" data-color value="${st.color || PAL[0]}"></label>`)
      + `<div class="tc-pop-f"><button class="tc-btn" data-def>Defaults</button><button class="tc-btn on" data-done>Done</button></div>`);
    pop.oninput = e => {
      const t = e.target;
      if (t.dataset.p) {
        const pd = def.params.find(x => x.k === t.dataset.p);
        let v = pd.opts ? t.value : parseFloat(t.value);
        if (!pd.opts) { if (!isFinite(v) || v < (pd.min ?? 1) || v > 2000) return; if (!pd.step) v = Math.round(v); }
        st.p[pd.k] = v;
      } else if (t.dataset.color != null) st.color = t.value;
      else return;
      calc(k); save(); buildLegend(); schedule();
    };
    pop.onclick = e => {
      if (e.target.closest("[data-done]")) closePop();
      else if (e.target.closest("[data-def]")) { st.p = defaults(st.key); calc(k); save(); buildLegend(); editStudy(k, null); schedule(); }
    };
  }
  function openCompare(anchor) {
    const list = () => CMP.length ? `<h4>Comparing</h4>` + CMP.map((cp, j) => `<div class="tc-item"><span><i class="tc-dot" style="background:${cp.color}"></i>${esc(cp.sym)}</span><button class="tc-x" data-rm="${j}" title="Remove">${ic.x}</button></div>`).join("") : "";
    showPop(anchor, `<input class="tc-in" data-cq placeholder="Symbol or formula, e.g. SPY, XLY/XLP" autocomplete="off" spellcheck="false"><div data-res></div><div data-list>${list()}</div>
      <div class="tc-note">Comparing switches the price scale to % change from the first bar in view. Formulas: symbols, numbers, + − × ÷ and brackets; put spaces around a minus between symbols (CL=F - GC=F).</div>`);
    const inp = pop.querySelector("[data-cq]"), res = pop.querySelector("[data-res]"), refresh = () => { pop.querySelector("[data-list]").innerHTML = list(); };
    inp.focus();
    let timer = 0, tok = 0, results = [];
    pop.oninput = () => {
      clearTimeout(timer);
      const qq = inp.value.trim();
      if (!qq || isF(qq)) { res.innerHTML = qq ? `<div class="tc-note">Formula: press Enter to compare.</div>` : ""; results = []; return; }
      timer = setTimeout(async () => {
        const t = ++tok;
        try {
          const d = await getJSON("/api/search?q=" + encodeURIComponent(qq));
          if (t !== tok) return;
          results = d.results.slice(0, 8);
          res.innerHTML = results.map(r => `<button class="tc-item" data-sym="${esc(r.symbol)}"><span><b>${esc(r.symbol)}</b> <span class="muted">${esc(r.name || "")}</span></span><span class="tc-cnt">${esc(r.exchange || "")}</span></button>`).join("");
        } catch { /* typed symbols still work */ }
      }, 180);
    };
    pop.onkeydown = e => {
      if (e.key !== "Enter" || !inp.value.trim()) return;
      const typed = inp.value.trim().toUpperCase(), hit = isF(typed) ? null : results.find(r => r.symbol.toUpperCase() === typed) || results[0];
      addCompare(hit ? hit.symbol : typed); inp.value = ""; res.innerHTML = ""; results = []; refresh();
    };
    pop.onclick = e => {
      const b = e.target.closest("[data-sym]"), rm = e.target.closest("[data-rm]");
      if (b) { addCompare(b.dataset.sym); inp.value = ""; res.innerHTML = ""; results = []; refresh(); inp.focus(); }
      else if (rm) { CMP.splice(+rm.dataset.rm, 1); saveSym(); S.yman = null; buildLegend(); refresh(); schedule(); }
    };
  }
  function openDateRange(anchor) {
    if (!D || !D.n) return;
    const isoOf = ts => { const p = partsOf(D, ts); return `${p.Y}-${pad2(p.Mo + 1)}-${pad2(p.Dd)}`; };
    const i0 = Math.max(0, Math.min(D.n - 1, Math.floor(V.a)));
    const i1 = Math.max(0, Math.min(D.n - 1, Math.ceil(V.b)));
    const curFrom = isoOf(D.t[i0]), curTo = isoOf(D.t[i1]);
    const minAttr = D.intraday ? "" : ` min="${isoOf(D.t[0])}"`;
    const maxAttr = ` max="${isoOf(D.t[D.n - 1])}"`;
    showPop(anchor, `<div class="tc-pop-h">Custom Date Range</div>
      <label><span>From</span><input type="date" data-dfrom value="${curFrom}"${minAttr}${maxAttr}></label>
      <label><span>To</span><input type="date" data-dto value="${curTo}"${minAttr}${maxAttr}></label>
      <div class="tc-note" data-derr hidden style="color:var(--down)"></div>
      <div class="tc-pop-f"><button class="tc-btn" data-dcancel>Cancel</button><button class="tc-btn on" data-dapply>Apply</button></div>`);
    const fromIn = pop.querySelector("[data-dfrom]"), toIn = pop.querySelector("[data-dto]"), errEl = pop.querySelector("[data-derr]");
    const parseDay = (s, end) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || "").trim());
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], end ? 23 : 0, end ? 59 : 0, end ? 59 : 0) / 1000 : null;
    };
    const apply = () => {
      const t0 = parseDay(fromIn.value, false), t1 = parseDay(toIn.value, true);
      if (t0 == null || t1 == null) { errEl.textContent = "Select both From and To dates."; errEl.hidden = false; return; }
      if (t0 > t1) { errEl.textContent = "From date must be on or before To date."; errEl.hidden = false; return; }
      S.range = "custom"; S.yman = null;
      closePop();
      if (D.intraday && t0 < D.t[0] - 86400) loadBars("1d", {custom: [t0, t1]});
      else { setCustomRange(t0, t1); save(); ui(); schedule(); }
    };
    pop.onclick = e => {
      if (e.target.closest("[data-dapply]")) apply();
      else if (e.target.closest("[data-dcancel]")) closePop();
    };
    pop.onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); apply(); } };
    fromIn.focus();
  }
  function addCompare(s) {
    s = String(s || "").trim().toUpperCase();
    if (!s || s === String(sym).toUpperCase() || CMP.some(c => c.sym === s) || CMP.length >= 6 || !D) return;
    const c = {sym: s, color: nextColor(CMP.map(x => x.color).concat(["#2962ff"])), v: null};
    CMP.push(c); S.yman = null; saveSym(); buildLegend(); schedule();
    loadCmp(c);
  }

  // ================================================================ controls
  function msg(t) { const m = q(".tc-msg"); m.textContent = t; m.hidden = !t; }
  function setTool(t) {
    TOOL = t; if (t !== "cursor") SEL = -1;
    q(".tc-tools").querySelectorAll("[data-tool]").forEach(b => b.classList.toggle("on", b.dataset.tool === t));
  }
  function ui() {
    q("#tcIv").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.iv === (D?.interval || S.interval)));
    q("#tcRng").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.r === S.range));
    if (q("#tcDate")) q("#tcDate").classList.toggle("on", S.range === "custom");
    q("#tcType").value = S.type;
    const pct = S.scale === "pct" || CMP.length > 0;
    root.querySelectorAll("[data-sc]").forEach(b => b.classList.toggle("on", b.dataset.sc === "pct" ? pct : !pct && S.scale === b.dataset.sc));
    q("#tcAuto").classList.toggle("on", !S.yman);
    q('[data-x="magnet"]').classList.toggle("on", !!S.magnet);
    q('[data-x="hide"]').classList.toggle("on", !!S.hideDraw);
    if (q("#tcEv")) q("#tcEv").classList.toggle("on", !!S.showEvents);
    if (q("#tcExt")) q("#tcExt").classList.toggle("on", !!S.ext);
    if (q("#tcSplit")) q("#tcSplit").textContent = (S.split || "1x1").replace("x", "×");
    q("#tcTz").textContent = D ? (D.intraday ? "Times: " + D.tz.split("/").pop().replace(/_/g, " ") : D.interval === "1d" ? "Daily bars" : D.interval === "1wk" ? "Weekly bars" : "Monthly bars") : "";
  }
  let fsPh = null, fsBackdrop = null, fsAnim = null;
  const fsOn = () => document.fullscreenElement === root || root.classList.contains("fs");
  const fsClipFor = r => {
    const top = Math.max(0, Math.round(r.top));
    const right = Math.max(0, Math.round(innerWidth - r.right));
    const bottom = Math.max(0, Math.round(innerHeight - r.bottom));
    const left = Math.max(0, Math.round(r.left));
    return `inset(${top}px ${right}px ${bottom}px ${left}px round 16px)`;
  };
  function fsUI() {
    if (document.fullscreenElement === root) root.classList.remove("fs");
    const on = fsOn(), b = q("#tcFs");
    b.innerHTML = (on ? ic.fsx : ic.fs) + `<span>${on ? "Exit full screen" : "Full screen"}</span>`;
    b.title = (on ? "Exit full screen" : "Full screen") + " (F)";
    requestAnimationFrame(() => { resize(); SPLIT_STATE.forEach(drawSplitPane); });
  }
  function toggleFs() {
    if (document.fullscreenElement) { document.exitFullscreen(); return; }
    if (fsAnim) { fsAnim.cancel(); fsAnim = null; }
    if (root.classList.contains("fs")) {
      const target = fsPh?.getBoundingClientRect();
      if (fsBackdrop) fsBackdrop.classList.remove("show");
      const finishExit = () => {
        fsAnim = null;
        root.classList.remove("fs");
        if (fsPh) { fsPh.remove(); fsPh = null; }
        if (fsBackdrop) { fsBackdrop.remove(); fsBackdrop = null; }
        document.body.style.overflow = "";
        fsUI();
      };
      if (!REDUCED && root.animate && target && target.width > 0 && target.height > 0) {
        const dx = (target.left + target.width / 2) - innerWidth / 2;
        const dy = (target.top + target.height / 2) - innerHeight / 2;
        fsAnim = root.animate([
          {clipPath: "inset(0px 0px 0px 0px round 0px)", transform: "translate(0px, 0px) scale(1)", opacity: 1},
          {clipPath: fsClipFor(target), transform: `translate(${(dx * 0.14).toFixed(1)}px, ${(dy * 0.14).toFixed(1)}px) scale(0.96)`, opacity: 0.88},
        ], {duration: 260, easing: "cubic-bezier(0.4, 0, 0.2, 1)", fill: "forwards"});
        fsAnim.onfinish = () => { const a = fsAnim; fsAnim = null; a?.cancel(); finishExit(); };
        fsAnim.oncancel = () => { fsAnim = null; };
      } else finishExit();
      return;
    }
    const rect = root.getBoundingClientRect();
    if (!fsPh) {
      fsPh = document.createElement("div");
      fsPh.className = "tc-ph";
      fsPh.style.height = rect.height + "px";
      root.parentNode.insertBefore(fsPh, root);
    }
    if (!fsBackdrop) {
      fsBackdrop = document.createElement("div");
      fsBackdrop.className = "tc-backdrop";
      document.body.appendChild(fsBackdrop);
      requestAnimationFrame(() => fsBackdrop?.classList.add("show"));
    }
    document.body.style.overflow = "hidden";
    root.classList.add("fs");
    fsUI();
    resize();
    SPLIT_STATE.forEach(drawSplitPane);
    if (!REDUCED && root.animate && rect.width > 0 && rect.height > 0) {
      const dx = (rect.left + rect.width / 2) - innerWidth / 2;
      const dy = (rect.top + rect.height / 2) - innerHeight / 2;
      fsAnim = root.animate([
        {clipPath: fsClipFor(rect), transform: `translate(${(dx * 0.14).toFixed(1)}px, ${(dy * 0.14).toFixed(1)}px) scale(0.96)`, opacity: 0.88},
        {clipPath: "inset(0px 0px 0px 0px round 0px)", transform: "translate(0px, 0px) scale(1)", opacity: 1},
      ], {duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)"});
      fsAnim.onfinish = fsAnim.oncancel = () => { fsAnim = null; resize(); SPLIT_STATE.forEach(drawSplitPane); };
    }
  }
  function resize() {
    if (!stage) return;
    W = stage.clientWidth; H = stage.clientHeight; dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
    schedule();
  }
  const visibleNow = () => root && root.getClientRects().length > 0;

  function build(el) {
    root = el;
    root.classList.add("tc");
    root.innerHTML = `
      <div class="tc-top">
        <b class="tc-sym" id="tcSym"></b>
        <div class="seg sm" id="tcIv">${INTERVALS.map(([k, l]) => `<button data-iv="${k}" title="${l} bars">${l}</button>`).join("")}</div>
        <select class="tc-sel" id="tcType" title="Chart type">${TYPES.map(([k, l]) => `<option value="${k}">${l}</option>`).join("")}</select>
        <button class="tc-btn" id="tcInd">${ic.fx}Indicators</button>
        <button class="tc-btn" id="tcTpl">Templates</button>
        <button class="tc-btn" id="tcCmp">${ic.plus}Compare</button>
        <button class="tc-btn" id="tcEv" title="Show earnings, dividends & macro events, and your trades">Events</button>
        <button class="tc-btn" id="tcExt" title="Pre-market and after-hours trading on intraday intervals (US stocks and ETFs), on a shaded background">Ext. hours</button>
        <button class="tc-btn" id="tcSplit" title="Split layout (1×1, 2×1, 2×2)">1×1</button>
        <button class="tc-btn" id="tcReplay" title="Bar replay: click a bar to start, then step (→) or play (Space) and paper trade">${ic.replay}Replay</button>
        <span class="tc-sp"></span>
        <button class="tc-btn" id="tcReset" title="Reset the view">${ic.reset}</button>
        <button class="tc-btn" id="tcFs"></button>
      </div>
      <div class="tc-rp" id="tcRp" hidden>
        <span class="tc-rp-hint">Click a bar to start the replay there. Esc cancels.</span>
        <button class="tc-btn" data-rp="cancel">Cancel</button>
        <div class="tc-rp-ctl">
          <button class="tc-btn" data-rp="play" title="Play / pause (Space)"></button>
          <button class="tc-btn" data-rp="step" title="Next bar (→)">${ic.step}</button>
          <label class="tc-rp-spd" title="Bars per second while playing"><input type="range" min="1" max="10" step="1" data-rp="speed"><span data-rp="spdv"></span></label>
          <span class="tc-rp-date" data-rp="date"></span>
          <span class="tc-sp"></span>
          <input class="tc-rp-size" type="number" min="0" step="any" data-rp="size" title="Order size">
          <div class="seg sm" data-rp="mode"><button data-m="shares">Shares</button><button data-m="dollars">$</button></div>
          <button class="tc-btn tc-rp-buy" data-rp="buy" title="Buy at the next bar's open">Buy</button>
          <button class="tc-btn tc-rp-sell" data-rp="sell" title="Sell (or go short) at the next bar's open">Sell</button>
          <button class="tc-btn" data-rp="close" title="Close the position at the next bar's open">Close</button>
          <button class="tc-btn" data-rp="exit" title="End the replay and see the summary">Exit</button>
        </div>
        <div class="tc-rp-st" data-rp="pnl"></div>
      </div>
      <div class="tc-body">
        <div class="tc-tools">${TOOLS.map(([k, l]) => `<button data-tool="${k}" title="${l}">${ic[k]}</button>`).join("")}<hr>
          <button data-x="magnet" title="Magnet: snap points to the bar's open, high, low or close">${ic.magnet}</button>
          <button data-x="hide" title="Hide drawings">${ic.eyeoff}</button>
          <button data-x="clear" title="Remove all drawings">${ic.trash}</button></div>
        <div class="tc-main-grid" id="tcGrid">
          <div class="tc-stage"><canvas></canvas><div class="tc-legs"></div><div class="tc-msg" hidden></div></div>
          <div class="tc-splits" id="tcSplits" hidden></div>
        </div>
      </div>
      <div class="tc-bot">
        <div class="seg sm" id="tcRng">${RANGES.map(r => `<button data-r="${r[0]}" title="${r[0]} of ${IVL[r[1]]} bars">${r[0]}</button>`).join("")}</div>
        <button class="tc-btn" id="tcDate" title="Custom date range">${ic.cal}<span>Custom</span></button>
        <span class="pill flat" id="tcChg"></span>
        <span class="tc-sp"></span>
        <span class="tc-tz" id="tcTz"></span>
        <button class="tc-btn" data-sc="pct" title="Percent scale">%</button>
        <button class="tc-btn" data-sc="log" title="Logarithmic scale">log</button>
        <button class="tc-btn" id="tcAuto" title="Fit the price scale to the bars in view">auto</button>
      </div>
      <div class="tc-pop" hidden></div>`;
    stage = q(".tc-stage"); cv = q("canvas"); ctx = cv.getContext("2d"); legs = q(".tc-legs"); pop = q(".tc-pop");
    fsUI(); setTool("cursor");
    if (typeof initSegs === "function") initSegs(root);

    q("#tcIv").onclick = e => { const b = e.target.closest("[data-iv]"); if (b && D) { S.range = null; loadBars(b.dataset.iv, {keep: true}); } };
    q("#tcRng").onclick = e => {
      const b = e.target.closest("[data-r]"); if (!b || !D) return;
      const r = RANGES.find(x => x[0] === b.dataset.r); S.range = r[0];
      if (r[1] !== D.interval) loadBars(r[1], {range: r});
      else { setRange(r); S.yman = null; save(); ui(); schedule(); }
    };
    q("#tcDate").onclick = e => { e.stopPropagation(); openDateRange(e.currentTarget); };
    q("#tcType").onchange = e => { S.type = e.target.value; save(); schedule(); };
    q("#tcInd").onclick = e => { e.stopPropagation(); openIndicators(e.currentTarget); };
    q("#tcTpl").onclick = e => { e.stopPropagation(); openTemplates(e.currentTarget); };
    q("#tcCmp").onclick = e => { e.stopPropagation(); openCompare(e.currentTarget); };
    q("#tcEv").onclick = () => { S.showEvents = !S.showEvents; save(); ui(); schedule(); };
    q("#tcExt").onclick = () => {
      S.ext = !S.ext; save(); ui();
      if (D?.intraday) loadBars(S.interval, {keep: true});
    };
    q("#tcSplit").onclick = () => {
      const order = ["1x1", "2x1", "2x2"];
      S.split = order[(order.indexOf(S.split || "1x1") + 1) % order.length];
      save(); ui(); renderSplits();
    };
    q("#tcReset").onclick = () => { if (!D) return; S.yman = null; defaultView(); ui(); schedule(); };
    q("#tcReplay").onclick = e => { e.stopPropagation(); pickReplay(); };
    const rpBar = q("#tcRp");
    rpBar.addEventListener("click", e => {
      const b = e.target.closest("[data-rp],[data-m]");
      if (!b) return;
      e.stopPropagation();
      if (b.dataset.m) { S.rpMode = b.dataset.m; save(); rpUI(); return; }
      const a = b.dataset.rp;
      if (a === "play") rpPlay();
      else if (a === "step") rpStep();
      else if (a === "buy" || a === "sell" || a === "close") rpOrder(a);
      else if (a === "exit") endReplay(true, b);
      else if (a === "cancel") endReplay(false);
    });
    rpBar.querySelector('[data-rp="speed"]').oninput = e => { S.rpSpeed = +e.target.value; save(); if (RP?.timer) { clearInterval(RP.timer); RP.timer = setInterval(rpStep, 1000 / S.rpSpeed); } rpUI(); };
    q("#tcFs").onclick = toggleFs;
    q("#tcAuto").onclick = () => { S.yman = null; ui(); schedule(); };
    root.querySelectorAll("[data-sc]").forEach(b => b.onclick = () => {
      const k = b.dataset.sc;
      if (k === "pct" && CMP.length) return;  // comparisons need the percent scale
      S.scale = S.scale === k ? "lin" : k; S.yman = null; save(); ui(); schedule();
    });
    q(".tc-tools").onclick = e => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.dataset.tool) { if (PENDING) cancelDraw(); setTool(TOOL === b.dataset.tool && b.dataset.tool !== "cursor" ? "cursor" : b.dataset.tool); return; }
      if (b.dataset.x === "magnet") S.magnet = !S.magnet;
      if (b.dataset.x === "hide") S.hideDraw = !S.hideDraw;
      if (b.dataset.x === "clear" && DRAW.length && confirm(`Remove all ${DRAW.length} drawing${DRAW.length === 1 ? "" : "s"} on ${sym}?`)) { DRAW = []; SEL = -1; PENDING = null; saveSym(); }
      save(); ui(); schedule();
    };
    legs.addEventListener("click", e => {
      const b = e.target.closest("button[data-a]"); if (!b) return;
      e.stopPropagation();
      const r = b.closest(".tc-row"), a = b.dataset.a;
      if (r.dataset.k != null) {
        const k = +r.dataset.k;
        if (a === "del") removeStudy(k);
        else if (a === "hide") { S.studies[k].hidden = !S.studies[k].hidden; save(); buildLegend(); schedule(); }
        else if (a === "edit") editStudy(k, b);
      } else if (r.dataset.av != null) {
        const j = +r.dataset.av, av = AV[j];
        if (a === "avdel") AV.splice(j, 1);
        else if (a === "avhide") av.hidden = !av.hidden;
        else if (a === "avbands") av.bands = ((av.bands || 0) + 1) % 3;
        else return;
        saveSym(); calcAv(); buildLegend(); schedule();
      } else if (a === "cdel") { CMP.splice(+r.dataset.c, 1); saveSym(); S.yman = null; buildLegend(); ui(); schedule(); }
    });
    legs.addEventListener("input", e => {
      if (e.target.dataset.a !== "avcolor") return;
      const r = e.target.closest(".tc-row"), av = AV[+r.dataset.av];
      if (!av) return;
      av.color = e.target.value; r.querySelector("i").style.background = av.color; saveSym(); schedule();
    });
    legs.addEventListener("dblclick", e => { const r = e.target.closest(".tc-row[data-k]"); if (r && IND[S.studies[+r.dataset.k].key].params.length) editStudy(+r.dataset.k, r); });
    pop.addEventListener("click", e => e.stopPropagation());
    document.addEventListener("click", closePop);

    // ---- pointer: pan, zoom, price-scale drag, pane resize, drawing
    const pos = e => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
    cv.addEventListener("pointerdown", e => {
      if (!D || e.button !== 0) return;
      closePop();
      const [x, y] = pos(e), p = paneAt(y);
      cv.setPointerCapture(e.pointerId);
      M.x = x; M.y = y;
      if (RPICK && p?.main && x < PW) { cv.releasePointerCapture?.(e.pointerId); startReplay(iOf(x)); return; }
      if (PENDING) { startDraw(x, y); return; }
      const sep = panes.find(pp => !pp.main && Math.abs(y - pp.top) < 5);
      if (sep && x < PW) { M.drag = {mode: "sep", y0: y, h0: SH}; return; }
      if (x >= PW) { if (p) M.drag = {mode: "yscale", y0: y, p, lo: p.lo, hi: p.hi}; return; }
      if (p?.main && TOOL === "avwap") { addAnchor(iOf(x)); setTool("cursor"); return; }
      if (p?.main && TOOL !== "cursor") { startDraw(x, y); schedule(); return; }
      if (p?.main && FILL_HITS.length) {
        const fh = FILL_HITS.find(h => Math.hypot(x - h.x, y - h.y) <= 9);
        if (fh) { cv.releasePointerCapture?.(e.pointerId); openFill(fh); e.stopPropagation(); return; }
      }
      if (p?.main) {
        const h = hitShape(x, y);
        if (h) { SEL = h.k; M.drag = {mode: h.pt != null ? "pt" : "move", k: h.k, pt: h.pt, x0: x, y0: y, orig: DRAW[h.k].pts.map(pt => ({...pt}))}; schedule(); return; }
      }
      if (SEL >= 0) { SEL = -1; schedule(); }
      M.drag = {mode: "pan", x0: x, y0: y, a: V.a, b: V.b, yman: S.yman && {...S.yman}, p};
    });
    cv.addEventListener("pointermove", e => {
      if (!D) return;
      const [x, y] = pos(e); M.x = x; M.y = y; M.in = true;
      const d = M.drag;
      if (d?.mode === "pan") {
        const s = (x - d.x0) / bw(); V.a = d.a - s; V.b = d.b - s; clampView();
        if (d.yman && d.p?.main) { const dv = (y - d.y0) / d.p.h * (d.yman.hi - d.yman.lo); S.yman = {lo: d.yman.lo + dv, hi: d.yman.hi + dv}; }
        if (S.range && Math.abs(x - d.x0) > 3) { S.range = null; ui(); }
      } else if (d?.mode === "yscale") {
        if (d.p.main) { const f = Math.exp((y - d.y0) * 0.005), mid = (d.lo + d.hi) / 2, half = (d.hi - d.lo) / 2 * f; S.yman = {lo: mid - half, hi: mid + half}; ui(); }
      } else if (d?.mode === "sep") {
        S.paneH = Math.round(Math.max(50, Math.min((H - XH) * 0.45, d.h0 - (y - d.y0))));
      } else if (d?.mode === "pt") {
        DRAW[d.k].pts[d.pt] = ptAt(x, y);
      } else if (d?.mode === "move") {
        const p = panes[0], di = Math.round((x - d.x0) / bw()), dv = p.v(y) - p.v(d.y0);
        DRAW[d.k].pts = d.orig.map(pt => ({t: idxToT(Math.round(tToIdx(pt.t)) + di), p: p.inv(p.fwd(pt.p) + dv)}));
      } else if (PENDING) {
        PENDING.pts[PENDING.pts.length - 1] = ptAt(x, y);
      }
      if (!d) {
        const p = paneAt(y);
        stage.style.cursor = panes.some(pp => !pp.main && Math.abs(y - pp.top) < 5) && x < PW ? "row-resize"
          : x >= PW ? "ns-resize" : TOOL !== "cursor" || PENDING ? "crosshair" : p?.main && hitShape(x, y) ? "pointer" : "crosshair";
      }
      schedule();
    });
    const up = () => {
      const d = M.drag; M.drag = null;
      if (!d) return;
      if (d.mode === "newdraw") {
        if (Math.hypot(M.x - d.x0, M.y - d.y0) > 6 && PENDING) { PENDING.pts[PENDING.pts.length - 1] = ptAt(M.x, M.y); finishDraw(); }
        return;  // otherwise wait for a second click
      }
      if (d.mode === "pt" || d.mode === "move") saveSym();
      if (d.mode === "sep") save();
      schedule();
    };
    cv.addEventListener("pointerup", up);
    cv.addEventListener("pointercancel", up);
    cv.addEventListener("pointerleave", () => { M.in = false; schedule(); });
    cv.addEventListener("contextmenu", e => {
      if (!D) return;
      const [x, y] = pos(e), p = paneAt(y);
      if (!p?.main || x >= PW || !p.inv) return;
      e.preventDefault();
      if (PENDING) cancelDraw();
      openCtx(e.clientX, e.clientY, p.inv(p.v(y)), Math.max(0, Math.min(D.n - 1, Math.round(iOf(x)))));
    });
    cv.addEventListener("dblclick", e => {
      const [x, y] = pos(e);
      if (x >= PW) { S.yman = null; ui(); schedule(); return; }
      const h = hitShape(x, y);
      if (h && DRAW[h.k].type === "text") {
        const t = prompt("Note text", DRAW[h.k].text || "");
        if (t != null) { if (t.trim()) DRAW[h.k].text = t.trim().slice(0, 200); else { DRAW.splice(h.k, 1); SEL = -1; } saveSym(); schedule(); }
      }
    });
    cv.addEventListener("wheel", e => {
      if (!D) return;
      e.preventDefault();
      const [x] = pos(e);
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) { const s = e.deltaX / bw(); V.a += s; V.b += s; }
      else {
        const w = V.b - V.a, nw = w * Math.exp(Math.max(-60, Math.min(60, e.deltaY)) * 0.004), ai = iOf(Math.min(x, PW)), r = (ai - V.a) / w;
        V.a = ai - r * nw; V.b = V.a + nw;
      }
      clampView();
      if (S.range) { S.range = null; ui(); }
      schedule();
    }, {passive: false});
    document.addEventListener("keydown", e => {
      if (!visibleNow() || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || "")) return;
      // hotkeys: F full screen; Alt+H/T/F/V horizontal line, trend line, Fibonacci, anchored VWAP
      const TOOLKEY = {KeyH: "hline", KeyT: "trend", KeyF: "fib", KeyV: "avwap"};
      if (e.altKey && !e.ctrlKey && !e.metaKey && TOOLKEY[e.code] && D) {
        if (PENDING) cancelDraw();
        setTool(TOOL === TOOLKEY[e.code] ? "cursor" : TOOLKEY[e.code]); e.preventDefault(); return;
      }
      if (e.code === "KeyF" && !e.altKey && !e.ctrlKey && !e.metaKey) { toggleFs(); e.preventDefault(); return; }
      if (RP && e.key === "ArrowRight" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) { rpStep(); e.preventDefault(); return; }
      if (RP && e.key === " " && !e.altKey && !e.ctrlKey && !e.metaKey) { rpPlay(); e.preventDefault(); return; }
      if (e.key === "Escape") {
        if (!pop.hidden) closePop();
        else if (RPICK) endReplay(false);
        else if (PENDING || TOOL !== "cursor") cancelDraw();
        else if (SEL >= 0) { SEL = -1; schedule(); }
        else if (root.classList.contains("fs")) toggleFs();
      } else if ((e.key === "Delete" || e.key === "Backspace") && SEL >= 0 && !PENDING) {
        DRAW.splice(SEL, 1); SEL = -1; saveSym(); schedule(); e.preventDefault();
      }
    });
    document.addEventListener("fullscreenchange", fsUI);
    new ResizeObserver(resize).observe(stage);
    new MutationObserver(schedule).observe(document.documentElement, {attributes: true, attributeFilter: ["data-theme"]});
    // live: refresh intraday and daily bars while the market is open and the chart is on screen
    setInterval(async () => {
      if (!D || RP || !visibleNow() || !marketOpen() || ["1wk", "1mo"].includes(D.interval) || M.drag || PENDING) return;
      try {
        const d = await barsFor(sym, D.interval, S.ext);
        if (!D || d.interval !== D.interval || M.drag) return;
        const atRight = V.b >= D.n - 1, grow = d.t.length - D.n;
        D = prep(d); calcAll();
        for (const c of CMP) if (c.raw) c.v = align(c.raw);
        if (atRight && grow > 0 && grow < 50) { V.a += grow; V.b += grow; }
        schedule();
      } catch { /* keep the bars we have */ }
    }, 20000);
  }

  function show(symbol, m) {
    meta = m || {};
    if (!root) { loadSettings(); build($("tc")); }
    if (meta.macro) {
      if (["candles", "hollow", "ha", "bars"].includes(S.type)) S.type = "area";
      if (["1m", "5m", "15m", "30m", "1h"].includes(S.interval)) { S.interval = "1d"; S.range = "1Y"; }
      ui();
    }
    if (symbol !== sym) {
      if (RP || RPICK) endReplay(true);
      sym = symbol;
      q("#tcSym").textContent = sym;
      CMP = readJSON("tc:cmp:" + sym, []).filter(c => c && c.sym).map(c => ({sym: c.sym, color: c.color, v: null}));
      DRAW = readJSON("tc:draw:" + sym, []).filter(d => d && NPTS[d.type] && d.type !== "avwap" && Array.isArray(d.pts));
      AV = readJSON("tc:avwap:" + sym, []).filter(a => a && isFinite(a.t)).slice(0, 8); AVO = [];
      SEL = -1; PENDING = null; D = null; EVENTS = []; FILLS = null;
      loadBars(S.interval, {range: RANGES.find(r => r[0] === S.range && r[1] === S.interval)});
      if (!isF(symbol)) { loadEvents(symbol); loadFills(symbol); }
      renderSplits();
      const pendChart = window.consumeAiAction?.("update_chart");
      if (pendChart && (!pendChart.symbol || pendChart.symbol.toUpperCase() === sym.toUpperCase())) {
        setTimeout(() => applyAction(pendChart), 120);
      }
    }
    requestAnimationFrame(resize);
  }

  async function loadEvents(s) {
    try {
      const d = await getJSON(`/api/events?symbol=${encodeURIComponent(s)}`);
      if (s !== sym) return;
      EVENTS = (d.events || []).map(ev => ({...ev, t: Date.parse(ev.date + "T12:00:00Z") / 1000}));
      schedule();
    } catch { EVENTS = []; }
  }

  function openTemplates(anchor) {
    const getCustom = () => readJSON("tc:tpls:v1", []);
    const renderList = () => {
      const custom = getCustom();
      return `<h4>Presets</h4>`
        + BUILTIN_TPLS.map((t, i) => `<button class="tc-item" data-bi="${i}"><span>${esc(t.name)}</span><span class="tc-cnt">${t.studies.length}</span></button>`).join("")
        + (custom.length ? `<h4>Saved</h4>` + custom.map((t, i) => `<div class="tc-item" data-ci="${i}"><span>${esc(t.name)}</span><button class="tc-x" data-rm="${i}" title="Delete">${ic.x}</button></div>`).join("") : "")
        + `<div class="tc-tpl-save"><input class="tc-in" data-tname placeholder="Save current as…" autocomplete="off"><button class="tc-btn on" data-tsave>Save</button></div>`;
    };
    showPop(anchor, renderList());
    const applyTpl = t => {
      if (t.type) S.type = t.type;
      S.studies = (t.studies || []).filter(st => IND[st.key]).map(st => ({...st, p: {...defaults(st.key), ...st.p}}));
      calcAll(); S.yman = null; save(); ui(); buildLegend(); closePop(); schedule();
    };
    pop.onclick = e => {
      const bi = e.target.closest("[data-bi]");
      if (bi) { applyTpl(BUILTIN_TPLS[+bi.dataset.bi]); return; }
      const rm = e.target.closest("[data-rm]");
      if (rm) { const c = getCustom(); c.splice(+rm.dataset.rm, 1); localStorage.setItem("tc:tpls:v1", JSON.stringify(c)); pop.innerHTML = renderList(); return; }
      const ci = e.target.closest("[data-ci]");
      if (ci) { applyTpl(getCustom()[+ci.dataset.ci]); return; }
      if (e.target.closest("[data-tsave]")) {
        const name = (pop.querySelector("[data-tname]").value || "").trim().slice(0, 40);
        if (!name) return;
        const c = getCustom();
        c.unshift({name, type: S.type, studies: S.studies.map(({key, p, color, hidden}) => ({key, p, color, hidden}))});
        localStorage.setItem("tc:tpls:v1", JSON.stringify(c.slice(0, 12)));
        pop.innerHTML = renderList();
      }
    };
  }

  // Multi-chart split layouts (2x1, 2x2 synced timeframes)
  const SPLIT_PANES = {"1x1": [], "2x1": ["1h"], "2x2": ["1mo", "1wk", "15m"]};
  const SPLIT_STATE = [];
  function renderSplits() {
    const grid = q("#tcGrid"), box = q("#tcSplits");
    if (!grid || !box) return;
    const ivs = SPLIT_PANES[S.split || "1x1"] || [];
    grid.className = "tc-main-grid split-" + (S.split || "1x1");
    box.hidden = !ivs.length;
    SPLIT_STATE.length = 0;
    if (!ivs.length) { box.innerHTML = ""; requestAnimationFrame(resize); return; }
    box.innerHTML = ivs.map((iv, idx) => `<div class="tc-spane" data-idx="${idx}"><div class="tc-spane-h">${esc(sym)} · ${esc(IVL[iv] || iv)}</div><canvas></canvas></div>`).join("");
    ivs.forEach((iv, idx) => {
      const pane = box.querySelector(`[data-idx="${idx}"]`), cnv = pane.querySelector("canvas");
      const st = {iv, pane, cnv, d: null, hoverIdx: -1};
      SPLIT_STATE.push(st);
      barsFor(sym, iv, S.ext).then(d => {
        if (d.symbol !== sym) return;
        st.d = prep(d);
        drawSplitPane(st);
      }).catch(() => {});
      cnv.addEventListener("mousemove", e => {
        if (!st.d) return;
        const rect = cnv.getBoundingClientRect(), x = e.clientX - rect.left;
        const n = st.d.n, viewN = Math.min(n, 120), i0 = Math.max(0, n - viewN);
        const i = Math.max(i0, Math.min(n - 1, Math.round(i0 + (x / rect.width) * (n - 1 - i0))));
        syncT = st.d.t[i];
        SPLIT_STATE.forEach(drawSplitPane);
      });
      cnv.addEventListener("mouseleave", () => { syncT = null; SPLIT_STATE.forEach(drawSplitPane); });
    });
    requestAnimationFrame(resize);
  }

  function drawSplitPane(st) {
    const {cnv, d} = st; if (!d || !cnv.clientWidth) return;
    const w = cnv.clientWidth, h = cnv.clientHeight, dp = window.devicePixelRatio || 1;
    cnv.width = Math.round(w * dp); cnv.height = Math.round(h * dp);
    const c2 = cnv.getContext("2d"), th = colors();
    c2.setTransform(dp, 0, 0, dp, 0, 0);
    c2.clearRect(0, 0, w, h);
    const n = d.n, viewN = Math.min(n, 120), i0 = Math.max(0, n - viewN), i1 = n - 1;
    let lo = Infinity, hi = -Infinity;
    for (let i = i0; i <= i1; i++) { if (d.l[i] < lo) lo = d.l[i]; if (d.h[i] > hi) hi = d.h[i]; }
    if (!isFinite(lo) || hi <= lo) { lo = 0; hi = 1; }
    const pad = (hi - lo) * 0.08; lo -= pad; hi += pad;
    const xAt = i => ((i - i0 + 0.5) / Math.max(1, i1 - i0 + 1)) * (w - 48);
    const yAt = v => 8 + (1 - (v - lo) / (hi - lo)) * (h - 20);
    const bw = Math.max(1, (w - 48) / Math.max(1, i1 - i0 + 1) * 0.65);
    for (let i = i0; i <= i1; i++) {
      const up = d.c[i] >= d.o[i], col = up ? th.up : th.down, x = xAt(i);
      c2.strokeStyle = col; c2.fillStyle = col; c2.lineWidth = 1;
      c2.beginPath(); c2.moveTo(x, yAt(d.h[i])); c2.lineTo(x, yAt(d.l[i])); c2.stroke();
      const yo = yAt(d.o[i]), yc = yAt(d.c[i]);
      c2.fillRect(x - bw / 2, Math.min(yo, yc), bw, Math.max(1, Math.abs(yc - yo)));
    }
    const last = d.c[i1];
    c2.fillStyle = th.t2; c2.font = "11px Inter, system-ui, sans-serif"; c2.textAlign = "left";
    c2.fillText(fmtP(last), w - 44, Math.max(12, Math.min(h - 8, yAt(last) + 3)));
    if (syncT != null) {
      let best = i0, bd = Infinity;
      for (let i = i0; i <= i1; i++) { const diff = Math.abs(d.t[i] - syncT); if (diff < bd) { bd = diff; best = i; } }
      const sx = Math.round(xAt(best)) + 0.5;
      c2.strokeStyle = th.cross; c2.setLineDash([3, 3]);
      c2.beginPath(); c2.moveTo(sx, 0); c2.lineTo(sx, h); c2.stroke(); c2.setLineDash([]);
    }
  }
  function applyAction(act) {
    if (!act || !root) return false;
    const normKey = k => {
      const m = String(k || "").toLowerCase();
      return m === "supertrend" ? "st" : m;
    };
    let needRecalc = false;
    if (Array.isArray(act.remove_indicators) && act.remove_indicators.length) {
      const rm = new Set(act.remove_indicators.map(normKey));
      if (rm.has("all")) S.studies = S.studies.filter(st => st.key === "vol");
      else S.studies = S.studies.filter(st => !rm.has(st.key));
      needRecalc = true;
    }
    if (Array.isArray(act.add_indicators)) {
      for (const item of act.add_indicators) {
        const k = normKey(item?.key);
        if (!IND[k]) continue;
        if (k === "vol" && S.studies.some(s => s.key === "vol")) continue;
        const p = defaults(k);
        if (item.len != null && "len" in p) p.len = Math.max(1, Math.min(500, Math.round(Number(item.len))));
        const color = item.color || nextColor(S.studies.map(s => s.color).filter(Boolean));
        S.studies.push({key: k, p, color});
        needRecalc = true;
      }
    }
    if (needRecalc) {
      OUT = [];
      S.studies.forEach((_, i) => calc(i));
    }
    if (act.clear_drawings) {
      DRAW = []; SEL = -1; saveSym();
    }
    if (Array.isArray(act.add_hlines)) {
      const lastT = D && D.n ? D.t[D.n - 1] : Math.floor(Date.now() / 1000);
      for (const h of act.add_hlines) {
        const price = Number(h?.price);
        if (!isFinite(price)) continue;
        DRAW.push({type: "hline", pts: [{t: lastT, p: price}], text: String(h.label || "").slice(0, 28)});
      }
      saveSym();
    }
    if (act.chart_type && TYPES.some(t => t[0] === act.chart_type)) S.type = act.chart_type;
    if (act.split && SPLIT_PANES[act.split]) { S.split = act.split; renderSplits(); }
    if (act.clear_compare) { CMP = []; S.yman = null; saveSym(); }
    if (act.compare_symbol) addCompare(act.compare_symbol);
    if (act.range) {
      const r = RANGES.find(x => x[0].toLowerCase() === String(act.range).toLowerCase());
      if (r) {
        S.range = r[0]; S.interval = r[1];
        if (D && D.interval === r[1]) setRange(r);
        else loadBars(r[1], {range: r});
      }
    }
    save(); buildLegend(); ui(); schedule();
    return true;
  }
  function exportSpecs() {
    if (!D || !D.n || !root || !root.isConnected || !root.getClientRects().length) return [];
    const i0 = Math.max(0, Math.floor(V.a ?? 0));
    const i1 = Math.min(D.n - 1, Math.ceil(V.b ?? (D.n - 1)));
    if (i1 < i0) return [];

    const fmtX = ts => {
      const iso = new Date(ts * 1000).toISOString();
      return D.intraday ? iso.slice(0, 16) : iso.slice(0, 10);
    };
    const x = [];
    for (let i = i0; i <= i1; i++) x.push(fmtX(D.t[i]));
    const slice = arr => {
      const out = [];
      for (let i = i0; i <= i1; i++) {
        const v = arr?.[i];
        out.push(v == null || !isFinite(v) ? null : +v);
      }
      return out;
    };

    const pctMode = S.scale === "pct" || CMP.length > 0;
    const baseC = D.c[i0];
    const toMain = arr => pctMode && baseC ? slice(arr).map(v => v == null ? null : +((v / baseC - 1) * 100).toFixed(4)) : slice(arr);

    const dispSym = sym.replace(/^m:/i, "").toUpperCase();
    const ivLabel = IVL[D.interval || S.interval] || S.interval;
    const mainSeries = [
      {name: pctMode ? `${dispSym} (%)` : `${dispSym} Close`, values: toMain(D.c), chart: true},
    ];
    if (!pctMode && !meta.macro) {
      mainSeries.push(
        {name: "Open", values: slice(D.o), chart: false},
        {name: "High", values: slice(D.h), chart: false},
        {name: "Low", values: slice(D.l), chart: false},
      );
    }
    if (D.v && D.v.some(v => v > 0)) {
      mainSeries.push({name: "Volume", values: slice(D.v), chart: false});
    }

    // Active price overlays (SMAs, EMAs, Bollinger, Keltner, Donchian, Ichimoku, Supertrend, VWAP, PSAR)
    S.studies.forEach((st, k) => {
      if (st.hidden || IND[st.key]?.kind !== "overlay") return;
      const o = OUT[k];
      if (!o) return;
      const baseLbl = studyLabel(st);
      if (Array.isArray(o.lines)) {
        o.lines.forEach((ln, j) => {
          if (!ln?.v) return;
          const nm = ln.name ? `${baseLbl} ${ln.name}` : (o.lines.length > 1 ? `${baseLbl} #${j + 1}` : baseLbl);
          mainSeries.push({name: nm, values: toMain(ln.v), chart: true});
        });
      }
      if (Array.isArray(o.dots)) {
        o.dots.forEach((dt, j) => {
          if (!dt?.v) return;
          mainSeries.push({name: o.dots.length > 1 ? `${baseLbl} #${j + 1}` : baseLbl, values: toMain(dt.v), chart: true});
        });
      }
    });

    AVO.forEach((o, j) => { if (o.v && !AV[j].hidden) mainSeries.push({name: `AVWAP ${fmtTime(AV[j].t)}`, values: toMain(o.v), chart: true}); });

    // Comparison symbols (always normalized to % change)
    CMP.forEach(cp => {
      if (!cp.v) return;
      let b = null;
      for (let i = i0; i <= i1; i++) if (cp.v[i] != null) { b = cp.v[i]; break; }
      if (!b) return;
      mainSeries.push({
        name: `${cp.sym} (%)`,
        values: slice(cp.v).map(v => v == null ? null : +((v / b - 1) * 100).toFixed(4)),
        chart: true,
      });
    });

    // Horizontal price lines drawn on the chart
    if (!S.hideDraw) {
      DRAW.filter(dr => dr.type === "hline" && dr.pts?.[0]?.p != null).forEach((dr, idx) => {
        const pVal = pctMode && baseC ? +((dr.pts[0].p / baseC - 1) * 100).toFixed(4) : +dr.pts[0].p;
        mainSeries.push({
          name: dr.text ? `Line: ${dr.text}` : `Level ${idx + 1} (${fmtP(dr.pts[0].p)})`,
          values: x.map(() => pVal),
          chart: true,
        });
      });
    }

    const charts = [{
      title: `${dispSym} Advanced Chart (${ivLabel})`,
      sub: [meta.exchange, `${x[0]} to ${x[x.length - 1]}`].filter(Boolean).join(" · "),
      kind: "line",
      x,
      series: mainSeries,
      suffix: pctMode ? "%" : (meta.unit === "%" ? "%" : (meta.unit === "bp" ? " bp" : "")),
      dec: pctMode ? 2 : (meta.dec ?? 2),
    }];

    // Each active lower indicator pane (RSI, MACD, Stoch, ATR, ADX, CCI, MFI, OBV, ROC, CMF, Aroon)
    S.studies.forEach((st, k) => {
      if (st.hidden || IND[st.key]?.kind !== "pane") return;
      const o = OUT[k];
      if (!o) return;
      const baseLbl = studyLabel(st);
      const pSeries = [];
      if (Array.isArray(o.lines)) {
        o.lines.forEach((ln, j) => {
          if (!ln?.v) return;
          const nm = ln.name ? `${baseLbl} ${ln.name}` : (o.lines.length > 1 ? `${baseLbl} #${j + 1}` : baseLbl);
          pSeries.push({name: nm, values: slice(ln.v), chart: true});
        });
      }
      if (o.hist?.v) {
        pSeries.push({name: `${baseLbl} Histogram`, values: slice(o.hist.v), chart: true});
      }
      if (!pSeries.length) return;
      charts.push({
        title: `${dispSym} · ${baseLbl}`,
        sub: `${ivLabel} · ${x[0]} to ${x[x.length - 1]}`,
        kind: pSeries.length === 1 && o.hist?.v ? "bar" : "line",
        x,
        series: pSeries,
        suffix: "",
        dec: 2,
      });
    });

    return charts;
  }

  return {show, resize, applyAction, exportSpecs};
})();
window.TChart = TChart;
