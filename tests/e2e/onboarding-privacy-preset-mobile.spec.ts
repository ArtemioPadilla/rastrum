/**
 * The welcome tour's privacy step says who sees what under each preset
 * before the person chooses, and the private one really makes the profile
 * private (approved followers only). Runs on desktop and on the phone
 * project (the file name puts it in both). The PATCH to `users` is
 * answered here; nothing reaches Supabase.
 */
import { expect, type Page } from '@playwright/test';
import { test } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

async function privacyStep(page: Page, path = '/en/') {
  await dismissConsent(page);
  await page.goto(path);
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rastrum:replay-onboarding')));
  const dialog = page.locator('#onboarding-tour');
  await expect(dialog).toBeVisible();
  for (let i = 0; i < 5; i++) await page.locator('#onb-next').click();
  await expect(dialog.locator('[data-preset]')).toHaveCount(3);
  return dialog;
}

/** Answers the profile PATCH and records its body. */
async function answerPatch(page: Page, status: number): Promise<Array<Record<string, unknown>>> {
  const bodies: Array<Record<string, unknown>> = [];
  await page.route(/\/rest\/v1\/users\?/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    return status < 300
      ? route.fulfill({ status: 204, body: '' })
      : route.fulfill({ status, contentType: 'application/json', body: '{"code":"XX000","message":"boom"}' });
  });
  return bodies;
}

test('each preset says who sees what before choosing; private saves a private profile', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  const dialog = await privacyStep(page);
  const privateBtn = dialog.locator('[data-preset="private_observer"]');
  await expect(privateBtn.locator('[data-preset-desc]')).toContainText('Only followers you approve');
  await expect(privateBtn.locator('[data-preset-desc]')).toContainText('validation queue');
  await expect(dialog.locator('[data-preset="researcher"] [data-preset-desc]')).toBeVisible();
  await expect(dialog.locator('[data-preset="open_scientist"] [data-preset-desc]')).toBeVisible();

  await privateBtn.click();
  // The pick is one PATCH carrying the matrix (the tour's own "done" flag is another).
  await expect.poll(() => bodies.filter((b) => 'profile_privacy' in b).length).toBe(1);
  const matrix = bodies.find((b) => 'profile_privacy' in b)!.profile_privacy as Record<string, string>;
  expect(matrix.profile).toBe('private');
  expect(Object.values(matrix).every((v) => v === 'private')).toBe(true);
});

test('Spanish: the same preset is called the same here and in settings', async ({ authedPage: page }) => {
  await answerPatch(page, 204);
  const dialog = await privacyStep(page, '/es/');
  await expect(dialog.locator('[data-preset="open_scientist"]')).toContainText('Científico abierto');
  await expect(dialog.locator('[data-preset="private_observer"] [data-preset-desc]')).toContainText('Solo los seguidores que apruebes');
});

test('a pick that is not saved says so', async ({ authedPage: page }) => {
  await answerPatch(page, 500);
  const dialog = await privacyStep(page);
  await dialog.locator('[data-preset="private_observer"]').click();
  await expect(page.locator('#rastrum-toast-container [role="alert"]')).toBeVisible();
});

for (const size of [{ width: 390, height: 844 }, { width: 360, height: 640 }]) {
  test(`the privacy step fits a ${size.width}×${size.height} screen`, async ({ authedPage: page }) => {
    await page.setViewportSize(size);
    await answerPatch(page, 204);
    const dialog = await privacyStep(page);
    const box = await dialog.locator('#onb-tooltip').boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(size.width + 0.5);
    // Every choice can be reached and read: each button lies on the page.
    for (const key of ['open_scientist', 'researcher', 'private_observer']) {
      const b = await dialog.locator(`[data-preset="${key}"]`).boundingBox();
      expect(b, key).not.toBeNull();
      expect(b!.x + b!.width, key).toBeLessThanOrEqual(size.width + 0.5);
    }
    await dialog.locator('[data-preset="private_observer"]').scrollIntoViewIfNeeded();
    await expect(dialog.locator('[data-preset="private_observer"]')).toBeInViewport();
    await expect(page.locator('#onb-next')).toBeVisible();
  });
}

test('a pick whose preset list cannot load says so too, and sends nothing', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await page.route(/privacy-presets[^/]*\.js/, (route) => route.abort());
  const dialog = await privacyStep(page);
  await dialog.locator('[data-preset="private_observer"]').click();
  await expect(page.locator('#rastrum-toast-container [role="alert"]')).toBeVisible();
  expect(bodies.filter((b) => 'profile_privacy' in b)).toEqual([]);
});
