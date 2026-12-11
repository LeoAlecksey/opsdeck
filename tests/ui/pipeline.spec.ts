import { expect, test } from "./fixtures";

const PROJ = "/home/demo/projects/infra";
/** a card by the job's own name (the needs line also mentions other jobs) */
const job = (page: import("@playwright/test").Page, name: string, cls = "") =>
  page.locator(`.pipe-job${cls}`).filter({ has: page.locator(".pipe-name", { hasText: new RegExp(`^${name}( ×\\d+)?$`) }) });

test.describe("IDE: pipeline graph", () => {
  test.beforeEach(async ({ app, page }) => {
    await app.view("code");
    await page.evaluate((p) => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: p } })), PROJ);
    await expect(page.locator(".code-tree")).toContainText("main.tf");
  });

  test("stages, jobs and what runs on main", async ({ page }) => {
    await page.locator("[data-a=pipeline]").click();
    await expect(page.locator(".code-pipe")).toBeVisible();
    // stages in their order, jobs from .gitlab-ci.yml and from the local include
    expect(await page.locator(".pipe-col h4").allTextContents()).toEqual(["build1", "test3", "deploy1"]);
    await expect(job(page, "unit")).toBeVisible();
    await page.locator(".pipe-branch").fill("main");
    await expect(job(page, "deploy-prod", ".manual")).toBeVisible();
    // without the list of changed files a rules:changes job is honestly "unknown"
    await expect(job(page, "docs", ".unknown")).toBeVisible();
    await page.locator("[data-a=opts]").click();
    await page.locator(".pipe-changes").fill("docs/install.md");
    await expect(job(page, "docs", ".run")).toBeVisible();
  });

  test("another branch: the prod deploy disappears, the comparison says so", async ({ page }) => {
    await page.locator("[data-a=pipeline]").click();
    await page.locator(".pipe-branch").fill("feature/x");
    await expect(job(page, "deploy-prod", ".skip")).toBeVisible();
    await page.locator("[data-a=opts]").click();
    await page.locator(".pipe-cmp").check();
    await page.locator(".pipe-branch2").fill("main");
    // main's own CI file is read from git: its release job exists only there
    await expect(page.locator(".pipe-sum")).toContainText("различий: 2");
    await expect(job(page, "deploy-prod")).toContainText("не запустится → вручную");
    await expect(page.locator(".pipe-note")).toContainText("только в main: release");
  });

  test("the trigger decides: a tag, a merge request target, a push to main", async ({ app, page }) => {
    const ci = `stages: [test, deploy]
mr-only:
  stage: test
  script: [make mr]
  rules:
    - if: $CI_MERGE_REQUEST_TARGET_BRANCH_NAME == "master"
push-main:
  stage: deploy
  script: [make deploy]
  rules:
    - if: $CI_COMMIT_BRANCH == "main"
tag-only:
  stage: deploy
  script: [make publish]
  rules:
    - if: $CI_COMMIT_TAG =~ /^v/
`;
    await app.override("code_read", { text: ci });
    await page.locator("[data-a=pipeline]").click();
    // every tag of the repository is offered, not just typed in
    await expect(page.locator("#pipe-tags option")).toHaveCount(3);
    // a push to the current branch starts neither a tag job nor a merge request one
    await expect(job(page, "tag-only", ".skip")).toBeVisible();
    await expect(job(page, "mr-only", ".skip")).toBeVisible();
    // «тег»: the newest tag is filled in at once, so tag-only jobs are not skipped for no visible reason
    await page.locator(".pipe-event").selectOption("tag");
    await expect(page.locator(".pipe-tag")).toHaveValue("v1.2.0");
    await expect(job(page, "tag-only", ".run")).toBeVisible();
    await page.locator(".pipe-tag").fill("nightly-2026-12-11");
    await expect(job(page, "tag-only", ".skip")).toBeVisible();
    // merge request: the source and the target branch both matter
    await page.locator(".pipe-event").selectOption("merge_request");
    await page.locator(".pipe-branch").fill("feature/x");
    await page.locator(".pipe-target").fill("master");
    await expect(job(page, "mr-only", ".run")).toBeVisible();
    await page.locator(".pipe-target").fill("main");
    await expect(job(page, "mr-only", ".skip")).toBeVisible();
    // push: the branch named in the rule decides
    await page.locator(".pipe-event").selectOption("push");
    await page.locator(".pipe-branch").fill("main");
    await expect(job(page, "push-main", ".run")).toBeVisible();
    await page.locator(".pipe-branch").fill("dev");
    await expect(job(page, "push-main", ".skip")).toBeVisible();
  });

  test("a job opens where it is declared, and goes to the AI", async ({ page }) => {
    await page.evaluate(() => window.addEventListener("send-to-ai", (e) => { (window as any).__sent = (e as CustomEvent<string>).detail; }));
    await page.locator("[data-a=pipeline]").click();
    await job(page, "unit").click();
    const box = page.locator(".pipe-detail");
    await expect(box).toContainText(".gitlab/tests.yml:1");
    await expect(box).toContainText("ждёт: build");
    // the effective YAML is right there, and the card is marked as selected
    await expect(box.locator(".pipe-yaml > pre")).toContainText("stage: test");
    await expect(box.locator(".pipe-yaml > pre")).toContainText("image: registry.example.com/ci/base:1.4");
    await expect(job(page, "unit", ".selected")).toBeVisible();
    await box.locator("[data-a=open]").click();
    await expect(page.locator(".code-tab", { hasText: "tests.yml" })).toBeVisible();
    await expect(page.locator(".code-pipe")).toBeHidden();
    // the whole block is selected, not just the line with the name
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("stage: test");
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString() ?? "")).toContain("script: [make test]");
    // «⇢ AI» sends the job with its condition and switches to the terminal, where the AI panel is
    await page.locator("[data-a=pipeline]").click();
    await job(page, "unit").click();
    await page.locator(".pipe-detail [data-a=ai]").click();
    expect(await page.evaluate(() => (window as any).__sent)).toContain("Задача «unit»");
    expect(await page.evaluate(() => (window as any).__sent)).toContain("запустится");
  });

  test("a job whose extends template is not in the read files still shows its matrix", async ({ app, page }) => {
    const ci = `stages: [ota]
ota::neo:
  extends: ".ota_neo_matrix"
  parallel:
    matrix:
      - OTA: [a, b]
        NEO: [1, 2, 3]
`;
    await app.override("code_read", { text: ci });
    await page.locator("[data-a=pipeline]").click();
    // the parent template is outside the files: the job is still on the graph, with its matrix size
    const neo = job(page, "ota::neo", ".unknown");
    await expect(neo).toBeVisible();
    await expect(neo).toContainText("×6");
    await neo.click();
    const box = page.locator(".pipe-detail");
    await expect(box).toContainText("extends .ota_neo_matrix");
    await expect(box).toContainText("условие задачи неизвестно");
    await expect(box.locator(".pipe-matrix")).toContainText("OTA: a, b");
    await expect(box.locator(".pipe-matrix")).toContainText("×6");
  });

  test("needs are clickable, stages collapse, and the search filters the cards", async ({ page }) => {
    await page.locator("[data-a=pipeline]").click();
    await job(page, "unit").click();
    // a dependency in the detail panel is a link: it selects build and brings its card into view
    await page.locator(".pipe-detail .pipe-dep", { hasText: "build" }).click();
    await expect(page.locator(".pipe-detail-head")).toContainText("build");
    await expect(job(page, "build", ".selected")).toBeVisible();
    // a stage header collapses its column
    const testStage = page.locator(".pipe-col h4").filter({ hasText: /^test/ });
    await testStage.click();
    await expect(job(page, "unit")).toBeHidden();
    await testStage.click();
    await expect(job(page, "unit")).toBeVisible();
    // search hides everything that does not match
    await page.locator(".pipe-find").fill("deploy");
    await expect(job(page, "deploy-prod")).toBeVisible();
    await expect(job(page, "unit")).toBeHidden();
    await page.locator(".pipe-find").fill("");
    await expect(job(page, "unit")).toBeVisible();
    // a coloured counter works as a status filter
    await page.locator(".pipe-stat.skip").click();
    await expect(job(page, "deploy-prod")).toBeVisible();
    await expect(job(page, "unit")).toBeHidden();
    await page.locator(".pipe-reset").click();
    await expect(job(page, "unit")).toBeVisible();
  });

  test("«Обновить» rereads the CI files without closing the graph", async ({ app, page }) => {
    await page.locator("[data-a=pipeline]").click();
    await expect(job(page, "unit")).toBeVisible();
    // the file changed on disk: the refresh reads it again instead of reopening the tab
    const ci = `stages: [test]
nightly:
  stage: test
  script: [make nightly]
`;
    await app.override("code_read", { text: ci });
    await page.locator(".pipe-bar [data-a=refresh]").click();
    await expect(job(page, "nightly")).toBeVisible();
    await expect(job(page, "unit")).toHaveCount(0);
  });

  test("the button is hidden in a project without CI", async ({ app, page }) => {
    await app.override("fs_list", [{ name: "main.tf", dir: false, link: false, size: 10 }]);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("open-in-code", { detail: { path: "/home/demo/projects/plain" } })));
    await expect(page.locator("[data-a=pipeline]")).toBeHidden();
  });
});
