//! PTY sessions: the terminal tabs and the AI side panel (claude, codex, ...) both run here.

use base64::{engine::general_purpose::STANDARD, Engine};
use crate::events;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{mpsc, Arc, Condvar, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};

struct Session {
    master: Box<dyn MasterPty + Send>,
    /// Input is queued for a per-session writer thread: writing to a pty may block, and
    /// the UI thread must not wait for it while holding the sessions lock.
    input: InputHandle,
    child: Box<dyn Child + Send + Sync>,
    recorder: Recorder,
    /// How much of the reader's output the UI has consumed; also stops the reader when the session ends.
    output: Arc<OutputFlow>,
    /// Метка окна, которое завело сессию: когда окно закрывается, его оболочки надо погасить.
    owner: String,
}

struct InputHandle {
    tx: mpsc::Sender<String>,
}

/// Writes queued input to the pty in order, outside the sessions lock and off the UI thread.
/// Returns the writer so a test can inspect an in-memory sink; in production the result is dropped.
fn writer_loop<W: Write>(mut writer: W, rx: mpsc::Receiver<String>) -> W {
    while let Ok(chunk) = rx.recv() {
        if writer.write_all(chunk.as_bytes()).is_err() {
            break;
        }
    }
    writer
}

/// The terminal consumes output asynchronously: without a byte budget a command like `yes` would
/// fill the webview event queue faster than xterm can draw it. The reader pauses after this many
/// bytes until the UI acknowledges them.
const MAX_UNACKED: usize = 1024 * 1024;
/// A disposed tab stops acknowledging; continuing at a slow pace beats hanging the shell forever.
/// The budget still holds, so a broken consumer cannot grow memory without bound.
const ACK_TIMEOUT: Duration = Duration::from_secs(5);
/// Small reads are joined into one event: a command like `yes` otherwise turns every 16 KB read
/// into a separate base64 string and IPC message. The pause is short enough that typing still
/// echoes immediately, and the reader's byte budget keeps the queue bounded meanwhile.
const OUTPUT_BATCH_BYTES: usize = 32 * 1024;
const OUTPUT_BATCH_DELAY: Duration = Duration::from_millis(12);

struct OutputFlow {
    state: Mutex<FlowState>,
    ready: Condvar,
    limit: usize,
    timeout: Duration,
}

struct FlowState {
    unacked: usize,
    closed: bool,
}

impl OutputFlow {
    fn new(limit: usize) -> Self {
        Self { state: Mutex::new(FlowState { unacked: 0, closed: false }), ready: Condvar::new(), limit, timeout: ACK_TIMEOUT }
    }

    #[cfg(test)]
    fn with_timeout(limit: usize, timeout: Duration) -> Self {
        Self { state: Mutex::new(FlowState { unacked: 0, closed: false }), ready: Condvar::new(), limit, timeout }
    }

    fn sent(&self, bytes: usize) {
        let mut state = self.state.lock().unwrap();
        state.unacked = state.unacked.saturating_add(bytes);
    }

    /// The UI has parsed this many bytes, so the reader may produce more.
    fn ack(&self, bytes: usize) {
        let mut state = self.state.lock().unwrap();
        state.unacked = state.unacked.saturating_sub(bytes);
        drop(state);
        self.ready.notify_one();
    }

    /// The session is gone: unblock the reader so it can stop reading its pty.
    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        drop(state);
        self.ready.notify_one();
    }

    fn is_closed(&self) -> bool {
        self.state.lock().unwrap().closed
    }

    /// Blocks the reader thread (never the UI thread) while the webview is behind. If the UI stops
    /// acknowledging for `timeout`, drop the accounting and let the next chunk through: the tab may
    /// already be gone, and a shell must not wait forever for an ack that will never come.
    fn wait_budget(&self) {
        let mut state = self.state.lock().unwrap();
        let deadline = std::time::Instant::now() + self.timeout;
        while state.unacked >= self.limit && !state.closed {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                state.unacked = 0;
                break;
            }
            let (next, _) = self.ready.wait_timeout(state, left).unwrap();
            state = next;
        }
    }
}

/// Reads the pty and hands each chunk to `on_chunk`, pausing when the consumer falls behind.
fn pump_output<R: Read>(mut reader: R, flow: &OutputFlow, mut on_chunk: impl FnMut(&[u8])) {
    let mut buf = [0u8; 16384];
    loop {
        flow.wait_budget();
        if flow.is_closed() {
            break;
        }
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                // count before emitting: an ack may arrive while `on_chunk` is still running
                flow.sent(n);
                on_chunk(&buf[..n]);
            }
        }
    }
    flow.close();
}

