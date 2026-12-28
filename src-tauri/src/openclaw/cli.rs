use super::*;
use std::{env, path::Path, process::Stdio};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    time::timeout,
};

pub(super) struct Context {
    pub p: OpenClawProfile,
    pub(super) token: Option<Secret>,
    root: PathBuf,
}

fn directory(path: &Path) -> Result<()> {
    if !path.exists() {
        std::fs::create_dir_all(path).map_err(|_| "Не удалось создать каталог OpenClaw")?;
        store::restrict(path, 0o700)?;
    }
    Ok(())
}

pub(super) async fn context(id: String, generate: bool) -> Result<Context> {
    prepare(id, generate, false).await
}
pub(super) async fn background(id: String) -> Result<Context> {
    prepare(id, false, true).await
}

async fn prepare(id: String, generate: bool, background: bool) -> Result<Context> {
    disk(move || {
        let mut p = find(&id)?;
        let root = store::config_dir()?.join("openclaw").join(&id);
        if p.mode != "ssh" {
            directory(&root)?;
            let state = if p.state_dir.is_empty() || p.mode == "external" {
                root.join("state")
            } else {
                absolute(&p.state_dir)?
            };
            let config = if p.config_path.is_empty() || p.mode == "external" {
                root.join("openclaw.json")
            } else {
                absolute(&p.config_path)?
            };
            directory(&state)?;
            directory(&state.join("skills"))?;
            directory(config.parent().ok_or("Проверьте путь конфигурации")?)?;
            p.state_dir = state.to_string_lossy().into();
            p.config_path = config.to_string_lossy().into();
        }
        let mut token = if p.mode == "ssh" {
            None
        } else {
            secrets::read(&p.key(), background)?
        };
        if generate && p.mode == "managed" && token.is_none() {
            let t = Secret::new(format!(
                "{}{}",
                uuid::Uuid::new_v4().simple(),
                uuid::Uuid::new_v4().simple()
            ));
            secrets::write(&p.key(), &t)?;
            token = Some(t);
        }
        Ok(Context { p, token, root })
    })
    .await
}

fn resolve(input: &str, windows: bool, paths: &[PathBuf]) -> Result<(PathBuf, Option<PathBuf>)> {
    let name = if input.is_empty() { "openclaw" } else { input };
    let raw = crate::editor::expand(name);
    let files: Vec<_> = if raw.is_absolute() && raw.is_dir() {
        vec![raw.join("openclaw")]
    } else if raw.is_absolute() {
        vec![raw]
    } else if !name.contains(['/', '\\']) {
        paths.iter().filter(|d| d.is_absolute()).map(|d| d.join(name)).collect()
    } else {
        vec![]
    };
    for file in files {
        let candidates = if windows && file.extension().is_none() {
            vec![
                file.with_extension("exe"),
                file.with_extension("cmd"),
                file.with_extension("bat"),
                file.with_extension("mjs"),
            ]
        } else {
            vec![file]
        };
        for candidate in candidates {
            if !candidate.is_file() {
                continue;
            }
            let ext = candidate
                .extension()
                .unwrap_or_default()
                .to_string_lossy()
                .to_ascii_lowercase();
            if ext == "mjs" || (windows && matches!(ext.as_str(), "cmd" | "bat")) {
                let dir = candidate.parent().unwrap();
                let script = if ext == "mjs" {
                    Some(candidate.clone())
                } else {
                    [
                        "openclaw.mjs",
                        "node_modules/openclaw/openclaw.mjs",
                        "../openclaw/openclaw.mjs",
                    ]
                    .iter()
                    .map(|v| dir.join(v))
                    .find(|v| v.is_file())
                };
                let node = if windows { "node.exe" } else { "node" };
                let bin = std::iter::once(dir.to_owned())
                    .chain(paths.iter().cloned())
                    .map(|d| d.join(node))
                    .find(|p| p.is_absolute() && p.is_file());
                if let (Some(bin), Some(script)) = (bin, script) {
                    return Ok((bin, Some(script)));
                }
            } else if (windows && ext == "exe") || (!windows && store::is_executable(&candidate)) {
                return Ok((candidate, None));
            }
        }
    }
    Err("CLI OpenClaw не найден. Укажите путь в профиле".into())
}

fn extract_json(text: &str) -> Option<Value> {
    text.char_indices()
        .filter(|(_, c)| matches!(c, '{' | '['))
        .take(256)
        .find_map(|(i, _)| {
            serde_json::Deserializer::from_str(&text[i..])
                .into_iter::<Value>()
                .next()?
                .ok()
        })
}

