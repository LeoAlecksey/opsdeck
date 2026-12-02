import { test, expect } from './fixtures';
const modules = ['terminal', 'k8s', 'web', 'alerts', 'net', 'ssh', 'monitor', 'sftp', 'yc', 'db', 'tasks', 'vault', 'passbolt', 'gopass', 'winbox', 'agent'];
test.use({ demo: { modules, overrides: { pb_status: { configured: false, unlocked: false, mfa: [], url: "", user: "", server_fingerprint: "", entries: 0, unreadable: 0, warnings: [], lock_minutes: 0, keep_open: false } } } });
for (const theme of ['dark', 'light']) {
  test(`module surfaces ${theme}`, async ({ app, page }) => {
    test.setTimeout(90_000);
    await app.view('settings');
    await page.locator('.app-appearance').selectOption(theme);
    for (const id of modules) {
      await app.view(id);
      await expect(page.locator('section.view:not([hidden])')).toBeVisible();
      await page.screenshot({ path: `/tmp/opsdeck-${id}-${theme}.png` });
      if (['web', 'alerts', 'net', 'ssh', 'yc', 'db', 'tasks', 'winbox', 'agent'].includes(id)) {
        await page.setViewportSize({ width: 900, height: 700 });
        const bar = page.locator('section.view:not([hidden]) .page-head, section.view:not([hidden]) .db-bar').first();
        await expect(bar).toBeVisible();
        expect(await bar.evaluate(el => el.scrollWidth <= el.clientWidth + 1), `${id} toolbar overflow`).toBe(true);
        await page.setViewportSize({ width: 1440, height: 900 });
      }
    }
  });
}
