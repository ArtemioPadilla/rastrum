/**
 * What Observe took over from the classic form: the funnel's
 * `observation_saved` event. `identify` is mocked; the visitor has no
 * account, so the observation stays on this device and nothing is synced.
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

async function start(page: Page, path: string): Promise<void> {
  await page.context().grantPermissions(['geolocation']);
  await page.context().setGeolocation({ latitude: 19.4, longitude: -99.1 });
  await dismissConsent(page);
  await mockIdentify(page);
  await page.goto(path);
}

async function upload(page: Page, buffer: Buffer): Promise<void> {
  await page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer });
  await expect(page.locator('#obs2-card-v2')).toContainText('Dahlia coccinea', { timeout: 15_000 });
}

test('a save sends observation_saved with nothing but the draft flag', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __events: unknown[]; posthog: unknown };
    w.__events = [];
    w.posthog = { capture: (name: string, props?: unknown) => w.__events.push([name, props ?? null]) };
  });
  await start(page, '/en/observe/');
  const errors = collectPageErrors(page);
  await upload(page, await photo(page));
  await page.locator('#obs2-save-btn').click();
  await expect(page.locator('#obs2-success')).toBeVisible();
  const saved = await page.evaluate(() => (window as unknown as { __events: [string, unknown][] }).__events
    .filter(([name]) => name === 'observation_saved'));
  expect(saved).toEqual([['observation_saved', { draft: false }]]);
  expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
});