fn redact(text: &str, token: Option<&str>) -> String {
    let mut ansi = false;
    let mut out = String::new();
    for c in text.chars() {
        if c == '\x1b' {
            ansi = true;
            continue;
        }
        if ansi {
            if c.is_ascii_alphabetic() {
                ansi = false;
            }
            continue;
        }
        if !c.is_control() {
            out.push(c);
        }
    }
    if let Some(t) = token.filter(|t| !t.is_empty()) {
        out = out.replace(t, "***");
    }
    out
}

impl Context {
    pub fn clean(&self, text: &str) -> String {
        let s = redact(text, self.token.as_ref().map(|t| t.as_str()));
        if [
            "token=",
            "password=",
            "bearer ",
            "bootstrap",
            "api_key",
            "apiKey",
            "https://",
            "http://",
        ]
        .iter()
        .any(|k| s.to_lowercase().contains(&k.to_lowercase()))
        {
            return "Подробности скрыты".into();
        }
        s.chars().take(400).collect()
    }
    pub async fn command(&self, args: &[String]) -> Result<Command> {
        let mut cmd = if self.p.mode == "ssh" {
            // OpenSSH joins arguments into a remote shell command. Never allow shell syntax.
            check(
                args.iter().all(|a| {
                    a.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_@/:.,+-=".contains(&c))
                }),
                "Для SSH нужны аргументы без пробелов и спецсимволов",
            )?;
            let mut c = Command::new("ssh");
            c.args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-o",
                "ConnectTimeout=8",
                "--",
                &self.p.ssh_host,
                "openclaw",
            ]);
            c
        } else {
            let input = self.p.cli_path.clone();
            let (bin, script) = disk(move || {
                let paths = env::split_paths(&env::var_os("PATH").unwrap_or_default()).collect::<Vec<_>>();
                let name = if input.is_empty() {
                    env::var("OPENCLAW_BIN").unwrap_or_default()
                } else {
                    input
                };
                resolve(&name, cfg!(windows), &paths)
            })
            .await?;
            let mut c = Command::new(bin);
            if let Some(script) = script {
                c.arg(script);
            }
            c.current_dir(&self.root)
                .env("OPENCLAW_STATE_DIR", &self.p.state_dir)
                .env("OPENCLAW_CONFIG_PATH", &self.p.config_path)
                .env_remove("OPENCLAW_GATEWAY_TOKEN")
                .env_remove("OPENCLAW_GATEWAY_PASSWORD")
                .env_remove("OPENCLAW_GATEWAY_URL")
                .env_remove("OPENCLAW_PROFILE");
            if let Some(t) = &self.token {
                c.env("OPENCLAW_GATEWAY_TOKEN", t.as_str());
            }
            if self.p.mode == "external" {
                c.env("OPENCLAW_GATEWAY_URL", self.p.gateway_url.replacen("http", "ws", 1));
            } else {
                c.env("OPENCLAW_GATEWAY_PORT", self.p.gateway_port.to_string());
            }
            c
        };
        crate::process::no_console_tokio(&mut cmd);
        cmd.args(args)
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        Ok(cmd)
    }

    pub async fn run(&self, args: &[String], patch: Option<Value>, secs: u64) -> Result<Value> {
        self.execute(args, patch.map(|value| Secret::new(value.to_string())), secs, false).await
    }

    pub async fn chat(&self, args: &[String], message: Secret) -> Result<Value> {
        self.execute(args, Some(message), 930, true).await
    }

    async fn execute(&self, args: &[String], input: Option<Secret>, secs: u64, chat: bool) -> Result<Value> {
        let mut cmd = self.command(args).await?;
        if input.is_some() {
            cmd.stdin(Stdio::piped());
        }
        let mut child = cmd.spawn().map_err(|_| "Не удалось запустить CLI OpenClaw")?;
        let mut out = child.stdout.take().unwrap().take(4 * 1024 * 1024);
        let mut bytes = Zeroizing::new(Vec::new());
        let status = timeout(Duration::from_secs(secs), async {
            if let Some(body) = input {
                check(body.len() <= 1024 * 1024, "Слишком большой патч")?;
                child
                    .stdin
                    .take()
                    .unwrap()
                    .write_all(body.as_bytes())
                    .await
                    .map_err(|_| "Не удалось передать настройки")?;
            }
            out.read_to_end(&mut bytes).await.map_err(|_| "Ошибка чтения CLI")?;
            check(bytes.len() < 4 * 1024 * 1024, "Слишком большой ответ CLI")?;
            child.wait().await.map_err(|_| "Ошибка завершения CLI".to_string())
        })
        .await
        .map_err(|_| "Превышено время ожидания OpenClaw")??;
        let data = extract_json(&String::from_utf8_lossy(&bytes)).unwrap_or(Value::Null);
        let partial = data["agentId"].is_string() || data["results"].is_array();
        if (!status.success() || data["ok"] == false) && !partial {
            if chat {
                return Err("Агент не ответил. Проверьте Gateway, модель и подключение к серверу".into());
            }
            if args.first().is_some_and(|a| a == "dashboard") {
                return Err("Не удалось открыть Control UI".into());
            }
            for field in ["/error/message", "/reason", "/error"] {
                if let Some(msg) = data.pointer(field).and_then(Value::as_str) {
                    return Err(self.clean(msg));
                }
            }
            return Err(format!(
                "Ошибка OpenClaw (код {}). Проверьте настройки и версию CLI",
                status.code().unwrap_or(-1)
            ));
        }
        // These commands have human-readable output. Never send paths or raw CLI text to IPC.
        if matches!(args, [group, op, ..] if group=="skills" && matches!(op.as_str(),"install"|"update"))
            && data.is_null()
        {
            return Ok(json!({"ok":true}));
        }
        check(
            !data.is_null() || args.first().is_some_and(|a| a == "config"),
            "CLI не вернул JSON",
        )?;
        Ok(data)
    }

    pub async fn health(&self) -> bool {
        if self.p.mode == "ssh" {
            return self.run(&args(&["health", "--json"]), None, 12).await.is_ok();
        }
        let base = self.p.base();
        let Ok(client) = crate::net::client_for(&base)
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(2))
            .build()
        else {
            return false;
        };
        for path in ["healthz", "readyz"] {
            let mut req = client.get(format!("{base}/{path}"));
            // Public liveness probes need no credentials. Never send a token to an occupied port.
            if self.p.mode == "external" && base.starts_with("https://") {
                if let Some(t) = &self.token {
                    req = req.bearer_auth(t.as_str());
                }
            }
            let Ok(res) = req.send().await else { return false };
            if !res.status().is_success() {
                return false;
            }
            let Ok(v) = res.json::<Value>().await else { return false };
            if v["ok"] != true && v["ready"] != true {
                return false;
            }
        }
        true
    }
}

