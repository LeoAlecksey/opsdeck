import { expect, test } from "./fixtures";

const PROJ = "/home/demo/projects/infra";

async function openProject(app: any, page: any, path = PROJ) {
  await app.view("code");
  await page.evaluate((p: string) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p } })), path);
  await expect(page.locator(".code-tree")).toContainText("main.tf");
}

test.describe("IDE tree: rename, copy, delete", () => {
  test("rename asks for a name and keeps the open tab on the file", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/outputs.tf" } })), PROJ);
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toBeVisible();
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Переименовать" }).click();
    await page.locator("dialog.ask input").fill("exports.tf");
    await page.locator("dialog.ask button[value=ok]").click();
    expect((await app.called("code_rename")).args).toEqual({ root: PROJ, from: `${PROJ}/outputs.tf`, to: `${PROJ}/exports.tf` });
    await expect(page.locator(".code-tab", { hasText: "exports.tf" })).toBeVisible();
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toHaveCount(0);
  });

  test("a name with a slash is refused", async ({ app, page }) => {
    await openProject(app, page);
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Переименовать" }).click();
    await page.locator("dialog.ask input").fill("../x.tf");
    await page.locator("dialog.ask button[value=ok]").click();
    expect(await app.calls("code_rename")).toHaveLength(0);
  });

  test("copy, then paste into a folder; a taken name gets «копия»", async ({ app, page }) => {
    await openProject(app, page);
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: /^Копировать$/ }).click();
    // paste next to the file: the name is taken
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Вставить" }).click();
    expect((await app.called("code_copy")).args).toEqual({ root: PROJ, from: `${PROJ}/outputs.tf`, to: `${PROJ}/outputs копия.tf` });
    // into a folder: the original name
    await page.locator(".ct-dir[data-p$='/helm'] > .ct-row").click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Вставить" }).click();
    await expect.poll(async () => (await app.calls("code_copy")).at(-1)?.args.to).toBe(`${PROJ}/helm/outputs.tf`);
  });

  test("delete asks first and closes the file's tab", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/outputs.tf" } })), PROJ);
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toBeVisible();
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Удалить файл" }).click();
    await expect(page.locator("dialog.ask")).toContainText("Корзины нет");
    await page.locator("dialog.ask button[value=cancel]").click();
    expect(await app.calls("code_delete")).toHaveLength(0);
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Удалить файл" }).click();
    await page.locator("dialog.ask button[value=ok]").click();
    expect((await app.called("code_delete")).args).toEqual({ root: PROJ, path: `${PROJ}/outputs.tf` });
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toHaveCount(0);
  });

  test("a normal click keeps the tree focused, so Del deletes the file", async ({ app, page }) => {
    await openProject(app, page);
    await page.locator('.ct-file[data-f$="/outputs.tf"]').click();
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toBeVisible();
    await page.keyboard.press("Delete");
    await expect(page.locator("dialog.ask")).toContainText("Удалить файл");
    await page.locator("dialog.ask button[value=ok]").click();
    expect((await app.called("code_delete")).args).toEqual({ root: PROJ, path: `${PROJ}/outputs.tf` });
    await expect(page.locator(".code-tab", { hasText: "outputs.tf" })).toHaveCount(0);
  });

  test("Ctrl+click selects files without opening them, Del deletes the whole set", async ({ app, page }) => {
    await openProject(app, page);
    const outputs = page.locator('.ct-file[data-f$="/outputs.tf"]');
    const vars = page.locator('.ct-file[data-f$="/variables.tf"]');
    await outputs.click({ modifiers: ["Control"] });
    await vars.click({ modifiers: ["Control"] });
    await expect(outputs).toHaveClass(/selected/);
    await expect(vars).toHaveClass(/selected/);
    await expect(page.locator(".code-tab")).toHaveCount(0);
    await page.keyboard.press("Delete");
    await expect(page.locator("dialog.ask")).toContainText("Удалить файлы (2)");
    await expect(page.locator("dialog.ask")).toContainText("outputs.tf");
    await expect(page.locator("dialog.ask")).toContainText("variables.tf");
    await page.locator("dialog.ask button[value=ok]").click();
    await expect.poll(async () => (await app.calls("code_delete")).map((c: any) => c.args.path).sort())
      .toEqual([`${PROJ}/outputs.tf`, `${PROJ}/variables.tf`]);
  });

  test("Shift+click takes the range from the clicked file, right-click deletes it", async ({ app, page }) => {
    await openProject(app, page);
    const outputs = page.locator('.ct-file[data-f$="/outputs.tf"]');
    const vars = page.locator('.ct-file[data-f$="/variables.tf"]');
    await vars.click(); // обычный клик — опора диапазона, файл открывается
    await outputs.click({ modifiers: ["Shift"] });
    await expect(vars).toHaveClass(/selected/);
    await expect(outputs).toHaveClass(/selected/);
    await outputs.click({ button: "right" });
    await page.locator(".ctx-item", { hasText: "Удалить файлы (2)" }).click();
    await expect(page.locator("dialog.ask")).toContainText("Удалить файлы (2)");
    await page.locator("dialog.ask button[value=ok]").click();
    await expect.poll(async () => (await app.calls("code_delete")).map((c: any) => c.args.path).sort())
      .toEqual([`${PROJ}/outputs.tf`, `${PROJ}/variables.tf`]);
  });
});

