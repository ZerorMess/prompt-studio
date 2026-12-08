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
import json
import os
import sys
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
            _, doc = harness.get_json(inst.base, "/api/data")
            harness.post_json(inst.base, "/api/data", doc)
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
    def test_options_any_path_is_204_with_cors(self):
        for path in ("/api/data", "/api/dictionary", "/no/such/path"):
            status, headers, raw = harness.request(BASE, "OPTIONS", path)
            self.assertEqual(status, 204, path)
            self.assertEqual(raw, b"", path)
            self.assertEqual(headers.get("Access-Control-Allow-Origin"), "*", path)
            self.assertEqual(headers.get("Access-Control-Allow-Methods"), "GET, POST, PUT, OPTIONS", path)
            self.assertEqual(headers.get("Access-Control-Allow-Headers"), "Content-Type", path)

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
                self.assertEqual(raw, (harness.REPO / rel).read_bytes(), path)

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


if __name__ == "__main__":
    unittest.main()
