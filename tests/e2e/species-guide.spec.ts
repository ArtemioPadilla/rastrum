/**
 * Species guide (static GBIF snapshot): reachable from the menu and the
 * home page, searchable, and "Record this species" carries the species to
 * the observe page, which asks before using it as the identification.
 */
import { test, expect } from '@playwright/test';

test('the home page and the menu lead to the guide', async ({ page }) => {
  await page.goto('/es/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('main a[href="/es/especies/"]')).toHaveCount(1);
  expect(await page.locator('header a[href="/es/especies/"]').count()).toBeGreaterThan(0);
});

test('the guide filters by any Spanish name, without accents', async ({ page }) => {
  await page.goto('/es/especies/');
  await page.getByLabel('Buscar en la guía').fill('otorongo');
  const jaguar = page.locator('#species-guide a[href="/es/especies/panthera-onca/"]');
  await expect(jaguar).toBeVisible();
  await expect(page.locator('#species-guide li:visible')).toHaveCount(1);
  await page.getByLabel('Buscar en la guía').fill('zzzz');
  await expect(page.locator('#species-guide-status')).toHaveText('Ninguna especie de la guía coincide.');
  await page.getByLabel('Buscar en la guía').fill('');
  await expect(jaguar).toBeVisible();
});

test('recording from a species page asks before using the species', async ({ page }) => {
  await page.goto('/es/especies/panthera-onca/');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Jaguar');
  await expect(page.locator('[data-nom059="P"]')).toContainText('En peligro de extinción');
  await page.getByRole('link', { name: 'Registrar esta especie' }).click();
  await expect(page).toHaveURL(/\/es\/observar\/\?species=/);

  const banner = page.locator('#obs2-suggested-banner');
  await expect(banner).toContainText('Vas a registrar: Jaguar (Panthera onca).');

  const input = page.locator('#obs2-taxon-input');
  await page.evaluate(() => document.getElementById('obs2-post-form')?.classList.remove('hidden'));
  await expect(input).toHaveValue('');
  await page.getByRole('button', { name: 'Sí, es esta especie' }).click();
  await expect(input).toHaveValue('Panthera onca');
  await expect(page.locator('#obs2-suggested-confirm')).toContainText('Se guardará como Jaguar (Panthera onca)');

  await banner.getByRole('button', { name: 'Quitar' }).click();
  await expect(banner).toBeHidden();
  await expect(input).toHaveValue('');
  await expect(page).toHaveURL(/\/es\/observar\/$/);
});

test('a species nobody has recorded yet offers to record the first one', async ({ page }) => {
  await page.route('**/rest/v1/taxa**', (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }));
  await page.goto('/es/explorar/especies/?slug=Panthera%20onca');
  await expect(page.locator('.es-d-empty')).toContainText('Todavía no hay observaciones de esta especie');
  await expect(page.locator('.es-d-empty-observe')).toHaveAttribute('href', /\/es\/observar\/\?species=Panthera\+onca$/);
  await expect(page.locator('.es-d-map')).toBeHidden();
});

// 1×1 PNG: the page must not depend on iNaturalist's bucket to pass.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const PHOTOS = 'https://inaturalist-open-data.s3.amazonaws.com/**';

test('a species page shows a credited photo, its months and states, and its family', async ({ page }) => {
  await page.route(PHOTOS, (route) => route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL }));
  await page.goto('/es/especies/panthera-onca/');
  const figure = page.locator('[data-species-photo]');
  await expect(figure.getByRole('img')).toHaveAttribute('alt', 'Foto de Jaguar');
  await expect(figure.getByRole('link', { name: /^Foto: ./ })).toHaveAttribute('href', /^https:\/\/www\.inaturalist\.org\/photos\/\d+$/);
  await expect(figure.locator('a[rel~="license"]')).toHaveAttribute('href', /^https:\/\/creativecommons\.org\//);

  const records = page.locator('[data-species-records]');
  await expect(records.getByRole('listitem')).toHaveCount(12);
  await expect(records.getByRole('listitem').first()).toContainText(/enero: [\d,]+/);
  await expect(records).toContainText('Estados con más registros:');

  await page.locator('[data-species-related] a').first().click();
  await expect(page).toHaveURL(/\/es\/especies\/[a-z-]+\/$/);
  await expect(page.locator('[data-species-related] a[href="/es/especies/panthera-onca/"]')).toHaveCount(1);
});

test('a photo that no longer loads leaves no empty frame', async ({ page }) => {
  await page.route(PHOTOS, (route) => route.fulfill({ status: 404, body: '' }));
  await page.goto('/en/species/panthera-onca/');
  await expect(page.locator('[data-species-photo]')).toHaveCount(0);
  await expect(page.locator('[data-species-records]')).toBeVisible();
});