test.describe("IDE: lines not pushed yet", () => {
  // видно, что ещё не ушло в удалённую ветку, прямо в редакторе (из пожеланий)
  test("the lines git reports as unpushed are marked, another file stays clean", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    await expect(page.locator(".cm-content")).toContainText('module "cluster"');
    expect((await app.called("code_unpushed")).args).toEqual({ root: PROJ, file: "main.tf" });
    // ханки 2–3 и 6 из git diff --unified=0
    await expect.poll(async () => page.locator(".cm-line.cm-unpushed").count()).toBe(3);
    const marked = await page.locator(".cm-content .cm-line").evaluateAll((els) =>
      els.map((e, i) => (e.classList.contains("cm-unpushed") ? i + 1 : 0)).filter(Boolean));
    expect(marked).toEqual([2, 3, 6]);

    // в другом файле ничего не помечено
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/variables.tf" } })), PROJ);
    await expect.poll(async () => page.locator(".cm-line.cm-unpushed").count()).toBe(0);
  });
});

test.describe("IDE keys on the Russian layout", () => {
  test("Ctrl+F opens the search, Ctrl+S saves (physical keys, not letters)", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    await expect(page.locator(".cm-content")).toContainText('module "cluster"');
    await page.locator(".cm-content").click();
    const press = (key: string, code: string) => page.evaluate(([k, c]) => {
      const t = document.querySelector(".cm-content")!;
      t.dispatchEvent(new KeyboardEvent("keydown", { key: k, code: c, ctrlKey: true, bubbles: true, cancelable: true }));
    }, [key, code]);
    await press("а", "KeyF");
    await expect(page.locator(".cm-search")).toBeVisible();
    await page.keyboard.press("Escape");
    await page.keyboard.type("# changed\n");
    await press("ы", "KeyS");
    await app.called("code_write");
  });

  test("Ctrl+F with the focus in the tree also opens the search", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    await expect(page.locator(".cm-content")).toContainText('module "cluster"');
    await page.locator(".ct-dir[data-p$='/helm'] > .ct-row").click();
    await page.keyboard.press("Control+KeyF");
    await expect(page.locator(".cm-search")).toBeVisible();
    // поле поиска получает фокус: печатать можно сразу, не кликая в него
    await page.keyboard.type("cluster");
    await expect(page.locator(".cm-search input[name=search]")).toHaveValue("cluster");
  });
});

test.describe("IDE: in-file search popup", () => {
  test("a popup with a match counter, Enter navigation and Ctrl+H replace", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    await expect(page.locator(".cm-content")).toContainText('module "cluster"');
    await page.locator(".cm-content").click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+KeyF");
    const panel = page.locator(".cm-search");
    await expect(panel).toBeVisible();
    const input = panel.locator("input[name=search]");
    await expect(input).toBeFocused();
    await input.fill("cluster");
    await expect(panel.locator(".cf-count")).toHaveText("3");
    await page.keyboard.press("Enter");
    await expect(panel.locator(".cf-count")).toHaveText("1/3");
    await page.keyboard.press("Enter");
    await expect(panel.locator(".cf-count")).toHaveText("2/3");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();

    await page.keyboard.press("Control+KeyH");
    await expect(panel).toBeVisible();
    await expect(panel.locator(".cf-replace")).toBeVisible();
    await expect(panel.locator("input[name=replace]")).toBeFocused();
    const re = panel.locator("[data-cf=re]");
    await expect(re).toHaveAttribute("aria-pressed", "false");
    await re.click();
    await expect(re).toHaveAttribute("aria-pressed", "true");
  });
});

