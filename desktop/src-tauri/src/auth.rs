//! Local API token: `<data root>/config.local.json` holds `"token"` and optional `"auth_mode"`.
//!
//! Contract with local scripts (keep it stable): send `Authorization: Bearer <token>`; the token
//! is an opaque string; the file is UTF-8 JSON without BOM (a BOM is accepted on read);
//! `/api/health` never needs the token. serve.py implements the same rules; keep them in step.

use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

pub const LOCAL_CONFIG: &str = "config.local.json";
/// index.html carries this empty tag; the page sent to the webview has the token in it.
pub const TOKEN_META: &str = r#"<meta name="ps-token" content="" />"#;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AuthMode {
    Off,
    Warn,
    Required,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            AuthMode::Off => "off",
            AuthMode::Warn => "warn",
            AuthMode::Required => "required",
        }
    }

    /// `required` when absent; `off`/`warn`/`required` case-insensitive. Anything else is
    /// `required` too: a mistyped security setting must not switch the check off. `"off"` is the
    /// way out for users whose scripts do not send the token yet.
    fn from_config(config: &Map<String, Value>) -> AuthMode {
        match config.get("auth_mode") {
            None => AuthMode::Required,
            Some(Value::String(s)) => match s.trim_matches(|c| c == ' ' || c == '\t').to_ascii_lowercase().as_str() {
                "off" => AuthMode::Off,
                "warn" => AuthMode::Warn,
                "required" => AuthMode::Required,
                _ => AuthMode::Required,
            },
            Some(_) => AuthMode::Required,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Auth {
    pub token: String,
    pub mode: AuthMode,
}

/// What to do with a request, given the token it carried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Allow,
    /// Allowed, but log it: no token or a wrong one (never log the token itself).
    Warn(&'static str),
    /// Answer 401 `{"ok":false,"error":"unauthorized"}`; `"missing"` or `"wrong"` for the log.
    Deny(&'static str),
}

static AUTH: OnceLock<Auth> = OnceLock::new();

/// Reads (and if needed creates) the token once at start; later changes need a restart.
pub fn init(root: &Path) -> Result<&'static Auth, String> {
    let auth = load_or_create(root)?;
    Ok(AUTH.get_or_init(|| auth))
}

/// The running server's settings; `off` with no token if `init` was never called (unit tests).
pub fn current() -> Auth {
    AUTH.get().cloned().unwrap_or(Auth { token: String::new(), mode: AuthMode::Off })
}

/// The `<meta name="ps-token">` tag with `token` filled in (HTML-escaped).
pub fn token_meta(token: &str) -> String {
    let mut escaped = String::with_capacity(token.len());
    for c in token.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#x27;"),
            _ => escaped.push(c),
        }
    }
    format!(r#"<meta name="ps-token" content="{escaped}" />"#)
}

/// Only `/api/` paths need the token, except `/api/health`; the UI files must load without one,
/// since the page gets the token from index.html. OPTIONS (CORS preflight) never carries
/// Authorization and changes nothing, so it is exempt too.
/// `headers` keys are lowercase, as `http_api::read_request` returns them.
pub fn verdict(auth: &Auth, method: &str, path: &str, headers: &[(String, String)]) -> Verdict {
    if auth.mode == AuthMode::Off || method == "OPTIONS" || !path.starts_with("/api/") || path == "/api/health" {
        return Verdict::Allow;
    }
    let problem = match token_problem(&auth.token, headers) {
        None => return Verdict::Allow,
        Some(p) => p,
    };
    match auth.mode {
        AuthMode::Warn => Verdict::Warn(problem),
        _ => Verdict::Deny(problem),
    }
}

/// `None` if the request carries `Bearer <token>`; otherwise `"missing"` or `"wrong"`.
fn token_problem(token: &str, headers: &[(String, String)]) -> Option<&'static str> {
    let trim = |s: &str| s.trim_matches(|c| c == ' ' || c == '\t').to_string();
    let values: Vec<String> = headers.iter().filter(|(k, _)| k == "authorization").map(|(_, v)| trim(v)).collect();
    let value = match values.as_slice() {
        [] => return Some("missing"),
        [v] if v.is_empty() => return Some("missing"),
        [v] => v,
        _ => return Some("wrong"),
    };
    let (scheme, rest) = match value.find([' ', '\t']) {
        Some(i) => (&value[..i], trim(&value[i..])),
        None => return Some("wrong"),
    };
    if !scheme.eq_ignore_ascii_case("bearer") || rest.is_empty() || !same_bytes(rest.as_bytes(), token.as_bytes()) {
        return Some("wrong");
    }
    None
}