/// Joins consecutive reads into one event. With an empty batch it blocks, so an idle terminal does
/// not wake up every few milliseconds; once the first read arrives, it waits a little for company.
fn emit_chunks(rx: mpsc::Receiver<Vec<u8>>, mut emit: impl FnMut(&[u8])) {
    let mut batch: Vec<u8> = Vec::with_capacity(OUTPUT_BATCH_BYTES);
    loop {
        let next = if batch.is_empty() {
            rx.recv().map_err(|_| mpsc::RecvTimeoutError::Disconnected)
        } else {
            rx.recv_timeout(OUTPUT_BATCH_DELAY)
        };
        match next {
            Ok(chunk) => {
                batch.extend_from_slice(&chunk);
                if batch.len() >= OUTPUT_BATCH_BYTES {
                    emit(&batch);
                    batch.clear();
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                emit(&batch);
                batch.clear();
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                if !batch.is_empty() {
                    emit(&batch);
                }
                return;
            }
        }
    }
}

/// Session log shared with the reader thread; `None` while not recording.
type Recorder = std::sync::Arc<Mutex<Option<Recording>>>;

struct Recording {
    text: PlainText<std::fs::File>,
    path: std::path::PathBuf,
}

impl Recording {
    /// Terminal output → readable text: escape sequences removed, CRLF → LF, bare CR dropped.
    fn write(&mut self, bytes: &[u8]) {
        self.text.write(bytes);
    }
    fn finish(mut self) -> std::path::PathBuf {
        let _ = writeln!(self.text.out, "\n# --- запись остановлена {} ---", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"));
        let _ = self.text.flush();
        self.path
    }
}

/// Strips terminal escapes from a stream. The parser keeps its state between writes, so a sequence
/// split by a read boundary is removed whole; the line writer gives the log the latest complete
/// lines without a flush after every chunk.
struct PlainText<W: Write> {
    out: std::io::LineWriter<W>,
    parser: vte::Parser,
}

impl<W: Write> PlainText<W> {
    fn new(out: W) -> Self {
        Self { out: std::io::LineWriter::new(out), parser: vte::Parser::new() }
    }

    fn write(&mut self, bytes: &[u8]) {
        let mut sink = PlainSink { out: &mut self.out };
        self.parser.advance(&mut sink, bytes);
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.out.flush()
    }

    #[cfg(test)]
    fn into_inner(self) -> W {
        self.out.into_inner().ok().expect("writing to a Vec<u8> cannot fail")
    }
}

/// Printable characters, tabs and line feeds go to the log; escape sequences and the rest of the
/// control bytes do not.
struct PlainSink<'a, W: Write> {
    out: &'a mut std::io::LineWriter<W>,
}

impl<W: Write> vte::Perform for PlainSink<'_, W> {
    fn print(&mut self, c: char) {
        let mut buf = [0u8; 4];
        let _ = self.out.write_all(c.encode_utf8(&mut buf).as_bytes());
    }

    fn execute(&mut self, byte: u8) {
        if byte == b'\n' || byte == b'\t' {
            let _ = self.out.write_all(&[byte]);
        }
    }
}

#[derive(Default)]
pub struct PtyState {
    sessions: Mutex<HashMap<String, Session>>,
}

#[derive(Deserialize)]
pub struct SpawnRequest {
    id: String,
    program: Option<String>,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    cols: u16,
    rows: u16,
}

/// What actually runs in the pane: for a plain tab the backend picks the shell (Settings → Windows),
/// so the UI learns it here (AI context, splitting a WSL pane).
#[derive(Serialize)]
pub struct Launched {
    program: String,
    args: Vec<String>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

/// Windows passes its environment to WSL only for the variables listed in WSLENV
/// (`NAME/flags`, `:`-separated; `/l` = list of paths, translated to /mnt/c/... form).
/// The user's own WSLENV entries are kept.
fn wslenv(existing: Option<&str>, names: &[&str]) -> String {
    let mut out: Vec<String> = existing
        .unwrap_or_default()
        .split(':')
        .filter(|s| !s.is_empty())
        .map(String::from)
        .collect();
    for n in names {
        let name = n.split('/').next().unwrap_or(n);
        if !out.iter().any(|e| e.split('/').next() == Some(name)) {
            out.push(n.to_string());
        }
    }
    out.join(":")
}

#[tauri::command]
pub fn pty_spawn(app: AppHandle, window: tauri::WebviewWindow, state: State<PtyState>, req: SpawnRequest) -> Result<Launched, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows: req.rows, cols: req.cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;

