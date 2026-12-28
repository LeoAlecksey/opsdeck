//! Profiles are independent of the terminal AI. Only an explicit local provider takes a lease.
pub mod actions;
pub mod chat;
mod cli;
mod secrets;
mod tunnel;
use crate::{ai, store};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, path::PathBuf, sync::Mutex, time::Duration};
use tauri::{AppHandle, Manager};
use tokio::process::Child;
use zeroize::Zeroizing;

const FILE: &str = "openclaw_profiles.json";
type Secret = Zeroizing<String>;
type Result<T> = std::result::Result<T, String>;

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct OpenClawProfile {
    id: String,
    name: String,
    mode: String,
    state_dir: String,
    config_path: String,
    cli_path: String,
    gateway_port: u16,
    gateway_url: String,
    ssh_host: String,
    provider: String,
    ai_port: u16,
    ai_model: String,
    ai_url: String,
    #[serde(skip_deserializing)]
    has_token: bool,
}

#[derive(Default, Serialize, Deserialize)]
pub struct OpenClawProfiles {
    active: String,
    profiles: Vec<OpenClawProfile>,
}

#[derive(Default)]
pub struct OpenClawState {
    writes: tokio::sync::Mutex<()>,
    chats: chat::ChatState,
    children: Mutex<HashMap<String, Child>>,
    history: Mutex<HashMap<String, Vec<String>>>,
}

async fn disk<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "Ошибка чтения настроек OpenClaw".to_string())?
}

fn safe(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4096 && !s.starts_with('-') && !s.chars().any(char::is_control)
}

fn check(ok: bool, message: &str) -> Result<()> {
    if ok {
        Ok(())
    } else {
        Err(message.into())
    }
}

fn endpoint(raw: &str) -> Result<reqwest::Url> {
    let bad = "Нужен локальный или частный URL без пароля и параметров";
    check(
        safe(raw) && !raw.contains(['@', '?', '#', '\\']) && !raw.contains(char::is_whitespace),
        bad,
    )?;
    let http = raw.replacen("wss://", "https://", 1).replacen("ws://", "http://", 1);
    let url = reqwest::Url::parse(&http).map_err(|_| bad)?;
    let host = url.host_str().unwrap_or("").trim_matches(['[', ']']);
    let private = match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => ip.is_loopback() || ip.is_private(),
        Ok(std::net::IpAddr::V6(ip)) => ip.is_loopback() || ip.is_unique_local(),
        Err(_) => host == "localhost" || host.ends_with(".local"),
    };
    check(
        private && matches!(url.scheme(), "http" | "https") && url.port() != Some(0),
        bad,
    )?;
    Ok(url)
}

fn absolute(s: &str) -> Result<PathBuf> {
    let path = crate::editor::expand(s);
    check(safe(s) && path.is_absolute(), "Укажите абсолютный путь")?;
    Ok(path)
}

impl OpenClawProfile {
    fn key(&self) -> String {
        format!("openclaw:{}:gateway", self.id)
    }
    fn holder(&self) -> String {
        format!("openclaw:{}", self.id)
    }
    fn base(&self) -> String {
        if self.mode == "external" {
            self.gateway_url.clone()
        } else {
            format!("http://127.0.0.1:{}", self.gateway_port)
        }
    }
    fn validate(&mut self) -> Result<()> {
        check(
            store::valid_id(&self.id)
                && safe(&self.id)
                && safe(self.name.trim())
                && safe(&self.name)
                && self.name.len() <= 160
                && self.gateway_port > 0,
            "Проверьте имя и порт профиля",
        )?;
        if self.mode == "external" {
            self.gateway_url = endpoint(&self.gateway_url)?.as_str().trim_end_matches('/').into();
            self.provider = "keep".into();
        } else {
            self.gateway_url.clear();
        }
        if self.mode == "ssh" {
            check(
                safe(&self.ssh_host)
                    && self
                        .ssh_host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"@.-_".contains(&b)),
                "Укажите SSH alias или user@host",
            )?;
        } else {
            self.ssh_host.clear();
        }
        check(
            matches!(self.mode.as_str(), "managed" | "external" | "ssh"),
            "Неизвестный режим",
        )?;
        for path in [&self.state_dir, &self.config_path] {
            if !path.is_empty() {
                absolute(path)?;
            }
        }
        check(self.cli_path.is_empty() || safe(&self.cli_path), "Проверьте путь CLI")?;
        if self.ai_model.is_empty() {
            self.ai_model = "opsdeck-local".into();
        }
        check(
            self.ai_model.len() <= 100 && actions::word(&self.ai_model, "._:-"),
            "Проверьте модель ИИ",
        )?;
        if self.provider == "remote" {
            check(
                self.ai_url.starts_with("http://") || self.ai_url.starts_with("https://"),
                "Укажите HTTP URL модели",
            )?;
            endpoint(&self.ai_url)?;
        } else {
            self.ai_url.clear();
            check(
                self.provider == "keep" || (self.provider == "local" && self.ai_port != self.gateway_port),
                "Проверьте провайдера и порт ИИ",
            )?;
        }
        Ok(())
    }
}