test.describe("IDE: all occurrences", () => {
  test("selected text highlights the other matches and Ctrl+Shift+L edits them all", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    const content = page.locator(".cm-content");
    await expect(content).toContainText('module "cluster"');
    await content.click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+KeyF");
    await page.locator(".cm-search input[name=search]").fill("cluster");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    // ещё два вхождения подсвечены, пока выделено первое
    await expect(page.locator(".cm-selectionMatch")).toHaveCount(2);
    await page.keyboard.press("Control+Shift+KeyL");
    await page.keyboard.type("pool");
    await expect(content).toContainText('module "pool"');
    await expect(content).toContainText("./modules/k8s-pool");
    await expect(content).toContainText("module.pool.kubeconfig");
    await expect(content).not.toContainText("cluster");
  });

  test("the shortcut works on the Russian layout and from a cursor inside a word", async ({ app, page }) => {
    await openProject(app, page);
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
    const content = page.locator(".cm-content");
    await expect(content).toContainText('module "cluster"');
    await content.click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+KeyF");
    await page.locator(".cm-search input[name=search]").fill("cluster");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    // стрелка сворачивает выделение в курсор внутри слова — Ctrl+Shift+L должен взять слово целиком
    await page.keyboard.press("ArrowLeft");
    await content.evaluate((el) => el.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Д", code: "KeyL", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true,
    })));
    await page.keyboard.type("pool");
    await expect(content).toContainText('module "pool"');
    await expect(content).toContainText("./modules/k8s-pool");
    await expect(content).toContainText("module.pool.kubeconfig");
    await expect(content).not.toContainText("cluster");
  });
});

test.describe("IDE console follows the project", () => {
  test("opening another folder types cd into the idle shell", async ({ app, page }) => {
    await openProject(app, page);
    await page.getByRole("button", { name: "▭ консоль" }).click();
    await expect(page.locator(".code-console")).toBeVisible();
    await app.called("pty_spawn");
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/helm" } })), PROJ);
    await expect.poll(async () => (await app.calls("pty_write")).map((c) => c.args.data).join("")).toContain(`cd -- ${PROJ}/helm\r`);
    await expect(page.locator(".cc-cwd")).toHaveText(`${PROJ}/helm`);
  });

  test("a busy console is left alone", async ({ app, page }) => {
    await openProject(app, page);
    await page.getByRole("button", { name: "▭ консоль" }).click();
    await app.called("pty_spawn");
    // OSC 133: a prompt, a typed command and its output have started → a program is running
    const id = (await app.calls("pty_spawn")).at(-1)!.args.req as { id: string };
    const osc = (s: string) => btoa(`\x1b]133;${s}\x07`);
    for (const m of ["A", "B", "E;" + btoa("sleep 100"), "C"]) await app.emit(`pty-data-${id.id}`, osc(m));
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/helm" } })), PROJ);
    await expect(page.locator(".toast, #toasts")).toContainText("sleep 100");
    expect((await app.calls("pty_write")).map((c) => c.args.data).join("")).not.toContain("cd --");
  });
});

test.describe("IDE → AI", () => {
  test("the project context goes to the AI panel", async ({ app, page }) => {
    await openProject(app, page);
    let sent = "";
    await page.evaluate(() => window.addEventListener("send-to-ai", (e) => { (window as any).__sent = (e as CustomEvent<string>).detail; }));
    await page.getByRole("button", { name: "⇢ AI ▾" }).click();
    await page.locator(".ctx-item", { hasText: "О проекте" }).click();
    await expect.poll(() => page.evaluate(() => (window as any).__sent ?? "")).toContain("Проект «infra»");
    sent = await page.evaluate(() => (window as any).__sent);
    expect(sent).toContain("feature/monitoring");
    expect(sent).toContain("main.tf");
  });
});

test.describe("IDE: standard shortcuts on any layout", () => {
  const press = (page: import("@playwright/test").Page, key: string, code: string, shift = false) =>
    page.evaluate(([k, c, sh]) => {
      document.querySelector(".cm-content")!.dispatchEvent(
        new KeyboardEvent("keydown", { key: k as string, code: c as string, ctrlKey: true, shiftKey: !!sh, bubbles: true, cancelable: true }));
    }, [key, code, shift] as const);

  test("Ctrl+Z and Ctrl+Shift+Z work with a Russian layout (#79)", async ({ app, page }) => {
    await app.view("code");
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p } })), "/home/demo/projects/infra/main.tf");
    await expect(page.locator(".cm-content")).toContainText('module "cluster"');
    await page.locator(".cm-content").click();
    await page.keyboard.type("# добавил строку");
    await expect(page.locator(".cm-content")).toContainText("# добавил строку");
    // "я" is what Ctrl+Z types on the Russian layout
    await press(page, "я", "KeyZ");
    await expect(page.locator(".cm-content")).not.toContainText("# добавил строку");
    await press(page, "Я", "KeyZ", true);
    await expect(page.locator(".cm-content")).toContainText("# добавил строку");
    // Ctrl+Y redoes too, also by the physical key
    await press(page, "я", "KeyZ");
    await press(page, "н", "KeyY");
    await expect(page.locator(".cm-content")).toContainText("# добавил строку");
  });

  test("Ctrl+A selects the whole file on any layout", async ({ app, page }) => {
    await app.view("code");
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p } })), "/home/demo/projects/infra/main.tf");
    await expect(page.locator(".cm-content")).toContainText("terraform");
    await page.locator(".cm-content").click();
    await press(page, "ф", "KeyA");
    expect(await page.evaluate(() => (window.getSelection()?.toString() ?? "").length)).toBeGreaterThan(100);
  });
});

