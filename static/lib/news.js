import {RM} from "/lib/charts.js";
import {$, ago, esc, getJSON} from "/lib/format.js";
import {REDUCED, initSegs} from "/lib/motion.js";

// ---------- tagged headlines (News page and the Workspace news widget)
export const NF_SHORT = {us: "US", gb: "UK", ea: "Euro area", ae: "UAE", sa: "Saudi Arabia", za: "South Africa", kr: "South Korea"};
export function nfLabels(tax) {
  const c = {}, t = {};
  tax.regions.forEach(r => { c[r.id] = r.label; r.countries.forEach(k => { c[k.id] = NF_SHORT[k.id] || k.name; }); });
  tax.topicGroups.forEach(g => g.topics.forEach(x => { t[x.id] = x.label; }));
  return {c, t};
}
// L: labels from nfLabels; first: tag ids to list first (the active filters); tags: false to leave them off
export function nfRow(i, L, {first = [], tags = true, max = 5} = {}) {
  const href = /^https:\/\//.test(i.link) ? i.link : "#";
  const order = list => [...list].sort((a, b) => first.includes(b) - first.includes(a));
  const t = !tags ? [] : [...order(i.countries).slice(0, 3).map(c => `<button class="nf-tag geo" data-g="${esc(c)}">${esc(L.c[c] || c)}</button>`),
    ...order(i.topics).map(x => `<button class="nf-tag" data-t="${esc(x)}">${esc(L.t[x] || x)}</button>`)].slice(0, max);
  return `<article class="nf"><div class="meta"><span>${esc(i.source)}</span><span>·</span><span title="${esc(i.published ? new Date(i.published).toLocaleString("en-CA") : "")}">${i.published ? ago(i.published) : ""}</span></div>
    <a class="nf-h" href="${esc(href)}" target="_blank" rel="noopener noreferrer"${readAttr(i.title, i.source)}>${esc(i.title)}</a>${t.length ? `<div class="nf-tags">${t.join("")}</div>` : ""}</article>`;
}

// ---------- Reader: news articles open in tabs inside the app (any page), with export; originals open in your
// default browser (POST /api/reader/open) instead of the Markets window's own Edge profile
export const ACCESS = {free: ["Free", "up"], metered: ["Metered", "flat"], paywall: ["Paywall", "down"]};
export const accessPill = a => a && ACCESS[a] ? `<span class="pill ${ACCESS[a][1]} acc" title="${a === "metered" ? "A few free articles a month, then a subscription" : a === "paywall" ? "Usually needs a subscription" : "Usually free to read"}">${ACCESS[a][0]}</span>` : "";
// attributes that make a link open in the reader: <a href=… ${readAttr(title, source)}>
export const readAttr = (title, source) => ` data-read="1" data-title="${esc(title)}" data-source="${esc(source || "")}"`;
export const RD = {tabs: (() => { try { return JSON.parse(localStorage.getItem("readerTabs")) || []; } catch { return []; } })(),
            active: localStorage.getItem("readerActive"), data: new Map(), open: false};
export const rdSave = () => { localStorage.setItem("readerTabs", JSON.stringify(RD.tabs)); localStorage.setItem("readerActive", RD.active || ""); rdButton(); };
export const isLocal = ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

