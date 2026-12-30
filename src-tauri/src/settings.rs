//! App settings (paths to KeePass db, Obsidian vault, WinBox) + discovery of likely candidates.

use crate::store;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const FILE: &str = "settings.json";

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
pub struct Settings {
    pub keepass_path: String,
    pub keepass_keyfile: String,
    pub keepass_lock_minutes: u64,
    /// once unlocked, stay unlocked until OpsDeck exits (auto-lock minutes are ignored)
    pub keepass_keep_open: bool,
    pub passbolt_lock_minutes: u64,
    /// once unlocked, stay unlocked until OpsDeck exits (auto-lock minutes are ignored)
    pub passbolt_keep_open: bool,
    pub obsidian_vault: String,
    pub winbox_path: String,
    /// Also list contexts from ~/.kube/config and $KUBECONFIG (off: OpsDeck uses only its own store).
    pub k8s_include_system: bool,
    /// Folders whose kubeconfig files are listed as clusters, read in place (like Freelens' sync, #44)
    pub k8s_dirs: Vec<String>,
    /// check GitHub Releases for a newer version at startup
    pub update_auto_check: bool,
    pub update_auto_install: bool,
    /// External AI server is used only when explicitly enabled.
    pub ai_remote_enabled: bool,
    pub ai_host: String,
    pub ai_port: String,
    pub ai_model: String,
    /// Comes from the UI when the user types a new key; kept in the OS keyring, never written to
    /// settings.json and never sent back to the UI.
    #[serde(skip_serializing)]
    pub ai_api_key: String,
    /// for the UI: a key is saved in the keyring
    #[serde(skip_deserializing)]
    pub ai_key_saved: bool,
    /// Windows: the shell for new terminal tabs ("" = PowerShell); see winshell.rs
    pub term_shell: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            keepass_path: String::new(),
            keepass_keyfile: String::new(),
            keepass_lock_minutes: 15,
            keepass_keep_open: true,
            passbolt_lock_minutes: 15,
            passbolt_keep_open: true,
            obsidian_vault: String::new(),
            winbox_path: String::new(),
            k8s_include_system: false,
            k8s_dirs: Vec::new(),
            update_auto_check: true,
            update_auto_install: false,
            ai_remote_enabled: false,
            ai_host: String::new(),
            ai_port: String::new(),
            ai_model: String::new(),
            ai_api_key: String::new(),
            ai_key_saved: false,
            term_shell: String::new(),
        }
    }
}

/// settings.json is read on every terminal spawn and on many section commands, so the parsed copy is
/// kept while the file stays the same. The stamp is what makes a save from the dialog, from another
/// window or a hand edit show up on the next call.
pub fn load() -> Settings {
    let Ok(path) = store::config_dir().map(|d| d.join(FILE)) else { return Settings::default() };
    let stamp = store::stamp(&path);
    let mut cache = CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(settings) = cached(cache.as_ref(), &path, &stamp) {
        return settings;
    }
    let settings: Settings = store::load_json(FILE).unwrap_or_default();
    *cache = Some((path, stamp, settings.clone()));
    settings
}

/// `(path, size + mtime, parsed settings)` of the last read.
type Cache = Option<(PathBuf, store::Stamp, Settings)>;

static CACHE: Mutex<Cache> = Mutex::new(None);

/// The cached settings when they came from this very file and it has not changed since.
fn cached(cache: CacheRef<'_>, path: &Path, stamp: &store::Stamp) -> Option<Settings> {
    let (cached_path, cached_stamp, settings) = cache?;
    (cached_path == path && cached_stamp == stamp).then(|| settings.clone())
}

type CacheRef<'a> = Option<&'a (PathBuf, store::Stamp, Settings)>;

#[tauri::command]
pub async fn settings_get() -> Settings {
    tauri::async_runtime::spawn_blocking(filled).await.unwrap_or_default()
}

/// Keyring entry of the external AI server's API key.
const AI_KEY: &str = "ai-api-key";

