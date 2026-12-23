/**
 * What a new person reads on the way in, from the 2026-12-23 check:
 *   - the sign-in page says when this browser holds observations saved
 *     signed out, and how to keep them (sign in right here);
 *   - the species page names ranks in the page's language and never shows
 *     another language's common name as if it were this one's;
 *   - on a phone the map comes first, the filters start closed, and their
 *     count (including filters that came in a link) stays on the bar.
 * Runs on desktop and on the phone project.
 */
import { test, expect, type Page } from '@playwright/test';
import { dismissConsent, mockIdentify } from './fixtures/journey-helpers';

async function saveSignedOut(page: Page, path: string) {
  await mockIdentify(page);
  await page.goto(path);
  const b64 = await page.evaluate(() => {
    const c = document.createElement('canvas');
    c.width = 320; c.height = 240;
    c.getContext('2d')!.fillRect(0, 0, 320, 240);
    return c.toDataURL('image/jpeg').split(',')[1];
  });
  await page.setInputFiles('#dz-gallery-input', { name: 'flor.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(b64, 'base64') });
  await page.locator('#obs2-save-btn').click({ timeout: 20_000 });
  await expect(page.locator('#obs2-success')).toBeVisible();
}

test.beforeEach(async ({ page }) => { await dismissConsent(page); });

test.describe('sign-in, with observations saved signed out in this browser', () => {
  test('Spanish: says how many, and to sign in right here', async ({ page }) => {
    await saveSignedOut(page, '/es/observar/');
    await expect(page.locator('#obs2-success')).toContainText('en este navegador');
    await page.goto('/es/ingresar/');
    const box = page.locator('#signin-guest-waiting');
    await expect(box).toBeVisible();
    await expect(box).toContainText('Tienes 1 observación guardada en este navegador que aún no se ha subido.');
    await expect(box).toContainText('inicia sesión aquí mismo, en este navegador');
  });

  test('English: the same, and nothing when there is nothing', async ({ page }) => {
    await page.goto('/en/sign-in/');
    await expect(page.locator('#signin-guest-waiting')).toBeHidden();
    await saveSignedOut(page, '/en/observe/');
    await page.goto('/en/sign-in/');
    await expect(page.locator('#signin-guest-waiting')).toBeVisible();
    await expect(page.locator('#signin-guest-waiting')).toContainText('You have 1 observation saved in this browser that is not uploaded yet.');
  });
});

test('the Spanish sign-in subtitle does not say an email was already sent', async ({ page }) => {
  await page.goto('/es/ingresar/');
  await expect(page.getByText('Te enviaremos un enlace mágico por correo.')).toBeVisible();
});

test('after sending, the text holds whether or not the email carries a code', async ({ page }) => {
  await page.route(/\/auth\/v1\/otp/, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: '{}' }));
  await page.goto('/es/ingresar/');
  await page.locator('#email').fill('ana@example.org');
  await page.locator('#send-btn').click();
  await expect(page.locator('#sent-body')).toHaveText('Te enviamos un correo a ana@example.org. Abre el enlace en este mismo navegador o, si trae un código de 6 dígitos, escríbelo aquí. Debería llegar en unos 30 segundos; revisa tu spam si no aparece.');
});

test.describe('the email button and code field say what happens', () => {
  for (const [path, button, field] of [
    ['/es/ingresar/', 'Enviar correo de acceso', 'Código de 6 dígitos (si tu correo lo trae)'],
    ['/en/sign-in/', 'Email me a sign-in link', '6-digit code (if your email has one)'],
  ] as const) {
    test(`${path}: labels, kept after a failed send`, async ({ page }) => {
      await page.route(/\/auth\/v1\/otp/, (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{}' }));
      await page.goto(path);
      const btn = page.locator('#send-btn');
      await expect(btn).toHaveText(button);
      await page.locator('#email').fill('ana@example.org');
      await btn.click();
      await expect(page.locator('#email-err')).toBeVisible();
      await expect(btn).toHaveText(button);
      await expect(page.locator('label[for="code"]')).toHaveText(field);
    });
  }
});

test.describe('species page', () => {
  async function taxon(page: Page) {
    await page.route(/\/rest\/v1\/taxa\?/, (route) => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        id: '11111111-1111-4111-8111-111111111111', scientific_name: 'Alamania punicea', common_name_es: 'Orquídea roja', common_name_en: null,
        kingdom: 'Plantae', phylum: 'Tracheophyta', class: 'Liliopsida', order: 'Asparagales', family: 'Orchidaceae', genus: 'Alamania',
        nom059_status: null, cites_appendix: null, iucn_category: null, is_endemic_mexico: true,
        description_es: null, description_en: null, description_es_source_url: null, description_en_source_url: null, description_es_license: null, description_en_license: null,
      }),
    }));
    await page.route(/\/rest\/v1\/observations\?/, (route) => route.fulfill({ contentType: 'application/json', body: '[]' }));
  }

  test('Spanish: ranks in Spanish, its Spanish name', async ({ page }) => {
    await taxon(page);
    await page.goto('/es/explorar/especies/?slug=Alamania%20punicea');
    const ranks = page.locator('.es-d-taxonomy');
    await expect(ranks).toContainText('Reino');
    await expect(ranks).toContainText('Familia');
    await expect(ranks).not.toContainText('Kingdom');
    await expect(page.locator('.es-d-common')).toHaveText('Orquídea roja');
  });

  test('English: a Spanish-only name is not shown as the English one', async ({ page }) => {
    await taxon(page);
    await page.goto('/en/explore/species/?slug=Alamania%20punicea');
    await expect(page.locator('.es-d-taxonomy')).toContainText('Kingdom');
    await expect(page.locator('.es-d-common')).toHaveText('No common name in English yet.');
    await expect(page.locator('main')).not.toContainText('Orquídea roja');
  });
});

test.describe('map filters', () => {
  test('on a phone the map comes first and the filters start closed; a link\'s filters stay counted', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/es/explorar/mapa/?taxon=Quercus');
    const details = page.locator('#explore-filter-details');
    await expect(details).not.toHaveAttribute('open', '');
    await expect(page.locator('#explore-filter-badge')).toHaveText('1');
    await expect(page.locator('#explore-filter-summary')).toHaveAttribute('aria-label', /1 filtros activos/);
    const bar = await page.locator('#explore-filter-summary').boundingBox();
    expect(bar!.height).toBeGreaterThanOrEqual(44);
    // The map starts on the first screen.
    const map = await page.locator('#explore-map-view-root canvas, #explore-map-view-root [class*="maplibregl"]').first().boundingBox();
    expect(map && map.y).toBeLessThan(844);
    // Opening the filters shows what the link set.
    await page.locator('#explore-filter-summary').click();
    await expect(page.locator('#ef-taxon')).toHaveValue('Quercus');
  });

  test('on a computer the filters start open', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/en/explore/map/');
    await expect(page.locator('#explore-filter-details')).toHaveAttribute('open', '');
  });
});
