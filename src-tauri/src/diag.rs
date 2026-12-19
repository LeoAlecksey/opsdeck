//! Diagnostics: a log file (tauri-plugin-log, rotated), panics with backtraces, slow synchronous
//! commands (they run on the UI thread) and a watchdog that records UI freezes together with the
//! command that was running at that moment.

use crate::store::err;
use std::{
    collections::VecDeque,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{AppHandle, Manager};

const SLOW_COMMAND: Duration = Duration::from_millis(200);
const FREEZE: u64 = 2000; // ms
/// Размер одного файла журнала и сколько старых файлов хранит ротация.
const LOG_MAX_BYTES: u128 = 5_000_000;
const LOG_KEEP_FILES: usize = 5;

static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
static LAST_TICK: AtomicU64 = AtomicU64::new(0);
/// Synchronous command being executed right now (on the UI thread), for freeze reports.
static CURRENT: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// Последние запросы интерфейса: (команда, когда вернулась, сколько держала поток).
/// Зависания чаще всего случаются не внутри команды, а сразу после неё — в том, что она запустила
/// (буфер обмена, окно, нативная панель), и тогда сама команда в отчёте уже не видна.
static RECENT: Mutex<VecDeque<(String, u64, u64)>> = Mutex::new(VecDeque::new());
const RECENT_KEEP: usize = 8;

fn now_ms() -> u64 {
    START.get_or_init(Instant::now).elapsed().as_millis() as u64
}

/// Filters, limits and rotation shared by the app logger and the rotation test.
fn log_builder(max_bytes: u128, keep_files: usize) -> tauri_plugin_log::Builder {
    use tauri_plugin_log::RotationStrategy;
    tauri_plugin_log::Builder::new()
        .clear_targets()
        .level(log::LevelFilter::Info)
        // chatty dependencies: keep their warnings only
        .level_for("tao", log::LevelFilter::Warn)
        .level_for("wry", log::LevelFilter::Warn)
        // kube_client logs every failed request at ERROR without context ("client error (Connect)"),
        // hundreds of lines while a cluster is unreachable; k8s.rs logs failures with the context itself
        .level_for("kube_client", log::LevelFilter::Off)
        .level_for("kube_runtime", log::LevelFilter::Warn)
        .level_for("hyper_util", log::LevelFilter::Warn)
        .level_for("reqwest", log::LevelFilter::Warn)
        // arboard пишет одно и то же предупреждение при каждой инициализации буфера обмена на
        // Wayland без ext-data-control: он молча переходит на X11, и делать с этим нечего
        .level_for("arboard", log::LevelFilter::Error)
        .max_file_size(max_bytes)
        .rotation_strategy(RotationStrategy::KeepSome(keep_files))
}

/// Log plugin: file in the app log dir (rotated, 5 files × 5 MB) + stdout in dev.
pub fn log_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    use tauri_plugin_log::{Target, TargetKind};
    log_builder(LOG_MAX_BYTES, LOG_KEEP_FILES)
        .target(Target::new(TargetKind::LogDir { file_name: Some(crate::profile::log_name(crate::profile::current())) }))
        .target(Target::new(TargetKind::Stdout))
        .build()
}

/// Panics go to the log with a backtrace (then the default hook still prints them).
pub fn install_panic_hook() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("PANIC: {info}\n{}", std::backtrace::Backtrace::force_capture());
        default(info);
    }));
}

/// Wraps the generated command handler: tracks the running sync command and logs slow ones.
pub fn track<F>(handler: F) -> impl Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static
where
    F: Fn(tauri::ipc::Invoke) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        let cmd = invoke.message.command().to_string();
        let started = Instant::now();
        *CURRENT.lock().unwrap() = Some((cmd.clone(), started));
        let handled = handler(invoke);
        CURRENT.lock().unwrap().take();
        // async commands return right away; a long time here means work on the UI thread
        let took = started.elapsed();
        if took > SLOW_COMMAND {
            log::warn!("slow command on UI thread: {cmd} took {} ms", took.as_millis());
        }
        {
            let mut recent = RECENT.lock().unwrap();
            if recent.len() == RECENT_KEEP {
                recent.pop_front();
            }
            recent.push_back((cmd, now_ms(), took.as_millis() as u64));
        }
        handled
    }
}

