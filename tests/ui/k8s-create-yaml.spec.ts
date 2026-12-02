import { expect, test } from "./fixtures";

test("YAML editor applies manifests to the selected cluster and namespace", async ({ app, page }) => {
  await app.view("k8s");
  await page.locator(".ctx-item", { hasText: "prod-eu" }).click();
  await page.locator(".ctx-item.active [data-p=ro]").click();
  await page.locator(".ns-select").selectOption("shop");
  await app.override("k8s_create_yaml", ["ConfigMap/example (shop)"]);
  await page.locator("[data-act=create-yaml]").click();
  const dialog = page.locator(".k8s-create-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".k8s-create-target")).toContainText("prod-eu");
  await dialog.locator("textarea").fill("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: example");
  await dialog.locator("button[value=apply]").click();
  expect((await app.called("k8s_create_yaml")).args).toMatchObject({ ctx: { context: "prod-eu" }, namespace: "shop" });
});
