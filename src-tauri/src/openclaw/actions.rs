//! Only these operations may reach the CLI. Project stdout onto fields used by the UI.
use super::*;
use cli::args;

pub(super) fn word(s: &str, extra: &str) -> bool {
    safe(s) && s.len() <= 160 && s.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(c))
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Options {
    agent: String,
    workspace: String,
    role: String,
    model: String,
    agent_dir: String,
    bindings: Vec<String>,
    source: String,
    enabled: bool,
    global: bool,
    version: String,
    alias: String,
    force: bool,
    force_install: bool,
    acknowledge: bool,
    all: bool,
    channel: String,
    tag: String,
    sha: String,
    timeout: u64,
    no_restart: bool,
    accept_capabilities: bool,
}

fn path(s: &str, ssh: bool) -> Result<String> {
    if ssh {
        check(safe(s) && s.starts_with('/'), "Нужен абсолютный путь на сервере")?;
        Ok(s.to_string())
    } else {
        Ok(absolute(s)?.to_string_lossy().into())
    }
}

fn flag(a: &mut Vec<String>, key: &str, value: &str, extra: &str) -> Result<()> {
    if !value.is_empty() {
        check(word(value, extra), "Недопустимое значение параметра")?;
        a.extend(args(&[key, value]));
    }
    Ok(())
}

fn parts(s: &str, count: usize) -> bool {
    s.split('/').count() == count && s.split('/').all(|v| word(v, "._-") && !matches!(v, "." | ".."))
}

fn build(op: &str, o: &Options, ssh: bool) -> Result<(Vec<String>, Option<Value>)> {
    let mut a = match op {
        "agents" => args(&["agents", "list"]),
        "agent_add" | "agent_delete" => {
            check(
                word(&o.agent, "_-") && !matches!(o.agent.to_lowercase().as_str(), "openclaw" | "crestodian"),
                "Проверьте идентификатор агента",
            )?;
            if op == "agent_delete" {
                args(&["agents", "delete", &o.agent, "--force"])
            } else {
                let mut a = args(&["agents", "add", &o.agent, "--non-interactive"]);
                check(
                    !o.workspace.is_empty() || !o.role.is_empty(),
                    "Укажите рабочий каталог или роль",
                )?;
                for (key, s) in [("--workspace", &o.workspace), ("--agent-dir", &o.agent_dir)] {
                    if !s.is_empty() {
                        a.extend(args(&[key, &path(s, ssh)?]));
                    }
                }
                flag(&mut a, "--role", &o.role, "._-")?;
                flag(&mut a, "--model", &o.model, "._-:/")?;
                for bind in &o.bindings {
                    let (name, account) = bind
                        .split_once(':')
                        .map_or((bind.as_str(), None), |(n, v)| (n, Some(v)));
                    check(
                        word(name, "_-") && account.is_none_or(|s| s == "*" || word(s, "._-")),
                        "Проверьте привязку канала",
                    )?;
                    a.extend(args(&["--bind", bind]));
                }
                a
            }
        }
        "skills" => {
            let mut a = args(&["skills", "list"]);
            flag(&mut a, "--agent", &o.agent, "_-")?;
            a
        }
        "skill_toggle" => {
            check(
                word(&o.source, "._-") && !matches!(o.source.as_str(), "__proto__" | "constructor" | "prototype"),
                "Проверьте ключ навыка",
            )?;
            return Ok((
                args(&["config", "patch", "--stdin"]),
                Some(json!({"skills":{"entries":{(o.source.clone()):{"enabled":o.enabled}}}})),
            ));
        }
        "skill_install" | "skills_update" => {
            let update = op == "skills_update";
            let hub = o.source.strip_prefix('@').is_some_and(|s| parts(s, 2));
            let git = o.source.strip_prefix("git:").is_some_and(|s| {
                s.split_once('@')
                    .map_or_else(|| parts(s, 2), |(repo, r)| parts(repo, 2) && word(r, "._-/"))
            });
            let catalog = o.source.strip_prefix("skills-sh:").is_some_and(|s| parts(s, 3));
            let local = o.source.starts_with('~') || PathBuf::from(&o.source).is_absolute();
            check(
                !o.global || o.agent.is_empty(),
                "Выберите агента или глобальную установку",
            )?;
            check(
                !o.force_install || hub || (update && o.all),
                "Принудительная установка доступна только для ClawHub",
            )?;
            check(
                o.version.is_empty() || (hub && !update),
                "Версия доступна только для установки из ClawHub",
            )?;
            check(
                o.alias.is_empty() || (!update && (git || local)),
                "Имя доступно для Git или локального каталога",
            )?;
            let mut a = args(&["skills", if update { "update" } else { "install" }]);
            if update {
                check(
                    (o.all && o.source.is_empty()) || (!o.all && hub),
                    "Выберите все навыки или @owner/slug",
                )?;
                a.push(if o.all { "--all".into() } else { o.source.clone() });
            } else {
                check(!o.all && (hub || git || catalog || local), "Проверьте источник навыка")?;
                if local {
                    check(!ssh, "Для SSH используйте Git или каталог навыков ClawHub")?;
                    let dir = absolute(&o.source)?;
                    check(dir.join("SKILL.md").is_file(), "В каталоге нет SKILL.md")?;
                    a.push(dir.to_string_lossy().into());
                } else {
                    a.push(o.source.clone());
                }
            }
            flag(&mut a, "--agent", &o.agent, "_-")?;
            flag(&mut a, "--version", &o.version, ".+_-")?;
            flag(&mut a, "--as", &o.alias, "_-")?;
            for (yes, f) in [
                (o.global, "--global"),
                (o.force, "--force"),
                (o.force_install, "--force-install"),
                (o.acknowledge, "--acknowledge-install-policy-warning"),
            ] {
                if yes {
                    a.push(f.into());
                }
            }
            a
        }
        "update_status" | "update_dry_run" | "update_run" => {
            let mut a = args(&["update"]);
            if op == "update_status" {
                a.push("status".into());
            } else {
                a.push(if op == "update_run" {
                    "--yes".into()
                } else {
                    "--dry-run".into()
                });
                check(
                    matches!(o.channel.as_str(), "" | "stable" | "extended-stable" | "beta" | "dev"),
                    "Проверьте канал обновления",
                )?;
                check(
                    o.sha.is_empty()
                        || (o.sha.len() == 40
                            && o.sha.bytes().all(|b| b.is_ascii_hexdigit())
                            && !matches!(o.channel.as_str(), "stable" | "beta")),
                    "Проверьте SHA и канал",
                )?;
                flag(&mut a, "--channel", &o.channel, "-")?;
                flag(&mut a, "--tag", &o.tag, "._+-")?;
                flag(&mut a, "--sha", &o.sha, "")?;
                if o.no_restart {
                    a.push("--no-restart".into());
                }
                if o.accept_capabilities {
                    a.push("--accept-capabilities".into());
                }
            }
            if o.timeout != 0 {
                check((5..=3600).contains(&o.timeout), "Таймаут от 5 до 3600 секунд")?;
                a.extend(args(&["--timeout", &o.timeout.to_string()]));
            }
            a
        }
        _ => return Err("Неизвестная операция OpenClaw".into()),
    };
    // OpenClaw 2026.12.21 only accepts --json on skills list, not install/update.
    if !matches!(op, "skill_install" | "skills_update") {
        a.push("--json".into());
    }
    Ok((a, None))
}