/// Что интерфейс просил перед зависанием, новое первым: «clip_read 0,4 с назад (2 мс)».
fn recent_commands(now: u64) -> String {
    let recent = RECENT.lock().unwrap();
    let list: Vec<String> = recent
        .iter()
        .rev()
        .take(5)
        .map(|(cmd, at, took)| format!("{cmd} {:.1} с назад ({took} мс)", now.saturating_sub(*at) as f64 / 1000.0))
        .collect();
    if list.is_empty() {
        "команд не было".into()
    } else {
        list.join(", ")
    }
}

/// Every 500 ms asks the UI thread to tick; if it doesn't for 2 s, logs a freeze once and
/// what was running, then logs when it recovers.
pub fn start_watchdog(app: AppHandle) {
    LAST_TICK.store(now_ms(), Ordering::Relaxed);
    std::thread::spawn(move || {
        let mut frozen_since: Option<u64> = None;
        loop {
            std::thread::sleep(Duration::from_millis(500));
            let _ = app.run_on_main_thread(|| LAST_TICK.store(now_ms(), Ordering::Relaxed));
            let lag = now_ms().saturating_sub(LAST_TICK.load(Ordering::Relaxed));
            match frozen_since {
                None if lag > FREEZE => {
                    let running = CURRENT
                        .lock()
                        .unwrap()
                        .as_ref()
                        .map(|(c, t)| format!("{c} (идёт {} мс)", t.elapsed().as_millis()))
                        .unwrap_or_else(|| "нет синхронной команды (JS/рендеринг или системный вызов GTK)".into());
                    log::error!(
                        "UI FREEZE: главный поток не отвечает {lag} мс; выполняется: {running}; до этого: {}",
                        recent_commands(now_ms())
                    );
                    frozen_since = Some(LAST_TICK.load(Ordering::Relaxed));
                }
                Some(since) if lag < 600 => {
                    log::warn!("UI recovered after ~{} ms", now_ms().saturating_sub(since));
                    frozen_since = None;
                }
                _ => {}
            }
        }
    });
}

// ---------- commands ----------

/// Errors from the web UI (uncaught exceptions, failed actions shown as red toasts).
#[tauri::command]
pub fn log_ui(level: String, message: String) {
    let msg: String = message.chars().take(4000).collect();
    match level.as_str() {
        "error" => log::error!(target: "ui", "{msg}"),
        "warn" => log::warn!(target: "ui", "{msg}"),
        _ => log::info!(target: "ui", "{msg}"),
    }
}

fn log_file(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    Ok(app.path().app_log_dir().map_err(err)?.join(format!("{}.log", crate::profile::log_name(crate::profile::current()))))
}

#[tauri::command]
pub fn logs_open(app: AppHandle) -> Result<(), String> {
    let dir = app.path().app_log_dir().map_err(err)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    crate::store::open_with_system(&dir.to_string_lossy())
}

/// Last lines of the current log (for the viewer in settings), newest last.
#[tauri::command]
pub async fn logs_tail(app: AppHandle, lines: Option<usize>, only_problems: Option<bool>) -> Result<String, String> {
    let path = log_file(&app)?;
    let n = lines.unwrap_or(200).min(5000);
    let only = only_problems.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        let text = std::fs::read_to_string(&path).unwrap_or_default();
        let picked: Vec<&str> = text
            .lines()
            .filter(|l| !only || l.contains("[ERROR]") || l.contains("[WARN]") || l.contains("PANIC") || l.contains("FREEZE"))
            .collect();
        Ok(picked[picked.len().saturating_sub(n)..].join("\n"))
    })
    .await
    .map_err(err)?
}

#[tauri::command]
pub fn logs_path(app: AppHandle) -> Result<String, String> {
    Ok(log_file(&app)?.to_string_lossy().into_owned())
}