    let plain_shell = req.program.is_none();
    // Windows: the shell chosen in Settings (PowerShell 7, Git Bash, cmd, WSL…)
    let chosen = if plain_shell { crate::winshell::chosen(&crate::settings::load().term_shell) } else { None };
    let mut req = req;
    if let Some(sh) = &chosen {
        req.args = Some([sh.args.clone(), req.args.unwrap_or_default()].concat());
    }
    let program = chosen.map(|s| s.program).or(req.program.clone()).unwrap_or_else(default_shell);
    let mut cmd = CommandBuilder::new(&program);
    // fish, eza, git внутри AppImage цепляли бы библиотеки из образа (см. host_env)
    crate::process::host_env_pty(&mut cmd);
    if plain_shell {
        // best effort: without integration the tab still works, just without command blocks
        let _ = shell_integration(&program, &mut cmd);
    }
    let is_ssh = std::path::Path::new(&program).file_stem().is_some_and(|n| n == "ssh");
    if is_ssh {
        // lets the resource bar reuse this session's connection (see sysmon.rs)
        cmd.args(crate::sysmon::ssh_master_opts());
    }
    let launched = Launched {
        program: program.clone(),
        args: req.args.clone().unwrap_or_default(),
    };
    cmd.args(req.args.unwrap_or_default());
    let cwd = req.cwd.map(Into::into).or_else(dirs::home_dir);
    if let Some(cwd) = cwd {
        cmd.cwd(cwd);
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "OpsDeck");
    if let Some(port) = crate::ide::port() {
        // lets `claude` started in this terminal find OpsDeck's IDE bridge
        cmd.env("CLAUDE_CODE_SSE_PORT", port.to_string());
        cmd.env("ENABLE_IDE_INTEGRATION", "true");
    }
    let kubeconfig = crate::k8s::terminal_kubeconfig();
    if let Some(kc) = &kubeconfig {
        cmd.env("KUBECONFIG", kc);
    }
    let env = req.env.unwrap_or_default();
    if std::path::Path::new(&program)
        .file_stem()
        .is_some_and(|n| n.eq_ignore_ascii_case("wsl"))
    {
        // the IDE bridge (CLAUDE_CODE_SSE_PORT) is left out: it listens on Windows' 127.0.0.1,
        // which WSL 2 reaches only in mirrored networking mode
        let mut names: Vec<&str> = vec!["TERM", "COLORTERM", "TERM_PROGRAM"];
        if kubeconfig.is_some() || env.contains_key("KUBECONFIG") {
            names.push("KUBECONFIG/l");
        }
        names.extend(
            env.keys()
                .map(String::as_str)
                .filter(|k| *k != "KUBECONFIG"),
        );
        cmd.env(
            "WSLENV",
            wslenv(std::env::var("WSLENV").ok().as_deref(), &names),
        );
    }
    for (k, v) in env {
        cmd.env(k, v);
    }

    let child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);

    let reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;
    let (input_tx, input_rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        drop(writer_loop(writer, input_rx));
    });

    let id = req.id.clone();
    let recorder: Recorder = Default::default();
    let rec = recorder.clone();
    let output = Arc::new(OutputFlow::new(MAX_UNACKED));
    let reader_output = output.clone();
    let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // the reader and the Windows exit watcher both report the end; only the first one counts
    let finish = {
        let (app, id, rec, ended) = (app.clone(), id.clone(), rec.clone(), ended.clone());
        move || {
            if ended.swap(true, std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            if let Some(r) = rec.lock().unwrap().take() {
                let _ = app.emit(&events::pty_record(&id), r.finish().to_string_lossy().into_owned());
            }
            let _ = app.emit(&events::pty_exit(&id), ());
        }
    };
    if cfg!(windows) {
        watch_exit(app.clone(), id.clone(), finish.clone());
    }

    state
        .sessions
        .lock()
        .unwrap()
        .insert(req.id, Session { master: pair.master, input: InputHandle { tx: input_tx }, output, child, recorder, owner: window.label().to_string() });

    // Start the reader only after the session is visible: the first pty-data may be acknowledged
    // immediately, and an ack that arrives before insertion would be lost.
    std::thread::spawn(move || {
        let flow = reader_output;
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let emitter = {
            let (app, id) = (app.clone(), id.clone());
            std::thread::spawn(move || {
                emit_chunks(rx, |bytes| {
                    // base64 keeps multi-byte UTF-8 sequences split across reads intact
                    let _ = app.emit(&events::pty_data(&id), STANDARD.encode(bytes));
                });
            })
        };
        pump_output(reader, &flow, |bytes| {
            if let Some(r) = rec.lock().unwrap().as_mut() {
                r.write(bytes);
            }
            let _ = tx.send(bytes.to_vec());
        });
        drop(tx);
        // the last batch goes out before pty-exit, so the tail of the output is not lost
        let _ = emitter.join();
        finish();
    });

    Ok(launched)
}

