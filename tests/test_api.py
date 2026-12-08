# -*- coding: utf-8 -*-
# Prompt Studio local API tests. MIT License (see LICENSE).
#
# By default this starts serve.py from a temporary copy of the app (sample dictionary only).
# To run the same checks against another server, for example the desktop app started with
# PROMPT_STUDIO_ROOT pointing at a test folder:
#   PROMPT_STUDIO_TEST_BASE=http://127.0.0.1:8767 PROMPT_STUDIO_TEST_TARGET=desktop python -m unittest tests.test_api
# These tests WRITE to the server they talk to. Never point them at a real dictionary.
from __future__ import annotations

import copy
import html
import json
import os
import re
import socket
import sys
import time
import unittest
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, str(Path(__file__).resolve().parent))
import harness  # noqa: E402

BASE = os.environ.get("PROMPT_STUDIO_TEST_BASE", "").rstrip("/")
TARGET = os.environ.get("PROMPT_STUDIO_TEST_TARGET", "serve" if not BASE else "desktop")
_server: harness.ServeInstance | None = None


def setUpModule():
    global BASE, _server
    if not BASE:
        _server = harness.ServeInstance().start()
        BASE = _server.base
    # Every request below carries the page's token, so the suite passes in any auth_mode.
    harness.TOKEN = harness.page_token(BASE)


def tearDownModule():
    if _server:
        _server.cleanup()


def serve_only(test):
    return unittest.skipUnless(TARGET == "serve", "serve.py-only behaviour")(test)


def get(path):
    return harness.get_json(BASE, path)


def save(doc, path="/api/data", method="POST"):
    return harness.post_json(BASE, path, doc, method)


def assert_json_404(tc: unittest.TestCase, status, headers, raw, label):
    tc.assertEqual(status, 404, f"{label}: status {status}")
    tc.assertTrue((headers.get("Content-Type") or "").startswith("application/json"), f"{label}: not JSON")
    tc.assertEqual(json.loads(raw.decode("utf-8")), {"ok": False, "error": "not found"}, label)


EMPTY_TOKEN_META = b'<meta name="ps-token" content="" />'


def token_meta(token) -> bytes:
    return f'<meta name="ps-token" content="{html.escape(token or "", quote=True)}" />'.encode("utf-8")


class HealthTests(unittest.TestCase):
    def test_health_has_desktop_fields(self):
        status, h = get("/api/health")
        self.assertEqual(status, 200)
        self.assertIs(h.get("ok"), True)
        self.assertIsInstance(h.get("updated"), str)
        self.assertIsInstance(h.get("revision"), int)
        self.assertGreaterEqual(h["revision"], 1)
        self.assertEqual(h.get("port"), urlparse(BASE).port)
        _, doc = get("/api/data")
        self.assertEqual(h.get("entries"), len(doc.get("entries", [])))

    def test_revision_goes_up_by_one_per_save(self):
        _, doc = get("/api/data")
        _, h0 = get("/api/health")
        status, r = save(doc)
        self.assertEqual(status, 200, r)
        _, h1 = get("/api/health")
        self.assertEqual(h1["revision"], h0["revision"] + 1)
        self.assertEqual(h1["entries"], r["counts"]["entries"])

    def test_failed_save_does_not_bump_revision(self):
        _, h0 = get("/api/health")
        status, _, raw = harness.request(BASE, "POST", "/api/data", b"{not json")
        self.assertEqual(status, 400)
        self.assertIs(json.loads(raw.decode("utf-8")).get("ok"), False)
        _, h1 = get("/api/health")
        self.assertEqual(h1["revision"], h0["revision"])

    @serve_only
    def test_revision_starts_at_one_and_resets_on_restart(self):
        # Same as the desktop app: an in-process counter that starts at 1.
        inst = harness.ServeInstance().start()
        try:
            _, h = harness.get_json(inst.base, "/api/health")
            self.assertEqual(h["revision"], 1)
            # This instance has its own token (and the default auth_mode, required).
            own = {"Authorization": f"Bearer {harness.page_token(inst.base)}"}
            status, _, raw = harness.request(inst.base, "GET", "/api/data", headers=own)
            self.assertEqual(status, 200)
            status, _, _ = harness.request(inst.base, "POST", "/api/data", raw, headers=own)
            self.assertEqual(status, 200)
            _, h = harness.get_json(inst.base, "/api/health")
            self.assertEqual(h["revision"], 2)
            inst.stop()
            inst.port = harness.free_port()
            inst.base = f"http://127.0.0.1:{inst.port}"
            inst.start()
            _, h = harness.get_json(inst.base, "/api/health")
            self.assertEqual(h["revision"], 1)
        finally:
            inst.cleanup()


