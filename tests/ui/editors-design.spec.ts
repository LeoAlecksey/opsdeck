import { test, expect } from './fixtures';
for (const theme of ['dark', 'light']) {
  test(`workbench layout ${theme}`, async ({ app, page }) => {
    await app.view('settings');
    await page.locator('.app-appearance').selectOption(theme);
    await app.view('code');
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('open-in-code', { detail: { path: '/home/demo/projects/infra/main.tf' } })));
    await expect(page.locator('.code-tab').first()).toBeVisible();
    await page.screenshot({ path: `/tmp/opsdeck-ide-${theme}.png` });
    await app.view('notes');
    await page.locator('.note-item').first().click();
    await expect(page.locator('.notes-document-title')).not.toBeEmpty();
    await page.screenshot({ path: `/tmp/opsdeck-notes-${theme}.png` });
    await page.setViewportSize({ width: 850, height: 700 });
    expect(await page.locator('.notes-main').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}