/// Compares in time that depends only on the lengths, not on where the bytes differ.
fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    let mut diff = a.len() ^ b.len();
    for i in 0..a.len().max(b.len()) {
        diff |= (a.get(i).copied().unwrap_or(0) ^ b.get(i).copied().unwrap_or(0)) as usize;
    }
    diff == 0
}

/// Returns the token and mode from `<root>/config.local.json`, creating the file or adding a
/// token when there is none. An existing non-empty token is never replaced; other fields keep
/// their values (serde_json may write them in another key order). A file that is not a JSON
/// object is left alone and is an error.
pub fn load_or_create(root: &Path) -> Result<Auth, String> {
    let path = root.join(LOCAL_CONFIG);
    let mut config = match read_config(&path)? {
        Some(c) => c,
        None => {
            let mut fresh = Map::new();
            fresh.insert("token".into(), Value::String(new_token()?));
            // Loses only to a server that created it at the same moment; then its file wins.
            write_file(&path, &fresh, false)?;
            read_config(&path)?.ok_or_else(|| format!("{} vanished after it was created", path.display()))?
        }
    };
    if !usable(config.get("token")) {
        config.insert("token".into(), Value::String(new_token()?));
        write_file(&path, &config, true)?;
        config = read_config(&path)?.unwrap_or_default();
        if !usable(config.get("token")) {
            return Err(format!("{} still has no token after writing one", path.display()));
        }
    }
    let token = config.get("token").and_then(Value::as_str).unwrap_or_default().to_string();
    Ok(Auth { token, mode: AuthMode::from_config(&config) })
}

fn usable(token: Option<&Value>) -> bool {
    matches!(token, Some(Value::String(s)) if !s.is_empty())
}

