import {$, esc, getJSON, marketOpen, refetchIfStale} from "/lib/format.js";
import {initHeader} from "/lib/header.js";
import {initSegs, riseChildren} from "/lib/motion.js";
import {NF_SHORT, nfLabels, nfRow} from "/lib/news.js";

// News: headlines filtered by place (country or region) and topic (asset class, commodity, sector, corporate event)
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const N = {geo: new Set(load("nfGeo", [])), topics: new Set(load("nfTopics", [])), hours: load("nfHours", 48), q: "",
           tax: null, L: null, seq: 0, data: null};

function save() {
  localStorage.setItem("nfGeo", JSON.stringify([...N.geo]));
  localStorage.setItem("nfTopics", JSON.stringify([...N.topics]));
  localStorage.setItem("nfHours", JSON.stringify(N.hours));
}

function marketStatus() {
  const open = marketOpen();
  $("mktDot").classList.toggle("open", open);
  $("mktText").textContent = open ? "Markets open · close 4:00 PM ET" : "Markets closed · open 9:30 AM ET";
}

function renderFilters() {
  const t = N.tax; if (!t) return;
  $("nGeo").innerHTML = t.regions.map(r => `<div class="n-reg">
      <div class="chips small"><button class="n-regbtn ${N.geo.has(r.id) ? "on" : ""}" data-g="${r.id}">${esc(r.label)}</button></div>
      <div class="chips small n-ctry">${r.countries.map(c => `<button class="${N.geo.has(c.id) ? "on" : ""}" data-g="${c.id}">${esc(NF_SHORT[c.id] || c.name)}</button>`).join("")}</div>
    </div>`).join("");
  $("nTopics").innerHTML = t.topicGroups.map(g => `<div class="n-grp"><div class="n-sub">${esc(g.label)}</div>
      <div class="chips small">${g.topics.map(x => `<button class="${N.topics.has(x.id) ? "on" : ""}" data-t="${x.id}">${esc(x.label)}</button>`).join("")}</div></div>`).join("");
  $("nGeoClear").hidden = !N.geo.size;
  $("nTopClear").hidden = !N.topics.size;
  document.querySelectorAll("#nHours button").forEach(b => b.classList.toggle("on", +b.dataset.h === N.hours));
}

function describe() {
  const L = N.L; if (!L) return "All headlines";
  const g = [...N.geo].map(x => L.c[x] || x), t = [...N.topics].map(x => L.t[x] || x);
  const join = a => a.length > 2 ? a.slice(0, -1).join(", ") + " or " + a[a.length - 1] : a.join(" or ");
  return t.length && g.length ? `${join(t)} · ${join(g)}` : t.length ? join(t) : g.length ? join(g) : "All headlines";
}

function renderList(anim) {
  const d = N.data; if (!d) return;
  $("nTitle").textContent = describe();
  const span = N.hours === 48 ? "2 days" : N.hours + " hours";
  $("nCount").textContent = `${d.total.toLocaleString("en-CA")} ${d.total === 1 ? "story" : "stories"} in the last ${span}${N.q ? ` mentioning “${N.q}”` : ""}${d.total > d.items.length ? ` · newest ${d.items.length} shown` : ""}`;
  const active = [...[...N.geo].map(x => ["g", x, N.L.c[x]]), ...[...N.topics].map(x => ["t", x, N.L.t[x]])];
  $("nActive").innerHTML = active.map(([k, id, label]) => `<button class="nf-tag ${k === "g" ? "geo" : ""} on" data-${k}="${id}" title="Remove this filter">${esc(label || id)} ✕</button>`).join("");
  const first = [...N.geo, ...N.topics];
  // day headers keep a long list readable
  let html = "", day = "";
  for (const i of d.items) {
    const dd = i.published ? new Date(i.published).toLocaleDateString("en-CA", {weekday: "long", month: "short", day: "numeric"}) : "";
    if (dd !== day) { day = dd; html += `<div class="n-day">${esc(dd === new Date().toLocaleDateString("en-CA", {weekday: "long", month: "short", day: "numeric"}) ? "Today" : dd)}</div>`; }
    html += nfRow(i, N.L, {first});
  }
  $("nList").innerHTML = html || `<div class="empty">No stories match these filters. Try a longer time window or fewer filters.</div>`;
  if (anim) riseChildren($("nList"), 12);
}

async function loadNews(anim = true) {
  const seq = ++N.seq;
  const p = new URLSearchParams({geo: [...N.geo].join(","), topic: [...N.topics].join(","), q: N.q, hours: N.hours, limit: 250});
  if (anim) $("nList").classList.add("n-loading");
  try {
    const d = await getJSON("/api/newsfeed?" + p);
    if (seq !== N.seq) return;
    N.data = d;
    if (!N.tax) { N.tax = d.taxonomy; N.L = nfLabels(d.taxonomy); renderFilters(); initSegs($("nFilters")); }
    renderList(anim);
    $("nUpdated").textContent = "Updated " + new Date().toLocaleTimeString("en-CA", {hour: "numeric", minute: "2-digit"});
    refetchIfStale(d, "newsfeed", () => loadNews(false));
  } catch (err) {
    if (seq === N.seq) $("nList").innerHTML = `<div class="empty">Couldn't load headlines (${esc(err.message)}).</div>`;
  } finally { if (seq === N.seq) $("nList").classList.remove("n-loading"); }
}

function toggle(set, id) { set.has(id) ? set.delete(id) : set.add(id); save(); renderFilters(); loadNews(); }

// ---------- wiring
initHeader();
marketStatus();
document.addEventListener("click", e => {
  const b = e.target.closest("button[data-g], button[data-t]");
  if (!b || !b.closest("#nFilters, #nList, #nActive")) return;
  e.preventDefault();
  if (b.dataset.g) toggle(N.geo, b.dataset.g); else toggle(N.topics, b.dataset.t);
});
$("nGeoClear").onclick = () => { N.geo.clear(); save(); renderFilters(); loadNews(); };
$("nTopClear").onclick = () => { N.topics.clear(); save(); renderFilters(); loadNews(); };
$("nHours").onclick = e => { const b = e.target.closest("button"); if (!b) return; N.hours = +b.dataset.h; save(); renderFilters(); loadNews(); };
let qT;
$("nQ").addEventListener("input", () => { clearTimeout(qT); qT = setTimeout(() => { N.q = $("nQ").value.trim(); loadNews(); }, 450); });
$("nQ").addEventListener("keydown", e => { if (e.key === "Escape") { $("nQ").value = ""; N.q = ""; loadNews(); } });

loadNews();
setInterval(() => loadNews(false), 5 * 60000);
setInterval(marketStatus, 60000);
