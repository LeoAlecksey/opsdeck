//! Each conversation has its own Gateway session. Prompts always travel over stdin.
use super::*;
use tokio::sync::oneshot;

#[derive(Default)]
pub(super) struct ChatState {
    pending: Mutex<HashMap<(String, String), oneshot::Sender<()>>>,
    files: tokio::sync::Mutex<()>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ChatTurn {
    session: String,
    agent: String,
    question: String,
    answer: String,
    model: String,
    seconds: u64,
}

fn args_for(agent: &str, session: &str) -> Result<Vec<String>> {
    check(
        actions::word(agent, "_-")
            && agent.len() <= 64
            && uuid::Uuid::parse_str(session).is_ok_and(|v| v.to_string() == session),
        "Некорректный агент или диалог",
    )?;
    Ok(cli::args(&[
        "agent",
        "--agent",
        agent,
        "--session-key",
        &format!("agent:{agent}:opsdeck-{session}"),
        "--message-file",
        "-",
        "--thinking",
        "off",
        "--timeout",
        "900",
        "--json",
    ]))
}

fn reply(data: &Value, token: Option<&str>) -> Result<(String, String)> {
    let result = data.get("result").unwrap_or(data);
    let payloads = result["payloads"].as_array().ok_or("Агент не вернул ответ")?;
    check(
        data["status"] != "error" && !payloads.iter().any(|p| p["isError"] == true),
        "Ошибка агента. Проверьте модель и доступный контекст",
    )?;
    let raw = payloads
        .iter()
        .filter_map(|p| p["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    check(
        !raw.trim().is_empty() && raw.len() <= 256 * 1024,
        "Ответ пуст или слишком большой",
    )?;
    let meta = &result["meta"]["agentMeta"];
    let model = [meta["provider"].as_str(), meta["model"].as_str()]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>()
        .join("/");
    Ok((clean(&raw, token), clean(&model, token)))
}

fn clean(s: &str, token: Option<&str>) -> String {
    let text: String = s
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    match token.filter(|t| !t.is_empty()) {
        Some(t) => text.replace(t, "***"),
        None => text,
    }
}

// Bind the local history to the actual endpoint as well as the profile ID.
fn filename(p: &OpenClawProfile) -> String {
    use sha2::{Digest, Sha256};
    let key = (
        &p.id,
        &p.mode,
        &p.ssh_host,
        &p.gateway_url,
        &p.state_dir,
        &p.config_path,
    );
    format!(
        "openclaw/{}/chat-{:x}.json",
        p.id,
        Sha256::digest(serde_json::to_vec(&key).unwrap())
    )
}

async fn history(
    app: &AppHandle,
    p: &OpenClawProfile,
    add: Option<ChatTurn>,
    remove: Option<String>,
) -> Result<Vec<ChatTurn>> {
    let state = app.state::<OpenClawState>();
    let _guard = state.chats.files.lock().await;
    let name = filename(p);
    let id = p.id.clone();
    disk(move || {
        let mut rows: Vec<ChatTurn> = store::load_json(&name)?;
        if add.is_none() && remove.is_none() {
            return Ok(rows);
        }
        if let Some(key) = remove.as_ref() {
            rows.retain(|v| &v.session != key);
        }
        if let Some(row) = add {
            rows.push(row);
        }
        let mut bytes = 0;
        let keep = rows
            .iter()
            .rev()
            .take(200)
            .take_while(|v| {
                bytes += v.question.len() + v.answer.len();
                bytes <= 4 * 1024 * 1024
            })
            .count();
        rows.drain(..rows.len() - keep);
        let dir = store::config_dir()?.join("openclaw").join(id);
        std::fs::create_dir_all(&dir).map_err(|_| "Не удалось создать каталог чата")?;
        store::restrict(&dir, 0o700)?;
        store::save_json(&name, &rows)?;
        if remove.is_some() {
            let backup = store::config_dir()?.join(format!("{name}.bak"));
            if backup.exists() {
                std::fs::remove_file(backup).map_err(|_| "Не удалось удалить копию диалога")?;
            }
        }
        Ok(rows)
    })
    .await
}

#[tauri::command]
pub async fn openclaw_chat_history(app: AppHandle, id: String) -> Result<Vec<ChatTurn>> {
    let ctx = cli::context(id, false).await?;
    history(&app, &ctx.p, None, None).await
}

#[tauri::command]
pub async fn openclaw_chat_forget(app: AppHandle, id: String, session: String) -> Result<()> {
    let ctx = cli::context(id, false).await?;
    history(&app, &ctx.p, None, Some(session)).await.map(|_| ())
}

#[tauri::command]
pub async fn openclaw_chat_cancel(app: AppHandle, id: String, session: String) -> Result<()> {
    if let Some(tx) = app
        .state::<OpenClawState>()
        .chats
        .pending
        .lock()
        .unwrap()
        .remove(&(id, session))
    {
        let _ = tx.send(());
    }
    Ok(())
}

#[tauri::command]
pub async fn openclaw_chat_send(
    app: AppHandle,
    id: String,
    agent: String,
    session: String,
    message: String,
) -> Result<ChatTurn> {
    let args = args_for(&agent, &session)?;
    check(
        !message.trim().is_empty() && message.len() <= 32768 && !message.contains('\0'),
        "Введите сообщение до 32 КиБ",
    )?;
    let ctx = cli::context(id.clone(), false).await?;
    check(ctx.p.mode != "external", "Для чата подключитесь по SSH")?;
    if ctx.p.provider == "local" {
        check(
            ai::has_lease(&app, &ctx.p.holder()),
            "Сначала синхронизируйте локальный ИИ",
        )?;
    }
    let state = app.state::<OpenClawState>();
    let (tx, rx) = oneshot::channel();
    let key = (id, session.clone());
    {
        let mut pending = state.chats.pending.lock().unwrap();
        check(!pending.contains_key(&key), "Дождитесь ответа агента")?;
        pending.insert(key.clone(), tx);
    }
    let start = std::time::Instant::now();
    let token = ctx.token.as_ref().map(|s| s.as_str());
    let question = clean(&message, token);
    let result = tokio::select! {
        _=rx=>return Err("Ожидание прервано. Агент может продолжать работу на сервере".into()),
        result=ctx.chat(&args,Secret::new(message))=>result
    };
    state.chats.pending.lock().unwrap().remove(&key);
    let (answer, model) = reply(&result?, token)?;
    let turn = ChatTurn {
        agent,
        session,
        question,
        answer,
        model,
        seconds: start.elapsed().as_secs(),
    };
    history(&app, &ctx.p, Some(turn.clone()), None).await?;
    Ok(turn)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn chat_uses_stdin_and_scoped_keys() {
        let key = uuid::Uuid::new_v4().to_string();
        let args = args_for("demo", &key).unwrap();
        assert!(args.contains(&format!("agent:demo:opsdeck-{key}")));
        assert!(args.windows(2).any(|a| a == ["--message-file", "-"]));
        for id in ["--bad", "a:b", "a b", "x;id"] {
            assert!(args_for(id, &key).is_err());
        }
        assert!(args_for("ok", "../demo").is_err());
    }
    #[test]
    fn chat_output_preserves_lines_and_rejects_failures() {
        let d = json!({"result":{"payloads":[{"text":"first\ndemo"},{"text":"last"}],"meta":{"agentMeta":{"provider":"opsdeck","model":"local"}}}});
        assert_eq!(
            reply(&d, Some("demo")).unwrap(),
            ("first\n***\n\nlast".into(), "opsdeck/local".into())
        );
        assert!(reply(&json!({"payloads":[{"text":"failed","isError":true}]}), None).is_err());
    }
}
