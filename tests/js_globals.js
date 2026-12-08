// Page-level JS checks that `node --check` can't do, using the acorn parser bundled with Node
// (run with: node --expose-internals tests/js_globals.js). For every static/*.html page, over the scripts it loads:
//  1. no top-level const/let/class name is declared twice across those scripts (or clashes with a top-level
//     function/var): browsers share one global scope between classic scripts, so the second script fails to
//     load with "Identifier 'x' has already been declared" (the Options lab's fmtD bug);
//  2. every bare call foo(...) names something declared somewhere on the page or a browser built-in: a call to a
//     function that was renamed or removed throws a ReferenceError only when that code path runs (macro.js's
//     loadDrivers on the FX view).
//  3. every variable a function reads is in scope there: declared in that function or one around it, at the top
//     level of a script on the page, or a browser built-in. A name that's only a parameter of some *other* function
//     passes check 2 but throws when read, and a surrounding try/catch turns that into a card that silently stays
//     empty (qextra.js's analysis card read `sym` from render()'s scope: every stock's analyst card was blank).
// Exit code 1 with a list of problems, 0 when clean, 2 when the parser isn't available (the caller skips).
"use strict";
const fs = require("fs");
const path = require("path");
let acorn, walk;
try {
  acorn = require("internal/deps/acorn/acorn/dist/acorn");
  walk = require("internal/deps/acorn/acorn-walk/dist/walk");
} catch {
  console.log("acorn not available in this Node build; skipped");
  process.exit(2);
}

const STATIC = process.argv[2] || path.join(__dirname, "..", "static");
const BROWSER = new Set(`window self globalThis document navigator location history screen localStorage sessionStorage
addEventListener removeEventListener dispatchEvent
alert confirm prompt print open close focus blur scrollTo scrollBy scroll requestAnimationFrame cancelAnimationFrame
requestIdleCallback cancelIdleCallback getComputedStyle matchMedia getSelection postMessage fetch structuredClone
setTimeout clearTimeout setInterval clearInterval queueMicrotask atob btoa Image Option Audio CSS
IntersectionObserver ResizeObserver MutationObserver PerformanceObserver Blob File FileReader FormData URL
URLSearchParams Request Response Headers AbortController Event CustomEvent KeyboardEvent MouseEvent DOMParser
XMLSerializer XMLHttpRequest WebSocket Worker BroadcastChannel Notification Path2D OffscreenCanvas TextEncoder
TextDecoder Intl caches indexedDB crypto performance console reportError createImageBitmap showOpenFilePicker
showSaveFilePicker pywebview
innerWidth innerHeight outerWidth outerHeight scrollX scrollY pageXOffset pageYOffset devicePixelRatio visualViewport
Node Element HTMLElement SVGElement Text DocumentFragment NodeFilter Range Selection DOMRect ClipboardItem
PointerEvent WheelEvent FocusEvent InputEvent TouchEvent AnimationEvent TransitionEvent HTMLCanvasElement
HTMLInputElement HTMLSelectElement HTMLTextAreaElement HTMLImageElement HTMLAnchorElement HTMLButtonElement
MediaQueryList AudioContext SpeechSynthesisUtterance speechSynthesis
Plotly`.split(/\s+/).filter(Boolean));  // Plotly: options.js loads it from cdn.plot.ly when the 3D view opens
for (const k of Object.getOwnPropertyNames(globalThis)) BROWSER.add(k);  // JS built-ins (Math, Date, parseInt...)

function ids(p, out) {
  if (!p) return out;
  switch (p.type) {
    case "Identifier": out.push(p.name); break;
    case "ObjectPattern": p.properties.forEach(q => ids(q.type === "RestElement" ? q.argument : q.value, out)); break;
    case "ArrayPattern": p.elements.forEach(e => ids(e, out)); break;
    case "RestElement": ids(p.argument, out); break;
    case "AssignmentPattern": ids(p.left, out); break;
  }
  return out;
}

