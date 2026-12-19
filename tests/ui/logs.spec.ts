import { test, expect } from "./fixtures";

test("command, JS and promise errors reach the log; settings show path and size", async ({ app, page }) => {
  const secret = "sk-demo-SECRET-42";
  await app.view("settings");
  await expect(page.locator(".log-path")).toHaveText("/home/demo/.local/share/opsdeck/logs/opsdeck.log");
  await expect(page.locator(".log-size")).toHaveText(/^\d+(\.\d+)? (B|KB)$/);

  // A failing command whose arguments contain a secret: the log gets the command name and the
  // error text, never the arguments.
  await page.evaluate(() => {
    (window as any).__DEMO_OVERRIDES.settings_set = () => { throw "сервер настроек недоступен"; };
  });
  await page.locator('input[name="ai_api_key"]').fill(secret);
  await page.locator(".settings-save button[type=submit]").click();
  await expect(page.locator(".toast.err").last()).toContainText("сервер настроек недоступен");

  // Synthetic events: real uncaught errors fail the pageerror check in the fixture.
  await page.evaluate(() => {
    window.dispatchEvent(new ErrorEvent("error", {
      message: "demo-js-failure", filename: "app.ts", lineno: 42, colno: 7, error: new Error("demo-js-failure"),
    }));
    window.dispatchEvent(new PromiseRejectionEvent("unhandledrejection", {
      promise: Promise.resolve(), reason: new Error("demo-promise-failure"),
    }));
  });
  const logged = async () => (await app.calls("log_ui")).map((c) => String(c.args.message)).join("\n");
  await expect.poll(logged).toContain("command settings_set: сервер настроек недоступен");
  await expect.poll(logged).toContain("JS: demo-js-failure @ app.ts:42:7");
  await expect.poll(logged).toContain("Promise: Error: demo-promise-failure");
  expect(await logged()).not.toContain(secret);
  expect(JSON.stringify(await app.calls("log_ui"))).not.toContain(secret);

  await page.locator("[data-log=problems]").click();
  const view = page.locator(".log-view");
  await expect(view).toBeVisible();
  await expect(view).toContainText("command settings_set: сервер настроек недоступен");
  await expect(view).toContainText("JS: demo-js-failure");
  await expect(view).toContainText("Promise: Error: demo-promise-failure");
  expect(await view.textContent()).not.toContain(secret);

  await page.locator("[data-log=all]").click();
  await expect(view).toContainText("app started");
  await expect(view).toContainText("command settings_set: сервер настроек недоступен");
  const tails = await app.calls("logs_tail");
  expect(tails.map((c) => c.args.onlyProblems)).toEqual([true, false]);
  expect(tails[1].args.lines).toBe(300);
  await expect(page.locator(".log-size")).not.toHaveText(/^0 B$/);
});
