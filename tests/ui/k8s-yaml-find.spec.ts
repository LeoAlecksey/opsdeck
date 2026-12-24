import { test, expect } from "./fixtures";

test.use({ demo: { overrides: { k8s_prefs_get: { hidden: [], readonly: [] } } } });

const filler = Array.from({ length: 70 }, (_, i) => `  key_${i + 1}: "value-${i + 1}"`);
const manifest = [
  "apiVersion: v1",
  "kind: ConfigMap",
  "metadata:",
  "  name: demo",
  "data:",
  ...filler,
  "  replicas: 3",
  "  replicas_extra: replicas",
  "  done: true",
].join("\n") + "\n";

const openYaml = async (app: any, page: any, text: string) => {
  await app.view("k8s");
  await page.locator(".ctx-item", { has: page.locator(".ctx-name", { hasText: "prod-eu" }) }).click();
  await expect(page.locator(".k8s-main .table-wrap tbody tr").first()).toBeVisible();
  await app.override("k8s_get_yaml", text);
  await page.locator(".k8s-main .table-wrap tbody tr").first().click();
  await page.locator(".drawer-tabs button", { hasText: "YAML" }).click();
  await expect(page.locator(".yaml-pane textarea")).toHaveValue(/kind:/);
};

test("Ctrl+F finds in YAML, highlights and scrolls to the match, options work (#156)", async ({ app, page }) => {
  await openYaml(app, page, manifest);
  const ta = page.locator(".yaml-pane textarea");
  const panel = page.locator(".yaml-find");
  const count = panel.locator(".cf-count");
  await expect(panel).toBeHidden();

  // фокус на кнопке вкладки — сочетание всё равно открывает поиск по YAML
  await page.keyboard.press("Control+f");
  await expect(panel).toBeVisible();
  await expect(panel.locator("[name=search]")).toBeFocused();
  await panel.locator("[name=search]").fill("replicas");
  await expect(count).toHaveText("1/3");
  await expect(count).toHaveAttribute("title", "Совпадений: 3");
  await expect(page.locator(".yaml-marks mark")).toHaveCount(3);

  // текущее совпадение внизу файла: слой подсветки и textarea прокручены к нему
  const visible = await page.evaluate(() => {
    const area = document.querySelector(".yaml-pane textarea") as HTMLTextAreaElement;
    const cur = document.querySelector(".yaml-marks mark.cur") as HTMLElement | null;
    const marks = document.querySelector(".yaml-marks") as HTMLElement;
    return {
      cur: cur?.textContent ?? null,
      top: cur ? cur.offsetTop : -1,
      scrollTop: area.scrollTop,
      marksTop: marks.scrollTop,
      height: area.clientHeight,
    };
  });
  expect(visible.cur).toBe("replicas");
  expect(visible.scrollTop).toBeGreaterThan(0);
  expect(visible.marksTop).toBe(visible.scrollTop);
  expect(visible.top).toBeGreaterThanOrEqual(visible.scrollTop);
  expect(visible.top).toBeLessThanOrEqual(visible.scrollTop + visible.height);

  await page.keyboard.press("Enter");
  await expect(count).toHaveText("2/3");
  await page.keyboard.press("Shift+Enter");
  await expect(count).toHaveText("1/3");
  await panel.locator("[data-yf=prev]").click();
  await expect(count).toHaveText("3/3");
  await panel.locator("[data-yf=next]").click();
  await expect(count).toHaveText("1/3");
  // выделение в textarea ушло на найденное совпадение
  expect(await ta.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe("replicas");

  // слово целиком не считает replicas_extra
  await panel.locator("[data-yf=word]").click();
  await expect(panel.locator("[data-yf=word]")).toHaveAttribute("aria-pressed", "true");
  await expect(count).toHaveText("1/2");
  await expect(page.locator(".yaml-marks mark")).toHaveCount(2);
  await panel.locator("[data-yf=word]").click();
  await expect(count).toHaveText("1/3");

  // регулярное выражение и ошибка в нём
  await panel.locator("[data-yf=re]").click();
  await panel.locator("[name=search]").fill("key_1[0-2]");
  await expect(count).toHaveText("1/3");
  await expect(page.locator(".yaml-marks mark").first()).toHaveText("key_10");
  await panel.locator("[name=search]").fill("(");
  await expect(count).toHaveText("ошибка в выражении");
  await expect(count).toHaveClass(/bad/);
  await expect(page.locator(".yaml-marks mark")).toHaveCount(0);

  // регистр
  await panel.locator("[name=search]").fill("REPLICAS");
  await expect(count).toHaveText("1/3");
  await panel.locator("[data-yf=case]").click();
  await expect(panel.locator("[data-yf=case]")).toHaveAttribute("aria-pressed", "true");
  await expect(count).toHaveText("нет совпадений");
  await expect(count).toHaveClass(/bad/);

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(page.locator(".yaml-marks mark")).toHaveCount(0);
  await expect(ta).toBeFocused();
});

test("Ctrl+H replaces one and all matches before applying the YAML (#156)", async ({ app, page }) => {
  const text = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\ndata:\n  replicas: 3\n  backup: replicas\n";
  await openYaml(app, page, text);
  const ta = page.locator(".yaml-pane textarea");
  await ta.focus();
  await page.keyboard.press("Control+Home");
  await page.keyboard.press("Control+h");
  const panel = page.locator(".yaml-find");
  await expect(panel).toBeVisible();
  await expect(panel.locator(".cf-replace")).toBeVisible();
  await expect(panel.locator("[name=replace]")).toBeFocused();

  await panel.locator("[name=search]").fill("replicas");
  await expect(panel.locator(".cf-count")).toHaveText("1/2");
  await panel.locator("[name=replace]").fill("web");
  await panel.locator("[data-yf=replace-one]").click();
  await expect(ta).toHaveValue("apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\ndata:\n  web: 3\n  backup: replicas\n");
  await expect(panel.locator(".cf-count")).toHaveText("1/1");

  await panel.locator("[data-yf=replace-all]").click();
  const replaced = "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\ndata:\n  web: 3\n  backup: web\n";
  await expect(ta).toHaveValue(replaced);
  await expect(panel.locator(".cf-count")).toHaveText("нет совпадений");
  await expect(page.locator(".toast").last()).toContainText("Заменено совпадений: 1");

  await page.locator("[data-y=apply]").click();
  await page.locator("dialog.ask button[value=ok]").click();
  const call = await app.called("k8s_apply_yaml");
  expect(call.args.yaml).toBe(replaced);
});
