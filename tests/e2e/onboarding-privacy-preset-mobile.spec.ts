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

const PRIVATE_MATRIX: Record<string, string> = Object.fromEntries([
  'profile', 'real_name', 'bio', 'location', 'stats_counts', 'observation_map', 'calendar_heatmap',
  'taxonomic_donut', 'top_species', 'streak', 'badges', 'activity_feed', 'validation_rep', 'obs_list',
  'watchlist', 'goals', 'karma_total', 'expertise', 'pokedex',
].map((k) => [k, 'private']));

/** Answers the tour's read of the account's own saved matrix. */
async function savedMatrix(page: Page, answer: Record<string, string> | null | 'fail'): Promise<void> {
  await page.route(/\/rest\/v1\/users\?/, async (route) => {
    const url = new URL(route.request().url());
    if (route.request().method() !== 'GET' || url.searchParams.get('select') !== 'profile_privacy') return route.fallback();
    if (answer === 'fail') return route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"XX000","message":"boom"}' });
    const single = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const row = { profile_privacy: answer };
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(single ? row : [row]) });
  });
}

const matrixPatches = (bodies: Array<Record<string, unknown>>) => bodies.filter((b) => 'profile_privacy' in b);

async function nextPastPrivacy(page: Page): Promise<void> {
  await page.locator('#onb-next').click();
  await expect(page.locator('#onb-step-label')).toHaveText(/7/);
  await page.waitForTimeout(800);
}

test('a private account on a new phone keeps its setting when the person just taps Next', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await savedMatrix(page, PRIVATE_MATRIX);
  const dialog = await privacyStep(page);
  await expect(dialog.locator('[data-preset="private_observer"]')).toHaveAttribute('aria-pressed', 'true');
  await nextPastPrivacy(page);
  expect(matrixPatches(bodies)).toEqual([]);
});

test('a custom matrix is not written over by Next, and the step says so', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await savedMatrix(page, { ...PRIVATE_MATRIX, profile: 'public', bio: 'public' });
  const dialog = await privacyStep(page);
  await expect(dialog.locator('[data-preset-keep]')).toHaveText('Your current settings stay as they are unless you pick one');
  for (const key of ['open_scientist', 'researcher', 'private_observer']) {
    await expect(dialog.locator(`[data-preset="${key}"]`)).toHaveAttribute('aria-pressed', 'false');
  }
  await nextPastPrivacy(page);
  expect(matrixPatches(bodies)).toEqual([]);
});

test('a new account that taps Next gets the recommended Researcher preset, as before', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await savedMatrix(page, null);
  const dialog = await privacyStep(page);
  await expect(dialog.locator('[data-preset="researcher"]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#onb-next').click();
  await expect.poll(() => matrixPatches(bodies).length).toBe(1);
  expect((matrixPatches(bodies)[0].profile_privacy as Record<string, string>).profile).toBe('public');
  expect(matrixPatches(bodies)[0].profile_public).toBe(true);
});

test('when the saved setting cannot be read, Next writes nothing', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await savedMatrix(page, 'fail');
  const dialog = await privacyStep(page);
  await expect(dialog.locator('[data-preset-keep]')).toBeVisible();
  await nextPastPrivacy(page);
  expect(matrixPatches(bodies)).toEqual([]);
});

test('Back and closing the tour write nothing either', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await savedMatrix(page, null);
  await privacyStep(page);
  await page.locator('#onb-back').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#onboarding-tour')).toBeHidden();
  await page.waitForTimeout(800);
  expect(matrixPatches(bodies)).toEqual([]);
});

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
  const body = bodies.find((b) => 'profile_privacy' in b)!;
  const matrix = body.profile_privacy as Record<string, string>;
  expect(matrix.profile).toBe('private');
  // As Settings → Privacy writes it: the legacy boolean follows the facet.
  expect(body.profile_public).toBe(false);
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