#[derive(serde::Serialize)]
pub struct LogsInfo {
    pub path: String,
    pub size: u64,
}

/// Total size of one profile's log files (active + rotated) in the log directory. Other profiles
/// write next to it (`opsdeck-<id>.log`), so only this profile's exact name and `<name>_` prefix count.
fn profile_log_size(dir: &std::path::Path, name: &str) -> u64 {
    let active = format!("{name}.log");
    let prefix = format!("{name}_");
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter_map(|e| {
            let file = e.file_name();
            let file = file.to_string_lossy();
            let ours = file == active
                || (file.starts_with(&prefix) && (file.ends_with(".log") || file.ends_with(".log.bak")));
            if !ours {
                return None;
            }
            e.metadata().ok().filter(|m| m.is_file()).map(|m| m.len())
        })
        .sum()
}

/// Path of the active log file and the total size of this profile's log files.
#[tauri::command]
pub fn logs_info(app: AppHandle) -> Result<LogsInfo, String> {
    let path = log_file(&app)?;
    let size = path
        .parent()
        .map(|dir| profile_log_size(dir, &crate::profile::log_name(crate::profile::current())))
        .unwrap_or(0);
    Ok(LogsInfo { path: path.to_string_lossy().into_owned(), size })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("opsdeck-diag-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn profile_log_size_counts_only_this_profiles_files() {
        let dir = temp_dir("size");
        fs::write(dir.join("opsdeck.log"), b"1234567890").unwrap();
        fs::write(dir.join("opsdeck_2026-10-14_12-00-00.log"), b"01234567890123456789").unwrap();
        fs::write(dir.join("opsdeck_2026-10-14_12-00-01.log.bak"), b"12345").unwrap();
        fs::write(dir.join("opsdeck-stage.log"), b"not ours").unwrap();
        fs::write(dir.join("opsdeck-stage_2026-10-14_12-00-00.log"), b"not ours").unwrap();
        fs::write(dir.join("opsdeck_notes.txt"), b"not a log").unwrap();
        fs::write(dir.join("other.log"), b"other").unwrap();
        fs::create_dir(dir.join("opsdeck_dir.log")).unwrap();

        assert_eq!(profile_log_size(&dir, "opsdeck"), 35);
        assert_eq!(profile_log_size(&dir, "opsdeck-stage"), 16);
        assert_eq!(profile_log_size(&dir.join("missing"), "opsdeck"), 0);
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn log_rotation_limits_files_and_total_size() {
        use tauri_plugin_log::{Target, TargetKind};

        let dir = temp_dir("rotation");
        let app = tauri::test::mock_app();
        let max_bytes = 240u128;
        let keep_files = 2usize;
        let builder = log_builder(max_bytes, keep_files).target(Target::new(TargetKind::Folder {
            path: dir.clone(),
            file_name: Some("rotation".into()),
        }));
        let (_plugin, _level, logger) = builder.split(app.handle()).unwrap();

        for i in 0..8 {
            let message = format!("record-{i:02}-{}", "x".repeat(60));
            let args = format_args!("{message}");
            let record = log::Record::builder()
                .args(args)
                .level(log::Level::Error)
                .target("diag-test")
                .build();
            logger.log(&record);
        }
        logger.flush();
        drop(logger);

        let files: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_file())
            .collect();
        assert_eq!(files.len(), keep_files + 1, "active + rotated files: {files:?}");
        let total: u64 = files.iter().map(|p| fs::metadata(p).unwrap().len()).sum();
        assert!(total <= (max_bytes as u64) * (keep_files as u64 + 1), "total {total} exceeds the limit");
        let all: String = files.iter().map(|p| fs::read_to_string(p).unwrap()).collect();
        assert!(!all.contains("record-00"), "oldest rotated file must be removed");
        assert!(all.contains("record-07"), "latest record stays in the active file");
        assert!(dir.join("rotation.log").is_file());
        fs::remove_dir_all(&dir).ok();
    }
}
