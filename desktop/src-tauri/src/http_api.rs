use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::auth::{self, Verdict};
use crate::dictionary::{self, studio_root};

// UI is embedded in the exe so updates replace it; user data never lives next to the code.
const INDEX_HTML: &[u8] = include_bytes!("../../../index.html");
const APP_JS: &[u8] = include_bytes!("../../../app.js");
const I18N_JS: &[u8] = include_bytes!("../../../i18n.js");
const STYLES_CSS: &[u8] = include_bytes!("../../../styles.css");
const ICON_PNG: &[u8] = include_bytes!("../icons/icon.png");

pub static REVISION: AtomicU64 = AtomicU64::new(1);
static SELF_CHECK: Mutex<Option<Value>> = Mutex::new(None);

fn bump_revision() {
    REVISION.fetch_add(1, Ordering::SeqCst);
}

pub fn take_self_check() -> Option<Value> {
    SELF_CHECK.lock().ok().and_then(|mut g| g.take())
}

pub fn write_port_file(port: u16) -> Result<PathBuf, String> {
    let path = studio_root()?.join("data").join("port.txt");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = format!("{port}\nhttp://127.0.0.1:{port}/\n");
    std::fs::write(&path, body).map_err(|e| format!("無法寫入 port.txt: {e}"))?;
    Ok(path)
}

/// First port tried. Local helpers find the app here (or via data/port.txt).
pub const FIRST_PORT: u16 = 8765;
/// Last port tried when the earlier ones are taken.
pub const LAST_PORT: u16 = 8864;
/// Ports never used even when free: 8766 belongs to a sibling local tool.
pub const RESERVED_PORTS: &[u16] = &[8766];

/// Ports tried in order: FIRST_PORT..=LAST_PORT without RESERVED_PORTS.
fn candidate_ports() -> impl Iterator<Item = u16> {
    (FIRST_PORT..=LAST_PORT).filter(|p| !RESERVED_PORTS.contains(p))
}

/// Calls `try_bind` on each candidate port in order and returns the first success.
fn bind_first<T, E: std::fmt::Display>(
    mut try_bind: impl FnMut(u16) -> Result<T, E>,
) -> Result<(u16, T), String> {
    let mut last_err = "未知錯誤".to_string();
    for port in candidate_ports() {
        match try_bind(port) {
            Ok(bound) => return Ok((port, bound)),
            Err(e) => last_err = e.to_string(),
        }
    }
    Err(format!(
        "無法在 127.0.0.1:{FIRST_PORT}–{LAST_PORT}（略過 {RESERVED_PORTS:?}）綁定：{last_err}"
    ))
}

pub fn bind_listener() -> Result<TcpListener, String> {
    let (_, listener) = bind_first(|port| TcpListener::bind(("127.0.0.1", port)))?;
    let _ = listener.set_nonblocking(false);
    Ok(listener)
}

pub fn start_server() -> Result<u16, String> {
    let listener = bind_listener()?;
    let port = listener
        .local_addr()
        .map_err(|e| e.to_string())?
        .port();
    // Before port.txt, so a broken config.local.json never leaves it naming a dead port.
    crate::auth::init(&studio_root()?)?;
    write_port_file(port)?;
    // Ensure a revision exists from current file
    if let Ok(doc) = dictionary::load() {
        if let Some(updated) = doc.get("meta").and_then(|m| m.get("updated")).and_then(|v| v.as_str()) {
            let _ = updated;
        }
    }
    thread::spawn(move || {
        for conn in listener.incoming() {
            match conn {
                Ok(stream) => {
                    thread::spawn(move || serve_connection(stream));
                }
                Err(_) => thread::sleep(Duration::from_millis(20)),
            }
        }
    });
    Ok(port)
}

/// A script that keeps polling without the token must not grow ui.log without end, so refused
/// requests are logged at most once per this interval (never with the token itself).
const DENY_LOG_EVERY: Duration = Duration::from_secs(10);

fn deny_log_due() -> bool {
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    let now = Instant::now();
    match *last {
        Some(t) if now.duration_since(t) < DENY_LOG_EVERY => false,
        _ => {
            *last = Some(now);
            true
        }
    }
}

fn append_log(line: &str) -> Result<(), String> {
    let path = studio_root()?.join("data").join("ui.log");
    let ts = chrono::Local::now().format("%Y-%m-%dT%H:%M:%S");
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    writeln!(file, "[{ts}] {line}").map_err(|e| e.to_string())
}