/// ConPTY keeps the output pipe open after the shell exits (`exit` in PowerShell), so the reader
/// never sees EOF. Poll the child instead; dropping the session closes the pseudo console.
fn watch_exit(app: AppHandle, id: String, finish: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(300));
        let state = app.state::<PtyState>();
        let mut sessions = state.sessions.lock().unwrap();
        let Some(s) = sessions.get_mut(&id) else { return }; // killed from the UI
        if matches!(s.child.try_wait(), Ok(Some(_))) {
            let s = sessions.remove(&id);
            if let Some(s) = s.as_ref() {
                s.output.close();
            }
            drop(sessions);
            finish();
            drop(s); // may block until ConPTY flushes: off the lock
            return;
        }
    });
}

/// $SHELL on Unix; PowerShell on Windows.
fn default_shell() -> String {
    #[cfg(windows)]
    return "powershell.exe".into();
    #[cfg(not(windows))]
    std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into())
}

const BASH_SI: &str = include_str!("../shell/bash-integration.sh");
const ZSH_ENV: &str = include_str!("../shell/zshenv");
const ZSH_RC: &str = include_str!("../shell/zshrc");
const PWSH_SI: &str = include_str!("../shell/powershell-integration.ps1");

/// Hooks OSC 133/7 marks into bash (--rcfile), zsh (ZDOTDIR) or PowerShell (dot-sourced after the
/// profile) so the UI can build command blocks and suggest commands.
fn shell_integration(program: &str, cmd: &mut CommandBuilder) -> Result<(), String> {
    let dir = crate::store::config_dir()?.join("shell");
    std::fs::create_dir_all(&dir).map_err(err)?;
    // by stem, lowercase: "bash.exe" from Git for Windows, "pwsh.exe", "PowerShell.exe"
    let stem = std::path::Path::new(program).file_stem().and_then(|n| n.to_str()).unwrap_or_default().to_lowercase();
    match Some(stem.as_str()) {
        Some("powershell" | "pwsh") => {
            let ps1 = dir.join("powershell-integration.ps1");
            std::fs::write(&ps1, PWSH_SI).map_err(err)?;
            // the profile still loads (no -NoProfile); Bypass only for this process, for our script
            cmd.args(["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-Command"]);
            cmd.arg(format!(". '{}'", ps1.to_string_lossy().replace('\'', "''")));
        }
        Some("bash") => {
            let rc = dir.join("bash-integration.sh");
            std::fs::write(&rc, BASH_SI).map_err(err)?;
            cmd.args(["--rcfile".as_ref(), rc.as_os_str(), "-i".as_ref()]);
        }
        Some("zsh") => {
            let zdir = dir.join("zsh");
            std::fs::create_dir_all(&zdir).map_err(err)?;
            std::fs::write(zdir.join(".zshenv"), ZSH_ENV).map_err(err)?;
            std::fs::write(zdir.join(".zshrc"), ZSH_RC).map_err(err)?;
            if let Ok(orig) = std::env::var("ZDOTDIR") {
                cmd.env("OPSDECK_ORIG_ZDOTDIR", orig);
            }
            cmd.env("OPSDECK_SI_DIR", &zdir);
            cmd.env("ZDOTDIR", &zdir);
            if cfg!(target_os = "macos") {
                cmd.arg("-l"); // like Terminal.app: /etc/zprofile and ~/.zprofile set up PATH
            }
        }
        _ => return Ok(()),
    }
    cmd.env("OPSDECK_SHELL_INTEGRATION", "1");
    if let Some(cp) = crate::sysmon::control_path() {
        cmd.env("OPSDECK_SSH_CP", cp); // used by the ssh() wrapper in the shell integration
    }
    Ok(())
}

#[tauri::command]
pub fn pty_write(state: State<PtyState>, id: String, data: String) -> Result<(), String> {
    // The mutex covers only the lookup and the hand-off to the session's writer thread;
    // writing to the pty itself happens there, so a busy shell cannot stall the UI thread.
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such pty")?;
    s.input.tx.send(data).map_err(|_| "no such pty".to_string())
}

