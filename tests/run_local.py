#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio local test runner. MIT License (see LICENSE).
#
#   python tests/run_local.py                 API tests + UI tests against throwaway serve.py instances
#   python tests/run_local.py --api-only      skip the browser tests
#   python tests/run_local.py --base http://127.0.0.1:8767 --target desktop
#                                             API tests against a server you started yourself (TEST data only)
#
# Local only: not meant for CI. See tests/README.md.
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import harness  # noqa: E402

UI_TESTS = (
    "uitest_clear_all.py",
    "uitest_tpl_append.py",
    "uitest_builder_scroll.py",
    "uitest_sequencer.py",
    "uitest_auth_required.py",
)


def run_api(base: str | None, target: str | None) -> bool:
    env = dict(os.environ, PYTHONIOENCODING="utf-8")
    env.pop("PROMPT_STUDIO_TEST_BASE", None)
    env.pop("PROMPT_STUDIO_TEST_TARGET", None)
    if base:
        env["PROMPT_STUDIO_TEST_BASE"] = base
        env["PROMPT_STUDIO_TEST_TARGET"] = target or "desktop"
    print(f"== API tests against {base or 'a temporary serve.py'}", flush=True)
    proc = subprocess.run([sys.executable, "-m", "unittest", "-v", "test_api"], cwd=str(HERE), env=env, timeout=600)
    return proc.returncode == 0


def run_ui(shots: Path) -> dict[str, str]:
    results: dict[str, str] = {}
    try:
        import playwright  # noqa: F401
    except ImportError:
        print("== UI tests: FAIL - Playwright is not installed. Run: python -m pip install --user playwright")
        print("   (A system Chrome or Edge is used; do not run `playwright install`.)")
        return {name: "FAIL (playwright missing)" for name in UI_TESTS}
    browser = harness.find_browser()
    print(f"== UI tests with {browser}", flush=True)
    for name in UI_TESTS:
        # A fresh server and sample dictionary per script: some scripts save data.
        # No auth_mode in config.local.json: the default, required. The page must still work.
        with harness.ServeInstance() as inst:
            started = time.time()
            mode = harness.request(inst.base, "GET", "/api/health")
            mode = json.loads(mode[2].decode("utf-8")).get("auth_mode")
            print(f"-- {name} ({inst.base}, auth_mode={mode})", flush=True)
            if mode != "required":
                results[name] = f"FAIL (auth_mode {mode!r}, expected the default 'required')"
                print(f"-- {name}: {results[name]}", flush=True)
                continue
            try:
                proc = subprocess.run(
                    [sys.executable, str(HERE / "ui" / name), "--base", inst.base, "--shots", str(shots)],
                    env=dict(os.environ, PYTHONIOENCODING="utf-8"),
                    timeout=300,
                )
                results[name] = "PASS" if proc.returncode == 0 else f"FAIL (exit {proc.returncode})"
            except subprocess.TimeoutExpired:
                results[name] = "FAIL (timeout 300s)"
            print(f"-- {name}: {results[name]} in {time.time() - started:.1f}s", flush=True)
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description="Run Prompt Studio's local tests.")
    ap.add_argument("--base", help="run the API tests against this server instead of a temporary serve.py")
    ap.add_argument("--target", choices=("serve", "desktop"), help="what --base is (default: desktop)")
    ap.add_argument("--api-only", action="store_true", help="skip the UI tests")
    ap.add_argument("--ui-only", action="store_true", help="skip the API tests")
    ap.add_argument("--shots", help="folder for UI screenshots (default: a temp folder)")
    args = ap.parse_args()
    base = args.base.rstrip("/") if args.base else None

    ok = True
    if not args.ui_only:
        api_ok = run_api(base, args.target)
        print(f"== API tests: {'PASS' if api_ok else 'FAIL'}", flush=True)
        ok &= api_ok
    ui: dict[str, str] = {}
    if not args.api_only:
        if base:
            print("== UI tests skipped: they start their own serve.py instances (drop --base to run them).")
        else:
            shots = Path(args.shots) if args.shots else Path(tempfile.mkdtemp(prefix="prompt-studio-shots-"))
            shots.mkdir(parents=True, exist_ok=True)
            ui = run_ui(shots)
            print(f"== Screenshots: {shots}")
            ok &= all(v == "PASS" for v in ui.values())

    print("\n== Summary")
    if not args.ui_only:
        print(f"   API: {'PASS' if api_ok else 'FAIL'}")
    for name, result in ui.items():
        print(f"   {name}: {result}")
    print("== RESULT:", "ALL PASS" if ok else "FAILED")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