const parsed = new Map();
function analyse(file) {
  if (parsed.has(file)) return parsed.get(file);
  const src = fs.readFileSync(path.join(STATIC, file), "utf8");
  const ast = acorn.parse(src, {ecmaVersion: "latest", sourceType: "script", locations: true, allowHashBang: true});
  const top = [];  // [name, kind]
  for (const n of ast.body) {
    if (n.type === "VariableDeclaration") n.declarations.forEach(d => ids(d.id, []).forEach(x => top.push([x, n.kind])));
    else if (n.type === "FunctionDeclaration") top.push([n.id.name, "function"]);
    else if (n.type === "ClassDeclaration") top.push([n.id.name, "class"]);
  }
  const declared = new Set(), guarded = new Set(), calls = [], assigned = new Set();
  walk.full(ast, n => {
    switch (n.type) {
      case "VariableDeclarator": ids(n.id, []).forEach(x => declared.add(x)); break;
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
        if (n.id) declared.add(n.id.name);
        n.params.forEach(p => ids(p, []).forEach(x => declared.add(x)));
        break;
      case "ClassDeclaration": case "ClassExpression": if (n.id) declared.add(n.id.name); break;
      case "CatchClause": ids(n.param, []).forEach(x => declared.add(x)); break;
      case "AssignmentExpression":
        if (n.left.type === "Identifier") declared.add(n.left.name);  // sloppy-mode global (or a local: check 3 tells)
        else if (n.left.type === "MemberExpression" && !n.left.computed && n.left.object.type === "Identifier"
          && ["window", "self", "globalThis"].includes(n.left.object.name)) {
          declared.add(n.left.property.name); assigned.add(n.left.property.name);
        }
        break;
      case "UnaryExpression": if (n.operator === "typeof" && n.argument.type === "Identifier") guarded.add(n.argument.name); break;
      case "CallExpression": case "NewExpression":
        if (n.callee.type === "Identifier") calls.push([n.callee.name, n.loc.start.line]);
        break;
    }
  });
  const r = {top, declared, guarded, calls, assigned, refs: scopedRefs(ast, assigned), programNames: programGlobals(ast)};
  parsed.set(file, r);
  return r;
}

// ---- check 3: scope-aware reads. A function's scope is every name declared anywhere in it (parameters, var/let/
// const/class/function, catch parameters) without entering nested functions; block scoping is ignored, which only
// makes the check more lenient. acorn-walk visits declaration and assignment targets as "VariablePattern", object
// keys and non-computed member properties not at all, so an "Identifier" visit is always a read.
const FN = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const scopeCache = new WeakMap();
function scopeNames(fnOrProgram) {
  if (scopeCache.has(fnOrProgram)) return scopeCache.get(fnOrProgram);
  const names = new Set();
  if (fnOrProgram.type !== "Program") {
    fnOrProgram.params.forEach(p => ids(p, []).forEach(x => names.add(x)));
    if (fnOrProgram.id && fnOrProgram.type === "FunctionExpression") names.add(fnOrProgram.id.name);
    names.add("arguments");
  }
  const visit = n => {
    if (!n || typeof n.type !== "string") return;
    switch (n.type) {
      case "VariableDeclarator": ids(n.id, []).forEach(x => names.add(x)); break;
      case "FunctionDeclaration": if (n.id) names.add(n.id.name); return;  // its body is its own scope
      case "FunctionExpression": case "ArrowFunctionExpression": return;
      case "ClassDeclaration": if (n.id) names.add(n.id.name); break;
      case "ClassExpression": if (n.id) names.add(n.id.name); break;
      case "CatchClause": ids(n.param, []).forEach(x => names.add(x)); break;
    }
    for (const k in n) {
      if (k === "loc" || k === "start" || k === "end") continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === "string") visit(v);
    }
  };
  const body = fnOrProgram.type === "Program" ? fnOrProgram.body : [fnOrProgram.body];
  body.forEach(visit);
  scopeCache.set(fnOrProgram, names);
  return names;
}
// The names a classic script really adds to the page's global scope: its top-level declarations, plus `var`s in
// top-level blocks (a `const` inside a top-level loop or `if` stays in that block).
function programGlobals(ast) {
  const names = new Set();
  for (const n of ast.body) {
    if (n.type === "VariableDeclaration") n.declarations.forEach(d => ids(d.id, []).forEach(x => names.add(x)));
    else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id) names.add(n.id.name);
  }
  const visit = n => {
    if (!n || typeof n.type !== "string" || FN.has(n.type)) return;
    if (n.type === "VariableDeclaration" && n.kind === "var") n.declarations.forEach(d => ids(d.id, []).forEach(x => names.add(x)));
    for (const k in n) {
      if (k === "loc") continue;
      const v = n[k];
      if (Array.isArray(v)) v.forEach(visit);
      else if (v && typeof v.type === "string") visit(v);
    }
  };
  ast.body.forEach(visit);
  return names;
}
function scopedRefs(ast, assigned) {
  const out = [];  // names read inside a function that none of its enclosing functions declares: [name, line]
  const globals = programGlobals(ast);
  walk.ancestor(ast, {
    AssignmentExpression(n, ancestors) {  // x = … with no x in scope: a sloppy-mode global (a throw in strict code)
      if (n.left.type !== "Identifier" || globals.has(n.left.name)) return;
      if (!ancestors.some(a => FN.has(a.type) && scopeNames(a).has(n.left.name))) assigned.add(n.left.name);
    },
    Identifier(n, ancestors) {
      const fns = ancestors.filter(a => FN.has(a.type));
      if (!fns.length) return;  // top-level reads are check 2's ground (and mostly page globals)
      if (fns.some(f => scopeNames(f).has(n.name))) return;
      out.push([n.name, n.loc.start.line]);
    },
  });
  return out;
}

