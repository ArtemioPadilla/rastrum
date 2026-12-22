import { test, expect } from './fixtures/auth';

// Settings → Preferences, own API keys: on a phone the row wraps instead of
// running off the screen, and the button says "Save" until a key is saved.

test.use({ viewport: { width: 390, height: 844 } });

for (const { path, save, saved } of [
  { path: '/es/perfil/ajustes/preferences/', save: 'Guardar', saved: 'Guardado' },
  { path: '/en/profile/settings/preferences/', save: 'Save', saved: 'Saved' },
]) {
  test(`${path}: the key rows fit a 390 px screen, and "${saved}" only after saving`, async ({ authedPage: page }) => {
    await page.goto(path);
    for (const k of ['plantnet', 'anthropic']) {
      const btn = page.locator(`#${k}-save`);
      await expect(btn).toHaveText(save);
      for (const id of [`#${k}-key`, `#${k}-save`, `#${k}-clear`]) {
        const box = await page.locator(id).boundingBox();
        expect(box, id).not.toBeNull();
        expect(box!.x + box!.width, `${id} fits the screen`).toBeLessThanOrEqual(390);
      }
      // Nothing typed: nothing saved, no "Saved".
      await btn.click();
      await expect(btn).toHaveText(save);
      await page.locator(`#${k}-key`).fill('test-key-not-real');
      await btn.click();
      await expect(btn).toHaveText(saved);
      await expect(btn).toHaveText(save, { timeout: 4000 });
    }
  });
}
