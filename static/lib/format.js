// shared copies (opened through the public link) are read-only: the server says so with an "ro" cookie
export const READ_ONLY = /(?:^|;\s*)ro=1/.test(document.cookie);
if (READ_ONLY) document.documentElement.classList.add("read-only");

// ---------- formatting
export const $ = id => document.getElementById(id);
export const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
export const num = (x, d = 2) => x == null || isNaN(x) ? "—" : Number(x).toLocaleString("en-CA", {minimumFractionDigits: d, maximumFractionDigits: d});
export const pct = x => x == null || isNaN(x) ? "—" : (x >= 0 ? "+" : "−") + num(Math.abs(x)) + "%";
export const cls = x => x == null || isNaN(x) || Math.abs(x) < 1e-9 ? "flat" : x > 0 ? "up" : "down";
export const compact = x => x == null ? "—" : Intl.NumberFormat("en-CA", {notation: "compact", maximumFractionDigits: 2}).format(x);
export const fmtD = s => s ? new Date(String(s).slice(0, 10) + "T12:00:00Z").toLocaleDateString("en-CA", {month: "short", day: "numeric", year: "numeric", timeZone: "UTC"}) : "—";
export const fmtVol = v => !v ? "—" : v >= 1e9 ? "$" + (v / 1e9).toFixed(2) + "B" : v >= 1e6 ? "$" + (v / 1e6).toFixed(2) + "M" : v >= 1e3 ? "$" + (v / 1e3).toFixed(1) + "K" : "$" + Math.round(v);
export function flagCodeFor(sym, name = "") {
  const s = String(sym || "").toUpperCase();
  const m = s.startsWith("M:") ? s.slice(2).toLowerCase() : "";
  if (/^912[A-Z0-9]{6}$/.test(s) || /^\^(TNX|TYX|FVX|IRX)$/.test(s)) return "us";
  if (s === "CA10Y") return "ca";
  if (m) {
    if (/^(ca|boc|corra)/.test(m)) return "ca";
    if (/^(us|fed|effr|sofr|nfp|unrate|claims|jolts|sahm|cfnai|be10|fwd5y5y|tbill|ahe|civpart)/.test(m)) return "us";
    if (/^(eu|ez|eur|ecb|estr)/.test(m)) return "eu";
    if (/^(de|btp_bund|oat_bund)/.test(m)) return "de";
    if (/^fr/.test(m)) return "fr";
    if (/^it/.test(m)) return "it";
    if (/^(uk|gb|boe|sonia)/.test(m)) return "gb";
    if (/^(jp|jgb)/.test(m)) return "jp";
    if (/^(au|ch|es|pl|za)/.test(m)) return m.slice(0, 2);
    if (/^(kr|in|br|mx|cn)/.test(m)) return m.slice(0, 2);
    if (/^(tips|hy_oas|ig_oas|move)/.test(m)) return "us";
    if (/^cn/.test(m)) return "cn";
    if (/^au/.test(m)) return "au";
    if (/^kr/.test(m)) return "kr";
    if (/^in/.test(m)) return "in";
    if (/^br/.test(m)) return "br";
    if (/^mx/.test(m)) return "mx";
  }
  return null;
}
export const CCY_FLAG = {USD: "us", CAD: "ca", GBP: "gb", GBp: "gb", EUR: "eu", JPY: "jp", CNY: "cn", HKD: "cn", CHF: "ch", AUD: "au", KRW: "kr", INR: "in", BRL: "br", MXN: "mx", SEK: "se", DKK: "dk"};
export function ccyFlagImg(ccy, size = 16) {
  const cc = CCY_FLAG[ccy] || CCY_FLAG[String(ccy || "").toUpperCase()];
  return cc ? flagImg(cc, size) : "";
}
export function flagImg(cc, size = 24) {
  if (!cc) return "";
  const norm = String(cc).trim().toLowerCase() === "uk" ? "gb" : String(cc).trim().toLowerCase();
  return `<img class="co-flag" src="/api/flag/${encodeURIComponent(norm)}" alt="${esc(norm.toUpperCase())}" width="${size}" height="${Math.round(size * 0.72)}" loading="lazy" decoding="async" onerror="this.remove()">`;
}
export function logoImg(sym, size = 24, extraCls = "") {
  const s = String(sym || "").trim().toUpperCase();
  if (!s || s.startsWith("^") || s.startsWith("M:") || s.includes("=") || s === "GOLD" || /^912[A-Z0-9]{6}$/.test(s)) return "";
  return `<img class="co-logo ${extraCls}" src="/api/logo/${encodeURIComponent(s)}?v=6" alt="" width="${size}" height="${size}" loading="lazy" decoding="async" onload="logoTone(this)" onerror="this.remove()">`;
}
// Mark logos that are nearly all dark (Apple, Berkshire's navy) or all white, so style.css can invert
// them when they'd vanish against the theme. Full tiles (SpaceX) carry their own background: left alone.
export const LOGO_TONE = new Map();
export function logoTone(img) {
  const key = img.currentSrc || img.src;
  let t = LOGO_TONE.get(key);
  if (t === undefined) {
    t = "";
    try {
      const k = Math.min(1, 48 / Math.max(img.naturalWidth, img.naturalHeight, 1));
      const w = Math.max(1, Math.round(img.naturalWidth * k)), h = Math.max(1, Math.round(img.naturalHeight * k));
      const c = document.createElement("canvas"); c.width = w; c.height = h;
      const g = c.getContext("2d", {willReadFrequently: true}); g.drawImage(img, 0, 0, w, h);
      const d = g.getImageData(0, 0, w, h).data;
      let n = 0, lum = 0, sat = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 80) {
        n++; lum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        sat += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
      }
      if (n && n / (w * h) < 0.9) {
        const m = lum / n, s = sat / n;  // a saturated mid blue (JPMorgan) still reads on dark; navy and black don't
        t = m < 45 || (m < 80 && s < 40) ? "dk" : m > 205 ? "lt" : "";
      }
    } catch {}
    LOGO_TONE.set(key, t);
  }
  img.classList.toggle("logo-dk", t === "dk");
  img.classList.toggle("logo-lt", t === "lt");
}
window.logoTone = logoTone;
addEventListener("pageshow", e => {
  if (!e.persisted) return;
  document.querySelectorAll('img.co-logo[src*="/api/logo/"]').forEach(img => {
    if (!img.src.includes("?v=6")) img.src = img.src.split("?")[0] + "?v=6";
  });
});
export const getJSON = url => fetch(url).then(r => {
  if (!r.ok) throw new Error(r.status);
  const cachedTs = r.headers.get("X-GW-Cached");
  const u = $("updated");
  if (cachedTs && u) {
    const dt = new Date(Number(cachedTs));
    if (!isNaN(dt)) u.textContent = "as of " + dt.toLocaleTimeString([], {hour: "numeric", minute: "2-digit"});
  }
  // the service worker's saved copy (it fetches a new one meanwhile): how old, so refetchIfStale can ask again
  return r.json().then(d => {
    if (cachedTs && d && typeof d === "object") Object.defineProperty(d, "savedAge", {value: Date.now() - Number(cachedTs)});
    return d;
  });
});
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
}
// The slow endpoints answer at once with their last saved copy ("stale": true) while the server refreshes it, and the
// service worker answers with its own saved copy (savedAge) while it fetches a new one; either way, ask again a few
// seconds later for the new one (up to 8 times per loader, so a failing source can't loop forever). Without the
// second case a page opened after a restart kept the service worker's old copy until its next timed refresh.
export const STALE_TRIES = {};
export function refetchIfStale(d, name, again, wait = 6000) {
  if (!d || (!d.stale && !(d.savedAge > 60000))) { STALE_TRIES[name] = 0; return; }
  if ((STALE_TRIES[name] = (STALE_TRIES[name] || 0) + 1) <= 8) setTimeout(again, wait);
}
export function ago(iso) {
  const m = Math.round((Date.now() - new Date(iso)) / 60000);
  return isNaN(m) ? "" : m < 1 ? "now" : m < 60 ? m + "m" : m < 1440 ? Math.round(m / 60) + "h" : Math.round(m / 1440) + "d";
}
export const RANGE_LABEL = {"1D": "today", "5D": "5 days", "1M": "1 month", "6M": "6 months", "YTD": "YTD",
                     "1Y": "1 year", "5Y": "5 years", "MAX": "all time"};
