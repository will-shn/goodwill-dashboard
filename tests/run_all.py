"""Run every GoodWill test suite (Python + JS) in one command."""
from __future__ import annotations

import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PY = sys.executable

SUITES = [
    ("test_comps.py", [PY, str(ROOT / "tests" / "test_comps.py")]),
    ("test_journal.py", [PY, str(ROOT / "tests" / "test_journal.py")]),
    ("test_research.py", [PY, str(ROOT / "tests" / "test_research.py")]),
    ("test_backend.py", [PY, str(ROOT / "tests" / "test_backend.py")]),
    ("test_frontend.py", [PY, str(ROOT / "tests" / "test_frontend.py")]),
    ("test_global.py", [PY, str(ROOT / "tests" / "test_global.py")]),
    ("test_pfrisk.py", [PY, "-m", "unittest", str(ROOT / "tests" / "test_pfrisk.py")]),
    ("test_security_fixes.py", [PY, "-m", "unittest", str(ROOT / "tests" / "test_security_fixes.py")]),
    ("test_structurer.py", [PY, "-m", "unittest", str(ROOT / "tests" / "test_structurer.py")]),
]
if shutil.which("node"):
    SUITES.append(("test_chart.js", ["node", str(ROOT / "tests" / "test_chart.js")]))
    # every page's scripts share one global scope: catches redeclared and undefined globals (SyntaxError/ReferenceError)
    SUITES.append(("js_globals.js", ["node", "--expose-internals", str(ROOT / "tests" / "js_globals.js")]))
if "--live" in sys.argv:  # needs network and a running server (default http://127.0.0.1:8000)
    base = next((a for a in sys.argv[1:] if a.startswith("http")), "http://127.0.0.1:8000")
    SUITES.append(("smoke_live.py", [PY, str(ROOT / "tests" / "smoke_live.py"), base, "--slow", "8"]))

failed = 0
for label, cmd in SUITES:
    print(f"=== {label} ===")
    res = subprocess.run(cmd, cwd=str(ROOT))
    if res.returncode != 0:
        failed += 1
print(f"\nSummary: {len(SUITES) - failed}/{len(SUITES)} suites passed")
sys.exit(1 if failed else 0)
