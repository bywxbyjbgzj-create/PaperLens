"""Focused offline unit tests for backend security and reliability fixes."""
from __future__ import annotations

import asyncio
import ctypes
import ctypes.wintypes as wintypes
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
_root = tempfile.TemporaryDirectory()
os.environ["PAPERLENS_DATA_DIR"] = _root.name

from app import db, main
from app.extensions.manifest import APP_VERSION
from app.services import llm_router, net_utils, secret_store


class SecurityFixesTests(unittest.TestCase):
    def test_default_ua_uses_app_version(self):
        self.assertIn(APP_VERSION, net_utils.DEFAULT_UA)
        self.assertIn("1.9.9", net_utils.DEFAULT_UA)

    def test_official_proxy_dns_is_limited_to_distribution(self):
        from unittest.mock import patch
        url = "https://raw.githubusercontent.com/bywxbyjbgzj-create/PaperLens-TermPacks-Public/main/catalog.json"
        fake = (2, 1, 6, "", ("198.18.0.236", 443))
        with patch("socket.getaddrinfo", return_value=[fake]):
            self.assertEqual(net_utils.validate_public_remote_url(url, official=True), url)
            self.assertTrue(net_utils.is_local_or_private_host(url))
            self.assertTrue(net_utils.is_local_or_private_host(url.replace("https:", "http:"), official=True))
            self.assertTrue(net_utils.is_local_or_private_host(url + "?other", official=True))
        with patch("socket.getaddrinfo", return_value=[fake, (2, 1, 6, "", ("127.0.0.1", 443))]):
            self.assertTrue(net_utils.is_local_or_private_host(url, official=True))

    def test_is_local_or_private_host(self):
        blocked = [
            "http://localhost/test",
            "http://sub.localhost:8000/test",
            "http://127.0.0.1:8080/a",
            "http://[::1]:8080/a",
            "http://[::ffff:127.0.0.1]/a",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal",
            "http://192.168.1.1/router",
            "http://0.0.0.0/",
            "",
            "not-a-valid-url",
        ]
        for url in blocked:
            with self.subTest(url=url):
                self.assertTrue(net_utils.is_local_or_private_host(url))

        # Fail closed on DNS resolution errors
        with patch.object(socket, "getaddrinfo", side_effect=socket.gaierror("fail")):
            self.assertTrue(net_utils.is_local_or_private_host("https://unresolvable.example.invalid/"))

        # Mixed public IPv4 + private IPv6 must be blocked
        mixed = [
            (socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0)),
            (socket.AF_INET6, socket.SOCK_STREAM, 0, "", ("::1", 0, 0, 0)),
        ]
        with patch.object(socket, "getaddrinfo", return_value=mixed):
            self.assertTrue(net_utils.is_local_or_private_host("https://dual.example/"))

        # Public literal IP and public DNS result are allowed
        self.assertFalse(net_utils.is_local_or_private_host("https://93.184.216.34/file.json"))
        public_dns = [(socket.AF_INET, socket.SOCK_STREAM, 0, "", ("93.184.216.34", 0))]
        with patch.object(socket, "getaddrinfo", return_value=public_dns):
            self.assertFalse(net_utils.is_local_or_private_host("https://public.example/file.json"))

    def test_fetch_bytes_limited_blocks_private_urls_and_redirects(self):
        seen_urls: list[str] = []

        def handler(request: httpx.Request) -> httpx.Response:
            seen_urls.append(str(request.url))
            if request.url.path == "/redirect-loopback":
                return httpx.Response(302, headers={"Location": "http://127.0.0.1/secret"})
            if request.url.path == "/redirect-metadata":
                return httpx.Response(307, headers={"Location": "http://169.254.169.254/latest/meta-data/"})
            if request.url.path == "/redirect-public":
                return httpx.Response(302, headers={"Location": "https://93.184.216.34/ok"})
            if request.url.path == "/ok":
                return httpx.Response(200, content=b'{"ok": true}')
            return httpx.Response(404)

        async def run():
            transport = httpx.MockTransport(handler)
            async with httpx.AsyncClient(transport=transport, follow_redirects=True) as client:
                with self.assertRaises(ValueError):
                    await net_utils.fetch_bytes_limited(
                        client, "http://127.0.0.1/direct", block_private=True
                    )
                with self.assertRaises(ValueError):
                    await net_utils.fetch_bytes_limited(
                        client, "http://[::1]/direct", block_private=True
                    )
                with self.assertRaises(ValueError):
                    await net_utils.fetch_bytes_limited(
                        client, "https://93.184.216.34/redirect-loopback", block_private=True
                    )
                with self.assertRaises(ValueError):
                    await net_utils.fetch_bytes_limited(
                        client, "https://93.184.216.34/redirect-metadata", block_private=True
                    )
                # Allowed public redirect succeeds
                payload = await net_utils.fetch_json_limited(
                    client, "https://93.184.216.34/redirect-public", block_private=True
                )
                self.assertEqual(payload, {"ok": True})

        asyncio.run(run())
        self.assertNotIn("http://127.0.0.1/direct", seen_urls)
        self.assertNotIn("http://[::1]/direct", seen_urls)
        self.assertNotIn("http://127.0.0.1/secret", seen_urls)
        self.assertNotIn("http://169.254.169.254/latest/meta-data/", seen_urls)

    def test_secret_store_dpapi_signatures_roundtrip_and_redact(self):
        if sys.platform == "win32":
            self.assertTrue(secret_store.is_dpapi_supported())
            crypt32, kernel32 = secret_store._get_dpapi_libs()
            self.assertEqual(crypt32.CryptProtectData.restype, wintypes.BOOL)
            self.assertEqual(crypt32.CryptUnprotectData.restype, wintypes.BOOL)
            self.assertEqual(kernel32.LocalFree.argtypes, [wintypes.HLOCAL])
            self.assertEqual(kernel32.LocalFree.restype, wintypes.HLOCAL)

            raw = "sk-test-secret-value-1234567890"
            enc = secret_store.encrypt_secret(raw)
            self.assertTrue(enc.startswith(secret_store.ENCRYPTED_PREFIX))
            self.assertEqual(secret_store.decrypt_secret(enc), raw)

            hdr = secret_store.encrypt_header_value("ollama")
            self.assertTrue(hdr.startswith(secret_store.ENCRYPTED_PREFIX))
            self.assertEqual(secret_store.decrypt_secret(hdr), "ollama")

        redacted = secret_store.redact_secret_text(
            "Authorization: Bearer abcdef1234567890 api_key=mysecretapikey99999 sk-1234567890abcd",
            extra_secrets=["custom-token-xyz"],
        )
        self.assertNotIn("abcdef1234567890", redacted)
        self.assertNotIn("mysecretapikey99999", redacted)
        self.assertNotIn("sk-1234567890abcd", redacted)
        self.assertIn("[REDACTED]", redacted)
        self.assertEqual(
            secret_store.redact_secret_text("tok=custom-token-xyz", extra_secrets=["custom-token-xyz"]),
            "tok=[REDACTED]",
        )
        self.assertTrue(secret_store.mask_secret("sk-1234567890abcd").startswith("sk-••••"))

    def test_db_wal_and_busy_timeout(self):
        with tempfile.TemporaryDirectory(dir=_root.name) as tmp:
            with patch.object(db, "DB_PATH", Path(tmp) / "wal_check.db"):
                db.init_db()
                with db.get_conn() as conn:
                    mode = conn.execute("PRAGMA journal_mode;").fetchone()[0]
                    busy_timeout = conn.execute("PRAGMA busy_timeout;").fetchone()[0]
                    self.assertEqual(str(mode).lower(), "wal")
                    self.assertGreaterEqual(int(busy_timeout), 10000)

    def test_llm_router_has_route(self):
        with tempfile.TemporaryDirectory(dir=_root.name) as tmp:
            with patch.object(db, "DB_PATH", Path(tmp) / "route_check.db"):
                db.init_db()
                result = llm_router.has_route("summary")
                self.assertIsInstance(result, bool)
                self.assertFalse(llm_router.has_route("nonexistent_task_key"))

    def test_auth_middleware_and_cors_config(self):
        token = "test-launch-token-abcdef123456"
        prev_tok = os.environ.get("PAPERLENS_AUTH_TOKEN")
        prev_port = os.environ.get("PAPERLENS_PORT")
        prev_origins = os.environ.get("PAPERLENS_ALLOWED_ORIGINS")
        try:
            with tempfile.TemporaryDirectory(dir=_root.name) as tmp:
                with patch.object(db, "DB_PATH", Path(tmp) / "auth_check.db"):
                    db.init_db()
                    with TestClient(main.app) as client:
                        # Auth enabled
                        os.environ["PAPERLENS_AUTH_TOKEN"] = token
                        os.environ["PAPERLENS_PORT"] = "43123"
                        self.assertEqual(
                            main._build_cors_origins(),
                            ["http://127.0.0.1:43123", "http://localhost:43123"],
                        )

                        # /api/health exempt without token
                        self.assertEqual(client.get("/api/health").status_code, 200)

                        # Protected endpoint requires valid token
                        r_missing = client.get("/api/system/info")
                        self.assertEqual(r_missing.status_code, 401)
                        self.assertEqual(r_missing.headers.get("x-content-type-options"), "nosniff")

                        r_wrong = client.get(
                            "/api/system/info", headers={"X-PaperLens-Token": "wrong-token"}
                        )
                        self.assertEqual(r_wrong.status_code, 401)

                        # Accepted via X-PaperLens-Token
                        r_hdr = client.get(
                            "/api/system/info", headers={"X-PaperLens-Token": token}
                        )
                        self.assertEqual(r_hdr.status_code, 200)

                        # Accepted via Authorization: Bearer
                        r_bearer = client.get(
                            "/api/system/info",
                            headers={"Authorization": f"Bearer {token}"},
                        )
                        self.assertEqual(r_bearer.status_code, 200)

                        # Accepted via paperlens_token cookie
                        client.cookies.set("paperlens_token", token)
                        try:
                            r_cookie = client.get("/api/system/info")
                        finally:
                            client.cookies.clear()
                        self.assertEqual(r_cookie.status_code, 200)

                        # Foreign Origin on mutating /api/* request rejected with 403
                        r_csrf = client.post(
                            "/api/collections",
                            json={"name": "Blocked"},
                            headers={
                                "X-PaperLens-Token": token,
                                "Origin": "https://evil.example",
                            },
                        )
                        self.assertEqual(r_csrf.status_code, 403)

                        # Auth disabled (dev/test mode)
                        os.environ.pop("PAPERLENS_AUTH_TOKEN", None)
                        os.environ["PAPERLENS_ALLOWED_ORIGINS"] = "http://127.0.0.1:9999/"
                        dev_origins = main._build_cors_origins()
                        self.assertIn("http://127.0.0.1:5173", dev_origins)
                        self.assertIn("http://localhost:4173", dev_origins)
                        self.assertIn("http://127.0.0.1:9999", dev_origins)
                        self.assertNotEqual(client.get("/api/system/info").status_code, 401)
        finally:
            if prev_tok is None:
                os.environ.pop("PAPERLENS_AUTH_TOKEN", None)
            else:
                os.environ["PAPERLENS_AUTH_TOKEN"] = prev_tok
            if prev_port is None:
                os.environ.pop("PAPERLENS_PORT", None)
            else:
                os.environ["PAPERLENS_PORT"] = prev_port
            if prev_origins is None:
                os.environ.pop("PAPERLENS_ALLOWED_ORIGINS", None)
            else:
                os.environ["PAPERLENS_ALLOWED_ORIGINS"] = prev_origins


if __name__ == "__main__":
    unittest.main()
