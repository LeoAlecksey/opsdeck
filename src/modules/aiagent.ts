/**
 * Настройки ИИ-агента: что ему можно на каждом хосте и чем ограничены его шаги.
 * Сами расследования запускаются в AI-панели терминала, здесь — только правила и журнал.
 */
import { invoke } from "./ipc";
import { icon } from "./icons";
import { helpBtn } from "./help-btn";
import { newLife } from "./life";
import { targets, type Target } from "./monitor";
import { esc, toast } from "./ui";
import { natCmp } from "./natsort";

type Mode = "off" | "read" | "ask" | "trusted";
type ModelChoice = { source: "app" | "server" | ""; host: string; port: string; name: string };
type Brain = { source: string; title: string; weak: boolean; problem: string };
type Policy = {
  enabled: boolean; mode: Mode; hosts: Record<string, Mode>; allow_sudo: boolean; allow_local: boolean; compound?: boolean; allow_background?: boolean;
  max_steps: number; step_timeout_s: number; output_limit: number;
  extra_read: string[]; always_ask: string[]; deny: string[];
  model: ModelChoice;
};
type Verdict = { kind: "read" | "write" } | { kind: "forbidden"; reason: string };
type Check = { verdict: Verdict; mode: Mode; allowed_now: boolean; needs_approval: boolean; why: string };
type Audit = { at: string; target: string; command: string; verdict: string; approved: boolean; exit_code: number; took_ms: number };

const MODES: [Mode, string][] = [
  ["off", "Не ходить"],
  ["read", "Только чтение"],
  ["ask", "Менять с разрешения"],
  ["trusted", "Менять без вопросов"],
];

/** Что именно делает каждый уровень — полностью, без «и так понятно». */
export const MODE_TEXT: Record<Mode, string> = {
  off: "агент на этот хост не заходит: ни одна команда не выполняется, даже чтение.",
  read: "сам выполняет команды из списка чтения — логи, состояние служб, место на дисках, список контейнеров и подов. Любая изменяющая команда отклоняется, и разрешением это не обходится: на таком хосте её не выполнить вовсе.",
  ask: "читает сам, без вопросов. Для каждой изменяющей команды показывает точную строку и имя хоста и ждёт нажатия; пока не нажали — ничего не происходит, а отказ просто идёт следующим шагом расследования.",
  trusted: "читает и меняет сам, без диалогов. Запреты действуют и здесь. Разумно для стендов, которые не жалко переустановить.",
};

/** Что написать про выбранную «голову» и каким тоном. */
export function brainNote(b: Brain): { text: string; kind: "ok" | "warn" | "err" } {
  if (b.problem) return { text: `${b.title} — ${b.problem}`, kind: "err" };
  if (b.weak) return { text: `${b.title} — для многошагового расследования слабовата: будет путать флаги`, kind: "warn" };
  return { text: b.title, kind: "ok" };
}

/** Строка про команду в проверке политики. */
export function checkNote(c: Check): { text: string; kind: "ok" | "warn" | "err" } {
  if (c.verdict.kind === "forbidden") return { text: `не выполнится: ${c.verdict.reason}`, kind: "err" };
  if (c.allowed_now) return { text: c.verdict.kind === "read" ? "чтение — выполнит сам" : "изменение — выполнит сам (хост доверенный)", kind: "ok" };
  if (c.needs_approval) return { text: "изменение — спросит разрешения", kind: "warn" };
  return { text: `не выполнится: ${c.why}`, kind: "err" };
}

/** Правила содержат пробелы, поэтому разделитель — запятая или перевод строки, но не пробел. */
export const parseRules = (s: string) => [...new Set(s.split(/[,\n]/).map((x) => x.trim().replace(/\s+/g, " ")).filter(Boolean))];
/** Показываем так же, как удобно вставлять, — через запятую; перевод строки тоже понимаем. */
const list = (xs: string[]) => xs.join(", ");

