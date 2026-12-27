//! One reverse forward per SSH profile. A remote cat echoes a readiness marker only
//! after OpenSSH has negotiated forwarding. Closing stdin also ends the remote command.
use super::*;
use std::process::Stdio;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn arguments(host: &str, port: u16) -> Vec<String> {
    cli::args(&[
        "-T",
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "ConnectTimeout=8",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "ServerAliveInterval=15",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ControlMaster=no",
        "-o",
        "ControlPath=none",
        "-R",
        &format!("127.0.0.1:{port}:127.0.0.1:{port}"),
        "--",
        host,
        "cat",
    ])
}

pub(super) async fn open(p: &OpenClawProfile) -> Result<Child> {
    let mut cmd = tokio::process::Command::new("ssh");
    crate::process::no_console_tokio(&mut cmd);
    let err = "Не удалось открыть SSH-туннель. Проверьте ключ, порт и разрешение на перенаправление";
    let mut child = cmd
        .args(arguments(&p.ssh_host, p.ai_port))
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| err)?;
    let marker = b"opsdeck-ready\n";
    let mut echo = [0; 14];
    tokio::time::timeout(Duration::from_secs(12), async {
        child.stdin.as_mut().unwrap().write_all(marker).await?;
        child.stdout.as_mut().unwrap().read_exact(&mut echo).await
    })
    .await
    .map_err(|_| err)?
    .map_err(|_| err)?;
    check(&echo == marker, err)?;
    Ok(child)
}

#[test]
fn reverse_forward_requests_only_loopback() {
    let args = arguments("demo", 12345);
    assert!(args.contains(&"127.0.0.1:12345:127.0.0.1:12345".to_string()));
    assert!(args.contains(&"ExitOnForwardFailure=yes".to_string()));
}
