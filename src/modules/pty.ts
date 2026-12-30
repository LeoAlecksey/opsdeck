import { currentTheme } from "./themes";
import { invoke } from "./ipc";
import { t } from "../i18n";
import { listen, EventCallback, UnlistenFn } from "@tauri-apps/api/event";
import { ptyData, ptyExit } from "./events";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { ShellBlocks } from "./blocks";
import { hlPrefs, InputHighlighter, OutputHighlighter, type HlPrefs } from "./highlight";
import { AutoSuggest } from "./suggest";
import type { Launched } from "./shellkind";
import { copyText } from "./ui";
import { uid } from "./winid";
import { rightClickAction, rightClickMode, type RightClick } from "./rightclick";
import { isMac, macNav } from "./mackeys";
import { termSeq } from "./layout";

export type SpawnOpts = { program?: string; args?: string[]; cwd?: string; env?: Record<string, string> };

/** Сессия, которую отдало другое окно: процесс уже работает, заново его запускать не нужно. */
export type Adopt = { id: string; screen: string; launched: Launched | null };


function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- font preferences (shared by all local/SSH and AI terminals) ----------

const FONT_KEY = "opsdeck.term.fontSize";
const FONT_FAMILY_KEY = "opsdeck.term.fontFamily";
const FONT_FALLBACK = "'JetBrains Mono', 'Fira Code', monospace";
const cleanFontFamily = (name: string) => name.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 128);

/** Empty means the original default font stack; custom names are a single CSS family. */
export function termFontFamily(): string {
  try { return cleanFontFamily(localStorage.getItem(FONT_FAMILY_KEY) ?? ""); } catch { return ""; }
}

function termFontStack(name = termFontFamily()): string {
  return name ? `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}", ${FONT_FALLBACK}` : FONT_FALLBACK;
}

/** Offered in ⚙ → Терминал; any other installed font can be typed in. */
export const TERM_FONTS = [
  "MesloLGS NF", "JetBrainsMono Nerd Font Mono", "FiraCode Nerd Font Mono", "Hack Nerd Font Mono",
  "JetBrains Mono", "Fira Code", "Cascadia Code", "Source Code Pro", "Ubuntu Mono",
  "DejaVu Sans Mono", "Liberation Mono", "Noto Sans Mono", "Menlo", "SF Mono", "Monaco", "Consolas", "Courier New",
];

/**
 * Whether a font is installed: text in it must differ in width from at least one generic family
 * (the same font can be the system's monospace fallback, but it cannot match all three).
 */