/// The external AI server's API key ("" when none).
pub fn ai_api_key() -> String {
    store::secret_get(AI_KEY).unwrap_or_default()
}

/// Forget the external AI server's API key.
#[tauri::command]
pub async fn ai_key_clear() {
    // a keyring call may wait for the OS keychain to unlock: not on the UI thread
    let _ = tauri::async_runtime::spawn_blocking(|| store::secret_delete(AI_KEY)).await;
}

fn filled() -> Settings {
    let mut s = from_file();
    // a key saved in plain text by an earlier build: move it to the keyring
    if !s.ai_api_key.trim().is_empty() && store::secret_set(AI_KEY, s.ai_api_key.trim()).is_ok() {
        s.ai_api_key.clear();
        let _ = store::save_json(FILE, &s);
    }
    s.ai_key_saved = store::secret_get(AI_KEY).is_some();
    s
}

/// settings.json, pre-filled on first run. Never touches the OS keyring: the backend reads settings
/// on timers and on every typing pause (notes, tasks, command hints), and on Linux each keyring call
/// is a D-Bus session that may pop up the unlock dialog.
fn from_file() -> Settings {
    let mut s = load();
    // first run: pre-fill from what's on disk so things work without visiting settings
    let first_run = !store::exists(FILE);
    // новое окружение: заметки по умолчанию те же, что в основном, дальше их можно сменить здесь
    if first_run && s.obsidian_vault.is_empty() {
        s.obsidian_vault = inherited_vault(store::load_main_json::<Settings>(FILE));
    }
    if first_run && (s.keepass_path.is_empty() || s.obsidian_vault.is_empty() || s.winbox_path.is_empty()) {
        let d = detect();
        if s.keepass_path.is_empty() {
            s.keepass_path = d.keepass.first().cloned().unwrap_or_default();
        }
        if s.obsidian_vault.is_empty() {
            s.obsidian_vault = d.obsidian.first().cloned().unwrap_or_default();
        }
        if s.winbox_path.is_empty() {
            s.winbox_path = d.winbox.first().cloned().unwrap_or_default();
        }
        // persist what was found so later `load()` calls don't need to rescan
        let _ = store::save_json(FILE, &s);
    }
    s
}

/// Папка заметок основного окружения для нового ("" — её нет).
fn inherited_vault(main: Option<Settings>) -> String {
    main.map(|m| m.obsidian_vault.trim().to_string()).unwrap_or_default()
}

/// Settings with auto-detected defaults filled in (may scan $HOME on first use), without the AI key:
/// `ai::provider_for` reads it from the keyring when the AI is actually called.
pub async fn current() -> Settings {
    match tauri::async_runtime::spawn_blocking(from_file).await {
        Ok(s) => s,
        Err(e) => {
            log::warn!("settings: reading in the background failed ({e}), using settings.json without first-run detection");
            load()
        }
    }
}

/// The slow half of `settings_set`, kept synchronous for callers that already run on a blocking
/// thread (notes' vault activation).
pub fn save(mut settings: Settings) -> Result<(), String> {
    // a newly typed key goes to the keyring; an empty field keeps the saved one
    let key = settings.ai_api_key.trim();
    if !key.is_empty() {
        store::secret_set(AI_KEY, key).map_err(|e| format!("не удалось сохранить API-ключ в хранилище паролей: {e}"))?;
    }
    if let Some(canon) = vault_dir(&settings.obsidian_vault) {
        let _ = crate::notes::remember(&canon, None);
        settings.obsidian_vault = canon;
    }
    store::save_json(FILE, &settings)?;
    // the stamp check alone would miss a save on a filesystem with a coarse clock
    CACHE.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take();
    Ok(())
}

#[tauri::command]
pub async fn settings_set(settings: Settings) -> Result<(), String> {
    // keyring + sync_all + two renames; a keyring unlock can wait for the user
    tauri::async_runtime::spawn_blocking(move || save(settings))
        .await
        .map_err(|e| format!("не удалось сохранить настройки в фоне: {e}"))?
}

