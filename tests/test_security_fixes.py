import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import export
import reader


class TestSecurityFixes(unittest.TestCase):
    def test_ssrf_blocks_internal_urls(self):
        blocked = [
            "http://127.0.0.1:8000/api/health",
            "http://localhost:8000/",
            "http://169.254.169.254/latest/meta-data/",
            "http://192.168.1.1/",
            "http://10.0.0.1/",
            "http://100.64.0.1/",  # Tailscale / CGNAT
            "file:///C:/Windows/win.ini",
        ]
        for url in blocked:
            self.assertFalse(reader._is_safe_public_url(url), f"Should block {url}")
            res = reader.extract(url)
            self.assertEqual(res, {"status": 403, "words": 0})

    def test_export_rejects_too_many_charts(self):
        charts = [export.Chart(title=f"C{i}", x=["2026-01-01"], series=[export.Series(name="S", values=[1.0])]) for i in range(21)]
        req = export.ExportRequest(format="xlsx", page="Test", charts=charts)
        with self.assertRaises(HTTPException) as ctx:
            export.export(req)
        self.assertEqual(ctx.exception.status_code, 413)

    def test_reader_open_blocks_proxied_loopback(self):
        fake_req = SimpleNamespace(
            client=SimpleNamespace(host="127.0.0.1"),
            headers={"host": "127.0.0.1:8000", "tailscale-funnel-request": "1"},
        )
        with self.assertRaises(HTTPException) as ctx:
            reader.open_in_browser(reader.OpenBody(url="https://example.com"), fake_req)
        self.assertEqual(ctx.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
