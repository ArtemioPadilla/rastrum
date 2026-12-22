/**
 * A visitor without an account uploads a photo. The outcome matters, not the
 * markup: the photo reaches `identify`, the name shows, and after saving the
 * page says where the observation is and how to publish it. It never waits for
 * a sync that cannot happen. `identify` is mocked: no provider quota is spent.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent, collectPageErrors, mockIdentify } from './fixtures/journey-helpers';

async function photo(page: Page): Promise<Buffer> {
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 640; c.height = 480;
    const g = c.getContext('2d')!;
    g.fillStyle = '#2f7d3b'; g.fillRect(0, 0, 640, 480);
    g.fillStyle = '#e4b7c5'; g.beginPath(); g.arc(320, 240, 120, 0, 7); g.fill();
    return c.toDataURL('image/jpeg', 0.9).split(',')[1];
  });
  return Buffer.from(b64, 'base64');
}

const CASES = [
  { path: '/en/observe/', signIn: '/en/sign-in/?next=%2Fen%2Fprofile%2Fobservations%2F' },
  { path: '/es/observar/', signIn: '/es/ingresar/?next=%2Fes%2Fperfil%2Fobservaciones%2F' },
];

for (const { path, signIn } of CASES) {
  test(`guest photo is identified, saved on the phone and offered an account on ${path}`, async ({ page, context }) => {
    await context.grantPermissions(['geolocation']);
    await context.setGeolocation({ latitude: 19.4, longitude: -99.1 });
    await dismissConsent(page);
    const errors = collectPageErrors(page);

    const calls = await mockIdentify(page);

    await page.goto(path);
    await page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer: await photo(page) });

    await expect.poll(() => calls.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(calls[0].force_provider).toBe('plantnet');
    await expect(page.locator('#obs2-card-v2')).toContainText('Dahlia coccinea');
    await expect(page.locator('#obs2-no-runners')).toBeHidden();

    await page.locator('#obs2-save-btn').click();
    await expect(page.locator('#obs2-success')).toBeVisible();
    const cta = page.locator('#obs2-success-link a');
    await expect(cta).toHaveAttribute('href', signIn);
    await expect(page.locator('#obs2-success')).not.toContainText(/Sincronizando|Syncing/);
    expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
  });
}