export const isCusip = s => /^[0-9]{3}[0-9A-Z]{5}[0-9]$/.test(String(s || "").trim().toUpperCase());
export const isIsin = s => /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(String(s || "").trim().toUpperCase());
export const quoteUrl = s => {
  const sym = String(s || "").trim();
  if (isIsin(sym)) return "/bond.html?isin=" + encodeURIComponent(sym.toUpperCase());
  if (isCusip(sym)) return "/bond.html?cusip=" + encodeURIComponent(sym.toUpperCase());
  return "/quote.html?s=" + encodeURIComponent(sym);
};

// ---------- hide values (your own dollar amounts and quantities; % returns stay visible)
export const MASK = "••••";
export let PRIVATE = localStorage.getItem("private") === "1";
export const privacyListeners = [];
export const money = (x, d = 2) => PRIVATE ? "$" + MASK : x == null || isNaN(x) ? "—" : (x < 0 ? "−$" : "$") + num(Math.abs(x), d);
export const signed = (x, d = 2) => PRIVATE ? MASK : x == null || isNaN(x) ? "—" : (x >= 0 ? "+" : "−") + "$" + num(Math.abs(x), d);
export const qty = s => PRIVATE ? MASK : s;
export function onPrivacy(fn) { privacyListeners.push(fn); }
export function setPrivate(on) {
  PRIVATE = on; localStorage.setItem("private", on ? "1" : "0");
  const b = $("privBtn");
  if (b) { b.innerHTML = on ? ICONS.eyeOff : ICONS.eye; b.title = on ? "Show values" : "Hide values"; b.classList.toggle("on", on); }
  privacyListeners.forEach(fn => fn());
}
export const ICONS = {
  eye: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.8 10.8 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17.4 17.4 0 0 0 2 12s3.6 7 10 7a9.7 9.7 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  sun: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  moon: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  export: '<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
};