class ProtocolTests(unittest.TestCase):
    def test_options_any_path_is_204_with_cors_for_the_app_origin(self):
        origin = f"http://127.0.0.1:{urlparse(BASE).port}"
        for path in ("/api/data", "/api/dictionary", "/no/such/path"):
            status, headers, raw = harness.request(BASE, "OPTIONS", path, headers={"Origin": origin})
            self.assertEqual(status, 204, path)
            self.assertEqual(raw, b"", path)
            self.assertEqual(headers.get("Access-Control-Allow-Origin"), origin, path)
            self.assertEqual(headers.get("Access-Control-Allow-Methods"), "GET, POST, PUT, OPTIONS", path)
            self.assertEqual(headers.get("Access-Control-Allow-Headers"), "Content-Type, Authorization", path)

    def test_unknown_get_is_json_404(self):
        for path in ("/api/nope", "/nope", "/nope.html"):
            status, headers, raw = harness.request(BASE, "GET", path)
            assert_json_404(self, status, headers, raw, path)

    def test_unknown_post_is_json_404(self):
        status, headers, raw = harness.request(BASE, "POST", "/api/nope", {"a": 1})
        assert_json_404(self, status, headers, raw, "POST /api/nope")

    def test_unknown_method_is_json_404(self):
        status, headers, raw = harness.request(BASE, "DELETE", "/api/data")
        assert_json_404(self, status, headers, raw, "DELETE /api/data")

    def test_json_responses_are_not_cached(self):
        _, headers, _ = harness.request(BASE, "GET", "/api/health")
        self.assertEqual(headers.get("Cache-Control"), "no-store")


def raw_get(path: str) -> tuple[socket.socket, bytes]:
    """GET over a plain socket; returns the still-open socket and the body (read by Content-Length)."""
    u = urlparse(BASE)
    s = socket.create_connection((u.hostname, u.port), timeout=10)
    s.sendall(f"GET {path} HTTP/1.1\r\nHost: {u.netloc}\r\nConnection: close\r\n\r\n".encode())
    buf = b""
    while b"\r\n\r\n" not in buf:
        chunk = s.recv(65536)
        if not chunk:
            break
        buf += chunk
    head, _, body = buf.partition(b"\r\n\r\n")
    length = next((int(line.split(b":", 1)[1]) for line in head.split(b"\r\n")
                   if line.lower().startswith(b"content-length:")), None)
    assert length is not None, f"no Content-Length in {head!r}"
    while len(body) < length:
        chunk = s.recv(65536)
        if not chunk:
            break
        body += chunk
    return s, body


class ConnectionCloseTests(unittest.TestCase):
    """Lingering close.

    Some Windows machines run an HTTP-inspecting network filter (seen with an antivirus web
    shield) that also watches 127.0.0.1. When the server sends FIN right behind the last bytes of
    a response over ~64 KB, the filter sometimes drops the last partial block; the client then
    waits about 19 seconds and gets a connection reset. The server therefore waits briefly for
    the client to close first, like other HTTP servers do.
    """

    def test_server_waits_for_the_client_to_close_first(self):
        s, body = raw_get("/app.js")
        try:
            self.assertGreater(len(body), 65280)
            s.settimeout(0.3)
            try:
                early = s.recv(1)
            except (socket.timeout, TimeoutError):
                early = None
            self.assertIsNone(early, "the server closed the connection right behind the last byte")
        finally:
            s.close()

    def test_server_still_closes_when_the_client_does_not(self):
        s, _ = raw_get("/api/health")
        try:
            s.settimeout(10)
            started = time.time()
            self.assertEqual(s.recv(1), b"")
            self.assertLess(time.time() - started, 3)
        finally:
            s.close()

    def test_large_responses_arrive_whole_every_time(self):
        expected = None
        failures = []
        for i in range(200):
            try:
                status, _, raw = harness.request(BASE, "GET", "/app.js", timeout=5, retries=0)
                expected = expected or len(raw)
                if status != 200 or len(raw) != expected:
                    failures.append(f"#{i}: status {status}, {len(raw)} bytes")
            except OSError as e:
                failures.append(f"#{i}: {type(e).__name__}: {e}")
        self.assertEqual(failures, [], f"{len(failures)}/200 requests did not complete")


UI_FILES = {
    "/": ("index.html", "text/html"),
    "/index.html": ("index.html", "text/html"),
    "/app.js": ("app.js", "text/javascript"),
    "/i18n.js": ("i18n.js", "text/javascript"),
    "/styles.css": ("styles.css", "text/css"),
    "/desktop/src-tauri/icons/icon.png": ("desktop/src-tauri/icons/icon.png", "image/png"),
}

PRIVATE_PATHS = (
    "/data/dictionary.json",
    "/data/dictionary.sample.json",
    "/data/_old/",
    "/data/port.txt",
    "/data/settings.json",
    "/config.local.json",
    "/data/config.local.json",
    "/data/",
    "/_old/x",
    "/serve.py",
    "/serve.log",
    "/desktop/src-tauri/icons/",
    "/desktop/src-tauri/tauri.conf.json",
    "/..%2fserve.py",
    "/%2e%2e/serve.py",
    "/%2e%2e%2fserve.py",
    "/./serve.py",
    "//serve.py",
    "/index.html/",
    "/%61pp.js",
    "/APP.JS",
)


class StaticFileTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        # Two saves so data/dictionary.json and a backup in data/_old/ exist on disk.
        _, doc = get("/api/data")
        save(doc)
        _, doc = get("/api/data")
        status, r = save(doc)
        cls.backup_name = r.get("backup")

    def test_ui_files_are_served(self):
        for path, (rel, ctype) in UI_FILES.items():
            status, headers, raw = harness.request(BASE, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertTrue((headers.get("Content-Type") or "").startswith(ctype), f"{path}: {headers.get('Content-Type')}")
            self.assertGreater(len(raw), 0, path)
            if TARGET == "serve":
                expected = (harness.REPO / rel).read_bytes()
                if rel == "index.html":
                    # The only change: the server fills in the token for the page's own API calls.
                    expected = expected.replace(EMPTY_TOKEN_META, token_meta(harness.TOKEN))
                self.assertEqual(raw, expected, path)

    def test_query_string_is_ignored_for_ui_files(self):
        status, _, _ = harness.request(BASE, "GET", "/index.html?lang=en")
        self.assertEqual(status, 200)
        status, _, _ = harness.request(BASE, "GET", "/?lang=zh-TW")
        self.assertEqual(status, 200)

    def test_private_files_are_not_served(self):
        paths = list(PRIVATE_PATHS)
        if self.backup_name:
            paths.append("/data/_old/" + self.backup_name)
        for path in paths:
            status, headers, raw = harness.request(BASE, "GET", path)
            assert_json_404(self, status, headers, raw, path)

    def test_head_does_not_reveal_private_files(self):
        for path in ("/data/dictionary.json", "/serve.py"):
            status, _, raw = harness.request(BASE, "HEAD", path)
            self.assertEqual(status, 404, path)
            self.assertEqual(raw, b"", path)


class DocumentTests(unittest.TestCase):
    """Whole-document save semantics that local scripts rely on."""

    def test_get_aliases_return_the_same_document(self):
        s1, d1 = get("/api/data")
        s2, d2 = get("/api/dictionary")
        self.assertEqual((s1, s2), (200, 200))
        self.assertEqual(d1, d2)

    def test_save_response_shape(self):
        _, doc = get("/api/data")
        status, r = save(doc, "/api/dictionary")
        self.assertEqual(status, 200)
        self.assertIs(r.get("ok"), True)
        for key in ("updated", "backup", "counts"):
            self.assertIn(key, r)
        self.assertEqual(set(r["counts"]), {"categories", "subcategories", "entries", "templates", "characters", "sequences"})

    def test_unknown_fields_are_kept_and_created_is_stamped(self):
        _, doc = get("/api/data")
        doc["x_test_root"] = {"keep": 1}
        doc.setdefault("meta", {})["x_test_meta"] = "m"
        doc["templates"].append({"id": "t_test_unknown", "name": "test A", "positive": ["a"], "negative": [],
                                 "notes": "", "source": "assistant", "group": "test", "x_test_item": [1, 2]})
        status, r = save(doc, "/api/dictionary")
        self.assertEqual(status, 200, r)
        _, after = get("/api/data")
        t = next((t for t in after["templates"] if t["id"] == "t_test_unknown"), None)
        self.assertIsNotNone(t)
        self.assertTrue(t.get("created"))
        self.assertEqual(t.get("x_test_item"), [1, 2])
        self.assertIs(t.get("archived"), False)
        self.assertEqual(after.get("x_test_root"), {"keep": 1})
        self.assertEqual(after["meta"].get("x_test_meta"), "m")

    def test_omitted_id_is_archived_not_deleted(self):
        _, doc = get("/api/data")
        doc["templates"].append({"id": "t_test_victim", "name": "victim", "positive": [], "negative": []})
        save(doc)
        _, doc = get("/api/data")
        n = len(doc["templates"])
        doc["templates"] = [t for t in doc["templates"] if t["id"] != "t_test_victim"]
        status, r = save(doc, "/api/dictionary", "PUT")
        self.assertEqual(status, 200, r)
        _, after = get("/api/data")
        v = next((t for t in after["templates"] if t["id"] == "t_test_victim"), None)
        self.assertIsNotNone(v)
        self.assertIs(v.get("archived"), True)
        self.assertEqual(len(after["templates"]), n)

    def test_omitted_sequences_key_keeps_sequences(self):
        _, doc = get("/api/data")
        before = copy.deepcopy(doc.get("sequences"))
        doc.pop("sequences", None)
        status, r = save(doc)
        self.assertEqual(status, 200, r)
        _, after = get("/api/data")
        self.assertEqual(after.get("sequences"), before)

    def test_import_endpoint_saves(self):
        _, doc = get("/api/data")
        status, r = save(doc, "/api/import")
        self.assertEqual(status, 200, r)
        self.assertIs(r.get("ok"), True)

    def test_settings_roundtrip(self):
        status, s = get("/api/settings")
        self.assertEqual(status, 200)
        self.assertIsInstance(s, dict)
        status, r = save({"language": "en"}, "/api/settings")
        self.assertEqual(status, 200, r)
        self.assertEqual(r["settings"].get("language"), "en")
        status, r = save({"title": "x"}, "/api/settings")
        self.assertEqual(status, 400)
        self.assertIs(r.get("ok"), False)

    def test_export_is_a_download(self):
        status, headers, raw = harness.request(BASE, "GET", "/api/export")
        self.assertEqual(status, 200)
        self.assertIn("dictionary_export.json", headers.get("Content-Disposition") or "")
        self.assertIn("entries", json.loads(raw.decode("utf-8")))

    @serve_only
    def test_put_api_data_still_saves_on_serve_py(self):
        # serve.py has always accepted PUT /api/data; keep it (the desktop app does not have it).
        _, doc = get("/api/data")
        status, r = save(doc, "/api/data", "PUT")
        self.assertEqual(status, 200, r)
        self.assertIs(r.get("ok"), True)


def raw_request(head: bytes, timeout: float = 15):
    """Sends a hand-written request (for headers urllib will not send) and returns (status, body dict)."""
    import socket

    with socket.create_connection(("127.0.0.1", urlparse(BASE).port), timeout=timeout) as s:
        s.sendall(head)
        data = b""
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            data += chunk
    head_part, _, body = data.partition(b"\r\n\r\n")
    status = int(head_part.split(b" ", 2)[1])
    return status, json.loads(body.decode("utf-8")) if body else None


FORBIDDEN_HOST = {"ok": False, "error": "forbidden host"}
FORBIDDEN_ORIGIN = {"ok": False, "error": "forbidden origin"}


class AccessTests(unittest.TestCase):
    """Only this machine's own pages and scripts may use the API.

    Host must be 127.0.0.1 or localhost on the port the server is bound to (blocks DNS rebinding).
    A request that carries Origin must come from that same address (blocks other web pages).
    Requests without Origin (local scripts, curl) are allowed as before.
    """

    @classmethod
    def setUpClass(cls):
        cls.port = urlparse(BASE).port
        cls.app_origins = (f"http://127.0.0.1:{cls.port}", f"http://localhost:{cls.port}")
        cls.bad_origins = (
            "http://evil.example",
            "null",
            f"http://127.0.0.1:{cls.port + 1}",
            f"https://127.0.0.1:{cls.port}",
            f"http://127.0.0.1:{cls.port}.evil.example",
        )

    def call(self, method, path, headers, body=None):
        status, hdrs, raw = harness.request(BASE, method, path, body, headers=headers, timeout=30)
        return status, hdrs, (json.loads(raw.decode("utf-8")) if raw else None)

    def doc(self):
        _, doc = get("/api/data")
        return doc

    def test_bad_host_is_403_on_every_kind_of_request(self):
        doc = self.doc()
        for host in ("evil.example", f"evil.example:{self.port}", f"127.0.0.1:{self.port + 1}",
                     "127.0.0.1", f"192.168.0.1:{self.port}", f"[::1]:{self.port}", f"localhost.:{self.port}"):
            for method, path, body in (("GET", "/api/data", None), ("POST", "/api/data", doc),
                                       ("GET", "/api/health", None), ("OPTIONS", "/api/data", None),
                                       ("GET", "/", None)):
                status, hdrs, payload = self.call(method, path, {"Host": host}, body)
                label = f"{method} {path} Host: {host}"
                self.assertEqual(status, 403, label)
                self.assertEqual(payload, FORBIDDEN_HOST, label)
                self.assertIsNone(hdrs.get("Access-Control-Allow-Origin"), label)

    def test_bad_host_post_does_not_write(self):
        _, h0 = get("/api/health")
        status, _, _ = self.call("POST", "/api/data", {"Host": "evil.example"}, self.doc())
        self.assertEqual(status, 403)
        _, h1 = get("/api/health")
        self.assertEqual(h1["revision"], h0["revision"])

    def test_host_is_case_insensitive_and_localhost_works(self):
        for host in (f"127.0.0.1:{self.port}", f"localhost:{self.port}", f"LocalHost:{self.port}"):
            status, _, payload = self.call("GET", "/api/health", {"Host": host})
            self.assertEqual(status, 200, host)
            self.assertIs(payload.get("ok"), True, host)

    def test_missing_or_repeated_host_is_403(self):
        status, payload = raw_request(b"GET /api/health HTTP/1.0\r\n\r\n")
        self.assertEqual((status, payload), (403, FORBIDDEN_HOST), "no Host")
        status, payload = raw_request(
            f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nHost: evil.example\r\n"
            "Connection: close\r\n\r\n".encode()
        )
        self.assertEqual((status, payload), (403, FORBIDDEN_HOST), "two Hosts")

    def test_foreign_origin_is_403_for_get_post_and_options(self):
        doc = self.doc()
        for origin in self.bad_origins:
            for method, path, body in (("GET", "/api/data", None), ("POST", "/api/data", doc),
                                       ("OPTIONS", "/api/data", None), ("GET", "/api/health", None),
                                       ("GET", "/api/export", None), ("POST", "/api/settings", {"language": "en"})):
                status, hdrs, payload = self.call(method, path, {"Origin": origin}, body)
                label = f"{method} {path} Origin: {origin}"
                self.assertEqual(status, 403, label)
                self.assertEqual(payload, FORBIDDEN_ORIGIN, label)
                self.assertIsNone(hdrs.get("Access-Control-Allow-Origin"), label)

    def test_foreign_origin_post_does_not_write(self):
        _, h0 = get("/api/health")
        doc = self.doc()
        doc["templates"].append({"id": "t_test_from_evil", "name": "x", "positive": [], "negative": []})
        for origin in ("http://evil.example", "null"):
            status, _, _ = self.call("POST", "/api/data", {"Origin": origin}, doc)
            self.assertEqual(status, 403, origin)
        _, h1 = get("/api/health")
        self.assertEqual(h1["revision"], h0["revision"])
        self.assertNotIn("t_test_from_evil", [t["id"] for t in self.doc()["templates"]])

    def test_repeated_origin_is_403(self):
        ok = self.app_origins[0]
        status, payload = raw_request(
            f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\nOrigin: {ok}\r\n"
            f"Origin: http://evil.example\r\nConnection: close\r\n\r\n".encode()
        )
        self.assertEqual((status, payload), (403, FORBIDDEN_ORIGIN))

    def test_app_origin_gets_its_own_origin_back(self):
        for origin in self.app_origins:
            status, hdrs, doc = self.call("GET", "/api/data", {"Origin": origin})
            self.assertEqual(status, 200, origin)
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin, origin)
            self.assertIn("Origin", hdrs.get("Vary") or "", origin)
            status, hdrs, r = self.call("POST", "/api/data", {"Origin": origin}, doc)
            self.assertEqual(status, 200, f"POST {origin}: {r}")
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin, origin)
            status, hdrs, _ = self.call("OPTIONS", "/api/data", {"Origin": origin})
            self.assertEqual(status, 204, origin)
            self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin, origin)

    def test_no_origin_is_allowed_like_before_without_cors(self):
        status, hdrs, doc = self.call("GET", "/api/data", {})
        self.assertEqual(status, 200)
        self.assertIsNone(hdrs.get("Access-Control-Allow-Origin"))
        status, hdrs, r = self.call("POST", "/api/data", {}, doc)
        self.assertEqual(status, 200, r)
        self.assertIs(r.get("ok"), True)
        self.assertIsNone(hdrs.get("Access-Control-Allow-Origin"))
        for path in ("/api/health", "/", "/app.js"):
            status, hdrs, _ = harness.request(BASE, "GET", path)
            self.assertEqual(status, 200, path)
            self.assertIsNone(hdrs.get("Access-Control-Allow-Origin"), path)

    def test_wildcard_cors_is_gone(self):
        for method in ("GET", "OPTIONS"):
            for headers in ({}, {"Origin": "http://evil.example"}, {"Origin": self.app_origins[0]}):
                _, hdrs, _ = harness.request(BASE, method, "/api/data", headers=headers)
                self.assertNotEqual(hdrs.get("Access-Control-Allow-Origin"), "*", f"{method} {headers}")

    def test_odd_header_spellings_are_still_checked(self):
        # Both servers must read these the same way; none of them may slip a foreign Origin past.
        p = self.port
        # A malformed "Origin :" line: serve.py refuses the request as malformed (400), the desktop
        # app reads it as Origin (403). Either way it is refused.
        status, _ = raw_request(
            f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{p}\r\nOrigin : http://evil.example\r\n"
            "Connection: close\r\n\r\n".encode()
        )
        self.assertIn(status, (400, 403), "space before colon")
        cases = {
            "bare LF before Origin": f"Host: 127.0.0.1:{p}\r\nX-A: a\nOrigin: http://evil.example\r\n",
            "tab-padded foreign Origin": f"Host: 127.0.0.1:{p}\r\nOrigin:\thttp://evil.example\t\r\n",
        }
        for label, hdrs in cases.items():
            status, payload = raw_request(f"GET /api/health HTTP/1.1\r\n{hdrs}Connection: close\r\n\r\n".encode())
            self.assertEqual((status, payload), (403, FORBIDDEN_ORIGIN), label)
        status, payload = raw_request(
            f"GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:{p}\xa0\r\nConnection: close\r\n\r\n".encode("latin-1")
        )
        self.assertEqual((status, payload), (403, FORBIDDEN_HOST), "NBSP after Host")

    def test_absolute_form_target_is_404(self):
        status, payload = raw_request(
            f"GET http://evil.example/api/health HTTP/1.1\r\nHost: 127.0.0.1:{self.port}\r\n"
            "Connection: close\r\n\r\n".encode()
        )
        self.assertEqual((status, payload), (404, {"ok": False, "error": "not found"}))