const problems = [];
for (const html of fs.readdirSync(STATIC).filter(f => f.endsWith(".html")).sort()) {
  const txt = fs.readFileSync(path.join(STATIC, html), "utf8");
  const scripts = [...txt.matchAll(/<script[^>]*\ssrc="([\w.\-]+\.js)(?:\?[^"]*)?"/g)].map(m => m[1])
    .filter(s => fs.existsSync(path.join(STATIC, s)));
  let infos;
  try { infos = scripts.map(s => [s, analyse(s)]); }
  catch (e) { problems.push(`${html}: parse error ${e.message}`); continue; }
  // 1. top-level clashes
  const seen = new Map();
  for (const [s, info] of infos) {
    for (const [name, kind] of info.top) {
      const prev = seen.get(name);
      const lexical = k => k === "const" || k === "let" || k === "class";
      if (prev && prev.file !== s && (lexical(kind) || lexical(prev.kind)))
        problems.push(`${html}: '${name}' is declared at top level in both ${prev.file} (${prev.kind}) and ${s} (${kind})`);
      if (!prev) seen.set(name, {file: s, kind});
    }
  }
  // 2. calls to names declared nowhere on the page
  const all = new Set(BROWSER);
  for (const [, info] of infos) info.declared.forEach(x => all.add(x));
  for (const [s, info] of infos)
    for (const [name, line] of info.calls)
      if (!all.has(name) && !info.guarded.has(name)) problems.push(`${html}: ${s}:${line} calls ${name}(), which nothing on the page defines`);
  // 3. reads that no enclosing scope, page global or built-in provides
  const globals = new Set(BROWSER);
  for (const [, info] of infos) {
    info.programNames.forEach(x => globals.add(x));
    info.top.forEach(([x]) => globals.add(x));
  }
  for (const [s, info] of infos) {
    for (const [name, line] of info.refs) {
      if (globals.has(name) || info.guarded.has(name)) continue;
      // a sloppy or window.X global assigned somewhere on the page (check 2's `declared` keeps those)
      if (infos.some(([, o]) => o.assigned.has(name))) continue;
      problems.push(`${html}: ${s}:${line} reads ${name}, which isn't in scope there (not declared in that function, ` +
        `the ones around it, or at the top level of the page's scripts)`);
    }
  }
}

const uniq = [...new Set(problems)];
if (uniq.length) { console.log(uniq.join("\n")); process.exit(1); }
console.log(`OK: ${parsed.size} scripts across the pages`);