/// Who may use the API. `Ok(Some(origin))`: allowed, echo `origin` in CORS headers;
/// `Ok(None)`: allowed, no CORS headers; `Err(reason)`: answer 403 with that reason.
///
/// - Exactly one `Host`, equal to `127.0.0.1:<port>` or `localhost:<port>` (case-insensitive),
///   where `<port>` is the port the server is bound to. Blocks DNS rebinding.
/// - A request with `Origin` must come from `http://127.0.0.1:<port>` or `http://localhost:<port>`.
///   Browsers always send Origin on cross-site requests, so other web pages are refused;
///   `null` (sandboxed pages, file://) is refused too. The app's own webview loads
///   `http://127.0.0.1:<port>/`, so it is covered by the first entry.
/// - No `Origin` (local scripts, curl): allowed as before.
///
/// serve.py's `check_access` implements the same rules; keep them in step.
/// `headers` keys are lowercase, as `read_request` returns them.
pub(crate) fn check_access(headers: &[(String, String)], port: u16) -> Result<Option<String>, &'static str> {
    let values = |name: &str| -> Vec<&str> {
        headers
            .iter()
            .filter(|(k, _)| k == name)
            .map(|(_, v)| v.trim_matches(|c| c == ' ' || c == '\t'))
            .collect()
    };
    let local = [format!("127.0.0.1:{port}"), format!("localhost:{port}")];
    match values("host").as_slice() {
        [host] if local.iter().any(|a| host.eq_ignore_ascii_case(a)) => {}
        _ => return Err("forbidden host"),
    }
    match values("origin").as_slice() {
        [] => Ok(None),
        [origin]
            if local
                .iter()
                .any(|a| origin.eq_ignore_ascii_case(&format!("http://{a}"))) =>
        {
            Ok(Some(origin.to_string()))
        }
        _ => Err("forbidden origin"),
    }
}

/// The connection a response goes to, and the origin (if any) its CORS headers name.
struct Reply<'a> {
    stream: &'a mut TcpStream,
    allow_origin: Option<String>,
}

/// How long to wait for the client to close first. See `linger_close`.
const LINGER: Duration = Duration::from_secs(1);

/// One request per connection (every response says `Connection: close`).
fn serve_connection(mut stream: TcpStream) {
    if let Err(err) = handle_client(&mut stream) {
        let _ = append_log(&format!("http error: {err}"));
    }
    linger_close(stream);
}

/// Lingering close: after the response, wait (at most `LINGER`) for the client to close first,
/// and only then close our side.
///
/// Some Windows machines run an HTTP-inspecting network filter (seen with an antivirus web
/// shield) that also watches 127.0.0.1. When the server sends FIN right behind the last bytes
/// of a response over ~64 KB, the filter sometimes drops the last partial block; the client
/// then waits about 19 seconds and gets a connection reset.
fn linger_close(mut stream: TcpStream) {
    let deadline = Instant::now() + LINGER;
    let mut buf = [0u8; 4096];
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() || stream.set_read_timeout(Some(left)).is_err() {
            break;
        }
        match stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
    }
}

