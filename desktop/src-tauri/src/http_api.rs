use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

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
                    thread::spawn(move || {
                        if let Err(err) = handle_client(stream) {
                            let _ = append_log(&format!("http error: {err}"));
                        }
                    });
                }
                Err(_) => thread::sleep(Duration::from_millis(20)),
            }
        }
    });
    Ok(port)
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

fn handle_client(mut stream: TcpStream) -> Result<(), String> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(30)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let (method, path, body, _) = read_request(&mut stream)?;
    let path_only = path.split('?').next().unwrap_or(&path).to_string();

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
            let port = stream
                .local_addr()
                .map(|a| a.port())
                .unwrap_or(0);
            let payload = json!({
                "ok": true,
                "updated": updated,
                "entries": entries,
                "revision": REVISION.load(Ordering::SeqCst),
                "port": port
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
fn serve_static(stream: &mut TcpStream, name: &str, embedded: &'static [u8]) -> Result<(), String> {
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
    send_bytes(stream, 200, ctype, embedded.to_vec(), None)
}

fn serve_from(stream: &mut TcpStream, path: PathBuf) -> Result<(), String> {
    let bytes = std::fs::read(&path).map_err(|e| format!("讀不到 {}: {e}", path.display()))?;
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

fn cors_headers() -> String {
    "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, PUT, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nCache-Control: no-store\r\n".into()
}

fn send(stream: &mut TcpStream, status: u16, ctype: &str, body: &[u8]) -> Result<(), String> {
    send_bytes(stream, status, ctype, body.to_vec(), None)
}

fn send_json(stream: &mut TcpStream, status: u16, value: &Value) -> Result<(), String> {
    let body = serde_json::to_vec_pretty(value).unwrap_or_else(|_| b"{}".to_vec());
    send_bytes(stream, status, "application/json; charset=utf-8", body, None)
}

fn send_bytes(
    stream: &mut TcpStream,
    status: u16,
    ctype: &str,
    body: Vec<u8>,
    disposition: Option<&str>,
) -> Result<(), String> {
    let reason = match status {
        200 => "OK",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        500 => "Internal Server Error",
        _ => "OK",
    };
    let mut head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nConnection: close\r\n{}",
        body.len(),
        cors_headers()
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
    let mut lines = header_text.split("\r\n");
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
        assert_eq!(pick(&[8765, 8767]).0, Ok(8768));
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
        let (picked, tried) = pick(&[8765, 8767]);
        assert_eq!(picked, Ok(8768));
        assert_eq!(tried, vec![8765, 8767, 8768]);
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