/// The terminal has parsed `bytes` from `pty-data-<id>`; the reader may send more.
#[tauri::command]
pub fn pty_ack(state: State<PtyState>, id: String, bytes: usize) -> Result<(), String> {
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such pty")?;
    s.output.ack(bytes);
    Ok(())
}

#[tauri::command]
pub fn pty_resize(state: State<PtyState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let sessions = state.sessions.lock().unwrap();
    let s = sessions.get(&id).ok_or("no such pty")?;
    s.master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)
}

#[tauri::command]
pub fn pty_kill(state: State<PtyState>, id: String) -> Result<(), String> {
    let session = state.sessions.lock().unwrap().remove(&id);
    // killing waits for the shell to react to SIGHUP (~200 ms): not on the UI thread
    if let Some(mut s) = session {
        s.output.close();
        std::thread::spawn(move || {
            let _ = s.child.kill();
            let _ = s.child.wait(); // reap: no zombie shells
            drop(s);
        });
    }
    Ok(())
}

/// Сессии этого окна. Отдельной функцией, чтобы правило проверялось тестом: метка окна должна
/// совпадать целиком, иначе «main» забрало бы с собой и сессии окна «main-2».
fn owned_by<'a>(sessions: impl Iterator<Item = (&'a str, &'a str)>, label: &str) -> Vec<String> {
    sessions.filter(|(_, owner)| *owner == label).map(|(id, _)| id.to_string()).collect()
}

/// Вкладку забрало другое окно: сессия теперь его, и закрытие прежнего её не погасит. Без этого
/// перенос вкладки оставлял бы оболочку за окном, которого уже нет.
#[tauri::command]
pub fn pty_adopt(window: tauri::WebviewWindow, state: State<PtyState>, id: String) -> Result<(), String> {
    let mut sessions = state.sessions.lock().unwrap();
    let s = sessions.get_mut(&id).ok_or("no such pty")?;
    s.owner = window.label().to_string();
    // The previous window may have left output unacknowledged; the new one gets a fresh budget,
    // otherwise the reader could wait for acks from a terminal that is already gone.
    s.output.ack(usize::MAX);
    Ok(())
}

/// Окно закрылось: его оболочки больше никому не видны, а процессы жили бы до выхода из
/// приложения. Вкладки главного окна это не затрагивает — у них своя метка.
pub fn kill_window(state: &PtyState, label: &str) {
    let closed: Vec<Session> = {
        let mut sessions = state.sessions.lock().unwrap();
        let ids = owned_by(sessions.iter().map(|(id, s)| (id.as_str(), s.owner.as_str())), label);
        ids.iter().filter_map(|id| sessions.remove(id)).collect()
    };
    for mut s in closed {
        s.output.close();
        std::thread::spawn(move || {
            let _ = s.child.kill();
            let _ = s.child.wait(); // reap: no zombie shells
            drop(s);
        });
    }
}

fn records_dir() -> Result<std::path::PathBuf, String> {
    let base = dirs::document_dir().or_else(dirs::home_dir).ok_or("no home dir")?;
    let dir = base.join("OpsDeck").join("sessions");
    std::fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir)
}

/// Start writing this terminal's output to a text file; returns its path.
#[tauri::command]
pub async fn pty_record_start(app: AppHandle, id: String, title: String) -> Result<String, String> {
    // Already recording? Return the path without touching the disk again.
    if let Some(path) = {
        let state = app.state::<PtyState>();
        let sessions = state.sessions.lock().unwrap();
        let s = sessions.get(&id).ok_or("no such pty")?;
        let path = s.recorder.lock().unwrap().as_ref().map(|r| r.path.to_string_lossy().into_owned());
        path
    } {
        return Ok(path);
    }

    // Creating the file and writing the header may wait for a slow disk.
    let (path, file) = tauri::async_runtime::spawn_blocking(move || {
        let now = chrono::Local::now();
        let safe: String = title.chars().map(|c| if c.is_alphanumeric() || matches!(c, '-' | '_' | '.') { c } else { '_' }).take(40).collect();
        let path = records_dir()?.join(format!("{}_{}.log", now.format("%Y-%m-%d_%H-%M-%S"), safe.trim_matches('_')));
        let mut file = std::fs::File::create(&path).map_err(err)?;
        crate::store::restrict(&path, 0o600)?;
        // the header goes in before the parser takes over the file
        let _ = writeln!(file, "# OpsDeck — запись терминала «{title}», начата {}\n", now.format("%Y-%m-%d %H:%M:%S"));
        Ok::<_, String>((path, file))
    })
    .await
    .map_err(err)??;

    let state = app.state::<PtyState>();
    let sessions = state.sessions.lock().unwrap();
    let Some(s) = sessions.get(&id) else {
        // The tab was closed while the file was being created: don't leave an empty log behind.
        drop(sessions);
        let _ = std::fs::remove_file(&path);
        return Err("no such pty".into());
    };
    let mut rec = s.recorder.lock().unwrap();
    if let Some(r) = rec.as_ref() {
        // Another start won the race; keep its recording and remove the file we prepared.
        let existing = r.path.to_string_lossy().into_owned();
        drop(rec);
        drop(sessions);
        let _ = std::fs::remove_file(&path);
        return Ok(existing);
    }
    *rec = Some(Recording { text: PlainText::new(file), path: path.clone() });
    Ok(path.to_string_lossy().into_owned())
}

