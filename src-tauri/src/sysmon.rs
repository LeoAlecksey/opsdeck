//! Resource bar under the terminal: this machine (sysinfo) or, while the active tab is in an SSH
//! session, the remote Linux host. Remote numbers are read over the session's own connection:
//! OpsDeck starts ssh with ControlMaster, and the probe reuses that master (no second login,
//! works for password logins too).

use crate::store::err;
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};
use sysinfo::{DiskRefreshKind, Disks, System};
use tauri::{AppHandle, Manager, State};

#[derive(Default)]
pub struct SysState {
    sys: Mutex<Option<System>>,
    /// this machine's mount list and when it was read, see [`Mounts`]
    mounts: Mutex<Option<Mounts>>,
    /// last /proc/stat (busy, total) per remote target, for CPU% between two samples
    prev: Mutex<HashMap<String, (u64, u64)>>,
    /// monitoring board on Windows, which has no ControlMaster: a long-lived ssh per host
    sessions: crate::sysmon_session::Sessions,
}

/// `Disks::new_with_refreshed_list` walks every mount point, and the bar asks every 2.5 s. The list
/// changes rarely, so it is re-read once a minute; between reads only the home mount's free space
/// is refreshed (one cheap system call).
struct Mounts {
    disks: Disks,
    read: Instant,
    #[cfg(test)]
    reads: usize,
}

struct DiskUsage {
    mount: String,
    total: u64,
    used: u64,
}

impl Mounts {
    fn new() -> Self {
        Self {
            disks: Disks::new_with_refreshed_list(),
            read: Instant::now(),
            #[cfg(test)]
            reads: 1,
        }
    }

    fn usage(&mut self, home: &Path) -> Option<DiskUsage> {
        self.usage_at(home, Instant::now())
    }

    fn usage_at(&mut self, home: &Path, now: Instant) -> Option<DiskUsage> {
        if now.duration_since(self.read) >= MOUNTS_TTL {
            self.disks.refresh(true);
            self.read = now;
            #[cfg(test)]
            {
                self.reads += 1;
            }
        }
        let idx = covering_mount(
            self.disks.list().iter().enumerate().map(|(i, d)| (i, d.mount_point())),
            home,
        )?;
        let disk = &mut self.disks.list_mut()[idx];
        // free space moves every second; the disk's description does not
        disk.refresh_specifics(DiskRefreshKind::nothing().with_storage());
        let total = disk.total_space();
        Some(DiskUsage {
            mount: disk.mount_point().to_string_lossy().into_owned(),
            total,
            used: total.saturating_sub(disk.available_space()),
        })
    }
}

const MOUNTS_TTL: Duration = Duration::from_secs(60);

/// The longest mount point that contains `path`: home may be a separate mount, and `/` always fits.
fn covering_mount<'a>(mounts: impl Iterator<Item = (usize, &'a Path)>, path: &Path) -> Option<usize> {
    mounts
        .filter(|(_, m)| path.starts_with(m))
        .max_by_key(|(_, m)| m.as_os_str().len())
        .map(|(i, _)| i)
}

#[derive(Serialize, Default)]
pub struct Stats {
    host: String,
    remote: bool,
    cpu: Option<f32>,
    cores: usize,
    load: Option<[f64; 3]>,
    mem_used: u64,
    mem_total: u64,
    swap_used: u64,
    swap_total: u64,
    disk_mount: String,
    disk_used: u64,
    disk_total: u64,
    uptime: u64,
}

/// ControlPath shared by OpsDeck's ssh sessions and the probe (%C = hash of host/port/user).
/// A short path without spaces: the config dir on macOS is "Library/Application Support" (the space
/// broke ssh's option parsing) and sockets there must stay under 104 bytes.
pub fn control_path() -> Option<String> {
    let mut dir = match dirs::runtime_dir() {
        Some(run) => run.join("opsdeck"),
        None => dirs::home_dir()?.join(".opsdeck").join("run"),
    };
    // своё окружение — свои мастер-соединения: иначе второе окружение зашло бы на тот же хост
    // под тем же пользователем через сессию, открытую первым, с его ключом
    if let Some(id) = crate::profile::current() {
        dir = dir.join(crate::profile::short_tag(id));
    }
    std::fs::create_dir_all(&dir).ok()?;
    crate::store::restrict(&dir, 0o700).ok()?;
    Some(dir.join("ssh-%C").to_string_lossy().into_owned())
}