for (const width of [320, 360, 390]) {
  for (const path of ['/en/', '/es/']) {
    test(`every tour step's buttons stay inside the dialog at ${width} px (${path})`, async ({ authedPage: page }) => {
      await page.setViewportSize({ width, height: 740 });
      await answerPatch(page, 204);
      await savedMatrix(page, PRIVATE_MATRIX);
      await dismissConsent(page);
      await page.goto(path);
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('rastrum:replay-onboarding')));
      const tooltip = page.locator('#onb-tooltip');
      await expect(tooltip).toBeVisible();
      for (let step = 1; step <= 7; step++) {
        await expect(page.locator('#onb-step-label')).toHaveText(new RegExp(String(step)));
        const box = (await tooltip.boundingBox())!;
        for (const id of ['onb-skip', 'onb-back', 'onb-next']) {
          const btn = page.locator(`#${id}`);
          if (!(await btn.isVisible())) continue;
          const b = (await btn.boundingBox())!;
          expect(b.x, `${id} step ${step}`).toBeGreaterThanOrEqual(box.x - 0.5);
          expect(b.x + b.width, `${id} step ${step}`).toBeLessThanOrEqual(box.x + box.width + 0.5);
        }
        if (step < 7) await page.locator('#onb-next').click();
      }
    });
  }
}

test('a pick whose preset list cannot load says so too, and sends nothing', async ({ authedPage: page }) => {
  const bodies = await answerPatch(page, 204);
  await page.route(/privacy-presets[^/]*\.js/, (route) => route.abort());
  const dialog = await privacyStep(page);
  await dialog.locator('[data-preset="private_observer"]').click();
  await expect(page.locator('#rastrum-toast-container [role="alert"]')).toBeVisible();
  expect(bodies.filter((b) => 'profile_privacy' in b)).toEqual([]);
});

test('a tapped pick that failed to save is sent again on Next', async ({ authedPage: page }) => {
  const bodies: Array<Record<string, unknown>> = [];
  let calls = 0;
  await page.route(/\/rest\/v1\/users\?/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (!('profile_privacy' in body)) return route.fulfill({ status: 204, body: '' });
    bodies.push(body);
    calls++;
    return calls === 1
      ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"XX000","message":"boom"}' })
      : route.fulfill({ status: 204, body: '' });
  });
  await savedMatrix(page, null);
  const dialog = await privacyStep(page);
  await dialog.locator('[data-preset="private_observer"]').click();
  await expect(page.locator('#rastrum-toast-container [role="alert"]')).toBeVisible();
  await page.locator('#onb-next').click();
  await expect.poll(() => bodies.length).toBe(2);
  expect((bodies[1].profile_privacy as Record<string, string>).profile).toBe('private');
});

test('signed out, the step promises nothing about settings', async ({ page }) => {
  await dismissConsent(page);
  await page.goto('/en/');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('rastrum:replay-onboarding')));
  for (let i = 0; i < 5; i++) await page.locator('#onb-next').click();
  await expect(page.locator('[data-preset]')).toHaveCount(3);
  await page.waitForTimeout(500);
  await expect(page.locator('[data-preset-keep]')).toBeHidden();
});

test('two quick picks are saved one after the other, the last one last', async ({ authedPage: page }) => {
  const log: Array<{ preset: string; at: number; done?: number }> = [];
  await page.route(/\/rest\/v1\/users\?/, async (route) => {
    if (route.request().method() !== 'PATCH') return route.fallback();
    const body = route.request().postDataJSON() as Record<string, unknown>;
    if (!('profile_privacy' in body)) return route.fulfill({ status: 204, body: '' });
    const entry = { preset: (body.profile_privacy as Record<string, string>).profile, at: Date.now() } as { preset: string; at: number; done?: number };
    log.push(entry);
    if (log.length === 1) await new Promise((r) => setTimeout(r, 1_000));
    entry.done = Date.now();
    return route.fulfill({ status: 204, body: '' });
  });
  await savedMatrix(page, null);
  const dialog = await privacyStep(page);
  await dialog.locator('[data-preset="open_scientist"]').click();
  await dialog.locator('[data-preset="private_observer"]').click();
  await expect.poll(() => log.filter((e) => e.done).length, { timeout: 10_000 }).toBe(2);
  expect(log.map((e) => e.preset)).toEqual(['public', 'private']);
  expect(log[1].at).toBeGreaterThanOrEqual(log[0].done!);
  await expect(dialog.locator('[data-preset="private_observer"]')).toHaveAttribute('aria-pressed', 'true');
});
