import { quickOpen } from "./code-quick-open";
import { relTo } from "./paths";
import { eolOf, toLf, withEol, type Eol } from "./eol";
import { locale, t } from "../i18n";
import { helpBtn } from "./help-btn";
import { icon } from "./icons";
import { invoke } from "./ipc";
import { ask, attachZoom, copyText, esc, popupMenu, toast } from "./ui";
import { registerProvider } from "./palette";
import { newLife } from "./life";
import { terminalApi } from "./terminal";
import { hclBalance } from "./hcl";
import { PtyTerminal } from "./pty";
import { AnsibleMonitor } from "./ansible-monitor";
import { cdCommand } from "./shellkind";
import { diffContext, fileContext, projectContext } from "./aictx";
import { attachPathLinks } from "./files";
import { fileIcon, folderIcon } from "./fileicons";
import { basicSetup } from "codemirror";
import { Decoration, EditorView, keymap, runScopeHandlers, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { latinKey } from "./layout";
import { isMac } from "./mackeys";
import { Compartment, EditorState, Prec, StateEffect, StateField, type Extension } from "@codemirror/state";
import { SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, openSearchPanel, replaceAll, replaceNext, search, selectNextOccurrence, selectSelectionMatches, setSearchQuery } from "@codemirror/search";
import { countMatches } from "./findcount";
import { rangeSelect } from "./treeselect";
import { StreamLanguage, indentUnit } from "@codemirror/language";
import { linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import { copyLineDown, copyLineUp, deleteLine, moveLineDown, moveLineUp, indentWithTab, redo, selectAll, toggleComment, undo } from "@codemirror/commands";
import { isLight } from "./appearance";
import { oneDark } from "@codemirror/theme-one-dark";
import { languageFor } from "./languages";
import { LocalChat } from "./aichat";
import { jsonParseLinter } from "@codemirror/lang-json";
import { diff } from "@codemirror/legacy-modes/mode/diff";
import { parseAllDocuments } from "yaml";
import { natCmp } from "./natsort";
import type { Pipeline } from "./pipeline";

type Entry = { name: string; dir: boolean; link: boolean; size: number };
type Git = { root: string; branch: string; files: Record<string, string>; error?: string };
type Commit = { hash: string; parents: string[]; refs: string[]; author: string; time: number; subject: string };
type Branch = { name: string; upstream: string; track: string; time: number; subject: string };
type Branches = { current: string; local: Branch[]; remote: Branch[] };
type FmtResult = { text: string | null; errors: { line: number; message: string }[]; tool: string };

type Tab = {
  /** absolute path, or "git:<hash>" / "diff:<file>" for read-only views */
  id: string;
  title: string;
  path: string | null;
  state: EditorState;
  saved: string;
  /** the file's line endings: the editor works in "\n", saving writes these back */
  eol: Eol;
  mtime: number;
  readonly: boolean;
  btn: HTMLElement;
  preview?: boolean;
  group: number;
};

/** Снимок открытых вкладок и проекта: при выключении раздела текст и правки остаются в памяти. */
type TabKept = {
  id: string; title: string; path: string | null; text: string; saved: string;
  eol: Eol; mtime: number; readonly: boolean; preview?: boolean;
  selection?: { anchor: number; head: number };
};
type CodeKept = {
  project: string; git: Git; open: string[]; expanded: string[]; selected: string[];
  selAnchor: string | null; tabs: TabKept[]; active: string | null; tfTool: string | null;
};
let keptCode: CodeKept | null = null;

const ls = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

const base = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const join = (dir: string, name: string) => (dir.endsWith("/") ? dir + name : `${dir}/${name}`);
const isTf = (p: string | null) => !!p && /\.(tf|tfvars|hcl)$/i.test(p);
const ago = (t: number) => {
  const d = Date.now() / 1000 - t;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))} мин` : d < 86400 ? `${Math.round(d / 3600)} ч` : d < 86400 * 60 ? `${Math.round(d / 86400)} дн` : new Date(t * 1000).toLocaleDateString(locale());
};

/** YAML: syntax errors and warnings for every document in the file. */
/** Строки, которых ещё нет в удалённой ветке (git diff с @{upstream}): полоса слева от строки. */
const setUnpushed = StateEffect.define<[number, number][]>();
const unpushedLine = Decoration.line({ class: "cm-unpushed" });
/** разумный предел: новый файл целиком — это весь документ, подсвечивать каждую строку незачем */
const MAX_UNPUSHED_LINES = 5000;

const unpushedField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(set, tr) {
    const eff = tr.effects.find((e) => e.is(setUnpushed));
    if (!eff) return set.map(tr.changes);
    const doc = tr.state.doc;
    const marks = [];
    for (const [a, b] of eff.value as [number, number][]) {
      for (let n = Math.max(1, a); n <= Math.min(b, doc.lines) && marks.length < MAX_UNPUSHED_LINES; n++) {
        marks.push(unpushedLine.range(doc.line(n).from));
      }
    }
    return Decoration.set(marks, true);
  },
  provide: (f) => EditorView.decorations.from(f),
});

function yamlLint(view: EditorView): Diagnostic[] {
  const text = view.state.doc.toString();
  const out: Diagnostic[] = [];
  try {
    for (const doc of parseAllDocuments(text, { prettyErrors: false })) {
      const list = [...doc.errors.map((e) => ({ e, sev: "error" as const })), ...doc.warnings.map((e) => ({ e, sev: "warning" as const }))];
      for (const { e, sev } of list) {
        const from = Math.min(e.pos[0], text.length), to = Math.min(Math.max(e.pos[1], e.pos[0] + 1), text.length);
        out.push({ from, to: Math.max(from, to), severity: sev, message: e.message.split("\n")[0] });
      }
    }
  } catch (e) {
    out.push({ from: 0, to: 0, severity: "error", message: String(e) });
  }
  return out;
}

const lineRange = (view: EditorView, line: number) => {
  const l = view.state.doc.line(Math.min(Math.max(line, 1), view.state.doc.lines));
  return { from: l.from, to: l.to };
};

/**
 * Поиск по файлу — всплывающей карточкой в углу редактора, а не полосой, которая сдвигает код.
 * Панель CodeMirror отвечает только за состояние запроса; вид и клавиши здесь свои.
 */
class FindPanel {
  readonly dom: HTMLElement;
  readonly top = true;
  private readonly search: HTMLInputElement;
  private readonly replace: HTMLInputElement;
  private readonly replaceRow: HTMLElement;
  private readonly toggleReplaceBtn: HTMLButtonElement;
  private readonly count: HTMLElement;
  private query: SearchQuery;
  private flags: { case: boolean; word: boolean; re: boolean };

  constructor(private readonly view: EditorView) {
    this.query = getSearchQuery(view.state);
    const dom = this.dom = document.createElement("div");
    dom.className = "cm-search";
    dom.setAttribute("role", "search");
    dom.innerHTML = `
      <div class="cf-line">
        <span class="cf-lens">⌕</span>
        <input class="cf-input" name="search" main-field spellcheck="false" autocomplete="off"
          placeholder="${t("Найти в файле")}" aria-label="${t("Найти в файле")}" />
        <span class="cf-count" aria-live="polite"></span>
        <button type="button" class="cf-btn" data-cf="prev" title="${t("Предыдущее совпадение (Shift+Enter)")}" aria-label="${t("Предыдущее совпадение (Shift+Enter)")}">↑</button>
        <button type="button" class="cf-btn" data-cf="next" title="${t("Следующее совпадение (Enter)")}" aria-label="${t("Следующее совпадение (Enter)")}">↓</button>
        <button type="button" class="cf-btn" data-cf="replace-toggle" title="${t("Показать замену (Ctrl+H)")}" aria-label="${t("Показать замену (Ctrl+H)")}" aria-expanded="false">⇄</button>
        <button type="button" class="cf-btn cf-close" data-cf="close" title="${t("Закрыть (Esc)")}" aria-label="${t("Закрыть (Esc)")}">×</button>
      </div>
      <div class="cf-line cf-replace" hidden>
        <span class="cf-lens">→</span>
        <input class="cf-input" name="replace" spellcheck="false" autocomplete="off"
          placeholder="${t("Заменить на…")}" aria-label="${t("Заменить на…")}" />
        <button type="button" class="cf-act" data-cf="replace-one">${t("Заменить")}</button>
        <button type="button" class="cf-act" data-cf="replace-all">${t("Все совпадения")}</button>
      </div>
      <div class="cf-line cf-opts">
        <button type="button" class="cf-opt" data-cf="case" title="${t("Учитывать регистр")}" aria-label="${t("Учитывать регистр")}">Aa</button>
        <button type="button" class="cf-opt" data-cf="word" title="${t("Слово целиком")}" aria-label="${t("Слово целиком")}">ab|</button>
        <button type="button" class="cf-opt" data-cf="re" title="${t("Регулярное выражение")}" aria-label="${t("Регулярное выражение")}">.*</button>
        <span class="cf-hint">${t("Enter — дальше · Shift+Enter — назад · Esc — закрыть")}</span>
      </div>`;
    this.search = dom.querySelector<HTMLInputElement>("[name=search]")!;
    this.replace = dom.querySelector<HTMLInputElement>("[name=replace]")!;
    this.replaceRow = dom.querySelector<HTMLElement>(".cf-replace")!;
    this.toggleReplaceBtn = dom.querySelector<HTMLButtonElement>("[data-cf=replace-toggle]")!;
    this.count = dom.querySelector<HTMLElement>(".cf-count")!;
    this.flags = { case: this.query.caseSensitive, word: this.query.wholeWord, re: this.query.regexp };
    // в файле только для чтения замены нет: не показываем кнопку, которая ничего не сделает
    this.toggleReplaceBtn.hidden = view.state.readOnly;
    this.paintToggles();
    this.syncCount();

    dom.addEventListener("input", (e) => {
      if (e.target === this.search || e.target === this.replace) this.commit();
    });
    // кнопки не должны забирать фокус из поля ввода: Enter после них продолжает поиск
    dom.addEventListener("mousedown", (e) => {
      if ((e.target as HTMLElement).closest("button")) e.preventDefault();
    });
    dom.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-cf]");
      if (!btn) return;
      switch (btn.dataset.cf) {
        case "next": findNext(view); this.search.focus(); break;
        case "prev": findPrevious(view); this.search.focus(); break;
        case "close": closeSearchPanel(view); break;
        case "replace-toggle": this.toggleReplace(); break;
        case "replace-one": replaceNext(view); this.replace.focus(); break;
        case "replace-all": replaceAll(view); this.replace.focus(); break;
        case "case": this.flags.case = !this.flags.case; this.commit(); break;
        case "word": this.flags.word = !this.flags.word; this.commit(); break;
        case "re": this.flags.re = !this.flags.re; this.commit(); break;
      }
    });
    dom.addEventListener("keydown", (e) => this.keydown(e));
  }

  mount() {
    this.search.focus();
    this.search.select();
  }

  update(u: ViewUpdate) {
    const q = getSearchQuery(u.state);
    if (!q.eq(this.query)) this.setQuery(q);
    if (u.docChanged || u.selectionSet || u.transactions.length) this.syncCount();
  }

  private setQuery(q: SearchQuery) {
    this.query = q;
    if (this.search.value !== q.search) this.search.value = q.search;
    if (this.replace.value !== q.replace) this.replace.value = q.replace;
    this.flags = { case: q.caseSensitive, word: q.wholeWord, re: q.regexp };
    this.paintToggles();
    this.syncCount();
  }

  private commit() {
    const q = new SearchQuery({
      search: this.search.value,
      replace: this.replace.value,
      caseSensitive: this.flags.case,
      wholeWord: this.flags.word,
      regexp: this.flags.re,
    });
    this.paintToggles();
    if (q.eq(this.query)) return;
    this.query = q;
    this.view.dispatch({ effects: setSearchQuery.of(q) });
    this.syncCount();
  }

  private toggleReplace(force?: boolean) {
    if (this.toggleReplaceBtn.hidden) return;
    const open = force ?? this.replaceRow.hidden;
    this.replaceRow.hidden = !open;
    this.dom.classList.toggle("cf-replace-open", open);
    this.toggleReplaceBtn.title = this.toggleReplaceBtn.ariaLabel = t(open ? "Скрыть замену (Ctrl+H)" : "Показать замену (Ctrl+H)");
    this.toggleReplaceBtn.setAttribute("aria-expanded", String(open));
    (open ? this.replace : this.search).focus();
  }

  private keydown(e: KeyboardEvent) {
    if (runScopeHandlers(this.view, e, "search-panel")) { e.preventDefault(); return; }
    if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === "KeyH") { e.preventDefault(); this.toggleReplace(); return; }
    if (e.key !== "Enter" || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    if (e.target === this.replace) { replaceNext(this.view); this.replace.focus(); return; }
    if (e.shiftKey) findPrevious(this.view); else findNext(this.view);
    this.search.focus();
  }

  private paintToggles() {
    for (const key of ["case", "word", "re"] as const) {
      const on = key === "case" ? this.flags.case : key === "word" ? this.flags.word : this.flags.re;
      this.dom.querySelector(`[data-cf=${key}]`)!.setAttribute("aria-pressed", String(on));
    }
  }

  private syncCount() {
    const el = this.count;
    el.classList.remove("bad");
    if (!this.query.search) { el.textContent = ""; el.title = ""; return; }
    if (!this.query.valid) { el.textContent = t("ошибка в выражении"); el.title = ""; el.classList.add("bad"); return; }
    const c = countMatches(this.view.state, this.query);
    if (!c.total) { el.textContent = t("нет совпадений"); el.title = ""; el.classList.add("bad"); return; }
    const more = c.capped ? "+" : "";
    el.textContent = `${c.index ? `${c.index}/` : ""}${c.total}${more}`;
    el.title = t("Совпадений: {}").replace("{}", `${c.total}${more}`);
  }
}

export function mountCode(root: HTMLElement) {
  const restored = keptCode;
  keptCode = null;
  let gone = false;
  const life = newLife();
  root.classList.add("code-view");
  root.innerHTML = `
    <aside class="code-side">
      <div class="side-head code-project-head"><span class="code-proj" title="">Проект не открыт</span>
        <span class="row">
          <button class="icon" data-a="open" title="Выбрать папку проекта (весь проект откроется деревом слева)">${icon("folderOpen", 16)}</button>
          <button class="icon" data-a="from-term" title="Открыть папку, в которой сейчас терминал">⌁</button>
          <button class="icon" data-a="find" title="Поиск по всем файлам проекта (Ctrl+Shift+F)">${icon("command", 16)}</button>
          <button class="icon" data-a="new-file" title="Новый файл в проекте">${icon("plus", 16)}</button>
          <button class="icon" data-a="refresh" title="Обновить">${icon("refresh", 16)}</button>
          ${helpBtn("code")}
        </span></div>
      <div class="code-projects" hidden></div>
      <select class="code-recent" title="Недавние проекты"><option value="">Недавние проекты…</option></select>
      <div class="code-find" hidden>
        <div class="row">
          <input class="cf-q" placeholder="искать в проекте…" spellcheck="false" />
          <button class="icon" data-a="find-close" title="Закрыть поиск">${icon("close", 14)}</button>
        </div>
        <div class="row muted cf-opts">
          <label class="check" title="Регулярное выражение, как в grep -E"><input type="checkbox" class="cf-re" /> .*</label>
          <label class="check" title="Учитывать регистр"><input type="checkbox" class="cf-case" /> Aa</label>
          <span class="spacer"></span><span class="cf-state"></span>
        </div>
        <div class="cf-hits"></div>
      </div>
      <div class="code-tree"></div>
    </aside>
    <div class="code-split" data-split="side" title="Потяните, чтобы изменить ширину"></div>
    <div class="code-main">
      <div class="code-actions">
        <button class="icon" data-a="tree-toggle" title="Файлы проекта (Ctrl+B)">${icon("folder", 16)}</button>
        <button class="ghost" data-a="fmt" hidden title="terraform fmt (Shift+Alt+F); при сохранении выполняется сам">fmt</button>
        <button class="ghost" data-a="split-editor" title="Открыть или закрыть соседнюю группу редактора (Ctrl+\\)">◫</button>
        <button class="ghost" data-a="ai" title="Спросить ИИ о файле, проекте или изменениях: контекст уйдёт в AI-панель (локальный ИИ или выбранный агент)">⇢ AI ▾</button>
        <button class="ghost" data-a="console" title="Консоль в папке проекта (Ctrl+\`)">▭ консоль</button>
        <button class="ghost" data-a="ansible" title="${t("Ход выполнения Ansible")}">Ansible</button>
        <button class="ghost" data-a="pipeline" hidden title="Граф пайплайна: что и в каком порядке запустится в GitLab CI или GitHub Actions для выбранной ветки и события">⛓ pipeline</button>
        <button class="ghost" data-a="git-toggle" title="Показать/скрыть панель git">⎇ git</button>
      </div>
      <div class="code-tabs"></div>
      <div class="code-editor"></div>
      <div class="code-pipe" hidden></div>
      <div class="code-empty"><div><h3>Откройте проект</h3><p class="muted">Выберите папку проекта на панели слева, затем откройте файл.</p><p class="muted">Ctrl+P — быстрый поиск файла · Ctrl+S — сохранить</p></div></div>
      <div class="code-hsplit" hidden title="Потяните, чтобы изменить высоту консоли"></div>
      <div class="code-console" hidden>
        <div class="cc-head"><select class="cc-select" aria-label="Терминал"><option value="0">Терминал 1</option></select><button class="icon" data-a="cc-add" title="Новый терминал (Ctrl+Shift+\`)">+</button><span class="cc-cwd muted"></span><span class="spacer"></span>
          <button class="icon" data-a="cc-restart" title="Перезапустить shell">${icon("refresh", 16)}</button>
          <button class="icon" data-a="cc-tab" title="Открыть эту папку во вкладке терминала">⧉</button>
          <button class="icon" data-a="cc-close" title="Закрыть терминал">${icon("close", 16)}</button></div>
        <div class="cc-host"></div>
        <div class="ansible-monitor" hidden></div>
      </div>
      <div class="code-status">
        <span class="cs-lang"></span><span class="cs-pos"></span><span class="cs-diag"></span>
        <span class="spacer"></span>
        <span class="cs-tf muted"></span>

      </div>
    </div>
    <aside class="project-chat" hidden>
      <div class="side-head"><strong></strong><button class="icon" data-a="hide-chat" title="Скрыть">${icon("close", 16)}</button></div>
      <div class="project-chat-body"></div>
    </aside>
    <div class="code-split" data-split="git" hidden title="Потяните, чтобы изменить ширину"></div>
    <aside class="code-git" hidden>
      <div class="side-head cg-head">
        <button class="ghost cg-branch-btn" data-a="branches" title="Ветки: переключить, создать, слить, удалить">⎇ <span class="cg-branch">git</span> ▾</button>
        <span class="row">
          <button class="icon" data-a="git-fetch" title="Получить изменения со всех remote (fetch --all --prune)">⟳</button>
          <button class="icon" data-a="git-pull" title="Подтянуть текущую ветку (pull --ff-only)">↓</button>
          <button class="icon" data-a="git-push" title="Отправить текущую ветку (push; новая ветка — с -u origin)">↑</button>
          <button class="icon" data-a="git-refresh" title="Обновить">${icon("refresh", 16)}</button>
        </span></div>
      <div class="cg-branches" hidden></div>
      <div class="side-head small">Изменения</div>
      <div class="cg-changes"></div>
      <div class="cg-commit-box">
        <textarea class="cg-msg-in" rows="2" spellcheck="false" placeholder="Сообщение коммита… Ctrl+Enter — закоммитить всё"></textarea>
        <button class="primary" data-a="git-commit" title="git add -A и commit">Закоммитить всё</button>
      </div>
      <div class="side-head small">История</div>
      <div class="cg-graph"></div>
    </aside>`;

  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const treeEl = $(".code-tree"), tabsEl = $(".code-tabs"), host = $(".code-editor"), empty = $(".code-empty"), pipeEl = $(".code-pipe");
  const gitPanel = $(".code-git"), recentSel = $<HTMLSelectElement>(".code-recent"), projectsEl = $(".code-projects");

  let project = restored ? restored.project : ls.get("opsdeck.code.root") ?? "";
  let git: Git = restored?.git ?? { root: "", branch: "", files: {} };
  const expanded = new Set<string>(restored?.expanded ?? JSON.parse(ls.get("opsdeck.code.expanded") ?? "[]") as string[]);
  /** Файлы, выделенные в дереве для удаления: Del спрашивает один раз про все. */
  const selected = new Set<string>(restored?.selected ?? []);
  let selAnchor: string | null = restored?.selAnchor ?? null;
  const listing = new Map<string, Entry[] | string>();
  const tabs: Tab[] = [];
  let active: Tab | null = null;
  let tfTool: string | null = restored?.tfTool ?? null; // null = not checked yet, "" = not installed
  let tfErrors: { line: number; message: string }[] = [];

  // ----- editor -----
  const langC = new Compartment(), lintC = new Compartment(), roC = new Compartment(), appearanceC = new Compartment();
  const editorAppearance = () => isLight() ? EditorView.theme({
    "&": { backgroundColor: "var(--bg)", color: "var(--text)" },
    ".cm-gutters, .cm-panels": { backgroundColor: "var(--panel)", color: "var(--muted)", borderColor: "var(--border)" },
    ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--panel-2)" },
    ".cm-cursor": { borderLeftColor: "var(--text)" },
    ".cm-selectionBackground": { backgroundColor: "#b9dbf5" },
  }, { dark: false }) : oneDark;
  const primary = document.createElement("div");
  primary.className = "code-editor-group";
  host.appendChild(primary);
  let view = new EditorView({ parent: primary, state: EditorState.create({ extensions: EditorState.readOnly.of(true) }) });
  view.dom.style.height = "100%";
  const groups: { view: EditorView; host: HTMLElement; tab: Tab | null }[] = [{ view, host: primary, tab: null }];
  life.on(window, "appearance-changed", () => {
    for (const tab of tabs) {
      const shown = groups.find(g => g.tab === tab);
      const effects = appearanceC.reconfigure(editorAppearance());
      if (shown) { shown.view.dispatch({ effects }); tab.state = shown.view.state; }
      else tab.state = tab.state.update({ effects }).state;
    }
  });
  let currentGroup = 0;
  function focusGroup(index: number) {
    if (currentGroup === index) return;
    if (active) active.state = view.state;
    currentGroup = index;
    view = groups[index].view;
    active = groups[index].tab;
    groups.forEach((g, i) => g.host.classList.toggle("focused", i === index));
    tabs.forEach((t) => t.btn.classList.toggle("active", t === active));
    syncStatus(); syncPos();
  }
  primary.addEventListener("pointerdown", () => focusGroup(0), true);
  primary.addEventListener("focusin", () => focusGroup(0));
  function closeSecondGroup() {
    if (groups.length < 2) return;
    if (active) active.state = view.state;
    const second = groups[1];
    const chosen = second.tab ?? groups[0].tab;
    for (const tab of tabs) if (tab.group === 1) tab.group = 0;
    second.view.destroy();
    second.host.remove();
    groups.pop();
    currentGroup = 0;
    view = groups[0].view;
    active = chosen;
    groups[0].tab = chosen;
    if (chosen) view.setState(chosen.state);
    groups[0].host.classList.add("focused");
    tabs.forEach((t) => t.btn.classList.toggle("active", t === active));
    host.hidden = !active;
    empty.hidden = !!active;
    syncStatus(); syncPos();
    view.requestMeasure();
  }
  function splitEditor() {
    if (groups.length > 1) { closeSecondGroup(); return; }
    if (active) { active.state = view.state; pinTab(active); }
    const pane = document.createElement("div");
    pane.className = "code-editor-group code-group-empty";
    pane.tabIndex = 0;
    pane.dataset.empty = t("Откройте файл из дерева слева");
    host.appendChild(pane);
    const second = new EditorView({ parent: pane, state: EditorState.create({ extensions: [EditorState.readOnly.of(true), appearanceC.of(editorAppearance())] }) });
    second.dom.style.height = "100%";
    const close = document.createElement("button");
    close.className = "code-group-close";
    close.type = "button";
    close.title = "Закрыть вторую группу редактора";
    close.setAttribute("aria-label", close.title);
    close.textContent = "×";
    close.onclick = (e) => { e.stopPropagation(); closeSecondGroup(); };
    pane.appendChild(close);
    groups.push({ view: second, host: pane, tab: null });
    pane.addEventListener("pointerdown", () => focusGroup(1), true);
    pane.addEventListener("focusin", () => focusGroup(1));
    focusGroup(1);
    host.hidden = false; empty.hidden = true;
    view.focus();
    groups.forEach((g) => g.view.requestMeasure());
  }
  $("[data-a=split-editor]").onclick = splitEditor;
  // Ctrl+= / Ctrl+− / Ctrl+0 и Ctrl+колесо — размер шрифта в редакторе, как в терминале
  const detachZoom = attachZoom(host, "opsdeck.code.zoom", (k) => { host.style.setProperty("--code-font", `${13 * k}px`); view.requestMeasure(); }, root);

  const tfLinter = linter(async (v) => {
    if (!isTf(groups.find((g) => g.view === v)?.tab?.path ?? null)) return [];
    const text = v.state.doc.toString();
    if (tfTool === null) tfTool = (await invoke<FmtResult>("code_tf_fmt", { text: "" }).catch(() => null))?.tool ?? "";
    let errs: { line: number; message: string }[];
    if (tfTool) {
      const r = await invoke<FmtResult>("code_tf_fmt", { text }).catch(() => null);
      errs = r?.errors ?? [];
    } else {
      errs = hclBalance(text);
    }
    tfErrors = errs;
    syncStatus();
    return errs.map((e) => ({ ...lineRange(v, e.line), severity: "error" as const, message: e.message, source: tfTool || "проверка скобок" }));
  }, { delay: 700 });

  /**
   * Остальные сочетания на русской раскладке: CodeMirror ищет привязку по букве раскладки, так что
   * Ctrl+], Ctrl+Shift+K, Ctrl+Enter и прочие молчали. Повторяем событие с латинской буквой той же
   * клавиши. Копирование и вставку на «с», «ч», «м» WebKit тоже не узнаёт — делаем их сами.
   */
  function onLayout(e: KeyboardEvent, v: EditorView): boolean {
    const ch = latinKey(e);
    if (!ch) return false;
    const plain = !e.shiftKey && !e.altKey;
    const sel = v.state.selection.ranges.filter((r) => !r.empty).map((r) => v.state.sliceDoc(r.from, r.to)).join("\n");
    if (plain && (ch === "c" || ch === "x")) {
      if (!sel) return false;
      copyText(sel);
      if (ch === "x" && !v.state.readOnly) v.dispatch(v.state.replaceSelection(""));
      return true;
    }
    if (plain && ch === "v") {
      if (!v.state.readOnly) invoke<string>("clip_read").then((text) => text && v.dispatch(v.state.replaceSelection(text)), () => {});
      return true;
    }
    const latin = new KeyboardEvent("keydown", { key: ch, code: e.code, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, shiftKey: e.shiftKey });
    return runScopeHandlers(v, latin, "editor");
  }

  /**
   * Выделяет все вхождения выделенного текста (или слова под курсором), чтобы одним
   * набором править сразу все места — как Ctrl+Shift+L в VS Code.
   */
  function selectAllOccurrences(v: EditorView): boolean {
    const sel = v.state.selection;
    if (sel.ranges.length > 1) {
      // после Ctrl+D несколько мест уже выделены: сворачиваемся к главному и берём все его вхождения
      const text = v.state.sliceDoc(sel.main.from, sel.main.to);
      if (!text || sel.ranges.some((r) => v.state.sliceDoc(r.from, r.to) !== text)) return false;
      v.dispatch({ selection: { anchor: sel.main.from, head: sel.main.to } });
    } else if (sel.main.empty) {
      const word = v.state.wordAt(sel.main.head);
      if (!word) return false;
      v.dispatch({ selection: { anchor: word.from, head: word.to } });
    }
    return selectSelectionMatches(v);
  }

  function extensionsFor(t: { path: string | null; readonly: boolean; lang: Extension }): Extension[] {
    const lint: Extension[] = [];
    const p = t.path ?? "";
    if (/\.ya?ml$/i.test(p)) lint.push(linter(yamlLint, { delay: 400 }), lintGutter());
    else if (/\.json$/i.test(p)) lint.push(linter(jsonParseLinter(), { delay: 400 }), lintGutter());
    else if (isTf(p)) lint.push(tfLinter, lintGutter());
    return [
      basicSetup,
      search({ top: true, createPanel: (v) => new FindPanel(v) }),
      appearanceC.of(editorAppearance()),
      unpushedField,
      indentUnit.of("  "),
      Prec.high(keymap.of([
        { key: "Alt-ArrowUp", run: moveLineUp },
        { key: "Alt-ArrowDown", run: moveLineDown },
        { key: "Alt-Shift-ArrowUp", run: copyLineUp },
        { key: "Alt-Shift-ArrowDown", run: copyLineDown },
        { key: "Mod-Shift-k", run: deleteLine },
        indentWithTab,
      ])),
      // By physical key (event.code): CodeMirror binds by the typed letter, so on the Russian layout
      // Ctrl+Z, Ctrl+F, Ctrl+S and the rest did nothing at all.
      Prec.highest(EditorView.domEventHandlers({
        keydown(e, v) {
          if (e.shiftKey && e.altKey && e.code === "KeyF") { e.preventDefault(); void fmt(); return true; }
          if (!(e.ctrlKey || e.metaKey) || e.altKey) return false;
          const shift = e.shiftKey;
          const run = (cmd: (v: EditorView) => boolean) => { cmd(v); return true; };
          const done = e.code === "KeyS" && !shift ? (save(), true)
            : e.code === "KeyF" && shift ? (toggleFind(true), true)
            : e.code === "KeyF" ? (openFind(v), true)
            : e.code === "KeyH" ? (openFind(v, true), true)
            : e.code === "KeyZ" && shift ? run(redo)
            : e.code === "KeyZ" ? run(undo)
            : e.code === "KeyY" ? run(redo)
            : e.code === "KeyA" ? run(selectAll)
            : e.code === "KeyD" ? run(selectNextOccurrence)
            : e.code === "KeyL" && shift ? run(selectAllOccurrences)
            : e.code === "Slash" ? run(toggleComment)
            : onLayout(e, v);
          if (!done) return false;
          e.preventDefault();
          return true;
        },
      })),
      EditorView.updateListener.of((u) => {
        const tab = groups.find((g) => g.view === u.view)?.tab;
        if (tab) tab.state = u.state;
        if (u.docChanged && tab) { pinTab(tab); markDirty(tab); }
        if (u.selectionSet || u.docChanged) syncPos();
      }),
      langC.of(t.lang),
      lintC.of(lint),
      roC.of(EditorState.readOnly.of(t.readonly)),
      EditorView.theme({ "&": { height: "100%", fontSize: "var(--code-font, 13px)" }, ".cm-scroller": { fontFamily: "'JetBrains Mono', 'Fira Code', monospace" } }),
    ];
  }

  /** Что в этом файле ещё не отправлено в удалённую ветку: спрашиваем git и красим строки. */
  async function loadUnpushed(t: Tab | null) {
    if (!t) return;
    const rel = t.path ? relToGit(t.path) : null;
    const ranges = !rel || !git.root ? [] : await invoke<[number, number][]>("code_unpushed", { root: git.root, file: rel }).catch(() => []);
    if (active === t) view.dispatch({ effects: setUnpushed.of(ranges) });
  }

  const isDirty = (t: Tab) => !t.readonly && (t === active ? view.state : t.state).doc.toString() !== t.saved;
  function markDirty(t: Tab) {
    t.btn.classList.toggle("dirty", isDirty(t));
  }
  function syncPos() {
    const s = view.state, head = s.selection.main.head, line = s.doc.lineAt(head);
    $(".cs-pos").textContent = active ? `стр ${line.number}, кол ${head - line.from + 1}` : "";
  }
  function syncStatus() {
    const t = active;
    $(".cs-lang").textContent = t?.path ? languageFor(t.path).name : t ? "только чтение" : "";
    const tf = isTf(t?.path ?? null);
    $<HTMLButtonElement>("[data-a=fmt]").hidden = !tf || !tfTool;
    $(".cs-tf").textContent = !tf ? "" : tfTool === "" ? "terraform не найден: только проверка скобок, fmt недоступен" : tfErrors.length ? `${tfTool}: ошибок ${tfErrors.length}` : tfTool ? `${tfTool} fmt ✓` : "";
    $(".cs-diag").textContent = "";
  }

  // ----- tabs -----
  function activate(t: Tab | null, focusEditor = true) {
    if (gone) return;
    if (active) active.state = view.state;
    if (t && t.group !== currentGroup) focusGroup(t.group);
    active = t;
    groups[currentGroup].tab = t;
    groups[currentGroup].host.classList.toggle("code-group-empty", !t);
    tabs.forEach((x) => x.btn.classList.toggle("active", x === t));
    const hasEditor = groups.some((g) => g.tab) || groups.length > 1;
    empty.hidden = hasEditor || !pipeEl.hidden;
    host.hidden = !hasEditor || !pipeEl.hidden;
    if (t && !pipeEl.hidden) closePipeline();
    if (!t) view.setState(EditorState.create({ extensions: EditorState.readOnly.of(true) }));
    if (t) {
      view.setState(t.state);
      t.btn.scrollIntoView({ block: "nearest", inline: "nearest" });
      if (focusEditor) requestAnimationFrame(() => { if (!gone) view.focus(); });
      if (t.path) revealInTree(t.path);
    }
    tfErrors = [];
    syncStatus();
    syncPos();
    loadUnpushed(t);
    ls.set("opsdeck.code.tabs", JSON.stringify(tabs.filter((x) => x.path).map((x) => x.path)));
    ls.set("opsdeck.code.active", t?.path ?? "");
    saveProjectState();
  }

  function addTab(id: string, title: string, path: string | null, text: string, mtime: number, readonly: boolean, langOverride?: Extension,
    keep?: { saved?: string; eol?: Eol; preview?: boolean; selection?: { anchor: number; head: number } }): Tab {
    const btn = document.createElement("div");
    btn.className = "tab code-tab";
    btn.innerHTML = `<span class="ct-ico">${path ? fileIcon(path) : ""}</span><span class="label"></span><span class="dot">●</span><span class="x" title="Закрыть">×</span>`;
    btn.querySelector(".label")!.textContent = title;
    btn.title = path ?? title;
    tabsEl.appendChild(btn);
    const lang = langOverride ?? (path ? languageFor(path).ext : []);
    const doc = toLf(text);
    const sel = keep?.selection;
    const selection = sel && sel.anchor <= doc.length && sel.head <= doc.length ? { anchor: sel.anchor, head: sel.head } : undefined;
    const t: Tab = {
      group: currentGroup, id, title, path, saved: keep?.saved ?? doc, eol: keep?.eol ?? eolOf(text),
      mtime, readonly, btn, state: EditorState.create({ doc, selection, extensions: extensionsFor({ path, readonly, lang }) }),
    };
    if (keep?.preview) { t.preview = true; btn.classList.add("preview"); }
    btn.onclick = () => activate(t);
    btn.ondblclick = () => pinTab(t);
    btn.onauxclick = (e) => { if (e.button === 1) closeTab(t); };
    btn.querySelector<HTMLElement>(".x")!.onclick = (e) => { e.stopPropagation(); closeTab(t); };
    tabs.push(t);
    return t;
  }

  async function closeTab(t: Tab) {
    ++openRequest;
    if (t === active) t.state = view.state;
    if (isDirty(t) && (await ask("Несохранённые изменения", `Изменения в «${t.title}» будут потеряны. Закрыть?`, { ok: "Закрыть без сохранения", danger: true })) === null) return;
    if (gone) return;
    const i = tabs.indexOf(t);
    if (i < 0) return;
    tabs.splice(i, 1);
    t.btn.remove();
    const group = groups[t.group];
    if (group.tab === t) {
      group.tab = null;
      group.host.classList.toggle("code-group-empty", group === groups[1]);
      group.view.setState(EditorState.create({ extensions: EditorState.readOnly.of(true) }));
      if (active === t) { active = null; activate(tabs.find((x) => x.group === currentGroup) ?? null); }
    }
    ls.set("opsdeck.code.tabs", JSON.stringify(tabs.filter((x) => x.path).map((x) => x.path)));
    saveProjectState();
  }

  function pinTab(t: Tab) {
    t.preview = false;
    t.btn.classList.remove("preview");
  }
  let openRequest = 0;
  /** Only the latest navigation may replace the preview, never a changed file. */
  async function openFile(path: string, line?: number, pinned = false, endLine?: number, keepTreeFocus = false) {
    const request = ++openRequest;
    const targetGroup = currentGroup;
    let t = tabs.find((x) => x.id === path);
    if (!t) {
      try {
        const r = await invoke<{ text: string; mtime: number }>("code_read", { path });
        if (gone || request !== openRequest || targetGroup !== currentGroup) return;
        const preview = tabs.find((x) => x.preview && x.group === currentGroup && !isDirty(x));
        t = addTab(path, base(path), path, r.text, r.mtime, false);
        t.preview = !pinned;
        t.btn.classList.toggle("preview", !pinned);
        if (preview && !pinned) {
          const index = tabs.indexOf(preview);
          tabs.pop();
          tabs.splice(index, 1, t);
          preview.btn.replaceWith(t.btn);
          if (active === preview) active = null;
        }
      } catch (e) { toast(String(e), "err"); return; }
    }
    if (pinned) pinTab(t);
    activate(t, !keepTreeFocus);
    if (line) {
      const clamp = (n: number) => Math.max(1, Math.min(n, view.state.doc.lines));
      const from = view.state.doc.line(clamp(line));
      const to = endLine && endLine > line ? view.state.doc.line(clamp(endLine)) : null;
      view.dispatch({
        selection: { anchor: from.from, head: to ? to.to : from.from },
        effects: EditorView.scrollIntoView(from.from, { y: "center" }),
      });
    }
  }

  function openReadonly(id: string, title: string, text: string) {
    const old = tabs.find((x) => x.id === id);
    if (old) { activate(old); return; }
    activate(addTab(id, title, null, text, 0, true, StreamLanguage.define(diff)));
  }

  // ----- save / fmt -----
  async function fmt(): Promise<boolean> {
    const t = active;
    if (!t?.path || !isTf(t.path)) return true;
    const editor = view;
    const originalState = editor.state;
    const text = originalState.doc.toString();
    const r = await invoke<FmtResult>("code_tf_fmt", { text }).catch((e) => { toast(String(e), "err"); return null; });
    if (!r || active !== t || view !== editor || editor.state.doc !== originalState.doc) return false;
    tfTool = r.tool;
    tfErrors = r.errors;
    syncStatus();
    if (!r.tool) { toast("terraform (или tofu) не найден в PATH — fmt недоступен", "err"); return true; }
    if (r.text === null) { toast(`terraform fmt: ${r.errors[0]?.message ?? "ошибка синтаксиса"} (стр ${r.errors[0]?.line ?? "?"})`, "err"); return false; }
    if (r.text !== text) {
      // keep the cursor on the same line
      const line = view.state.doc.lineAt(view.state.selection.main.head).number;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: r.text } });
      const l = view.state.doc.line(Math.min(line, view.state.doc.lines));
      view.dispatch({ selection: { anchor: l.from } });
    }
    return true;
  }

  async function save(force = false) {
    const t = active;
    if (!t?.path || t.readonly) return;
    const editor = view;
    if (isTf(t.path) && tfTool !== "") await fmt(); // format on save; a syntax error still saves as is
    if (active !== t || view !== editor) return;
    const text = editor.state.doc.toString();
    pinTab(t);
    try {
      t.mtime = await invoke<number>("code_write", { path: t.path, text: withEol(text, t.eol), expectMtime: t.mtime || null, force });
      if (gone) return;
      t.saved = text;
      markDirty(t);
      toast(`Сохранено: ${t.title}`);
      refreshGit();
      loadUnpushed(t);
    } catch (e) {
      if (String(e).startsWith("CONFLICT")) {
        const choice = await ask("Файл изменён на диске", `«${t.title}» поменялся снаружи после открытия. Перезаписать своей версией?`, { ok: "Перезаписать", danger: true });
        if (choice !== null && active === t && view === editor) save(true);
      } else toast(String(e), "err");
    }
  }

  // ----- project tree -----
  async function readDir(dir: string) {
    listing.set(dir, await invoke<Entry[]>("fs_list", { path: dir, hidden: true }).catch((e) => String(e)));
  }
  treeEl.addEventListener("dblclick", (e) => {
    const path = (e.target as HTMLElement).closest<HTMLElement>("[data-f]")?.dataset.f;
    if (path) void openFile(path, undefined, true);
  });
  const relToGit = (abs: string) => { const r = relTo(git.root, abs); return r ? r : null; };
  const HIDE = new Set([".git", "node_modules", "target", ".terraform", "dist", "__pycache__", ".venv", ".idea", ".vscode"]);

  function statusOf(abs: string, dir: boolean): string {
    const rel = relToGit(abs);
    if (rel === null) return "";
    if (!dir) return git.files[rel] ?? "";
    return Object.keys(git.files).some((f) => f.startsWith(rel + "/")) ? "M" : "";
  }
  const stClass = (code: string) => (code.includes("?") ? "new" : code.includes("A") ? "added" : code.includes("D") ? "del" : code.trim() ? "mod" : "");

  function renderDir(dir: string, depth: number): string {
    const l = listing.get(dir);
    if (l === undefined) return `<div class="ct-row muted" style="--depth:${depth}">…</div>`;
    if (typeof l === "string") return `<div class="ct-row err" style="--depth:${depth}">${esc(l)}</div>`;
    return l.filter((e) => !(e.dir && HIDE.has(e.name))).map((e) => {
      const abs = join(dir, e.name);
      const st = stClass(statusOf(abs, e.dir));
      if (e.dir) {
        const open = expanded.has(abs);
        return `<div class="ct-dir ${open ? "open" : ""}" data-p="${esc(abs)}">
          <div class="ct-row ${st}" style="--depth:${depth}"><span class="tree-caret">▸</span><span class="ct-ico ct-ico-closed">${folderIcon(e.name)}</span><span class="ct-ico ct-ico-open">${folderIcon(e.name, true)}</span><span class="tree-label">${esc(e.name)}</span></div>
          <div class="ct-kids">${open ? renderDir(abs, depth + 1) : ""}</div></div>`;
      }
      return `<div class="ct-row ct-file ${st} ${active?.path === abs ? "active" : ""} ${selected.has(abs) ? "selected" : ""}" data-f="${esc(abs)}" style="--depth:${depth}" title="${esc(abs)}" aria-selected="${selected.has(abs)}">
        <span class="ct-ico">${fileIcon(e.name)}</span><span class="tree-label">${esc(e.name)}</span>${st ? `<span class="ct-st">${esc(statusOf(abs, false).trim() || "M")}</span>` : ""}</div>`;
    }).join("") || `<div class="ct-row muted" style="--depth:${depth}">пусто</div>`;
  }

  /** Файлы, которые сейчас реально видны: свёрнутые папки в диапазон Shift+клика не входят. */
  function visibleFiles(): string[] {
    return [...treeEl.querySelectorAll<HTMLElement>(".ct-file[data-f]")]
      .filter((row) => !row.closest(".ct-dir:not(.open)"))
      .map((row) => row.dataset.f!);
  }

  function paintSelection() {
    for (const row of treeEl.querySelectorAll<HTMLElement>(".ct-file[data-f]")) {
      const on = selected.has(row.dataset.f!);
      row.classList.toggle("selected", on);
      row.setAttribute("aria-selected", String(on));
    }
  }

  function drawTree() {
    if (!project) { treeEl.innerHTML = `<p class="muted pad">Нажмите 📂 и укажите папку проекта, или ⌁ — взять папку из терминала.</p>`; return; }
    treeEl.innerHTML = renderDir(project, 0);
    // после обновления дерева выделенным может оказаться уже исчезнувший файл
    const shown = new Set([...treeEl.querySelectorAll<HTMLElement>(".ct-file[data-f]")].map((row) => row.dataset.f!));
    for (const p of [...selected]) if (!shown.has(p)) selected.delete(p);
    if (selAnchor && !shown.has(selAnchor)) selAnchor = null;
    paintSelection();
  }

  let treeRequest = 0;
  let treeLoading = false;
  async function loadTree() {
    const request = ++treeRequest;
    treeLoading = !!project;
    if (!project) return drawTree();
    $(".code-proj").textContent = base(project);
    $(".code-proj").title = project;
    await Promise.all([readDir(project), ...[...expanded].filter((d) => d.startsWith(project)).map(readDir)]);
    if (gone || request !== treeRequest) return;
    treeLoading = false;
    // the pipeline button appears only in a project that has CI files
    const top = listing.get(project);
    const hasCi = Array.isArray(top) && top.some((e) => e.name === ".gitlab-ci.yml" || (e.dir && e.name === ".github"));
    $("[data-a=pipeline]").hidden = !hasCi;
    drawTree();
    await refreshGit();
  }

  function revealInTree(path: string) {
    treeEl.querySelectorAll(".ct-file.active").forEach((x) => x.classList.remove("active"));
    treeEl.querySelector(`.ct-file[data-f="${CSS.escape(path)}"]`)?.classList.add("active");
  }

  treeEl.tabIndex = -1;
  treeEl.addEventListener("click", async (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".ct-row");
    if (!row) {
      if (selected.size) { selected.clear(); selAnchor = null; paintSelection(); }
      return;
    }
    const file = row.dataset.f;
    if (file) {
      // Ctrl+клик и Shift+клик выделяют, не открывая файл: иначе фокус уйдёт в редактор
      // и Del стал бы удалять символы, а не файлы
      if (e.ctrlKey || e.metaKey) {
        if (selected.has(file)) selected.delete(file); else selected.add(file);
        selAnchor = file;
        paintSelection();
        treeEl.focus({ preventScroll: true });
        return;
      }
      if (e.shiftKey) {
        selected.clear();
        for (const p of rangeSelect(visibleFiles(), selAnchor, file)) selected.add(p);
        if (!selAnchor) selAnchor = file;
        paintSelection();
        treeEl.focus({ preventScroll: true });
        return;
      }
      selected.clear();
      selected.add(file);
      selAnchor = file;
      paintSelection();
      // одиночный клик открывает файл, но фокус остаётся в дереве: так Del сразу удаляет
      // выделенный файл, а не символ в редакторе; двойной клик открывает и переводит фокус
      treeEl.focus({ preventScroll: true });
      return openFile(file, undefined, false, undefined, true);
    }
    const dir = row.parentElement as HTMLElement;
    const p = dir.dataset.p;
    if (!p) return;
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && selected.size) {
      selected.clear();
      selAnchor = null;
      paintSelection();
    }
    if (dir.classList.toggle("open")) {
      expanded.add(p);
      if (!listing.has(p)) await readDir(p);
      dir.querySelector<HTMLElement>(":scope > .ct-kids")!.innerHTML = renderDir(p, Number(getComputedStyle(row).getPropertyValue("--depth")) + 1);
    } else {
      expanded.delete(p);
      // у свёрнутой папки ничего не видно — нечего и удалять по Del
      for (const x of [...selected]) if (within(x, p)) selected.delete(x);
      if (selAnchor && within(selAnchor, p)) selAnchor = null;
      paintSelection();
    }
    ls.set("opsdeck.code.expanded", JSON.stringify([...expanded]));
  });

  /** Open projects (#79): switching keeps each one's files, tree and chosen file. */
  type ProjectState = { tabs: string[]; active: string; expanded: string[] };
  let open: string[] = restored?.open ?? (() => { try { return JSON.parse(ls.get("opsdeck.code.projects") ?? "[]") as string[]; } catch { return []; } })();
  const stateKey = (p: string) => `opsdeck.code.state:${p}`;
  /** While switching, the tabs of the old project are closed and the new ones are not open yet: saving then
   *  would wipe what we are about to restore. */
  let switching = false;
  let projectRevision = 0;
  const saveProjectState = () => {
    if (!project || switching) return;
    const st: ProjectState = { tabs: tabs.filter((x) => x.path).map((x) => x.path!), active: active?.path ?? "", expanded: [...expanded] };
    ls.set(stateKey(project), JSON.stringify(st));
  };
  const readProjectState = (p: string): ProjectState => {
    try { return JSON.parse(ls.get(stateKey(p)) ?? "") as ProjectState; } catch { return { tabs: [], active: "", expanded: [] }; }
  };

  life.on(window, "opsdeck-shortcut", (event: Event) => {
    if (root.hidden || switching || open.length < 2) return;
    const id = (event as CustomEvent<string>).detail;
    const step = id === "code.next-project" ? 1 : id === "code.prev-project" ? -1 : 0;
    if (step) void setProject(open[(open.indexOf(project) + step + open.length) % open.length]);
  });

  function drawProjects() {
    projectsEl.hidden = open.length < 2;
    projectsEl.innerHTML = open.map((p) => `<button class="code-proj-chip ${p === project ? "active" : ""}" data-p="${esc(p)}" title="${esc(p)}">
      <span class="label">${esc(base(p))}</span><span class="x" title="${esc(t("Закрыть проект"))}">×</span></button>`).join("");
  }
  projectsEl.addEventListener("click", (e) => {
    const chip = (e.target as HTMLElement).closest<HTMLElement>("[data-p]");
    if (!chip) return;
    const p = chip.dataset.p!;
    if ((e.target as HTMLElement).classList.contains("x")) { closeProject(p); return; }
    if (p !== project) setProject(p);
  });

  /** Закрытие проекта закрывает и его файлы: раньше вкладки оставались и смешивались с файлами следующего проекта. */
  async function closeProject(p: string) {
    if (p === project) {
      if (active) active.state = view.state;
      const unsaved = tabs.filter(isDirty).length;
      if (unsaved && (await ask("Несохранённые изменения", `Несохранённых файлов в проекте: ${unsaved}. Изменения будут потеряны. Закрыть проект?`, { ok: "Закрыть без сохранения", danger: true })) === null) return;
      if (gone) return;
    }
    open = open.filter((x) => x !== p);
    ls.set("opsdeck.code.projects", JSON.stringify(open));
    try { localStorage.removeItem(stateKey(p)); } catch { /* ignore */ }
    if (p !== project) { drawProjects(); return; }
    clearProjectChat();
    ++projectRevision;
    switching = false;
    project = ""; // the closed project must not have its state written back
    selected.clear();
    selAnchor = null;
    dropTabs();
    const next = open[0];
    drawProjects();
    if (next) setProject(next);
    else { $(".code-proj").textContent = ""; void loadTree(); }
  }

  /** Убрать все вкладки без вопросов: решение о несохранённом уже принято. */
  function dropTabs() {
    ++openRequest;
    groups.forEach((g) => { g.tab = null; g.view.setState(EditorState.create({ extensions: EditorState.readOnly.of(true) })); });
    for (const tb of [...tabs]) { tabs.splice(tabs.indexOf(tb), 1); tb.btn.remove(); }
    active = null;
    activate(null);
  }

  async function setProject(dir: string) {
    if (!dir) return;
    const next = dir.replace(/\/+$/, "") || "/";
    if (next === project) return;
    // вкладки уходящего проекта закрываются, а запоминаются только пути: несохранённое пропало бы молча
    const unsaved = project ? tabs.filter(isDirty).length : 0;
    if (unsaved && (await ask("Несохранённые изменения", `Несохранённых файлов в проекте: ${unsaved}. Изменения будут потеряны. Перейти в другой проект?`, { ok: "Перейти без сохранения", danger: true })) === null) return;
    if (gone) return;
    // remember where we were, then come back to the other project exactly as it was
    saveProjectState();
    switching = true;
    const revision = ++projectRevision;
    const prev = project;
    clearProjectChat();
    project = next;
    if (prev) {
      // close the files of the project we are leaving
      dropTabs();
    }
    expanded.clear();
    selected.clear();
    selAnchor = null;
    ls.set("opsdeck.code.root", project);
    if (!open.includes(project)) open.push(project);
    ls.set("opsdeck.code.projects", JSON.stringify(open));
    drawProjects();
    const st = readProjectState(project);
    st.expanded.forEach((d) => expanded.add(d));
    const recent = [project, ...((JSON.parse(ls.get("opsdeck.code.recent") ?? "[]") as string[]).filter((x) => x !== project))].slice(0, 12);
    ls.set("opsdeck.code.recent", JSON.stringify(recent));
    fillRecent();
    listing.clear();
    await loadTree();
    if (gone || revision !== projectRevision) return;
    if (!gitPanel.hidden) drawGit();
    followConsole();
    // reopen that project's files
    for (const p of st.tabs) {
      const r = await invoke<{ text: string; mtime: number }>("code_read", { path: p }).catch(() => null);
      if (gone || revision !== projectRevision) return;
      if (r) addTab(p, base(p), p, r.text, r.mtime, false);
    }
    switching = false;
    const act = tabs.find((x) => x.path === st.active) ?? tabs[0] ?? null;
    activate(active ?? act, !root.hidden);
  }
  function fillRecent() {
    const recent = JSON.parse(ls.get("opsdeck.code.recent") ?? "[]") as string[];
    recentSel.innerHTML = `<option value="">Недавние проекты…</option>` + recent.map((r) => `<option value="${esc(r)}">${esc(base(r))} — ${esc(r)}</option>`).join("");
  }
  recentSel.onchange = () => { if (recentSel.value) setProject(recentSel.value); recentSel.value = ""; };

  $("[data-a=open]").onclick = async () => {
    // native folder picker; typing a path stays available if the dialog can't open
    const picked = await invoke<string | null>("pick_folder", { start: project || null }).catch(() => undefined);
    if (picked) return setProject(picked);
    if (picked === null) return; // cancelled
    const dir = await ask("Открыть проект", "Папка проекта:", { input: project || "~/", ok: "Открыть" });
    if (dir) setProject(dir.trim());
  };
  $("[data-a=from-term]").onclick = () => {
    const cwd = terminalApi.active?.blocks.cwd;
    if (cwd) setProject(cwd); else toast("Не знаю папку терминала: нужна вкладка с bash/zsh из OpsDeck", "err");
  };
  $("[data-a=refresh]").onclick = () => { listing.clear(); loadTree(); };
  async function newEntry(dir: string) {
    if (!project) return toast("Сначала откройте проект", "err");
    const name = await ask("Новый файл", `Путь внутри «${base(dir)}» (папки через /; на конце / — создать папку):`, { input: "", ok: "Создать" });
    if (!name?.trim()) return;
    const rel = name.trim().replace(/^\/+/, "");
    const abs = join(dir, rel.replace(/\/+$/, ""));
    try {
      await invoke("code_create", { path: abs, dir: rel.endsWith("/") });
      expanded.add(dir);
      listing.clear();
      await loadTree();
      if (!rel.endsWith("/")) openFile(abs);
    } catch (e) { toast(String(e), "err"); }
  }
  $("[data-a=new-file]").onclick = () => newEntry(project);

  // ----- context menu on the tree: new / rename / copy, paste / delete -----
  let clip: { path: string } | null = null;
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/")) || "/";
  const within = (p: string, parent: string) => p === parent || p.startsWith(parent + "/");

  /** `name`, or "name копия.ext", "name копия 2.ext" … when that name is taken in `dir`. */
  async function freeName(dir: string, name: string): Promise<string> {
    await readDir(dir);
    const l = listing.get(dir);
    const taken = new Set(typeof l === "string" || !l ? [] : l.map((e) => e.name));
    if (!taken.has(name)) return name;
    const dot = name.lastIndexOf(".");
    const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 1; ; n++) {
      const c = `${stem} копия${n > 1 ? " " + n : ""}${ext}`;
      if (!taken.has(c)) return c;
    }
  }

  /** Open tabs follow a renamed file or folder. */
  function retarget(from: string, to: string) {
    for (const t of tabs) {
      if (!t.path || !within(t.path, from)) continue;
      t.path = t.id = to + t.path.slice(from.length);
      t.title = base(t.path);
      t.btn.querySelector(".label")!.textContent = t.title;
      t.btn.title = t.path;
    }
    for (const d of [...expanded]) if (within(d, from)) { expanded.delete(d); expanded.add(to + d.slice(from.length)); }
    ls.set("opsdeck.code.expanded", JSON.stringify([...expanded]));
    for (const p of [...selected]) if (within(p, from)) { selected.delete(p); selected.add(to + p.slice(from.length)); }
    if (selAnchor && within(selAnchor, from)) selAnchor = to + selAnchor.slice(from.length);
    activate(active);
  }

  async function renameEntry(path: string) {
    const old = base(path);
    const name = (await ask("Переименовать", `Новое имя для «${old}»:`, { input: old, ok: "Переименовать" }))?.trim();
    if (!name || name === old) return;
    if (/[\\/]/.test(name) || name === "." || name === "..") return toast("В имени не должно быть / и \\", "err");
    const to = join(dirOf(path), name);
    try {
      await invoke("code_rename", { root: project, from: path, to });
      retarget(path, to);
      listing.clear();
      await loadTree();
    } catch (e) { toast(String(e), "err"); }
  }

  async function pasteInto(dir: string) {
    if (!clip) return;
    try {
      const to = join(dir, await freeName(dir, base(clip.path)));
      await invoke("code_copy", { root: project, from: clip.path, to });
      expanded.add(dir);
      listing.clear();
      await loadTree();
      toast(`Скопировано: ${base(to)}`);
    } catch (e) { toast(String(e), "err"); }
  }

  /** Убирает вкладки и выделение под удалёнными путями, не трогая соседние файлы. */
  function forgetTabs(paths: string[]) {
    for (const t of tabs.filter((x) => x.path && paths.some((p) => within(x.path!, p)))) {
      const i = tabs.indexOf(t);
      tabs.splice(i, 1);
      t.btn.remove();
      if (active === t) active = null;
    }
    if (clip && paths.some((p) => within(clip!.path, p))) clip = null;
    for (const p of [...selected]) if (paths.some((d) => within(p, d))) selected.delete(p);
    if (selAnchor && paths.some((d) => within(selAnchor!, d))) selAnchor = null;
    if (!active) activate(tabs[tabs.length - 1] ?? null); else activate(active);
  }

  /** Удаление нескольких файлов: один вопрос и одна перезагрузка дерева на всю пачку. */
  async function deleteFiles(paths: string[]) {
    const files = [...new Set(paths)];
    if (!files.length) return;
    const unsaved = tabs.filter((t) => t.path && files.some((p) => within(t.path!, p)) && isDirty(t)).length;
    const names = files.map(base);
    const shown = names.slice(0, 4).join(", ") + (names.length > 4 ? ` и ещё ${names.length - 4}` : "");
    const notes = unsaved ? ` Несохранённых вкладок: ${unsaved}.` : "";
    const msg = files.length === 1
      ? `Удалить файл «${shown}»? Корзины нет — вернуть можно только из git.${notes}`
      : `Удалить файлы (${files.length}): ${shown}? Корзины нет — вернуть можно только из git.${notes}`;
    if ((await ask(files.length === 1 ? "Удалить файл" : `Удалить файлы (${files.length})`, msg, { ok: "Удалить", danger: true })) === null) return;
    const results = await Promise.allSettled(files.map((path) => invoke("code_delete", { root: project, path })));
    const done = files.filter((_, i) => results[i].status === "fulfilled");
    const failed = files.filter((_, i) => results[i].status === "rejected");
    if (done.length) {
      forgetTabs(done);
      listing.clear();
      await loadTree();
    }
    if (failed.length) toast(`Не удалось удалить: ${failed.map(base).join(", ")}`, "err");
  }

  async function deleteEntry(path: string, isDir: boolean) {
    const unsaved = tabs.filter((t) => t.path && within(t.path, path) && isDirty(t)).length;
    const msg = `Удалить ${isDir ? "папку" : "файл"} «${base(path)}»${isDir ? " со всем содержимым" : ""}? Корзины нет — вернуть можно только из git.${unsaved ? ` Несохранённых вкладок: ${unsaved}.` : ""}`;
    if ((await ask(isDir ? "Удалить папку" : "Удалить файл", msg, { ok: "Удалить", danger: true })) === null) return;
    try {
      await invoke("code_delete", { root: project, path });
      forgetTabs([path]);
      listing.clear();
      await loadTree();
    } catch (e) { toast(String(e), "err"); }
  }

  treeEl.addEventListener("keydown", (e) => {
    // на Mac клавиша с надписью delete — это Backspace; Forward Delete там Fn+Backspace
    const del = e.key === "Delete" || (isMac() && e.key === "Backspace");
    if (!del || e.altKey || e.ctrlKey || e.metaKey || !selected.size) return;
    e.preventDefault();
    void deleteFiles([...selected]);
  });

  treeEl.addEventListener("contextmenu", (e) => {
    if (!project) return;
    e.preventDefault();
    const row = (e.target as HTMLElement).closest<HTMLElement>(".ct-row");
    const file = row?.dataset.f ?? null;
    const dirPath = row && !file ? row.parentElement?.dataset.p ?? null : null;
    const target = file ?? dirPath;
    const into = dirPath ?? (file ? dirOf(file) : project);
    // правый клик по файлу вне выделения выбирает его; по выделенному — оставляет всю пачку
    if (file && !selected.has(file)) {
      selected.clear();
      selected.add(file);
      selAnchor = file;
      paintSelection();
    }
    const items: [string, () => void, boolean?][] = [];
    if (file) items.push(["Открыть", () => openFile(file)]);
    items.push(["＋ Новый файл или папка…", () => newEntry(into)]);
    if (target) {
      items.push(["Переименовать…", () => renameEntry(target)]);
      items.push(["Копировать", () => { clip = { path: target }; toast(`Скопировано: ${base(target)} — «Вставить» в нужной папке`); }]);
    }
    if (clip) items.push([`Вставить «${base(clip.path)}»`, () => pasteInto(into)]);
    if (file) {
      const all = [...selected];
      items.push([all.length > 1 ? `Удалить файлы (${all.length})` : "Удалить файл", () => deleteFiles(all), true]);
    } else if (target) items.push(["Удалить папку", () => deleteEntry(target, true), true]);
    popupMenu({ left: e.clientX, top: e.clientY, bottom: e.clientY }, items);
  });
  $("[data-a=fmt]").onclick = () => fmt();

  // ----- search across the project: results grouped by file, a click opens the line -----
  /** Поиск в открытом файле: Ctrl+F — найти, Ctrl+H — сразу с заменой. */
  function openFind(v: EditorView, replace = false) {
    openSearchPanel(v);
    if (!replace) return;
    const panel = v.dom.querySelector<HTMLElement>(".cm-search");
    if (!panel) return;
    if (panel.classList.contains("cf-replace-open")) panel.querySelector<HTMLInputElement>("[name=replace]")?.focus();
    else panel.querySelector<HTMLButtonElement>("[data-cf=replace-toggle]")?.click();
  }

  type Hit = { path: string; line: number; text: string };
  const findBox = $(".code-find"), findIn = $<HTMLInputElement>(".cf-q"), findHits = $(".cf-hits"), findState = $(".cf-state");
  const findRe = $<HTMLInputElement>(".cf-re"), findCase = $<HTMLInputElement>(".cf-case");
  let findSeq = 0;

  function toggleFind(show = findBox.hidden) {
    findBox.hidden = !show;
    if (show) { findIn.focus(); findIn.select(); } else { findHits.innerHTML = ""; }
  }

  async function runFind() {
    const query = findIn.value;
    const seq = ++findSeq;
    if (!project) return;
    if (query.trim().length < 2) { findHits.innerHTML = ""; findState.textContent = ""; return; }
    findState.textContent = t("ищу…");
    let hits: Hit[];
    try {
      hits = await invoke<Hit[]>("code_search", { root: project, query, regex: findRe.checked, caseSensitive: findCase.checked });
    } catch (e) {
      if (seq !== findSeq) return;
      findState.textContent = "";
      findHits.innerHTML = `<p class="err pad">${esc(String(e))}</p>`;
      return;
    }
    if (seq !== findSeq) return; // a newer search already runs
    const byFile = new Map<string, Hit[]>();
    for (const h of hits) byFile.set(h.path, [...(byFile.get(h.path) ?? []), h]);
    findState.textContent = hits.length
      ? `${hits.length}${hits.length >= 500 ? "+" : ""} ${t("в")} ${byFile.size} ${t("файлах")}`
      : t("ничего не найдено");
    findHits.innerHTML = [...byFile].map(([file, list]) => `
      <div class="cf-file"><div class="cf-fname" title="${esc(file)}">${fileIcon(file)} ${esc(file)} <span class="muted">${list.length}</span></div>
      ${list.map((h) => `<div class="cf-hit" data-f="${esc(file)}" data-l="${h.line}"><span class="muted">${h.line}</span> ${esc(h.text)}</div>`).join("")}</div>`).join("");
  }

  let findTimer = 0;
  findIn.addEventListener("input", () => { clearTimeout(findTimer); findTimer = window.setTimeout(runFind, 250); });
  for (const c of [findRe, findCase]) c.addEventListener("change", runFind);
  findIn.addEventListener("keydown", (e) => { if (e.key === "Escape") toggleFind(false); });
  findHits.addEventListener("click", (e) => {
    const hit = (e.target as HTMLElement).closest<HTMLElement>(".cf-hit");
    if (hit) openFile(join(project, hit.dataset.f!), Number(hit.dataset.l));
  });
  $("[data-a=find]").onclick = () => { toggleFind(); if (!findBox.hidden) runFind(); };
  $("[data-a=find-close]").onclick = () => toggleFind(false);
  // Project search uses the same shortcut inside and outside the editor.
  life.on(window, "keydown", (e: Event) => {
    const ke = e as KeyboardEvent;
    if (root.hidden || !(ke.ctrlKey || ke.metaKey) || !ke.shiftKey || ke.altKey || ke.code !== "KeyF") return;
    if (ke.defaultPrevented) return;
    ke.preventDefault();
    toggleFind(true);
  });

  // ----- the pipeline graph (GitLab CI / GitHub Actions) -----
  let pipe: Awaited<ReturnType<typeof import("./pipeview")["mountPipeline"]>> | null = null;
  let pipeTab: HTMLElement | null = null;
  function closePipeline() {
    pipeEl.hidden = true;
    pipeTab?.remove();
    pipeTab = null;
    $("[data-a=pipeline]").classList.remove("on");
    host.hidden = !active;
    empty.hidden = !!active;
  }
  /** Files of the pipeline: .gitlab-ci.yml with everything it includes, or .github/workflows/*.yml. */
  async function pipelineFiles(): Promise<{ kind: "gitlab" | "github"; files: Record<string, string>; workflows: string[] }> {
    const read = async (rel: string) => (await invoke<{ text: string }>("code_read", { path: join(project, rel) }).catch(() => null))?.text;
    const files: Record<string, string> = {};
    const root = await invoke<Entry[]>("fs_list", { path: project, hidden: true }).catch(() => [] as Entry[]);
    if (root.some((e) => e.name === ".gitlab-ci.yml")) {
      files[".gitlab-ci.yml"] = (await read(".gitlab-ci.yml")) ?? "";
      // every yml of the .gitlab folder: include: local points inside it
      const walk = async (dir: string, depth = 0) => {
        if (depth > 3) return;
        for (const e of await invoke<Entry[]>("fs_list", { path: join(project, dir), hidden: true }).catch(() => [] as Entry[])) {
          const rel = `${dir}/${e.name}`;
          if (e.dir) await walk(rel, depth + 1);
          else if (/\.ya?ml$/i.test(e.name)) files[rel] = (await read(rel)) ?? "";
        }
      };
      if (root.some((e) => e.dir && e.name === ".gitlab")) await walk(".gitlab");
      if (root.some((e) => e.dir && e.name === "ci")) await walk("ci");
      return { kind: "gitlab", files, workflows: [] };
    }
    const wf = await invoke<Entry[]>("fs_list", { path: join(project, ".github/workflows"), hidden: true }).catch(() => [] as Entry[]);
    for (const e of wf) if (!e.dir && /\.ya?ml$/i.test(e.name)) files[`.github/workflows/${e.name}`] = (await read(`.github/workflows/${e.name}`)) ?? "";
    return { kind: "github", files, workflows: Object.keys(files) };
  }
  let pipeWorkflow = "";
  type LoadedPipeline = { kind: "gitlab" | "github"; files: Record<string, string>; workflows: string[]; p: Pipeline };
  /** Read the project's CI files and parse them; shared by the first draw and «Обновить». */
  async function loadPipeline(): Promise<LoadedPipeline | null> {
    if (!project) { toast("Сначала откройте проект", "err"); return null; }
    const { kind, files, workflows } = await pipelineFiles();
    if (!Object.keys(files).length) { toast("В проекте нет .gitlab-ci.yml и .github/workflows", "err"); return null; }
    if (kind === "github" && (!pipeWorkflow || !workflows.includes(pipeWorkflow))) pipeWorkflow = workflows[0];
    const { parseGitlab, parseGithub } = await import("./pipeline");
    let p = kind === "gitlab" ? parseGitlab(files) : parseGithub(pipeWorkflow, files[pipeWorkflow]);
    // an include: local from a folder we did not read: fetch exactly those files and parse again
    for (let round = 0; round < 3 && kind === "gitlab"; round++) {
      const local = p.unresolved.filter((u) => !/:\/\/|: /.test(u) && /\.ya?ml$/i.test(u) && !(u in files));
      if (!local.length) break;
      await Promise.all(local.map(async (rel) => {
        const r = await invoke<{ text: string }>("code_read", { path: join(project!, rel) }).catch(() => null);
        if (r) files[rel] = r.text;
      }));
      if (!local.some((rel) => rel in files)) break;
      p = parseGitlab(files);
    }
    return { kind, files, workflows, p };
  }

  /** The same CI files at another branch: an honest comparison, not this working copy with a new name. */
  async function pipelineAt(branch: string): Promise<Pipeline | null> {
    if (!project) return null;
    const entries = await invoke<{ path: string; text: string }[]>("code_git_ci_files", { root: project, rev: branch }).catch(() => null);
    if (!entries?.length) return null;
    const files = Object.fromEntries(entries.map((e) => [e.path, e.text]));
    const { parseGitlab, parseGithub } = await import("./pipeline");
    if (files[".gitlab-ci.yml"] !== undefined) return parseGitlab(files);
    const wf = files[pipeWorkflow] !== undefined ? pipeWorkflow : Object.keys(files).find((f) => f.startsWith(".github/workflows/"));
    return wf ? parseGithub(wf, files[wf]) : null;
  }

  async function presentPipeline(loaded: LoadedPipeline) {
    const { kind, workflows, p } = loaded;
    // the tab, so it is clear what is open and it can be closed
    if (!pipeTab) {
      pipeTab = document.createElement("div");
      pipeTab.className = "tab code-tab active";
      pipeTab.innerHTML = `<span class="ct-ico">⛓</span><span class="label"></span><span class="x" title="Закрыть">×</span>`;
      pipeTab.querySelector<HTMLElement>(".x")!.onclick = (e) => { e.stopPropagation(); closePipeline(); };
      tabsEl.appendChild(pipeTab);
    }
    pipeTab.querySelector(".label")!.textContent = kind === "gitlab" ? "GitLab CI" : (p.name ?? pipeWorkflow.split("/").pop() ?? "workflow");
    tabs.forEach((x) => x.btn.classList.remove("active"));
    pipeEl.hidden = false;
    host.hidden = true;
    empty.hidden = true;
    $("[data-a=pipeline]").classList.add("on");
    const [branches, tags] = await Promise.all([
      invoke<Branches>("code_git_branches", { root: git.root || project }).catch(() => null),
      invoke<string[]>("code_git_tags", { root: git.root || project }).catch(() => []),
    ]);
    const names = branches
      ? [...[branches.current], ...branches.local.map((b) => b.name), ...branches.remote.map((b) => b.name)].filter((v, i, a) => v && a.indexOf(v) === i)
      : [git.branch].filter(Boolean);
    pipe!.show(p, {
      branches: names, tags: tags ?? [],
      defaultBranch: names.includes("main") ? "main" : names.includes("master") ? "master" : names[0] ?? "main",
      onOpen: (job) => { closePipeline(); void openFile(join(project!, job.file), job.line, true, job.endLine); },
      onAi: (text) => window.dispatchEvent(new CustomEvent("send-to-ai", { detail: text })),
      onRefresh: () => refreshPipeline(),
      loadBranch: (branch) => pipelineAt(branch),
    });
    // several workflows: a picker above the graph
    const bar = pipeEl.querySelector(".pipe-bar")!;
    bar.querySelector(".pipe-wf-l")?.remove();
    if (workflows.length > 1) {
      const wrap = document.createElement("span");
      wrap.className = "pipe-wf-l";
      wrap.innerHTML = `<label class="inline">Workflow <select class="pipe-wf">${workflows.map((w) => `<option value="${esc(w)}"${w === pipeWorkflow ? " selected" : ""}>${esc(w.split("/").pop()!)}</option>`).join("")}</select></label>`;
      bar.prepend(wrap);
      wrap.querySelector<HTMLSelectElement>(".pipe-wf")!.onchange = (e) => { pipeWorkflow = (e.target as HTMLSelectElement).value; void refreshPipeline(); };
    }
  }

  async function refreshPipeline() {
    const loaded = await loadPipeline();
    if (loaded && !pipeEl.hidden) await presentPipeline(loaded);
  }

  async function openPipeline() {
    if (!project) return toast("Сначала откройте проект", "err");
    if (!pipeEl.hidden) return closePipeline();
    const { mountPipeline } = await import("./pipeview");
    pipe ??= mountPipeline(pipeEl);
    const loaded = await loadPipeline();
    if (loaded) await presentPipeline(loaded);
  }
  $("[data-a=pipeline]").onclick = () => openPipeline();

  // ----- ask the AI about the file / project / changes: the context goes to the AI panel -----
  const chatPanel = $(".project-chat");
  let projectChat: LocalChat | undefined;
  $("[data-a=hide-chat]").onclick = () => { chatPanel.hidden = true; };
  function clearProjectChat() {
    projectChat?.dispose();
    projectChat = undefined;
    chatPanel.hidden = true;
  }
  async function askAi(kind: "file" | "project" | "diff", local = false) {
    const folder = project;
    if (local && projectChat) {
      chatPanel.hidden = false;
      projectChat.focus();
      return;
    }
    if (!project) return toast("Сначала откройте проект", "err");
    let detail = "";
    if (kind === "file") {
      if (!active) return toast("Откройте файл", "err");
      const st = view.state, sel = st.selection.main, name = active.path ?? active.title;
      detail = sel.empty
        ? fileContext(name, st.doc.toString(), null)
        : fileContext(name, st.sliceDoc(sel.from, sel.to), { from: st.doc.lineAt(sel.from).number, to: st.doc.lineAt(sel.to).number });
    } else if (kind === "project") {
      const names = async (dir: string) => {
        const l = await invoke<Entry[]>("fs_list", { path: dir, hidden: true }).catch(() => [] as Entry[]);
        return l.filter((e) => !(e.dir && HIDE.has(e.name))).map((e) => (e.dir ? `${e.name}/` : e.name));
      };
      const top = await names(project);
      const tree: Record<string, string[]> = { "": top };
      await Promise.all(top.filter((n) => n.endsWith("/")).slice(0, 12).map(async (n) => { tree[n.slice(0, -1)] = await names(join(project, n.slice(0, -1))); }));
      await refreshGit(false);
      detail = projectContext({ name: base(project), path: project, branch: git.branch, tree, changes: git.files });
    } else {
      await refreshGit(false);
      const files = Object.keys(git.files);
      if (!git.root || !files.length) return toast("Нет незакоммиченных изменений", "err");
      const diffs = await Promise.all(files.slice(0, 5).map(async (file) => ({ file, diff: await invoke<string>("code_git_diff", { root: git.root, file }).catch((x) => String(x)) })));
      detail = diffContext(project, diffs, files.length);
    }
    if (folder !== project || gone) return;
    if (local) {
      chatPanel.hidden = false;
      chatPanel.querySelector("strong")!.textContent = t("Локальный ИИ") + " · " + base(folder);
      projectChat ??= new LocalChat($(".project-chat-body"), {
        localOnly: true,
        context: () => ({ cwd: folder }),
        insert: cmd => {
          toggleConsole(true);
          con?.send("\x1b[200~" + cmd + "\x1b[201~");
        },
      });
      projectChat.paste(detail);
      return;
    }
    window.dispatchEvent(new CustomEvent("send-to-ai", { detail }));
  }
  $("[data-a=ai]").onclick = (e) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    popupMenu({ left: r.left, top: r.top, bottom: r.bottom }, [
      [t("Локальный ИИ для проекта"), () => askAi("project", true)],
      ["О файле (или выделенном фрагменте)", () => askAi("file")],
      ["О проекте: структура и git status", () => askAi("project")],
      ["Проверить изменения (git diff)", () => askAi("diff")],
    ]);
  };

  // ----- git panel -----
  async function refreshGit(redraw = true) {
    if (!project) return;
    const revision = projectRevision;
    const status = await invoke<Git>("fs_git_status", { path: project }).catch(() => ({ root: "", branch: "", files: {} }));
    if (gone || revision !== projectRevision) return;
    git = status;
    if (redraw) drawTree();
    if (!gitPanel.hidden) drawChanges();
    loadUnpushed(active);
  }

  function drawChanges() {
    $(".cg-branch").textContent = git.root ? git.branch || "detached" : git.error ? "git недоступен" : "не git-репозиторий";
    $(".cg-branch").closest<HTMLElement>("button")!.title = git.error || "Ветки: переключить, создать, слить, удалить";
    $(".cg-commit-box").hidden = !git.root || !Object.keys(git.files).length;
    const files = Object.entries(git.files).sort(([a], [b]) => natCmp(a, b));
    $(".cg-changes").innerHTML = !git.root ? (git.error ? `<p class="err pad">${esc(git.error)}</p>` : "") : files.length
      ? files.map(([f, code]) => `<div class="cg-file ${stClass(code)}" data-file="${esc(f)}" title="${esc(f)} — показать изменения">
          <span class="ct-st">${esc(code.trim() || "M")}</span><span class="ct-ico">${fileIcon(f)}</span><span class="tree-label">${esc(base(f))}</span><span class="cg-dir muted">${esc(f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "")}</span></div>`).join("")
      : `<p class="muted pad">чисто ✓</p>`;
  }

  const LANE_COLORS = ["#61afef", "#98d982", "#e6c07b", "#c678dd", "#56b6c2", "#ef5f6b", "#d19a66", "#7fdbca"];
  async function drawGraph() {
    const box = $(".cg-graph");
    if (!git.root) { box.innerHTML = ""; return; }
    box.innerHTML = `<p class="muted pad">загрузка…</p>`;
    const commits = await invoke<Commit[]>("code_git_log", { path: git.root, limit: 300 }).catch((e) => { box.innerHTML = `<p class="err pad">${esc(e)}</p>`; return null; });
    if (!commits) return;
    // lanes: which commit each column is waiting for
    let lanes: (string | null)[] = [];
    const W = 12, H = 26, R = 4;
    const x = (i: number) => 8 + i * W;
    const rows: string[] = [];
    for (const c of commits) {
      let col = lanes.indexOf(c.hash);
      if (col === -1) { col = lanes.indexOf(null); if (col === -1) col = lanes.length; lanes[col] = c.hash; }
      const before = [...lanes];
      // other lanes that also waited for this commit end here (branch merged into it)
      const joining = before.map((h, i) => (h === c.hash && i !== col ? i : -1)).filter((i) => i >= 0);
      joining.forEach((i) => (lanes[i] = null));
      lanes[col] = c.parents[0] ?? null;
      const parentCols: number[] = [];
      c.parents.forEach((p, k) => {
        if (k === 0) { parentCols.push(col); return; }
        let i = lanes.indexOf(p);
        if (i === -1) { i = lanes.indexOf(null); if (i === -1) i = lanes.length; lanes[i] = p; }
        parentCols.push(i);
      });
      while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
      const width = Math.max(before.length, lanes.length, col + 1);
      const color = (i: number) => LANE_COLORS[i % LANE_COLORS.length];
      let svg = "";
      // pass-through lines
      before.forEach((h, i) => {
        if (h && h !== c.hash && i !== col) svg += `<line x1="${x(i)}" y1="0" x2="${x(i)}" y2="${H}" stroke="${color(i)}" stroke-width="2"/>`;
      });
      // incoming line to the dot (from above), and merges into it
      if (before[col] === c.hash) svg += `<line x1="${x(col)}" y1="0" x2="${x(col)}" y2="${H / 2}" stroke="${color(col)}" stroke-width="2"/>`;
      joining.forEach((i) => (svg += `<path d="M${x(i)} 0 C ${x(i)} ${H / 2}, ${x(col)} ${H / 4}, ${x(col)} ${H / 2}" stroke="${color(i)}" stroke-width="2" fill="none"/>`));
      // outgoing lines to parents
      parentCols.forEach((i) => {
        svg += i === col
          ? `<line x1="${x(col)}" y1="${H / 2}" x2="${x(col)}" y2="${H}" stroke="${color(col)}" stroke-width="2"/>`
          : `<path d="M${x(col)} ${H / 2} C ${x(col)} ${H * 0.8}, ${x(i)} ${H * 0.7}, ${x(i)} ${H}" stroke="${color(i)}" stroke-width="2" fill="none"/>`;
      });
      const merge = c.parents.length > 1;
      svg += `<circle cx="${x(col)}" cy="${H / 2}" r="${merge ? R - 1 : R}" fill="${merge ? "var(--panel)" : color(col)}" stroke="${color(col)}" stroke-width="2"/>`;
      const refs = c.refs.map((r) => {
        const cls = r.startsWith("tag: ") ? "tag" : r.startsWith("HEAD") ? "head" : r.includes("/") ? "remote" : "branch";
        return `<span class="cg-ref ${cls}">${esc(r.replace(/^HEAD -> /, "● ").replace(/^tag: /, "🏷 "))}</span>`;
      }).join("");
      const when = new Date(c.time * 1000).toLocaleDateString(locale());
      rows.push(`<div class="cg-commit" data-h="${c.hash}" title="${esc(`${c.hash.slice(0, 10)} · ${c.author} · ${new Date(c.time * 1000).toLocaleString(locale())}\n${c.subject}`)}">
        <svg width="${x(width - 1) + 8}" height="${H}" class="cg-lanes">${svg}</svg>
        <span class="cg-msg">${refs}${esc(c.subject)}</span><span class="cg-meta muted">${esc(c.author.split(" ")[0])} · ${when}</span></div>`);
    }
    const br = await invoke<Branches>("code_git_branches", { root: git.root }).catch(() => null);
    box.innerHTML = branchHint(commits, br) + rows.join("") + (commits.length === 300 ? `<p class="muted pad">показаны последние 300 коммитов</p>` : "");
  }

  /** A just-created branch sits on the same commit as the one it came from, so it has no line of its
   *  own yet: say so instead of leaving only a label. */
  function branchHint(commits: Commit[], br: Branches | null): string {
    const head = commits.find((c) => c.refs.some((r) => r.startsWith("HEAD -> ")));
    if (!head || !br) return "";
    const cur = head.refs.find((r) => r.startsWith("HEAD -> "))!.slice(8);
    const locals = new Set(br.local.map((b) => b.name)), remotes = new Set(br.remote.map((b) => b.name));
    const others = head.refs.filter((r) => r !== cur && !r.startsWith("HEAD") && !r.startsWith("tag: "));
    const upstream = br.local.find((b) => b.name === cur)?.upstream;
    const from = others.find((r) => locals.has(r)) ?? others.find((r) => remotes.has(r) && r !== upstream)?.replace(/^[^/]+\//, "");
    if (!from) return "";
    return `<div class="cg-hint"><span class="cg-ref head">● ${esc(cur)}</span> создана от <b>${esc(from)}</b> — своя линия в графе появится после первого коммита в этой ветке</div>`;
  }


  function drawGit() { drawChanges(); drawGraph(); }
  $(".cg-changes").addEventListener("click", async (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".cg-file");
    if (!row || !git.root) return;
    const file = row.dataset.file!;
    const d = await invoke<string>("code_git_diff", { root: git.root, file }).catch((x) => String(x));
    openReadonly(`diff:${file}`, `Δ ${base(file)}`, d || "нет изменений относительно HEAD");
  });
  $(".cg-changes").addEventListener("dblclick", (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".cg-file");
    if (row && git.root) openFile(join(git.root, row.dataset.file!));
  });
  $(".cg-graph").addEventListener("click", async (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".cg-commit");
    if (!row || !git.root) return;
    const h = row.dataset.h!;
    const text = await invoke<string>("code_git_show", { root: git.root, hash: h }).catch((x) => String(x));
    openReadonly(`git:${h}`, h.slice(0, 7), text);
  });
  // ----- branches, sync, commit -----
  const anyDirty = () => tabs.some(isDirty);
  async function gitOp(op: string, args: Record<string, unknown> = {}, label = op): Promise<boolean> {
    if (!git.root) { toast("Это не git-репозиторий", "err"); return false; }
    if (["switch", "merge", "pull"].includes(op) && anyDirty()) {
      if ((await ask("Несохранённые файлы", "Есть несохранённые правки в редакторе. Git поменяет файлы на диске — сначала сохраните их. Продолжить без сохранения?", { ok: "Продолжить", danger: true })) === null) return false;
    }
    const busy = root.querySelectorAll<HTMLButtonElement>(".code-git button");
    busy.forEach((b) => (b.disabled = true));
    try {
      const out = await invoke<string>("code_git_op", { root: git.root, op, name: null, from: null, message: null, force: null, ...args });
      toast(`${label}: ${out.split("\n").filter(Boolean).slice(-2).join(" · ") || "готово"}`);
      return true;
    } catch (e) {
      toast(`${label}: ${String(e).split("\n").slice(0, 4).join(" ")}`, "err");
      return false;
    } finally {
      busy.forEach((b) => (b.disabled = false));
      await afterGitChange();
    }
  }

  /** Files may have changed on disk (switch, pull, merge): refresh tree, git panel and open tabs. */
  async function afterGitChange() {
    await refreshGit(false);
    listing.clear();
    await loadTree();
    if (!gitPanel.hidden) drawGit();
    if (!$(".cg-branches").hidden) drawBranches();
    for (const t of tabs) {
      if (!t.path) continue;
      const r = await invoke<{ text: string; mtime: number }>("code_read", { path: t.path }).catch(() => null);
      if (!r) { t.btn.classList.add("gone"); t.btn.title = `${t.path} — файла больше нет на диске`; continue; }
      t.btn.classList.remove("gone");
      if (toLf(r.text) === t.saved) { t.mtime = r.mtime; continue; }
      if (isDirty(t)) { toast(`«${t.title}» изменился на диске, а у вас несохранённые правки — при сохранении OpsDeck спросит, что оставить`, "err"); continue; }
      const st = t === active ? view.state : t.state;
      const next = st.update({ changes: { from: 0, to: st.doc.length, insert: toLf(r.text) } }).state;
      t.saved = toLf(r.text);
      t.eol = eolOf(r.text);
      t.mtime = r.mtime;
      if (t === active) { view.setState(next); t.state = next; } else { t.state = next; if (groups[t.group].tab === t) groups[t.group].view.setState(next); }
      markDirty(t);
    }
  }

  async function drawBranches() {
    const box = $(".cg-branches");
    if (!git.root) { box.innerHTML = ""; return; }
    const b = await invoke<Branches>("code_git_branches", { root: git.root }).catch((e) => { box.innerHTML = `<p class="err pad">${esc(e)}</p>`; return null; });
    if (!b) return;
    const row = (x: Branch, remote: boolean) => {
      const cur = !remote && x.name === b.current;
      return `<div class="cg-br ${cur ? "current" : ""}" data-b="${esc(x.name)}" data-remote="${remote ? 1 : ""}" title="${esc(`${x.subject}\n${x.upstream ? "↔ " + x.upstream : "без upstream"}`)}">
        <span class="cg-br-mark">${cur ? "●" : ""}</span><span class="tree-label">${esc(x.name)}</span>
        ${x.track ? `<span class="cg-br-track">${esc(x.track.replace("ahead", "↑").replace("behind", "↓").replace(/,\s*/g, " "))}</span>` : ""}
        <span class="cg-br-time muted">${ago(x.time)}</span>
        ${cur ? "" : `<span class="cg-br-acts">${remote ? "" : `<span data-bo="merge" title="Слить «${esc(x.name)}» в текущую ветку">⤵</span><span data-bo="delete" title="Удалить ветку">×</span>`}</span>`}
      </div>`;
    };
    box.innerHTML = `
      <div class="cg-br-new" data-bo="create">${icon("plus", 14)} Новая ветка от «${esc(b.current || "HEAD")}»</div>
      ${b.local.map((x) => row(x, false)).join("")}
      ${b.remote.length ? `<details class="cg-remotes"><summary>Удалённые (${b.remote.length})</summary>${b.remote.map((x) => row(x, true)).join("")}</details>` : ""}`;
  }

  $(".cg-branches").addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    const act = t.closest<HTMLElement>("[data-bo]")?.dataset.bo;
    const rowEl = t.closest<HTMLElement>(".cg-br");
    const name = rowEl?.dataset.b ?? "";
    if (act === "create") {
      const n = await ask("Новая ветка", `Имя ветки (создаётся от «${git.branch || "HEAD"}» и сразу становится текущей):`, { input: "feature/", ok: "Создать" });
      if (n?.trim()) gitOp("create", { name: n.trim() }, "новая ветка");
      return;
    }
    if (act === "merge") {
      if ((await ask("Слить ветку", `Слить «${name}» в «${git.branch}»? (git merge --no-edit)`, { ok: "Слить" })) !== null) gitOp("merge", { name }, "merge");
      return;
    }
    if (act === "delete") {
      if ((await ask("Удалить ветку", `Удалить локальную ветку «${name}»?`, { ok: "Удалить", danger: true })) === null) return;
      const ok = await invoke<string>("code_git_op", { root: git.root, op: "delete", name, from: null, message: null, force: false })
        .then(() => true, async (err) => {
          if (!String(err).includes("not fully merged")) { toast(String(err), "err"); return false; }
          if ((await ask("Ветка не слита", `В «${name}» есть коммиты, которых нет в других ветках. Удалить всё равно (git branch -D)?`, { ok: "Удалить", danger: true })) === null) return false;
          return gitOp("delete", { name, force: true }, "удаление");
        });
      if (ok) { toast(`Ветка «${name}» удалена`); afterGitChange(); }
      return;
    }
    if (rowEl && !rowEl.classList.contains("current")) gitOp("switch", { name }, `переключение на ${name}`);
  });
  $("[data-a=branches]").onclick = () => {
    const box = $(".cg-branches");
    box.hidden = !box.hidden;
    if (!box.hidden) drawBranches();
  };
  $("[data-a=git-fetch]").onclick = () => gitOp("fetch", {}, "fetch");
  $("[data-a=git-pull]").onclick = () => gitOp("pull", {}, "pull");
  $("[data-a=git-push]").onclick = () => gitOp("push", {}, "push");
  const commit = async () => {
    const msg = $<HTMLTextAreaElement>(".cg-msg-in").value.trim();
    if (!msg) { toast("Напишите сообщение коммита", "err"); $(".cg-msg-in").focus(); return; }
    if (anyDirty() && (await ask("Несохранённые файлы", "В коммит попадёт то, что сохранено на диске. Несохранённые правки в редакторе в него не войдут. Продолжить?", { ok: "Закоммитить" })) === null) return;
    if (await gitOp("commit", { message: msg }, "commit")) $<HTMLTextAreaElement>(".cg-msg-in").value = "";
  };
  $("[data-a=git-commit]").onclick = commit;
  $(".cg-msg-in").addEventListener("keydown", (e) => { if (e.ctrlKey && e.key === "Enter") { e.preventDefault(); commit(); } });

  // ----- resizable panels -----
  function splitter(handle: HTMLElement, target: HTMLElement, prop: "width" | "height", key: string, sign: 1 | -1, min: number, max: () => number) {
    const saved = Number(ls.get(key));
    if (saved) target.style[prop] = `${saved}px`;
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      const start = prop === "width" ? e.clientX : e.clientY;
      const size0 = prop === "width" ? target.offsetWidth : target.offsetHeight;
      handle.setPointerCapture(e.pointerId);
      handle.classList.add("drag");
      const move = (ev: PointerEvent) => {
        const d = ((prop === "width" ? ev.clientX : ev.clientY) - start) * sign;
        target.style[prop] = `${Math.max(min, Math.min(max(), size0 + d))}px`;
        view.requestMeasure();
      };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        handle.classList.remove("drag");
        ls.set(key, String(prop === "width" ? target.offsetWidth : target.offsetHeight));
        con?.resize();
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
    // double-click: back to the default size
    handle.addEventListener("dblclick", () => { target.style[prop] = ""; ls.set(key, ""); view.requestMeasure(); con?.resize(); });
  }
  const consoleEl = $(".code-console");
  const monitorEl = $(".ansible-monitor");
  const monitors = new Map<string, AnsibleMonitor>();
  let monitorVisible = false;
  let ansibleFilter = "all";
  let ansibleCommand = "ansible-playbook playbook.yml";
  const elapsed = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;
  function renderAnsible() {
    if (!monitorVisible || gone) return;
    if (monitorEl.contains(document.activeElement) && document.activeElement?.matches(".ansible-run input")) return;
    const monitor = con && monitors.get(con.id);
    monitorEl.hidden = false;
    if (!monitor) return;
    const counts = monitor.counts;
    const idle = monitor.outputIdleMs;
    const status = !monitor.started ? "Ожидание запуска" : monitor.running ? idle >= 300000 ? "Возможное зависание" : idle >= 120000 ? "Нет вывода" : idle >= 30000 ? "Долгое выполнение" : "Выполняется" : "Завершено";
    const events = monitor.events.filter(e => ansibleFilter === "all" || ansibleFilter === "errors" && ["fatal", "failed", "unreachable"].includes(e.kind) || ansibleFilter === "changes" && e.kind === "changed");
    monitorEl.innerHTML = `<form class="ansible-run"><input aria-label="Команда Ansible" value="${esc(ansibleCommand)}" spellcheck="false"><button type="submit">Запустить в терминале</button><select aria-label="Фильтр событий"><option value="all">Все события</option><option value="errors" ${ansibleFilter === "errors" ? "selected" : ""}>Ошибки</option><option value="changes" ${ansibleFilter === "changes" ? "selected" : ""}>Изменения</option></select></form><div class="ansible-summary"><b>${esc(t(status))}</b><span>${monitor.started ? elapsed(Date.now() - monitor.started) : ""}</span><span>OK ${counts.ok ?? 0} · ${t("Изменено")} ${counts.changed ?? 0} · ${t("Ошибки")} ${(counts.fatal ?? 0) + (counts.failed ?? 0) + (counts.unreachable ?? 0)}</span>${monitor.running ? `<span>${t("Последний вывод")} ${elapsed(idle)} ${t("назад")}</span>` : ""}</div><div class="ansible-events">${events.slice(-150).map(e => `<div class="ansible-event ansible-${esc(e.kind)}"><span>${new Date(e.at).toLocaleTimeString()}</span><b>${esc(e.kind)}</b><span>${esc(e.host || e.detail)}</span>${e.host && e.detail ? `<small title="${esc(e.detail)}">${esc(e.detail)}</small>` : ""}</div>`).join("")}</div>`;
  }
  monitorEl.addEventListener("input", e => {
    if ((e.target as HTMLElement).matches(".ansible-run input")) ansibleCommand = (e.target as HTMLInputElement).value;
  });
  monitorEl.addEventListener("change", e => {
    if ((e.target as HTMLElement).matches(".ansible-run select")) { ansibleFilter = (e.target as HTMLSelectElement).value; renderAnsible(); }
  });
  monitorEl.addEventListener("submit", e => {
    e.preventDefault();
    (monitorEl.querySelector(".ansible-run input") as HTMLInputElement | null)?.blur();
    const command = ansibleCommand.trim();
    if (con?.blocks.running) { toast("Дождитесь завершения команды в терминале", "err"); return; }
    if (!con || !monitors.get(con.id)?.start(command)) { toast("Введите команду ansible или ansible-playbook", "err"); return; }
    con.send("\x1b[200~" + command + "\x1b[201~\r");
    renderAnsible();
  });
  const monitorTimer = window.setInterval(renderAnsible, 1000);
  $(`[data-a=ansible]`).addEventListener("click", () => {
    monitorVisible = !monitorVisible;
    if (monitorVisible) toggleConsole(true);
    $(`[data-a=ansible]`).classList.toggle("on", monitorVisible);
    renderAnsible();
    monitorEl.hidden = !monitorVisible || !con;
  });
  splitter($("[data-split=side]"), $(".code-side"), "width", "opsdeck.code.sideW", 1, 160, () => root.clientWidth * 0.45);
  splitter($("[data-split=git]"), gitPanel, "width", "opsdeck.code.gitW", -1, 220, () => root.clientWidth * 0.5);
  splitter($(".code-hsplit"), consoleEl, "height", "opsdeck.code.consoleH", -1, 80, () => root.clientHeight - 160);

  // ----- mini console in the project folder -----
  let con: PtyTerminal | null = null;

  const consoles: { terminal: PtyTerminal; host: HTMLElement; cwd: string }[] = [];
  let consoleIndex = 0;
  function selectConsole(index: number) {
    const session = consoles[index];
    if (!session) return;
    consoleIndex = index;
    con = session.terminal;
    consoles.forEach((s, i) => { s.host.hidden = i !== index; });
    $<HTMLSelectElement>(".cc-select").value = String(index);
    $(".cc-cwd").textContent = session.cwd;
    renderAnsible();
    requestAnimationFrame(() => { if (!gone && !root.hidden && !consoleEl.hidden) { con?.resize(); con?.term.focus(); } });
  }
  function startConsole() {
    const hostEl = document.createElement("div");
    hostEl.className = "cc-session";
    $(".cc-host").appendChild(hostEl);
    const c = new PtyTerminal(hostEl, { cwd: project || undefined });
    const session = { terminal: c, host: hostEl, cwd: project || "~" };
    const old = consoles[consoleIndex];
    if (old) { old.terminal.onExit = undefined; old.terminal.dispose(); old.host.remove(); }
    consoles[consoleIndex] = session;
    attachPathLinks(c);
    const monitor = new AnsibleMonitor();
    monitors.set(c.id, monitor);
    c.blocks.onSubmit = () => queueMicrotask(() => {
      if (monitor.start(c.blocks.running ?? "")) { monitorVisible = true; renderAnsible(); }
    });
    c.onOutput = data => { monitor.feed(data); renderAnsible(); };
    c.blocks.finished.push(b => { monitor.finish(b.exit); renderAnsible(); });
    c.onExit = () => { monitor.finish(); monitors.delete(c.id); closeConsole(c); };
    selectConsole(consoleIndex);
  }
  function closeConsole(terminal: PtyTerminal | null) {
    const index = consoles.findIndex(s => s.terminal === terminal);
    if (gone || index < 0) return;
    const [closed] = consoles.splice(index, 1);
    monitors.delete(closed.terminal.id);
    closed.terminal.onExit = undefined;
    closed.terminal.dispose();
    closed.host.remove();
    const select = $<HTMLSelectElement>(".cc-select");
    if (select.options.length > 1) select.lastElementChild?.remove();
    if (!consoles.length) {
      con = null;
      consoleIndex = 0;
      toggleConsole(false);
    } else {
      selectConsole(Math.max(0, consoles.findIndex(s => s.terminal === con)));
    }
  }
  $("[data-a=cc-close]").onclick = () => closeConsole(con);
  function addConsole() {
    if (!con) toggleConsole(true);
    if (consoles.length >= 2) { toggleConsole(true); selectConsole(1 - consoleIndex); return; }
    consoleIndex = consoles.length;
    const option = document.createElement("option");
    option.value = String(consoleIndex); option.textContent = `Терминал ${consoleIndex + 1}`;
    $(".cc-select").appendChild(option);
    startConsole();
    toggleConsole(true);
  }
  $("[data-a=cc-add]").onclick = addConsole;
  $<HTMLSelectElement>(".cc-select").onchange = (e) => selectConsole(Number((e.target as HTMLSelectElement).value));
  /** The console goes to the folder of a newly opened project: typed `cd` for an idle shell, a fresh shell otherwise. */
  function followConsole() {
    if (!con) return; // not started yet: it will start in the project folder
    if (!con.launched) { startConsole(); return; }
    const line = cdCommand(con.launched, project);
    if (line === null) return toast("Консоль в WSL: перейдите в папку проекта вручную", "err");
    if (con.blocks.running) return toast(`В консоли идёт «${con.blocks.running}» — папку не меняю, чтобы не набрать cd в программу`, "err");
    con.send(line + "\r");
    consoles[consoleIndex].cwd = project;
    $(".cc-cwd").textContent = project;
  }
  function toggleConsole(show?: boolean) {
    const vis = show ?? consoleEl.hidden;
    consoleEl.hidden = $(".code-hsplit").hidden = !vis;
    $("[data-a=console]").classList.toggle("on", vis);
    ls.set("opsdeck.code.console", vis ? "1" : "0");
    if (vis) {
      if (!con) startConsole();
      requestAnimationFrame(() => { if (!gone) { view.requestMeasure(); con?.resize(); con?.term.focus(); } });
    } else {
      requestAnimationFrame(() => { if (!gone && !root.hidden) { view.requestMeasure(); view.focus(); } });
    }
  }
  root.querySelectorAll<HTMLElement>("[data-a=console]").forEach((b) => (b.onclick = () => toggleConsole()));
  function toggleTree() {
    const side = $(".code-side");
    side.hidden = !side.hidden;
    $("[data-split=side]").hidden = side.hidden;
    groups.forEach(g => g.view.requestMeasure());
  }
  $("[data-a=tree-toggle]").onclick = toggleTree;
  $("[data-a=cc-restart]").onclick = () => { startConsole(); con!.term.focus(); };
  $("[data-a=cc-tab]").onclick = () => window.dispatchEvent(new CustomEvent("open-terminal", { detail: { cwd: project || undefined } }));
  life.on<KeyboardEvent>(window, "keydown", (e) => {
    if (root.hidden || document.querySelector("dialog[open], .palette-backdrop") || !(e.ctrlKey || e.metaKey)) return;
    const target = e.target as HTMLElement;
    if (target.closest(".code-console")) return;
    let handled = true;
    if (e.code === "KeyP" && !e.shiftKey && !e.altKey) {
      if (project) quickOpen(project, (path) => { void openFile(path); });
      else $("[data-a=open]").click();
    } else if (e.code === "KeyG" && !e.shiftKey && !e.altKey && active) {
      const tab = active;
      void ask("Перейти к строке", "Номер строки", { input: "1", ok: "Перейти" }).then((value) => {
        if (value === null || !/^\d+$/.test(value)) return;
        activate(tab);
        const line = view.state.doc.line(Math.max(1, Math.min(Number(value), view.state.doc.lines)));
        view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: "center" }) });
      });
    } else if (e.code === "Backslash" && !e.altKey) splitEditor();
    else if ((e.code === "Digit1" || e.code === "Digit2") && !e.altKey) {
      const index = e.code === "Digit1" ? 0 : 1;
      if (index === 1 && groups.length === 1) splitEditor();
      else { focusGroup(index); view.focus(); }
    } else if (e.code === "Tab" && !e.altKey) {
      const available = tabs.filter((t) => t.group === currentGroup);
      const index = active ? available.indexOf(active) : -1;
      if (available.length) activate(available[(index + (e.shiftKey ? -1 : 1) + available.length) % available.length]);
    } else if (e.code === "KeyB" && !e.shiftKey && !e.altKey) {
      toggleTree();
    } else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  }, { capture: true });
  // Ctrl+W closes the open file, not the application window (#79)
  life.on<KeyboardEvent>(window, "keydown", (e) => {
    if (root.hidden || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.code !== "KeyW") return;
    if ((e.target as HTMLElement).closest(".code-console, dialog")) return;
    e.preventDefault();
    if (!pipeEl.hidden) closePipeline();
    else if (active) closeTab(active);
  }, { capture: true });

  // Ctrl+F / Ctrl+H with the focus outside the editor (the tree, an empty tab bar): search in the open file.
  // Ctrl+S saves there too: the click on a file keeps the focus in the tree on purpose (Del deletes it).
  life.on<KeyboardEvent>(window, "keydown", (e) => {
    if (root.hidden || !active || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (e.code !== "KeyF" && e.code !== "KeyH" && e.code !== "KeyS") return;
    const t = e.target as HTMLElement;
    if (view.dom.contains(t) || t.closest("input, textarea, select, .code-console, dialog")) return;
    e.preventDefault();
    if (e.code === "KeyS") void save();
    else openFind(view, e.code === "KeyH");
  });
  // Ctrl+` (the key left of 1 on any layout) toggles the console while the IDE is shown
  life.on<KeyboardEvent>(window, "keydown", (e) => {
    if (root.hidden || !e.ctrlKey || e.code !== "Backquote") return;
    e.preventDefault();
    if (e.shiftKey) addConsole(); else toggleConsole();
  }, { capture: true });

  const toggleGit = (show?: boolean) => {
    gitPanel.hidden = !(show ?? gitPanel.hidden);
    $("[data-split=git]").hidden = gitPanel.hidden;
    ls.set("opsdeck.code.git", gitPanel.hidden ? "0" : "1");
    $("[data-a=git-toggle]").classList.toggle("on", !gitPanel.hidden);
    if (!gitPanel.hidden) refreshGit(false).then(drawGit);
  };
  $("[data-a=git-toggle]").onclick = () => toggleGit();
  $("[data-a=git-refresh]").onclick = () => refreshGit().then(drawGit);

  // ----- wiring -----
  life.on<CustomEvent<{ path: string; line?: number }>>(window, "open-in-code", (e) => {
    if (gone) return;
    const { path, line } = e.detail;
    window.dispatchEvent(new CustomEvent("show-view", { detail: "code" }));
    // a folder becomes the project; a file outside the project opens anyway
    invoke<Entry[]>("fs_list", { path, hidden: false }).then(() => { if (!gone) setProject(path); }, () => { if (!gone) openFile(path, line); });
  });
  life.on<CustomEvent<string>>(window, "view-shown", (e) => {
    if (e.detail !== "code" || gone) return;
    requestAnimationFrame(() => {
      if (gone || root.hidden) return;
      const hasEditor = groups.some(g => g.tab) || groups.length > 1;
      host.hidden = !pipeEl.hidden || !hasEditor;
      empty.hidden = !pipeEl.hidden || hasEditor;
      if (!treeLoading && (!treeEl.childElementCount || (project && !listing.has(project)))) void loadTree();
      groups.forEach(g => g.view.requestMeasure());
      con?.resize();
    });
    // the console was open last time: bring it back on the first visit
    if (!con && consoleEl.hidden && ls.get("opsdeck.code.console") === "1") toggleConsole(true);
    refreshGit();
  });
  // a branch switched or a commit made in a terminal: notice it without the ⟳ button
  let gitStamp = "";
  const gitPoll = setInterval(async () => {
    if (gone || root.hidden || document.hidden || !git.root) return;
    const stamp = await invoke<string>("code_git_stamp", { root: git.root }).catch(() => "");
    if (gone || !stamp || stamp === gitStamp) return;
    const first = !gitStamp;
    gitStamp = stamp;
    if (first) return;
    await refreshGit(false);
    if (gone) return;
    if (!gitPanel.hidden) drawGit();
    if (!$(".cg-branches").hidden) drawBranches();
  }, 2000);
  life.on<BeforeUnloadEvent>(window, "beforeunload", (e) => { if (tabs.some(isDirty)) e.preventDefault(); });
  const unregister = registerProvider(() => [
    ...open.map((p) => ({ group: "IDE", title: `${t("Перейти в проект")}: ${base(p)}`, hint: p, run: () => {
      window.dispatchEvent(new CustomEvent("show-view", { detail: "code" }));
      if (!switching) return setProject(p);
    } })),
    { group: "IDE", title: "Открыть папку проекта", run: () => { window.dispatchEvent(new CustomEvent("show-view", { detail: "code" })); $("[data-a=open]").click(); } },
    { group: "IDE", title: "Консоль в папке проекта: показать/скрыть", hint: "Ctrl+`", run: () => { window.dispatchEvent(new CustomEvent("show-view", { detail: "code" })); toggleConsole(); } },
    { group: "IDE", title: "Git: новая ветка", run: () => { window.dispatchEvent(new CustomEvent("show-view", { detail: "code" })); toggleGit(true); $(".cg-branches").hidden = false; drawBranches(); } },
    { group: "IDE", title: "Открыть в IDE папку терминала", run: () => { window.dispatchEvent(new CustomEvent("show-view", { detail: "code" })); $("[data-a=from-term]").click(); } },
    ...tabs.filter((t) => t.path).map((t) => ({ group: "IDE", title: t.title, hint: t.path!, run: () => { window.dispatchEvent(new CustomEvent("show-view", { detail: "code" })); activate(t); } })),
  ]);

  // read before the first activate(), which rewrites the saved list
  const prevTabs = JSON.parse(ls.get("opsdeck.code.tabs") ?? "[]") as string[];
  const prevActive = ls.get("opsdeck.code.active");
  fillRecent();
  if (project && !open.includes(project)) { open.push(project); ls.set("opsdeck.code.projects", JSON.stringify(open)); }
  drawProjects();
  if (restored) {
    for (const k of restored.tabs) {
      const isDiff = k.readonly && !k.path && (k.id.startsWith("git:") || k.id.startsWith("diff:"));
      const t = addTab(k.id, k.title, k.path, k.text, k.mtime, k.readonly, isDiff ? StreamLanguage.define(diff) : undefined, {
        saved: k.saved, eol: k.eol, preview: k.preview, selection: k.selection,
      });
      markDirty(t);
    }
    activate(tabs.find((t) => t.id === restored.active) ?? tabs[0] ?? null);
    if (ls.get("opsdeck.code.git") === "1") toggleGit(true);
    void loadTree();
  } else {
    activate(null);
    if (ls.get("opsdeck.code.git") === "1") toggleGit(true);
    const revision = projectRevision;
    loadTree().then(async () => {
      if (gone || revision !== projectRevision) return;
      // reopen the files that were open last time
      for (const p of prevTabs) {
        const r = await invoke<{ text: string; mtime: number }>("code_read", { path: p }).catch(() => null);
        if (gone || revision !== projectRevision) return;
        if (r) addTab(p, base(p), p, r.text, r.mtime, false);
      }
      if (!active) activate(tabs.find((t) => t.path === prevActive) ?? tabs[0] ?? null, !root.hidden);
    });
  }

  return () => {
    if (gone) return;
    if (active && groups[currentGroup].tab === active) active.state = view.state;
    const snapTabs: TabKept[] = tabs.map((t) => {
      const st = t === active ? view.state : t.state;
      const sel = st.selection.main;
      return {
        id: t.id, title: t.title, path: t.path, text: st.doc.toString(), saved: t.saved,
        eol: t.eol, mtime: t.mtime, readonly: t.readonly, preview: t.preview,
        selection: { anchor: sel.anchor, head: sel.head },
      };
    });
    keptCode = {
      project, git, open: [...open], expanded: [...expanded], selected: [...selected], selAnchor,
      tabs: snapTabs, active: active?.id ?? null, tfTool,
    };
    gone = true;
    life.dispose();
    clearInterval(gitPoll);
    clearTimeout(findTimer);
    detachZoom();
    unregister();
    clearProjectChat();
    clearInterval(monitorTimer);
    for (const s of consoles) s.terminal.dispose();
    consoles.length = 0;
    con = null;
    pipe?.dispose();
    pipe = null;
    pipeTab = null;
    for (const g of groups) g.view.destroy();
  };
}