fn load() -> Result<OpenClawProfiles> {
    store::load_json(FILE)
}
fn find(id: &str) -> Result<OpenClawProfile> {
    let mut p = load()?
        .profiles
        .into_iter()
        .find(|p| p.id == id)
        .ok_or("Профиль не найден")?;
    p.validate()?;
    Ok(p)
}

fn list() -> Result<OpenClawProfiles> {
    let mut all = load()?;
    for p in &mut all.profiles {
        p.validate()?;
        p.has_token = p.mode != "ssh" && secrets::read(&p.key(), true).is_ok_and(|v| v.is_some());
    }
    Ok(all)
}

#[tauri::command]
pub async fn openclaw_profiles() -> Result<OpenClawProfiles> {
    disk(list).await
}

#[tauri::command]
pub async fn openclaw_profile_save(
    app: AppHandle,
    mut profile: OpenClawProfile,
    token: Option<String>,
) -> Result<OpenClawProfiles> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    let token = token.map(Secret::new);
    let id = profile.id.clone();
    let result = disk(move || {
        profile.validate()?;
        let mut all = load()?;
        let moved = all.profiles.iter().find(|p| p.id == profile.id).is_some_and(|p| {
            p.mode != profile.mode || p.gateway_url != profile.gateway_url || p.cli_path != profile.cli_path
        });
        if moved && token.is_none() && secrets::read(&profile.key(), false)?.is_some() {
            return Err("Адрес или CLI изменён. Введите токен заново или отметьте удаление токена".into());
        }
        if let Some(t) = token {
            if t.is_empty() {
                secrets::write(&profile.key(), "")?;
            } else {
                check(
                    safe(&t) && !t.contains(char::is_whitespace) && profile.mode != "ssh",
                    "Проверьте токен Gateway",
                )?;
                secrets::write(&profile.key(), &t)?;
            }
        }
        all.active = profile.id.clone();
        all.profiles.retain(|p| p.id != profile.id);
        all.profiles.push(profile);
        store::save_json(FILE, &all)?;
        list()
    })
    .await?;
    stop(&app, &id).await;
    Ok(result)
}

#[tauri::command]
pub async fn openclaw_profile_activate(app: AppHandle, id: String) -> Result<OpenClawProfiles> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    disk(move || {
        let mut all = load()?;
        all.active = find(&id)?.id;
        store::save_json(FILE, &all)?;
        list()
    })
    .await
}

#[tauri::command]
pub async fn openclaw_profile_delete(app: AppHandle, id: String) -> Result<OpenClawProfiles> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    stop(&app, &id).await;
    state.history.lock().unwrap().remove(&id);
    disk(move || {
        let mut all = load()?;
        let p = find(&id)?;
        if p.mode != "ssh" {
            secrets::write(&p.key(), "")?;
        }
        all.profiles.retain(|x| x.id != id);
        if all.active == id {
            all.active = all.profiles.first().map(|x| x.id.clone()).unwrap_or_default();
        }
        store::save_json(FILE, &all)?;

        list()
    })
    .await
}

fn note(app: &AppHandle, id: &str, msg: &str) {
    let state = app.state::<OpenClawState>();
    let mut history = state.history.lock().unwrap();
    let rows = history.entry(id.into()).or_default();
    if rows.len() >= 100 {
        rows.remove(0);
    }
    rows.push(msg.into());
}