/// The notes folder as an absolute path, if it exists. A folder that is missing now (an unmounted
/// network drive, a USB disk) is kept as typed: it must not block saving the other settings —
/// the Notes section explains what is wrong.
fn vault_dir(raw: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.is_empty() {
        return None;
    }
    let p = crate::editor::expand(raw);
    p.is_dir().then(|| p.canonicalize().map(crate::store::clean_path_buf).ok()).flatten().map(|c| c.to_string_lossy().into_owned())
}

#[derive(Serialize, Default)]
pub struct Detected {
    pub keepass: Vec<String>,
    pub obsidian: Vec<String>,
    pub winbox: Vec<String>,
}

/// Shallow scan of $HOME (depth 4, skipping hidden dirs and heavy trees).
fn scan(dir: &Path, depth: u32, out: &mut Detected) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(ft) = e.file_type() else { continue };
        if ft.is_dir() {
            if name == ".obsidian" {
                out.obsidian.push(dir.to_string_lossy().into_owned());
                continue;
            }
            if depth > 0 && !name.starts_with('.') && !matches!(name.as_str(), "node_modules" | "target" | "snap" | "venv" | ".venv") {
                scan(&p, depth - 1, out);
            }
        } else if name.ends_with(".kdbx") {
            out.keepass.push(p.to_string_lossy().into_owned());
        } else if is_winbox_name(&name) && crate::store::is_executable(&p) {
            out.winbox.push(p.to_string_lossy().into_owned());
        }
    }
}


pub fn detect() -> Detected {
    let mut out = Detected::default();
    for bin in ["WinBox", "winbox", "WinBox.exe", "winbox64.exe", "winbox.exe"] {
        if let Some(p) = std::env::var_os("PATH")
            .into_iter()
            .flat_map(|p| std::env::split_paths(&p).collect::<Vec<PathBuf>>())
            .map(|d| d.join(bin))
            .find(|p| crate::store::is_executable(p))
        {
            out.winbox.push(p.to_string_lossy().into_owned());
        }
    }
    if let Some(home) = dirs::home_dir() {
        scan(&home, 4, &mut out);
    }
    for v in [&mut out.keepass, &mut out.obsidian, &mut out.winbox] {
        v.sort();
        v.dedup();
    }
    out
}

#[tauri::command]
pub async fn settings_detect() -> Detected {
    tauri::async_runtime::spawn_blocking(detect).await.unwrap_or_default()
}

