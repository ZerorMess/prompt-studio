#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Prompt Studio local server (Python standard library only).

Binds to http://127.0.0.1:8765 by default (override with --port or PROMPT_STUDIO_PORT).
- Serves only the UI files the desktop app embeds (everything else is a JSON 404)
- Answers like the desktop app's local API (desktop/src-tauri/src/http_api.rs is the reference)
- Refuses requests not addressed to 127.0.0.1/localhost on its port, and requests from other
  web pages (see check_access); local scripts that send no Origin work as before
- Keeps a local API token in config.local.json next to this file (created on first start) and
  checks "Authorization: Bearer <token>" according to its auth_mode (see check_token)
- Reads and writes data/dictionary.json; falls back to data/dictionary.sample.json if needed
- Before each write, copies the previous file to data/_old/dictionary_YYYYMMDD_HHMMSS.json
- Does not filter entry or category text
- Never hard-deletes: omitted ids are kept with archived=true
"""
from __future__ import annotations

import hmac
import html
import json
import os
import re
import secrets
import shutil
import sys
import tempfile
import threading
import time
import uuid
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

# A console that cannot show Chinese (cp932, cp437, ...) prints "?" instead of
# raising UnicodeEncodeError from a startup message or a log line.
for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(line_buffering=True, errors="replace")
    except Exception:
        pass

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
DATA_FILE = DATA / "dictionary.json"
SAMPLE_FILE = DATA / "dictionary.sample.json"
OLD_DIR = DATA / "_old"
HOST = "127.0.0.1"
DEFAULT_PORT = 8765

# The only files served over HTTP: the same set the desktop app embeds in its exe.
# Matched against the raw request path, so encoded or dotted variants never reach the disk.
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/i18n.js": ("i18n.js", "text/javascript; charset=utf-8"),
    "/styles.css": ("styles.css", "text/css; charset=utf-8"),
    "/desktop/src-tauri/icons/icon.png": ("desktop/src-tauri/icons/icon.png", "image/png"),
}

# Sent, with Access-Control-Allow-Origin, only to the app's own origin. Same as the desktop app.
CORS_HEADERS = (
    ("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS"),
    ("Access-Control-Allow-Headers", "Content-Type, Authorization"),
)

# Local API token. Same file, format and rules as the desktop app (desktop/src-tauri/src/auth.rs).
LOCAL_CONFIG = ROOT / "config.local.json"
AUTH_MODES = ("off", "warn", "required")
# index.html carries this empty tag; the page sent to the browser has the token in it.
TOKEN_META = '<meta name="ps-token" content="" />'
# Read once at start (main); changing config.local.json takes effect on the next start.
AUTH_TOKEN = ""
AUTH_MODE = "off"


class LocalConfigError(Exception):
    pass


def read_local_config(path: Path) -> dict | None:
    """config.local.json as a dict, None if it does not exist. A BOM is accepted (PowerShell adds one)."""
    try:
        raw = path.read_bytes()
    except FileNotFoundError:
        return None
    try:
        data = json.loads(raw.decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LocalConfigError(f"{path} is not valid UTF-8 JSON ({exc}); fix it or move it away") from None
    if not isinstance(data, dict):
        raise LocalConfigError(f"{path} must be a JSON object; fix it or move it away")
    return data


def _write_new_file(path: Path, data: dict, replace: bool) -> bool:
    """Writes data as UTF-8 JSON without BOM through a temp file in the same folder.

    replace=False creates the file only if it is absent (os.rename refuses an existing target
    on Windows; os.link does elsewhere), so two servers starting together keep one token.
    Returns False if the file already existed.
    """
    text = json.dumps(data, ensure_ascii=False, indent=2) + "\n"
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(text.encode("utf-8"))
            f.flush()
            os.fsync(f.fileno())
        if replace:
            os.replace(tmp, path)
        elif os.name == "nt":
            os.rename(tmp, path)
        else:
            try:
                os.link(tmp, path)
            except FileExistsError:
                raise
            except OSError:
                # No hard links on this file system: create directly (not atomic, still exclusive).
                with open(path, "xb") as f:
                    f.write(text.encode("utf-8"))
        return True
    except FileExistsError:
        return False
    finally:
        # The temp file holds the token; never leave it behind.
        try:
            os.unlink(tmp)
        except OSError:
            pass


def ensure_token(path: Path) -> dict:
    """The local config with a usable token: creates the file, or adds a token, when needed.

    An existing non-empty token is never replaced, and every other field is kept. A file that
    cannot be read as a JSON object is left alone and raises LocalConfigError.
    """
    data = read_local_config(path)
    if data is None:
        _write_new_file(path, {"token": secrets.token_urlsafe(32)}, replace=False)
        data = read_local_config(path) or {}
    if not _usable_token(data.get("token")):
        data["token"] = secrets.token_urlsafe(32)
        _write_new_file(path, data, replace=True)
        data = read_local_config(path) or {}
        if not _usable_token(data.get("token")):
            raise LocalConfigError(f"{path} still has no token after writing one")
    return data


def _usable_token(token) -> bool:
    return isinstance(token, str) and token != ""


def auth_mode_of(data: dict) -> str:
    """required (the default when absent), off or warn, case-insensitive.
    Any other value means required too: a mistyped security setting must not switch checks off.
    "off" is the way out for users whose scripts do not send the token yet."""
    if "auth_mode" not in data:
        return "required"
    value = data["auth_mode"]
    if isinstance(value, str) and value.strip(" \t").lower() in AUTH_MODES:
        return value.strip(" \t").lower()
    return "required"


def token_meta(token: str) -> str:
    return f'<meta name="ps-token" content="{html.escape(token, quote=True)}" />'


def check_token(mode: str, token: str, auth_values: list[str], method: str, path: str) -> str | None:
    """None if the request may go on; otherwise "missing" or "wrong" (the caller refuses it in
    required mode and logs it in warn mode). Same rules as the desktop app.

    Only /api/ paths need the token, except /api/health; the UI files must load without one,
    because the page gets the token from index.html. OPTIONS (CORS preflight) never carries
    Authorization, so it is exempt too; it changes nothing.
    """
    if mode == "off" or method == "OPTIONS" or not path.startswith("/api/") or path == "/api/health":
        return None
    values = [v.strip(" \t") for v in auth_values]
    if not values or values == [""]:
        return "missing"
    m = re.fullmatch(r"([^ \t]+)[ \t]+(.+)", values[0]) if len(values) == 1 else None
    if not m or m.group(1).lower() != "bearer":
        return "wrong"
    if not hmac.compare_digest(m.group(2).strip(" \t").encode("utf-8"), token.encode("utf-8")):
        return "wrong"
    return None


def check_access(hosts: list[str], origins: list[str], port: int) -> tuple[str | None, str | None]:
    """Who may use the server. Returns (error, origin to echo in CORS); same rules as the desktop app.

    - Exactly one Host, and it must be 127.0.0.1:<port> or localhost:<port> (case-insensitive),
      <port> being the port the server is bound to. Blocks DNS rebinding.
    - A request with Origin must come from http://127.0.0.1:<port> or http://localhost:<port>.
      Browsers always send Origin on cross-site requests, so other web pages are refused.
      "null" (sandboxed pages, file://) is refused too.
    - No Origin (local scripts, curl): allowed, and no CORS headers are sent.
    """
    local = (f"127.0.0.1:{port}", f"localhost:{port}")
    # Only spaces and tabs are trimmed (str.strip() would also drop NBSP and friends).
    hosts = [h.strip(" \t") for h in hosts]
    origins = [o.strip(" \t") for o in origins]
    if len(hosts) != 1 or hosts[0].lower() not in local:
        return "forbidden host", None
    if not origins:
        return None, None
    if len(origins) == 1 and origins[0].lower() in tuple("http://" + a for a in local):
        return None, origins[0]
    return "forbidden origin", None


def header_values(headers, name: str) -> list[str]:
    """All values of a header, matching names like the desktop app does ("Origin :" counts as Origin)."""
    return [v for k, v in headers.items() if k.strip(" \t").lower() == name]

# Like the desktop app: an in-process save counter that starts at 1 and goes up by one per save.
_revision = 1
_revision_lock = threading.Lock()


def current_revision() -> int:
    with _revision_lock:
        return _revision


def bump_revision() -> None:
    global _revision
    with _revision_lock:
        _revision += 1

COLLECTIONS = ("categories", "subcategories", "entries", "templates", "characters", "sequences")
PREFIX = {
    "categories": "cat_user",
    "subcategories": "sub_user",
    "entries": "e_user",
    "templates": "t_user",
    "characters": "c_user",
    "sequences": "seq_user",
}


def now_iso() -> str:
    return datetime.now().astimezone().strftime("%Y-%m-%dT%H:%M:%S%z")


def today() -> str:
    return datetime.now().astimezone().strftime("%Y-%m-%d")


def backup() -> Path | None:
    OLD_DIR.mkdir(parents=True, exist_ok=True)
    if not DATA_FILE.exists():
        return None
    ts = datetime.now().astimezone().strftime("%Y%m%d_%H%M%S")
    dest = OLD_DIR / f"dictionary_{ts}.json"
    n = 1
    while dest.exists():
        dest = OLD_DIR / f"dictionary_{ts}_{n}.json"
        n += 1
    shutil.copy2(DATA_FILE, dest)
    return dest


def resolve_port() -> int:
    args = sys.argv[1:]
    if "--port" in args:
        i = args.index("--port")
        if i + 1 >= len(args):
            raise SystemExit("請提供 --port 埠號")
        return int(args[i + 1])
    env = os.environ.get("PROMPT_STUDIO_PORT")
    if env:
        return int(env)
    return DEFAULT_PORT


def dictionary_path() -> Path:
    if DATA_FILE.exists():
        return DATA_FILE
    if SAMPLE_FILE.exists():
        return SAMPLE_FILE
    raise FileNotFoundError("找不到 data/dictionary.json 或 data/dictionary.sample.json")


def load_settings() -> dict:
    """Optional data/settings.json (title, subtitle, auto_update_check, language) for per-install branding."""
    path = DATA / "settings.json"
    out = {}
    try:
        raw = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(raw, dict):
            for k in ("title", "subtitle", "auto_update_check", "language"):
                if k in raw:
                    out[k] = raw[k]
    except Exception:
        pass
    return out


LANGUAGES = ("en", "ja", "zh-TW", "zh-CN", "ko")


def save_language(lang: str) -> dict:
    """Persist the UI language into data/settings.json, keeping every other key untouched."""
    if lang not in LANGUAGES:
        raise ValueError("unsupported language")
    path = DATA / "settings.json"
    obj = {}
    if path.exists():
        try:
            obj = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            obj = None
        if not isinstance(obj, dict):
            raise ValueError("settings.json is not a JSON object; refusing to overwrite it")
    obj["language"] = lang
    DATA.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(tmp, path)
    return load_settings()


def load() -> dict:
    with dictionary_path().open(encoding="utf-8") as f:
        return json.load(f)


def index_by_id(items: list) -> dict:
    return {item["id"]: item for item in items if isinstance(item, dict) and item.get("id")}


def ensure_id(item: dict, prefix: str) -> dict:
    if not item.get("id"):
        item["id"] = f"{prefix}_{uuid.uuid4().hex[:10]}"
    return item


def preserve_missing(old_items, new_items, prefix: str) -> list:
    """Never hard-delete: omitted ids are kept with archived=true."""
    old_map = index_by_id(old_items or [])
    new_list = []
    seen = set()
    for item in new_items or []:
        if not isinstance(item, dict):
            raise ValueError("陣列項目必須是物件")
        row = dict(item)
        ensure_id(row, prefix)
        seen.add(row["id"])
        new_list.append(row)
    for oid, old in old_map.items():
        if oid not in seen:
            kept = dict(old)
            kept["archived"] = True
            kept["updated"] = today()
            new_list.append(kept)
    return new_list


def normalize_document(incoming, old=None) -> dict:
    """Structural checks only. No content filtering on any text field."""
    if not isinstance(incoming, dict):
        raise ValueError("JSON 根層必須是物件")
    doc = dict(incoming)
    meta = dict(doc["meta"]) if isinstance(doc.get("meta"), dict) else {}
    meta["updated"] = now_iso()
    meta.setdefault("version", "1.0")
    doc["meta"] = meta
    old = old or {}
    # Sequencer data: a client that predates it (or a partial POST) may omit the key entirely.
    # Keep the stored sequences untouched in that case instead of archiving them.
    if "sequences" not in doc and isinstance(old.get("sequences"), list):
        doc["sequences"] = old["sequences"]
    for key in COLLECTIONS:
        items = doc.get(key, [])
        if items is None:
            items = []
        if not isinstance(items, list):
            raise ValueError(f"{key} 必須是陣列")
        doc[key] = preserve_missing(old.get(key, []), items, PREFIX[key])

    for cat in doc["categories"]:
        if "assistant_use" not in cat:
            cat["assistant_use"] = False if cat.get("source") == "user" else True
        cat.setdefault("archived", False)
        cat.setdefault("source", "user")
        cat.setdefault("name", "")
        cat.setdefault("notes", "")
    for item in doc["subcategories"] + doc["entries"] + doc["templates"] + doc["characters"] + doc["sequences"]:
        item.setdefault("archived", False)
        item.setdefault("source", "user")
    # Library fields (all optional): group (str), favorite (bool), created (date / ISO time), order (number).
    # Do not invent `order` here: a missing value means “unranked” and Custom sort lists those first.
    # Stamp `created` once: keep the stored value, else the old `updated`, else now for brand-new ids.
    for key in ("templates", "characters", "sequences"):
        old_map = index_by_id(old.get(key, []))
        for item in doc[key]:
            if item.get("created"):
                continue
            prev = old_map.get(item.get("id"))
            if prev is not None:
                stamp = prev.get("created") or prev.get("updated") or item.get("updated")
            elif old:
                stamp = now_iso()
            else:
                stamp = item.get("updated")
            item["created"] = stamp or today()
    for seq in doc["sequences"]:
        seq.setdefault("name", "")
        if not isinstance(seq.get("items"), list):
            seq["items"] = []
    for ch in doc["characters"]:
        if ch.get("age") in (None, ""):
            ch["age"] = 19
        ch.setdefault("traits", [])
        ch.setdefault("lora_trigger", "")
        ch.setdefault("name", "")
        ch.setdefault("notes", "")
    return doc


def atomic_write(doc: dict) -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    fd, tmp = tempfile.mkstemp(dir=str(DATA), prefix=".dictionary.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, DATA_FILE)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


class Handler(BaseHTTPRequestHandler):
    _cors_origin: str | None = None

    def parse_request(self):
        """Runs check_access before any do_* method; a refused request gets a JSON 403 and nothing else."""
        self._cors_origin = None
        if not super().parse_request():
            return False
        if self.headers.defects:
            # A malformed header line (e.g. "Origin : x") ends the header block early, so
            # headers after it would go unchecked. Refuse instead of guessing.
            self.close_connection = True
            self._err(400, "bad request")
            return False
        error, origin = check_access(
            header_values(self.headers, "host"),
            header_values(self.headers, "origin"),
            self.server.server_address[1],
        )
        if not error and urlparse(self.path).netloc:
            # Absolute-form target ("GET http://host/path"): the desktop app answers 404, so do we.
            self._err(404, "not found")
            return False
        if error:
            self._refuse(403, error)
            return False
        self._cors_origin = origin
        path = urlparse(self.path).path
        problem = check_token(AUTH_MODE, AUTH_TOKEN, header_values(self.headers, "authorization"),
                              self.command, path)
        if problem and AUTH_MODE == "warn":
            # Never the token itself: only what was wrong and which request.
            sys.stdout.write(f"[{self.log_date_time_string()}] auth warn: {problem} token {self.command} {path}\n")
            sys.stdout.flush()
        elif problem:
            sys.stdout.write(f"[{self.log_date_time_string()}] auth denied: {problem} token {self.command} {path}"
                             " (auth_mode=required)\n")
            sys.stdout.flush()
            self._refuse(401, "unauthorized")  # CORS headers stay, so the app's page can read it
            return False
        return True

    def _refuse(self, status, msg):
        self.close_connection = True
        # Read the body first: closing with unread bytes makes Windows reset the
        # connection, and the client would see a reset instead of the error.
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if 0 < length <= 20 * 1024 * 1024:
            self.rfile.read(length)
        self._err(status, msg)

    def end_headers(self):
        # Every response varies by Origin; only the app's own origin gets CORS headers.
        self.send_header("Vary", "Origin")
        if self._cors_origin:
            self.send_header("Access-Control-Allow-Origin", self._cors_origin)
            for name, value in CORS_HEADERS:
                self.send_header(name, value)
        super().end_headers()

    def log_message(self, fmt, *args):
        sys.stdout.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))
        sys.stdout.flush()

    def _json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _err(self, status, msg):
        self._json({"ok": False, "error": msg}, status)

    def send_error(self, code, message=None, explain=None):
        """JSON instead of the stock HTML error page. Unsupported methods (501) answer 404 like the desktop app."""
        if code in (404, 501):
            code, message = 404, "not found"
        body = json.dumps({"ok": False, "error": message or self.responses.get(code, ("error",))[0]},
                          ensure_ascii=False, indent=2).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        if self.command == "HEAD" or code < 200 or code in (204, 304):
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _static(self, path) -> bool:
        spec = STATIC_FILES.get(path)
        if spec is None:
            return False
        rel, ctype = spec
        try:
            body = (ROOT / rel).read_bytes()
        except OSError:
            return False
        if rel == "index.html":
            body = body.replace(TOKEN_META.encode("utf-8"), token_meta(AUTH_TOKEN).encode("utf-8"), 1)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
        return True

    def do_OPTIONS(self):
        # Any path; check_access has already refused foreign origins and end_headers adds CORS.
        self.send_response(204)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 20 * 1024 * 1024:
            raise ValueError("請求太大")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            raise ValueError("空的請求")
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        path = urlparse(self.path).path
        if path in ("/api/dictionary", "/api/data"):
            try:
                self._json(load())
            except Exception as exc:
                self._err(500, str(exc))
            return
        if path == "/api/export":
            try:
                body = json.dumps(load(), ensure_ascii=False, indent=2).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header(
                    "Content-Disposition",
                    'attachment; filename="dictionary_export.json"',
                )
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                self._err(500, str(exc))
            return
        if path == "/api/settings":
            self._json(load_settings())
            return
        if path == "/api/health":
            # `updated` lets the UI notice edits made by other tools (live reload).
            # entries / revision / port match the desktop app's health answer.
            try:
                rev = DATA_FILE.stat().st_mtime_ns if DATA_FILE.exists() else 0
            except OSError:
                rev = 0
            try:
                entries = load().get("entries")
                entries = len(entries) if isinstance(entries, list) else 0
            except Exception:
                entries = 0
            self._json(
                {
                    "ok": True,
                    "updated": str(rev),
                    "entries": entries,
                    "revision": current_revision(),
                    "port": self.server.server_address[1],
                    "auth_mode": AUTH_MODE,
                }
            )
            return
        if self._static(self.path.split("?", 1)[0]):
            return
        self._err(404, "not found")

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/settings":
            try:
                patch = self._read_json()
                lang = patch.get("language") if isinstance(patch, dict) else None
                if not isinstance(lang, str):
                    raise ValueError('only "language" can be saved')
                self._json({"ok": True, "settings": save_language(lang)})
            except ValueError as exc:
                self._err(400, str(exc))
            except Exception as exc:
                self._err(500, str(exc))
            return
        if path in ("/api/dictionary", "/api/data", "/api/import"):
            try:
                incoming = self._read_json()
            except Exception as exc:
                self._err(400, f"JSON 讀取失敗：{exc}")
                return
            try:
                old = load() if DATA_FILE.exists() else {}
                doc = normalize_document(incoming, old)
                backup_path = backup()
                atomic_write(doc)
                bump_revision()
                self._json(
                    {
                        "ok": True,
                        "updated": doc["meta"]["updated"],
                        "backup": backup_path.name if backup_path else None,
                        "counts": {k: len(doc.get(k, [])) for k in COLLECTIONS},
                    }
                )
            except ValueError as exc:
                self._err(400, str(exc))
            except Exception as exc:
                self._err(500, str(exc))
            return
        self._err(404, "not found")

    def do_PUT(self):
        self.do_POST()


# How long to wait for the client to close first. See LingeringServer.
LINGER_SECONDS = 1.0


class LingeringServer(ThreadingHTTPServer):
    """Lingering close, same as the desktop app.

    Some Windows machines run an HTTP-inspecting network filter (seen with an antivirus web
    shield) that also watches 127.0.0.1. When the server sends FIN right behind the last bytes of
    a response over ~64 KB, the filter sometimes drops the last partial block; the client then
    waits about 19 seconds and gets a connection reset. So after the response, wait (at most
    LINGER_SECONDS) for the client to close first, and only then close our side.

    The wait runs on the request's own thread. socketserver also calls shutdown_request on the
    accept thread when a request thread cannot start; that path closes at once, so the accept
    loop never waits.
    """

    def process_request_thread(self, request, client_address):
        try:
            self.finish_request(request, client_address)
        except Exception:
            self.handle_error(request, client_address)
        finally:
            self.linger(request)
            self.shutdown_request(request)

    @staticmethod
    def linger(request):
        deadline = time.monotonic() + LINGER_SECONDS
        try:
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                request.settimeout(left)
                if not request.recv(4096):
                    break
        except OSError:
            pass


def main():
    DATA.mkdir(parents=True, exist_ok=True)
    OLD_DIR.mkdir(parents=True, exist_ok=True)
    if not DATA_FILE.exists() and not SAMPLE_FILE.exists():
        print("找不到 data/dictionary.json 或 data/dictionary.sample.json", file=sys.stderr)
        sys.exit(1)
    global AUTH_TOKEN, AUTH_MODE
    try:
        local = ensure_token(LOCAL_CONFIG)
    except (LocalConfigError, OSError) as exc:
        print(f"無法使用 {LOCAL_CONFIG}：{exc}", file=sys.stderr)
        sys.exit(1)
    AUTH_TOKEN, AUTH_MODE = local["token"], auth_mode_of(local)
    port = resolve_port()
    source = dictionary_path()
    server = LingeringServer((HOST, port), Handler)
    print(flush=True)
    print("  提示詞工作室已啟動")
    print(f"  請用瀏覽器開啟  http://{HOST}:{port}")
    print(f"  讀取資料：{source}")
    if source == SAMPLE_FILE:
        print(f"  （尚未有 dictionary.json，目前使用範例詞庫；第一次儲存會寫入 {DATA_FILE}）")
    print(f"  本機 API 驗證：auth_mode={AUTH_MODE}（token 在 {LOCAL_CONFIG}）")
    if AUTH_MODE == "required":
        print('  腳本要帶 Authorization: Bearer <token>；暫時關掉驗證：在上面的檔案設 "auth_mode": "off" 再重開')
    print("  結束請按 Ctrl+C")
    print(flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已關閉。")
        server.shutdown()


if __name__ == "__main__":
    main()
