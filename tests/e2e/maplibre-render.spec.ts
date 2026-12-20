import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// maplibre-gl 6 is ESM-only (no default export) and loads its worker from a
// URL that only exists if src/lib/maplibre.ts set it. Either regression leaves
// an empty map container with no build error, so these load real maps and
// require a WebGL canvas, the emitted worker, and zero page errors.
//
// Tile and style hosts are stubbed out: the canvas and worker do not depend on
// them, and the test must not depend on third-party uptime.

async function watch(page: Page) {
  const pageErrors: string[] = [];
  const workerStatus: number[] = [];
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('response', (r) => {
    if (/maplibre-gl-worker[^/]*\.mjs/.test(r.url())) workerStatus.push(r.status());
  });
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => route.abort(),
  );
  await dismissConsent(page);
  return { pageErrors, workerStatus };
}

async function expectMapRendered(page: Page, container: string, seen: Awaited<ReturnType<typeof watch>>) {
  const canvas = page.locator(`${container} canvas.maplibregl-canvas`);
  await expect(canvas).toHaveCount(1, { timeout: 20_000 });
  await expect(canvas).toBeVisible();
  const box = await canvas.boundingBox();
  expect(box?.width ?? 0).toBeGreaterThan(50);
  expect(box?.height ?? 0).toBeGreaterThan(50);
  expect(
    await canvas.evaluate((c) => (c as HTMLCanvasElement).getContext('webgl2') !== null),
  ).toBe(true);
  await expect.poll(() => seen.workerStatus.length, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(seen.workerStatus.every((s) => s === 200 || s === 304)).toBe(true);
  expect(seen.pageErrors).toEqual([]);
}

test.describe('maplibre-gl 6 renders', () => {
  test('explore map', async ({ page }) => {
    const seen = await watch(page);
    await page.goto('/en/explore/map/');
    await expectMapRendered(page, '#map', seen);
  });

  test('MapPicker on observe', async ({ page }) => {
    const seen = await watch(page);
    await page.goto('/en/observe/', { waitUntil: 'domcontentloaded' });
    // Same deterministic route to the post-form as observe-location.spec.ts:
    // a synthetic audio file with no BirdNET model cached skips straight to
    // the continue button, which reveals the location picker.
    await page.evaluate(() => {
      const file = new File([new Uint8Array(2048)], 'call.webm', { type: 'audio/webm' });
      document.dispatchEvent(new CustomEvent('rastrum:files-dropped', { detail: { files: [file] } }));
    });
    await page.locator('#obs2-audio-skip-continue').click({ timeout: 15_000 });
    await expect(page.locator('#obs2-post-form')).toBeVisible();
    await page.locator('#map-picker-open-btn-obs2-map').click();
    await expect(page.locator('#map-modal-obs2-map')).toBeVisible();
    await expectMapRendered(page, '#map-picker-obs2-map', seen);
  });
});
