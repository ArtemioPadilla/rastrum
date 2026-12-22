import { test, expect } from './fixtures/auth';

// On a phone (390 px) a toast sits above the bottom bar's camera button,
// not on it. A toast is placed in the global container the way showToast()
// places it, and its box is compared with the button's.

test.use({ viewport: { width: 390, height: 844 } });

test('a toast clears the camera button at 390 px', async ({ authedPage: page }) => {
  await page.goto('/es/');
  const fab = page.locator('#mbb-fab');
  await expect(fab).toBeVisible();
  await page.evaluate(() => {
    const toast = document.createElement('div');
    toast.id = 'e2e-toast';
    toast.className = 'px-4 py-2 rounded-lg text-sm';
    toast.textContent = 'Guardado';
    document.getElementById('rastrum-toast-container')!.appendChild(toast);
  });
  const toastBox = (await page.locator('#e2e-toast').boundingBox())!;
  const fabBox = (await fab.boundingBox())!;
  // The button's ring (4px) is drawn outside its box.
  expect(toastBox.y + toastBox.height).toBeLessThanOrEqual(fabBox.y - 4);
});

test('a long toast stays clear of the round buttons on the right at 390 px', async ({ authedPage: page }) => {
  await page.goto('/es/');
  await expect(page.locator('#mbb-fab')).toBeVisible();
  await page.evaluate(() => {
    const toast = document.createElement('div');
    toast.id = 'e2e-toast';
    toast.className = 'max-w-sm px-4 py-2 rounded-lg text-sm';
    toast.textContent = 'No se pudo guardar la observación. Revisa tu conexión e inténtalo de nuevo en unos minutos.';
    document.getElementById('rastrum-toast-container')!.appendChild(toast);
  });
  const box = (await page.locator('#e2e-toast').boundingBox())!;
  // The report and share buttons sit 1rem from the edge and are up to 3.5rem wide.
  expect(box.x + box.width).toBeLessThanOrEqual(390 - 4.5 * 16);
  // ...and it still gets the whole width up to them (100vw - 10rem), not half the screen.
  expect(box.width).toBeGreaterThanOrEqual(390 - 10 * 16 - 1);
});

/** --toast-floor as set on <html>: '' while nothing is lifted. */
const floorOf = (page: import('@playwright/test').Page) => () =>
  page.evaluate(() => document.documentElement.style.getPropertyValue('--toast-floor'));

test('with the consent banner open and no toast, nothing is measured or lifted', async ({ authedPage: page }) => {
  const floor = floorOf(page);
  await page.goto('/es/');
  await expect(page.locator('#rastrum-consent-banner')).toBeVisible();
  await page.waitForTimeout(300);
  expect(await floor()).toBe('');
  // A toast lifts the stack; once it is gone, the lift is gone too.
  await page.evaluate(() => {
    const toast = document.createElement('div');
    toast.id = 'e2e-toast';
    toast.textContent = 'Guardado';
    document.getElementById('rastrum-toast-container')!.appendChild(toast);
  });
  await expect.poll(floor).not.toBe('');
  await page.evaluate(() => document.getElementById('e2e-toast')!.remove());
  await expect.poll(floor).toBe('');
});

for (const lang of ['es', 'en'] as const) {
  test(`(${lang}) while the consent banner is open, toasts start above it, and come back down when it closes`, async ({ authedPage: page }) => {
    const floor = floorOf(page);
    await page.goto(`/${lang}/`);
    const banner = page.locator('#rastrum-consent-banner');
    await expect(banner).toBeVisible();
    await expect.poll(floor).toBe('');
    await page.evaluate(() => {
      const toast = document.createElement('div');
      toast.id = 'e2e-toast';
      toast.className = 'max-w-sm px-4 py-2 rounded-lg text-sm bg-red-700 text-white';
      toast.textContent = 'No se pudo guardar. Revisa tu conexión e inténtalo de nuevo.';
      document.getElementById('rastrum-toast-container')!.appendChild(toast);
    });
    const toast = page.locator('#e2e-toast');
    // Two lines at this width, all of it above the banner.
    await expect.poll(async () => (await toast.boundingBox())!.height).toBeGreaterThan(30);
    await expect.poll(async () => {
      const t = (await toast.boundingBox())!;
      const b = (await banner.boundingBox())!;
      return t.y + t.height <= b.y;
    }).toBe(true);

    await page.locator('#rastrum-consent-decline').click();
    await expect(banner).toBeHidden();
    const fab = (await page.locator('#mbb-fab').boundingBox())!;
    await expect.poll(async () => {
      const t = (await toast.boundingBox())!;
      // Back at its own place: just above the camera button.
      return t.y + t.height <= fab.y - 4 && t.y + t.height > fab.y - 40;
    }).toBe(true);
  });
}
