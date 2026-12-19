import { test, expect } from "./fixtures";

const pickHosts = async (page: import("@playwright/test").Page, names: string[]) => {
  await page.click(".mon [data-a=pick]");
  const dlg = page.locator("dialog.mon-pick");
  await expect(dlg).toBeVisible();
  for (const n of names) await dlg.locator("label", { hasText: n }).locator("input").check();
  await dlg.locator("button[value=ok]").click();
};

test.describe("monitoring board", () => {
  test.beforeEach(async ({ app }) => { await app.view("monitor"); });

  test("empty at first; hosts from SSH profiles and ~/.ssh/config can be chosen", async ({ page }) => {
    await expect(page.locator(".mon-empty")).toContainText("＋ Хосты");
    await page.click(".mon [data-a=pick]");
    const items = page.locator("dialog.mon-pick .mon-pick-list label");
    await expect(items).toHaveCount(8);
    await expect(items.last()).toContainText("~/.ssh/config");
    await page.fill("dialog.mon-pick .mon-filter", "stage");
    await expect(items).toHaveCount(1);
  });

  test("cards show the metrics, coloured by the worst value", async ({ app, page }) => {
    await pickHosts(page, ["bastion", "db-primary", "monitoring"]);
    await expect.poll(async () => (await app.calls("mon_probe")).map((c) => (c.args as any).target).sort()).toEqual(["alias:monitoring", "id:h1", "id:h2"]);
    const cards = page.locator(".mon-card");
    await expect(cards).toHaveCount(3);
    const bastion = page.locator('.mon-card[data-k="id:h1"]');
    await expect(bastion).toContainText("CPU");
    await expect(bastion).toContainText("10%");
    await expect(bastion).toContainText("3.0 GB / 8.0 GB");
    await expect(bastion).toContainText("up 1д 1ч");
    await expect(bastion).toHaveClass(/\bok\b/);
    // disk at 95%
    await expect(page.locator('.mon-card[data-k="id:h2"]')).toHaveClass(/\bbad\b/);
    // groups become sections
    await expect(page.locator(".mon-group .side-head", { hasText: "prod" })).toBeVisible();
    // remembered
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem("opsdeck.mon.hosts")))!)).toEqual(["id:h1", "id:h2", "alias:monitoring"]);
  });

  test("a finished probe updates its own card instead of rebuilding the board", async ({ page }) => {
    await pickHosts(page, ["bastion", "db-primary"]);
    await expect(page.locator(".mon-card")).toHaveCount(2);
    await page.evaluate(() => {
      const stats = (cpu: number) => ({ host: "", cpu, cores: 4, load: [0.5, 0.5, 0.5], mem_used: 3e9, mem_total: 8e9,
        swap_used: 0, swap_total: 0, disk_mount: "/", disk_used: 40e9, disk_total: 100e9, uptime: 90000 });
      (window as any).__DEMO_OVERRIDES = { ...((window as any).__DEMO_OVERRIDES ?? {}), mon_probe: async (args: any) => {
        if (args.target === "id:h1") await new Promise((r) => setTimeout(r, 600));
        return stats(args.target === "id:h1" ? 99 : 1);
      }};
    });
    await page.click(".mon [data-a=refresh]");
    // «…» видно сразу, а не после ответа всех хостов
    await expect(page.locator('.mon-card[data-k="id:h1"] .mon-busy')).toBeVisible();
    // метка на секции: полная перерисовка её потеряет, обновление одной карточки — нет
    await page.evaluate(() => { (document.querySelector('.mon-group[data-g="prod"]') as any).__keep = true; });
    await expect(page.locator('.mon-card[data-k="id:h1"]')).toContainText("99%");
    expect(await page.evaluate(() => !!(document.querySelector('.mon-group[data-g="prod"]') as any).__keep)).toBe(true);
  });

  test("a host without a key login says what to do", async ({ page }) => {
    await pickHosts(page, ["build-runner"]);
    const card = page.locator('.mon-card[data-k="id:h6"]');
    await expect(card).toHaveClass(/\bbad\b/);
    await expect(card.locator(".mon-err")).toContainText("ssh-copy-id");
  });

  test("cancel keeps the board as it was; refresh polls again", async ({ app, page }) => {
    await pickHosts(page, ["app-1"]);
    await expect(page.locator(".mon-card")).toHaveCount(1);
    await page.click(".mon [data-a=pick]");
    await page.locator("dialog.mon-pick label", { hasText: "app-2" }).locator("input").check();
    await page.locator("dialog.mon-pick button[value=cancel]").click();
    await expect(page.locator(".mon-card")).toHaveCount(1);
    const n = (await app.calls("mon_probe")).length;
    await page.click(".mon [data-a=refresh]");
    await expect.poll(async () => (await app.calls("mon_probe")).length).toBeGreaterThan(n);
  });

  test("a host can be taken off the board (from feedback)", async ({ page }) => {
    await pickHosts(page, ["bastion", "app-1"]);
    await expect(page.locator(".mon-card")).toHaveCount(2);
    await page.locator('.mon-card[data-k="id:h1"]').hover();
    await page.locator('.mon-card[data-k="id:h1"] [data-rm]').click();
    await expect(page.locator(".mon-card")).toHaveCount(1);
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem("opsdeck.mon.hosts")))!)).toEqual(["id:h3"]);
  });

  test("a whole group can be taken off, after a confirmation (from feedback)", async ({ page }) => {
    await pickHosts(page, ["bastion", "app-1", "stage-1"]);
    await expect(page.locator(".mon-card")).toHaveCount(3);
    const prod = page.locator('.mon-group[data-g="prod"]');
    await prod.locator(".mon-ghead").hover();
    await prod.locator("[data-rmg]").click();
    const dlg = page.locator("dialog.ask");
    await expect(dlg).toContainText("prod");
    await dlg.locator("button", { hasText: "Убрать" }).click();
    await expect(page.locator(".mon-card")).toHaveCount(1);
    await expect(page.locator('.mon-card[data-k="id:h5"]')).toBeVisible();
  });

  test("groups fold: a summary instead of cards, and they are not polled (from feedback)", async ({ app, page }) => {
    await pickHosts(page, ["bastion", "db-primary", "stage-1"]);
    await expect(page.locator('.mon-card[data-k="id:h2"]')).toHaveClass(/\bbad\b/);
    const prod = page.locator('.mon-group[data-g="prod"]');
    await prod.locator("[data-fold]").click();
    await expect(prod.locator(".mon-card")).toHaveCount(0);
    // last known state: one red (disk 95%), one green
    await expect(prod.locator(".mon-tally")).toHaveCount(2);
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem("opsdeck.mon.folded")))!)).toEqual(["prod"]);
    const before = (await app.calls("mon_probe")).map((c) => (c.args as any).target);
    await page.click(".mon [data-a=refresh]");
    await expect.poll(async () => (await app.calls("mon_probe")).length).toBeGreaterThan(before.length);
    const after = (await app.calls("mon_probe")).slice(before.length).map((c) => (c.args as any).target);
    expect(after).toEqual(["id:h5"]);
    await prod.locator("[data-fold]").click();
    await expect(prod.locator(".mon-card")).toHaveCount(2);
  });

  test("the polling interval is remembered", async ({ page }) => {
    await page.selectOption(".mon-every", "60");
    expect(await page.evaluate(() => localStorage.getItem("opsdeck.mon.every"))).toBe("60");
  });
});

