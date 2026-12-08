#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# Prompt Studio UI test: the page keeps working when the local API requires a token, and says so
# clearly when the server refuses it. MIT License (see LICENSE).
# Run through tests/run_local.py, or: python tests/ui/uitest_auth_required.py --base http://127.0.0.1:<test port>
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import harness  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

args = harness.ui_args("auth_mode required")
BASE = args.base
errs = []
res = {}
api_status = []  # (status, method, path) of every /api/ response the page got


def health():
    """/api/health, sent without a token: it never needs one."""
    _, _, raw = harness.request(BASE, "GET", "/api/health", headers={"Authorization": ""})
    return json.loads(raw.decode("utf-8"))


res["auth_mode"] = health().get("auth_mode")
if res["auth_mode"] != "required":
    errs.append(f"server runs auth_mode {res['auth_mode']!r}; this test needs required")


def on_response(r):
    path = r.url.split("://", 1)[-1].split("/", 1)[-1]
    if path.startswith("api/"):
        api_status.append((r.status, r.request.method, "/" + path.split("?", 1)[0]))


with sync_playwright() as p:
    b = harness.launch_browser(p)
    page = b.new_page(locale="en-US")
    page.on("pageerror", lambda e: errs.append(str(e)))
    page.on("response", on_response)
    harness.open_app(page, BASE + "/?lang=en")

    # 1. Normal use: load, save and export all carry the page's token.
    rev0 = health()["revision"]
    saved = page.evaluate("""async () => {
      state.data.meta = state.data.meta || {};
      state.data.meta.x_uitest_auth = "saved with the page token";
      await saveNow();
      return { saveState: state.saveState, status: document.getElementById('status').textContent };
    }""")
    res["save"] = saved
    if saved["saveState"] != "saved":
        errs.append(f"save with the page token failed: {saved}")
    if health()["revision"] != rev0 + 1:
        errs.append("save did not reach the server")
    exported = page.evaluate("""async () => (await apiFetch('/api/export')).status""")
    res["export_status"] = exported
    if exported != 200:
        errs.append(f"export answered {exported}")
    refused = [s for s in api_status if s[0] == 401]
    res["refused_in_normal_use"] = refused
    if refused:
        errs.append(f"the page got 401 in normal use: {refused}")
    if not any(s[1:] == ("POST", "/api/dictionary") and s[0] == 200 for s in api_status):
        errs.append(f"no successful POST /api/dictionary seen: {api_status}")

    # 2. A page left open with a stale token (e.g. the token was changed and the app restarted):
    #    the save fails with a message that says what happened, and nothing is written.
    rev1 = health()["revision"]
    stale = page.evaluate("""async () => {
      document.querySelector('meta[name="ps-token"]').setAttribute('content', 'stale-token');
      state.data.meta.x_uitest_auth = "must not be saved";
      await saveNow();
      const el = document.getElementById('status');
      return { saveState: state.saveState, cls: el.className, status: el.textContent,
               expected: tr("status.saveFailed", { msg: tr("err.unauthorized") }) };
    }""")
    res["stale_save"] = stale
    if stale["saveState"] != "error" or "err" not in stale["cls"].split():
        errs.append(f"stale token: save not reported as failed: {stale}")
    if stale["status"] != stale["expected"] or "401" not in stale["status"]:
        errs.append(f"stale token: unclear message {stale['status']!r}")
    if health()["revision"] != rev1:
        errs.append("a refused save changed the dictionary")

    # 3. Reloading picks up the server's token again.
    harness.open_app(page)
    again = page.evaluate("""async () => {
      state.data.meta.x_uitest_auth = "saved after reload";
      await saveNow();
      return state.saveState;
    }""")
    res["after_reload"] = again
    if again != "saved":
        errs.append(f"save after reload: {again}")

    page.screenshot(path=str(args.shots / "auth_required.png"))
    b.close()

print(json.dumps({"res": res, "errs": errs}, ensure_ascii=False, indent=2))
if errs:
    raise SystemExit(1)
print("ALL OK")