// ---------- market hours (regular session, Toronto/New York time; holidays not handled)
export function etParts(d = new Date()) {
  return Object.fromEntries(new Intl.DateTimeFormat("en-US", {timeZone: "America/Toronto", weekday: "short",
    hour: "numeric", minute: "numeric", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric"})
    .formatToParts(d).map(x => [x.type, x.value]));
}
export function marketOpen() {
  const p = etParts(), mins = +p.hour * 60 + +p.minute;
  return !["Sat", "Sun"].includes(p.weekday) && mins >= 570 && mins < 960;
}

// ---------- economic calendar regions: five independent toggles, shared by the Equities and Home pages
export const CAL_REGIONS = [["US", "US"], ["CA", "Canada"], ["EU", "Euro area · ECB"], ["UK", "UK · BoE"], ["JP", "Japan · BoJ"]];
export function calRegions() {
  try { const v = JSON.parse(localStorage.getItem("calRegions")); if (Array.isArray(v) && v.length) return v; } catch {}
  return CAL_REGIONS.map(r => r[0]);
}
// Render toggle chips into el; clicking flips one region (at least one stays on) and calls onChange(regions)
export function calRegionChips(el, onChange) {
  const draw = () => {
    const on = calRegions();
    el.innerHTML = CAL_REGIONS.map(([id, label]) => `<button data-r="${id}" class="${on.includes(id) ? "on" : ""}" aria-pressed="${on.includes(id)}">${esc(label)}</button>`).join("");
  };
  draw();
  el.addEventListener("click", e => {
    const b = e.target.closest("button[data-r]"); if (!b) return;
    let on = calRegions();
    if (on.includes(b.dataset.r)) { if (on.length === 1) return; on = on.filter(x => x !== b.dataset.r); }
    else on = CAL_REGIONS.map(r => r[0]).filter(x => x === b.dataset.r || on.includes(x));
    localStorage.setItem("calRegions", JSON.stringify(on));
    draw(); onChange(on);
  });
}
