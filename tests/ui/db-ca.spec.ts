import { expect, test } from "./fixtures";

test("database profile saves a selected CA with verified TLS", async ({ app, page }) => {
  await app.view("db");
  await app.override("db_pick_ca", "/tmp/opsdeck-test-ca.pem");
  await page.getByTitle("Новое подключение").click();
  const dialog = page.locator("dialog.db-dialog");
  await dialog.locator("select[name=tls]").selectOption("verify");
  await expect(dialog.locator("[data-s=ca]")).toBeVisible();
  await dialog.locator("[data-a=pick-ca]").click();
  await expect(dialog.locator("input[name=ca_file]")).toHaveValue("/tmp/opsdeck-test-ca.pem");
  await dialog.locator("input[name=name]").fill("test-ca");
  await dialog.locator("input[name=host]").fill("db.example.test");
  await dialog.locator("button[value=save]").click();
  expect((await app.called("db_save")).args.profile).toMatchObject({ tls: "verify", ca_file: "/tmp/opsdeck-test-ca.pem" });
});
