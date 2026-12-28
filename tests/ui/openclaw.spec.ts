import { test, expect } from "./fixtures";

test("Independent Gateways, Control UI and profile switching", async ({app,page}) => {
  expect(app.loaded("openclaw.ts")).toBe(false);
  await app.view("openclaw");
  const oc = page.locator(".oc");
  const click = (name: string) => oc.getByRole("button",{name,exact:true}).click();
  for (const name of ["demo-a","demo-b"]) {
    await click("Добавить сервер");
    await oc.locator('[name=name]').fill(name);
    await click("Применить");
    await click("Запустить");
    await expect(oc.locator(".selected .oc-ready")).toBeVisible();
  }
  await expect(oc.locator(".oc-ready")).toHaveCount(2);
  await click("Выбрать");
  await click("Control UI");
  await app.called("openclaw_open_dashboard");
  expect(JSON.stringify(await app.calls("openclaw_open_dashboard"))).not.toMatch(/token|browserUrl/i);
  await click("Остановить");
  await expect(oc.locator(".oc-ready")).toHaveCount(1);
  await click("Изменить");
  await oc.locator('[name=provider]').selectOption("local");
  await click("Применить");
  await click("Модели ИИ");
  await click("Синхронизировать ИИ");
  await page.locator("dialog.ask button[value=ok]").click();
  await app.called("openclaw_ai_sync");
});

test("Agent, skill and update actions require explicit submission", async ({app,page}) => {
  await app.view("openclaw");
  const oc=page.locator(".oc");
  const click=(name:string)=>oc.getByRole("button",{name,exact:true}).click();
  const confirm=()=>page.locator("dialog.ask button[value=ok]").click();
  await click("Добавить сервер");
  await oc.locator('[name=name]').fill("demo");
  await click("Применить");
  await click("Агенты");
  await click("Добавить агента");
  await oc.locator('[name=agent]').fill("example");
  await oc.locator('[name=workspace]').fill("/srv/demo");
  await click("Применить");
  await expect(oc.locator(".oc-list")).toContainText("example");
  await click("Удалить");
  await confirm();
  await expect(oc.locator(".oc-list")).not.toContainText("example");
  await click("Навыки");
  await click("Отключить");
  await click("Включить");
  await click("Установить навык");
  await oc.locator('[name=source]').fill("@demo/example");
  await oc.locator('[name=acknowledge]').check();
  await click("Применить");
  await confirm();
  await expect(oc.locator(".oc-list")).toContainText("@demo/example");
  await click("Обновить навыки");
  await oc.locator('[name=all]').check();
  await click("Применить");
  await click("Обновления");
  await click("Проверить версию");
  await expect(oc.locator(".oc-feedback")).toContainText("update_status");
  await click("План обновления");
  await click("Применить");
  await expect(oc.locator(".oc-feedback")).toContainText("update_dry_run");
  await click("Обновить OpenClaw");
  await click("Применить");
  await confirm();
  await expect(oc.locator(".oc-feedback")).toContainText("update_run");
});

test.describe("Detached OpenClaw",()=>{
  test.use({demo:{win:"pop-openclaw"}});
  test("external profile does not expose local CLI actions",async ({page,app})=>{
    const oc=page.locator(".oc");
    await oc.locator('[data-oc=new]').click();
    await oc.locator('[name=name]').fill("demo");
    await oc.locator('[name=mode]').selectOption("external");
    await oc.locator('[name=gateway_url]').fill("https://demo.local");
    await oc.locator('[type=submit]').click();
    await expect(oc.locator('[data-oc=dashboard]')).toBeVisible();
    await expect(oc.locator('[data-oc=start], [data-key=agents], [data-key=updates]')).toHaveCount(0);
    expect(await app.calls("openclaw_action")).toEqual([]);
    await oc.locator('[data-oc=delete]').click();
    await page.locator("dialog.ask button[value=ok]").click();
    await expect(oc.getByText("Подключите первый сервер")).toBeVisible();
  });
});

