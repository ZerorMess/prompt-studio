# -*- coding: utf-8 -*-
# Tests for scripts/check_public.py. MIT License (see LICENSE).
from __future__ import annotations

import importlib.util
import subprocess
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
_spec = importlib.util.spec_from_file_location("check_public", REPO / "scripts" / "check_public.py")
check_public = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(check_public)


class LocalConfigTests(unittest.TestCase):
    """config.local.json holds the local API token: it must never be committed."""

    def test_tracked_local_config_is_refused_anywhere(self):
        for path in ("config.local.json", "data/config.local.json", "desktop/Config.Local.JSON",
                     "config.local.json.tmp", "config.local.json.lock"):
            problems = check_public.path_problems([path])
            self.assertTrue(any("config.local.json" in p for p in problems), f"{path}: {problems}")

    def test_ordinary_files_pass(self):
        self.assertEqual(check_public.path_problems(["README.md", "serve.py", "data/dictionary.sample.json",
                                                     "docs/local-config.md"]), [])

    def test_gitignore_covers_local_config(self):
        for path in ("config.local.json", "data/config.local.json", "config.local.json.tmp"):
            r = subprocess.run(["git", "check-ignore", "-q", "--no-index", path], cwd=REPO)
            self.assertEqual(r.returncode, 0, f"{path} is not ignored")


if __name__ == "__main__":
    unittest.main()