fn handle_client(mut stream: &mut TcpStream) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let (method, path, body, headers) = read_request(&mut stream)?;
    let path_only = path.split('?').next().unwrap_or(&path).to_string();
    let port = stream.local_addr().map(|a| a.port()).unwrap_or(0);

    let allow_origin = match check_access(&headers, port) {
        Ok(origin) => origin,
        Err(reason) => {
            let mut reply = Reply { stream: &mut stream, allow_origin: None };
            return send_json(&mut reply, 403, &json!({"ok": false, "error": reason}));
        }
    };
    let mut stream = Reply { stream: &mut stream, allow_origin };

    let auth = auth::current();
    match auth::verdict(&auth, &method, &path_only, &headers) {
        Verdict::Allow => {}
        Verdict::Warn(problem) => {
            let _ = append_log(&format!("auth warn: {problem} token {method} {path_only}"));
        }
        Verdict::Deny(problem) => {
            if deny_log_due() {
                let _ = append_log(&format!(
                    "auth denied: {problem} token {method} {path_only} (auth_mode=required; at most one such line per {}s)",
                    DENY_LOG_EVERY.as_secs()
                ));
            }
            return send_json(&mut stream, 401, &json!({"ok": false, "error": "unauthorized"}));
        }
    }

    if method == "OPTIONS" {
        return send(
            &mut stream,
            204,
            "text/plain; charset=utf-8",
            b"",
        );
    }

    match (method.as_str(), path_only.as_str()) {
        ("GET", "/api/health") => {
            let doc = dictionary::load().ok();
            let updated = doc
                .as_ref()
                .and_then(|d| d.get("meta"))
                .and_then(|m| m.get("updated"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let entries = doc
                .as_ref()
                .and_then(|d| d.get("entries"))
                .and_then(|v| v.as_array())
                .map(|a| a.len())
                .unwrap_or(0);
            let payload = json!({
                "ok": true,
                "updated": updated,
                "entries": entries,
                "revision": REVISION.load(Ordering::SeqCst),
                "port": port,
                "auth_mode": auth.mode.as_str()
            });
            send_json(&mut stream, 200, &payload)
        }
        ("GET", "/api/dictionary") | ("GET", "/api/data") => {
            match dictionary::load() {
                Ok(doc) => send_json(&mut stream, 200, &doc),
                Err(err) => send_json(&mut stream, 500, &json!({"ok": false, "error": err})),
            }
        }
        ("GET", "/api/export") => match dictionary::export_text() {
            Ok(text) => send_bytes(
                &mut stream,
                200,
                "application/json; charset=utf-8",
                text.into_bytes(),
                Some("attachment; filename=\"dictionary_export.json\""),
            ),
            Err(err) => send_json(&mut stream, 500, &json!({"ok": false, "error": err})),
        },
        ("POST", "/api/dictionary")
        | ("PUT", "/api/dictionary")
        | ("POST", "/api/data")
        | ("POST", "/api/import") => {
            match parse_json_body(&body) {
                Ok(incoming) => match dictionary::save(incoming) {
                    Ok(result) => {
                        bump_revision();
                        send_json(&mut stream, 200, &serde_json::to_value(result).unwrap_or(json!({"ok": true})))
                    }
                    Err(err) => send_json(&mut stream, 400, &json!({"ok": false, "error": err})),
                },
                Err(err) => send_json(&mut stream, 400, &json!({"ok": false, "error": err})),
            }
        }
        ("POST", "/api/log") => {
            let line = String::from_utf8_lossy(&body);
            let _ = append_log(&line);
            send_json(&mut stream, 200, &json!({"ok": true}))
        }
        ("POST", "/api/self-check-report") => {
            match parse_json_body(&body) {
                Ok(report) => {
                    if let Ok(root) = studio_root() {
                        let path = root.join("data").join("self-check.json");
                        let pretty = serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into());
                        let _ = std::fs::write(path, pretty + "\n");
                    }
                    if let Ok(mut g) = SELF_CHECK.lock() {
                        *g = Some(report.clone());
                    }
                    let _ = append_log(&format!("self-check: {report}"));
                    send_json(&mut stream, 200, &json!({"ok": true}))
                }
                Err(err) => send_json(&mut stream, 400, &json!({"ok": false, "error": err})),
            }
        }
        ("GET", "/api/settings") => send_json(&mut stream, 200, &dictionary::load_settings()),
        ("POST", "/api/settings") => match parse_json_body(&body) {
            Ok(patch) => match patch.get("language").and_then(|v| v.as_str()) {
                Some(lang) => match dictionary::save_language(lang) {
                    Ok(settings) => send_json(&mut stream, 200, &json!({"ok": true, "settings": settings})),
                    Err(err) => send_json(&mut stream, 400, &json!({"ok": false, "error": err})),
                },
                None => send_json(&mut stream, 400, &json!({"ok": false, "error": "only \"language\" can be saved"})),
            },
            Err(err) => send_json(&mut stream, 400, &json!({"ok": false, "error": err})),
        },
        ("GET", "/") | ("GET", "/index.html") => serve_static(&mut stream, "index.html", INDEX_HTML),
        ("GET", "/app.js") => serve_static(&mut stream, "app.js", APP_JS),
        ("GET", "/i18n.js") => serve_static(&mut stream, "i18n.js", I18N_JS),
        ("GET", "/styles.css") => serve_static(&mut stream, "styles.css", STYLES_CSS),
        ("GET", "/desktop/src-tauri/icons/icon.png") => {
            send_bytes(&mut stream, 200, "image/png", ICON_PNG.to_vec(), None)
        }
        _ => send_json(&mut stream, 404, &json!({"ok": false, "error": "not found"})),
    }
}

fn parse_json_body(body: &[u8]) -> Result<Value, String> {
    if body.is_empty() {
        return Err("空的請求".into());
    }
    serde_json::from_slice(body).map_err(|e| format!("JSON 讀取失敗：{e}"))
}