fn project(data: &Value, ctx: &cli::Context) -> Value {
    match data {
        Value::Array(a) => Value::Array(a.iter().take(2000).map(|v| project(v, ctx)).collect()),
        Value::Object(m) => Value::Object(
            m.iter()
                .filter(|(key, _)| {
                    matches!(
                        key.as_str(),
                        "id" | "agentId"
                            | "name"
                            | "identityName"
                            | "workspace"
                            | "agentDir"
                            | "isDefault"
                            | "model"
                            | "bindings"
                            | "conflicts"
                            | "added"
                            | "updated"
                            | "skipped"
                            | "workspaceRetained"
                            | "purgeFailed"
                            | "removedBindings"
                            | "skills"
                            | "skillKey"
                            | "description"
                            | "eligible"
                            | "disabled"
                            | "slug"
                            | "source"
                            | "version"
                            | "targetDir"
                            | "ok"
                            | "code"
                            | "hint"
                            | "interrupted"
                            | "results"
                            | "status"
                            | "channel"
                            | "value"
                            | "label"
                            | "availability"
                            | "available"
                            | "latestVersion"
                            | "currentVersion"
                            | "targetVersion"
                            | "downgradeRisk"
                            | "runId"
                            | "downtimeMs"
                            | "finishedAtMs"
                            | "migrationWarnings"
                            | "inspectionErrors"
                            | "update"
                            | "immutable"
                            | "lastRun"
                            | "activeRun"
                            | "failureFacts"
                    )
                })
                .map(|(k, v)| (k.clone(), project(v, ctx)))
                .collect(),
        ),
        Value::String(s) => Value::String(ctx.clean(s)),
        v => v.clone(),
    }
}

#[tauri::command]
pub async fn openclaw_action(app: AppHandle, id: String, operation: String, options: Options) -> Result<Value> {
    let state = app.state::<OpenClawState>();
    let _guard = state.writes.lock().await;
    let ctx = cli::context(id.clone(), false).await?;
    check(ctx.p.mode != "external", "Для управления CLI подключитесь по SSH")?;
    let ssh = ctx.p.mode == "ssh";
    let op = operation.clone();
    let secs = if options.timeout != 0 {
        options.timeout.saturating_add(10)
    } else if operation == "update_run" {
        900
    } else {
        90
    };
    let (args, patch) = disk(move || build(&op, &options, ssh)).await?;
    let result = ctx.run(&args, patch, secs).await;
    note(
        &app,
        &id,
        &format!("{operation} — {}", if result.is_ok() { "OK" } else { "ошибка" }),
    );
    result.map(|data| project(&data, &ctx))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn validation() {
        let mut o = Options {
            agent: "demo".into(),
            workspace: "/srv/demo".into(),
            ..Default::default()
        };
        assert!(build("agent_add", &o, true).is_ok());
        o.bindings.push("channel:--bad".into());
        assert!(build("agent_add", &o, true).is_err());
        o.agent = "OpenClaw".into();
        assert!(build("agent_delete", &o, false).is_err());
        o.source = "@demo/tool".into();
        for op in ["skill_install", "skills_update"] {
            assert!(!build(op, &o, false).unwrap().0.iter().any(|s| s == "--json"));
        }
        assert!(build("skills", &o, false).unwrap().0.iter().any(|s| s == "--json"));
        o.global = true;
        assert!(build("skill_install", &o, false).is_err());
        o.sha = "a".repeat(40);
        o.channel = "stable".into();
        assert!(build("update_run", &o, false).is_err());
        o.channel = "dev".into();
        assert!(build("update_run", &o, false).is_ok());
        o.timeout = 1;
        assert!(build("update_run", &o, false).is_err());
        o.source = "demo.test".into();
        assert_eq!(
            build("skill_toggle", &o, false).unwrap().1.unwrap()["skills"]["entries"]["demo.test"]["enabled"],
            false
        );
    }
}