test.describe("monitoring board: fresh install", () => {
  test.use({ demo: { modules: null } });
  test("is off until turned on in ⊞", async ({ page }) => {
    await expect(page.locator('#sidebar button[data-view="monitor"]')).toBeHidden();
  });
});

const host = (id: string, name: string, group: string) => ({ id, name, group, host: `192.0.2.${id.slice(1)}`, port: 22, user: "ops", identity_file: "", jump: "", auth: "key", keepass_entry: "" });
test.describe("monitoring board: many groups", () => {
  test.use({ demo: { overrides: { ssh_list: {
    hosts: [host("n1", "mng-10-1", "TL-10"), host("n2", "mng-2-1", "TL-2"), host("n3", "mng-1-3", "TL-1"), host("n4", "mng-1-20", "TL-1"), host("n5", "mng-1-4", "TL-1")],
    config: [],
  } } } });

  test("groups and hosts are in natural order (TL-2 before TL-10) and flow side by side", async ({ app, page }) => {
    await app.view("monitor");
    await pickHosts(page, ["mng-10-1", "mng-2-1", "mng-1-3", "mng-1-20", "mng-1-4"]);
    await expect(page.locator(".mon-card")).toHaveCount(5);
    expect(await page.locator(".mon-group .side-head").allTextContents()).toEqual(["TL-1", "TL-2", "TL-10"]);
    expect(await page.locator('.mon-group[data-g="TL-1"] .mon-head b').allTextContents()).toEqual(["mng-1-3", "mng-1-4", "mng-1-20"]);
    // the small groups TL-2 and TL-10 sit next to each other instead of one under another
    const [a, b] = await Promise.all([page.locator('.mon-group[data-g="TL-2"]').boundingBox(), page.locator('.mon-group[data-g="TL-10"]').boundingBox()]);
    expect(Math.abs(a!.y - b!.y)).toBeLessThan(4);
    expect(b!.x).toBeGreaterThan(a!.x);
  });
});

