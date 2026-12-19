import { helpBtn } from "./help-btn";
import { icon } from "./icons";
import { sshTarget as parseSshTarget } from "./sshargs";
import { invoke } from "./ipc";
import { listen } from "@tauri-apps/api/event";
import { IDE_STATUS, ptyRecord, TERM_HANDOFF } from "./events";
import { Adopt, PtyTerminal, SpawnOpts, termFontSize, termFontStep } from "./pty";
import { Block, fmtDuration } from "./blocks";
import { pickSshHost } from "./hostpick";
import { targets } from "./monitor";
import { registerProvider } from "./palette";
import { hlPrefs, setHlPrefs } from "./highlight";
import { addSnippet } from "./snippets";
import { attachPathLinks, attachUrlLinks, mountFiles } from "./files";
import { addressable, throughTunnel, type Target } from "./urls";
import { ask, copyText, esc, overlay, toast } from "./ui";
import { t } from "../i18n";
import { isWindows } from "./themes";
import { isMac, macNav } from "./mackeys";
import { AI_PROVIDERS, aiAgent, setAiAgent } from "./ai-agents";
import { LocalChat, type ChatTarget } from "./aichat";
import { isProgramPath, isWsl, shellName, webShareCommand, wslDistro } from "./shellkind";
import { popoutOpen } from "./popout";
import { beyondWindow, popoutView, winLabel } from "./winid";

/** Other modules open a tab via: window.dispatchEvent(new CustomEvent("open-terminal", { detail })) */
export type OpenTerminalDetail = SpawnOpts & { title?: string; keepOpen?: boolean };

/** `spawn`: what runs in the pane (started again on reconnect); `exited`: a kept-open pane whose
 *  process ended; `lastConn`: the last failed connection command typed in a shell (ssh, kubectl exec…) */
type Pane = { pty: PtyTerminal; el: HTMLElement; tab: Tab; keepOpen: boolean; recording?: string; spawn: SpawnOpts; exited?: boolean; lastConn?: string; title?: string; termTitle?: string;
  /** «Открыть папку в web»: адрес сессии, к которому поднят ssh -L — закрывается вместе с панелью */
  shared?: string[] };

/** Commands that connect somewhere: when one fails, «⟳ Повторить» / Ctrl+Shift+R run it again. */
export const CONNECT_CMD = /^\s*(sudo\s+)?(ssh|mosh|telnet|sftp|autossh|kubectl\s+(exec|attach|port-forward|logs\s+-f)|docker\s+(exec|attach)|podman\s+exec|wsl)\b/;
/** `id` — для привязки вкладки чата ИИ к вкладке терминала (#97) */
type Tab = { id: string; btn: HTMLElement; host: HTMLElement; label: HTMLElement; panes: Pane[]; active: Pane | null; dir: "row" | "column" };

/** panes in one tab: two side by side or stacked, three and more form a grid */
const MAX_PANES = 6;

function load(key: string, fallback: string) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function save(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* ignore */ }
}

/** Small API for the command palette and other modules. */
export const terminalApi = {
  active: null as PtyTerminal | null,
  paste(text: string) {
    const t = terminalApi.active;
    if (!t) return;
    window.dispatchEvent(new CustomEvent("show-view", { detail: "terminal" }));
    t.term.paste(text);
    t.term.focus();
  },
  history(): Block[] {
    return [...(terminalApi.active?.blocks.blocks ?? [])].reverse();
  },
};

