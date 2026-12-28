import { test, expect } from "./fixtures";
import type { Page } from "@playwright/test";

const rows = (page: Page) => page.locator(".k8s-main .table-wrap tbody tr:not(.skeleton-row)");
const ctxItem = (page: Page, name: string) => page.locator(".ctx-item", { has: page.locator(".ctx-name", { hasText: name }) });

test.describe("kubernetes", () => {
  test.beforeEach(async ({ app, page }) => {
    await app.view("k8s");
    await ctxItem(page, "prod-eu").click();
  });

  // несколько namespace под рукой: плашки, между которыми переключаются кликом (#79)
  test("namespaces become chips you switch between, and a chip can be removed", async ({ app, page }) => {
    const chips = page.locator(".ns-tabs .ns-tab");
    await page.locator(".ns-select").selectOption("shop");
    await expect.poll(async () => ((await app.calls("k8s_watch_start")).at(-1)!.args as any).namespace).toBe("shop");
    await page.locator(".ns-select").selectOption("monitoring");
    await expect(chips).toHaveCount(2);
    await expect(chips.nth(1)).toHaveClass(/active/);

    // клик по плашке возвращает прежний namespace, не открывая список
    await chips.nth(0).click();
    await expect.poll(async () => ((await app.calls("k8s_watch_start")).at(-1)!.args as any).namespace).toBe("shop");
    await expect(page.locator(".ns-select")).toHaveValue("shop");
    await expect(chips.nth(0)).toHaveClass(/active/);

    // × убирает плашку, выбранный namespace остаётся
    await chips.nth(1).locator(".x").click();
    await expect(chips).toHaveCount(1);
    await expect(page.locator(".ns-select")).toHaveValue("shop");
  });

  // без мыши: стрелки, Пробел и Enter по таблице, Alt+↑/↓ по разделам (#79)
  test("the table is driven from the keyboard, Alt+arrows walk the kinds", async ({ app, page }) => {
    await expect(rows(page)).toHaveCount(10);
    await page.locator(".k8s-main .table-wrap").click({ position: { x: 5, y: 5 } });
    await page.keyboard.press("ArrowDown");
    await expect(rows(page).nth(0)).toHaveClass(/cur/);
    await page.keyboard.press("ArrowDown");
    await expect(rows(page).nth(1)).toHaveClass(/cur/);
    await page.keyboard.press("ArrowUp");
    await expect(rows(page).nth(0)).toHaveClass(/cur/);

    // Enter открывает подробности той же строки
    await page.keyboard.press("Enter");
    await expect(page.locator(".drawer .obj-title")).toContainText("worker-5c8d7f9b6-t9qjd");
    await expect(rows(page).nth(0)).toHaveClass(/sel/);

    // Alt+↓ — следующий раздел слева
    const active = () => page.locator(".kind-item.active").innerText();
    expect(await active()).toBe("Pods");
    await page.keyboard.press("Alt+ArrowDown");
    await expect.poll(active).not.toBe("Pods");
    await page.keyboard.press("Alt+ArrowUp");
    await expect.poll(active).toBe("Pods");
  });

  // из отчёта: длинный YAML и детали не помещались на экран — высоту панели деталей можно менять (#157)
  test("the details drawer height can be dragged, clamped, remembered and reset (#157)", async ({ app, page }) => {
    const drawer = page.locator(".k8s-main .drawer");
    const splitter = page.locator(".k8s-vsplit");
    await expect(drawer).toBeHidden();
    await expect(splitter).toBeHidden();
    await rows(page).first().click();
    await expect(drawer).toBeVisible();
    await expect(splitter).toBeVisible();
    await expect(splitter).toHaveAttribute("title", "Потяните, чтобы изменить высоту панели деталей");

    const height = () => drawer.evaluate((el) => el.getBoundingClientRect().height);
    const before = await height();
    const box = (await splitter.boundingBox())!;
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    // тянем вверх на 120 px — панель деталей становится выше
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 120, { steps: 5 });
    await page.mouse.up();
    const raised = await height();
    expect(raised).toBeGreaterThan(before + 100);
    expect(Number(await page.evaluate(() => localStorage.getItem("opsdeck.k8s.drawerH")))).toBe(Math.round(raised));

    // слишком высоко не утянуть: сверху остаётся место для списка ресурсов
    const box2 = (await splitter.boundingBox())!;
    await page.mouse.move(box2.x + box2.width / 2, box2.y + box2.height / 2);
    await page.mouse.down();
    await page.mouse.move(box2.x + box2.width / 2, 10, { steps: 5 });
    await page.mouse.up();
    const maxed = await height();
    expect(maxed).toBeLessThanOrEqual(900 - 160 + 1);
    expect(maxed).toBeGreaterThan(raised);

    // закрыли панель — разделитель исчез, открыли снова — высота на месте
    await page.locator("[data-act=close-drawer]").click();
    await expect(drawer).toBeHidden();
    await expect(splitter).toBeHidden();
    await rows(page).first().click();
    await expect.poll(height).toBeCloseTo(maxed, 0);

    // двойной клик возвращает высоту по умолчанию
    const box3 = (await splitter.boundingBox())!;
    await page.mouse.dblclick(box3.x + box3.width / 2, box3.y + box3.height / 2);
    await expect.poll(height).toBeCloseTo(before, 0);
    expect(await page.evaluate(() => localStorage.getItem("opsdeck.k8s.drawerH"))).toBe("");
  });

  test("a context shows live pods with CPU/RAM", async ({ app, page }) => {
    const watch = await app.called("k8s_watch_start");
    expect(watch.args).toMatchObject({ kind: "pods", ctx: { context: "prod-eu" } });
    await expect(rows(page)).toHaveCount(10);
    await expect(page.locator(".k8s-main thead")).toContainText("CPU");
    await expect(rows(page).filter({ hasText: "worker-5c8d7f9b6-t9qjd" })).toContainText("120m");
    await expect(rows(page).filter({ hasText: "worker-5c8d7f9b6-lp2vx" })).toContainText("CrashLoopBackOff");
    await page.locator(".k8s-bar .filter").fill("worker");
    await expect(rows(page)).toHaveCount(2);
  });

  test("label filter like kubectl -l (from feedback)", async ({ page }) => {
    await expect(rows(page)).toHaveCount(10);
    const lf = page.locator(".k8s-bar .lfilter");
    await lf.fill("app=worker");
    await expect(rows(page)).toHaveCount(2);
    await lf.fill("app in (worker, api)");
    const n = await rows(page).count();
    expect(n).toBeGreaterThanOrEqual(2);
    await lf.fill("app!=worker");
    await expect(rows(page)).toHaveCount(8);
    await lf.fill("app=worker, =broken");
    await expect(lf).toHaveClass(/\bbad\b/);
    await expect(rows(page), "a broken selector does not filter").toHaveCount(10);
    await lf.fill("");
    await expect(lf).not.toHaveClass(/\bbad\b/);
  });

  // метки выбираются из того, что реально есть в кластере: подсказка вместо набранного по памяти app=api
  test("the label picker shows the cluster labels and builds the selector", async ({ page }) => {
    const lf = page.locator(".k8s-bar .lfilter");
    const picks = page.locator(".k8s-bar .label-box .label-pick");
    await picks.nth(0).click();
    await expect(page.locator(".label-pop")).toBeVisible();
    await expect(page.locator(".label-pop .label-group", { hasText: "app" })).toContainText("api");

    await page.locator(".label-pop .label-val", { hasText: "api" }).first().click();
    await expect(lf).toHaveValue("app=api");
    await expect(rows(page)).toHaveCount(3);

    // a second value of the same key becomes in (…), not an impossible app=api, app=worker
    await page.locator(".label-pop .label-val", { hasText: "worker" }).click();
    await expect(lf).toHaveValue("app in (api, worker)");
    await expect(rows(page)).toHaveCount(5);
    await page.locator(".label-pop .label-val", { hasText: "api" }).first().click();
    await expect(lf).toHaveValue("app=worker");
    await expect(rows(page)).toHaveCount(2);

    await page.locator(".label-pop-q").fill("redis");
    await expect(page.locator(".label-pop .label-group")).toHaveCount(1);
    await expect(page.locator(".label-pop .label-val")).toHaveCount(1);
    await page.locator(".label-pop-clear").click();
    await expect(lf).toHaveValue("");
    await expect(rows(page)).toHaveCount(10);

    // node labels are read from nodes, not from the pods on them
    await picks.nth(1).click();
    await expect(page.locator(".label-pop-title")).toHaveText("Метки нод");
    await expect(page.locator(".label-pop .label-key-name").first()).toHaveText("node-role.kubernetes.io/worker");
    await page.locator(".label-pop .label-val", { hasText: "(пусто)" }).first().click();
    const nf = page.locator(".k8s-bar .nfilter");
    await expect(nf).toHaveValue("node-role.kubernetes.io/worker=");
    await expect(rows(page)).toHaveCount(6);
  });

  // из отчёта: клик по RAM расставлял узлы по гигабайтам, хотя колонка красится по доле занятого,
  // и стрелка в шапке показывала противоположное направление
  test("nodes sort by the share of capacity, and the arrow matches the order", async ({ page }) => {
    const node = (name: string, mem: string) => ({ metadata: { name, uid: name, creationTimestamp: new Date().toISOString() },
      status: { allocatable: { cpu: "4", memory: mem }, conditions: [{ type: "Ready", status: "True" }], nodeInfo: { kubeletVersion: "v1.31.2" } } });
    await page.evaluate(([big, small]) => {
      const o = (window as any).__DEMO_OVERRIDES;
      o.k8s_list = (a: any) => (a.kind === "nodes" ? [big, small] : undefined);
      // big: 24 ГБ из 64 (37%), small: 7 ГБ из 8 (87%) — по байтам и по доле порядок разный
      o.k8s_metrics = (a: any) => (a.kind === "nodes"
        ? [{ namespace: "", name: "big", cpu_m: 100, mem: 24 * 2 ** 30 }, { namespace: "", name: "small", cpu_m: 100, mem: 7 * 2 ** 30 }]
        : []);
      o.k8s_watch_start = (a: any) => { setTimeout(() => (window as any).__demoEmit(`k8s-watch-${a.id}`, { type: "reset", items: a.kind === "nodes" ? [big, small] : [] }), 30); return null; };
    }, [node("big", "64Gi"), node("small", "8Gi")]);
    await page.locator(".kind-list button", { hasText: "Nodes" }).click();
    await expect(rows(page)).toHaveCount(2);

    const names = () => rows(page).locator("td:first-child").allTextContents();
    const ramTh = page.locator(".k8s-main thead th", { hasText: "RAM" });
    await ramTh.click();
    // первый клик — самые загруженные сверху, и стрелка это подтверждает
    await expect.poll(names).toEqual(["small", "big"]);
    await expect(ramTh).toHaveClass(/desc/);
    await ramTh.click();
    await expect.poll(names).toEqual(["big", "small"]);
    await expect(ramTh).toHaveClass(/asc/);
  });

  test("nodes: live CPU/RAM with a bar and a sparkline (from feedback)", async ({ app, page }) => {
    const node = (name: string) => ({ metadata: { name, uid: name, labels: { "node-role.kubernetes.io/worker": "" }, creationTimestamp: new Date().toISOString() },
      status: { allocatable: { cpu: "4", memory: "16Gi" }, conditions: [{ type: "Ready", status: "True" }], nodeInfo: { kubeletVersion: "v1.31.2" } } });
    let cpu = 1000;
    await page.exposeFunction("__nextCpu", () => (cpu += 400));
    await page.evaluate(([n1, n2]) => {
      const o = (window as any).__DEMO_OVERRIDES;
      const list = o.k8s_list;
      o.k8s_list = (a: any) => (a.kind === "nodes" ? [n1, n2] : list ? list(a) : undefined);
      o.k8s_metrics = async (a: any) => a.kind === "nodes"
        ? [{ namespace: "", name: "node-a", cpu_m: await (window as any).__nextCpu(), mem: 4 * 2 ** 30 }, { namespace: "", name: "node-b", cpu_m: 3600, mem: 15 * 2 ** 30 }]
        : [];
      o.k8s_watch_start = (a: any) => { setTimeout(() => (window as any).__demoEmit(`k8s-watch-${a.id}`, { type: "reset", items: a.kind === "nodes" ? [n1, n2] : [] }), 30); return null; };
    }, [node("node-a"), node("node-b")]);
    await page.locator(".kind-list button", { hasText: "Nodes" }).click();
    const a = rows(page).filter({ hasText: "node-a" });
    await expect(a.locator(".k8s-live").first()).toBeVisible();
    await expect(a).toContainText("25%");
    // a hot node is marked
    await expect(rows(page).filter({ hasText: "node-b" }).locator("td.bad").first()).toBeVisible();
    // refreshed every 5 s: the sparkline appears after a second sample
    await expect(a.locator(".k8s-spark polyline").first()).toBeVisible({ timeout: 12000 });
  });

  test("watch events update the table", async ({ app, page }) => {
    const id = (await app.called("k8s_watch_start")).args.id as string;
    await expect(rows(page)).toHaveCount(10);
    const gone = await page.evaluate(() => "u1"); // uid of the first demo pod
    await app.emit(`k8s-watch-${id}`, { type: "delete", uids: [gone] });
    await expect(rows(page)).toHaveCount(9);
    await app.emit(`k8s-watch-${id}`, { type: "error", message: "forbidden: pods is forbidden" });
    await expect(page.locator(".k8s-err")).toContainText("forbidden");
  });

  test("read-only context: no shell or delete, and the badge is shown", async ({ page }) => {
    await expect(page.locator(".ro-badge")).toBeVisible();
    await rows(page).first().click();
    await expect(page.locator(".drawer")).toBeVisible();
    await expect(page.locator(".drawer-tabs")).toContainText("Логи");
    await expect(page.locator(".drawer-tabs")).toContainText("YAML");
    await expect(page.locator(".drawer-actions")).not.toContainText("Shell");
    await expect(page.locator(".drawer-actions")).not.toContainText("Удалить");
  });

  test("toggle read-only for a context", async ({ app, page }) => {
    await ctxItem(page, "stage").hover();
    await ctxItem(page, "stage").locator("[data-p=ro]").click();
    const set = await app.called("k8s_prefs_set");
    expect((set.args as any).prefs.readonly).toContain("/home/demo/.config/opsdeck/kube/stage.yaml|stage");
  });

  test("delete asks for the object name", async ({ app, page }) => {
    await ctxItem(page, "stage").click();
    await expect(rows(page)).toHaveCount(10);
    await rows(page).filter({ hasText: "redis-0" }).click();
    await page.locator(".drawer-actions button", { hasText: /^Удалить$/ }).click();
    const dlg = page.locator("dialog.ask");
    await dlg.locator("input").fill("wrong-name");
    await dlg.locator("button[value=ok]").click();
    await expect(page.locator(".toast")).toContainText("Имя не совпало");
    expect(await app.calls("k8s_delete")).toHaveLength(0);
    await page.locator(".drawer-actions button", { hasText: /^Удалить$/ }).click();
    await dlg.locator("input").fill("redis-0");
    await dlg.locator("button[value=ok]").click();
    const del = await app.called("k8s_delete");
    expect(del.args).toMatchObject({ kind: "pods", name: "redis-0", namespace: "shop", force: false, ctx: { context: "stage" } });
  });

  test("resource kinds and the shell button", async ({ app, page }) => {
    await page.locator(".kind-list button", { hasText: "Deployments" }).click();
    await expect.poll(async () => (await app.calls("k8s_watch_start")).map((c) => c.args.kind)).toContain("deployments");
    // ⎈ Terminal (kubectl for this context) is off in a read-only context
    await expect(page.locator("[data-act=shell]")).toBeDisabled();
    await ctxItem(page, "stage").click();
    await page.locator("[data-act=shell]").click();
    await app.called("k8s_shell_config");
  });

  test("Autoscaling reports unassigned pods alongside HPA limits", async ({ page }) => {
    await page.evaluate(() => {
      (window as any).__DEMO_OVERRIDES.k8s_list = ({ kind }: any) => {
        if (kind === "pods") return [{ metadata: { name: "waiting", namespace: "shop" },
          status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", message: "Insufficient cpu" }] } }];
        if (kind === "horizontalpodautoscalers") return [{ metadata: { name: "web", namespace: "shop" },
          spec: { maxReplicas: 5 }, status: { currentReplicas: 5 } }];
        return [];
      };
    });
    await page.locator(".kind-item[data-kind=scaling]").click();
    await expect(rows(page)).toHaveCount(2);
    await expect(rows(page).first()).toContainText("Insufficient cpu");
    await expect(rows(page).last()).toContainText("Лимит достигнут");
    await expect(rows(page).last()).toContainText("5 / 5");
  });

  test("External Secrets resources show readiness and support a guarded manual sync", async ({ app, page }) => {
    const externalSecretId = "crd:external-secrets.io/v1/externalsecrets/ExternalSecret/true";
    const clusterExternalSecretId = "crd:external-secrets.io/v1/clusterexternalsecrets/ClusterExternalSecret/false";
    const externalSecret = {
      apiVersion: "external-secrets.io/v1",
      kind: "ExternalSecret",
      metadata: { name: "payments", namespace: "shop", uid: "external-secret-1", resourceVersion: "1", creationTimestamp: new Date().toISOString() },
      spec: { target: { name: "payments-config" }, secretStoreRef: { kind: "ClusterSecretStore", name: "aws-prod" } },
      status: { refreshTime: new Date().toISOString(), conditions: [{ type: "Ready", status: "False", reason: "SecretSyncedError", message: "provider request failed" }] }
    };
    const clusterExternalSecret = {
      apiVersion: "external-secrets.io/v1",
      kind: "ClusterExternalSecret",
      metadata: { name: "shared-config", uid: "cluster-external-secret-1", resourceVersion: "1", creationTimestamp: new Date().toISOString() },
      spec: { externalSecretName: "shared-config" },
      status: { provisionedNamespaces: ["shop"], conditions: [{ type: "PartiallyReady", status: "True", message: "one namespace failed" }] }
    };
    await page.evaluate(({ externalSecretId, clusterExternalSecretId, externalSecret, clusterExternalSecret }) => {
      const o = (window as any).__DEMO_OVERRIDES;
      o.k8s_crds = () => [
        { id: externalSecretId, group: "external-secrets.io", version: "v1", kind: "ExternalSecret", plural: "externalsecrets", namespaced: true, columns: [] },
        { id: "crd:external-secrets.io/v1/clusterexternalsecrets/ClusterExternalSecret/false", group: "external-secrets.io", version: "v1", kind: "ClusterExternalSecret", plural: "clusterexternalsecrets", namespaced: false, columns: [] },
        { id: "crd:external-secrets.io/v1/secretstores/SecretStore/true", group: "external-secrets.io", version: "v1", kind: "SecretStore", plural: "secretstores", namespaced: true, columns: [] },
        { id: "crd:external-secrets.io/v1/clustersecretstores/ClusterSecretStore/false", group: "external-secrets.io", version: "v1", kind: "ClusterSecretStore", plural: "clustersecretstores", namespaced: false, columns: [] }
      ];
      o.k8s_list = (a: any) => a.kind === externalSecretId ? [externalSecret]
        : a.kind === clusterExternalSecretId ? [clusterExternalSecret] : undefined;
      o.k8s_watch_start = (a: any) => {
        const items = a.kind === externalSecretId ? [externalSecret]
          : a.kind === clusterExternalSecretId ? [clusterExternalSecret]
          : a.kind.endsWith("/SecretStore/true") ? [{ metadata: { name: "store", namespace: "shop" },
            status: { conditions: [{ type: "Initialized", status: "True" }] } }] : [];
        setTimeout(() => (window as any).__demoEmit(`k8s-watch-${a.id}`, { type: "reset", items }), 30);
        return null;
      };
    }, { externalSecretId, clusterExternalSecretId, externalSecret, clusterExternalSecret });

    await ctxItem(page, "stage").click();
    await page.locator(".kind-list .kind-item", { hasText: /^ExternalSecret$/ }).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText("SecretSyncedError");
    await expect(rows(page).first()).toContainText("payments-config");
    await rows(page).first().click();
    const sync = page.locator(".drawer-actions button", { hasText: "Синхронизировать сейчас" });
    await expect(sync).toBeVisible();
    await sync.click();
    const call = await app.called("k8s_external_secret_sync");
    expect(call.args).toMatchObject({
      kind: externalSecretId,
      namespace: "shop",
      name: "payments",
      ctx: { context: "stage" }
    });

    await page.locator(".kind-list .kind-item", { hasText: /^ClusterExternalSecret$/ }).click();
    await expect(rows(page)).toHaveCount(1);
    await expect(rows(page).first()).toContainText("Частично готово");
    await expect(page.getByRole("columnheader", { name: "Синхронизированные namespaces" })).toBeVisible();
    await page.locator(".kind-list .kind-item", { hasText: /^SecretStore$/ }).click();
    await expect(rows(page).first()).toContainText("Неизвестно");

    await ctxItem(page, "prod-eu").click();
    await page.locator(".kind-list .kind-item", { hasText: /^ExternalSecret$/ }).click();
    await expect(rows(page)).toHaveCount(1);
    await rows(page).first().click();
    await expect(page.locator(".drawer-actions button", { hasText: "Синхронизировать сейчас" })).toHaveCount(0);
  });

  // перезапуск приложения с сохранённой высотой панели деталей (#157)
  test.describe("saved drawer height", () => {
    test.use({ demo: { lang: "auto" } });

    test("is restored after a reload and stays within the visible area", async ({ app, page }) => {
      const drawer = page.locator(".k8s-main .drawer");
      const splitter = page.locator(".k8s-vsplit");
      const height = () => drawer.evaluate((el) => el.getBoundingClientRect().height);
      await rows(page).first().click();
      await expect(drawer).toBeVisible();
      const before = await height();
      const box = (await splitter.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width / 2, box.y - 90, { steps: 4 });
      await page.mouse.up();
      const raised = await height();
      expect(raised).toBeGreaterThan(before + 70);
      const saved = await page.evaluate(() => localStorage.getItem("opsdeck.k8s.drawerH"));

      await page.reload();
      await expect(page.locator("#sidebar button[data-view]:visible").first()).toBeVisible();
      await app.view("k8s");
      await ctxItem(page, "prod-eu").click();
      await rows(page).first().click();
      await expect(drawer).toBeVisible();
      await expect.poll(height).toBeCloseTo(Number(saved), 0);

      // маленькое окно: панель не вылезает за пределы и после возврата размера снова растёт
      await page.setViewportSize({ width: 1000, height: 360 });
      await expect.poll(height).toBeLessThanOrEqual(360 - 160 + 1);
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect.poll(height).toBeCloseTo(Number(saved), 0);
    });
  });

});
