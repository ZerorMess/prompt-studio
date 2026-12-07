use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use chrono::Local;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

fn lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: std::sync::OnceLock<std::sync::Mutex<()>> = std::sync::OnceLock::new();
    LOCK.get_or_init(|| std::sync::Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}


const COLLECTIONS: [&str; 6] = [
    "categories",
    "subcategories",
    "entries",
    "templates",
    "characters",
    "sequences",
];

fn prefixes(key: &str) -> &'static str {
    match key {
        "categories" => "cat_user",
        "subcategories" => "sub_user",
        "entries" => "e_user",
        "templates" => "t_user",
        "characters" => "c_user",
        "sequences" => "seq_user",
        _ => "item",
    }
}

/// Built-in fallback so an installed copy works before any user data exists.
const EMBEDDED_SAMPLE: &str = include_str!("../../../data/dictionary.sample.json");

fn appdata_dir() -> Option<PathBuf> {
    std::env::var_os("APPDATA").map(|p| PathBuf::from(p).join("PromptStudio"))
}

/// `%APPDATA%\PromptStudio\config.json` -> {"data_root": "D:\\path\\to\\folder-with-data"}
fn config_data_root() -> Result<Option<PathBuf>, String> {
    let Some(dir) = appdata_dir() else { return Ok(None) };
    let cfg = dir.join("config.json");
    let Ok(text) = fs::read_to_string(&cfg) else { return Ok(None) };
    let v: Value = match serde_json::from_str(text.trim_start_matches('\u{feff}')) {
        Ok(v) => v,
        Err(e) => return Err(format!("config.json 格式錯誤（{}）：{e}", cfg.display())),
    };
    let Some(p) = v.get("data_root").and_then(|x| x.as_str()) else { return Ok(None) };
    let p = p.trim();
    if p.is_empty() {
        return Ok(None);
    }
    let path = PathBuf::from(p);
    if !path.is_dir() {
        return Err(format!(
            "config.json 指定的資料夾不存在：{}（為避免悄悄建立一份空資料，已停止。請修正或刪除 config.json）",
            path.display()
        ));
    }
    Ok(Some(path))
}

fn dir_has_dictionary(dir: &Path) -> bool {
    let data = dir.join("data");
    data.join("dictionary.json").is_file() || data.join("dictionary.sample.json").is_file()
}

/// Where `data\` lives. Order: env PROMPT_STUDIO_ROOT, %APPDATA%\PromptStudio\config.json,
/// a folder above the working directory / exe that already has data\, finally
/// %APPDATA%\PromptStudio (created on first use). The folder is NEVER inside the install dir,
/// so updates cannot touch user data.
pub fn studio_root() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("PROMPT_STUDIO_ROOT") {
        if !p.trim().is_empty() {
            return Ok(PathBuf::from(p));
        }
    }
    if let Some(p) = config_data_root()? {
        return Ok(p);
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.to_path_buf());
        }
    }
    // cargo dev: CARGO_MANIFEST_DIR = .../desktop/src-tauri
    if let Ok(manifest) = std::env::var("CARGO_MANIFEST_DIR") {
        candidates.push(PathBuf::from(manifest));
    }
    for start in candidates {
        let mut cur = Some(start.as_path());
        while let Some(dir) = cur {
            if dir_has_dictionary(dir) {
                return Ok(dir.to_path_buf());
            }
            cur = dir.parent();
        }
    }

    match appdata_dir() {
        Some(dir) => {
            fs::create_dir_all(dir.join("data")).map_err(|e| format!("無法建立資料夾 {}: {e}", dir.display()))?;
            Ok(dir)
        }
        None => Err("找不到資料夾：請設定環境變數 PROMPT_STUDIO_ROOT 或 %APPDATA%\\PromptStudio\\config.json 的 data_root。".into()),
    }
}

pub fn data_file() -> Result<PathBuf, String> {
    Ok(studio_root()?.join("data").join("dictionary.json"))
}

