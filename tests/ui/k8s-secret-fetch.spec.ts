import { test, expect } from "./fixtures";

// The bulk list/watch carries key names only: the values are read when the user opens the Secret.
const pem = "-----BEGIN CERTIFICATE-----\nMIIDdzCCAl+gAwIBAgIEAgAAuTANBgkqhkiG9w0BAQUFADBaMQswCQYDVQQGEwJJ\n-----END CERTIFICATE-----\n";
const b64 = (s: string) => Buffer.from(s).toString("base64");
const redacted = {
  metadata: { name: "tls-cert", namespace: "shop", uid: "s1", resourceVersion: "1", creationTimestamp: "2026-10-01T10:00:00Z" },
  type: "kubernetes.io/tls",
  dataKeys: ["password", "tls.crt"],
};

test.describe("kubernetes secret values on demand", () => {
  test.use({ demo: { overrides: { k8s_prefs_get: { hidden: [], readonly: [] } } } });
  test.beforeEach(async ({ app, page }) => {
    await app.override("k8s_secret_data", { "tls.crt": b64(pem), password: b64("p@ss w0rd") });
    await app.view("k8s");
    await page.locator(".ctx-item", { has: page.locator(".ctx-name", { hasText: "prod-eu" }) }).click();
    await page.evaluate((s) => {
      (window as any).__DEMO_OVERRIDES.k8s_watch_start = (args: any) => {
        setTimeout(() => (window as any).__demoEmit(`k8s-watch-${args.id}`, { type: "reset", items: args.kind === "secrets" ? [s] : [] }), 50);
        return null;
      };
    }, redacted);
    await page.locator(".kind-list button", { hasText: "Secrets" }).click();
  });

  test("the table counts keys from the list, and opening fetches the values once", async ({ app, page }) => {
    const row = page.locator(".k8s-main .table-wrap tbody tr", { hasText: "tls-cert" });
    await expect(row).toBeVisible();
    const keyCol = (await page.locator(".k8s-main .table-wrap thead th").allTextContents()).indexOf("Ключи");
    await expect(row.locator("td").nth(keyCol)).toHaveText("2");
    expect(await app.calls("k8s_secret_data")).toHaveLength(0);

    await row.click();
    await expect(page.locator(".drawer")).toBeVisible();
    const call = await app.called("k8s_secret_data");
    expect(call.args).toMatchObject({ namespace: "shop", name: "tls-cert" });

    await page.locator('.drawer [data-secret="tls.crt"]').click();
    await expect(page.locator(".drawer .secret-row .secret-value")).toContainText("BEGIN CERTIFICATE");
    expect(await app.calls("k8s_secret_data")).toHaveLength(1);
  });
});
