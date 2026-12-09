import { test, expect } from "./fixtures";

// Deleting real pods is the point of these tests: the demo cluster is writable, not read-only.
test.use({ demo: { overrides: { k8s_prefs_get: { hidden: [], readonly: [] } } } });

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;
const rows = (page: Any) => page.locator(".k8s-main .table-wrap tbody tr");

const openPods = async (app: Any, page: Any) => {
  await app.view("k8s");
  await page.locator(".ctx-item", { has: page.locator(".ctx-name", { hasText: "prod-eu" }) }).click();
  await page.locator(".kind-list button", { hasText: "Pods" }).click();
  await page.locator(".ns-select").selectOption("shop");
  await expect(rows(page).first()).toBeVisible();
};

/** The fake watch answers with exactly these pods, whatever the namespace filter is. */
const watchPods = async (page: Any, items: unknown[]) => {
  await page.evaluate((items) => {
    (window as Any).__DEMO_OVERRIDES.k8s_watch_start = (args: Any) => {
      setTimeout(() => (window as Any).__demoEmit(`k8s-watch-${args.id}`, { type: "reset", items: args.kind === "pods" ? items : [] }), 50);
      return null;
    };
  }, items);
};

const pod = (name: string, phase: string, ns = "shop", deletionTimestamp?: string) => ({
  metadata: { name, namespace: ns, uid: name, creationTimestamp: "2026-12-01T10:00:00Z", labels: {}, ...(deletionTimestamp ? { deletionTimestamp } : {}) },
  spec: { nodeName: "node-1", containers: [{ name: "app", image: "registry.example.com/demo:1" }] },
  status: { phase, containerStatuses: [] },
});

test("cleanup force-removes only pods stuck in Terminating, after a typed count", async ({ app, page }) => {
  await app.override("k8s_cleanup_pods", { deleted: 1, failed: [] });
  await watchPods(page, [
    pod("done-ok", "Succeeded"),
    pod("done-failed", "Failed"),
    pod("stuck-0", "Running", "shop", "2026-12-01T10:00:00Z"),
    pod("closing-0", "Running", "shop", new Date().toISOString()),
    pod("api-1", "Running"),
    pod("pending-0", "Pending"),
  ]);
  await openPods(app, page);
  await expect(rows(page)).toHaveCount(6);

  const clean = page.locator("[data-act=clean-pods]");
  await expect(clean).toBeVisible();
  await clean.click();
  const dlg = page.locator("dialog.ask");
  // only the stuck pod counts: finished, failed, live, pending and normally shutting-down ones do not
  await expect(dlg).toContainText("зависших в Terminating 1");
  await expect(dlg).toContainText("Завершённые, работающие и ожидающие не затрагиваются");
  await expect(dlg).toContainText("--grace-period=0 --force");

  // a wrong count changes nothing
  await dlg.locator("input").fill("2");
  await dlg.locator("button[value=ok]").click();
  expect(await app.calls("k8s_cleanup_pods")).toHaveLength(0);
  await expect(page.locator(".toast")).toContainText("Число не совпало");

  await clean.click();
  await page.locator("dialog.ask input").fill("1");
  await page.locator("dialog.ask button[value=ok]").click();
  const call = await app.called("k8s_cleanup_pods");
  expect(call.args).toMatchObject({ namespace: "shop", ctx: { context: "prod-eu" } });
  await expect(page.locator(".toast.ok")).toContainText("Очищено: 1");

  // the button belongs to Pods only
  await page.locator(".kind-list button", { hasText: "Deployments" }).click();
  await expect(clean).toBeHidden();
});

test("finished and failed pods are not a cleanup target", async ({ app, page }) => {
  await watchPods(page, [pod("done-ok", "Succeeded"), pod("done-failed", "Failed"), pod("api-1", "Running")]);
  await openPods(app, page);
  await page.locator("[data-act=clean-pods]").click();
  await expect(page.locator(".toast")).toContainText("Зависших в Terminating подов нет");
  expect(await app.calls("k8s_cleanup_pods")).toHaveLength(0);
});

test("a pod that is still shutting down is not deleted again, and force warns", async ({ app, page }) => {
  await watchPods(page, [pod("closing-0", "Running", "shop", new Date().toISOString())]);
  await openPods(app, page);
  await rows(page).filter({ hasText: "closing-0" }).click();

  await page.locator(".drawer-actions button", { hasText: /^Удалить$/ }).click();
  await expect(page.locator(".toast.ok")).toContainText("уже завершается штатно");
  expect(await app.calls("k8s_delete")).toHaveLength(0);

  await page.locator(".drawer-actions button", { hasText: "Удалить принудительно" }).click();
  const dlg = page.locator("dialog.ask");
  await expect(dlg).toContainText("ещё завершается штатно");
  await expect(dlg).toContainText("оборвёт плавную остановку");
  await dlg.locator("input").fill("closing-0");
  await dlg.locator("button[value=ok]").click();
  const del = await app.called("k8s_delete");
  expect(del.args).toMatchObject({ kind: "pods", name: "closing-0", namespace: "shop", force: true });
});

test("any pod can be force-deleted from its details", async ({ app, page }) => {
  await openPods(app, page);
  await rows(page).filter({ hasText: "redis-0" }).click();
  await page.locator(".drawer-actions button", { hasText: "Удалить принудительно" }).click();
  const dlg = page.locator("dialog.ask");
  await expect(dlg).toContainText("--grace-period=0 --force");
  await dlg.locator("input").fill("wrong-name");
  await dlg.locator("button[value=ok]").click();
  expect(await app.calls("k8s_delete")).toHaveLength(0);
  await expect(page.locator(".toast")).toContainText("Имя не совпало");

  await page.locator(".drawer-actions button", { hasText: "Удалить принудительно" }).click();
  await page.locator("dialog.ask input").fill("redis-0");
  await page.locator("dialog.ask button[value=ok]").click();
  const del = await app.called("k8s_delete");
  expect(del.args).toMatchObject({ kind: "pods", name: "redis-0", namespace: "shop", force: true });
});

test.describe("read-only context", () => {
  test.use({ demo: { overrides: { k8s_prefs_get: { hidden: [], readonly: ["/home/demo/.config/opsdeck/kube/prod-eu.yaml|prod-eu"] } } } });

  test("the cleanup button is disabled", async ({ app, page }) => {
    await openPods(app, page);
    await expect(page.locator("[data-act=clean-pods]")).toBeVisible();
    await expect(page.locator("[data-act=clean-pods]")).toBeDisabled();
  });
});