test.describe("Ctrl+W closes a tab, not the window (#79)", () => {
  test("IDE: the open file closes", async ({ app, page }) => {
    await app.view("code");
    for (const f of ["main.tf", "variables.tf"]) {
      await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p } })), `/home/demo/projects/infra/${f}`);
      // Pin each file: unmodified preview tabs are intentionally reused.
      const tab = page.locator(".code-tab.active", { hasText: f });
      await expect(tab).toBeVisible();
      await tab.dblclick();
    }
    await expect(page.locator(".code-tab")).toHaveCount(2);
    await page.keyboard.press("Control+KeyW");
    await expect(page.locator(".code-tab")).toHaveCount(1);
  });

  test("terminal: the pane closes", async ({ app, page }) => {
    await app.view("terminal");
    await page.keyboard.press("Control+Shift+KeyD");
    await expect(page.locator(".term-host:not([hidden]) .pane")).toHaveCount(2);
    await page.keyboard.press("Control+KeyW");
    await expect(page.locator(".term-host:not([hidden]) .pane")).toHaveCount(1);
  });
});

test.describe("IDE: search across the project", () => {
  const openProj = async (app: any, page: any) => {
    await app.view("code");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra" } })));
    await expect(page.locator(".code-tree")).toContainText("main.tf");
  };

  test("hits are grouped by file and a click opens the line", async ({ app, page }) => {
    await openProj(app, page);
    await page.locator("[data-a=find]").click();
    await page.locator(".cf-q").fill("module");
    await expect(page.locator(".cf-file")).toHaveCount(1);
    await expect(page.locator(".cf-state")).toContainText("в 1 файлах");
    const call = await app.called("code_search");
    expect(call.args).toMatchObject({ root: "/home/demo/projects/infra", regex: false, caseSensitive: false });
    await page.locator(".cf-hit").first().click();
    await expect(page.locator(".code-tab", { hasText: "main.tf" })).toBeVisible();
  });

  test("the regex and case switches reach the backend; Escape closes", async ({ app, page }) => {
    await openProj(app, page);
    await page.locator("[data-a=find]").click();
    await page.locator(".cf-q").fill("modu.e");
    await expect(page.locator(".cf-state")).toContainText("ничего не найдено");
    await page.locator(".cf-re").check();
    await expect(page.locator(".cf-file")).toHaveCount(1);
    await expect.poll(async () => (await app.calls("code_search")).at(-1)?.args.regex).toBe(true);
    await page.locator(".cf-q").press("Escape");
    await expect(page.locator(".code-find")).toBeHidden();
  });
});