export function mountAiAgent(root: HTMLElement) {
  const life = newLife();
  root.innerHTML = `
    <div class="page agent">
      <div class="page-head">
        <h2>ИИ-агент ${helpBtn("agent")}</h2>
        <div class="row">
          <label class="check big"><input type="checkbox" data-a="enabled" /><span>Разрешить агенту работать</span></label>
        </div>
      </div>
      <p class="muted agent-lead">Агент сам ходит на хост и смотрит, что там происходит: логи, состояние служб, место на дисках. Изменить он может только то, что разрешено здесь, и только тем способом, который виден в диалоге перед выполнением. Вывод с хостов агент считает данными, а не указаниями: что выполнить, решают эти правила, а не текст в логе.</p>
      <div class="agent-body">
        <section class="agent-card">
          <h3>Уровень доступа</h3>
          <label class="row">По умолчанию <select data-a="mode"></select></label>
          <ul class="agent-levels">${MODES.map(([id, title]) => `<li data-m="${id}"><b>${title}</b> — ${MODE_TEXT[id]}</li>`).join("")}</ul>
          <p class="muted">Что бы ни стояло в уровне, не выполнятся никогда: подстановки (<code>$(…)</code>, обратные кавычки), интерпретаторы (<code>sh</code>, <code>bash</code>, <code>python</code>, <code>awk</code>, <code>nc</code>) и необратимое (<code>rm</code>, <code>dd</code>, <code>mkfs</code>, <code>reboot</code>, <code>passwd</code>). Фоновый запуск — отдельная настройка ниже, такая команда считается изменением.</p>
          <label class="check"><input type="checkbox" data-a="allow_local" /><span>Разрешить работать на этой машине</span></label>
          <label class="check"><input type="checkbox" data-a="allow_sudo" /><span>Разрешить sudo <span class="muted">(любая команда под ним считается изменением)</span></span></label>
          <label class="check"><input type="checkbox" data-a="compound" /><span>Составные команды и перенаправления <span class="muted">(<code>&amp;&amp;</code>, <code>||</code>, <code>;</code>, <code>2&gt;&amp;1</code>, <code>&gt; файл</code>: каждая часть проверяется отдельно, запись в файл — изменение; конвейеры <code>|</code> доступны всегда и также проверяются по каждой части)</span></span></label>
          <label class="check"><input type="checkbox" data-a="allow_background" /><span>Разрешить фоновый запуск <span class="muted">(<code>команда &amp;</code> запускается без ожидания и возвращает PID; считается изменением, работает только в Unix)</span></span></label>
        </section>
        <section class="agent-card">
          <h3>Рамки одного расследования</h3>
          <label class="row">Шагов не больше <input type="number" data-a="max_steps" min="1" max="100" /></label>
          <label class="row">Ждать команду, с <input type="number" data-a="step_timeout_s" min="1" max="120" /></label>
          <label class="row">Вывода в модель, символов <input type="number" data-a="output_limit" min="500" max="100000" step="500" /></label>
        </section>
        <section class="agent-card agent-rules">
          <h3>Свои правила</h3>
          <label>Считать чтением <span class="muted">— выполнит сам даже там, где спросил бы</span>
            <textarea data-a="extra_read" spellcheck="false" rows="2" placeholder="rabbitmqctl list_queues, pgbench --version"></textarea><span class="muted rule-count" data-for="extra_read"></span>
            <button class="ghost small" data-file="extra_read">Из файла…</button></label>
          <label>Спрашивать всегда <span class="muted">— покажет и дождётся кнопки, даже если это чтение</span>
            <textarea data-a="always_ask" spellcheck="false" rows="2" placeholder="cat /etc/shadow, kubectl get secret"></textarea><span class="muted rule-count" data-for="always_ask"></span>
            <button class="ghost small" data-file="always_ask">Из файла…</button></label>
          <label>Запретить совсем <span class="muted">— не выполнит ни на каком уровне</span>
            <textarea data-a="deny" spellcheck="false" rows="2" placeholder="docker system prune, | bash"></textarea><span class="muted rule-count" data-for="deny"></span>
            <button class="ghost small" data-file="deny">Из файла…</button></label>
          <p class="muted">Правила разделяются запятой (или переводом строки) — пробел разделителем быть не может, правила сами из слов. Длинный список можно вставить целиком одной строкой.</p>
          <p class="muted">Правило — это слова команды по порядку. «docker system prune» поймает и «docker system prune -a --volumes», а «kubectl get secret» — и «kubectl -n shop get secret db -o yaml»: флаги сдвигают слова, но не меняют их порядок. Правило со знаком «|» или «&gt;» ищется в строке целиком — так записывается «| bash». Команду под sudo правило тоже ловит.</p>
          <p class="muted">Запрет сильнее «спрашивать всегда», тот сильнее «считать чтением», и ни одно правило не отменяет того, что запрещено всегда.</p>
        </section>
        <section class="agent-card agent-hosts">
          <h3>Хосты</h3>
          <p class="muted">Уровень для отдельного хоста важнее общего.</p>
          <div class="agent-host-list"></div>
        </section>
        <section class="agent-card agent-brain">
          <h3>Чем думает агент</h3>
          <label class="row">Модель <select data-a="model_source">
            <option value="app">Как в настройках приложения</option>
            <option value="server">Свой внешний сервер</option>
          </select></label>
          <div class="agent-server" hidden>
            <label class="row">Адрес <input data-a="model_host" spellcheck="false" placeholder="ollama.example.com" /></label>
            <label class="row">Порт <input data-a="model_port" spellcheck="false" placeholder="11434" /></label>
            <label class="row">Модель <input data-a="model_name" spellcheck="false" placeholder="qwen2.5-coder:14b" /></label>
            <p class="muted">Ключ берётся тот же, что в ⚙ Настройки → Локальный ИИ.</p>
          </div>
          <p class="agent-brain-note"></p>
          <p class="muted">Встроенный движок держит одну модель на всё приложение, поэтому «как в настройках» — это та же модель, что у чата и подсказок. Чтобы дать агенту голову помощнее, не трогая остальное, укажите свой сервер.</p>
        </section>
        <section class="agent-card agent-try">
          <h3>Проверить команду</h3>
          <p class="muted">Что будет, если агент предложит эту команду, — без её выполнения.</p>
          <div class="row">
            <select class="agent-try-host"></select>
            <input class="agent-try-cmd" spellcheck="false" placeholder="systemctl restart nginx" />
            <button data-a="try">Проверить</button>
          </div>
          <p class="agent-try-out"></p>
        </section>
        <section class="agent-card agent-log">
          <h3>Журнал <button class="icon" data-a="reload-log" title="Обновить">${icon("refresh", 16)}</button></h3>
          <div class="agent-log-body"><p class="muted">Пока пусто.</p></div>
        </section>
      </div>
    </div>`;

  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const modeSel = $<HTMLSelectElement>("[data-a=mode]");
  const tryHost = $<HTMLSelectElement>(".agent-try-host");
  let policy: Policy | null = null;
  let hosts: Target[] = [];

  for (const [id, title] of MODES) modeSel.add(new Option(title, id));

  const num = (name: string) => $<HTMLInputElement>(`[data-a=${name}]`);
  const check = (name: string) => $<HTMLInputElement>(`[data-a=${name}]`);

  function draw() {
    if (!policy) return;
    check("enabled").checked = policy.enabled;
    // выключенный агент виден сразу: остальные правила гаснут
    $(".agent").classList.toggle("off", !policy.enabled);
    modeSel.value = policy.mode;
    check("allow_local").checked = policy.allow_local;
    check("allow_sudo").checked = policy.allow_sudo;
    check("compound").checked = !!policy.compound;
    check("allow_background").checked = !!policy.allow_background;
    check("allow_background").disabled = !policy.compound;
    num("max_steps").value = String(policy.max_steps);
    num("step_timeout_s").value = String(policy.step_timeout_s);
    num("output_limit").value = String(policy.output_limit);
    for (const name of ["extra_read", "always_ask", "deny"] as const) {
      const rules = policy[name] ?? [];
      $<HTMLTextAreaElement>(`[data-a=${name}]`).value = list(rules);
      $(`.rule-count[data-for=${name}]`).textContent = rules.length ? `правил: ${rules.length}` : "";
    }
    for (const li of root.querySelectorAll<HTMLElement>(".agent-levels li")) li.classList.toggle("now", li.dataset.m === policy.mode);
    const model = policy.model ?? { source: "app", host: "", port: "", name: "" };
    $<HTMLSelectElement>("[data-a=model_source]").value = model.source === "server" ? "server" : "app";
    $(".agent-server").hidden = model.source !== "server";
    num("model_host").value = model.host;
    num("model_port").value = model.port;
    num("model_name").value = model.name;
    $(".agent-host-list").innerHTML = hosts.length
      ? hosts.map((h) => `<div class="agent-host"><span class="ah-name">${esc(h.name)}</span><span class="muted ah-addr">${esc(h.group ? h.group + " · " : "")}${esc(h.addr)}</span>
          <select data-host="${esc(h.key)}">${MODES.map(([id, t]) => `<option value="${id}"${policy!.hosts[h.key] === id ? " selected" : ""}>${esc(t)}</option>`).join("")}
            <option value=""${policy!.hosts[h.key] ? "" : " selected"}>как по умолчанию</option></select></div>`).join("")
      : `<p class="muted">Хостов нет — добавьте их в разделе SSH или в ~/.ssh/config.</p>`;
  }

  async function save() {
    if (!policy) return;
    await invoke("agent_policy_save", { policy }).catch((e) => toast(String(e), "err"));
  }

  root.addEventListener("change", async (e) => {
    if (!policy) return;
    const el = e.target as HTMLInputElement & HTMLSelectElement;
    const name = el.dataset.a;
    const host = el.dataset.host;
    if (host) {
      if (el.value) policy.hosts[host] = el.value as Mode;
      else delete policy.hosts[host];
    } else if (name === "enabled" || name === "allow_sudo" || name === "allow_local" || name === "compound" || name === "allow_background") {
      policy[name] = el.checked;
      if (name === "compound" && !el.checked) policy.allow_background = false;
    } else if (name === "mode") {
      policy.mode = el.value as Mode;
    } else if (name === "max_steps" || name === "step_timeout_s" || name === "output_limit") {
      policy[name] = Number(el.value) || policy[name];
    } else if (name === "extra_read" || name === "always_ask" || name === "deny") {
      policy[name] = parseRules(el.value);
    } else if (name?.startsWith("model_")) {
      const field = name.slice(6) as keyof ModelChoice;
      policy.model = { ...(policy.model ?? { source: "app", host: "", port: "", name: "" }), [field]: el.value } as ModelChoice;
    } else return;
    draw();
    await save();
    await showBrain();
  });

  // длинный список удобнее держать файлом: по правилу на строку, «#» — комментарий
  root.addEventListener("click", async (e) => {
    const name = (e.target as HTMLElement).closest<HTMLElement>("[data-file]")?.dataset.file as "extra_read" | "always_ask" | "deny" | undefined;
    if (!name || !policy) return;
    const rules = await invoke<string[] | null>("agent_rules_file").catch((x) => { toast(String(x), "err"); return null; });
    if (!rules) return;
    const before = policy[name]?.length ?? 0;
    policy[name] = [...new Set([...(policy[name] ?? []), ...rules])];
    draw();
    await save();
    toast(`Правил добавлено: ${policy[name].length - before}`);
  });

  $("[data-a=try]").onclick = async () => {
    const command = $<HTMLInputElement>(".agent-try-cmd").value.trim();
    const out = $(".agent-try-out");
    if (!command) { out.textContent = ""; return; }
    const c = await invoke<Check>("agent_check", { target: tryHost.value, command }).catch((e) => { toast(String(e), "err"); return null; });
    if (!c) return;
    const note = checkNote(c);
    out.textContent = note.text;
    out.className = `agent-try-out ${note.kind}`;
  };

  async function showBrain() {
    const b = await invoke<Brain>("agent_brain").catch(() => null);
    const el = $(".agent-brain-note");
    if (!b) { el.textContent = ""; return; }
    const note = brainNote(b);
    el.textContent = note.text;
    el.className = `agent-brain-note ${note.kind}`;
  }

  async function loadLog() {
    const rows = await invoke<Audit[]>("agent_audit", { limit: 100 }).catch(() => []);
    $(".agent-log-body").innerHTML = rows.length
      ? `<div class="table-wrap"><table class="res"><thead><tr><th>Когда</th><th>Хост</th><th>Команда</th><th>Что это</th><th>Код</th></tr></thead><tbody>${
        rows.map((r) => `<tr><td>${esc(r.at)}</td><td>${esc(r.target)}</td><td><code>${esc(r.command)}</code></td><td>${esc(r.verdict)}${r.approved ? " · с разрешения" : ""}</td><td class="${r.exit_code ? "err" : ""}">${r.exit_code}</td></tr>`).join("")
      }</tbody></table></div>`
      : `<p class="muted">Пока пусто.</p>`;
  }
  $("[data-a=reload-log]").onclick = loadLog;

  async function load() {
    [policy, hosts] = await Promise.all([
      invoke<Policy>("agent_policy"),
      invoke<Parameters<typeof targets>[0]>("ssh_list")
        .then((l) => targets(l).sort((a, b) => natCmp(a.name, b.name)))
        .catch(() => [] as Target[]),
    ]);
    const keep = tryHost.value;
    tryHost.innerHTML = [`<option value="local">эта машина</option>`, ...hosts.map((h) => `<option value="${esc(h.key)}">${esc(h.name)}</option>`)].join("");
    if (keep && hosts.some((h) => h.key === keep)) tryHost.value = keep;
    draw();
    await Promise.all([showBrain(), loadLog()]);
  }

  // хосты добавляют в разделе SSH, а не здесь: перечитываем при каждом открытии раздела, иначе
  // новый хост появлялся только после перезапуска приложения (из отчёта)
  life.on(window, "view-shown", (e) => { if ((e as CustomEvent).detail === "agent") load(); });
  load();
  return () => life.dispose();
}