pub(super) fn args(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| s.to_string()).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn banners_and_secrets() {
        assert_eq!(
            extract_json("\x1b[32m[log] {\"nested\":[1]} tail").unwrap()["nested"][0],
            1
        );
        assert!(extract_json("noise").is_none());
        assert_eq!(redact("\x1b[1mdemo\x1b[0m", Some("demo")), "***");
        assert_eq!(redact("ok", Some("")), "ok");
    }
    #[test]
    fn windows_wrapper_uses_node() {
        let dir = env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(dir.join("node_modules/openclaw")).unwrap();
        for f in ["node.exe", "openclaw.cmd", "node_modules/openclaw/openclaw.mjs"] {
            std::fs::write(dir.join(f), "").unwrap();
        }
        let (bin, script) = resolve("", true, std::slice::from_ref(&dir)).unwrap();
        assert!(bin.ends_with("node.exe") && script.unwrap().ends_with("openclaw.mjs"));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "requires an explicitly selected OpenClaw SSH lab"]
    async fn ssh_lab_read_only() {
        let mut p = OpenClawProfile {
            id: "demo".into(),
            name: "lab".into(),
            mode: "ssh".into(),
            provider: "keep".into(),
            gateway_port: 18789,
            ssh_host: env::var("OPSDECK_TEST_OPENCLAW_HOST").unwrap(),
            ..Default::default()
        };
        p.validate().unwrap();
        let ctx = Context {
            p,
            token: None,
            root: PathBuf::new(),
        };
        assert!(ctx.health().await);
        let agents = ctx.run(&args(&["agents", "list", "--json"]), None, 30).await.unwrap();
        assert!(agents.is_array());
        let skills = ctx.run(&args(&["skills", "list", "--json"]), None, 30).await.unwrap();
        assert!(skills["skills"].is_array());
    }
}