test.describe("IDE: several projects (#79)", () => {
  test("switching keeps each project's open files", async ({ app, page }) => {
    await app.view("code");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra" } })));
    await expect(page.locator(".code-tree")).toContainText("main.tf");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra/main.tf" } })));
    await expect(page.locator(".code-tab", { hasText: "main.tf" })).toBeVisible();

    // a second project: its own tree and no tabs from the first one
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra/helm" } })));
    await expect(page.locator(".code-proj-chip")).toHaveCount(2);
    await expect(page.locator(".code-proj-chip.active")).toContainText("helm");
    await expect(page.locator(".code-tab")).toHaveCount(0);

    // back to the first: the file is open again
    await page.locator(".code-proj-chip", { hasText: "infra" }).first().click();
    await expect(page.locator(".code-proj-chip.active")).toContainText("infra");
    await expect(page.locator(".code-tab", { hasText: "main.tf" })).toBeVisible();
  });

  test("a project can be closed by its ×", async ({ app, page }) => {
    await app.view("code");
    for (const p of ["/home/demo/projects/infra", "/home/demo/projects/infra/helm"]) {
      await page.evaluate((x) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: x } })), p);
      await expect(page.locator(".code-tree .ct-row").first()).toBeVisible();
    }
    await expect(page.locator(".code-proj-chip")).toHaveCount(2);
    await page.locator(".code-proj-chip", { hasText: "helm" }).locator(".x").click();
    await expect(page.locator(".code-projects")).toBeHidden(); // one project left: the row hides
    await expect(page.locator(".code-proj")).toContainText("infra");
  });

  test("switching away from unsaved edits asks first", async ({ app, page }) => {
    await app.view("code");
    for (const p of ["/home/demo/projects/infra/helm", "/home/demo/projects/infra"]) {
      await page.evaluate((x) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: x } })), p);
      await expect(page.locator(".code-tree .ct-row").first()).toBeVisible();
    }
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra/main.tf" } })));
    await page.locator(".code-editor .cm-content").click();
    await page.keyboard.type("# draft");

    await page.locator(".code-proj-chip", { hasText: "helm" }).click();
    await page.locator("dialog.ask button[value=cancel]").click();
    await expect(page.locator(".code-proj-chip.active")).toContainText("infra");
    await expect(page.locator(".code-tab.dirty", { hasText: "main.tf" })).toBeVisible();

    await page.locator(".code-proj-chip", { hasText: "helm" }).click();
    await page.locator("dialog.ask button[value=ok]").click();
    await expect(page.locator(".code-proj-chip.active")).toContainText("helm");
  });

  test("closing the current project closes its files too", async ({ app, page }) => {
    await app.view("code");
    for (const p of ["/home/demo/projects/infra/helm", "/home/demo/projects/infra"]) {
      await page.evaluate((x) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: x } })), p);
      await expect(page.locator(".code-tree .ct-row").first()).toBeVisible();
    }
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/infra/main.tf" } })));
    await expect(page.locator(".code-tab", { hasText: "main.tf" })).toBeVisible();

    // an unsaved edit asks first; «cancel» keeps the project and the file
    await page.locator(".code-editor .cm-content").click();
    await page.keyboard.type("# draft");
    await page.locator(".code-proj-chip.active .x").click();
    await page.locator("dialog.ask button[value=cancel]").click();
    await expect(page.locator(".code-tab", { hasText: "main.tf" })).toBeVisible();
    await expect(page.locator(".code-proj-chip")).toHaveCount(2);

    await page.locator(".code-proj-chip.active .x").click();
    await page.locator("dialog.ask button[value=ok]").click();
    await expect(page.locator(".code-proj")).toContainText("helm");
    await expect(page.locator(".code-tab")).toHaveCount(0);
  });
});

test("IDE: Ctrl+= / Ctrl+− / Ctrl+0 change the editor font", async ({ app, page }) => {
  await openProject(app, page);
  await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
  await page.locator(".code-editor .cm-content").click();
  const font = () => page.locator(".code-editor .cm-editor").evaluate((el) => getComputedStyle(el).fontSize);
  expect(await font()).toBe("13px");
  await page.keyboard.press("Control+Equal");
  await expect.poll(font).toBe("14.3px");
  await page.keyboard.press("Control+Minus");
  await page.keyboard.press("Control+Minus");
  await expect.poll(font).toBe("11.7px");
  await page.keyboard.press("Control+Digit0");
  await expect.poll(font).toBe("13px");
});

test("IDE on the Russian layout: Ctrl+Ъ indents, Ctrl+С / Ctrl+М copy and paste", async ({ app, page }) => {
  await openProject(app, page);
  await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p + "/main.tf" } })), PROJ);
  const content = page.locator(".code-editor .cm-content");
  await content.click();
  const press = (key: string, code: string) =>
    content.evaluate((el, a) => el.dispatchEvent(new KeyboardEvent("keydown", { key: a.key, code: a.code, ctrlKey: true, bubbles: true, cancelable: true })), { key, code });
  const first = () => page.locator(".code-editor .cm-line").first().textContent();
  const was = await first();
  await page.keyboard.press("Control+Home");
  await press("ъ", "BracketRight"); // indentMore
  await expect.poll(first).toBe("  " + was);

  await page.keyboard.press("Shift+End");
  await press("с", "KeyC");
  await expect.poll(async () => (await app.calls("clip_write")).length).toBeGreaterThan(0);
  await app.override("clip_read", "pasted-ru");
  await page.keyboard.press("End");
  await press("м", "KeyV");
  await expect.poll(first).toContain("pasted-ru");
});
