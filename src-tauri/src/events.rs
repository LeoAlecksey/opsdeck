//! Имена событий Tauri: бэкенд шлёт их через `Emitter`, интерфейс слушает через `listen`.
//! Держите в паре с `src/modules/events.ts`: совпадение имён и шаблонов проверяет тест
//! контракта (`tests/unit/ipc-contract.test.ts`).

pub const IDE_STATUS: &str = "ide-status";
pub const IDE_OPEN_FILE: &str = "ide-open-file";
pub const UPDATE_PROGRESS: &str = "update-progress";
pub const TASK_REMINDER: &str = "task-reminder";
pub const TERM_HANDOFF: &str = "term-handoff";
pub const KP_LOCKED: &str = "kp-locked";
pub const KP_CHANGED: &str = "kp-changed";
pub const KP_RELOAD_FAILED: &str = "kp-reload-failed";
pub const AI_PROGRESS: &str = "ai-progress";
pub const AI_INSTALLED: &str = "ai-installed";
pub const AI_FALLBACK: &str = "ai-fallback";
pub const PB_LOCKED: &str = "pb-locked";
pub const ALERTS_CHANGED: &str = "alerts-changed";
pub const ALERTS_POLL: &str = "alerts-poll";
pub const ALERTS_ERROR: &str = "alerts-error";
/// Отправляет вынесенное окно через `emitTo("main", …)`, слушает главное окно: обе стороны в TS.
#[allow(dead_code)]
pub const POPOUT_ROUTE: &str = "popout-route";

pub fn pty_data(id: &str) -> String { format!("pty-data-{id}") }
pub fn pty_exit(id: &str) -> String { format!("pty-exit-{id}") }
pub fn pty_record(id: &str) -> String { format!("pty-record-{id}") }
pub fn k8s_watch(id: &str) -> String { format!("k8s-watch-{id}") }
pub fn k8s_log(id: &str) -> String { format!("k8s-log-{id}") }
pub fn k8s_log_end(id: &str) -> String { format!("k8s-log-end-{id}") }
pub fn k8s_log_pods(id: &str) -> String { format!("k8s-log-pods-{id}") }
pub fn port_scan(id: &str) -> String { format!("port-scan-{id}") }
pub fn tool_line(run_id: &str) -> String { format!("tool-line-{run_id}") }
pub fn tool_exit(run_id: &str) -> String { format!("tool-exit-{run_id}") }
pub fn ai_chat(id: &str) -> String { format!("ai-chat-{id}") }
pub fn ai_chat_done(id: &str) -> String { format!("ai-chat-done-{id}") }