fn read_config(path: &Path) -> Result<Option<Map<String, Value>>, String> {
    let bytes = match fs::read(path) {
        Ok(b) => b,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let text = std::str::from_utf8(&bytes)
        .map_err(|e| format!("{} is not valid UTF-8 ({e}); fix it or move it away", path.display()))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    match serde_json::from_str::<Value>(text) {
        Ok(Value::Object(map)) => Ok(Some(map)),
        Ok(_) => Err(format!("{} must be a JSON object; fix it or move it away", path.display())),
        Err(e) => Err(format!("{} is not valid JSON ({e}); fix it or move it away", path.display())),
    }
}

/// Writes UTF-8 JSON without BOM through a temp file in the same folder. With `replace` false
/// the file is created only if absent (a hard link fails on an existing target), so two servers
/// starting together keep one token. The temp file holds the token and is always removed.
fn write_file(path: &Path, config: &Map<String, Value>, replace: bool) -> Result<(), String> {
    let text = serde_json::to_string_pretty(config).map_err(|e| e.to_string())? + "\n";
    let tmp = temp_path(path);
    let result = (|| {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(text.as_bytes()).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        drop(f);
        if replace {
            fs::rename(&tmp, path).map_err(|e| e.to_string())
        } else {
            match fs::hard_link(&tmp, path) {
                Ok(()) => Ok(()),
                Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
                // A file system without hard links: create directly (not atomic, still exclusive).
                Err(_) => match fs::OpenOptions::new().write(true).create_new(true).open(path) {
                    Ok(mut f) => f.write_all(text.as_bytes()).map_err(|e| e.to_string()),
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(()),
                    Err(e) => Err(e.to_string()),
                },
            }
        }
    })();
    let _ = fs::remove_file(&tmp);
    result.map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn temp_path(path: &Path) -> PathBuf {
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let name = format!("{LOCAL_CONFIG}.{}.{nanos}.tmp", std::process::id());
    path.with_file_name(name)
}

/// 32 bytes from the OS random source, base64url without padding (43 characters).
fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no secure random source: {e}"))?;
    Ok(base64url(&bytes))
}

fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | (*b as u32) << (16 - 8 * i));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// A fresh empty folder under the system temp folder, removed when dropped.
    struct TempDir(PathBuf);
    impl TempDir {
        fn new() -> TempDir {
            let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let dir = std::env::temp_dir().join(format!("ps-auth-test-{}-{nanos}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            TempDir(dir)
        }
        fn file(&self) -> PathBuf {
            self.0.join(LOCAL_CONFIG)
        }
        fn leftovers(&self) -> Vec<String> {
            fs::read_dir(&self.0)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|n| n != LOCAL_CONFIG)
                .collect()
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn is_new_token(t: &str) -> bool {
        t.len() == 43 && t.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    }

    fn h(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
    }

    #[test]
    fn base64url_matches_known_values() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(b"foobar"), "Zm9vYmFy");
        assert_eq!(base64url(&[0xfb, 0xff, 0xfe]), "-__-");
        assert_eq!(base64url(&[0u8; 32]).len(), 43);
    }

    #[test]
    fn new_tokens_are_random_and_43_url_safe_characters() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert!(is_new_token(&a), "{a}");
        assert_ne!(a, b);
    }

    #[test]
    fn missing_file_is_created_without_bom_and_reused() {
        let dir = TempDir::new();
        let first = load_or_create(&dir.0).unwrap();
        assert!(is_new_token(&first.token));
        assert_eq!(first.mode, AuthMode::Required, "a new file has no auth_mode: required");
        let bytes = fs::read(dir.file()).unwrap();
        assert!(!bytes.starts_with(&[0xef, 0xbb, 0xbf]));
        let on_disk: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(on_disk, json!({"token": first.token}));
        let again = load_or_create(&dir.0).unwrap();
        assert_eq!(again.token, first.token);
        assert_eq!(fs::read(dir.file()).unwrap(), bytes, "second start must not rewrite the file");
        assert!(dir.leftovers().is_empty(), "{:?}", dir.leftovers());
    }

    #[test]
    fn existing_token_is_kept_and_file_untouched() {
        let dir = TempDir::new();
        for original in [
            "{\n  \"note\": \"keep\",\n  \"token\": \"my-own-token\",\n  \"auth_mode\": \"warn\"\n}\n".as_bytes().to_vec(),
            [b"\xef\xbb\xbf".as_slice(), br#"{"token":"short","auth_mode":"Required"}"#].concat(),
        ] {
            fs::write(dir.file(), &original).unwrap();
            let auth = load_or_create(&dir.0).unwrap();
            assert!(auth.token == "my-own-token" || auth.token == "short");
            assert_ne!(auth.mode, AuthMode::Off);
            assert_eq!(fs::read(dir.file()).unwrap(), original);
        }
    }

    #[test]
    fn auth_mode_off_in_the_file_is_the_way_out() {
        let dir = TempDir::new();
        let original = br#"{"token":"my-own-token","auth_mode":"off"}"#.to_vec();
        fs::write(dir.file(), &original).unwrap();
        let auth = load_or_create(&dir.0).unwrap();
        assert_eq!(auth.mode, AuthMode::Off);
        assert_eq!(fs::read(dir.file()).unwrap(), original);
        // A file that predates auth_mode (token only) now means required.
        fs::write(dir.file(), br#"{"token":"my-own-token"}"#).unwrap();
        assert_eq!(load_or_create(&dir.0).unwrap().mode, AuthMode::Required);
    }

    #[test]
    fn missing_or_unusable_token_is_added_and_other_values_kept() {
        let dir = TempDir::new();
        for start in [
            json!({"note": "keep", "auth_mode": "warn", "nested": {"a": [1, "二"]}}),
            json!({"note": "keep", "token": ""}),
            json!({"note": "keep", "token": 12345}),
        ] {
            fs::write(dir.file(), serde_json::to_vec(&start).unwrap()).unwrap();
            let auth = load_or_create(&dir.0).unwrap();
            assert!(is_new_token(&auth.token), "{start}");
            let bytes = fs::read(dir.file()).unwrap();
            assert!(!bytes.starts_with(&[0xef, 0xbb, 0xbf]));
            let mut on_disk: Map<String, Value> = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(on_disk.remove("token"), Some(Value::String(auth.token.clone())));
            let mut expected = start.as_object().unwrap().clone();
            expected.remove("token");
            assert_eq!(on_disk, expected, "{start}");
            assert!(dir.leftovers().is_empty(), "{:?}", dir.leftovers());
        }
    }

    #[test]
    fn broken_file_is_an_error_and_left_alone() {
        let dir = TempDir::new();
        for broken in [&br#"{"token": "abc", oops"#[..], br#"["not", "an", "object"]"#, b"\xff\xfe{}"] {
            fs::write(dir.file(), broken).unwrap();
            let err = load_or_create(&dir.0).unwrap_err();
            assert!(err.contains(LOCAL_CONFIG), "{err}");
            assert_eq!(fs::read(dir.file()).unwrap(), broken);
        }
    }

    #[test]
    fn auth_mode_values() {
        let mode = |v: Value| {
            let mut m = Map::new();
            m.insert("auth_mode".into(), v);
            AuthMode::from_config(&m)
        };
        assert_eq!(AuthMode::from_config(&Map::new()), AuthMode::Required);
        let mut other_fields = Map::new();
        other_fields.insert("token".into(), json!("t"));
        other_fields.insert("note".into(), json!("off"));
        assert_eq!(AuthMode::from_config(&other_fields), AuthMode::Required);
        assert_eq!(mode(json!("off")), AuthMode::Off);
        assert_eq!(mode(json!("OFF")), AuthMode::Off);
        assert_eq!(mode(json!(" WARN ")), AuthMode::Warn);
        assert_eq!(mode(json!("Required")), AuthMode::Required);
        for odd in [json!("requried"), json!(""), json!("on"), json!(true), json!(1), json!(null)] {
            assert_eq!(mode(odd.clone()), AuthMode::Required, "{odd}");
        }
    }

    #[test]
    fn same_bytes_compares_whole_values() {
        assert!(same_bytes(b"abc", b"abc"));
        assert!(same_bytes(b"", b""));
        assert!(!same_bytes(b"abc", b"abd"));
        assert!(!same_bytes(b"abc", b"abcd"));
        assert!(!same_bytes(b"abc\0", b"abc"));
        assert!(!same_bytes(b"", b"a"));
    }

    #[test]
    fn verdict_table() {
        const T: &str = "secret-token-value";
        let right = format!("Bearer {T}");
        let lower = format!("bearer {T}");
        let padded = format!("  BEARER \t {T} \t");
        let basic = format!("Basic {T}");
        let auth = |mode| Auth { token: T.into(), mode };
        let off = auth(AuthMode::Off);
        let warn = auth(AuthMode::Warn);
        let req = auth(AuthMode::Required);
        let get = |a: &Auth, path: &str, hdrs: &[(&str, &str)]| verdict(a, "GET", path, &h(hdrs));

        for value in [right.as_str(), lower.as_str(), padded.as_str()] {
            assert_eq!(get(&req, "/api/data", &[("authorization", value)]), Verdict::Allow, "{value:?}");
        }
        let missing: &[&[(&str, &str)]] = &[&[], &[("authorization", "")], &[("authorization", "  ")]];
        for hdrs in missing {
            assert_eq!(get(&req, "/api/data", hdrs), Verdict::Deny("missing"), "{hdrs:?}");
            assert_eq!(get(&warn, "/api/data", hdrs), Verdict::Warn("missing"), "{hdrs:?}");
            assert_eq!(get(&off, "/api/data", hdrs), Verdict::Allow, "{hdrs:?}");
        }
        let wrong: &[&[(&str, &str)]] = &[
            &[("authorization", "Bearer nope")],
            &[("authorization", basic.as_str())],
            &[("authorization", T)],
            &[("authorization", "Bearer")],
            &[("authorization", "Bearer secret-token-valu")],
            &[("authorization", right.as_str()), ("authorization", right.as_str())],
        ];
        for hdrs in wrong {
            assert_eq!(get(&req, "/api/data", hdrs), Verdict::Deny("wrong"), "{hdrs:?}");
            assert_eq!(get(&warn, "/api/data", hdrs), Verdict::Warn("wrong"), "{hdrs:?}");
            assert_eq!(get(&off, "/api/data", hdrs), Verdict::Allow, "{hdrs:?}");
        }
        // Never needs a token: health, UI files, unknown non-API paths, preflight.
        for path in ["/api/health", "/", "/index.html", "/app.js", "/nope"] {
            assert_eq!(get(&req, path, &[]), Verdict::Allow, "{path}");
        }
        assert_eq!(verdict(&req, "OPTIONS", "/api/data", &[]), Verdict::Allow);
        // Every other API path does, known or not.
        for path in ["/api/data", "/api/dictionary", "/api/export", "/api/log", "/api/settings", "/api/nope", "/api/health/"] {
            assert_eq!(get(&req, path, &[]), Verdict::Deny("missing"), "{path}");
        }
        assert_eq!(verdict(&req, "POST", "/api/data", &[]), Verdict::Deny("missing"));
    }

    #[test]
    fn token_meta_fills_and_escapes() {
        assert_eq!(token_meta("abc-_9"), r#"<meta name="ps-token" content="abc-_9" />"#);
        assert_eq!(token_meta(r#"a"<&>'"#), r#"<meta name="ps-token" content="a&quot;&lt;&amp;&gt;&#x27;" />"#);
        assert!(include_str!("../../../index.html").contains(TOKEN_META), "index.html must carry the empty tag");
    }
}