/// "WinBox" on Linux/macOS, "winbox64.exe" / "WinBox.exe" on Windows.
fn is_winbox_name(name: &str) -> bool {
    let n = name.to_lowercase();
    let stem = n.strip_suffix(".exe").unwrap_or(&n);
    stem == "winbox" || stem == "winbox64"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn winbox_names() {
        for ok in ["WinBox", "winbox64.exe", "WinBox.exe", "winbox"] {
            assert!(is_winbox_name(ok), "{ok}");
        }
        for bad in ["winbox.sh", "notwinbox", "winbox32.exe", ""] {
            assert!(!is_winbox_name(bad), "{bad}");
        }
    }

    /// The parsed settings are reused until the file changes: another profile's path or a saved file
    /// must not be served from the old copy.
    #[test]
    fn a_cached_read_is_used_only_while_the_file_is_unchanged() {
        let path = PathBuf::from("/home/u/.config/opsdeck/settings.json");
        let cache = Some((path.clone(), Some((120, None)), Settings::default()));
        assert!(cached(cache.as_ref(), &path, &Some((120, None))).is_some());
        assert!(cached(cache.as_ref(), &path, &Some((121, None))).is_none(), "a saved file is read again");
        assert!(cached(cache.as_ref(), &path, &None).is_none(), "a deleted file is not served from the cache");
        assert!(cached(cache.as_ref(), Path::new("/home/u/.config/opsdeck2/settings.json"), &Some((120, None))).is_none(), "another profile reads its own file");
        assert!(cached(None, &path, &Some((120, None))).is_none());
    }

    /// A settings.json edited by hand (not through the app) is picked up on the next read, not only
    /// after a restart.
    #[test]
    fn a_hand_edited_settings_file_is_read_again() {
        let _guard = store::SETTINGS_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        store::save_json(FILE, &Settings { keepass_path: "/home/u/one.kdbx".into(), ..Default::default() }).unwrap();
        assert_eq!(load().keepass_path, "/home/u/one.kdbx");
        let path = store::config_dir().unwrap().join(FILE);
        std::fs::write(&path, r#"{"keepass_path":"/home/u/two-longer.kdbx"}"#).unwrap();
        assert_eq!(load().keepass_path, "/home/u/two-longer.kdbx");
    }

    /// Saving through the app refreshes the cache even when the file keeps its size (a replaced
    /// path of the same length): the next terminal gets the new shell, not the old one.
    #[test]
    fn saving_settings_refreshes_the_cache() {
        let _guard = store::SETTINGS_TEST_LOCK.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        store::save_json(FILE, &Settings { keepass_path: "/home/u/aaa.kdbx".into(), ..Default::default() }).unwrap();
        assert_eq!(load().keepass_path, "/home/u/aaa.kdbx");
        save(Settings { keepass_path: "/home/u/bbb.kdbx".into(), ..Default::default() }).unwrap();
        assert_eq!(load().keepass_path, "/home/u/bbb.kdbx");
    }

    #[test]
    fn api_key_is_never_serialized() {
        let s = Settings { ai_api_key: "sk-secret".into(), ai_key_saved: true, ..Default::default() };
        let json = serde_json::to_string(&s).unwrap();
        assert!(!json.contains("sk-secret"), "the key must not reach settings.json or the UI");
        assert!(json.contains("\"ai_key_saved\":true"));
        // the UI sends the key on save; the saved flag is never trusted from outside
        let back: Settings = serde_json::from_str(r#"{"ai_api_key":"typed","ai_key_saved":true}"#).unwrap();
        assert_eq!(back.ai_api_key, "typed");
        assert!(!back.ai_key_saved);
    }

    /// Новое окружение по умолчанию работает с теми же заметками, что и основное.
    #[test]
    fn a_new_profile_shares_the_notes_folder() {
        let main = Settings { obsidian_vault: " /home/u/Notes ".into(), keepass_path: "/home/u/db.kdbx".into(), ..Default::default() };
        assert_eq!(inherited_vault(Some(main)), "/home/u/Notes");
        assert_eq!(inherited_vault(None), "");
    }

    #[test]
    fn notes_folder_without_keyring() {
        let _guard = store::SETTINGS_TEST_LOCK.lock();
        // the notes path is read on timers and typing pauses: no keyring for it
        let dir =
            std::env::temp_dir().join(format!("opsdeck-vault-no-keyring-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        store::save_json(
            FILE,
            &Settings {
                obsidian_vault: dir.to_string_lossy().into_owned(),
                ..Default::default()
            },
        )
        .unwrap();
        let before = store::KEYRING_CALLS.load(std::sync::atomic::Ordering::SeqCst);
        let got = tauri::async_runtime::block_on(crate::notes::vault()).unwrap();
        assert_eq!(
            store::KEYRING_CALLS.load(std::sync::atomic::Ordering::SeqCst),
            before,
            "the keyring was touched"
        );
        assert_eq!(got, store::clean_path_buf(dir.canonicalize().unwrap()));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn notes_folder_path() {
        // an existing folder becomes absolute; a missing one is not an error (and not rewritten)
        let dir = std::env::temp_dir().join(format!("opsdeck-vault-dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let got = vault_dir(&format!("  \"{}\"  ", dir.display())).unwrap();
        assert_eq!(std::path::PathBuf::from(&got), crate::store::clean_path_buf(dir.canonicalize().unwrap()), "absolute, without \\\\?\\ on Windows");
        assert_eq!(vault_dir("/nonexistent/path/for/sure/12345"), None);
        assert_eq!(vault_dir("   "), None);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