/// Embedded UI by default. Set PROMPT_STUDIO_DEV_UI=<repo root> to serve files from disk while developing.
fn serve_static(stream: &mut Reply, name: &str, embedded: &'static [u8]) -> Result<(), String> {
    if let Ok(dir) = std::env::var("PROMPT_STUDIO_DEV_UI") {
        if !dir.trim().is_empty() {
            return serve_from(stream, PathBuf::from(dir).join(name));
        }
    }
    let ctype = match name.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        _ => "application/octet-stream",
    };
    send_bytes(stream, 200, ctype, with_token(name, embedded.to_vec()), None)
}

/// index.html goes out with the token in its `ps-token` meta tag, so app.js can send it.
fn with_token(name: &str, bytes: Vec<u8>) -> Vec<u8> {
    if name != "index.html" {
        return bytes;
    }
    let text = String::from_utf8_lossy(&bytes);
    text.replacen(auth::TOKEN_META, &auth::token_meta(&auth::current().token), 1).into_bytes()
}

fn serve_from(stream: &mut Reply, path: PathBuf) -> Result<(), String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("讀不到 {}: {e}", path.display()))?;
    let name = path.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let bytes = with_token(name, bytes);
    let ctype = match path.extension().and_then(|s| s.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("ico") => "image/x-icon",
        Some("png") => "image/png",
        _ => "application/octet-stream",
    };
    send_bytes(stream, 200, ctype, bytes, None)
}

/// Every response varies by Origin; only an allowed origin (see `check_access`) gets CORS headers.
fn cors_headers(allow_origin: Option<&str>) -> String {
    let mut out = String::from("Vary: Origin\r\nCache-Control: no-store\r\n");
    if let Some(origin) = allow_origin {
        out.push_str(&format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\n"
        ));
    }
    out
}

fn send(stream: &mut Reply, status: u16, ctype: &str, body: &[u8]) -> Result<(), String> {
    send_bytes(stream, status, ctype, body.to_vec(), None)
}

fn send_json(stream: &mut Reply, status: u16, value: &Value) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(value).unwrap_or_else(|_| b"{}".to_vec());
    send_bytes(stream, status, "application/json; charset=utf-8", body, None)
}

fn send_bytes(
    reply: &mut Reply,
    status: u16,
    ctype: &str,
    body: Vec<u8>,
    disposition: Option<&str>,
) -> Result<(), String> {
    let stream = &mut *reply.stream;
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "OK",
    };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n{}",
        body.len(),
        cors_headers(reply.allow_origin.as_deref())
    );
    if let Some(d) = disposition {
        head.push_str(&format!("Content-Disposition: {d}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).map_err(|e| e.to_string())?;
    if !body.is_empty() {
        stream.write_all(&body).map_err(|e| e.to_string())?;
    }
    stream.flush().map_err(|e| e.to_string())
}

fn read_request(stream: &mut TcpStream) -> Result<(String, String, Vec<u8>, Vec<(String, String)>), String> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let start = Instant::now();
    loop {
        if start.elapsed() > Duration::from_secs(30) {
            return Err("讀取逾時".into());
        }
        let n = stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if buf.windows(4).any(|w| w == b"\r\n\r\n") {
            break;
        }
        if buf.len() > 1024 * 1024 {
            return Err("標頭過大".into());
        }
    }
    let header_end = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n")
        .ok_or_else(|| "不完整的 HTTP 請求".to_string())?;
    let header_bytes = &buf[..header_end];
    let header_text = String::from_utf8_lossy(header_bytes);
    // Bare LF also ends a header line, as in serve.py; otherwise a header hidden behind
    // "\n" would be seen by one server and not the other.
    let mut lines = header_text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l));
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_uppercase();
    let path = parts.next().unwrap_or("/").to_string();
    let mut headers = Vec::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.push((k.trim().to_ascii_lowercase(), v.trim().to_string()));
        }
    }
    let content_length = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    if content_length > 20 * 1024 * 1024 {
        return Err("請求太大".into());
    }
    let mut body = buf[header_end + 4..].to_vec();
    while body.len() < content_length {
        if start.elapsed() > Duration::from_secs(30) {
            return Err("讀取逾時".into());
        }
        let n = stream.read(&mut tmp).map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_length);
    Ok((method, path, body, headers))
}

#[cfg(test)]
mod access_tests {
    use super::*;

