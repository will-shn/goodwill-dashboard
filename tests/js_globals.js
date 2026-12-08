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
function analyse(file, isModule = false) {
  const key = `${isModule ? "m" : "s"}:${file}`;
  if (parsed.has(key)) return parsed.get(key);
  const src = fs.readFileSync(path.join(STATIC, file), "utf8");
  const ast = acorn.parse(src, {ecmaVersion: "latest", sourceType: isModule ? "module" : "script", locations: true, allowHashBang: true});
  const top = [];  // [name, kind]
  const exports = new Set();
  const imports = [];  // {source, names: [{imported, local, line}]}
  const importedLocals = new Set();
  for (const n of ast.body) {
    if (n.type === "VariableDeclaration") n.declarations.forEach(d => ids(d.id, []).forEach(x => top.push([x, n.kind])));
    else if (n.type === "FunctionDeclaration") top.push([n.id.name, "function"]);
    else if (n.type === "ClassDeclaration") top.push([n.id.name, "class"]);
    else if (n.type === "ImportDeclaration") {
      const names = [];
      for (const sp of n.specifiers) {
        importedLocals.add(sp.local.name);
        top.push([sp.local.name, "import"]);
        if (sp.type === "ImportSpecifier") names.push({imported: sp.imported.name, local: sp.local.name, line: sp.loc.start.line});
        else if (sp.type === "ImportDefaultSpecifier") names.push({imported: "default", local: sp.local.name, line: sp.loc.start.line});
        else if (sp.type === "ImportNamespaceSpecifier") names.push({imported: "*", local: sp.local.name, line: sp.loc.start.line});
      }
      imports.push({source: n.source.value, names, line: n.loc.start.line});
    } else if (n.type === "ExportNamedDeclaration") {
      if (n.declaration) {
        const d = n.declaration;
        if (d.type === "VariableDeclaration") d.declarations.forEach(v => ids(v.id, []).forEach(x => { top.push([x, d.kind]); exports.add(x); }));
        else if (d.type === "FunctionDeclaration" && d.id) { top.push([d.id.name, "function"]); exports.add(d.id.name); }
        else if (d.type === "ClassDeclaration" && d.id) { top.push([d.id.name, "class"]); exports.add(d.id.name); }
      }
      for (const sp of (n.specifiers || [])) exports.add(sp.exported.name);
    } else if (n.type === "ExportDefaultDeclaration") {
      exports.add("default");
    }
  }
  const declared = new Set(importedLocals), guarded = new Set(), calls = [], assigned = new Set(), windowAssigned = new Set();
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
        if (n.left.type === "Identifier" && !isModule) declared.add(n.left.name);  // sloppy-mode global
        else if (n.left.type === "MemberExpression" && !n.left.computed && n.left.object.type === "Identifier"
          && ["window", "self", "globalThis"].includes(n.left.object.name)) {
          declared.add(n.left.property.name); assigned.add(n.left.property.name); windowAssigned.add(n.left.property.name);
        }
        break;
      case "CallExpression":
        if (n.callee.type === "MemberExpression" && !n.callee.computed
          && n.callee.object.type === "Identifier" && n.callee.object.name === "Object"
          && n.callee.property.name === "defineProperty" && n.arguments.length >= 2
          && n.arguments[0].type === "Identifier" && ["window", "self", "globalThis"].includes(n.arguments[0].name)
          && n.arguments[1].type === "Literal" && typeof n.arguments[1].value === "string") {
          declared.add(n.arguments[1].value); assigned.add(n.arguments[1].value); windowAssigned.add(n.arguments[1].value);
        }
        if (n.callee.type === "Identifier") calls.push([n.callee.name, n.loc.start.line]);
        break;
      case "NewExpression":
        if (n.callee.type === "Identifier") calls.push([n.callee.name, n.loc.start.line]);
        break;
      case "UnaryExpression": if (n.operator === "typeof" && n.argument.type === "Identifier") guarded.add(n.argument.name); break;
    }
  });
  const r = {file, isModule, top, exports, imports, importedLocals, declared, guarded, calls, assigned, windowAssigned,
    refs: scopedRefs(ast, assigned, isModule), programNames: programGlobals(ast, importedLocals)};
  parsed.set(key, r);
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
function programGlobals(ast, importedLocals = new Set()) {
  const names = new Set(importedLocals);
  for (const n of ast.body) {
    if (n.type === "VariableDeclaration") n.declarations.forEach(d => ids(d.id, []).forEach(x => names.add(x)));
    else if ((n.type === "FunctionDeclaration" || n.type === "ClassDeclaration") && n.id) names.add(n.id.name);
    else if (n.type === "ExportNamedDeclaration" && n.declaration) {
      const d = n.declaration;
      if (d.type === "VariableDeclaration") d.declarations.forEach(v => ids(v.id, []).forEach(x => names.add(x)));
      else if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && d.id) names.add(d.id.name);
    }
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
function scopedRefs(ast, assigned, isModule = false) {
  const out = [];  // names read inside a function that none of its enclosing functions declares: [name, line]
  const globals = programGlobals(ast);
  walk.ancestor(ast, {
    AssignmentExpression(n, ancestors) {  // x = … with no x in scope: a sloppy-mode global (a throw in strict code)
      if (isModule || n.left.type !== "Identifier" || globals.has(n.left.name)) return;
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

// ---- check ES modules under static/lib/ and any module scripts: imports resolve to real exports + self-contained scope
const checkedModules = new Set();
function checkModule(relFile, pageWindowGlobals = new Set()) {
  const norm = relFile.replace(/^\//, "");
  if (checkedModules.has(norm) && !pageWindowGlobals.size) return;
  let info;
  try { info = analyse(norm, true); }
  catch (e) { problems.push(`${norm}: module parse error ${e.message}`); return; }
  if (!checkedModules.has(norm)) {
    checkedModules.add(norm);
    for (const imp of info.imports) {
      const targetRel = imp.source.startsWith("/") ? imp.source.slice(1)
        : path.posix.normalize(path.posix.join(path.posix.dirname(norm), imp.source));
      const targetFull = path.join(STATIC, targetRel);
      if (!fs.existsSync(targetFull)) {
        problems.push(`${norm}:${imp.line} imports missing module ${imp.source}`);
        continue;
      }
      let targetInfo;
      try { targetInfo = analyse(targetRel, true); }
      catch (e) { problems.push(`${targetRel}: module parse error ${e.message}`); continue; }
      for (const sp of imp.names) {
        if (sp.imported !== "*" && !targetInfo.exports.has(sp.imported)) {
          problems.push(`${norm}:${sp.line} imports '${sp.imported}' from ${imp.source}, which does not export it`);
        }
      }
      checkModule(targetRel);
    }
  }
  const modAll = new Set(BROWSER);
  info.declared.forEach(x => modAll.add(x));
  pageWindowGlobals.forEach(x => modAll.add(x));
  for (const [name, line] of info.calls) {
    if (!modAll.has(name) && !info.guarded.has(name))
      problems.push(`${norm}:${line} calls ${name}(), which is not imported or defined in this module`);
  }
  const modGlobals = new Set(BROWSER);
  info.programNames.forEach(x => modGlobals.add(x));
  info.top.forEach(([x]) => modGlobals.add(x));
  info.windowAssigned.forEach(x => modGlobals.add(x));
  pageWindowGlobals.forEach(x => modGlobals.add(x));
  for (const [name, line] of info.refs) {
    if (!modGlobals.has(name) && !info.guarded.has(name))
      problems.push(`${norm}:${line} reads ${name}, which isn't imported or in scope in this module`);
  }
}

const libDir = path.join(STATIC, "lib");
if (fs.existsSync(libDir)) {
  for (const f of fs.readdirSync(libDir).filter(x => x.endsWith(".js")).sort()) {
    checkModule(`lib/${f}`);
  }
}

for (const html of fs.readdirSync(STATIC).filter(f => f.endsWith(".html")).sort()) {
  const txt = fs.readFileSync(path.join(STATIC, html), "utf8");
  const scriptTags = [...txt.matchAll(/<script\b([^>]*)>/g)].map(m => {
    const attrs = m[1];
    const srcM = attrs.match(/\bsrc="(\/?(?:[\w.\-]+\/)*[\w.\-]+\.js)(?:\?[^"]*)?"/);
    if (!srcM) return null;
    const rel = srcM[1].replace(/^\//, "");
    if (!fs.existsSync(path.join(STATIC, rel))) return null;
    return {file: rel, isModule: /\btype="module"/.test(attrs)};
  }).filter(Boolean);

  let infos;
  try { infos = scriptTags.map(t => [t.file, analyse(t.file, t.isModule), t.isModule]); }
  catch (e) { problems.push(`${html}: parse error ${e.message}`); continue; }

  const classicInfos = infos.filter(([, , isMod]) => !isMod);
  const modInfos = infos.filter(([, , isMod]) => isMod);

  // Collect window.X globals assigned by modules on this page (e.g. bridge.js)
  const bridgedGlobals = new Set();
  for (const [, info] of modInfos) info.windowAssigned.forEach(x => bridgedGlobals.add(x));
  // Check page-level modules (allowing page-level window globals from classic scripts too)
  const pageWinGlobals = new Set(bridgedGlobals);
  for (const [, info] of classicInfos) info.windowAssigned.forEach(x => pageWinGlobals.add(x));
  for (const [s] of modInfos) checkModule(s, pageWinGlobals);

  // 1. top-level clashes across classic scripts on the page
  const seen = new Map();
  for (const [s, info] of classicInfos) {
    for (const [name, kind] of info.top) {
      const prev = seen.get(name);
      const lexical = k => k === "const" || k === "let" || k === "class";
      if (prev && prev.file !== s && (lexical(kind) || lexical(prev.kind)))
        problems.push(`${html}: '${name}' is declared at top level in both ${prev.file} (${prev.kind}) and ${s} (${kind})`);
      if (!prev) seen.set(name, {file: s, kind});
    }
  }
  // 2. calls in classic scripts to names declared nowhere on the page
  const all = new Set(BROWSER);
  bridgedGlobals.forEach(x => all.add(x));
  for (const [, info] of classicInfos) info.declared.forEach(x => all.add(x));
  for (const [s, info] of classicInfos)
    for (const [name, line] of info.calls)
      if (!all.has(name) && !info.guarded.has(name)) problems.push(`${html}: ${s}:${line} calls ${name}(), which nothing on the page defines`);
  // 3. reads in classic scripts that no enclosing scope, page global, bridge or built-in provides
  const globals = new Set(BROWSER);
  bridgedGlobals.forEach(x => globals.add(x));
  for (const [, info] of classicInfos) {
    info.programNames.forEach(x => globals.add(x));
    info.top.forEach(([x]) => globals.add(x));
  }
  for (const [s, info] of classicInfos) {
    for (const [name, line] of info.refs) {
      if (globals.has(name) || info.guarded.has(name)) continue;
      if (classicInfos.some(([, o]) => o.assigned.has(name))) continue;
      problems.push(`${html}: ${s}:${line} reads ${name}, which isn't in scope there (not declared in that function, ` +
        `the ones around it, or at the top level of the page's scripts)`);
    }
  }
}

const uniq = [...new Set(problems)];
if (uniq.length) { console.log(uniq.join("\n")); process.exit(1); }
console.log(`OK: ${parsed.size} scripts/modules across the pages (${checkedModules.size} ES modules checked)`);
