import { invoke as tauriInvoke, type InvokeArgs, type InvokeOptions } from "@tauri-apps/api/core";

/** Текст ошибки для журнала: без аргументов команды, в которых бывают пароли и ввод пользователя. */
export function ipcErrorText(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/**
 * Единая точка входа для команд бэкенда: отклонённая команда попадает в журнал приложения
 * с именем и текстом ошибки, а вызывающий код получает исходную ошибку. Сама запись в журнал
 * идёт напрямую через Tauri, иначе ошибка `log_ui` рекурсивно писала бы себя в журнал.
 */
export async function invoke<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await tauriInvoke<T>(cmd, args, options);
  } catch (err) {
    if (cmd !== "log_ui") {
      try {
        await tauriInvoke("log_ui", { level: "error", message: `command ${cmd}: ${ipcErrorText(err)}` });
      } catch { /* журнал не должен подменять исходную ошибку */ }
    }
    throw err;
  }
}