/// Options OpsDeck adds to interactive ssh so the resource probe can ride the same connection.
pub fn ssh_master_opts() -> Vec<String> {
    if cfg!(windows) {
        return Vec::new(); // Windows OpenSSH has no connection multiplexing
    }
    match control_path() {
        Some(cp) => vec![
            "-o".into(), "ControlMaster=auto".into(),
            "-o".into(), format!("ControlPath=\"{cp}\""),
            "-o".into(), "ControlPersist=60".into(),
        ],
        None => Vec::new(),
    }
}

// a sync command runs on the UI thread, and sysinfo blocks there: on Windows the first CPU refresh
// sets up PDH counters, ~200 ms
#[tauri::command]
pub async fn sys_local(app: AppHandle) -> Result<Stats, String> {
    tauri::async_runtime::spawn_blocking(move || local(&app.state::<SysState>()))
        .await
        .map_err(err)
}

fn local(state: &SysState) -> Stats {
    let mut guard = state.sys.lock().unwrap();
    let sys = guard.get_or_insert_with(System::new);
    // CPU usage is the delta since the previous call (the bar polls every 2.5 s)
    sys.refresh_cpu_usage();
    sys.refresh_memory();
    let load = System::load_average();
    // the disk holding the home directory (most relevant for "is my disk full")
    let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
    let disk = state.mounts.lock().unwrap().get_or_insert_with(Mounts::new).usage(&home);
    Stats {
        host: System::host_name().unwrap_or_default(),
        remote: false,
        cpu: Some(sys.global_cpu_usage()),
        cores: sys.cpus().len(),
        load: (!cfg!(windows)).then_some([load.one, load.five, load.fifteen]),
        mem_used: sys.used_memory(),
        mem_total: sys.total_memory(),
        swap_used: sys.used_swap(),
        swap_total: sys.total_swap(),
        disk_mount: disk.as_ref().map(|d| d.mount.clone()).unwrap_or_default(),
        disk_used: disk.as_ref().map(|d| d.used).unwrap_or(0),
        disk_total: disk.as_ref().map(|d| d.total).unwrap_or(0),
        uptime: System::uptime(),
    }
}

/// Only these ssh options are passed on to the probe. The one fixed `-o` value is generated by
/// our saved profiles; arbitrary `-o` remains forbidden so ProxyCommand/LocalCommand cannot run.
pub(crate) fn sanitize_ssh_args(args: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut it = args.iter();
    let mut dest = None;
    while let Some(a) = it.next() {
        match a.as_str() {
            "-p" | "-l" | "-i" | "-J" => {
                let v = it.next().ok_or("missing option value")?;
                if v.starts_with('-') {
                    return Err("bad option value".into());
                }
                out.extend([a.clone(), v.clone()]);
            }
            "-o" => {
                let v = it.next().ok_or("missing option value")?;
                if v != "IdentitiesOnly=yes" {
                    return Err("unsupported ssh -o value".into());
                }
                out.extend([a.clone(), v.clone()]);
            }
            s if s.starts_with('-') => return Err(format!("unsupported ssh option {s}")),
            s => {
                if dest.is_some() {
                    return Err("only one destination".into());
                }
                dest = Some(s.to_string());
            }
        }
    }
    let dest = dest.ok_or("no destination")?;
    out.push(dest);
    Ok(out)
}

const PROBE: &str = "cat /proc/loadavg; echo ---; nproc; echo ---; \
grep -E '^(MemTotal|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo; echo ---; \
df -Pk / | tail -1; echo ---; head -1 /proc/stat; echo ---; hostname; echo ---; cut -d' ' -f1 /proc/uptime";

#[tauri::command]
pub async fn sys_remote(state: State<'_, SysState>, args: Vec<String>) -> Result<Stats, String> {
    if cfg!(windows) {
        return Err("на Windows метрики удалённой машины недоступны".into());
    }
    let args = sanitize_ssh_args(&args)?;
    probe(&state, args, false).await.map_err(|e| match e {
        ProbeError::Auth => auth_hint(false),
        ProbeError::Other(e) => e,
    })
}

/// Monitoring board: one SSH host ("id:<profile>" or "alias:<~/.ssh/config Host>"). Logs in by key
/// (BatchMode, never asks for a password) or rides a session already open in OpsDeck, and keeps
/// its own shared connection for the next refresh.
#[tauri::command]
pub async fn mon_probe(state: State<'_, SysState>, target: String) -> Result<Stats, String> {
    let args = sanitize_ssh_args(&crate::ssh::probe_args(&target)?)?;
    probe(&state, args, true).await.map_err(|e| match e {
        ProbeError::Auth => auth_hint(true),
        ProbeError::Other(e) => e,
    })
}

