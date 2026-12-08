#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auth;
mod dictionary;
mod http_api;

use std::time::{Duration, Instant};

use dictionary::{data_file, export_text, load, save};
use tauri::{Emitter, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_updater::UpdaterExt;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--smoke-test") {
        match smoke_test() {
            Ok(msg) => {
                println!("{msg}");
                return;
            }
            Err(err) => {
                eprintln!("smoke-test failed: {err}");
                std::process::exit(1);
            }
        }
    }

    let self_check = args.iter().any(|a| a == "--self-check" || a == "--selfcheck");

    let port = match http_api::start_server() {
        Ok(port) => port,
        Err(err) => {
            let _ = show_error(&format!("無法啟動本機 API：{err}"));
            std::process::exit(1);
        }
    };

    let mut url = format!("http://127.0.0.1:{port}/");
    if self_check {
        url.push_str("?selfcheck=1");
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            load_dictionary,
            save_dictionary,
            export_dictionary_text,
            import_dictionary,
            app_version,
            check_update,
            install_update
        ])
        .setup(move |app| {
            let mut builder = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External(url.parse().expect("url")),
            )
            .title("Prompt Studio")
            .inner_size(1400.0, 900.0)
            .min_inner_size(800.0, 640.0)
            .resizable(true)
            .visible(true);

            if self_check {
                builder = builder.inner_size(900.0, 700.0);
            }

            builder.build()?;

            if self_check {
                let handle = app.handle().clone();
                std::thread::spawn(move || {
                    wait_for_self_check(&handle);
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("無法啟動 Prompt Studio");
}

fn wait_for_self_check(handle: &tauri::AppHandle) {
    let started = Instant::now();
    loop {
        if let Some(report) = http_api::take_self_check() {
            let ok = report.get("ok").and_then(|v| v.as_bool()).unwrap_or(false)
                && report
                    .get("suggestions")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    > 0
                && report
                    .get("entries")
                    .and_then(|v| v.as_u64())
                    .unwrap_or(0)
                    > 0;
            handle.exit(if ok { 0 } else { 1 });
            return;
        }
        if started.elapsed() > Duration::from_secs(20) {
            if let Ok(root) = dictionary::studio_root() {
                let path = root.join("data").join("self-check.json");
                if !path.is_file() {
                    let _ = std::fs::write(
                        path,
                        "{\"ok\":false,\"error\":\"timeout waiting for UI self-check\"}\n",
                    );
                }
            }
            handle.exit(2);
            return;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
}

fn show_error(msg: &str) -> Result<(), ()> {
    if let Ok(root) = dictionary::studio_root() {
        let path = root.join("data").join("ui.log");
        let line = format!("startup error: {msg}\n");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
            .and_then(|mut f| {
                use std::io::Write;
                f.write_all(line.as_bytes())
            });
    }
    Ok(())
}

fn smoke_test() -> Result<String, String> {
    let path = data_file()?;
    let doc = load()?;
    let result = save(doc)?;
    Ok(format!(
        "ok path={} backup={} entries={}",
        path.display(),
        result.backup.unwrap_or_else(|| "(none)".into()),
        result.counts.get("entries").copied().unwrap_or(0)
    ))
}

#[tauri::command]
fn load_dictionary() -> Result<serde_json::Value, String> {
    load()
}

#[tauri::command]
fn save_dictionary(doc: serde_json::Value) -> Result<dictionary::SaveResult, String> {
    let result = save(doc)?;
    http_api::REVISION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(result)
}

#[tauri::command]
fn export_dictionary_text() -> Result<String, String> {
    export_text()
}

#[tauri::command]
fn import_dictionary(doc: serde_json::Value) -> Result<dictionary::SaveResult, String> {
    let result = save(doc)?;
    http_api::REVISION.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    Ok(result)
}

#[tauri::command]
fn app_version(app: tauri::AppHandle) -> String {
    app.package_info().version.to_string()
}

/// Checks the signed update feed (GitHub Releases latest.json). Never installs anything by itself.
#[tauri::command]
async fn check_update(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    let current = app.package_info().version.to_string();
    let updater = app.updater().map_err(|e| e.to_string())?;
    match updater.check().await.map_err(|e| e.to_string())? {
        Some(u) => Ok(serde_json::json!({
            "available": true,
            "current": current,
            "version": u.version,
            "notes": u.body,
            "date": u.date.map(|d| d.to_string()),
        })),
        None => Ok(serde_json::json!({ "available": false, "current": current })),
    }
}

/// Downloads + verifies the signature + installs, then restarts. Only runs when the user clicks update.
/// User data (data\ folder) lives outside the install dir and is not touched.
#[tauri::command]
async fn install_update(app: tauri::AppHandle) -> Result<(), String> {
    let updater = app.updater().map_err(|e| e.to_string())?;
    let Some(update) = updater.check().await.map_err(|e| e.to_string())? else {
        return Err("already_latest".into());
    };
    let received = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
    let started = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let h_chunk = app.clone();
    let rec_chunk = received.clone();
    let started_chunk = started.clone();
    let h_done = app.clone();
    let rec_done = received.clone();
    update
        .download_and_install(
            move |chunk, total| {
                let chunk = chunk as u64;
                if started_chunk
                    .compare_exchange(
                        false,
                        true,
                        std::sync::atomic::Ordering::Relaxed,
                        std::sync::atomic::Ordering::Relaxed,
                    )
                    .is_ok()
                {
                    let _ = h_chunk.emit(
                        "updater-download",
                        serde_json::json!({
                            "event": "Started",
                            "chunkLength": 0,
                            "contentLength": total,
                            "received": 0u64,
                        }),
                    );
                }
                let rec = rec_chunk.fetch_add(chunk, std::sync::atomic::Ordering::Relaxed) + chunk;
                let _ = h_chunk.emit(
                    "updater-download",
                    serde_json::json!({
                        "event": "Progress",
                        "chunkLength": chunk,
                        "contentLength": total,
                        "received": rec,
                    }),
                );
            },
            move || {
                let rec = rec_done.load(std::sync::atomic::Ordering::Relaxed);
                let _ = h_done.emit(
                    "updater-download",
                    serde_json::json!({
                        "event": "Finished",
                        "chunkLength": 0,
                        "contentLength": None::<u64>,
                        "received": rec,
                    }),
                );
            },
        )
        .await
        .map_err(|e| e.to_string())?;
    app.restart();
}