/// Stop recording; returns the log path (None if it wasn't recording).
#[tauri::command]
pub async fn pty_record_stop(app: AppHandle, id: String) -> Option<String> {
    let recording = {
        let state = app.state::<PtyState>();
        let sessions = state.sessions.lock().unwrap();
        let recording = sessions.get(&id)?.recorder.lock().unwrap().take()?;
        recording
    };
    // finish flushes the file; waiting for the disk is not the UI's job
    tauri::async_runtime::spawn_blocking(move || recording.finish().to_string_lossy().into_owned()).await.ok()
}

#[tauri::command]
pub fn pty_records_open() -> Result<(), String> {
    crate::store::open_with_system(&records_dir()?.to_string_lossy())
}

/// Names the shell can run (commands in PATH, aliases, functions, builtins, keywords) for
/// highlighting the command line as it's typed. Asks the user's shell itself (so aliases from
/// ~/.bashrc / ~/.zshrc count), with a 4 s limit; falls back to scanning PATH.
#[tauri::command]
pub async fn shell_commands() -> Vec<String> {
    tauri::async_runtime::spawn_blocking(|| {
        let mut names = from_shell().unwrap_or_default();
        if names.is_empty() {
            names = path_commands();
        }
        names.sort_unstable();
        names.dedup();
        names
    })
    .await
    .unwrap_or_default()
}

#[cfg(unix)]
fn from_shell() -> Option<Vec<String>> {
    use std::{io::Read, process::Stdio, time::Duration};
    let shell = default_shell();
    let script = if shell.ends_with("zsh") {
        "print -rl -- ${(k)commands} ${(k)aliases} ${(k)functions} ${(k)builtins} ${(k)reswords}"
    } else if shell.ends_with("bash") {
        "compgen -c"
    } else {
        return None;
    };
    let mut child = std::process::Command::new(&shell)
        .args(["-ic", script])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut out = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = out.read_to_string(&mut s);
        s
    });
    let deadline = std::time::Instant::now() + Duration::from_secs(4);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if std::time::Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let text = reader.join().ok()?;
    Some(text.lines().map(str::trim).filter(|l| !l.is_empty()).map(String::from).collect())
}

#[cfg(not(unix))]
fn from_shell() -> Option<Vec<String>> {
    None
}

