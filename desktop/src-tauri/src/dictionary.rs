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


const COLLECTIONS: [&str; 5] = [
    "categories",
    "subcategories",
    "entries",
    "templates",
    "characters",
];

fn prefixes(key: &str) -> &'static str {
    match key {
        "categories" => "cat_user",
        "subcategories" => "sub_user",
        "entries" => "e_user",
        "templates" => "t_user",
        "characters" => "c_user",
        _ => "item",
    }
}

pub fn studio_root() -> Result<PathBuf, String> {
    if let Ok(p) = std::env::var("PROMPT_STUDIO_ROOT") {
        let p = PathBuf::from(p);
        if dir_has_dictionary(&p) {
            return Ok(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.to_path_buf());
            // dest\PromptStudio.exe
            // desktop\src-tauri\target\release\prompt-studio.exe -> walk up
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

    Err("找不到 data\\dictionary.json 或 data\\dictionary.sample.json。請把捷徑的工作目錄設成提示詞工作室資料夾（資料夾內需有 data）。".into())
}

fn dir_has_dictionary(dir: &Path) -> bool {
    let data = dir.join("data");
    data.join("dictionary.json").is_file() || data.join("dictionary.sample.json").is_file()
}

pub fn data_file() -> Result<PathBuf, String> {
    Ok(studio_root()?.join("data").join("dictionary.json"))
}

pub fn readable_dictionary_file() -> Result<PathBuf, String> {
    let root = studio_root()?;
    let primary = root.join("data").join("dictionary.json");
    if primary.is_file() {
        return Ok(primary);
    }
    let sample = root.join("data").join("dictionary.sample.json");
    if sample.is_file() {
        return Ok(sample);
    }
    Err("找不到 data\\dictionary.json 或 data\\dictionary.sample.json。請把捷徑的工作目錄設成提示詞工作室資料夾（資料夾內需有 data）。".into())
}

fn old_dir() -> Result<PathBuf, String> {
    Ok(studio_root()?.join("data").join("_old"))
}

pub fn load() -> Result<Value, String> {
    let _g = lock();
    load_unlocked()
}

fn load_unlocked() -> Result<Value, String> {
    let path = readable_dictionary_file()?;
    let text = fs::read_to_string(&path).map_err(|e| format!("讀取失敗 {}: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| format!("JSON 解析失敗: {e}"))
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

    for key in ["subcategories", "entries", "templates", "characters"] {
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
