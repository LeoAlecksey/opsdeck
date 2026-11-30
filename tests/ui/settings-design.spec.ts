import { test, expect } from './fixtures';

for (const theme of ['dark', 'light']) {
  test(`settings layout and form ownership: ${theme}`, async ({ app, page }) => {
    await app.view('settings');
    await page.locator('.app-appearance').selectOption(theme);
    await expect(page.locator('.settings-nav a')).toHaveCount(8);
    expect(await page.locator('.settings-main-form').evaluate(form =>
      ['keepass_path', 'ai_host', 'obsidian_vault', 'winbox_path', 'update_auto_check'].every(name =>
        (form as HTMLFormElement).elements.namedItem(name) !== null))).toBe(true);
    await page.locator('.settings-nav a[href="#settings-ai"]').click();
    await expect(page.locator('#settings-ai')).toBeInViewport();
    await page.locator('.settings-nav a[href="#settings-general"]').click();
    await page.screenshot({ path: `/tmp/opsdeck-settings-${theme}.png` });
    await page.setViewportSize({ width: 780, height: 700 });
    expect(await page.locator('.settings').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  });
}