/// Optional per-install branding/behaviour: `<root>\data\settings.json`.
/// Only whitelisted keys are exposed: title, subtitle, auto_update_check, language.
pub fn load_settings() -> Value {
    let mut out = Map::new();
    if let Ok(root) = studio_root() {
        let path = root.join("data").join("settings.json");
        if let Ok(text) = fs::read_to_string(path) {
            if let Ok(Value::Object(m)) = serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                for k in ["title", "subtitle", "auto_update_check", "language"] {
                    if let Some(v) = m.get(k) {
                        out.insert(k.to_string(), v.clone());
                    }
                }
            }
        }
    }
    Value::Object(out)
}

pub const LANGUAGES: [&str; 5] = ["en", "ja", "zh-TW", "zh-CN", "ko"];

/// Persist the UI language into `<root>\data\settings.json`, keeping every other key untouched.
/// Only the `language` key can be written through this path.
pub fn save_language(lang: &str) -> Result<Value, String> {
    if !LANGUAGES.contains(&lang) {
        return Err("unsupported language".into());
    }
    let _g = lock();
    let root = studio_root()?;
    let dir = root.join("data");
    let path = dir.join("settings.json");
    let mut obj = match fs::read_to_string(&path) {
        Ok(text) => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
            Ok(Value::Object(m)) => m,
            _ => return Err("settings.json is not a JSON object; refusing to overwrite it".into()),
        },
        Err(_) => Map::new(),
    };
    obj.insert("language".to_string(), Value::String(lang.to_string()));
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let tmp = dir.join("settings.json.tmp");
    let text = serde_json::to_string_pretty(&Value::Object(obj)).map_err(|e| e.to_string())?;
    fs::write(&tmp, text + "\n").map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
    drop(_g);
    Ok(load_settings())
}

fn old_dir() -> Result<PathBuf, String> {
    Ok(studio_root()?.join("data").join("_old"))
}

pub fn load() -> Result<Value, String> {
    let _g = lock();
    load_unlocked()
}

fn load_unlocked() -> Result<Value, String> {
    let path = data_file()?;
    let text = if path.is_file() {
        fs::read_to_string(&path).map_err(|e| format!("讀取失敗 {}: {e}", path.display()))?
    } else {
        let sample = studio_root()?.join("data").join("dictionary.sample.json");
        if sample.is_file() {
            fs::read_to_string(&sample).map_err(|e| format!("讀取失敗 {}: {e}", sample.display()))?
        } else {
            EMBEDDED_SAMPLE.to_string()
        }
    };
    serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("JSON 解析失敗: {e}"))
}

fn now_iso() -> String {
    Local::now().format("%Y-%m-%dT%H:%M:%S%z").to_string()
}

fn today() -> String {
    Local::now().format("%Y-%m-%d").to_string()
}

fn backup(data_path: &Path) -> Result<Option<String>, String> {
    if !data_path.is_file() {
        return Ok(None);
    }
    let dir = old_dir()?;
    fs::create_dir_all(&dir).map_err(|e| format!("無法建立備份資料夾: {e}"))?;
    let ts = Local::now().format("%Y%m%d_%H%M%S").to_string();
    let mut dest = dir.join(format!("dictionary_{ts}.json"));
    let mut n = 1;
    while dest.exists() {
        dest = dir.join(format!("dictionary_{ts}_{n}.json"));
        n += 1;
    }
    fs::copy(data_path, &dest).map_err(|e| format!("備份失敗: {e}"))?;
    Ok(dest.file_name().map(|s| s.to_string_lossy().into_owned()))
}

fn ensure_id(item: &mut Map<String, Value>, prefix: &str) {
    let empty = item.get("id").map(|v| v.as_str().unwrap_or("").is_empty()).unwrap_or(true);
    if empty {
        let id = format!("{prefix}_{}", nanoid());
        item.insert("id".into(), Value::String(id));
    }
}

fn nanoid() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let t = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{t:x}")
}