async fn stop(app: &AppHandle, id: &str) {
    let child = app.state::<OpenClawState>().children.lock().unwrap().remove(id);
    if let Some(mut child) = child {
        let _ = child.kill().await;
        note(app, id, "Локальный процесс остановлен");
    }
    ai::release_lease(app, &format!("openclaw:{id}"));
}

pub fn shutdown(app: &AppHandle) {
    secrets::clear();
    for (id, mut child) in app.state::<OpenClawState>().children.lock().unwrap().drain() {
        let _ = child.start_kill();
        ai::release_lease(app, &format!("openclaw:{id}"));
    }
}

fn running(app: &AppHandle, id: &str) -> bool {
    let state = app.state::<OpenClawState>();
    let mut children = state.children.lock().unwrap();
    let Some(child) = children.get_mut(id) else {
        return false;
    };
    if matches!(child.try_wait(), Ok(None)) {
        return true;
    }
    children.remove(id);
    ai::release_lease(app, &format!("openclaw:{id}"));
    note(app, id, "Локальный процесс завершился");
    false
}

#[derive(Serialize)]
pub struct OpenClawStatus {
    running: bool,
    ready: bool,
    leased: bool,
    history: Vec<String>,
}

#[tauri::command]
pub async fn openclaw_status(app: AppHandle, id: String) -> Result<OpenClawStatus> {
    let ctx = cli::background(id.clone()).await?;
    let managed = ctx.p.mode == "managed";
    let active = managed && running(&app, &id);
    let ready = (!managed || active) && ctx.health().await;
    let history = app
        .state::<OpenClawState>()
        .history
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .unwrap_or_default();
    Ok(OpenClawStatus {
        running: active || ready,
        ready,
        leased: ai::has_lease(&app, &ctx.p.holder()),
        history,
    })
}

fn provider_patch(p: &OpenClawProfile, context: u32) -> Value {
    let local = p.provider == "local";
    let base = if local {
        format!("http://127.0.0.1:{}/v1", p.ai_port)
    } else {
        p.ai_url.clone()
    };
    let mut model = json!({"id":p.ai_model,"name":p.ai_model});
    if local {
        model = json!({"id":p.ai_model,"name":"OpsDeck local AI","contextWindow":context,"maxTokens":2048,
                     "compat":{"supportsTools":true,"toolSchemaProfile":"llamacpp"}});
    }
    json!({"models":{"mode":"merge","providers":{"opsdeck":{"baseUrl":base,"apiKey":"opsdeck-local",
        "api":"openai-completions","models":[model]}}},"agents":{"defaults":{"model":{"primary":format!("opsdeck/{}",p.ai_model)}}}})
}

async fn sync(app: &AppHandle, ctx: &mut cli::Context, lease: bool) -> Result<()> {
    check(ctx.p.provider != "keep", "Выберите провайдера в профиле")?;
    let mut context = 0;
    if ctx.p.provider == "local" {
        context = disk(|| {
            check(ai::local_ready(), "Локальный ИИ не установлен")?;
            Ok(ai::local_context())
        }).await?;
        let wanted = (ctx.p.ai_port != 0).then_some(ctx.p.ai_port);
        let port = ai::ensure_server_on(app, wanted).await?;
        check(port != ctx.p.gateway_port, "Порты Gateway и ИИ совпадают")?;
        if ctx.p.ai_port != port {
            let id = ctx.p.id.clone();
            disk(move || {
                let mut all = load()?;
                all.profiles
                    .iter_mut()
                    .find(|p| p.id == id)
                    .ok_or("Профиль не найден")?
                    .ai_port = port;
                store::save_json(FILE, &all)
            })
            .await?;
            ctx.p.ai_port = port;
        }
    }
    let reverse = ctx.p.mode == "ssh" && ctx.p.provider == "local";
    let tunnel = if reverse && !running(app, &ctx.p.id) {
        Some(tunnel::open(&ctx.p).await?)
    } else {
        None
    };
    ctx.run(
        &cli::args(&["config", "patch", "--stdin"]),
        Some(provider_patch(&ctx.p, context)),
        30,
    )
    .await?;
    if let Some(child) = tunnel {
        supervise(app, ctx.p.id.clone(), child, "SSH-туннель открыт");
    }
    if (reverse || lease) && ctx.p.provider == "local" {
        ai::acquire_lease(app, &ctx.p.holder(), ctx.p.ai_port);
    }
    note(app, &ctx.p.id, "Провайдер синхронизирован");
    Ok(())
}

