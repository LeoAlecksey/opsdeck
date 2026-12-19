import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

/** Backend events of one name that still have a listener (the fake backend tracks unlisten). */
const listeners = (page: Page, event: string) =>
  page.evaluate((e) => ((window as any).__demoListeners[e] ?? []).length, event);

async function turnOff(page: Page, mod: string) {
  await page.click(".modules-btn");
  await page.locator(`.modules-pop input[data-mod="${mod}"]`).uncheck();
  await page.keyboard.press("Escape");
  await expect(page.locator(`#sidebar button[data-view="${mod}"]`)).toBeHidden();
}

async function turnOn(page: Page, mod: string) {
  await page.click(".modules-btn");
  await page.locator(`.modules-pop input[data-mod="${mod}"]`).check();
  await page.keyboard.press("Escape");
  await expect(page.locator(`#sidebar button[data-view="${mod}"]`)).toBeVisible();
}

test.describe("section lifecycle", () => {
  test("a turned-off module drops its section and backend listeners; turning it on mounts it again", async ({ app, page }) => {
    await app.view("vault");
    await expect(page.locator("section.view .kp-body")).toHaveCount(1);
    await expect.poll(() => listeners(page, "kp-locked")).toBeGreaterThan(0);

    await turnOff(page, "vault");
    await expect(page.locator("section.view .kp-body")).toHaveCount(0);
    await expect.poll(() => listeners(page, "kp-locked")).toBe(0);

    await turnOn(page, "vault");
    await app.view("vault");
    await expect(page.locator("section.view .kp-body")).toHaveCount(1);
    await expect.poll(() => listeners(page, "kp-locked")).toBeGreaterThan(0);
  });

  test("turning Kubernetes off stops the live watch", async ({ app, page }) => {
    await app.view("k8s");
    await page.locator(".ctx-item", { has: page.locator(".ctx-name", { hasText: "prod-eu" }) }).click();
    const id = ((await app.called("k8s_watch_start")).args as { id: string }).id;

    await turnOff(page, "k8s");
    await expect.poll(async () => (await app.calls("k8s_watch_stop")).some((c) => (c.args as { id: string }).id === id)).toBe(true);
    await expect(page.locator("section.view.k8s")).toHaveCount(0);
  });

  test("a remounted section registers its palette entries once", async ({ app, page }) => {
    await app.view("db");
    await turnOff(page, "db");
    await turnOn(page, "db");
    await app.view("db");

    await page.keyboard.press("Control+Shift+KeyP");
    await page.locator(".palette input").fill("Новое подключение");
    await expect(page.locator(".palette-item", { hasText: "Новое подключение к базе" })).toHaveCount(1);
  });

  test("turning web panels off hides the native page", async ({ app, page }) => {
    await app.view("web");
    await page.locator(".card", { hasText: "Grafana" }).locator("[data-act=open]").click();
    await app.called("web_embed_show");
    const hides = (await app.calls("web_embed_hide")).length;

    await turnOff(page, "web");
    await expect.poll(async () => (await app.calls("web_embed_hide")).length).toBeGreaterThan(hides);
    await expect(page.locator("section.view.web")).toHaveCount(0);
  });

  test("the IDE unmounts when turned off and restores open tabs with unsaved edits", async ({ app, page }) => {
    await app.view("code");
    const file = "/home/demo/projects/infra/main.tf";
    await page.evaluate((path) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path } })), file);
    const tab = page.locator("section.view .code-tab", { hasText: "main.tf" });
    await expect(tab).toBeVisible();
    await page.locator("section.view .code-editor .cm-content").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type("\n# unsaved lifecycle edit");
    await expect(tab).toHaveClass(/dirty/);
    const readsBefore = (await app.calls("code_read")).length;

    await turnOff(page, "code");
    await expect(page.locator("section.view.code-view")).toHaveCount(0);
    await expect(page.locator("section.view .code-tab")).toHaveCount(0);

    await turnOn(page, "code");
    await app.view("code");
    const restored = page.locator("section.view .code-tab", { hasText: "main.tf" });
    await expect(restored).toBeVisible();
    await expect(restored).toHaveClass(/dirty/);
    await expect(page.locator("section.view .code-editor .cm-content")).toContainText("# unsaved lifecycle edit");
    expect((await app.calls("code_read")).length, "the restored tab is not re-read from disk").toBe(readsBefore);

    await page.locator("section.view .code-editor .cm-content").click();
    await page.keyboard.press("Control+KeyS");
    expect((await app.called("code_write")).args.text as string).toContain("# unsaved lifecycle edit");
    await expect(restored).not.toHaveClass(/dirty/);
  });

  test("notes unmount cleanly and restore the open draft without re-reading it", async ({ app, page }) => {
    await app.view("notes");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-note", { detail: { path: (window as any).__DEMO_NOTE } })));
    await expect(page.locator(".note-view")).toContainText("Перезапуск воркера shop");
    await page.locator("[data-m=edit]").click();
    const editor = page.locator(".note-editor");
    await editor.click();
    await editor.press("End");
    await editor.pressSequentially("\nнесохранённая правка");
    await expect(page.locator("section.view.note-dirty")).toHaveCount(1);
    await expect.poll(() => listeners(page, "ide-open-file")).toBeGreaterThan(0);
    const readsBefore = (await app.calls("note_read")).length;

    await turnOff(page, "notes");
    await expect(page.locator("section.view.notes")).toHaveCount(0);
    await expect.poll(() => listeners(page, "ide-open-file")).toBe(0);

    await turnOn(page, "notes");
    await app.view("notes");
    await expect.poll(() => listeners(page, "ide-open-file")).toBe(1);
    await expect(page.locator(".note-path")).toContainText("Перезапуск воркера");
    await expect(page.locator(".note-editor")).toBeVisible();
    await expect(page.locator(".note-editor")).toHaveValue(/несохранённая правка/);
    await expect(page.locator("section.view.note-dirty")).toHaveCount(1);
    expect((await app.calls("note_read")).length, "the restored note is not re-read from disk").toBe(readsBefore);

    await page.locator(".note-editor").press("Control+KeyS");
    expect((await app.called("note_write")).args.content as string).toContain("несохранённая правка");
    await expect(page.locator("section.view.note-dirty")).toHaveCount(0);
  });
});
