"""Automated static & architectural checks for GoodWill frontend + backend modules."""
from __future__ import annotations

import py_compile
import re
import shutil
import subprocess
import sys
import traceback
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "static"


def test_all_python_modules_compile():
    for py in sorted(ROOT.glob("*.py")):
        py_compile.compile(str(py), doraise=True)


def test_all_js_files_pass_node_check():
    node = shutil.which("node")
    if not node:
        return
    for js in sorted(STATIC.rglob("*.js")):
        res = subprocess.run([node, "--check", str(js)], capture_output=True, text=True)
        assert res.returncode == 0, f"Syntax error in {js.relative_to(STATIC)}:\n{res.stderr}"


def test_js_page_globals():
    """Per page: no top-level name declared by two scripts, no call to a function nothing defines (tests/js_globals.js)."""
    node = shutil.which("node")
    if not node:
        return
    res = subprocess.run([node, "--expose-internals", str(ROOT / "tests" / "js_globals.js")], capture_output=True, text=True)
    if res.returncode == 2:  # this Node build doesn't bundle acorn: nothing to check with
        return
    assert res.returncode == 0, f"JS page-globals problems:\n{res.stdout}{res.stderr}"


def test_html_local_assets_exist():
    pat = re.compile(r'(?:src|href)="(\/?(?:[\w.\-]+\/)*[\w.\-]+\.(?:js|css))"')
    for html_file in sorted(STATIC.glob("*.html")):
        txt = html_file.read_text(encoding="utf-8")
        for ref in pat.findall(txt):
            assert (STATIC / ref.lstrip("/")).is_file(), f"{html_file.name} references missing static/{ref.lstrip('/')}"


def test_css_z_index_hierarchy():
    css = (STATIC / "style.css").read_text(encoding="utf-8")
    vals = {}
    for name in ("--z-top", "--z-dropdown", "--z-modal", "--z-palette"):
        m = re.search(rf"{re.escape(name)}\s*:\s*(\d+)", css)
        assert m, f"Missing CSS z-index token {name}"
        vals[name] = int(m.group(1))
    assert vals["--z-top"] < vals["--z-dropdown"] < vals["--z-modal"] < vals["--z-palette"], f"Invalid z-index order: {vals}"
    assert ".modal{" in css and "z-index:var(--z-modal)" in css


if __name__ == "__main__":
    tests = [(n, f) for n, f in sorted(globals().items()) if n.startswith("test_") and callable(f)]
    failed = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception:
            failed += 1
            print(f"FAIL {name}")
            traceback.print_exc(limit=2)
    print(f"\n{len(tests) - failed}/{len(tests)} passed")
    sys.exit(1 if failed else 0)
