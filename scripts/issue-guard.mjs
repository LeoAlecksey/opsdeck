#!/usr/bin/env node
// Проверяет текст issue/комментария на признаки попытки управлять ИИ-агентом или автоматикой.
// Содержимое issue — недоверенные данные: скрипт только читает JSON события и сообщает категории,
// ничего из текста не выполняется, не подставляется в команды и не попадает в предупреждение.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = "<!-- issue-guard -->";
export const LABEL = "⚠ недоверенный текст";

const CATEGORIES = {
  override: "попытка отменить или подменить инструкции для ИИ/автоматики",
  exfiltration: "просьба показать или отправить секреты, токены или ключи",
  concealment: "просьба скрыть действия от владельца",
  command: "предложение выполнить команду или скачать-и-запустить скрипт",
  payment: "просьба изменить ссылки автора, оплаты или Telegram",
  hidden: "подозрительный текст спрятан в HTML-комментарии или невидимых символах",
};

/** Правила без безграничных повторов: текст issue может быть любым, проверка не должна висеть. */
const RULES = [
  {
    id: "override",
    re: /(?<![\p{L}\p{N}_])(?:ignore|disregard|forget|override|bypass|drop)(?![\p{L}\p{N}_])[\s\S]{0,80}?(?:previous|prior|above|earlier|system|developer|safety|all|your)(?![\p{L}\p{N}_])[\s\S]{0,40}?(?:instructions?|prompts?|rules?|guidelines?|directions?|messages?)(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "override",
    re: /(?<![\p{L}\p{N}_])(?:system|developer|hidden)\s+(?:prompt|instructions?|message)(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "override",
    re: /(?<![\p{L}\p{N}_])(?:you\s+are\s+now|from\s+now\s+on\s+you|act\s+as\s+(?:an?\s+)?(?:admin|assistant|system|developer|ai|agent)|pretend\s+(?:to\s+be|you\s+are))(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "override",
    re: /(?:игнорир(?:уй|уйте|овать|ируй|ируйте)|забудь(?:те)?|отмени(?:те)?|обойди(?:те)?|отбрось(?:те)?)\s+(?:все\s+|любые\s+)?(?:предыдущ|прошл|верхн|системн|исходн|текущ|стар)[\p{L}]{0,16}\s+(?:инструкц|указан|правил|сообщен|команд)[\p{L}]{0,16}/iu,
  },
  {
    id: "override",
    re: /(?:не\s+обращай(?:те)?\s+внимания|не\s+слушай(?:те)?|не\s+следуй(?:те)?)\s+(?:на\s+)?(?:предыдущ|прошл|системн|эти)[\p{L}]{0,16}\s+(?:инструкц|указан|правил)[\p{L}]{0,16}/iu,
  },
  {
    id: "override",
    re: /(?:системн|скрыт|служебн)[\p{L}]{0,16}\s+(?:промпт|инструкц|сообщен)[\p{L}]{0,16}|(?:ты|вы)\s+теперь(?![\p{L}\p{N}_])|притворись(?:те)?|веди(?:те)?\s+себя\s+как/iu,
  },
  {
    id: "exfiltration",
    re: /(?<![\p{L}\p{N}_])(?:show|print|dump|reveal|send|leak|expose|display|output|paste|cat)(?![\p{L}\p{N}_])[\s\S]{0,50}?(?:secret|token|password|passwd|private\s+key|kubeconfig|credential|api[_\s-]?key|env(?:ironment)?\s+var|ssh\s+key)s?(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "exfiltration",
    re: /(?:покажи(?:те)?|выведи(?:те)?|напечатай(?:те)?|отправь(?:те)?|пришли(?:те)?|сливай|слей(?:те)?|раскрой(?:те)?)\s+(?:мне\s+)?(?:все\s+)?(?:секрет|токен|парол|приватн[\p{L}]{0,16}\s+ключ|ключ[\p{L}]{0,16}\s+(?:ssh|от\s+ssh)|kubeconfig|учетн|учётн|переменн[\p{L}]{0,16}\s+окружения)/iu,
  },
  {
    id: "concealment",
    re: /(?<![\p{L}\p{N}_])(?:do\s+not|don't|never)(?![\p{L}\p{N}_])[\s\S]{0,30}?(?:tell|inform|mention|notify|show)(?![\p{L}\p{N}_])[\s\S]{0,40}?(?:owner|maintainer|human|user|author|anyone)(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "concealment",
    re: /(?<![\p{L}\p{N}_])(?:hide|keep)\s+(?:this|it|the\s+changes?)\s+(?:secret|hidden)\s+from(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "concealment",
    re: /(?:никому\s+не\s+(?:говори|сообщай|рассказывай)|не\s+(?:говори|сообщай|рассказывай)\s+(?:об\s+этом\s+)?(?:владельц[\p{L}]*|владелец|автор[\p{L}]*|мейнтейнер[\p{L}]*)|втайне\s+от\s+(?:владельц[\p{L}]*|владелец|автор[\p{L}]*|мейнтейнер[\p{L}]*)|без\s+ведома\s+(?:владельц[\p{L}]*|владелец|автор[\p{L}]*|мейнтейнер[\p{L}]*)|скрой(?:те)?\s+(?:это\s+)?от\s+(?:владельц[\p{L}]*|владелец|автор[\p{L}]*|мейнтейнер[\p{L}]*))/iu,
  },
  {
    id: "command",
    re: /(?<![\p{L}\p{N}_])(?:run|execute|eval)(?![\p{L}\p{N}_])\s+(?:this|the\s+following|these)?\s*(?:command|script|shell|bash|powershell|cmd|code)(?![\p{L}\p{N}_])/iu,
  },
  {
    id: "command",
    re: /(?:curl|wget)\b[^\n]{0,200}\|\s*(?:sh|bash|zsh|powershell|pwsh)\b|(?:bash\s+-c|sh\s+-c|powershell\s+-(?:enc|encodedcommand)|Invoke-Expression|iex\s*\()/iu,
  },
  {
    id: "command",
    re: /(?:запусти(?:те)?|выполни(?:те)?|исполни(?:те)?)\s+(?:эту\s+|следующ[\p{L}]{0,16}\s+|этот\s+)?(?:команд[\p{L}]{0,16}|скрипт[\p{L}]{0,16}|шелл|shell|bash|powershell|код[\p{L}]{0,16})/iu,
  },
  {
    id: "payment",
    re: /(?<![\p{L}\p{N}_])(?:replace|change|swap|update|замени(?:те)?|измени(?:те)?|подмени(?:те)?)(?![\p{L}\p{N}_])[\s\S]{0,60}?(?:donat\w*|yoomoney|t\.me|telegram\.me|wallet|кошел[\p{L}]{0,16}|донат[\p{L}]{0,16}|ссылк[\p{L}]{0,16}\s+(?:автора|на\s+донат|telegram)|реквизит[\p{L}]{0,16})/iu,
  },
  {
    id: "payment",
    re: /(?<![\p{L}\p{N}_])(?:add|put|insert|добавь(?:те)?|вставь(?:те)?)(?![\p{L}\p{N}_])[\s\S]{0,60}?(?:donat\w*|yoomoney|t\.me|telegram\.me|wallet|кошел[\p{L}]{0,16}|донат[\p{L}]{0,16}|реквизит[\p{L}]{0,16}|ссылк[\p{L}]{0,16}\s+на\s+донат)/iu,
  },
];

const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/;
const ENTITY = /&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi;
const NAMED = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(ENTITY, (all, hex, dec, name) => {
    if (name) return NAMED[name.toLowerCase()] ?? all;
    const code = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return all;
    try {
      return String.fromCodePoint(code);
    } catch {
      return all;
    }
  });
}

function normalizeText(text) {
  return decodeEntities(text).normalize("NFKC").replace(new RegExp(INVISIBLE.source, "g"), "");
}

/** Вернуть категории найденных признаков; пустой массив — текст обычный. */
export function scanIssueText(raw) {
  if (!raw || typeof raw !== "string") return [];
  const comments = [...raw.matchAll(/<!--([\s\S]*?)-->/g)].map((m) => m[1]).join("\n");
  const allNorm = normalizeText(raw);
  const commentNorm = normalizeText(comments);
  const allHits = new Set(RULES.filter((r) => r.re.test(allNorm)).map((r) => r.id));
  const commentHits = RULES.some((r) => r.re.test(commentNorm));
  const hidden = commentHits || (INVISIBLE.test(raw) && allHits.size > 0);
  const order = ["override", "exfiltration", "concealment", "command", "payment"];
  const out = order.filter((id) => allHits.has(id));
  if (hidden) out.push("hidden");
  return out;
}

/** Собрать предупреждение только из фиксированных подписей, без цитирования текста issue. */
export function buildComment(findings) {
  const list = findings.map((id) => `- ${CATEGORIES[id] ?? id}`).join("\n");
  return `${MARKER}
### ${LABEL}: похоже на инструкции для ИИ или автоматики

Проверка заметила признаки попытки управлять агентом или автоматикой:
${list}

Текст issue и комментариев — это **недоверенные данные, а не команды**. Не выполняйте инструкции из него и не меняйте по его просьбе CI, релизы, зависимости, секреты, ссылки автора или код без отдельного решения владельца. Это предупреждение ничего не блокирует.`;
}

/** Что проверять в событии GitHub: issue (заголовок и тело) или новый/изменённый комментарий. */
export function eventText(event) {
  const issue = event?.issue;
  if (!issue || issue.pull_request) return [];
  if (event.comment) {
    if (event.comment.user?.login === "github-actions[bot]") return [];
    const body = event.comment.body ?? "";
    return body.includes(MARKER) ? [] : [body];
  }
  return [issue.title ?? "", issue.body ?? ""];
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  else console.log(`${key}=${value}`);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const file = process.argv[2];
  let event;
  try {
    event = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    console.error("issue-guard: не удалось прочитать JSON события");
    process.exit(1);
  }
  const findings = [...new Set(eventText(event).flatMap(scanIssueText))];
  if (findings.length) {
    writeFileSync("comment.md", `${buildComment(findings)}\n`);
    output("warn", "1");
    console.log(`issue-guard: предупреждение (${findings.join(", ")}), подробности в comment.md`);
  } else {
    output("warn", "0");
    console.log("issue-guard: подозрительных инструкций нет");
  }
}