fn as_object_list(value: Option<&Value>) -> Result<Vec<Value>, String> {
    match value {
        None | Some(Value::Null) => Ok(Vec::new()),
        Some(Value::Array(arr)) => Ok(arr.clone()),
        Some(_) => Err("集合必須是陣列".into()),
    }
}

fn index_by_id(items: &[Value]) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    for item in items {
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            if !id.is_empty() {
                map.insert(id.to_string(), item.clone());
            }
        }
    }
    map
}

/// Structural checks only. No content filtering. Never hard-delete omitted ids.
fn normalize_document(incoming: Value, old: Option<Value>) -> Result<Value, String> {
    let mut doc = match incoming {
        Value::Object(map) => map,
        _ => return Err("JSON 根層必須是物件".into()),
    };

    let mut meta = match doc.remove("meta") {
        Some(Value::Object(m)) => m,
        _ => Map::new(),
    };
    meta.insert("updated".into(), Value::String(now_iso()));
    meta.entry("version".to_string())
        .or_insert_with(|| Value::String("1.0".into()));
    doc.insert("meta".into(), Value::Object(meta));

    let old_obj = old.and_then(|v| v.as_object().cloned());

    // Sequencer data: a client that predates it (or a partial POST) may omit the key entirely.
    // Keep the stored sequences untouched in that case instead of archiving them.
    if !doc.contains_key("sequences") {
        if let Some(prev) = old_obj.as_ref().and_then(|o| o.get("sequences")) {
            doc.insert("sequences".into(), prev.clone());
        }
    }

    for key in COLLECTIONS {
        let incoming_list = as_object_list(doc.get(key))?;
        let old_list = match old_obj.as_ref() {
            Some(o) => as_object_list(o.get(key))?,
            None => Vec::new(),
        };
        let old_map = index_by_id(&old_list);
        let prefix = prefixes(key);
        let mut seen: HashSet<String> = HashSet::new();
        let mut new_list: Vec<Value> = Vec::new();

        for item in incoming_list {
            let mut map = match item {
                Value::Object(m) => m,
                _ => return Err(format!("{key} 的項目必須是物件")),
            };
            ensure_id(&mut map, prefix);
            if let Some(id) = map.get("id").and_then(|v| v.as_str()) {
                seen.insert(id.to_string());
            }
            new_list.push(Value::Object(map));
        }

        for (oid, old_item) in old_map {
            if !seen.contains(&oid) {
                let mut kept = match old_item {
                    Value::Object(m) => m,
                    other => {
                        new_list.push(other);
                        continue;
                    }
                };
                kept.insert("archived".into(), Value::Bool(true));
                kept.insert("updated".into(), Value::String(today()));
                new_list.push(Value::Object(kept));
            }
        }
        doc.insert(key.into(), Value::Array(new_list));
    }

    if let Some(Value::Array(cats)) = doc.get_mut("categories") {
        for cat in cats {
            if let Value::Object(c) = cat {
                if !c.contains_key("assistant_use") {
                    let is_user = c.get("source").and_then(|v| v.as_str()) == Some("user");
                    c.insert("assistant_use".into(), Value::Bool(!is_user));
                }
                c.entry("archived".to_string()).or_insert(json!(false));
                c.entry("source".to_string())
                    .or_insert_with(|| Value::String("user".into()));
                c.entry("name".to_string())
                    .or_insert_with(|| Value::String(String::new()));
                c.entry("notes".to_string())
                    .or_insert_with(|| Value::String(String::new()));
            }
        }
    }

    for key in ["subcategories", "entries", "templates", "characters", "sequences"] {
        if let Some(Value::Array(items)) = doc.get_mut(key) {
            for item in items {
                if let Value::Object(m) = item {
                    m.entry("archived".to_string()).or_insert(json!(false));
                    m.entry("source".to_string())
                        .or_insert_with(|| Value::String("user".into()));
                }
            }
        }
    }

    // Library fields (all optional): group (string), favorite (bool), created (date / ISO time), order (number).
    // Do not invent `order` here: a missing value means “unranked” and Custom sort lists those first.
    // Stamp `created` once: keep the stored value, else the old `updated`, else now for brand-new ids.
    for key in ["templates", "characters", "sequences"] {
        let old_list = match old_obj.as_ref() {
            Some(o) => as_object_list(o.get(key))?,
            None => Vec::new(),
        };
        let old_map = index_by_id(&old_list);
        let has_old = old_obj.is_some();
        if let Some(Value::Array(items)) = doc.get_mut(key) {
            for item in items {
                if let Value::Object(m) = item {
                    let has_created = matches!(m.get("created"), Some(Value::String(s)) if !s.is_empty());
                    if has_created {
                        continue;
                    }
                    let non_empty = |v: Option<&Value>| -> Option<String> {
                        v.and_then(|x| x.as_str()).filter(|s| !s.is_empty()).map(|s| s.to_string())
                    };
                    let id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let stamp = match old_map.get(&id) {
                        Some(prev) => non_empty(prev.get("created"))
                            .or_else(|| non_empty(prev.get("updated")))
                            .or_else(|| non_empty(m.get("updated"))),
                        None if has_old => Some(now_iso()),
                        None => non_empty(m.get("updated")),
                    };
                    m.insert("created".into(), Value::String(stamp.unwrap_or_else(today)));
                }
            }
        }
    }

    // Sequences: ordered template ids. `current` is optional (missing = not started).
    if let Some(Value::Array(seqs)) = doc.get_mut("sequences") {
        for s in seqs {
            if let Value::Object(m) = s {
                m.entry("name".to_string())
                    .or_insert_with(|| Value::String(String::new()));
                if !matches!(m.get("items"), Some(Value::Array(_))) {
                    m.insert("items".into(), json!([]));
                }
            }
        }
    }

    if let Some(Value::Array(chars)) = doc.get_mut("characters") {
        for ch in chars {
            if let Value::Object(c) = ch {
                let age_missing = match c.get("age") {
                    None | Some(Value::Null) => true,
                    Some(Value::String(s)) if s.is_empty() => true,
                    _ => false,
                };
                if age_missing {
                    c.insert("age".into(), json!(19));
                }
                c.entry("traits".to_string()).or_insert_with(|| json!([]));
                c.entry("lora_trigger".to_string())
                    .or_insert_with(|| Value::String(String::new()));
                c.entry("name".to_string())
                    .or_insert_with(|| Value::String(String::new()));
                c.entry("notes".to_string())
                    .or_insert_with(|| Value::String(String::new()));
            }
        }
    }

    Ok(Value::Object(doc))
}

