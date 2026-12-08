"""A second copy of the server for checking changes on port 8001 while the app keeps running on 8000.

It skips the startup prewarm (the app's own server already keeps the caches warm; two would double the requests to
Google News and Yahoo). Run from the project folder: <venv python> tests/dev_server.py
"""
import os
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))
os.environ["GOODWILL_NO_PREWARM"] = "1"

import uvicorn  # noqa: E402

uvicorn.run("server:app", host="127.0.0.1", port=8001)
