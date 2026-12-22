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
  { path: '/en/observe/', common: 'Red dahlia', signIn: '/en/sign-in/?next=%2Fen%2Fprofile%2Fobservations%2F' },
  { path: '/es/observar/', common: 'Dalia roja', signIn: '/es/ingresar/?next=%2Fes%2Fperfil%2Fobservaciones%2F' },
];

for (const { path, common, signIn } of CASES) {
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
    const card = page.locator('#obs2-card-v2');
    await expect(card).toContainText('Dahlia coccinea');
    await expect(card).toContainText(common);
    // Nothing is saved yet: the card must not say so, and the save step waits.
    await expect(card).not.toContainText(/guardad|saved/i);
    await expect(page.locator('[data-step-btn="save"]')).not.toHaveClass(/ps-running/);
    // Even a confident result can be corrected.
    await card.locator('[data-card-action="other"]').click();
    await expect(page.locator('#obs2-taxon-input')).toBeVisible();
    await expect(page.locator('#obs2-no-runners')).toBeHidden();

    await page.locator('#obs2-save-btn').click();
    await expect(page.locator('#obs2-success')).toBeVisible();
    const cta = page.locator('#obs2-success-link a');
    await expect(cta).toHaveAttribute('href', signIn);
    await expect(page.locator('#obs2-success')).not.toContainText(/Sincronizando|Syncing/);
    expect(errors.filter((e) => !e.includes('supabaseUrl is required'))).toEqual([]);
  });
}

test('when PlantNet has no answer, a Spanish reader is told in Spanish and can go on', async ({ page }) => {
  await dismissConsent(page);
  await mockIdentify(page, { error: 'plantnet_no_result', hint: 'PlantNet could not identify this photo.' });
  await page.goto('/es/observar/');
  await page.setInputFiles('#dz-gallery-input', { name: 'ave.jpg', mimeType: 'image/jpeg', buffer: await photo(page) });
  await expect(page.locator('#obs2-identify-error-msg')).toContainText('PlantNet solo reconoce plantas');
  await page.locator('#obs2-identify-error-continue').click();
  await expect(page.locator('#obs2-save-btn')).toBeVisible();
});

/** What a finger would touch at the centre of an element. */
async function onTop(page: Page, selector: string): Promise<boolean> {
  const el = page.locator(selector);
  return el.evaluate((node) => {
    node.scrollIntoView({ block: 'center' });
    const r = node.getBoundingClientRect();
    return [0.1, 0.5, 0.9].every((fx) => {
      const hit = document.elementFromPoint(r.left + r.width * fx, r.top + r.height / 2);
      return !!hit && node.contains(hit);
    });
  });
}

test('on a first visit from a phone nothing covers the form or the result', async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 851 });
  await dismissConsent(page);
  await mockIdentify(page);
  await page.goto('/es/observar/?onb=demo');
  // The lesson shows the photo it talks about.
  await expect(page.locator('#dz-previews img')).toBeVisible();
  await expect(page.locator('#obs2-card-v2')).toContainText('Dalia roja');
  for (const s of ['#obs2-card-v2', '#obs2-notes', '#obs2-save-btn']) expect(await onTop(page, s), s).toBe(true);
});