export async function openExternal(url) {
  if (isLocal) {
    try { const r = await fetch("/api/reader/open", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({url})}); if (r.ok) return; } catch {}
  }
  window.open(url, "_blank", "noopener");
}
export function rdEl() {
  let m = $("reader");
  if (m) return m;
  m = document.createElement("div");
  m.className = "modal rd"; m.id = "reader"; m.hidden = true;
  m.innerHTML = `<div class="card modal-card rd-card" role="dialog" aria-modal="true" aria-label="Reader">
      <div class="rd-top"><div class="rd-tabs" id="rdTabs" role="tablist"></div>
        <button class="icon-btn" id="rdClose" title="Hide the reader (tabs stay open)" aria-label="Hide the reader">✕</button></div>
      <div class="rd-bar" id="rdBar"></div>
      <div class="rd-body" id="rdBody"></div></div>`;
  document.body.append(m);
  m.addEventListener("mousedown", e => { if (e.target === m) rdHide(); });
  $("rdClose").onclick = rdHide;
  $("rdTabs").onclick = e => {
    const x = e.target.closest("[data-x]"); if (x) { e.stopPropagation(); rdCloseTab(x.dataset.x); return; }
    const t = e.target.closest("[data-t]"); if (t) rdShow(t.dataset.t);
  };
  $("rdTabs").addEventListener("auxclick", e => { const t = e.target.closest("[data-t]"); if (t && e.button === 1) rdCloseTab(t.dataset.t); });
  $("rdBar").onclick = e => {
    const b = e.target.closest("button[data-do]"); if (!b) return;
    const tab = RD.tabs.find(t => t.id === RD.active), a = RD.data.get(RD.active);
    if (b.dataset.do === "orig") openExternal(tab.link || a?.url);
    else if (b.dataset.do === "copy" && a?.url) openExternal(a.url);
    else if (b.dataset.do === "retry") { RD.data.delete(tab.id); rdLoad(tab, true); }
    else if (a && a.ok) rdExport(b.dataset.do, a, b);
  };
  return m;
}
export function openArticle({title, source, link}) {
  if (!title && !link) return;
  const id = "a" + Array.from(title + "|" + source).reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7).toString(36);
  if (!RD.tabs.some(t => t.id === id)) RD.tabs.push({id, title, source, link});
  if (RD.tabs.length > 12) RD.tabs.splice(0, RD.tabs.length - 12);
  rdShow(id);
}
export function rdShow(id) {
  const m = rdEl();
  RD.active = id || RD.active || RD.tabs.at(-1)?.id; rdSave();
  if (!RD.tabs.length) { rdHide(); return; }
  if (!RD.tabs.some(t => t.id === RD.active)) RD.active = RD.tabs.at(-1).id;
  if (m.hidden) { m.hidden = false; requestAnimationFrame(() => m.classList.add("show")); }
  RD.open = true;
  rdTabs();
  rdLoad(RD.tabs.find(t => t.id === RD.active));
}
export function rdHide() {
  const m = $("reader"); if (!m) return;
  m.classList.remove("show"); RD.open = false;
  setTimeout(() => { if (!RD.open) m.hidden = true; }, REDUCED ? 0 : 250);
}
export function rdCloseTab(id) {
  const k = RD.tabs.findIndex(t => t.id === id); if (k < 0) return;
  RD.tabs.splice(k, 1); RD.data.delete(id);
  if (RD.active === id) RD.active = (RD.tabs[k] || RD.tabs[k - 1])?.id || null;
  rdSave();
  if (!RD.tabs.length) rdHide(); else rdShow(RD.active);
}
export function rdTabs() {
  $("rdTabs").innerHTML = RD.tabs.map(t => `<div class="rd-tab ${t.id === RD.active ? "on" : ""}" data-t="${t.id}" role="tab" title="${esc(t.title)}${t.source ? " · " + esc(t.source) : ""}">
    <span class="rd-src">${esc(t.source || "")}</span><span class="rd-tt">${esc(t.title)}</span><button class="rd-x" data-x="${t.id}" aria-label="Close tab">✕</button></div>`).join("");
  $("rdTabs").querySelector(".on")?.scrollIntoView({block: "nearest", inline: "nearest"});
}
export async function rdLoad(tab, force) {
  if (!tab) return;
  const show = a => { if (RD.active === tab.id) rdRender(tab, a); };
  if (RD.data.has(tab.id) && !force) return show(RD.data.get(tab.id));
  show(null);
  try {
    const a = await getJSON(`/api/reader/article?${new URLSearchParams({title: tab.title, source: tab.source || "", link: tab.link || ""})}`);
    RD.data.set(tab.id, a); show(a);
  } catch (err) { show({ok: false, title: tab.title, source: tab.source, reason: "Couldn't load the article (" + err.message + ")."}); }
}
export function rdRender(tab, a) {
  const when = a && a.date ? new Date(a.date + "T12:00").toLocaleDateString("en-CA", {month: "long", day: "numeric", year: "numeric"}) : "";
  const exp = a && a.ok ? `<span class="muted">Export</span><button class="toggle" data-do="docx">Word</button><button class="toggle" data-do="pdf">PDF</button><button class="toggle" data-do="md">Markdown</button>` : "";
  $("rdBar").innerHTML = `<div class="rd-meta">${accessPill(a?.access)} <b>${esc(tab.source || "")}</b>${a?.via ? ` <span class="muted">· read via ${esc(a.via)}</span>` : ""}${when ? ` <span class="muted">· ${esc(when)}</span>` : ""}${a?.author ? ` <span class="muted">· ${esc(a.author)}</span>` : ""}</div>
    <div class="rd-acts"><button class="toggle" data-do="orig" title="Open in your default browser">Open original ↗</button>${a?.via ? `<button class="toggle" data-do="copy" title="Open the ${esc(a.via)} copy in your browser">${esc(a.via)} copy ↗</button>` : ""}${exp}</div>`;
  const body = $("rdBody");
  body.scrollTop = 0;
  if (!a) { body.innerHTML = `<div class="rd-art"><h1>${esc(tab.title)}</h1><p class="muted">Finding a readable copy…</p></div>`; return; }
  if (!a.ok) { body.innerHTML = `<div class="rd-art"><h1>${esc(tab.title)}</h1><div class="rd-note">${esc(a.reason || "No readable copy.")}
    ${a.access && a.access !== "free" ? ` ${esc(tab.source)} is usually ${a.access === "paywall" ? "behind a paywall" : "metered"}.` : ""}
    <div class="rd-row"><button class="toggle primary" data-do="orig">Open original ↗</button><button class="toggle" data-do="retry">Try again</button></div></div></div>`;
    body.querySelectorAll("[data-do]").forEach(b => b.onclick = () => b.dataset.do === "orig" ? openExternal(tab.link) : (RD.data.delete(tab.id), rdLoad(tab, true)));
    return; }
  body.innerHTML = `<article class="rd-art"><h1>${esc(a.title)}</h1>
    ${a.teaser ? `<div class="rd-note">Only a preview is available here (${a.words} words): the full story is probably behind a paywall or sign-in. Use <b>Open original</b> to read it.</div>` : ""}
    ${a.image && /^https:\/\//.test(a.image) ? `<img class="rd-img" src="${esc(a.image)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ""}
    ${a.paragraphs.map(p => /^[-•*] /.test(p) ? `<p class="rd-li">${esc(p.replace(/^[-•*] /, ""))}</p>` : `<p>${esc(p)}</p>`).join("")}
    <p class="rd-foot">${a.words.toLocaleString("en-CA")} words · text extracted from ${esc(a.via || tab.source || "the publisher")}; formatting, charts and embedded media are left out.</p></article>`;
}
export async function rdExport(fmt, a, btn) {
  const name = `${a.title} - ${a.source || "news"}`.replace(/[\\/:*?"<>|]+/g, "").slice(0, 120);
  const download = (blob, ext) => { const u = URL.createObjectURL(blob), l = document.createElement("a"); l.href = u; l.download = `${name}.${ext}`; document.body.append(l); l.click(); setTimeout(() => { URL.revokeObjectURL(u); l.remove(); }, 60000); };
  const meta = [a.source + (a.via ? ` (via ${a.via})` : ""), a.author, a.date].filter(Boolean).join(" · ");
  if (fmt === "md") {
    download(new Blob([`# ${a.title}\n\n_${meta}_  \n${a.url || a.link || ""}\n\n${a.paragraphs.join("\n\n")}\n`], {type: "text/markdown"}), "md");
  } else if (fmt === "pdf") {  // the browser's print dialog: choose "Save as PDF"
    const f = document.createElement("iframe"); f.style.cssText = "position:fixed;width:0;height:0;border:0;right:0;bottom:0";
    document.body.append(f);
    f.contentDocument.write(`<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(name)}</title><style>
      body{font:12pt/1.55 Georgia,"Times New Roman",serif;color:#111;max-width:680px;margin:30px auto}h1{font:700 22pt/1.2 -apple-system,"Segoe UI",sans-serif;margin:0 0 8px}
      .m{font:10pt -apple-system,"Segoe UI",sans-serif;color:#666;margin-bottom:4px}.u{font:9pt monospace;color:#0071e3;word-break:break-all;margin-bottom:18px}</style></head>
      <body><h1>${esc(a.title)}</h1><div class="m">${esc(meta)}</div><div class="u">${esc(a.url || a.link || "")}</div>${a.paragraphs.map(p => `<p>${esc(p)}</p>`).join("")}</body></html>`);
    f.contentDocument.close();
    setTimeout(() => { f.contentWindow.focus(); f.contentWindow.print(); setTimeout(() => f.remove(), 60000); }, 200);
  } else {
    const label = btn.textContent; btn.disabled = true; btn.textContent = "Building…";
    try {
      const r = await fetch("/api/reader/export", {method: "POST", headers: {"Content-Type": "application/json"},
        body: JSON.stringify({format: "docx", article: {title: a.title, source: a.source || "", via: a.via, date: a.date, author: a.author, url: a.url, link: a.link, paragraphs: a.paragraphs}})});
      if (!r.ok) throw new Error(r.statusText);
      download(await r.blob(), "docx");
    } catch (err) { btn.textContent = "Failed"; setTimeout(() => { btn.textContent = label; }, 2000); return; }
    finally { btn.disabled = false; if (btn.textContent === "Building…") btn.textContent = label; }
  }
}
export const BOOK_SVG = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M2 5.5A2.5 2.5 0 0 1 4.5 3H11a2 2 0 0 1 2 2v15a1.5 1.5 0 0 0-1.5-1.5H4.5A2.5 2.5 0 0 0 2 21V5.5z"/><path d="M22 5.5A2.5 2.5 0 0 0 19.5 3H13a2 2 0 0 0-2 2v15a1.5 1.5 0 0 1 1.5-1.5h7A2.5 2.5 0 0 1 22 21V5.5z"/></svg>`;
export function rdButton() {
  const b = $("readerBtn"); if (!b) return;
  const n = RD.tabs.length;
  b.hidden = !n;
  b.title = `Reader · ${n} open article${n === 1 ? "" : "s"}`;
  b.setAttribute("aria-label", b.title);
  b.innerHTML = `${BOOK_SVG}<span class="rd-badge">${n}</span>`;
}
export function initReader() {
  if (!$("themeBtn")) return;
  const b = document.createElement("button");
  b.className = "icon-btn rd-hdr-btn"; b.id = "readerBtn"; b.type = "button"; b.onclick = () => rdShow();
  $("themeBtn").before(b);
  rdButton();
}
// headline links open in the reader; other outside links open in your default browser. Ctrl/middle-click: as usual.
document.addEventListener("click", e => {
  const a = e.target.closest("a[href]");
  if (!a || e.defaultPrevented || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
  if (a.dataset.read) { e.preventDefault(); openArticle({title: a.dataset.title, source: a.dataset.source, link: a.href}); return; }
  if (a.target === "_blank" && /^https?:\/\//.test(a.href) && new URL(a.href).host !== location.host) { e.preventDefault(); openExternal(a.href); }
});
document.addEventListener("keydown", e => { if (e.key === "Escape" && RD.open && !(typeof RM !== "undefined" && RM.e)) { e.stopImmediatePropagation(); rdHide(); } }, true);

// ---------- outlet picker: every outlet covering a story, marked free / metered / paywall (Home's big news)
export function openOutlets(story) {
  let m = $("outletModal");
  if (!m) {
    m = document.createElement("div"); m.className = "modal"; m.id = "outletModal"; m.hidden = true;
    m.innerHTML = `<div class="card modal-card ol-card" role="dialog" aria-modal="true" aria-labelledby="olTitle">
      <div class="card-h top-align"><div><div class="muted" id="olSub"></div><h2 id="olTitle"></h2></div><button class="icon-btn" id="olClose" aria-label="Close">✕</button></div>
      <div class="ol-filter seg" id="olFilter"><button data-f="all" class="on">All</button><button data-f="free">Free</button><button data-f="metered">Metered</button><button data-f="paywall">Paywall</button></div>
      <div id="olList"></div><div class="footnote">Free / Metered / Paywall is each outlet's usual policy, not a check of this article. "Read here" opens the story in the reader, using a free syndicated copy when there is one; "↗" opens that outlet's page in your browser.</div></div>`;
    document.body.append(m);
    const close = () => { m.classList.remove("show"); setTimeout(() => { m.hidden = true; }, REDUCED ? 0 : 250); };
    m.addEventListener("mousedown", e => { if (e.target === m) close(); });
    $("olClose").onclick = close;
    m._close = close;
    initSegs(m);
    $("olFilter").onclick = e => { const b = e.target.closest("button"); if (!b) return;
      $("olFilter").querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
      $("olList").querySelectorAll(".ol-row").forEach(r => { r.hidden = b.dataset.f !== "all" && r.dataset.a !== b.dataset.f; }); };
    $("olList").onclick = e => {
      const r = e.target.closest(".ol-row"); if (!r) return;
      const o = m._rows[+r.dataset.k];
      if (e.target.closest("[data-ext]")) openExternal(o.link);
      else { close(); openArticle({title: o.title, source: o.source, link: o.link}); }
    };
    document.addEventListener("keydown", e => { if (e.key === "Escape" && !m.hidden && !RD.open) m._close(); });
  }
  const rank = {free: 0, metered: 1, paywall: 2};
  const rows = [{title: story.title, source: story.source, link: story.link, access: story.access, lead: true}, ...story.related]
    .map((o, k) => ({...o, k})).sort((a, b) => rank[a.access] - rank[b.access] || a.k - b.k);
  m._rows = rows;
  const n = c => rows.filter(r => r.access === c).length;
  $("olSub").textContent = `${rows.length} outlets · ${n("free")} free · ${n("metered")} metered · ${n("paywall")} paywalled`;
  $("olTitle").textContent = story.title;
  $("olFilter").querySelectorAll("button").forEach(b => b.classList.toggle("on", b.dataset.f === "all"));
  $("olList").innerHTML = rows.map((o, k) => `<div class="ol-row" data-k="${k}" data-a="${o.access}" role="button" tabindex="0">
      <div class="ol-src">${accessPill(o.access)}<b>${esc(o.source)}</b>${o.lead ? `<span class="muted"> · lead story</span>` : ""}</div>
      <div class="ol-t">${esc(o.title)}</div>
      <div class="ol-acts"><button class="toggle" title="Read in the app">Read here</button><button class="icon-btn sm2" data-ext="1" title="Open on ${esc(o.source)} in your browser" aria-label="Open in browser">↗</button></div></div>`).join("")
    + (story.fullCoverage ? `<a class="more ol-more" href="${esc(story.fullCoverage)}" target="_blank" rel="noopener noreferrer">Full coverage on Google News ↗</a>` : "");
  m.hidden = false; requestAnimationFrame(() => m.classList.add("show"));
}
