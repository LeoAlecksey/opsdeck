/**
 * Имена событий Tauri: интерфейс слушает их через `listen`, бэкенд шлёт через `Emitter`.
 * Держите в паре с `src-tauri/src/events.rs`: совпадение имён и шаблонов проверяет тест
 * контракта (`tests/unit/ipc-contract.test.ts`).
 */
export const IDE_STATUS = "ide-status";
export const IDE_OPEN_FILE = "ide-open-file";
export const UPDATE_PROGRESS = "update-progress";
export const TASK_REMINDER = "task-reminder";
export const TERM_HANDOFF = "term-handoff";
export const KP_LOCKED = "kp-locked";
export const KP_CHANGED = "kp-changed";
export const KP_RELOAD_FAILED = "kp-reload-failed";
export const AI_PROGRESS = "ai-progress";
export const AI_INSTALLED = "ai-installed";
export const AI_FALLBACK = "ai-fallback";
export const PB_LOCKED = "pb-locked";
export const ALERTS_CHANGED = "alerts-changed";
export const ALERTS_POLL = "alerts-poll";
export const ALERTS_ERROR = "alerts-error";
/** Отправляет вынесенное окно через `emitTo("main", …)`, слушает главное окно. */
export const POPOUT_ROUTE = "popout-route";

export const ptyData = (id: string) => `pty-data-${id}`;
export const ptyExit = (id: string) => `pty-exit-${id}`;
export const ptyRecord = (id: string) => `pty-record-${id}`;
export const k8sWatch = (id: string) => `k8s-watch-${id}`;
export const k8sLog = (id: string) => `k8s-log-${id}`;
export const k8sLogEnd = (id: string) => `k8s-log-end-${id}`;
export const k8sLogPods = (id: string) => `k8s-log-pods-${id}`;
export const portScan = (id: string) => `port-scan-${id}`;
export const toolLine = (runId: string) => `tool-line-${runId}`;
export const toolExit = (runId: string) => `tool-exit-${runId}`;
export const aiChat = (id: string) => `ai-chat-${id}`;
export const aiChatDone = (id: string) => `ai-chat-done-${id}`;
