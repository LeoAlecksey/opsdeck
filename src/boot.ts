// Точка входа страницы: рабочее место окружения или, когда окружений несколько и окно ещё не
// выбрало своё, — выбор окружения (profile.rs решает это до загрузки страницы).
import { bootInfo } from "./modules/profiles";
import { logUi } from "./modules/ui";
import { loadI18n } from "./i18n";

// the English dictionary is a separate chunk and must be in place before the interface is drawn
async function boot() {
  // a chunk read error must not leave a blank window: the interface still starts (in Russian)
  await loadI18n().catch((err) => logUi("error", `i18n: ${err?.stack ?? err}`));
  if (bootInfo().picker) await import("./picker");
  else await import("./main");
}

void boot();