UNAUTHORIZED = {"ok": False, "error": "unauthorized"}
NO_TOKEN = {"Authorization": ""}  # harness.request sends no Authorization header at all
NEW_TOKEN = re.compile(r"^[A-Za-z0-9_-]{43}$")  # 32 random bytes, base64url without padding
AUTH_DENIED = "auth denied:"  # log line when required refuses: "auth denied: missing token GET /api/data"
AUTH_WARN = "auth warn:"  # log line: "auth warn: missing token GET /api/data" (or "wrong token")


def bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def call(base, method, path, headers, body=None):
    status, hdrs, raw = harness.request(base, method, path, body, headers=headers, timeout=30)
    return status, hdrs, (json.loads(raw.decode("utf-8")) if raw and raw[:1] in b"{[" else raw)


class AuthTests(unittest.TestCase):
    """Token behaviour of the server under test, in whatever auth_mode it runs.

    The token lives in <data root>/config.local.json ("token"); clients send
    "Authorization: Bearer <token>". /api/health never needs it and reports auth_mode.
    Run against the desktop app once per mode to cover all three there.
    """

    @classmethod
    def setUpClass(cls):
        _, h = get("/api/health")
        cls.mode = h.get("auth_mode")
        cls.token = harness.TOKEN

    def test_health_needs_no_token_and_reports_the_mode(self):
        for headers in (NO_TOKEN, bearer("wrong")):
            status, _, h = call(BASE, "GET", "/api/health", headers)
            self.assertEqual(status, 200, headers)
            self.assertIn(h.get("auth_mode"), ("off", "warn", "required"), headers)

    def test_page_carries_the_token_from_the_local_config(self):
        self.assertTrue(self.token, "index.html has no token")
        root = os.environ.get("PROMPT_STUDIO_TEST_ROOT") or (str(_server.root) if _server else "")
        if root:
            raw = (Path(root) / harness.LOCAL_CONFIG).read_bytes()
            self.assertEqual(json.loads(raw.decode("utf-8-sig"))["token"], self.token)

    def test_missing_or_wrong_token_follows_the_mode(self):
        _, doc = get("/api/data")
        _, h0 = get("/api/health")
        cases = {
            "no token": NO_TOKEN,
            "wrong token": bearer("x" * 43),
            "token with another scheme": {"Authorization": f"Basic {self.token}"},
            "token without scheme": {"Authorization": self.token},
            "empty bearer": {"Authorization": "Bearer "},
        }
        for label, headers in cases.items():
            for method, path, body in (("GET", "/api/data", None), ("POST", "/api/data", doc),
                                       ("GET", "/api/settings", None), ("GET", "/api/export", None)):
                status, _, payload = call(BASE, method, path, headers, body)
                what = f"{label}: {method} {path} in {self.mode}"
                if self.mode == "required":
                    self.assertEqual((status, payload), (401, UNAUTHORIZED), what)
                else:
                    self.assertEqual(status, 200, what)
        if self.mode == "required":
            _, h1 = get("/api/health")
            self.assertEqual(h1["revision"], h0["revision"], "a refused POST must not save")
        root = os.environ.get("PROMPT_STUDIO_TEST_ROOT")
        if self.mode == "warn" and root and TARGET == "desktop":
            # The desktop app logs to <data root>/data/ui.log; serve.py to its console (AuthModeTests).
            log = (Path(root) / "data" / "ui.log").read_text("utf-8", errors="replace")
            self.assertIn(f"{AUTH_WARN} missing token POST /api/data", log)
            self.assertIn(f"{AUTH_WARN} wrong token GET /api/data", log)
            self.assertNotIn(self.token, log)
        if self.mode == "required" and root and TARGET == "desktop":
            # Refusals are logged too, at most one line per 10 s, never with the token.
            log = (Path(root) / "data" / "ui.log").read_text("utf-8", errors="replace")
            self.assertIn(AUTH_DENIED, log)
            self.assertNotIn(self.token, log)

    def test_right_token_always_works(self):
        _, doc = get("/api/data")
        for value in (f"Bearer {self.token}", f"bearer {self.token}", f"BEARER   {self.token}  "):
            for method, path, body in (("GET", "/api/data", None), ("POST", "/api/data", doc)):
                status, _, payload = call(BASE, method, path, {"Authorization": value}, body)
                self.assertEqual(status, 200, f"{value!r} {method} {path}: {payload}")

    def test_ui_files_and_preflight_need_no_token(self):
        for path in ("/", "/index.html", "/app.js", "/i18n.js", "/styles.css"):
            status, _, _ = call(BASE, "GET", path, NO_TOKEN)
            self.assertEqual(status, 200, path)
        origin = f"http://127.0.0.1:{urlparse(BASE).port}"
        status, hdrs, _ = call(BASE, "OPTIONS", "/api/data", {"Origin": origin, "Authorization": ""})
        self.assertEqual(status, 204)
        self.assertIn("Authorization", hdrs.get("Access-Control-Allow-Headers") or "")

    def test_host_and_origin_are_checked_before_the_token(self):
        status, _, payload = call(BASE, "GET", "/api/data", {"Origin": "http://evil.example", "Authorization": ""})
        self.assertEqual((status, payload), (403, FORBIDDEN_ORIGIN))
        status, _, payload = call(BASE, "GET", "/api/data", {"Host": "evil.example", "Authorization": ""})
        self.assertEqual((status, payload), (403, FORBIDDEN_HOST))

    def test_the_app_origin_can_read_a_401(self):
        if self.mode != "required":
            self.skipTest("needs auth_mode required")
        origin = f"http://127.0.0.1:{urlparse(BASE).port}"
        status, hdrs, payload = call(BASE, "GET", "/api/data", {"Origin": origin, "Authorization": ""})
        self.assertEqual((status, payload), (401, UNAUTHORIZED))
        self.assertEqual(hdrs.get("Access-Control-Allow-Origin"), origin)


