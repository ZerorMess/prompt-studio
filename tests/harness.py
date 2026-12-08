# -*- coding: utf-8 -*-
# Prompt Studio local test helpers. MIT License (see LICENSE).
#
# Starts serve.py from a throwaway copy of the app (UI files + the sample dictionary)
# so tests never read or write the repository's data/dictionary.json.
from __future__ import annotations

import html
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
APP_FILES = (
    "serve.py",
    "index.html",
    "app.js",
    "i18n.js",
    "styles.css",
    "desktop/src-tauri/icons/icon.png",
    "data/dictionary.sample.json",
)
# 8765 is Prompt Studio's default port and 8766 belongs to a sibling tool: never use them in tests.
RESERVED_PORTS = {8765, 8766}
LOCAL_CONFIG = "config.local.json"
# Sent as "Authorization: Bearer <TOKEN>" by request() unless the caller passes its own
# Authorization header (an empty value sends none). Set from the page under test, so the
# suites also pass against a server with auth_mode "required".
TOKEN: str | None = None
_TOKEN_META = re.compile(r'<meta name="ps-token" content="([^"]*)"')


def page_token(base: str) -> str | None:
    """The token the server put into the page it serves (None if the page has no token meta)."""
    status, _, raw = request(base, "GET", "/", headers={"Authorization": ""})
    if status != 200:
        raise RuntimeError(f"GET / answered {status}")
    m = _TOKEN_META.search(raw.decode("utf-8"))
    return html.unescape(m.group(1)) if m else None


def free_port() -> int:
    while True:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        if port not in RESERVED_PORTS:
            return port


def make_root(parent: str | Path | None = None) -> Path:
    """Copy the app files into a fresh temporary folder and return it."""
    root = Path(tempfile.mkdtemp(prefix="prompt-studio-test-", dir=parent))
    for rel in APP_FILES:
        src = REPO / rel
        dest = root / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest)
    return root


def request(base: str, method: str, path: str, body=None, headers=None, timeout: float = 15, retries: int = 1):
    """Returns (status, headers, raw bytes). HTTP errors are returned, not raised.

    GET/HEAD/OPTIONS are retried once on a timeout or reset: local HTTP on some Windows
    machines occasionally stalls, and a single stall should not turn a test red.
    """
    data = None
    hdrs = dict(headers or {})
    auth = next((k for k in hdrs if k.lower() == "authorization"), None)
    if auth is None and TOKEN:
        hdrs["Authorization"] = f"Bearer {TOKEN}"
    elif auth is not None and hdrs[auth] == "":
        del hdrs[auth]
    if body is not None:
        data = body if isinstance(body, bytes) else json.dumps(body, ensure_ascii=False).encode("utf-8")
        hdrs.setdefault("Content-Type", "application/json; charset=utf-8")
    attempts = 1 + (retries if method in ("GET", "HEAD", "OPTIONS") else 0)
    last: Exception | None = None
    for _ in range(attempts):
        req = urllib.request.Request(base + path, data=data, method=method, headers=hdrs)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.status, r.headers, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers, e.read()
        except (TimeoutError, ConnectionResetError, urllib.error.URLError) as e:
            last = e
            time.sleep(0.3)
    raise last  # type: ignore[misc]


def get_json(base: str, path: str):
    status, _, raw = request(base, "GET", path)
    return status, json.loads(raw.decode("utf-8"))


def post_json(base: str, path: str, doc, method: str = "POST"):
    status, _, raw = request(base, method, path, doc, timeout=30)
    return status, json.loads(raw.decode("utf-8"))


