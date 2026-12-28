import { test as base, expect, type Page } from "@playwright/test";
import { fileURLToPath } from "node:url";

export type Call = { cmd: string; args: Record<string, unknown> };
const ALL = ["terminal", "k8s", "web", "alerts", "net", "ssh", "monitor", "sftp", "yc", "code", "db", "notes", "tasks", "vault", "winbox", "agent", "openclaw"];

/** Options for the fake backend, set per test with `test.use({ demo: {...} })`. */
// lang "auto": opsdeck.lang is not set (a fresh install), the storage is cleared only on the first
// load of the tab, so page.reload() is a restart of the app with what it saved
export type Demo = { lang?: "ru" | "en" | "auto"; modules?: string[] | null; overrides?: Record<string, unknown>;
  /** Метка окна: «pop-<раздел>» открывает страницу как вынесенное окно одного раздела. */
  win?: string;
  /** Окружение окна (profile.rs); `picker: true` — окно выбора окружения при запуске. */
  profile?: Record<string, unknown> };

export const test = base.extend<{ demo: Demo; app: App }>({
  demo: [{}, { option: true }],
  // auto: every test gets the app with the fake backend, even if it only asks for `page`
  app: [async ({ page, demo }, use) => {
    const errors: string[] = [];
    page.on("pageerror", (e) => { errors.push(e.message); console.log("pageerror:", e.message, e.stack?.split("\n")[1] ?? ""); });
    page.on("console", (m) => { if (m.type() === "error") console.log("console.error:", m.text()); });
    // from before the first request: a lazy chunk test must see what the start itself loaded
    const requests: string[] = [];
    page.on("request", (r) => requests.push(new URL(r.url()).pathname));
    await page.addInitScript(({ lang, modules, overrides, win, profile }) => {
      (window as any).__DEMO_LANG = lang;
      (window as any).__DEMO_PROFILE = profile;
      (window as any).__DEMO_OVERRIDES = overrides;
      (window as any).__DEMO_WIN = win;
      try {
        if (lang === "auto" && sessionStorage.getItem("demo.started")) return;
        sessionStorage.setItem("demo.started", "1");
        localStorage.clear();
        if (modules) localStorage.setItem("opsdeck.modules", JSON.stringify(modules));
      } catch { /* ignore */ }
    }, { lang: demo.lang ?? "ru", modules: demo.modules === undefined ? ALL : demo.modules, overrides: demo.overrides ?? {}, win: demo.win ?? "main", profile: demo.profile ?? null });
    await page.addInitScript({ path: fileURLToPath(new URL("./mock.js", import.meta.url)) });
    await page.goto("/");
    // вынесенное окно боковой колонки не имеет: ждём сам раздел
    if (demo.win?.startsWith("pop-")) await expect(page.locator("#views .view:not([hidden])")).toBeVisible();
    // окно выбора окружения: ни боковой колонки, ни разделов
    else if (demo.profile?.picker) await expect(page.locator(".picker .profile-row").first()).toBeVisible();
    else await expect(page.locator("#sidebar button[data-view]:visible").first()).toBeVisible();
    const app = new App(page, requests);
    await use(app);
    expect(errors, "uncaught errors in the page").toEqual([]);
  }, { auto: true }],
});
export { expect };

export class App {
  constructor(readonly page: Page, private readonly requests: string[] = []) {}
  /** The dev server serves every source module separately: was this one requested since the page started loading? */
  loaded(file: string) {
    return this.requests.includes(`/src/modules/${file}`);
  }
  /** Was exactly this path requested since the page started loading? */
  requested(path: string) {
    return this.requestIndex(path) >= 0;
  }
  /** Position of the request among all requests (-1: never); compare to see what loaded first. */
  requestIndex(path: string) {
    return this.requests.indexOf(path);
  }
  /** Open a section by its sidebar button. */
  async view(id: string) {
    await this.page.click(`#sidebar button[data-view="${id}"]`);
    await expect(this.page.locator(`#sidebar button[data-view="${id}"]`)).toHaveClass(/active/);
    // a lazy section (IDE) loads its module on the first open
    await expect(this.page.locator("section.view:not([hidden]) .view-loading")).toHaveCount(0);
  }
  /** Backend calls made so far (optionally only one command). */
  async calls(cmd?: string): Promise<Call[]> {
    const all: Call[] = await this.page.evaluate(() => (window as any).__calls);
    return cmd ? all.filter((c) => c.cmd === cmd) : all;
  }
  /** Wait until the frontend has called `cmd` (and return the last such call). */
  async called(cmd: string, timeout = 5000): Promise<Call> {
    await expect.poll(async () => (await this.calls(cmd)).length, { timeout, message: `${cmd} was not called` }).toBeGreaterThan(0);
    return (await this.calls(cmd)).at(-1)!;
  }
  /** Make the fake backend answer `cmd` with `value` from now on. */
  async override(cmd: string, value: unknown) {
    await this.page.evaluate(([c, v]) => { (window as any).__DEMO_OVERRIDES[c] = v; }, [cmd, value] as const);
  }
  async emit(event: string, payload: unknown) {
    await this.page.evaluate(([e, p]) => (window as any).__demoEmit(e, p), [event, payload] as const);
  }
  /** Text currently shown in the active terminal (xterm DOM renderer rows). */
  terminalText() {
    return this.page.locator(".term-host:not([hidden]) .xterm-rows").first();
  }
}