test.describe("monitoring board: layout wishes", () => {
  test.beforeEach(async ({ app }) => { await app.view("monitor"); });

  test("name and address are on separate lines; % switches the units", async ({ page }) => {
    await pickHosts(page, ["bastion"]);
    const card = page.locator(".mon-card").first();
    await expect(card.locator(".mon-title b")).toHaveText("bastion");
    await expect(card.locator(".mon-addr")).toHaveText("ops@bastion.example.com");
    // a line break means the address sits under the name, not next to it
    const [nameBox, addrBox] = await Promise.all([card.locator(".mon-title b").boundingBox(), card.locator(".mon-addr").boundingBox()]);
    expect(addrBox!.y).toBeGreaterThan(nameBox!.y + 5);

    await expect(card.locator(".mon-row", { hasText: "RAM" })).toContainText("GB");
    await page.locator(".mon-pct").check();
    await expect(card.locator(".mon-row", { hasText: "RAM" })).toContainText("%");
    await expect(card.locator(".mon-row", { hasText: "RAM" })).not.toContainText("GB");
  });

  test("cards are reordered by dragging and the order sticks", async ({ page }) => {
    await pickHosts(page, ["bastion", "db-primary", "app-1"]);
    const names = () => page.locator(".mon-card .mon-title b").allTextContents();
    // карточки появляются после ответа mon_probe — ждём, иначе тест мигает
    await expect.poll(names).toEqual(["app-1", "bastion", "db-primary"]);
    const [first, third] = [page.locator(".mon-card").nth(0), page.locator(".mon-card").nth(2)];
    const a = (await first.boundingBox())!, c = (await third.boundingBox())!;
    await page.mouse.move(a.x + 60, a.y + 10);
    await page.mouse.down();
    await page.mouse.move(a.x + 80, a.y + 40, { steps: 4 });
    await page.mouse.move(c.x + 60, c.y + 20, { steps: 6 });
    await page.mouse.up();
    await expect.poll(names).toEqual(["bastion", "app-1", "db-primary"]);
    expect(await page.evaluate(() => localStorage.getItem("opsdeck.mon.hosts"))).toContain("id:h1");
  });
});