class ServeInstance:
    """serve.py running from a temporary copy of the app on a free port.

    `local_config`, if given, is written to <root>/config.local.json before the first start
    (a dict as JSON, or str/bytes as they are).
    """

    def __init__(self, root: Path | None = None, local_config=None):
        self.root = root or make_root()
        if local_config is not None:
            if isinstance(local_config, dict):
                local_config = json.dumps(local_config, indent=2) + "\n"
            if isinstance(local_config, str):
                local_config = local_config.encode("utf-8")
            (self.root / LOCAL_CONFIG).write_bytes(local_config)
        self.port = free_port()
        self.base = f"http://127.0.0.1:{self.port}"
        self.log_path = self.root / "serve.log"
        self.proc: subprocess.Popen | None = None

    def start(self, timeout: float = 15) -> "ServeInstance":
        env = dict(os.environ, PYTHONIOENCODING="utf-8")
        env.pop("PROMPT_STUDIO_PORT", None)
        self._log = open(self.log_path, "ab")
        self.proc = subprocess.Popen(
            [sys.executable, str(self.root / "serve.py"), "--port", str(self.port)],
            cwd=str(self.root),
            stdout=self._log,
            stderr=subprocess.STDOUT,
            env=env,
        )
        deadline = time.time() + timeout
        while time.time() < deadline:
            if self.proc.poll() is not None:
                raise RuntimeError(f"serve.py exited early; see {self.log_path}")
            try:
                status, _, _ = request(self.base, "GET", "/api/health", timeout=2, retries=0)
                if status == 200:
                    return self
            except Exception:
                pass
            time.sleep(0.2)
        self.stop()
        raise RuntimeError(f"serve.py did not answer on {self.base} within {timeout}s")

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(self.proc.pid), "/T", "/F"],
                               capture_output=True)
            else:
                self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
        if getattr(self, "_log", None):
            self._log.close()
            self._log = None

    def cleanup(self) -> None:
        self.stop()
        shutil.rmtree(self.root, ignore_errors=True)

    def __enter__(self):
        return self.start()

    def __exit__(self, *exc):
        self.cleanup()


def ui_args(description: str):
    """Common command line for the UI scripts: --base URL (required) and --shots folder."""
    import argparse

    ap = argparse.ArgumentParser(description=description)
    ap.add_argument("--base", required=True, help="server URL, e.g. http://127.0.0.1:8976 (a TEST instance)")
    ap.add_argument("--shots", default=None, help="folder for screenshots (default: a temp folder)")
    args = ap.parse_args()
    args.base = args.base.rstrip("/")
    global TOKEN
    TOKEN = page_token(args.base)
    args.shots = Path(args.shots) if args.shots else Path(tempfile.mkdtemp(prefix="prompt-studio-shots-"))
    args.shots.mkdir(parents=True, exist_ok=True)
    return args


def launch_browser(playwright):
    """Headless system Chrome/Edge through Playwright (no browser download)."""
    return playwright.chromium.launch(executable_path=find_browser(), headless=True)


APP_READY = "typeof state !== 'undefined' && document.querySelectorAll('#tpl-select option').length > 1"


def open_app(page, url: str | None = None, attempts: int = 5) -> None:
    """Load (or, with url=None, reload) the app and wait until the dictionary is shown.

    Retried because local HTTP on some Windows machines occasionally stalls a transfer
    (a stalled app.js means the page never starts); a single stall is not a UI bug.
    """
    last: Exception | None = None
    for _ in range(attempts):
        try:
            if url is None:
                page.reload(wait_until="load", timeout=15000)
            else:
                page.goto(url, wait_until="load", timeout=15000)
            page.wait_for_function(APP_READY, timeout=15000)
            page.wait_for_load_state("networkidle", timeout=15000)
            return
        except Exception as e:  # playwright TimeoutError
            last = e
            print(f"   page load stalled, retrying: {str(e).splitlines()[0]}", flush=True)
    raise last  # type: ignore[misc]


def find_browser() -> str:
    """Path of a system Chrome or Edge. PROMPT_STUDIO_BROWSER overrides the search."""
    override = os.environ.get("PROMPT_STUDIO_BROWSER")
    if override:
        if Path(override).is_file():
            return override
        raise SystemExit(f"PROMPT_STUDIO_BROWSER points to a missing file: {override}")
    candidates: list[Path] = []
    if os.name == "nt":
        for var in ("ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"):
            base = os.environ.get(var)
            if base:
                candidates.append(Path(base) / "Google" / "Chrome" / "Application" / "chrome.exe")
                candidates.append(Path(base) / "Microsoft" / "Edge" / "Application" / "msedge.exe")
    else:
        for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"):
            found = shutil.which(name)
            if found:
                candidates.append(Path(found))
        candidates.append(Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"))
    for c in candidates:
        if c.is_file():
            return str(c)
    raise SystemExit(
        "No system Chrome or Edge found. Install one, or set PROMPT_STUDIO_BROWSER to its executable. "
        "(These tests do not download browsers.)"
    )