#[tauri::command]
pub async fn openclaw_ai_sync(app: AppHandle, id: String) -> Result<()> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    let mut ctx = cli::context(id.clone(), false).await?;
    sync(&app, &mut ctx, running(&app, &id)).await
}

fn supervise(app: &AppHandle, id: String, child: Child, event: &str) {
    let pid = child.id();
    app.state::<OpenClawState>()
        .children
        .lock()
        .unwrap()
        .insert(id.clone(), child);
    note(app, &id, event);
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if handle
                .state::<OpenClawState>()
                .children
                .lock()
                .unwrap()
                .get(&id)
                .and_then(Child::id)
                != pid
                || !running(&handle, &id)
            {
                break;
            }
        }
    });
}

async fn launch(app: &AppHandle, ctx: &cli::Context) -> Result<()> {
    use tokio::io::AsyncReadExt;
    let port = ctx.p.gateway_port.to_string();
    let args = cli::args(&[
        "gateway",
        "run",
        "--port",
        &port,
        "--bind",
        "loopback",
        "--allow-unconfigured",
    ]);
    let mut command = ctx.command(&args).await?;
    command
        .stderr(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null());
    let mut child = command.spawn().map_err(|_| "Не удалось запустить Gateway")?;
    let mut stderr = child.stderr.take().unwrap();
    let errors = tokio::spawn(async move {
        let mut tail = Zeroizing::new(Vec::new());
        let mut buf = [0; 4096];
        while let Ok(n) = stderr.read(&mut buf).await {
            if n == 0 {
                break;
            }
            if tail.len() > 8192 {
                tail.drain(..4096);
            }
            tail.extend_from_slice(&buf[..n]);
        }
        tail
    });
    let start = std::time::Instant::now();
    while start.elapsed() < Duration::from_secs(45) {
        if let Some(status) = child.try_wait().map_err(|_| "Ошибка процесса Gateway")? {
            let mut message = if status.code() == Some(78) {
                "Проверьте конфигурацию и офлайн-миграцию OpenClaw".into()
            } else {
                format!("Gateway завершился (код {})", status.code().unwrap_or(-1))
            };
            if let Ok(Ok(bytes)) = tokio::time::timeout(Duration::from_secs(1), errors).await {
                if let Some(reason) = String::from_utf8_lossy(&bytes)
                    .lines()
                    .find_map(|s| s.strip_prefix("[openclaw] Reason:"))
                {
                    message.push_str(&ctx.clean(reason));
                }
            }
            return Err(message);
        }
        if ctx.health().await && matches!(child.try_wait(), Ok(None)) {
            supervise(app, ctx.p.id.clone(), child, "Gateway запущен");
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Err("Gateway не готов за 45 секунд".into())
}

#[tauri::command]
pub async fn openclaw_gateway_start(app: AppHandle, id: String) -> Result<()> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    let mut ctx = cli::context(id.clone(), true).await?;
    check(ctx.p.mode == "managed", "Внешний Gateway запускается на своём сервере")?;
    if running(&app, &id) {
        return Ok(());
    }
    tokio::net::TcpListener::bind(("127.0.0.1", ctx.p.gateway_port))
        .await
        .map_err(|_| "Порт Gateway занят. Выберите другой порт")?;
    if ctx.p.provider != "keep" && sync(&app, &mut ctx, true).await.is_err() {
        note(&app, &id, "Не удалось синхронизировать ИИ. Повторите вручную");
    }
    let result = launch(&app, &ctx).await;
    if result.is_err() {
        ai::release_lease(&app, &ctx.p.holder());
        note(&app, &id, "Ошибка запуска Gateway");
    }
    result
}

#[tauri::command]
pub async fn openclaw_gateway_stop(app: AppHandle, id: String) -> Result<()> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    stop(&app, &id).await;
    Ok(())
}