TEST_TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv"


def local_config_bytes(root: Path) -> bytes:
    return (root / harness.LOCAL_CONFIG).read_bytes()


@serve_only
class TokenFileTests(unittest.TestCase):
    """serve.py creates <its folder>/config.local.json on first start and never replaces a token."""

    def start(self, local_config=None) -> harness.ServeInstance:
        inst = harness.ServeInstance(local_config=local_config)
        self.addCleanup(inst.cleanup)
        return inst.start()

    def test_missing_file_gets_a_new_token_that_survives_restarts(self):
        inst = self.start()
        raw = local_config_bytes(inst.root)
        self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), "written without BOM")
        cfg = json.loads(raw.decode("utf-8"))
        self.assertEqual(set(cfg), {"token"})
        self.assertRegex(cfg["token"], NEW_TOKEN)
        self.assertEqual(harness.page_token(inst.base), cfg["token"])
        self.assertEqual(harness.get_json(inst.base, "/api/health")[1]["auth_mode"], "required",
                         "a new file has no auth_mode: the default is required")
        inst.stop()
        inst.port = harness.free_port()
        inst.base = f"http://127.0.0.1:{inst.port}"
        inst.start()
        self.assertEqual(local_config_bytes(inst.root), raw)
        self.assertEqual(harness.page_token(inst.base), cfg["token"])
        self.assertEqual([p.name for p in inst.root.glob("config.local.json?*")], [], "no temp files left")

    def test_existing_token_is_kept_and_the_file_untouched(self):
        original = ('{\n  "note": "keep me",\n  "token": "' + TEST_TOKEN + '",\n  "auth_mode": "off"\n}\n').encode()
        inst = self.start(original)
        self.assertEqual(local_config_bytes(inst.root), original)
        self.assertEqual(harness.page_token(inst.base), TEST_TOKEN)

    def test_short_existing_token_is_still_kept(self):
        inst = self.start({"token": "short"})
        self.assertEqual(json.loads(local_config_bytes(inst.root))["token"], "short")
        self.assertEqual(harness.page_token(inst.base), "short")

    def test_file_with_a_bom_is_read(self):
        original = b"\xef\xbb\xbf" + json.dumps({"token": TEST_TOKEN, "auth_mode": "warn"}).encode()
        inst = self.start(original)
        self.assertEqual(local_config_bytes(inst.root), original)
        self.assertEqual(harness.page_token(inst.base), TEST_TOKEN)
        self.assertEqual(harness.get_json(inst.base, "/api/health")[1]["auth_mode"], "warn")

    def test_missing_or_unusable_token_is_added_and_other_fields_kept(self):
        for start_with in ({"note": "keep me", "auth_mode": "warn", "nested": {"a": [1, "二"]}},
                           {"note": "keep me", "token": ""},
                           {"note": "keep me", "token": 12345}):
            inst = self.start(start_with)
            raw = local_config_bytes(inst.root)
            self.assertFalse(raw.startswith(b"\xef\xbb\xbf"), start_with)
            cfg = json.loads(raw.decode("utf-8"))
            self.assertRegex(cfg.pop("token"), NEW_TOKEN, start_with)
            expected = {k: v for k, v in start_with.items() if k != "token"}
            self.assertEqual(cfg, expected, start_with)
            self.assertEqual(list(cfg), list(expected), f"{start_with}: key order kept")

    def test_broken_file_stops_the_start_and_is_left_alone(self):
        for broken in (b'{"token": "abc", oops', b'["not", "an", "object"]'):
            inst = harness.ServeInstance(local_config=broken)
            self.addCleanup(inst.cleanup)
            with self.assertRaises(RuntimeError, msg=broken):
                inst.start(timeout=10)
            self.assertEqual(local_config_bytes(inst.root), broken)
            inst.stop()
            self.assertIn("config.local.json", inst.log_path.read_text("utf-8", errors="replace"), broken)