export function fontInstalled(name: string): boolean {
  const ctx = document.createElement("canvas").getContext("2d");
  if (!ctx) return true;
  const sample = "mmmmmmmmmmlli1WW@#ЖЩ";
  const width = (family: string) => { ctx.font = `72px ${family}`; return ctx.measureText(sample).width; };
  const quoted = `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return ["monospace", "serif", "sans-serif"].some((base) => width(`${quoted}, ${base}`) !== width(base));
}

export function setTermFontFamily(name: string) {
  const value = cleanFontFamily(name);
  try { localStorage.setItem(FONT_FAMILY_KEY, value); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("term-font-family", { detail: value }));
}
export const TERM_FONT_DEFAULT = 13;
const clampFont = (n: number) => Math.min(32, Math.max(8, Math.round(n)));

export function termFontSize(): number {
  try {
    const n = Number(localStorage.getItem(FONT_KEY));
    return n ? clampFont(n) : TERM_FONT_DEFAULT;
  } catch {
    return TERM_FONT_DEFAULT;
  }
}

/** Set an absolute size, or step it with "+1"/"-1"-style deltas via termFontStep. */
export function setTermFontSize(n: number) {
  const v = clampFont(n);
  try { localStorage.setItem(FONT_KEY, String(v)); } catch { /* ignore */ }
  window.dispatchEvent(new CustomEvent("term-font", { detail: v }));
}

export const termFontStep = (d: number) => setTermFontSize(d === 0 ? TERM_FONT_DEFAULT : termFontSize() + d);

/** xterm.js bound to a backend PTY running `program` (defaults to $SHELL). */
export class PtyTerminal {
  readonly id: string;
  readonly term = new Terminal({
    fontFamily: termFontStack(), fontSize: termFontSize(), cursorBlink: true,
    scrollback: 20000, theme: currentTheme(), allowProposedApi: true, overviewRulerWidth: 8,
  });
  /** Command blocks (only populated when the shell integration is active). */
  readonly blocks = new ShellBlocks(this.term);
  private fit = new FitAddon();
  private ser = new SerializeAddon();
  private outHl = new OutputHighlighter(this.term, this.blocks);
  private inHl = new InputHighlighter(this.term, this.blocks);
  private sugg = new AutoSuggest(this.term, this.blocks, (s) => this.send(s));
  private hl: HlPrefs = hlPrefs();
  private onHl = (e: Event) => {
    this.hl = (e as CustomEvent<HlPrefs>).detail;
    this.inHl.setEnabled(this.hl.input);
  };
  private onFont = (e: Event) => {
    this.term.options.fontSize = (e as CustomEvent<number>).detail;
    this.resize();
  };
  private onTheme = (e: Event) => {
    this.term.options.theme = (e as CustomEvent).detail;
    this.host.style.background = this.term.options.theme?.background ?? "";
  };
  /** Right click (#99): xterm selects a word on it (macOS), which a copy-or-paste click must not do. */
  private onRightClickMode = (e: Event) => this.applyRightClick((e as CustomEvent<RightClick>).detail);
  private applyRightClick(mode: RightClick) {
    this.term.options.rightClickSelectsWord = mode === "menu" && navigator.platform.startsWith("Mac");
  }
  private onContextMenu = (e: MouseEvent) => {
    const action = rightClickAction(rightClickMode(), this.term.hasSelection());
    if (action === "menu") return;
    e.preventDefault();
    e.stopPropagation();
    if (action === "copy") {
      copyText(this.term.getSelection());
      this.term.clearSelection();
    } else {
      // the same way as Ctrl+Shift+V: the system clipboard, pasted as bracketed paste
      invoke<string>("clip_read").then((t) => t && this.term.paste(t)).catch(() => {});
    }
    this.term.focus();
  };
  private onFontFamily = (e: Event) => {
    this.term.options.fontFamily = termFontStack((e as CustomEvent<string>).detail);
    this.resize();
  };
  private unlisten: UnlistenFn[] = [];
  /** Closed: a subscription or the shell start that was awaited at that moment must not outlive it. */
  private disposed = false;
  private ro: ResizeObserver;
  onExit?: () => void;
  onOutput?: (data: string) => void;
  /** What the backend actually started (a plain tab gets the shell chosen in Settings). */
  launched: Launched | null = null;
  /** Settles once pty_spawn has answered: with `launched`, or null when it failed. */
  readonly started: Promise<Launched | null>;

  constructor(readonly host: HTMLElement, readonly spawn: SpawnOpts = {}, adopt?: Adopt) {
    const opts = spawn;
    this.id = adopt?.id ?? uid("pty");
    this.term.loadAddon(this.fit);
    this.term.loadAddon(this.ser);
    this.term.open(host);
    this.inHl.setEnabled(this.hl.input);
    window.addEventListener("term-highlight", this.onHl);
    window.addEventListener("term-font", this.onFont);
    window.addEventListener("term-font-family", this.onFontFamily);
    window.addEventListener("term-theme", this.onTheme);
    window.addEventListener("term-right-click", this.onRightClickMode);
    this.applyRightClick(rightClickMode());
    host.addEventListener("contextmenu", this.onContextMenu, { capture: true });
    host.style.background = this.term.options.theme?.background ?? "";
    // Ctrl+wheel: font size
    host.addEventListener("wheel", (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      termFontStep(e.deltaY < 0 ? 1 : -1);
    }, { passive: false, capture: true });
    this.term.onData((data) => this.send(data));
    this.term.attachCustomKeyEventHandler((e) => {
      // macOS: Cmd/Option + стрелки и ⌫ (#122); с серой подсказкой Cmd+→ и Option+→ принимают её
      const nav = e.type === "keydown" && isMac() ? macNav(e) : null;
      if (nav) {
        e.preventDefault();
        if (!nav.like || !this.sugg.key(new KeyboardEvent("keydown", nav.like))) this.send(nav.seq);
        return false;
      }
      // → / End accept the grey suggestion
      if (this.sugg.key(e)) { e.preventDefault(); return false; }
      // русская раскладка: Ctrl+С, Ctrl+К, Alt+И доходят до оболочки как ^C, ^R, ESC b — xterm
      // переводит их по букве раскладки и не отправлял ничего
      const seq = e.type === "keydown" ? termSeq(e) : null;
      if (seq) {
        e.preventDefault();
        this.send(seq);
        return false;
      }
      if (e.type !== "keydown" || !e.ctrlKey) return true;
      // Ctrl+Shift+K: ask the local AI for a command (by key position, so any layout works)
      if (e.code === "KeyK" && e.shiftKey && !e.altKey) {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("ai-ask", { detail: this }));
        return false;
      }
      // Ctrl+= / Ctrl++ bigger, Ctrl+- smaller, Ctrl+0 default (with or without Shift)
      const zoom = ({ "=": 1, "+": 1, "-": -1, "_": -1, "0": 0, ")": 0 } as Record<string, number>)[e.key];
      if (zoom !== undefined && !e.altKey) {
        e.preventDefault();
        termFontStep(zoom);
        return false;
      }
      if (!e.shiftKey) return true;
      // letter by key position: Ctrl+Shift+C/V work on the Russian layout too
      const k = e.code.startsWith("Key") ? e.code.slice(3) : e.key.toUpperCase();
      // preventDefault: otherwise WebKit also runs its own copy/paste for the same keys
      // and the text lands in the terminal twice
      if (k === "C" && this.term.hasSelection()) {
        e.preventDefault();
        copyText(this.term.getSelection());
        return false;
      }
      if (k === "V") {
        e.preventDefault();
        invoke<string>("clip_read").then((t) => t && this.term.paste(t));
        return false;
      }
      return true;
    });
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(host);
    this.started = (adopt ? this.resume(adopt) : this.start(opts)).then(() => this.launched);
  }

  /** Subscribes to a backend event until dispose(): the handler's closure holds this terminal and its scrollback. */
  async listen<T>(event: string, handler: EventCallback<T>) {
    const un = await listen<T>(event, handler);
    if (this.disposed) un();
    else this.unlisten.push(un);
  }

  /** Подписки на вывод и конец процесса — одни и те же и для новой сессии, и для принятой. */
  private async subscribe() {
    await this.listen<string>(ptyData(this.id), (e) => {
      const data = b64(e.payload);
      if (this.onOutput) this.onOutput(new TextDecoder().decode(data));
      this.term.write(this.outHl.feed(data, this.hl.output), () => {
        // The reader pauses at a byte budget until xterm has parsed this chunk.
        invoke("pty_ack", { id: this.id, bytes: data.length }).catch(() => {});
      });
    });
    await this.listen(ptyExit(this.id), () => {
      this.term.write(`\r\n\x1b[2m[${t("процесс завершён")}]\x1b[0m\r\n`);
      this.onExit?.();
    });
  }

  /**
   * Принять сессию, которую отдало другое окно. Процесс тот же самый: меняется только окно,
   * которое его рисует. Экран приходит снятым с прежнего терминала — иначе вкладка открылась бы
   * пустой, хотя оболочка работает и всё помнит.
   */
  private async resume(a: Adopt) {
    this.launched = a.launched;
    await this.subscribe();
    if (this.disposed) return;
    this.safeFit();
    if (a.screen) this.term.write(a.screen);
    try {
      await invoke("pty_adopt", { id: this.id });
    } catch (e) {
      this.term.write(`\r\n\x1b[31m${t("сессия больше не существует")}: ${t(String(e))}\x1b[0m\r\n`);
      return;
    }
    if (this.disposed) return;
    invoke("pty_resize", { id: this.id, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
  }

  /** Экран со всем, что на нём есть, вместе с цветами — чтобы перенести вкладку в другое окно. */
  serialize(): string {
    try {
      return this.ser.serialize({ scrollback: 5000 });
    } catch {
      return "";
    }
  }

  /** Отдать сессию другому окну: отписываемся и убираем терминал, процесс не трогаем. */
  detach(): Adopt {
    const screen = this.serialize();
    this.disposed = true;
    this.ro.disconnect();
    window.removeEventListener("term-highlight", this.onHl);
    window.removeEventListener("term-font", this.onFont);
    window.removeEventListener("term-font-family", this.onFontFamily);
    window.removeEventListener("term-theme", this.onTheme);
    window.removeEventListener("term-right-click", this.onRightClickMode);
    this.sugg.dispose();
    this.inHl.dispose();
    this.unlisten.forEach((u) => u());
    this.term.dispose();
    return { id: this.id, screen, launched: this.launched };
  }

  private async start(opts: SpawnOpts) {
    await this.subscribe();
    // closed while subscribing: its pty_kill has already gone, a shell started now would be orphaned
    if (this.disposed) return;
    this.safeFit();
    try {
      this.launched = await invoke<Launched>("pty_spawn", { req: { id: this.id, ...opts, cols: this.term.cols, rows: this.term.rows } });
    } catch (e) {
      if (!this.disposed) this.term.write(`\x1b[31m${t("Не удалось запустить")} ${opts.program ?? "shell"}: ${t(String(e))}\x1b[0m\r\n`);
      return;
    }
    // closed while pty_spawn was running: nothing guarantees its pty_kill reached the backend after the spawn
    if (this.disposed) invoke("pty_kill", { id: this.id });
  }

  private safeFit() {
    // dispose() мог случиться, пока в очереди висел вызов ResizeObserver: у выброшенного терминала
    // рендерера уже нет, и чтение его размеров падало — в журнале это сотни одинаковых ошибок
    // «this._renderer.value.dimensions» (WebKit). Нулевая высота — та же история: мерить нечего.
    if (this.disposed || this.host.offsetParent === null || this.host.clientWidth < 2 || this.host.clientHeight < 2) return;
    try {
      this.fit.fit();
    } catch {
      /* рендерер ещё не готов (или уже выброшен) — размеры поправятся следующим вызовом */
    }
  }

  resize() {
    const { cols, rows } = this.term;
    this.safeFit();
    if (cols !== this.term.cols || rows !== this.term.rows)
      invoke("pty_resize", { id: this.id, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
  }

  send(text: string) {
    // процесс мог уже закончиться: «no such pty» — не ошибка интерфейса, писать её в журнал незачем
    return invoke("pty_write", { id: this.id, data: text }).catch((e) => {
      if (!String(e).includes("no such pty")) throw e;
    });
  }

  dispose() {
    this.disposed = true;
    this.ro.disconnect();
    window.removeEventListener("term-highlight", this.onHl);
    window.removeEventListener("term-font", this.onFont);
    window.removeEventListener("term-font-family", this.onFontFamily);
    window.removeEventListener("term-theme", this.onTheme);
    window.removeEventListener("term-right-click", this.onRightClickMode);
    this.sugg.dispose();
    this.inHl.dispose();
    this.unlisten.forEach((u) => u());
    invoke("pty_kill", { id: this.id });
    this.term.dispose();
  }
}
