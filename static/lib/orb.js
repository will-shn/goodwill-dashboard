// <thinking-orb state="working" size="20"> — the thinking-orbs loader (npm thinking-orbs, MIT) without React.
// Draws with the package's framework-free engine, vendored in /vendor/thinking-orbs. The animation runs on wall-clock
// time, so an orb recreated by an innerHTML re-render carries on where the old one was instead of restarting.
// States: working, searching, solving, listening, connecting, weaving, composing, breathing, shaping. Sizes: 20, 64.
import {MODE_FRAMES, paintFrame, resolvePreset} from "/vendor/thinking-orbs/engine.es.js";
import {REDUCED} from "/lib/motion.js";

const LABELS = {working: "Working", searching: "Searching", solving: "Solving", listening: "Listening", connecting: "Connecting",
  weaving: "Weaving", composing: "Composing", breathing: "Thinking", shaping: "Shaping"};

class ThinkingOrb extends HTMLElement {
  static observedAttributes = ["state", "size"];
  connectedCallback() {
    if (!this.cv) { this.cv = document.createElement("canvas"); this.append(this.cv); }
    this.setup();
    this.io = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; this.visible ? this.start() : this.stop(); });
    this.io.observe(this);
  }
  disconnectedCallback() { this.stop(); this.io?.disconnect(); }
  attributeChangedCallback() { if (this.cv) this.setup(); }
  setup() {
    const state = this.getAttribute("state") || "working", size = +this.getAttribute("size") || 20;
    const dpr = Math.min(2, devicePixelRatio || 1);
    Object.assign(this.cv.style, {width: size + "px", height: size + "px", display: "block"});
    this.cv.width = this.cv.height = Math.round(size * dpr);
    this.setAttribute("role", "img");
    this.setAttribute("aria-label", LABELS[state] || "Working");
    const {mode, speed, opts} = resolvePreset(state, size);
    const ctx = this.cv.getContext("2d"), frameFn = MODE_FRAMES[mode];
    this.draw = t => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, size, size);
      paintFrame(ctx, frameFn(size, t * speed, opts), document.documentElement.dataset.theme !== "light");
    };
    this.draw(REDUCED ? 0.6 : performance.now() / 1e3);
  }
  start() {
    if (this.raf || REDUCED) return;
    const loop = () => { this.draw(performance.now() / 1e3); this.raf = requestAnimationFrame(loop); };
    this.raf = requestAnimationFrame(loop);
  }
  stop() { cancelAnimationFrame(this.raf); this.raf = 0; }
}
if (!customElements.get("thinking-orb")) customElements.define("thinking-orb", ThinkingOrb);

// ---------- every "Loading…" message on every page gets an orb, with the animation picked from what is loading.
// Runs on whatever page imports this module (the header pulls it in through the assistant), and keeps watching, so
// messages that scripts write later are picked up too. A message is a short element whose text starts with
// "Loading"; when the script replaces that text with the content, the orb goes with it.
const PICK = [
  [/sec|edgar|filing|13f|fund/i, "searching"],
  [/news|headline/i, "listening"],
  [/correlat|cross-asset|positioning|peer|market\b/i, "connecting"],
  [/calendar|curve/i, "shaping"],
  [/option|3d|dcf|model|valuation/i, "solving"],
  [/risk/i, "weaving"],
  [/history|chart|odds|indices|data/i, "composing"],
];
export const orbStateFor = text => (PICK.find(([re]) => re.test(text)) || [, "working"])[1];
const SKIP = "button,option,select,textarea,input,svg,script,style,thinking-orb,.chat-m";
function decorate(root = document.body) {
  // a message that has loaded keeps its element but loses the orb: drop the flex layout the orb needed
  for (const el of document.querySelectorAll(".orb-loading")) if (el.firstElementChild?.tagName !== "THINKING-ORB") el.classList.remove("orb-loading");
  // walk text nodes, not elements: cheap enough to run after every DOM change on busy pages
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {acceptNode: n => /^\s*Loading\b/.test(n.data) ? 1 : 3});
  for (let n; (n = w.nextNode());) {
    let el = n.parentElement;
    if (el && /^(B|STRONG|EM|I|CODE)$/.test(el.tagName) && el.parentElement) el = el.parentElement;
    if (!el || el.firstElementChild?.tagName === "THINKING-ORB" || el.closest(SKIP)) continue;
    const t = el.textContent.trim();
    if (!t.startsWith("Loading") || t.length > 140 || el.querySelector("div,table,ul,img,canvas,svg")) continue;
    const orb = document.createElement("thinking-orb");
    orb.setAttribute("state", orbStateFor(t));
    orb.setAttribute("size", "20");
    el.classList.add("orb-loading");
    el.prepend(orb);
  }
}
let queued = false;
const schedule = () => { if (!queued) { queued = true; setTimeout(() => { queued = false; decorate(); }, 30); } };
if (document.body) { decorate(); new MutationObserver(schedule).observe(document.body, {childList: true, subtree: true, characterData: true}); }
else document.addEventListener("DOMContentLoaded", () => { decorate(); new MutationObserver(schedule).observe(document.body, {childList: true, subtree: true, characterData: true}); });