@serve_only
class AuthModeTests(unittest.TestCase):
    """auth_mode in config.local.json: required (default, 401), warn (log and allow), off (way out)."""

    def start(self, **cfg) -> harness.ServeInstance:
        inst = harness.ServeInstance(local_config={"token": TEST_TOKEN, **cfg})
        self.addCleanup(inst.cleanup)
        return inst.start()

    def mode(self, inst) -> str:
        return harness.get_json(inst.base, "/api/health")[1]["auth_mode"]

    def run_cases(self, inst):
        """Status of GET and POST /api/data with no, a wrong and the right token."""
        _, _, doc = call(inst.base, "GET", "/api/data", bearer(TEST_TOKEN))
        out = {}
        for label, headers in (("none", NO_TOKEN), ("wrong", bearer("nope-" + "y" * 40)), ("right", bearer(TEST_TOKEN))):
            for method, body in (("GET", None), ("POST", doc)):
                out[f"{label} {method}"] = call(inst.base, method, "/api/data", headers, body)[0]
        return out

    def test_required_is_the_default(self):
        inst = self.start()
        self.assertEqual(self.mode(inst), "required")
        self.assertEqual(self.run_cases(inst), {"none GET": 401, "none POST": 401, "wrong GET": 401,
                                                "wrong POST": 401, "right GET": 200, "right POST": 200})
        self.assertEqual(harness.page_token(inst.base), TEST_TOKEN, "the page still gets the token")
        log = inst.log_path.read_text("utf-8")
        self.assertIn("auth_mode=required", log)
        self.assertIn('"auth_mode": "off"', log, "the start-up message names the way out")

    def test_off_is_the_way_out_and_checks_nothing(self):
        inst = self.start(auth_mode="off")
        self.assertEqual(self.mode(inst), "off")
        self.assertEqual(set(self.run_cases(inst).values()), {200})
        log = inst.log_path.read_text("utf-8")
        self.assertNotIn(AUTH_WARN, log)
        self.assertNotIn(AUTH_DENIED, log)

    def test_warn_allows_and_logs_without_the_token(self):
        inst = self.start(auth_mode="warn")
        self.assertEqual(self.mode(inst), "warn")
        self.assertEqual(set(self.run_cases(inst).values()), {200})
        call(inst.base, "GET", "/api/health", NO_TOKEN)
        log = inst.log_path.read_text("utf-8")
        warns = [line for line in log.splitlines() if AUTH_WARN in line]
        self.assertEqual(len(warns), 4, log)
        self.assertEqual(sum("missing token GET /api/data" in w for w in warns), 1, log)
        self.assertEqual(sum("missing token POST /api/data" in w for w in warns), 1, log)
        self.assertEqual(sum("wrong token GET /api/data" in w for w in warns), 1, log)
        self.assertEqual(sum("wrong token POST /api/data" in w for w in warns), 1, log)
        self.assertNotIn(TEST_TOKEN, log)
        self.assertNotIn("nope-", log)

    def test_required_refuses_missing_and_wrong_tokens(self):
        inst = self.start(auth_mode="required")
        self.assertEqual(self.mode(inst), "required")
        _, h0 = harness.get_json(inst.base, "/api/health")
        cases = self.run_cases(inst)
        self.assertEqual(cases, {"none GET": 401, "none POST": 401, "wrong GET": 401, "wrong POST": 401,
                                 "right GET": 200, "right POST": 200})
        _, h1 = harness.get_json(inst.base, "/api/health")
        self.assertEqual(h1["revision"], h0["revision"] + 1, "only the POST with the right token saved")
        status, _, payload = call(inst.base, "PUT", "/api/dictionary", NO_TOKEN, {"x": 1})
        self.assertEqual((status, payload), (401, UNAUTHORIZED))
        status, _, payload = call(inst.base, "GET", "/api/nope", NO_TOKEN)
        self.assertEqual((status, payload), (401, UNAUTHORIZED), "unknown API paths need the token too")
        status, _, _ = call(inst.base, "GET", "/", NO_TOKEN)
        self.assertEqual(status, 200)
        self.assertEqual(harness.page_token(inst.base), TEST_TOKEN)
        log = inst.log_path.read_text("utf-8")
        self.assertIn(f"{AUTH_DENIED} missing token GET /api/data", log)
        self.assertIn(f"{AUTH_DENIED} wrong token POST /api/data", log)
        self.assertNotIn(TEST_TOKEN, log)
        self.assertNotIn("nope-", log)

    def test_mode_is_read_case_insensitively(self):
        for value, expected in (("Required", "required"), (" WARN ", "warn"), ("OFF", "off")):
            self.assertEqual(self.mode(self.start(auth_mode=value)), expected, value)

    def test_unknown_mode_fails_closed(self):
        for value in ("requried", "", "on", True, 1):
            inst = self.start(auth_mode=value)
            self.assertEqual(self.mode(inst), "required", value)
            self.assertEqual(call(inst.base, "GET", "/api/data", NO_TOKEN)[0], 401, value)

    def test_mode_change_takes_effect_after_a_restart(self):
        inst = self.start(auth_mode="off")
        (inst.root / harness.LOCAL_CONFIG).write_text(
            json.dumps({"token": TEST_TOKEN, "auth_mode": "required"}), encoding="utf-8")
        self.assertEqual(self.mode(inst), "off")
        inst.stop()
        inst.port = harness.free_port()
        inst.base = f"http://127.0.0.1:{inst.port}"
        inst.start()
        self.assertEqual(self.mode(inst), "required")


if __name__ == "__main__":
    unittest.main()