enum ProbeError {
    Auth,
    Other(String),
}

/// Why the probe could not log in — in the words that fit this OS. OpenSSH for Windows has no connection
/// multiplexing (ControlMaster), so an open tab in OpsDeck cannot help there, and saying otherwise sent
/// people looking for a problem that is not theirs (#77).
fn auth_hint(board: bool) -> String {
    auth_hint_for(board, cfg!(windows))
}

/// Split out from [`auth_hint`] so both texts are checked by tests on any OS, not only where they show.
fn auth_hint_for(board: bool, windows: bool) -> String {
    if windows {
        let how = "нужен вход без пароля: ключ у хоста (ssh-copy-id) или ключ, добавленный в ssh-agent";
        return format!(
            "{how}. На Windows OpenSSH не умеет общее соединение (ControlMaster), поэтому открытая вкладка {} не помогает.",
            if board { "с этим хостом" } else { "терминала" }
        );
    }
    if board {
        "нет входа по ключу — добавьте ключ (ssh-copy-id) или откройте сессию с этим хостом в OpsDeck".into()
    } else {
        "нет общего соединения — метрики появятся для сессий, открытых в OpsDeck".into()
    }
}

async fn probe(state: &SysState, args: Vec<String>, keep: bool) -> Result<Stats, ProbeError> {
    let key = args.join(" ");
    let text = if keep && cfg!(windows) { session_probe(state, &key, &args).await? } else { oneshot_probe(&args, keep).await? };
    let mut prev = state.prev.lock().unwrap();
    parse_probe(&text, &key, &mut prev).ok_or_else(|| ProbeError::Other("не Linux или нет /proc".into()))
}

const SESSION_TIMEOUT: Duration = Duration::from_secs(12);

/// Board on Windows: the sample comes from the host's long-lived session (sysmon_session.rs)
/// instead of a new login every refresh.
async fn session_probe(state: &SysState, key: &str, args: &[String]) -> Result<String, ProbeError> {
    use crate::sysmon_session::{remote_loop, Failure};
    let ssh = || {
        let mut cmd = tokio::process::Command::new("ssh");
        cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-T"])
            .args(args)
            .arg(remote_loop(PROBE));
        crate::process::no_console_tokio(&mut cmd);
        cmd
    };
    state.sessions.sample(key, ssh, SESSION_TIMEOUT).await.map_err(|e| match e {
        Failure::Exited(e) => ssh_error(&e),
        Failure::Timeout => ProbeError::Other(format!("удалённая машина не ответила за {} с", SESSION_TIMEOUT.as_secs())),
        Failure::Other(e) => ProbeError::Other(e),
    })
}

