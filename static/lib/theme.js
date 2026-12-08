import {$, ICONS} from "/lib/format.js";
import {REDUCED} from "/lib/motion.js";

// ---------- theme
export function applyTheme(t) {
  document.documentElement.dataset.theme = t; localStorage.setItem("theme", t);
  const b = $("themeBtn");
  if (b) {
    b.className = "icon-btn";
    b.innerHTML = t === "dark" ? ICONS.sun : ICONS.moon;
    b.title = t === "dark" ? "Switch to light mode" : "Switch to dark mode";
    b.setAttribute("aria-label", b.title);
  }
}

// Theme switch: the new theme spreads out in a circle from the button (View Transitions where supported).
export function switchTheme(e) {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  if (!document.startViewTransition || REDUCED || document.visibilityState !== "visible") return applyTheme(next);
  const x = e.clientX || innerWidth - 60, y = e.clientY || 28;
  const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  const root = document.documentElement;
  root.classList.add("theme-vt");
  const vt = document.startViewTransition(() => applyTheme(next));
  vt.ready.then(() => root.animate({clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`]},
    {duration: 600, easing: "cubic-bezier(.4,0,.2,1)", pseudoElement: "::view-transition-new(root)"})).catch(() => {});
  vt.finished.catch(() => {}).finally(() => root.classList.remove("theme-vt"));
}