#[tauri::command]
pub async fn openclaw_open_dashboard(id: String) -> Result<()> {
    let ctx = cli::context(id, false).await?;
    check(ctx.p.mode != "ssh", "Откройте Control UI через локальный SSH-туннель")?;
    let data = ctx
        .run(&cli::args(&["dashboard", "--json", "--browser-only"]), None, 20)
        .await?;
    let raw = dashboard(data, &ctx.p.base(), ctx.token.as_ref().map(|t| t.as_str()))?;
    disk(move || store::open_with_system(&raw).map_err(|_| "Не удалось открыть браузер".into())).await
}

fn dashboard(mut data: Value, base: &str, token: Option<&str>) -> Result<Secret> {
    let bad = "CLI не вернул безопасную одноразовую ссылку";
    check(data["tokenIncluded"] == false && data["gatewayPassword"].is_null(), bad)?;
    let Value::String(raw) = data["browserUrl"].take() else {
        return Err(bad.into());
    };
    let raw = Secret::new(raw);
    let url = reqwest::Url::parse(&raw).map_err(|_| bad)?;
    check(
        safe(&raw)
            && url.origin() == endpoint(base)?.origin()
            && url.username().is_empty()
            && url.password().is_none()
            && !url
                .query_pairs()
                .any(|(k, _)| matches!(k.as_ref(), "token" | "password"))
            && !url.fragment().unwrap_or("").split('&').any(|kv| {
                kv.split('=')
                    .next()
                    .is_some_and(|k| matches!(k.to_ascii_lowercase().as_str(), "token" | "password"))
            })
            && token.is_none_or(|t| !raw.contains(t)),
        bad,
    )?;
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn dashboard_rejects_credentials_and_origin_changes() {
        let base = "http://localhost:18789";
        let mut data = json!({"browserUrl":"http://localhost:18789/#bootstrap=demo","tokenIncluded":false});
        assert!(dashboard(data.clone(), base, None).is_ok());
        assert!(dashboard(data.clone(), "http://localhost:18790", None).is_err());
        assert!(dashboard(data.clone(), base, Some("demo")).is_err());
        data["tokenIncluded"] = json!(true);
        assert!(dashboard(data.clone(), base, None).is_err());
        data["tokenIncluded"] = json!(false);
        data["browserUrl"] = json!("http://localhost:18789/#x=y&token=demo");
        assert!(dashboard(data, base, None).is_err());
    }

    #[test]
    fn private_gateway_only() {
        for s in [
            "http://localhost",
            "wss://demo.local",
            "ws://[::1]",
            "https://[fd00::1]",
        ] {
            assert!(endpoint(s).is_ok(), "{s}");
        }
        for s in [
            "https://example.com",
            "http://192.0.2.1",
            "ws://a@localhost",
            "http://localhost?key=x",
            "https://localhost\n",
            "file:///tmp",
        ] {
            assert!(endpoint(s).is_err(), "{s}");
        }
        assert_eq!(endpoint("ws://localhost").unwrap().scheme(), "http");
    }
    #[test]
    fn profile_and_patch() {
        let mut p = OpenClawProfile {
            id: "demo".into(),
            name: "demo".into(),
            mode: "managed".into(),
            gateway_port: 18789,
            provider: "local".into(),
            ..Default::default()
        };
        p.validate().unwrap();
        assert_eq!(
            provider_patch(&p, 16384)["models"]["providers"]["opsdeck"]["models"][0]["compat"]["toolSchemaProfile"],
            "llamacpp"
        );
        for size in ai::CTX_OPTIONS {
            assert_eq!(provider_patch(&p, size)["models"]["providers"]["opsdeck"]["models"][0]["contextWindow"],size);
        }
        p.provider = "remote".into();
        p.ai_url = "http://model.local:11434/v1".into();
        p.validate().unwrap();
        assert_eq!(
            provider_patch(&p, 16384)["models"]["providers"]["opsdeck"]["baseUrl"],
            p.ai_url
        );
        assert!(serde_json::to_value(&p).unwrap().get("token").is_none());
        p.id = "-x".into();
        assert!(p.validate().is_err());
        p.id = "demo".into();
        p.ai_model = "--flag".into();
        assert!(p.validate().is_err());
    }
}