test.describe("OpenClaw status in English", () => {
  test.use({ demo: { lang: "en" } });
  test("clears the translated busy indicator after a real asynchronous refresh", async ({ app, page }) => {
    await app.view("openclaw");
    const oc = page.locator(".oc");
    await oc.locator("[data-oc=new]").click();
    await oc.locator("[name=name]").fill("Lab");
    await oc.locator("[type=submit]").click();
    await expect(oc.locator(".selected")).toContainText("Lab");
    await expect(oc.locator(".oc-feedback")).toBeEmpty();
  });
});

test("chat keeps agent sessions separate, escapes output and restores history", async ({app,page})=>{
  await app.view("openclaw");
  const oc=page.locator(".oc");
  await oc.locator("[data-oc=new]").click();
  await oc.locator("[name=name]").fill("Lab");
  await oc.locator("[type=submit]").click();
  await app.override("openclaw_action",[{id:"main"},{id:"demo"}]);
  await oc.locator("[data-key=agents]").click();
  await oc.locator('[data-oc=talk][data-key=demo]').click();
  const input=oc.locator(".oc-message");
  await expect(oc.locator(".oc-agent")).toHaveValue("demo");
  const loads = async () => (await app.calls("openclaw_action")).filter(c=>c.args.operation==="agents").length;
  expect(await loads()).toBe(1);
  await input.fill("<img src=x>");
  await input.press("Shift+Enter");
  await input.pressSequentially("two");
  await input.press("Enter");
  await expect(oc.locator(".oc-transcript")).toContainText("Demo <img src=x>");
  await expect(oc.locator(".oc-transcript img")).toHaveCount(0);
  await input.fill("next");
  await oc.locator("[data-chat=send]").click();
  await expect(oc.locator(".oc-transcript")).toContainText("Demo next");
  const calls=await app.calls("openclaw_chat_send");
  expect(calls[0].args.message).toBe("<img src=x>\ntwo");
  expect(calls[0].args.session).toEqual(calls[1].args.session);
  await oc.locator(".oc-agent").selectOption("main");
  await expect(oc.locator(".oc-transcript")).not.toContainText("next");
  await oc.locator(".oc-agent").selectOption("demo");
  await oc.locator("[data-chat=new]").click();
  await input.fill("other");
  await oc.locator("[data-chat=new]").click();
  await expect(input).toHaveValue("");
  await oc.getByText("Черновик · other").click();
  await expect(input).toHaveValue("other");
  await oc.locator(".oc-agent").selectOption("main");
  await oc.locator(".oc-agent").selectOption("demo");
  await expect(input).toHaveValue("other");
  await input.press("Enter");
  await expect(oc.locator(".oc-transcript")).toContainText("Demo other");
  expect((await app.calls("openclaw_chat_send"))[2].args.session).not.toEqual(calls[0].args.session);
  await oc.locator("[data-key=overview]").click();
  await oc.locator("[data-key=chat]").click();
  await expect(oc.locator("[data-chat=thread]")).toHaveCount(2);
  expect(await loads()).toBe(2);
  const search=oc.locator(".oc-search");
  await search.fill("DEMO NeXt");
  await expect(oc.locator("[data-chat=thread]")).toHaveCount(1);
  await expect(oc.locator("[data-chat=thread]")).toContainText("<img src=x>");
  await search.fill("несуществующий");
  await expect(oc.locator("nav")).toContainText("Совпадений нет");
  await search.fill("");
  await expect(oc.locator("[data-chat=thread]")).toHaveCount(2);
  for (const icon of [oc.locator("h2 .oc-icon"), page.locator("#sidebar [data-view=openclaw] .oc-icon")]) {
    await expect(icon).toBeVisible();
    expect(await icon.evaluate(el=>getComputedStyle(el).stroke===getComputedStyle(el.parentElement!).color)).toBe(true);
  }
  await oc.locator("[data-chat=forget]").click();
  await page.locator("dialog.ask button[value=ok]").click();
  await expect(oc.locator("[data-chat=thread]")).toHaveCount(1);
});