fn path_commands() -> Vec<String> {
    let exts: Vec<String> = if cfg!(windows) {
        std::env::var("PATHEXT").unwrap_or(".EXE;.CMD;.BAT;.PS1".into()).split(';').map(|e| e.to_lowercase()).collect()
    } else {
        Vec::new()
    };
    let Some(path) = std::env::var_os("PATH") else { return Vec::new() };
    std::env::split_paths(&path)
        .filter_map(|d| std::fs::read_dir(d).ok())
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if cfg!(windows) {
                let lower = name.to_lowercase();
                exts.iter().find(|x| lower.ends_with(x.as_str())).map(|x| name[..name.len() - x.len()].to_string())
            } else {
                Some(name)
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    use std::time::Duration;

    /// A writer whose first write blocks until the test opens the gate.
    struct GateWriter {
        started: mpsc::Sender<()>,
        gate: mpsc::Receiver<()>,
        out: Vec<u8>,
        blocked: bool,
    }

    impl Write for GateWriter {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            if !self.blocked {
                self.blocked = true;
                let _ = self.started.send(());
                let _ = self.gate.recv();
            }
            self.out.extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    struct FailingWriter;

    impl Write for FailingWriter {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "gone"))
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn writer_loop_writes_chunks_in_order() {
        let (tx, rx) = mpsc::channel::<String>();
        let t = std::thread::spawn(move || writer_loop(Vec::new(), rx));
        for chunk in ["one", "two", "три"] {
            tx.send(chunk.to_string()).unwrap();
        }
        drop(tx);
        assert_eq!(String::from_utf8(t.join().unwrap()).unwrap(), "onetwoтри");
    }

    // The regression: a stalled pty must not stall whoever puts input into the queue.
    #[test]
    fn enqueue_does_not_wait_for_a_stalled_writer() {
        let (tx, rx) = mpsc::channel::<String>();
        let (started_tx, started_rx) = mpsc::channel::<()>();
        let (gate_tx, gate_rx) = mpsc::channel::<()>();
        let writer = GateWriter { started: started_tx, gate: gate_rx, out: Vec::new(), blocked: false };
        let t = std::thread::spawn(move || writer_loop(writer, rx));

        tx.send("first".into()).unwrap();
        started_rx.recv_timeout(Duration::from_secs(2)).expect("the writer did not start");

        // The writer is blocked in write_all now. Queueing more input must still return.
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let tx2 = tx.clone();
        std::thread::spawn(move || {
            for _ in 0..10_000 {
                tx2.send("x".repeat(64)).unwrap();
            }
            done_tx.send(()).unwrap();
        });
        done_rx.recv_timeout(Duration::from_secs(2)).expect("enqueue blocked on a stalled writer");

        gate_tx.send(()).unwrap();
        drop(tx);
        let writer = t.join().unwrap();
        assert!(writer.out.starts_with(b"first"));
        assert_eq!(writer.out.len(), 5 + 10_000 * 64);
    }

    #[test]
    fn a_failed_write_closes_the_queue() {
        let (tx, rx) = mpsc::channel::<String>();
        let t = std::thread::spawn(move || writer_loop(FailingWriter, rx));
        tx.send("x".into()).unwrap();
        t.join().unwrap();
        assert!(tx.send("y".into()).is_err(), "the writer thread must drop its receiver");
    }

    #[test]
    fn writer_loop_stops_when_channel_closes() {
        let (tx, rx) = mpsc::channel::<String>();
        let t = std::thread::spawn(move || writer_loop(Vec::new(), rx));
        tx.send("bye".into()).unwrap();
        drop(tx);
        assert_eq!(t.join().unwrap(), b"bye");
    }

    #[test]
    fn output_waits_for_acknowledgement() {
        let flow = Arc::new(OutputFlow::with_timeout(100, Duration::from_secs(2)));
        flow.sent(100);
        let waiting = flow.clone();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let t = std::thread::spawn(move || {
            waiting.wait_budget();
            done_tx.send(()).unwrap();
        });
        assert!(done_rx.recv_timeout(Duration::from_millis(100)).is_err(), "the reader did not wait for the UI");
        flow.ack(50);
        done_rx.recv_timeout(Duration::from_secs(2)).expect("an ack must release the reader");
        t.join().unwrap();
    }

    #[test]
    fn closing_a_session_releases_a_waiting_reader() {
        let flow = Arc::new(OutputFlow::with_timeout(100, Duration::from_secs(60)));
        flow.sent(100);
        let waiting = flow.clone();
        let (done_tx, done_rx) = mpsc::channel::<()>();
        let t = std::thread::spawn(move || {
            waiting.wait_budget();
            done_tx.send(()).unwrap();
        });
        flow.close();
        done_rx.recv_timeout(Duration::from_secs(2)).expect("a closed session must release the reader");
        t.join().unwrap();
    }

    #[test]
    fn a_stalled_ui_resumes_after_the_timeout() {
        let flow = OutputFlow::with_timeout(100, Duration::from_millis(30));
        flow.sent(100);
        let start = std::time::Instant::now();
        flow.wait_budget();
        assert!(start.elapsed() >= Duration::from_millis(20), "the reader did not wait at all");
        flow.wait_budget(); // the accounting was dropped, so no second wait
    }

    struct ChunkReader {
        chunk: Vec<u8>,
        eof: Arc<std::sync::atomic::AtomicBool>,
        reads: Arc<std::sync::atomic::AtomicUsize>,
    }

    impl Read for ChunkReader {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.eof.load(std::sync::atomic::Ordering::SeqCst) {
                return Ok(0);
            }
            self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let n = self.chunk.len().min(buf.len());
            buf[..n].copy_from_slice(&self.chunk[..n]);
            Ok(n)
        }
    }

    // The reader must stop at the budget instead of draining a fast command into memory.
    #[test]
    fn reader_pauses_while_the_ui_is_behind() {
        let chunk = 16;
        let flow = Arc::new(OutputFlow::with_timeout(2 * chunk, Duration::from_secs(2)));
        let eof = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reads = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let reader = ChunkReader { chunk: vec![b'x'; chunk], eof: eof.clone(), reads: reads.clone() };
        let reader_flow = flow.clone();
        let (emitted_tx, emitted_rx) = mpsc::channel::<()>();
        let pump = std::thread::spawn(move || {
            pump_output(reader, &reader_flow, |_| emitted_tx.send(()).unwrap());
        });

        emitted_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        emitted_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(emitted_rx.recv_timeout(Duration::from_millis(100)).is_err(), "the reader ignored the budget");
        assert_eq!(reads.load(std::sync::atomic::Ordering::SeqCst), 2);

        flow.ack(chunk);
        emitted_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(emitted_rx.recv_timeout(Duration::from_millis(100)).is_err(), "one ack must open exactly one more chunk");

        eof.store(true, std::sync::atomic::Ordering::SeqCst);
        flow.ack(chunk);
        pump.join().unwrap();
    }

    #[test]
    fn closing_a_window_takes_only_its_own_shells() {
        let sessions = [("pty1", "main"), ("pty2", "main"), ("pty-pop-terminal-1", "pop-terminal"), ("pty-main-2-1", "main-2")];
        let mut mine = owned_by(sessions.iter().copied(), "pop-terminal");
        assert_eq!(mine, ["pty-pop-terminal-1"]);
        mine = owned_by(sessions.iter().copied(), "main");
        mine.sort();
        assert_eq!(mine, ["pty1", "pty2"]);
        assert!(owned_by(sessions.iter().copied(), "pop-k8s").is_empty());
    }

    #[test]
    fn wslenv_adds_names_and_keeps_users_own() {
        assert_eq!(wslenv(None, &["TERM", "KUBECONFIG/l"]), "TERM:KUBECONFIG/l");
        assert_eq!(wslenv(Some(""), &["TERM"]), "TERM");
        assert_eq!(
            wslenv(Some("GOPATH/l:USERPROFILE/p"), &["TERM"]),
            "GOPATH/l:USERPROFILE/p:TERM"
        );
        // the user's flags win over ours
        assert_eq!(
            wslenv(Some("KUBECONFIG/up"), &["TERM", "KUBECONFIG/l"]),
            "KUBECONFIG/up:TERM"
        );
    }

    // The regression: every 16 KB read was its own base64 event; small reads must share one event.
    #[test]
    fn small_output_reads_share_one_event() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        for piece in ["one", " ", "two"] {
            tx.send(piece.as_bytes().to_vec()).unwrap();
        }
        drop(tx);
        let mut got: Vec<Vec<u8>> = Vec::new();
        emit_chunks(rx, |bytes| got.push(bytes.to_vec()));
        assert_eq!(got, [b"one two".to_vec()]);
    }

    #[test]
    fn a_full_batch_is_emitted_before_the_tail() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        let half = vec![b'x'; OUTPUT_BATCH_BYTES / 2];
        tx.send(half.clone()).unwrap();
        tx.send(half.clone()).unwrap();
        tx.send(half).unwrap();
        drop(tx);
        let mut sizes: Vec<usize> = Vec::new();
        emit_chunks(rx, |bytes| sizes.push(bytes.len()));
        assert_eq!(sizes, [OUTPUT_BATCH_BYTES, OUTPUT_BATCH_BYTES / 2]);
    }

    #[test]
    fn the_last_batch_is_flushed_when_the_reader_ends() {
        let (tx, rx) = mpsc::channel::<Vec<u8>>();
        tx.send(b"bye".to_vec()).unwrap();
        drop(tx);
        let mut got: Vec<Vec<u8>> = Vec::new();
        emit_chunks(rx, |bytes| got.push(bytes.to_vec()));
        assert_eq!(got, [b"bye".to_vec()]);
    }

    /// The reader hands output over in 16 KB chunks: an escape sequence cut in half must still be
    /// removed whole, or the log shows its tail as text.
    #[test]
    fn the_session_log_strips_an_escape_sequence_split_between_reads() {
        let mut log = PlainText::new(Vec::new());
        log.write(b"\x1b[3");
        log.write(b"2mgreen\x1b[0m\r\n");
        log.write(b"tab\there\n");
        assert_eq!(String::from_utf8(log.into_inner()).unwrap(), "green\ntab\there\n");
    }

    #[test]
    fn the_session_log_keeps_a_utf8_character_split_between_reads() {
        let mut log = PlainText::new(Vec::new());
        log.write(b"d\xd0");
        log.write(b"\xb4\n");
        assert_eq!(String::from_utf8(log.into_inner()).unwrap(), "dд\n");
    }
}