    fn h(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn local_host_without_origin_is_allowed_without_cors() {
        for host in ["127.0.0.1:8767", "localhost:8767", "LOCALHOST:8767", " 127.0.0.1:8767 "] {
            assert_eq!(check_access(&h(&[("host", host)]), 8767), Ok(None), "{host}");
        }
    }

    #[test]
    fn other_hosts_are_forbidden() {
        for host in [
            "evil.example",
            "evil.example:8767",
            "127.0.0.1:8765",
            "127.0.0.1",
            "[::1]:8767",
            "localhost.:8767",
            "127.0.0.1:8767.evil.example",
            "",
        ] {
            assert_eq!(check_access(&h(&[("host", host)]), 8767), Err("forbidden host"), "{host}");
        }
        assert_eq!(check_access(&h(&[]), 8767), Err("forbidden host"), "no Host");
        assert_eq!(
            check_access(&h(&[("host", "127.0.0.1:8767"), ("host", "evil.example")]), 8767),
            Err("forbidden host"),
            "two Hosts"
        );
    }

    #[test]
    fn app_origin_is_echoed() {
        for origin in ["http://127.0.0.1:8767", "http://localhost:8767", "HTTP://LocalHost:8767"] {
            assert_eq!(
                check_access(&h(&[("host", "127.0.0.1:8767"), ("origin", origin)]), 8767),
                Ok(Some(origin.to_string())),
                "{origin}"
            );
        }
    }

    #[test]
    fn other_origins_are_forbidden() {
        for origin in [
            "http://evil.example",
            "null",
            "",
            "http://127.0.0.1:8765",
            "https://127.0.0.1:8767",
            "http://127.0.0.1:8767/",
            "http://127.0.0.1:8767.evil.example",
            "http://tauri.localhost",
            "tauri://localhost",
        ] {
            assert_eq!(
                check_access(&h(&[("host", "127.0.0.1:8767"), ("origin", origin)]), 8767),
                Err("forbidden origin"),
                "{origin}"
            );
        }
        assert_eq!(
            check_access(
                &h(&[
                    ("host", "127.0.0.1:8767"),
                    ("origin", "http://127.0.0.1:8767"),
                    ("origin", "http://evil.example")
                ]),
                8767
            ),
            Err("forbidden origin"),
            "two Origins"
        );
    }

    #[test]
    fn bad_host_wins_over_good_origin() {
        assert_eq!(
            check_access(&h(&[("host", "evil.example"), ("origin", "http://127.0.0.1:8767")]), 8767),
            Err("forbidden host")
        );
    }

    /// Sends `request` to `handle_client` on a throwaway loopback port; returns the raw response.
    /// `{port}` in `request` is replaced with that port.
    fn round_trip(request: &str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = handle_client(&mut stream);
        });
        let mut client = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        client
            .write_all(request.replace("{port}", &port.to_string()).as_bytes())
            .unwrap();
        let mut response = String::new();
        let _ = client.read_to_string(&mut response);
        server.join().unwrap();
        response
    }

    #[test]
    fn server_refuses_foreign_origin_preflight_with_json_403() {
        let r = round_trip(
            "OPTIONS /api/data HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nOrigin: http://evil.example\r\nConnection: close\r\n\r\n",
        );
        assert!(r.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{r}");
        assert!(!r.contains("Access-Control-Allow-Origin"), "{r}");
        let body: Value = serde_json::from_str(r.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body, json!({"ok": false, "error": "forbidden origin"}));
    }

    #[test]
    fn server_sees_origin_hidden_behind_bare_lf() {
        let r = round_trip(
            "OPTIONS /api/data HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-A: a\nOrigin: http://evil.example\r\nConnection: close\r\n\r\n",
        );
        assert!(r.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{r}");
    }

    #[test]
    fn server_refuses_foreign_host_with_json_403() {
        let r = round_trip("OPTIONS /api/data HTTP/1.1\r\nHost: evil.example:{port}\r\nConnection: close\r\n\r\n");
        assert!(r.starts_with("HTTP/1.1 403 Forbidden\r\n"), "{r}");
        let body: Value = serde_json::from_str(r.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body, json!({"ok": false, "error": "forbidden host"}));
    }

    #[test]
    fn server_answers_app_origin_preflight_with_its_own_origin() {
        let r = round_trip(
            "OPTIONS /api/data HTTP/1.1\r\nHost: localhost:{port}\r\nOrigin: http://localhost:{port}\r\nConnection: close\r\n\r\n",
        );
        assert!(r.starts_with("HTTP/1.1 204 "), "{r}");
        let acao = r
            .lines()
            .find_map(|l| l.strip_prefix("Access-Control-Allow-Origin: "))
            .unwrap_or("");
        assert!(acao.starts_with("http://localhost:") && acao != "*", "{r}");
        assert!(r.contains("\r\nVary: Origin\r\n"), "{r}");
    }

    #[test]
    fn server_sends_no_cors_without_origin() {
        let r = round_trip("OPTIONS /api/data HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
        assert!(r.starts_with("HTTP/1.1 204 "), "{r}");
        assert!(!r.contains("Access-Control-Allow-Origin"), "{r}");
    }
}

#[cfg(test)]
mod port_tests {
    use super::*;

    /// Simulates binding with `taken` ports already in use; records every port tried.
    fn pick(taken: &[u16]) -> (Result<u16, String>, Vec<u16>) {
        let mut tried = Vec::new();
        let picked = bind_first(|port| {
            tried.push(port);
            if taken.contains(&port) {
                Err("in use")
            } else {
                Ok(())
            }
        })
        .map(|(port, _)| port);
        (picked, tried)
    }

    #[test]
    fn free_8765_is_used() {
        assert_eq!(pick(&[]).0, Ok(8765));
    }

    #[test]
    fn taken_8765_skips_8766_and_uses_8767() {
        assert_eq!(pick(&[8765]).0, Ok(8767));
    }

    #[test]
    fn taken_8765_and_8767_uses_8768() {
        let (picked, tried) = pick(&[8765, 8767]);
        assert_eq!(picked, Ok(8768));
        assert_eq!(tried, vec![8765, 8767, 8768]);
    }

    #[test]
    fn port_8766_is_never_tried_even_when_free() {
        let everything_but_8766: Vec<u16> = (8765..=8864).filter(|p| *p != 8766).collect();
        let (picked, tried) = pick(&everything_but_8766);
        assert!(picked.is_err(), "must not fall back to 8766: {picked:?}");
        assert!(!tried.contains(&8766));
    }

    #[test]
    fn scan_stops_at_8864() {
        let all: Vec<u16> = (8765..=8864).collect();
        let (picked, tried) = pick(&all);
        assert!(picked.is_err());
        assert_eq!(tried.first(), Some(&8765));
        assert_eq!(tried.last(), Some(&8864));
        assert_eq!(tried.len(), 99);
    }

    #[test]
    fn real_listener_never_lands_on_8766() {
        // Binds for real on loopback; whatever is running locally, the result is not 8766.
        let listener = bind_listener().expect("some port in range should be free");
        let port = listener.local_addr().unwrap().port();
        assert_ne!(port, 8766);
        assert!((8765..=8864).contains(&port));
    }
}

#[cfg(test)]
mod close_tests {
    use super::*;
    use std::io::ErrorKind;

    /// Serves one OPTIONS request on a throwaway loopback listener; returns the client socket
    /// after the whole response has arrived, and the server thread.
    fn served_once() -> (TcpStream, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            serve_connection(stream);
        });
        let mut client = TcpStream::connect(addr).unwrap();
        client
            .write_all(
                format!("OPTIONS /x HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n").as_bytes(),
            )
            .unwrap();
        client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
        let mut response = Vec::new();
        let mut tmp = [0u8; 1024];
        while !response.windows(4).any(|w| w == b"\r\n\r\n") {
            let n = client.read(&mut tmp).unwrap();
            assert!(n > 0, "connection closed before the headers ended");
            response.extend_from_slice(&tmp[..n]);
        }
        assert!(response.starts_with(b"HTTP/1.1 204"));
        (client, server)
    }

    #[test]
    fn server_waits_for_the_client_to_close_first() {
        let (mut client, server) = served_once();
        client.set_read_timeout(Some(Duration::from_millis(300))).unwrap();
        let mut byte = [0u8; 1];
        match client.read(&mut byte) {
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            other => panic!("server closed right behind the response: {other:?}"),
        }
        drop(client);
        server.join().unwrap();
    }

    #[test]
    fn server_still_closes_when_the_client_does_not() {
        let (mut client, server) = served_once();
        let started = Instant::now();
        let mut byte = [0u8; 1];
        assert_eq!(client.read(&mut byte).unwrap(), 0);
        assert!(started.elapsed() < Duration::from_secs(3));
        server.join().unwrap();
    }
}