fn atomic_write(path: &Path, doc: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("無法建立資料夾: {e}"))?;
    }
    let text = serde_json::to_string_pretty(doc).map_err(|e| format!("序列化失敗: {e}"))?;
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, text + "\n").map_err(|e| format!("寫入暫存檔失敗: {e}"))?;
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("寫入失敗: {e}")
    })?;
    Ok(())
}

#[derive(Serialize, Deserialize, Clone)]
pub struct SaveResult {
    pub ok: bool,
    pub updated: String,
    pub backup: Option<String>,
    pub counts: HashMap<String, usize>,
}

pub fn save(incoming: Value) -> Result<SaveResult, String> {
    let _g = lock();
    let path = data_file()?;
    let old = if path.is_file() { Some(load_unlocked()?) } else { None };
    let doc = normalize_document(incoming, old)?;
    let backup_name = backup(&path)?;
    atomic_write(&path, &doc)?;
    let updated = doc
        .get("meta")
        .and_then(|m| m.get("updated"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut counts = HashMap::new();
    for key in COLLECTIONS {
        let n = doc.get(key).and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
        counts.insert(key.to_string(), n);
    }
    Ok(SaveResult {
        ok: true,
        updated,
        backup: backup_name,
        counts,
    })
}

pub fn export_text() -> Result<String, String> {
    let doc = load()?;
    serde_json::to_string_pretty(&doc).map_err(|e| format!("序列化失敗: {e}"))
}