async fn oneshot_probe(args: &[String], keep: bool) -> Result<String, ProbeError> {
    let mut cmd = tokio::process::Command::new("ssh");
    if !cfg!(windows) {
        let cp = control_path().ok_or(ProbeError::Other("no control path".into()))?;
        let master = if keep { "ControlMaster=auto" } else { "ControlMaster=no" };
        cmd.args(["-o", master, "-o", &format!("ControlPath=\"{cp}\"")]);
        if keep {
            cmd.args(["-o", "ControlPersist=120"]);
        }
    }
    cmd.args(["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-T"])
        .args(args)
        .arg(PROBE)
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    crate::process::no_console_tokio(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(if keep { 12 } else { 8 }), cmd.output())
        .await
        .map_err(|_| ProbeError::Other(format!("удалённая машина не ответила за {} с", if keep { 12 } else { 8 })))?
        .map_err(|e| ProbeError::Other(err(e)))?;
    if !out.status.success() {
        return Err(ssh_error(&String::from_utf8_lossy(&out.stderr)));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// What ssh's stderr says went wrong.
fn ssh_error(e: &str) -> ProbeError {
    if e.contains("Permission denied") || e.contains("batch mode") || e.contains("Control socket") || e.contains("Host key verification failed") {
        if e.contains("Host key verification failed") {
            ProbeError::Other("ключ хоста ещё не принят — подключитесь один раз из терминала".into())
        } else {
            ProbeError::Auth
        }
    } else {
        ProbeError::Other(e.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("ssh error").to_string())
    }
}

/// Output of PROBE → numbers. CPU% needs the previous sample of the same target.
fn parse_probe(text: &str, key: &str, prev: &mut HashMap<String, (u64, u64)>) -> Option<Stats> {
    let text = text.replace("\r\n", "\n");
    let parts: Vec<&str> = text.split("---\n").collect();
    if parts.len() < 7 {
        return None;
    }
    let nums = |s: &str| s.split_whitespace().filter_map(|x| x.parse::<f64>().ok()).collect::<Vec<_>>();
    let l = nums(parts[0]);
    let mut meminfo: HashMap<&str, u64> = HashMap::new();
    for line in parts[2].lines() {
        let mut f = line.split_whitespace();
        if let (Some(k), Some(v)) = (f.next(), f.next()) {
            meminfo.insert(k.trim_end_matches(':'), v.parse::<u64>().unwrap_or(0) * 1024);
        }
    }
    let df: Vec<&str> = parts[3].split_whitespace().collect();
    let kb = |i: usize| df.get(i).and_then(|v| v.parse::<u64>().ok()).unwrap_or(0) * 1024;
    // cpu  user nice system idle iowait irq softirq steal …
    let cpu_fields: Vec<u64> = parts[4].split_whitespace().skip(1).filter_map(|v| v.parse().ok()).collect();
    let total: u64 = cpu_fields.iter().sum();
    let idle = cpu_fields.get(3).copied().unwrap_or(0) + cpu_fields.get(4).copied().unwrap_or(0);
    let busy = total.saturating_sub(idle);
    let cpu = prev.get(key).and_then(|&(b0, t0)| {
        let dt = total.saturating_sub(t0);
        (dt > 0).then(|| 100.0 * busy.saturating_sub(b0) as f32 / dt as f32)
    });
    prev.insert(key.to_string(), (busy, total));
    let mem_total = meminfo.get("MemTotal").copied().unwrap_or(0);
    let swap_total = meminfo.get("SwapTotal").copied().unwrap_or(0);
    Some(Stats {
        host: parts[5].trim().to_string(),
        remote: true,
        cpu,
        cores: parts[1].trim().parse().unwrap_or(0),
        load: (l.len() >= 3).then(|| [l[0], l[1], l[2]]),
        mem_used: mem_total.saturating_sub(meminfo.get("MemAvailable").copied().unwrap_or(0)),
        mem_total,
        swap_used: swap_total.saturating_sub(meminfo.get("SwapFree").copied().unwrap_or(0)),
        swap_total,
        disk_mount: df.get(5).map(|s| s.to_string()).unwrap_or_else(|| "/".into()),
        disk_used: kb(2),
        disk_total: kb(1),
        uptime: parts[6].trim().parse::<f64>().unwrap_or(0.0) as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// On Windows OpenSSH there is no ControlMaster, so the advice "open a session in OpsDeck" is wrong
    /// there and sent people hunting a problem that was not theirs (#77).
    #[test]
    fn auth_hint_matches_the_os() {
        for board in [true, false] {
            let win = auth_hint_for(board, true);
            assert!(!win.contains("откройте сессию"), "{win}");
            assert!(win.contains("ssh-copy-id") && win.contains("ssh-agent"), "{win}");
            assert!(win.contains("ControlMaster"), "the reason is named: {win}");
            let unix = auth_hint_for(board, false);
            assert!(unix.contains("OpsDeck"), "{unix}");
            assert!(!unix.contains("Windows"), "{unix}");
        }
    }

    /// The bar asks every 2.5 s: walking every mount point on each ask was wasted work.
    #[test]
    fn the_mount_list_is_read_once_a_minute() {
        let mut m = Mounts::new();
        let home = dirs::home_dir().unwrap_or_else(|| PathBuf::from("/"));
        let start = Instant::now();
        m.usage_at(&home, start);
        m.usage_at(&home, start + Duration::from_secs(2));
        assert_eq!(m.reads, 1, "a second poll must not re-read the mounts");
        m.usage_at(&home, start + Duration::from_secs(61));
        assert_eq!(m.reads, 2, "after a minute the mount list is re-read");
    }

    #[test]
    fn the_longest_mount_that_contains_the_home_wins() {
        let mounts = [Path::new("/"), Path::new("/home"), Path::new("/home/ops")];
        let idx = |p: &str| covering_mount(mounts.iter().enumerate().map(|(i, m)| (i, *m)), Path::new(p));
        assert_eq!(idx("/home/ops/notes"), Some(2), "the deepest mount, not /");
        assert_eq!(idx("/srv/data"), Some(0));
        assert_eq!(covering_mount(std::iter::empty::<(usize, &Path)>(), Path::new("/srv")), None);
    }

    fn v(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn control_path_is_quoted_and_has_no_spaces() {
        let Some(cp) = control_path() else { return };
        assert!(!cp.contains(' '), "{cp}");
        if !cfg!(windows) {
            assert!(ssh_master_opts().contains(&format!("ControlPath=\"{cp}\"")));
        }
    }

    #[test]
    fn ssh_args_for_the_probe() {
        assert_eq!(sanitize_ssh_args(&v(&["-p", "2222", "-J", "bastion", "ops@host"])).unwrap(), v(&["-p", "2222", "-J", "bastion", "ops@host"]));
        assert_eq!(sanitize_ssh_args(&v(&["-o", "IdentitiesOnly=yes", "-i", "~/.ssh/id", "ops@host"])).unwrap(), v(&["-o", "IdentitiesOnly=yes", "-i", "~/.ssh/id", "ops@host"]));
        assert!(sanitize_ssh_args(&v(&["-o", "ProxyCommand=sh", "host"])).is_err(), "arbitrary -o must stay blocked: ProxyCommand would run a command");
        assert!(sanitize_ssh_args(&v(&["-p", "-oX", "host"])).is_err());
        assert!(sanitize_ssh_args(&v(&["host", "other"])).is_err(), "one destination only");
        assert!(sanitize_ssh_args(&v(&["-p", "22"])).is_err(), "a destination is required");
        assert!(sanitize_ssh_args(&v(&["-i"])).is_err());
    }

    #[test]
    fn probe_output() {
        let sample = |stat: &str| format!("0.52 0.40 0.31 1/200 999\n---\n4\n---\nMemTotal:       8000000 kB\nMemAvailable:   2000000 kB\nSwapTotal:      1000000 kB\nSwapFree:        750000 kB\n---\n/dev/sda1 100000 60000 40000 60% /\n---\n{stat}\n---\nweb-1\n---\n3600.5\n");
        let mut prev = HashMap::new();
        let s = parse_probe(&sample("cpu  100 0 100 700 100 0 0 0"), "h", &mut prev).unwrap();
        assert_eq!((s.host.as_str(), s.cores, s.load, s.cpu), ("web-1", 4, Some([0.52, 0.40, 0.31]), None), "no CPU% from one sample");
        assert_eq!((s.mem_used, s.mem_total, s.swap_used), (6_000_000 * 1024, 8_000_000 * 1024, 250_000 * 1024));
        assert_eq!((s.disk_used, s.disk_total, s.disk_mount.as_str(), s.uptime), (60_000 * 1024, 100_000 * 1024, "/", 3600));
        // +100 busy of +200 total → 50%
        let s = parse_probe(&sample("cpu  150 0 150 800 100 0 0 0"), "h", &mut prev).unwrap();
        assert_eq!(s.cpu, Some(50.0));
        // CRLF (some shells) and junk
        assert!(parse_probe(&sample("cpu  1 0 1 1 0 0 0 0").replace('\n', "\r\n"), "x", &mut prev).is_some());
        assert!(parse_probe("Microsoft Windows", "y", &mut prev).is_none());
    }

    /// The board's long-lived session on Windows: the real PROBE in the remote loop, the login
    /// shell played by a local sh.
    #[test]
    fn board_session_samples_parse() {
        if !std::path::Path::new("/proc/stat").exists() {
            return;
        }
        tauri::async_runtime::block_on(async {
            let state = SysState::default();
            let sh = || {
                let mut c = tokio::process::Command::new("sh");
                c.args(["-c", &crate::sysmon_session::remote_loop(PROBE)]);
                c
            };
            let mut prev = HashMap::new();
            let mut cpu = Vec::new();
            for _ in 0..2 {
                let text = match state.sessions.sample("local", sh, Duration::from_secs(10)).await {
                    Ok(t) => t,
                    Err(_) => panic!("no sample from the local loop"),
                };
                let s = parse_probe(&text, "local", &mut prev).unwrap_or_else(|| panic!("unparsed:\n{text}"));
                assert!(s.mem_total > 0 && s.cores > 0 && s.disk_total > 0, "{text}");
                cpu.push(s.cpu);
                std::thread::sleep(Duration::from_millis(200));
            }
            assert!(cpu[0].is_none() && cpu[1].is_some(), "CPU% from the second sample of the same session");
        });
    }
}