export function mountTerminal(root: HTMLElement) {
  root.classList.add("terminal-view");
  root.innerHTML = `
    <aside class="files-panel" hidden></aside>
    <div class="term-main">
      <div class="tabbar">
        <button class="icon" data-act="files" title="Файлы: дерево текущей папки, открыть в IDE (Ctrl+Shift+B)">${icon("folder", 16)}</button>
        <button class="icon" data-act="web-share" title="Открыть папку в web: раздать текущую папку сессии по http (python3 -m http.server) и открыть в браузере">${icon("web", 16)}</button>
        <div class="tabs"></div>
        <button class="icon" data-act="new" title="Новая вкладка (Ctrl+Shift+T)">${icon("plus", 16)}</button>
        <button class="icon wsl-btn" data-act="wsl" title="Новая вкладка WSL: выбрать дистрибутив" hidden>WSL</button>
        <button class="icon" data-act="split-r" title="Разделить вправо (Ctrl+Shift+D)">${icon("splitH", 16)}</button>
        <button class="icon" data-act="split-d" title="Разделить вниз (Ctrl+Shift+E)">${icon("splitV", 16)}</button>
        <button class="icon" data-act="split-host" title="Новая панель с SSH-хостом: рядом с текущими, до 6 в одной вкладке. Вкладку можно и перетащить на область терминала — она встанет панелью">${icon("server", 16)}</button>
        <button class="icon rec-btn" data-act="rec" title="Записывать эту панель в файл (вкл/выкл)">${icon("record", 16)}</button>
        <button class="icon" data-act="records" title="Открыть папку с записями сессий">${icon("folderOpen", 16)}</button>
        <button class="icon popout-btn" data-act="popout" title="Вынести терминал в отдельное окно: его вкладки и панели останутся здесь, в новом окне откроется свой терминал">${icon("externalLink", 16)}</button>
        <span class="font-ctl" title="Размер шрифта терминала: Ctrl+= / Ctrl+- / Ctrl+0, или Ctrl+колесо">
          <button class="icon" data-act="font-down">A−</button><span class="font-size"></span><button class="icon" data-act="font-up">A+</button>
        </span>
        <span class="spacer"></span>
        <span class="ide-status" title="Claude Code IDE-мост"></span>
        ${helpBtn("terminal")}
        <button class="ghost" data-act="ask-ai" title="Локальный ИИ: опишите словами, что сделать, — получите команду (Ctrl+Shift+K)">${icon("sparkles", 16)}<span class="lbl"> ИИ</span></button>
        <button class="ghost" data-act="palette" title="Палитра команд (Ctrl+Shift+P)">${icon("command", 16)}<span class="lbl"> Команды</span></button>
        <button class="ghost" data-act="send" title="Отправить выделение в AI (Ctrl+Shift+A)">⇢<span class="lbl"> в AI</span></button>
        <button class="ghost" data-act="ai" title="Показать/скрыть AI-панель (Ctrl+Shift+I)">AI ▸</button>
      </div>
      <div class="term-hosts"></div>
      <div class="ai-ask" hidden>
        <div class="aa-row"><span class="aa-icon">${icon("sparkles", 16)}</span><input class="aa-in" placeholder="Что сделать? Например: перезапусти деплоймент api в stage — Enter" spellcheck="false" autocomplete="off" />
          <button class="icon" data-aa="close" title="Закрыть (Esc)">${icon("close", 16)}</button></div>
        <div class="aa-out" hidden>
          <pre class="aa-cmd"></pre>
          <div class="aa-acts"><button class="primary" data-aa="paste" title="Вставить в терминал, не выполняя (Enter)">Вставить</button>
            <button data-aa="run" title="Вставить и выполнить (Ctrl+Enter)">Выполнить</button>
            <button class="ghost" data-aa="again" title="Спросить ещё раз">${icon("refresh", 16)}</button>
            <span class="aa-meta muted"></span></div>
        </div>
      </div>
      <div class="sysbar" title="Ресурсы машины, на которой вы работаете: этой или удалённой в активной SSH-вкладке"></div>
    </div>
    <div class="splitter" hidden></div>
    <aside class="ai-panel" hidden>
      <div class="tabbar">
        <select class="ai-provider" title="Открыть агента: уже открытый просто получит фокус, новый добавится рядом"></select>
        <span class="spacer"></span>
        <button class="icon" data-act="ai-restart" title="Перезапустить выбранного агента">${icon("refresh", 16)}</button>
      </div>
      <div class="ai-host"></div>
    </aside>`;

  const $ = <T extends HTMLElement = HTMLElement>(s: string) => root.querySelector<T>(s)!;
  const tabsEl = $(".tabs"), hostsEl = $(".term-hosts"), aiPanel = $(".ai-panel"), aiHost = $(".ai-host");
  // narrow tab bar (AI panel open, small window): collapse labels, then hide secondary buttons
  {
    const bar = $(".term-main > .tabbar");
    new ResizeObserver(() => {
      const w = bar.clientWidth;
      if (!w) return;
      bar.classList.toggle("w1", w < 1150);
      bar.classList.toggle("w2", w < 800);
      bar.classList.toggle("w3", w < 580);
    }).observe(bar);
  }
  // tabs that don't fit scroll horizontally with a plain wheel (the scrollbar itself is hidden)
  tabsEl.addEventListener("wheel", (e) => {
    if (tabsEl.scrollWidth <= tabsEl.clientWidth) return;
    e.preventDefault();
    tabsEl.scrollLeft += Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  }, { passive: false });
  const splitter = $(".splitter"), providerSel = $<HTMLSelectElement>(".ai-provider");

  const tabs: Tab[] = [];
  let tabSeq = 0;
  // AI-панель: объявлено здесь, потому что вкладку из другого окна принимают ещё при монтировании
  const slots: AiSlot[] = [];
  let current: AiSlot | null = null;
  const MAX_AI = 3;

  /** Открытые чаты локального ИИ: им сообщается, какая вкладка терминала открыта или закрыта (#97). */
  const chats = () => slots.map((s) => s.pane).filter((p): p is LocalChat => p instanceof LocalChat);
  const tabTitle = (x: Tab) => x.label.textContent || "shell";
  /** Панель, про которую спрашивает вкладка чата: активная панель привязанной вкладки, иначе текущая. */
  const paneFor = (target?: ChatTarget): Pane | null => {
    const bound = target?.tab ? tabs.find((x) => x.id === target.tab) : undefined;
    return bound ? bound.active ?? bound.panes[0] ?? null : activePane();
  };
  let activeTab: Tab | null = null;
  /**
   * Вкладка, которую окно открыло себе само при запуске, пока в неё ничего не набрали. Когда окно
   * открывают ради перенесённой вкладки, эта пустая уступает ей место: иначе в новом окне их две,
   * и первая никому не нужна (из отчёта).
   */
  let startupTab: Tab | null = null;
  const filesPanel = $(".files-panel");
  /** what the AI panel holds: an agent's CLI in a terminal, or the local AI chat */
  type AiPane = { dispose(): void; resize(): void; paste(text: string): void; focus(): void };

  for (const name of Object.keys(AI_PROVIDERS)) providerSel.add(new Option(name, name));
  providerSel.value = aiAgent();
  // the default agent changed in Settings or the palette: a running panel switches to it
  window.addEventListener("ai-agent", () => {
    if (providerSel.value === aiAgent()) return;
    providerSel.value = aiAgent();
    // the panel is open: bring that agent up, keeping the others and their conversations
    if (slots.length) openAgent(providerSel.value);
  });

  const activePane = () => activeTab?.active ?? null;
  // a WSL pane reports Linux paths: they are no use as a Windows working folder
  const cwd = () => { const p = activePane()?.pty; return p && !isWsl(p.launched) ? p.blocks.cwd || undefined : undefined; };

  // ----- session recording -----

  function syncRec() {
    const p = activePane();
    const btn = $("[data-act=rec]");
    btn.classList.toggle("on", !!p?.recording);
    btn.title = p?.recording ? `Идёт запись в ${p.recording} — нажмите, чтобы остановить` : "Записывать эту панель в файл (вкл/выкл)";
    for (const t of tabs) t.btn.classList.toggle("rec", t.panes.some((x) => x.recording));
  }

  async function toggleRec() {
    const p = activePane();
    if (!p) return;
    try {
      if (p.recording) {
        const path = await invoke<string | null>("pty_record_stop", { id: p.pty.id });
        p.recording = undefined;
        if (path) toast(`Запись сохранена: ${path}`);
      } else {
        p.recording = await invoke<string>("pty_record_start", { id: p.pty.id, title: p.tab.label.textContent || "terminal" });
        toast(`Запись идёт: ${p.recording}`);
      }
    } catch (e) { toast(String(e), "err"); }
    syncRec();
  }

  function focusPane(p: Pane) {
    p.tab.active = p;
    p.tab.panes.forEach((x) => x.el.classList.toggle("focused", x === p && p.tab.panes.length > 1));
    terminalApi.active = p.pty;
    syncRec();
  }

  function activate(t: Tab) {
    activeTab = t;
    chats().forEach((c) => c.terminalTabShown(t.id));
    for (const x of tabs) {
      x.host.hidden = x !== t;
      x.btn.classList.toggle("active", x === t);
    }
    t.btn.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (t.active) focusPane(t.active);
    requestAnimationFrame(() => { t.panes.forEach((p) => p.pty.resize()); t.active?.pty.term.focus(); });
  }

  // ----- panes -----

  function addPane(tab: Tab, opts: OpenTerminalDetail = {}, adopt?: Adopt) {
    const { title, keepOpen, ...spawn } = opts;
    const el = document.createElement("div");
    el.className = "pane";
    el.innerHTML = `<div class="pane-head"><span class="pane-title"></span>
        <button class="icon" data-ph="out" title="Вынести в отдельную вкладку">${icon("externalLink", 12)}</button>
        <button class="icon" data-ph="x" title="Закрыть панель (Ctrl+Shift+W)">${icon("close", 12)}</button></div>
      <div class="pane-term"></div>
      <div class="blk-bar" hidden>
        <span class="blk-status"></span>
        <button data-b="cmd" title="Скопировать команду">⧉ команда</button>
        <button data-b="out" title="Скопировать вывод">⧉ вывод</button>
        <button data-b="save" title="Сохранить команду как сниппет">★</button>
        <button data-b="ai" title="Отправить команду и вывод в AI">⇢ AI</button>
      </div>
      <div class="fail-chip" hidden><span class="fail-text"></span>
        <button data-f="retry" class="primary" hidden title="Ctrl+Shift+R">⟳ Повторить</button>
        <button data-f="ai" class="ghost" title="Отправить команду и вывод в AI">⇢ AI</button><button data-f="x" class="icon" title="Скрыть (или просто продолжайте печатать)">${icon("close", 14)}</button></div>
      <div class="reconnect-bar" hidden><span class="reconnect-text">Соединение закрыто</span>
        <button data-rc="go" class="primary" title="Enter или Ctrl+Shift+R">⟳ Переподключить</button>
        <button data-rc="close" class="ghost" title="Ctrl+Shift+W">Закрыть</button></div>`;
    tab.host.appendChild(el);

    const pane: Pane = { pty: null as unknown as PtyTerminal, el, tab, keepOpen: !!keepOpen, spawn, title };
    tab.panes.push(pane);
    if (title) tab.label.textContent = title;
    paneTitle(pane);
    el.querySelector<HTMLElement>(".pane-head")!.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-ph]")?.dataset.ph;
      if (a === "x") closePane(pane);
      else if (a === "out") detachPane(pane);
      else focusPane(pane);
    });
    layoutTab(tab);
    mountPty(pane, adopt);
    wireBlocks(pane);
    el.querySelector<HTMLElement>(".reconnect-bar")!.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>("[data-rc]")?.dataset.rc;
      if (a === "go") reconnect(pane);
      if (a === "close") closePane(pane);
    });
    // Enter in a pane whose connection closed: connect again
    el.addEventListener("keydown", (e) => {
      if (pane.exited && e.key === "Enter" && !e.ctrlKey && !e.altKey && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); reconnect(pane); }
    }, true);
    focusPane(pane);
    requestAnimationFrame(() => { tab.panes.forEach((p) => p.pty.resize()); pane.pty.term.focus(); });
    return pane;
  }

  /** (Re)starts the pane's process in its terminal area; `adopt` — сессия, пришедшая из другого окна. */
  function mountPty(pane: Pane, adopt?: Adopt) {
    const area = pane.el.querySelector<HTMLElement>(".pane-term")!;
    area.innerHTML = "";
    const pty = new PtyTerminal(area, pane.spawn, adopt);
    pane.pty = pty;
    pane.exited = false;
    attachPathLinks(pty);
    attachUrlLinks(pty, (target) => openFromOutput(pane, target));
    pty.term.onData(() => { if (startupTab === pane.tab) startupTab = null; });
    // a plain tab learns its program (the shell from Settings) only when pty_spawn answers, and ConPTY's
    // first title, the program's path, may come before that: such a title waits until it can be checked
    const setTitle = (t: string) => {
      if (!t || isProgramPath(t, pane.spawn.program ?? pty.launched?.program)) return;
      pane.termTitle = t;
      paneTitle(pane);
      if (pane.tab.active === pane) pane.tab.label.textContent = t;
    };
    let early: string | undefined;
    pty.term.onTitleChange((t) => { if (pane.spawn.program || pty.launched) setTitle(t); else early = t; });
    pty.started.then(() => { if (early !== undefined) setTitle(early); });
    pty.term.textarea?.addEventListener("focus", () => focusPane(pane));
    // a connection tab stays open when it ends: the reason is on screen, and it can be reconnected
    pty.onExit = () => {
      if (!pane.keepOpen) return closePane(pane);
      pane.exited = true;
      const bar = pane.el.querySelector<HTMLElement>(".reconnect-bar")!;
      bar.querySelector(".reconnect-text")!.textContent = pane.spawn.program ? `${t("Соединение закрыто")}: ${[pane.spawn.program, ...(pane.spawn.args ?? [])].join(" ").slice(0, 80)}` : t("Сессия завершена");
      bar.hidden = false;
    };
    pty.listen<string>(ptyRecord(pty.id), (e) => {
      if (!pane.recording) return;
      pane.recording = undefined;
      toast(`Сессия завершилась, запись сохранена: ${e.payload}`);
      syncRec();
    });
    wireFailChip(pane);
  }

  function reconnect(pane: Pane) {
    pane.el.querySelector<HTMLElement>(".reconnect-bar")!.hidden = true;
    pane.el.querySelector<HTMLElement>(".fail-chip")!.hidden = true;
    disposePane(pane);
    syncRec();
    mountPty(pane);
    requestAnimationFrame(() => { pane.pty.resize(); pane.pty.term.focus(); });
  }

  /** Ctrl+Shift+R: a closed connection tab reconnects; in a shell, the failed ssh/kubectl exec runs again. */
  function retry(pane: Pane) {
    if (pane.exited) return reconnect(pane);
    if (!pane.lastConn) return toast(t("Нечего переподключать: нет оборвавшегося соединения"));
    pane.el.querySelector<HTMLElement>(".fail-chip")!.hidden = true;
    pane.pty.send(pane.lastConn + "\r");
    pane.pty.term.focus();
  }

  /** A recording pane saves its file here: once disposed, its terminal no longer hears «pty-record» from the backend. */
  function disposePane(p: Pane) {
    if (p.shared) invoke("web_share_close", { dest: p.shared }).catch(() => {});
    if (p.recording) {
      p.recording = undefined;
      invoke<string | null>("pty_record_stop", { id: p.pty.id })
        .then((path) => { if (path) toast(`Запись сохранена: ${path}`); })
        .catch((e) => toast(String(e), "err"));
    }
    p.pty.dispose();
  }

  function closePane(p: Pane) {
    const tab = p.tab;
    const i = tab.panes.indexOf(p);
    if (i < 0) return;
    tab.panes.splice(i, 1);
    disposePane(p);
    p.el.remove();
    if (!tab.panes.length) return closeTab(tab);
    layoutTab(tab);
    focusPane(tab.panes[Math.max(0, i - 1)]);
    requestAnimationFrame(() => { tab.panes.forEach((x) => x.pty.resize()); tab.active?.pty.term.focus(); });
  }

  /** Two panes sit in a row or a column, three and more in a grid (two columns up to four panes, three after). */
  function layoutTab(tab: Tab) {
    const n = tab.panes.length;
    const grid = n >= 3;
    const cols = n <= 4 ? 2 : 3;
    tab.host.classList.toggle("grid", grid);
    tab.host.classList.toggle("multi", n > 1);
    tab.host.style.flexDirection = tab.dir;
    tab.host.style.setProperty("--cols", String(cols));
    tab.panes.forEach((p, i) => {
      // the last pane takes the free cells of the last row
      const span = grid && i === n - 1 ? cols - ((n - 1) % cols) : 1;
      p.el.style.gridColumn = span > 1 ? `span ${span}` : "";
    });
  }

  /** Shown in the header of a pane (when the tab has several): the host's name, else what the terminal says. */
  function paneTitle(p: Pane) {
    p.el.querySelector<HTMLElement>(".pane-title")!.textContent = p.title || p.termTitle || "shell";
  }

  function split(dir: "row" | "column", opts?: OpenTerminalDetail) {
    const tab = activeTab;
    if (!tab) return;
    if (tab.panes.length >= MAX_PANES) return toast(`Не больше ${MAX_PANES} панелей во вкладке`, "err");
    if (tab.panes.length < 2) tab.dir = dir;
    // like Windows Terminal: a WSL pane splits into the same distribution, others into a local shell
    const l = tab.active?.pty.launched ?? null;
    addPane(tab, opts ?? (l && isWsl(l) ? { program: l.program, args: l.args } : { cwd: cwd() }));
  }

  /** A new pane that runs ssh to a host chosen in a dialog. */
  async function splitHost() {
    if (activeTab && activeTab.panes.length >= MAX_PANES) return toast(`Не больше ${MAX_PANES} панелей во вкладке`, "err");
    const host = await pickSshHost();
    if (!host) return;
    try {
      const spec = await invoke<{ program: string; args: string[]; password_copied: boolean }>("ssh_connect", {
        id: host.key.startsWith("id:") ? host.key.slice(3) : null,
        alias: host.key.startsWith("alias:") ? host.key.slice(6) : null,
      });
      split("row", { title: `ssh ${host.name}`, program: spec.program, args: spec.args, keepOpen: true });
      if (spec.password_copied) toast("Пароль в буфере на 30 с — вставьте Ctrl+Shift+V");
    } catch (e) { toast(String(e), "err"); }
  }

  /** The panes of tab `src` join tab `dst`: left/top before its panes, otherwise after. The sessions go on running. */
  function movePanes(src: Tab, dst: Tab, where: "left" | "right" | "top" | "bottom" | "end") {
    if (src === dst || !tabs.includes(src) || !tabs.includes(dst)) return;
    if (src.panes.length + dst.panes.length > MAX_PANES) return toast(`Не больше ${MAX_PANES} панелей во вкладке`, "err");
    const moved = src.panes.splice(0);
    if (dst.panes.length < 2) dst.dir = where === "top" || where === "bottom" ? "column" : "row";
    dst.panes = where === "left" || where === "top" ? [...moved, ...dst.panes] : [...dst.panes, ...moved];
    moved.forEach((p) => (p.tab = dst));
    dst.panes.forEach((p) => dst.host.appendChild(p.el));
    tabs.splice(tabs.indexOf(src), 1);
    chats().forEach((c) => c.terminalTabGone(src.id, { id: dst.id, title: tabTitle(dst) }));
    src.btn.remove();
    src.host.remove();
    layoutTab(dst);
    activate(dst);
    focusPane(moved[0]);
    requestAnimationFrame(() => { dst.panes.forEach((p) => p.pty.resize()); moved[0].pty.term.focus(); });
  }

  /** A pane of a tab with several goes to a tab of its own. */
  function detachPane(p: Pane) {
    const src = p.tab;
    if (src.panes.length < 2) return;
    src.panes.splice(src.panes.indexOf(p), 1);
    src.active = src.panes[0];
    layoutTab(src);
    const t = createTab(p.title || p.termTitle || "shell");
    t.panes.push(p);
    p.tab = t;
    t.host.appendChild(p.el);
    layoutTab(t);
    activate(t);
    focusPane(p);
    requestAnimationFrame(() => { src.panes.forEach((x) => x.pty.resize()); p.pty.resize(); p.pty.term.focus(); });
  }

  // a tab dragged by the mouse onto the terminal area becomes a pane there (Termius-style): the edges split, the middle appends
  let justDragged = false;
  function startTabDrag(e: PointerEvent, tab: Tab) {
    if (e.button !== 0 || (e.target as HTMLElement).closest(".x")) return;
    const sx = e.clientX, sy = e.clientY;
    let ghost: HTMLElement | null = null, zoneEl: HTMLElement | null = null;
    let zone: "left" | "right" | "top" | "bottom" | "end" | null = null;
    const target = () => (activeTab && activeTab !== tab ? activeTab : null);
    // захват указателя: иначе, как только курсор уходит за край окна, события перестают приходить
    // и «утащить вкладку наружу» не отличить от «отпустил у самого края»
    try { tab.btn.setPointerCapture(e.pointerId); } catch { /* мышь уже отпущена */ }
    let outside = false;
    const move = (ev: PointerEvent) => {
      if (!ghost) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 8) return;
        document.body.style.userSelect = "none"; // no text selection while the tab is dragged
        ghost = document.createElement("div");
        ghost.className = "tab-ghost";
        ghost.textContent = tab.label.textContent;
        document.body.appendChild(ghost);
        zoneEl = document.createElement("div");
        zoneEl.className = "drop-zone";
        zoneEl.hidden = true;
        hostsEl.appendChild(zoneEl);
      }
      ghost.style.left = `${ev.clientX + 12}px`;
      ghost.style.top = `${ev.clientY + 8}px`;
      outside = beyondWindow(ev.clientX, ev.clientY, window.innerWidth, window.innerHeight);
      ghost.classList.toggle("out", outside);
      if (outside) { zone = null; zoneEl!.hidden = true; return; }
      const r = hostsEl.getBoundingClientRect();
      const inside = target() && ev.clientX >= r.left && ev.clientX <= r.right && ev.clientY >= r.top && ev.clientY <= r.bottom;
      if (!inside) { zone = null; zoneEl!.hidden = true; return; }
      const fx = (ev.clientX - r.left) / r.width, fy = (ev.clientY - r.top) / r.height;
      zone = fx < 0.3 ? "left" : fx > 0.7 ? "right" : fy < 0.3 ? "top" : fy > 0.7 ? "bottom" : "end";
      const box = { left: [0, 0, 50, 100], right: [50, 0, 50, 100], top: [0, 0, 100, 50], bottom: [0, 50, 100, 50], end: [10, 10, 80, 80] }[zone];
      zoneEl!.style.cssText = `left:${box[0]}%;top:${box[1]}%;width:${box[2]}%;height:${box[3]}%`;
      zoneEl!.dataset.zone = zone;
      zoneEl!.hidden = false;
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
      const dst = target();
      document.body.style.userSelect = "";
      ghost?.remove();
      zoneEl?.remove();
      if (ghost) {
        // the click that ends a drag must not switch to the dragged tab
        justDragged = true;
        setTimeout(() => (justDragged = false), 0);
        // вытащили за край приложения — вкладка уезжает в соседнее окно вместе с сессией
        if (outside) moveTabToWindow(tab);
        else if (zone && dst) movePanes(tab, dst, zone);
      }
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
  }

  function cyclePane(step: 1 | -1) {
    const tab = activeTab;
    if (!tab?.active || tab.panes.length < 2) return;
    const i = (tab.panes.indexOf(tab.active) + step + tab.panes.length) % tab.panes.length;
    focusPane(tab.panes[i]);
    tab.panes[i].pty.term.focus();
  }

  /** Правый клик по вкладке: перенос в соседнее окно (и подсказка, что сессия не перезапустится). */
  function tabMenu(tab: Tab, x: number, y: number) {
    document.querySelector(".tab-menu")?.remove();
    const back = otherWindow() === "main";
    const menu = document.createElement("div");
    menu.className = "web-pick-menu tab-menu";
    menu.innerHTML = `<button class="ghost" data-a="move" title="Процесс не перезапускается: переезжает только окно, в котором он нарисован">
      ${icon("externalLink", 14)} ${back ? "Вернуть в главное окно" : "Вынести в отдельное окно"}</button>`;
    menu.style.left = `${Math.min(x, window.innerWidth - 240)}px`;
    menu.style.top = `${y + 4}px`;
    overlay(true);
    document.body.appendChild(menu);
    const close = (e?: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e && e.type === "pointerdown" && menu.contains(e.target as Node)) return;
      menu.remove();
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", close, true);
      overlay(false);
    };
    menu.addEventListener("click", () => { close(); moveTabToWindow(tab); });
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", close, true);
  }

  // ----- перенос вкладки в другое окно -----

  /** Что уезжает вместе с панелью: сессия, снятый экран и всё, чем панель была. */
  type MovedPane = Adopt & { spawn: SpawnOpts; title?: string; termTitle?: string; keepOpen: boolean; recording?: string; lastConn?: string; shared?: string[] };
  type MovedTab = { title: string; dir: "row" | "column"; panes: MovedPane[] };

  /** Куда уезжает вкладка: из главного окна — в вынесенное, из вынесенного — обратно. */
  const otherWindow = () => (popoutView() === "terminal" ? "main" : "pop-terminal");

  /**
   * Отдать вкладку другому окну. Оболочки не перезапускаются: процессы те же, меняется только
   * окно, которое их рисует, — поэтому `cd`, переменные и запущенный ssh остаются как были.
   */
  async function moveTabToWindow(tab: Tab) {
    const to = otherWindow();
    const payload: MovedTab = {
      title: tab.label.textContent ?? "shell",
      dir: tab.dir,
      panes: tab.panes.map((p) => ({
        id: p.pty.id, screen: "", launched: p.pty.launched,
        spawn: p.spawn, title: p.title, termTitle: p.termTitle, keepOpen: p.keepOpen,
        recording: p.recording, lastConn: p.lastConn, shared: p.shared,
      })),
    };
    try {
      // окно адресата должно существовать до передачи: иначе сессия уедет в никуда
      if (to === "main") await invoke("window_focus_main");
      else await invoke("window_popout", { view: "terminal" });
      // экран снимаем в последний момент — вместе с отпиской, чтобы не потерять то, что пришло
      payload.panes.forEach((moved, i) => Object.assign(moved, tab.panes[i].pty.detach()));
      await invoke("term_handoff_put", { to, payload });
    } catch (e) {
      toast(String(e), "err");
      return;
    }
    // панели отпущены, а не закрыты: ни pty_kill, ни остановки записи, ни закрытия туннеля
    tab.panes.splice(0).forEach((p) => p.el.remove());
    closeTab(tab);
    toast(to === "main" ? "Вкладка возвращена в главное окно" : "Вкладка вынесена в отдельное окно");
  }

  /** Принять вкладку, отданную другим окном. */
  function adoptTab(moved: MovedTab) {
    const tab = createTab(moved.title);
    tab.dir = moved.dir;
    for (const m of moved.panes) {
      const pane = addPane(tab, { ...m.spawn, title: m.title, keepOpen: m.keepOpen }, { id: m.id, screen: m.screen, launched: m.launched });
      pane.termTitle = m.termTitle;
      pane.recording = m.recording;
      pane.lastConn = m.lastConn;
      pane.shared = m.shared;
      paneTitle(pane);
    }
    layoutTab(tab);
    activate(tab);
    dropStartupTab();
    toast("Вкладка перенесена сюда");
  }

  /** Пустая вкладка, открытая при запуске окна, закрывается, когда приехала настоящая. */
  function dropStartupTab() {
    const empty = startupTab;
    startupTab = null;
    if (empty && tabs.includes(empty) && tabs.length > 1 && empty.panes.length === 1) closeTab(empty);
  }

  async function takeHandoff() {
    const moved = await invoke<MovedTab | null>("term_handoff_take").catch(() => null);
    if (moved?.panes?.length) adoptTab(moved);
  }
  // окно только что открылось — вкладка уже ждёт; открытое заранее узнаёт о ней из события
  takeHandoff();
  listen<string>(TERM_HANDOFF, (e) => { if (e.payload === winLabel()) takeHandoff(); });

  // ----- tabs -----

  function closeTab(t: Tab) {
    const i = tabs.indexOf(t);
    if (i < 0) return;
    tabs.splice(i, 1);
    chats().forEach((c) => c.terminalTabGone(t.id));
    t.panes.splice(0).forEach(disposePane);
    t.btn.remove();
    t.host.remove();
    if (!tabs.length) newTab();
    else if (activeTab === t) activate(tabs[Math.max(0, i - 1)]);
  }

  function createTab(title?: string): Tab {
    const host = document.createElement("div");
    host.className = "term-host";
    hostsEl.appendChild(host);
    const btn = document.createElement("div");
    btn.className = "tab";
    btn.innerHTML = `<span class="label"></span><span class="x" title="Закрыть">×</span>`;
    tabsEl.appendChild(btn);
    const label = btn.querySelector<HTMLElement>(".label")!;
    label.textContent = title ?? `shell ${tabs.length + 1}`;
    const tab: Tab = { id: `t${++tabSeq}`, btn, host, label, panes: [], active: null, dir: "row" };
    btn.onclick = () => { if (!justDragged) activate(tab); };
    btn.addEventListener("pointerdown", (e) => startTabDrag(e, tab));
    btn.addEventListener("contextmenu", (e) => { e.preventDefault(); tabMenu(tab, e.clientX, e.clientY); });
    btn.querySelector<HTMLElement>(".x")!.onclick = (e) => { e.stopPropagation(); closeTab(tab); };
    tabs.push(tab);
    return tab;
  }

  function newTab(opts: OpenTerminalDetail = {}) {
    const tab = createTab();
    const name = tab.label.textContent;
    // a plain new tab starts where the current one is
    const pane = addPane(tab, opts.program ? opts : { cwd: cwd(), ...opts });
    // WSL chosen in Settings: named like a tab from the WSL menu until the shell sets its own title
    if (!opts.program && !opts.title) pane.pty.started.then((l) => { const d = wslDistro(l); if (d && tab.label.textContent === name) tab.label.textContent = d; });
    activate(tab);
  }

  // ----- command blocks -----

  function blockText(p: Pane, b: Block, lines = 150) {
    return p.pty.blocks.output(b, lines);
  }

  function askAi(p: Pane, b: Block) {
    const out = blockText(p, b);
    const status = b.exit === 0 ? "завершилась успешно" : `завершилась с кодом ${b.exit}`;
    sendToAi(`Команда в терминале ${status}${p.pty.blocks.cwd ? ` (каталог ${p.pty.blocks.cwd})` : ""}:\n$ ${b.command}\n\nВывод:\n\`\`\`\n${out || "(пусто)"}\n\`\`\`\n${b.exit === 0 ? "Поясни результат." : "Объясни причину ошибки и как исправить."}`);
  }

  function wireBlocks(p: Pane) {
    const bar = p.el.querySelector<HTMLElement>(".blk-bar")!;
    const chip = p.el.querySelector<HTMLElement>(".fail-chip")!;
    const termEl = p.el.querySelector<HTMLElement>(".pane-term")!;
    let hovered: Block | undefined;

    termEl.addEventListener("mousemove", (e) => {
      const screen = termEl.querySelector<HTMLElement>(".xterm-screen");
      if (!screen || !p.pty.blocks.active) return;
      const r = screen.getBoundingClientRect();
      const cellH = r.height / p.pty.term.rows;
      const row = Math.floor((e.clientY - r.top) / cellH);
      const vp = p.pty.term.buffer.active.viewportY;
      const b = p.pty.blocks.at(vp + row);
      if (!b || b.prompt.line < vp) { bar.hidden = true; hovered = undefined; return; }
      hovered = b;
      bar.hidden = false;
      bar.style.top = `${r.top - p.el.getBoundingClientRect().top + (b.prompt.line - vp) * cellH}px`;
      const ok = b.exit === 0;
      const st = bar.querySelector<HTMLElement>(".blk-status")!;
      st.textContent = `${ok ? "✓" : `✗ ${b.exit}`} · ${fmtDuration(b.duration)}`;
      st.className = `blk-status ${ok ? "ok" : "bad"}`;
    });
    p.el.addEventListener("mouseleave", () => (bar.hidden = true));
    // Плашка об ошибке закрывала строку ввода и вывод: начали печатать — она уходит сама.
    // Повторить можно и после этого — Ctrl+Shift+R.
    termEl.addEventListener("keydown", (e) => {
      if (!chip.hidden && !["Shift", "Control", "Alt", "Meta"].includes(e.key)) chip.hidden = true;
    }, true);

    bar.addEventListener("click", async (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-b]")?.dataset.b;
      const b = hovered;
      if (!act || !b) return;
      if (act === "cmd") { await copyText(b.command); toast("Команда скопирована"); }
      if (act === "out") { await copyText(blockText(p, b, 5000)); toast("Вывод скопирован"); }
      if (act === "save") addSnippet(b.command);
      if (act === "ai") askAi(p, b);
    });

    chip.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-f]")?.dataset.f;
      if (act === "ai" && failed.get(p)) askAi(p, failed.get(p)!);
      if (act === "retry") return retry(p);
      if (act) chip.hidden = true;
    });
  }

  const failed = new WeakMap<Pane, Block>();
  /** The «✗ command — code N» chip of the pane's current terminal. */
  function wireFailChip(p: Pane) {
    const chip = p.el.querySelector<HTMLElement>(".fail-chip")!;
    let chipTimer = 0;
    p.pty.blocks.onFinished = (b) => {
      // 130 = Ctrl+C, 148 = Ctrl+Z: the user stopped it on purpose
      if (b.exit === 0 || b.exit === 130 || b.exit === 148) { chip.hidden = true; return; }
      failed.set(p, b);
      const conn = CONNECT_CMD.test(b.command);
      p.lastConn = conn ? b.command : p.lastConn;
      chip.querySelector(".fail-text")!.textContent = `✗ «${b.command.length > 40 ? b.command.slice(0, 40) + "…" : b.command}» — код ${b.exit}`;
      chip.querySelector<HTMLElement>("[data-f=retry]")!.hidden = !conn;
      chip.hidden = false;
      clearTimeout(chipTimer);
      // a dropped connection keeps its chip: there is something to do about it
      if (!conn) chipTimer = window.setTimeout(() => (chip.hidden = true), 8000);
    };
  }

  /**
   * Ctrl+клик по адресу в выводе. Если сервер подняли на хосте по ssh, его localhost — это
   * localhost того хоста: прыгать туда напрямую некуда, поэтому поднимаем ssh -L к этому порту и
   * открываем уже свой конец туннеля. Туннель закрывается вместе с панелью, как у раздачи папки.
   */
  async function openFromOutput(pane: Pane, target: Target) {
    const remote = pane.spawn.program === "ssh" ? parseSshTarget(pane.spawn.args ?? []) : null;
    // снаружи сети хоста такой адрес открывать нечем: ведём туда ssh -L прямо на этот хост и порт
    if (target.where === "outside" || !remote) {
      invoke("open_external", { url: target.url }).catch((e) => toast(String(e), "err"));
      return;
    }
    toast(`${t("Поднимаю туннель к")} ${target.host}:${target.port}…`);
    try {
      const local = await invoke<number>("web_share_tunnel", { dest: remote, port: target.port, host: target.host });
      pane.shared = remote;
      if (!(await invoke<boolean>("web_share_ready", { port: local }))) {
        return toast(`${target.host}:${target.port} ${t("не ответил через хост сессии — проверьте, что сервер слушает именно этот адрес")}`, "err");
      }
      const url = throughTunnel(target.url, local);
      await invoke("open_external", { url });
      toast(`${t("Открыто через туннель")}: ${url}`);
    } catch (e) {
      toast(String(e), "err");
    }
  }

  // ----- «открыть папку в web» -----

  async function webShare() {
    const p = activePane();
    if (!p) return;
    if (p.exited) return toast(t("Сессия закрыта — переподключитесь"), "err");
    const port = 8000 + Math.floor(Math.random() * 1000);
    const remote = p.spawn.program === "ssh" ? parseSshTarget(p.spawn.args ?? []) : null;
    if (p.spawn.program === "ssh" && !remote) return toast(t("Не удалось понять адрес ssh-сессии"), "err");
    p.pty.send(webShareCommand(port, !remote && isWindows()) + "\r");
    p.pty.term.focus();
    toast(t("Поднимаю раздачу…"));
    try {
      // ssh -L к порту на самом хосте; для локального шелла порт уже локальный
      const local = remote ? await invoke<number>("web_share_tunnel", { dest: remote, port, host: "127.0.0.1" }) : port;
      if (remote) p.shared = remote;
      // туннель открыт — это ещё не значит, что раздача отвечает: локальный порт слушает сам ssh,
      // а на том конце может не быть никого (python ещё не поднялся или сессия ведёт на другой хост)
      if (!(await invoke<boolean>("web_share_ready", { port: local }))) return void sharePlanB(p, remote, port);
      const url = `http://127.0.0.1:${local}/`;
      await invoke("open_external", { url });
      toast(`Папка раздаётся: ${url} — Ctrl+C в терминале останавливает`);
    } catch (e) {
      toast(String(e), "err");
    }
  }

  /** Через туннель не ответили: предлагаем раздать по адресу хоста — но вслух про то, что это видно в сети. */
  async function sharePlanB(p: Pane, remote: string[] | null, port: number) {
    // алиас из ~/.ssh/config знает только ssh: в браузере он не резолвится (из отчёта — открылась
    // страница «не найдено»). Спрашиваем у ssh настоящий адрес этого хоста.
    const host = remote ? await invoke<string>("ssh_address", { dest: remote }).catch(() => "") : "";
    const why = t("Через туннель раздача не ответила. Так бывает, когда внутри этой сессии вы зашли дальше на другой хост: туннель ведёт на первый.");
    const ok = await ask(t("Раздать папку по адресу хоста?"), `${why}\n${t("Можно раздать её на всех адресах хоста — тогда папку увидит любой, кто дотянется до него по сети. Останавливает Ctrl+C.")}`,
      { ok: t("Раздать на всех адресах"), danger: true });
    if (ok === null) {
      p.pty.send("\x03"); // Ctrl+C: приватная раздача не нужна
      return;
    }
    p.pty.send("\x03");
    p.pty.send(`python3 -m http.server ${port}\r`);
    p.pty.term.focus();
    // частный адрес хоста браузеру дать можно (вы в этой сети), короткое имя — нет
    const url = host && addressable(host) ? `http://${host}:${port}/` : "";
    if (url) {
      await invoke("open_external", { url }).catch(() => {});
      toast(`Папка раздаётся: ${url} — Ctrl+C в терминале останавливает`);
    } else if (host) {
      toast(`${t("Папка раздаётся на")} ${host}:${port} — ${t("этот адрес открывается только изнутри сети хоста")}`, "err");
    } else {
      toast(`${t("Папка раздаётся на порту")} ${port} — ${t("откройте её по адресу этого хоста")}`);
    }
  }

  // ----- files panel -----

  const files = mountFiles(filesPanel, {
    cwd: () => cwd(),
    paste: (text) => { const t = activePane()?.pty; if (t) { t.term.paste(text); t.term.focus(); } },
    lastCommand: () => activePane()?.pty.blocks.blocks.at(-1),
  });

  function toggleFiles(force?: boolean) {
    const show = force ?? filesPanel.hidden;
    filesPanel.hidden = !show;
    save("opsdeck.files.open", show ? "1" : "0");
    $("[data-act=files]").classList.toggle("on", show);
    if (show) files.shown();
    requestAnimationFrame(() => activeTab?.panes.forEach((p) => p.pty.resize()));
  }

  // ----- AI panel -----

  /** One agent in the AI panel. Several live at once, so switching between them keeps every conversation. */
  type AiSlot = { provider: string; pane: AiPane; el: HTMLElement; body: HTMLElement };

  function makePane(provider: string, body: HTMLElement): AiPane {
    const p = AI_PROVIDERS[provider];
    if (p.local) {
      return new LocalChat(body, {
        // вкладка чата, привязанная к вкладке терминала (#97), спрашивает про неё, даже когда открыта другая
        context: (target) => {
          const p = paneFor(target)?.pty;
          return { cwd: p && !isWsl(p.launched) ? p.blocks.cwd || undefined : undefined, shell: shellName(p?.launched ?? null) };
        },
        terminalTabs: () => tabs.map((x) => ({ id: x.id, title: tabTitle(x) })),
        // хосты для расследования: те же, что в разделах SSH и «ИИ-агент»
        hosts: async () => targets(await invoke("ssh_list")).map((x) => ({ key: x.key, name: x.name })),
        // into the active pane, as a bracketed paste: multi-line stays one input, no Enter
        insert: (cmd, target) => {
          const pane = paneFor(target);
          if (!pane) return;
          if (pane.tab !== activeTab) activate(pane.tab);
          pane.pty.send(`\x1b[200~${cmd}\x1b[201~`);
          pane.pty.term.focus();
        },
      });
    }
    const pty = new PtyTerminal(body, { program: p.program, args: p.args, cwd: cwd() });
    return { dispose: () => pty.dispose(), resize: () => pty.resize(), focus: () => pty.term.focus(), paste: (text) => { pty.send(`\x1b[200~${text}\x1b[201~`); } };
  }

  function focusSlot(slot: AiSlot) {
    current = slot;
    slots.forEach((s) => s.el.classList.toggle("current", s === slot));
    providerSel.value = slot.provider;
  }

  /** Opens an agent: an already open one just gets the focus, a new one is added next to the others. */
  function openAgent(provider: string): AiSlot | null {
    const existing = slots.find((s) => s.provider === provider);
    if (existing) { focusSlot(existing); existing.pane.focus(); return existing; }
    if (slots.length >= MAX_AI) { toast(`${t("Не больше")} ${MAX_AI} ${t("агентов рядом")}`, "err"); return null; }
    const el = document.createElement("div");
    el.className = "ai-slot";
    el.innerHTML = `<div class="ai-slot-head"><span class="ai-slot-name"></span><span class="spacer"></span>
      <button class="icon" data-s="restart" title="${esc(t("Перезапустить"))}">${icon("refresh", 14)}</button>
      <button class="icon" data-s="close" title="${esc(t("Закрыть агента"))}">${icon("close", 14)}</button></div>
      <div class="ai-slot-body"></div>`;
    el.querySelector(".ai-slot-name")!.textContent = provider;
    aiHost.appendChild(el);
    const body = el.querySelector<HTMLElement>(".ai-slot-body")!;
    const slot: AiSlot = { provider, pane: makePane(provider, body), el, body };
    slots.push(slot);
    el.addEventListener("mousedown", () => focusSlot(slot));
    el.querySelector<HTMLElement>("[data-s=restart]")!.onclick = () => {
      slot.pane.dispose();
      body.innerHTML = "";
      slot.pane = makePane(slot.provider, body);
      requestAnimationFrame(() => { slot.pane.resize(); slot.pane.focus(); });
    };
    el.querySelector<HTMLElement>("[data-s=close]")!.onclick = () => {
      slot.pane.dispose();
      el.remove();
      slots.splice(slots.indexOf(slot), 1);
      if (current === slot) current = slots[slots.length - 1] ?? null;
      if (current) focusSlot(current);
      slots.forEach((s) => requestAnimationFrame(() => s.pane.resize()));
      if (!slots.length) toggleAi(false);
    };
    slots.forEach((s) => s.el.classList.toggle("multi", slots.length > 1));
    focusSlot(slot);
    requestAnimationFrame(() => slots.forEach((s) => s.pane.resize()));
    return slot;
  }

  function toggleAi(force?: boolean) {
    const show = force ?? aiPanel.hidden;
    aiPanel.hidden = !show;
    splitter.hidden = !show;
    if (show && !slots.length) openAgent(providerSel.value);
    requestAnimationFrame(() => {
      activeTab?.panes.forEach((p) => p.pty.resize());
      slots.forEach((s) => s.pane.resize());
      if (show) current?.pane.focus(); else activePane()?.pty.term.focus();
    });
  }

  function sendSelection() {
    const sel = activePane()?.pty.term.getSelection().trim();
    if (sel) sendToAi(sel);
  }

  function sendToAi(text: string) {
    const fresh = !slots.length;
    toggleAi(true);
    const slot = current ?? slots[0];
    if (!slot) return;
    // bracketed paste so multi-line text lands as one message instead of being submitted line by line
    // a CLI agent needs a moment to start before it takes input; the chat takes it at once
    const local = AI_PROVIDERS[slot.provider]?.local;
    setTimeout(() => slot.pane.paste(text), fresh && !local ? 1500 : 0);
    slot.pane.focus();
  }

  splitter.addEventListener("pointerdown", (e) => {
    splitter.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => {
      const w = Math.min(Math.max(root.getBoundingClientRect().right - ev.clientX, 280), root.clientWidth - 320);
      aiPanel.style.width = `${w}px`;
    };
    const up = () => {
      splitter.removeEventListener("pointermove", move);
      save("opsdeck.ai.width", aiPanel.style.width);
    };
    splitter.addEventListener("pointermove", move);
    splitter.addEventListener("pointerup", up, { once: true });
  });
  aiPanel.style.width = load("opsdeck.ai.width", "520px");

  // ----- resource bar: this machine, or the remote host of the active SSH session -----

  type Stats = {
    host: string; remote: boolean; cpu: number | null; cores: number; load: number[] | null;
    mem_used: number; mem_total: number; swap_used: number; swap_total: number;
    disk_mount: string; disk_used: number; disk_total: number; uptime: number;
  };
  const sysbar = $(".sysbar");
  const gb = (b: number) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : `${(b / 1e9).toFixed(1)} GB`);
  const lvl = (pct: number) => (pct >= 90 ? "bad" : pct >= 75 ? "warn" : "");
  const upt = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}д ${Math.floor((s % 86400) / 3600)}ч` : `${Math.floor(s / 3600)}ч ${Math.floor((s % 3600) / 60)}м`);

  /** ssh destination + safe options of the active pane, if it is in an interactive SSH session. */
  function sshTarget(p: Pane | null): string[] | null {
    if (!p) return null;
    if (p.pty.spawn.program === "ssh") return parseSshTarget(p.pty.spawn.args ?? []);
    const tokens = (p.pty.blocks.running ?? "").trim().split(/\s+/).filter(Boolean);
    return tokens[0] === "ssh" ? parseSshTarget(tokens.slice(1)) : null;
  }

  let sysBusy = false;
  // a remote probe starts an ssh command over the shared connection, so it runs every 10 s rather
  // than every 2.5 s like the local read; another host (or coming back from a local tab) is probed
  // at once, so the bar never shows the wrong machine for long
  const REMOTE_EVERY = 10_000;
  let remoteProbe = { key: "", at: 0 };
  let shownKey = "";
  async function updateSysbar() {
    if (sysBusy || root.hidden || document.hidden) return;
    const target = sshTarget(activePane());
    const key = target?.join(" ") ?? "";
    if (target && key === remoteProbe.key && key === shownKey && Date.now() - remoteProbe.at < REMOTE_EVERY) return;
    sysBusy = true;
    if (target) remoteProbe = { key, at: Date.now() };
    try {
      const s = target ? await invoke<Stats>("sys_remote", { args: target }) : await invoke<Stats>("sys_local");
      const mem = s.mem_total ? (100 * s.mem_used) / s.mem_total : 0;
      const disk = s.disk_total ? (100 * s.disk_used) / s.disk_total : 0;
      const loadPct = s.load && s.cores ? (100 * s.load[0]) / s.cores : 0;
      sysbar.innerHTML = `
        <span class="sb-host ${s.remote ? "remote" : ""}" title="${s.remote ? "Удалённая машина (активная SSH-вкладка)" : "Эта машина"}">${s.remote ? "🌐" : "🖥"} ${esc(s.host)}</span>
        ${s.cpu !== null ? `<span class="${lvl(s.cpu)}">CPU <b>${s.cpu.toFixed(0)}%</b><i class="sb-bar"><i style="width:${Math.min(100, s.cpu)}%"></i></i></span>` : `<span class="muted">CPU …</span>`}
        ${s.load ? `<span class="${lvl(loadPct)}" title="load average 1/5/15 мин, ядер: ${s.cores}">load <b>${s.load.map((x) => x.toFixed(2)).join(" ")}</b> <span class="muted">/${s.cores}</span></span>` : ""}
        <span class="${lvl(mem)}">RAM <b>${gb(s.mem_used)}</b> / ${gb(s.mem_total)} <span class="muted">${mem.toFixed(0)}%</span></span>
        ${s.swap_used > 0 ? `<span class="${lvl(s.swap_total ? (100 * s.swap_used) / s.swap_total : 0)}">swap <b>${gb(s.swap_used)}</b></span>` : ""}
        ${s.disk_total ? `<span class="${lvl(disk)}">${esc(s.disk_mount || "/")} <b>${gb(s.disk_used)}</b> / ${gb(s.disk_total)} <span class="muted">${disk.toFixed(0)}%</span></span>` : ""}
        <span class="muted">up ${upt(s.uptime)}</span>`;
      shownKey = key;
    } catch (e) {
      if (target) {
        sysbar.innerHTML = `<span class="sb-host remote">🌐 ${esc(target[target.length - 1])}</span><span class="muted">${esc(String(e))}</span>`;
        shownKey = key;
      }
    } finally {
      sysBusy = false;
    }
  }
  setInterval(updateSysbar, 2500);
  window.addEventListener("view-shown", (e) => { if ((e as CustomEvent).detail === "terminal") updateSysbar(); });

  // ----- IDE bridge status -----

  const ideEl = $(".ide-status");
  const setIde = (n: number) => {
    ideEl.textContent = n ? "◆ Claude IDE" : "";
    ideEl.title = n ? "Claude Code подключён к OpsDeck: видит выделение в заметках, @-упоминания" : "";
  };
  listen<number>(IDE_STATUS, (e) => setIde(e.payload));
  invoke<{ clients: number }>("ide_status").then((s) => setIde(s.clients)).catch(() => {});

  // ----- wiring -----

  providerSel.onchange = () => { setAiAgent(providerSel.value); toggleAi(true); openAgent(providerSel.value); };
  $("[data-act=web-share]").onclick = () => webShare();
  $("[data-act=new]").onclick = () => newTab();

  // Windows: WSL distributions in one click (the button shows only when WSL has any)
  type WinShell = { id: string; label: string; program: string; args: string[] };
  let wsl: WinShell[] = [];
  if (isWindows()) {
    invoke<WinShell[]>("win_shells").then((list) => {
      wsl = list.filter((x) => x.id.startsWith("wsl:"));
      $("[data-act=wsl]").hidden = !wsl.length;
    }).catch(() => {});
  }
  const openWsl = (sh: WinShell) => newTab({ program: sh.program, args: sh.args, title: sh.id.slice(4) });
  $("[data-act=wsl]").onclick = () => {
    if (wsl.length === 1) return openWsl(wsl[0]);
    document.querySelector(".wsl-menu")?.remove();
    const menu = document.createElement("div");
    menu.className = "web-pick-menu wsl-menu";
    menu.innerHTML = wsl.map((x, i) => `<button class="ghost" data-i="${i}">${esc(x.id.slice(4))}</button>`).join("");
    const r = $("[data-act=wsl]").getBoundingClientRect();
    menu.style.left = `${r.left}px`;
    menu.style.top = `${r.bottom + 4}px`;
    overlay(true);
    document.body.appendChild(menu);
    const close = (e?: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      if (e && e.type === "pointerdown" && menu.contains(e.target as Node)) return;
      menu.remove();
      document.removeEventListener("pointerdown", close, true);
      document.removeEventListener("keydown", close, true);
      overlay(false);
    };
    menu.addEventListener("click", (e) => {
      const i = (e.target as HTMLElement).closest<HTMLElement>("[data-i]")?.dataset.i;
      if (i === undefined) return;
      close();
      openWsl(wsl[Number(i)]);
    });
    document.addEventListener("pointerdown", close, true);
    document.addEventListener("keydown", close, true);
  };
  $("[data-act=split-r]").onclick = () => split("row");
  $("[data-act=split-d]").onclick = () => split("column");
  $("[data-act=split-host]").onclick = () => splitHost();
  $("[data-act=rec]").onclick = toggleRec;
  $("[data-act=records]").onclick = () => { invoke("pty_records_open").catch((e) => toast(String(e), "err")); };
  $("[data-act=popout]").onclick = () => popoutOpen("terminal");
  $("[data-act=font-up]").onclick = () => termFontStep(1);
  $("[data-act=font-down]").onclick = () => termFontStep(-1);
  const fontSizeEl = $(".font-size");
  fontSizeEl.onclick = () => termFontStep(0);
  const syncFont = () => { fontSizeEl.textContent = String(termFontSize()); };
  window.addEventListener("term-font", syncFont);
  syncFont();
  $("[data-act=files]").onclick = () => toggleFiles();
  $("[data-act=ask-ai]").onclick = () => { const p = activePane(); if (p) window.dispatchEvent(new CustomEvent("ai-ask", { detail: p.pty })); };
  $("[data-act=palette]").onclick = () => window.dispatchEvent(new Event("open-palette"));
  $("[data-act=ai]").onclick = () => toggleAi();
  $("[data-act=send]").onclick = sendSelection;
  $("[data-act=ai-restart]").onclick = () => current?.el.querySelector<HTMLElement>("[data-s=restart]")?.click();
  window.addEventListener("send-to-ai", (e) => sendToAi((e as CustomEvent<string>).detail));
  window.addEventListener("open-terminal", (e) => newTab((e as CustomEvent<OpenTerminalDetail>).detail));

  // ----- Ctrl+Shift+K / ✦ ИИ: local AI turns a request in plain words into a command -----
  const aa = $(".ai-ask"), aaIn = $<HTMLInputElement>(".aa-in"), aaOut = $(".aa-out");
  let aaPty: PtyTerminal | null = null;
  let aaCmd = "";
  const aaClose = () => { aa.hidden = true; aaPty?.term.focus(); };
  async function aaAsk() {
    const request = aaIn.value.trim();
    if (!request || !aaPty) return;
    aaOut.hidden = false;
    $(".aa-cmd").textContent = "думаю… (первый запрос загружает модель, до ~15 с)";
    $(".aa-meta").textContent = "";
    aaCmd = "";
    try {
      const recent = aaPty.blocks.blocks.slice(-10).map((b) => b.command).filter(Boolean);
      const r = await invoke<{ command: string; from_notes: string[]; elapsed_ms: number }>("ai_command", { request, cwd: aaPty.blocks.cwd || null, recent, shell: shellName(aaPty.launched) });
      aaCmd = r.command;
      $(".aa-cmd").textContent = r.command || "(пустой ответ — переформулируйте)";
      $(".aa-meta").textContent = `${(r.elapsed_ms / 1000).toFixed(1)} с${r.from_notes.length ? ` · учтено команд из заметок и истории: ${r.from_notes.length}` : ""}`;
      $<HTMLButtonElement>("[data-aa=paste]").focus();
    } catch (e) {
      const msg = String(e);
      $(".aa-cmd").textContent = msg;
      if (msg.includes("не установлен") || msg.includes("не скачана")) {
        $(".aa-meta").innerHTML = `<button class="ghost" data-aa="setup">Открыть настройки ИИ</button>`;
      }
    }
  }
  window.addEventListener("ai-ask", (e) => {
    aaPty = (e as CustomEvent<PtyTerminal>).detail;
    show();
    aa.hidden = false;
    aaIn.select();
    aaIn.focus();
  });
  aaIn.addEventListener("keydown", (e) => {
    if (e.key === "Escape") aaClose();
    if (e.key === "Enter") { e.preventDefault(); aaAsk(); }
  });
  aa.addEventListener("keydown", (e) => {
    if (e.key === "Escape") aaClose();
    if (e.key === "Enter" && e.ctrlKey && aaCmd) { e.preventDefault(); aaPty?.send(aaCmd + "\r"); aaClose(); }
  });
  aa.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest<HTMLElement>("[data-aa]")?.dataset.aa;
    if (a === "close") aaClose();
    if (a === "again") aaAsk();
    if (a === "setup") { aaClose(); window.dispatchEvent(new CustomEvent("show-view", { detail: "settings" })); }
    if ((a === "paste" || a === "run") && aaCmd && aaPty) {
      // paste goes through bracketed paste: nothing runs until Enter
      if (a === "paste") aaPty.term.paste(aaCmd); else aaPty.send(aaCmd + "\r");
      aaClose();
    }
  });

  // Configured macOS editing keys reach xterm before the built-in tab/window shortcuts.
  const editingShortcut = (e: KeyboardEvent) => isMac() && !!(e.target as HTMLElement | null)?.closest(".xterm") && !!macNav(e);

  // Ctrl+W: a terminal closes its tab, the webview would close the whole window (#79)
  window.addEventListener("keydown", (e) => {
    if (editingShortcut(e)) return;
    if (root.hidden || !e.ctrlKey || e.shiftKey || e.altKey || e.code !== "KeyW") return;
    e.preventDefault();
    const p = activePane();
    if (p) closePane(p);
  }, true);

  window.addEventListener("keydown", (e) => {
    if (editingShortcut(e)) return;
    if (root.hidden || !e.ctrlKey || !e.shiftKey) return;
    // letters by key position, so the shortcuts also work on the Russian layout
    const k = e.code.startsWith("Key") ? e.code.slice(3) : e.key.length === 1 ? e.key.toUpperCase() : e.key;
    const p = activePane();
    if (k === "T") newTab();
    else if (k === "W" && p) closePane(p);
    else if (k === "R" && p) retry(p);
    else if (k === "D") split("row");
    else if (k === "E") split("column");
    else if (k === "I") toggleAi();
    else if (k === "B") toggleFiles();
    else if (k === "A") sendSelection();
    else if (k === "K" && p) window.dispatchEvent(new CustomEvent("ai-ask", { detail: p.pty }));
    else if (k === "ArrowUp" && p) p.pty.blocks.jump(-1);
    else if (k === "ArrowDown" && p) p.pty.blocks.jump(1);
    else if (k === "ArrowRight") cyclePane(1);
    else if (k === "ArrowLeft") cyclePane(-1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  // tab switching (#26): Alt+1…9 (9 = last), Alt+←/→ (Cmd+Option+←/→ on macOS), Ctrl+Tab / Ctrl+Shift+Tab, Ctrl+PageDown/PageUp
  const cycleTab = (step: number) => {
    if (tabs.length < 2 || !activeTab) return;
    activate(tabs[(tabs.indexOf(activeTab) + step + tabs.length) % tabs.length]);
  };
  window.addEventListener("keydown", (e) => {
    if (editingShortcut(e)) return;
    // на macOS Option+←/→ — переход по словам в строке (#122), а вкладки — Cmd+Option+←/→, как в браузерах
    const tabArrow = isMac() ? e.metaKey && e.altKey && !e.ctrlKey && !e.shiftKey : e.altKey && !e.metaKey && !e.ctrlKey && !e.shiftKey;
    if (root.hidden || (e.metaKey && !tabArrow)) return;
    const alt = e.altKey && !e.ctrlKey && !e.shiftKey;
    const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
    if (alt && digit) {
      const n = Number(digit);
      const t = n === 9 ? tabs[tabs.length - 1] : tabs[n - 1];
      if (!t) return;
      activate(t);
    } else if (tabArrow && (e.key === "ArrowRight" || e.key === "ArrowLeft")) cycleTab(e.key === "ArrowRight" ? 1 : -1);
    else if (e.ctrlKey && !e.altKey && e.key === "Tab") cycleTab(e.shiftKey ? -1 : 1);
    else if (e.ctrlKey && !e.altKey && !e.shiftKey && (e.key === "PageDown" || e.key === "PageUp")) cycleTab(e.key === "PageDown" ? 1 : -1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  window.addEventListener("view-shown", (e) => {
    if ((e as CustomEvent).detail !== "terminal") return;
    requestAnimationFrame(() => {
      activeTab?.panes.forEach((p) => p.pty.resize());
      slots.forEach((s) => s.pane.resize());
      // the local AI box opens together with the view: keep the cursor in its input
      if (root.querySelector(".ai-ask")?.hasAttribute("hidden") !== false) activePane()?.pty.term.focus();
    });
  });

  registerProvider(() => [
    { group: "Терминал", title: "Новая вкладка", hint: "Ctrl+Shift+T", run: () => { show(); newTab(); } },
    { group: "Терминал", title: "Следующая вкладка", hint: "Alt+→ · Ctrl+Tab", run: () => { show(); cycleTab(1); } },
    { group: "Терминал", title: "Предыдущая вкладка", hint: "Alt+← · Ctrl+Shift+Tab", run: () => { show(); cycleTab(-1); } },
    { group: "Терминал", title: "Разделить вправо", hint: "Ctrl+Shift+D", run: () => { show(); split("row"); } },
    { group: "Терминал", title: "Разделить вниз", hint: "Ctrl+Shift+E", run: () => { show(); split("column"); } },
    { group: "Терминал", title: "AI-панель: показать/скрыть", hint: "Ctrl+Shift+I", run: () => { show(); toggleAi(); } },
    { group: "Терминал", title: "Файлы: показать/скрыть", hint: "Ctrl+Shift+B", run: () => { show(); toggleFiles(); } },
    { group: "Терминал", title: "Запись сессии: вкл/выкл", hint: "⏺", run: () => { show(); toggleRec(); } },
    { group: "Терминал", title: `Подсветка ввода: ${hlPrefs().input ? "выключить" : "включить"}`, hint: "цвета команды при наборе", run: () => setHlPrefs({ input: !hlPrefs().input }) },
    { group: "Терминал", title: `Подсветка вывода: ${hlPrefs().output ? "выключить" : "включить"}`, hint: "ERROR/WARN, статусы, IP, ссылки", run: () => setHlPrefs({ output: !hlPrefs().output }) },
    { group: "Терминал", title: "Шрифт крупнее", hint: "Ctrl+=", run: () => termFontStep(1) },
    { group: "Терминал", title: "Шрифт мельче", hint: "Ctrl+-", run: () => termFontStep(-1) },
    { group: "Терминал", title: "Шрифт по умолчанию", hint: "Ctrl+0", run: () => termFontStep(0) },
    { group: "Терминал", title: "Открыть папку с записями сессий", run: () => { invoke("pty_records_open").catch((e) => toast(String(e), "err")); } },
    ...Object.keys(AI_PROVIDERS).map((name) => ({
      group: "AI", title: `AI-панель: ${name}`, run: () => { show(); setAiAgent(name); toggleAi(true); openAgent(name); },
    })),
    // recent commands of the active pane, newest first, without duplicates
    ...[...new Map(terminalApi.history().map((b) => [b.command, b])).values()].slice(0, 40).map((b) => ({
      group: "История", title: b.command, hint: b.exit === 0 ? "✓" : `✗ ${b.exit}`,
      run: () => terminalApi.paste(b.command),
    })),
  ]);
  const show = () => window.dispatchEvent(new CustomEvent("show-view", { detail: "terminal" }));

  newTab();
  startupTab = tabs[0] ?? null;
  if (load("opsdeck.files.open", "0") === "1") toggleFiles(true);
}
