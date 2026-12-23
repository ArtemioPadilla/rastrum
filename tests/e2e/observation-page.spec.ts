import { test, expect, type Page } from '@playwright/test';
import { collectPageErrors, dismissConsent } from './fixtures/journey-helpers';

// The observation page as people reach it: a link in a chat, on a phone, often
// without an account. Backend mocked; nothing here touches production.

const ID = '7d0c9c3e-5a1b-4c2d-9e8f-1a2b3c4d5e6f';
const OWNER = '11111111-1111-4111-8111-111111111111';
const PHOTO = 'https://media.e2e.test/coyote.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

const coyote = {
  id: ID, observed_at: '2026-05-02T18:00:00Z', obscure_level: 'none', state_province: 'Oaxaca', habitat: null, weather: null,
  establishment_means: 'wild', observer_id: OWNER, last_material_edit_at: null, is_range_extension: false,
  location_public: null, evidence_type: 'direct_sighting', content_sensitive: false, vital_status: null, primary_taxon_id: 't-1',
  places: { slug: 'h3_17p06_m96p72', name: 'Zona H3 h3_17p06_m96p72', place_type: 'h3_cell' },
  taxa: { slug: 'canis-latrans', scientific_name: 'Canis latrans', common_name_es: 'Coyote', common_name_en: 'Coyote (en)' },
  media_files: [{ id: 'p-1', url: PHOTO, thumbnail_url: null, is_primary: true, sort_order: 0, deleted_at: null, media_type: 'photo', mime_type: 'image/png' }],
  users: { username: 'ana', profile_public: true },
  identifications: [{ id: 'i-1', scientific_name: 'Canis latrans', is_primary: true, is_research_grade: false, confidence: 0.92, source: 'plantnet', validated_by: null, created_at: '2026-05-02T18:00:00Z', validator: null }],
};

const account = (id: string) => ({ id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' });

async function backend(page: Page, answer: () => { status?: number; rows?: unknown[] } = () => ({ rows: [coyote] }), viewerId?: string) {
  const reads: URL[] = [];
  if (viewerId) {
    await page.addInitScript((user) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
      access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer', user,
    })), account(viewerId));
  }
  await dismissConsent(page);
  await page.route(PHOTO, (r) => r.fulfill({ status: 200, contentType: 'image/png', body: PNG }));
  await page.route(/\/auth\/v1\//, (r) => (viewerId && r.request().url().includes('/user')
    ? r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(account(viewerId)) })
    : r.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' })));
  await page.route(/\/rest\/v1\//, (r) => {
    const url = new URL(r.request().url());
    if (!url.pathname.endsWith('/observations')) return r.fulfill({ status: 200, contentType: 'application/json', body: '[]' });
    reads.push(url);
    const { status = 200, rows = [] } = answer();
    const one = (r.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(status !== 200 ? { message: 'down' } : one ? rows[0] : rows) });
  });
  return reads;
}

const open = (page: Page) => page.goto(`/share/obs/?id=${ID}`);

test.describe('language', () => {
  test.describe('Spanish phone', () => {
    test.use({ locale: 'es-MX' });
    test('stays on the neutral address, in Spanish', async ({ page }) => {
      await backend(page);
      await open(page);
      await expect(page.locator('html')).toHaveAttribute('lang', 'es');
      await expect(page).toHaveURL(`/share/obs/?id=${ID}`);
      await expect(page.locator('#species')).toHaveText('Coyote');
      await expect(page.locator('#species-scientific')).toHaveText('Canis latrans');
      await expect(page.locator('#meta')).toHaveText('2 de mayo de 2026 · Oaxaca');
      await expect(page).toHaveTitle('Coyote — Rastrum');
    });
  });

  test('an English reader gets English, and can switch to Spanish and back', async ({ page }) => {
    await backend(page);
    await open(page);
    await expect(page).toHaveURL(`/share/obs/en/?id=${ID}`);
    await expect(page.locator('#species')).toHaveText('Coyote (en)');

    await page.locator('footer a[data-lang-switch="es"]').click();
    await expect(page).toHaveURL(`/share/obs/?id=${ID}`);
    await expect(page.locator('#species')).toHaveText('Coyote');
    // The choice sticks: the browser is still in English.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('lang', 'es');

    await page.locator('footer a[data-lang-switch="en"]').click();
    await expect(page).toHaveURL(`/share/obs/en/?id=${ID}`);
  });

  test('follows the language of the page the reader came from', async ({ page }) => {
    await backend(page);
    await page.goto('/es/acerca/');
    await page.evaluate((id) => {
      const a = document.createElement('a');
      a.href = `/share/obs/?id=${id}`;
      document.body.append(a);
      a.click();
    }, ID);
    await expect(page).toHaveURL(`/share/obs/?id=${ID}`);
    await expect(page.locator('#species')).toHaveText('Coyote');
  });
});

test.describe('a visitor without an account', () => {
  test.use({ locale: 'es-MX' });

  test('sees what it is and how to take part, without scrolling on a phone', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const errors = collectPageErrors(page);
    await backend(page);
    await open(page);

    const floor = (await page.locator('#mobile-bottom-bar').boundingBox())!.y;
    for (const target of ['#species', '#observer', '#obs-invite-observe']) {
      await expect(page.locator(target)).toBeVisible();
      const box = (await page.locator(target).boundingBox())!;
      expect(box.y + box.height, `${target} above the bottom bar`).toBeLessThanOrEqual(floor);
    }
    await expect(page.locator('#id-status')).toHaveText('Nombre por confirmar');
    await expect(page.locator('#id-source')).toHaveText('Sugerido por PlantNet · 92%');
    await expect(page.locator('#observer')).toHaveText('@ana');
    await expect(page.locator('#obs-invite-observe')).toHaveAttribute('href', '/es/observar/');
    // One invitation, not a row of sign-in buttons; and no grid-cell "place".
    await expect(page.locator('#follow-mount')).toBeHidden();
    await expect(page.locator('#ask-rastrum-link')).toBeHidden();
    await expect(page.locator('#ci-ask-ai-btn')).toBeHidden();
    await expect(page.locator('#obs-place-chip')).toBeHidden();
    await expect(page.locator('#manage-panel')).toBeHidden();
    // The floating feedback button would sit on the invitation.
    await expect(page.locator('#report-issue-btn')).toBeHidden();
    // Fields nobody filled in are not listed.
    await expect(page.locator('#detail-habitat')).toBeHidden();
    await expect(page.locator('#detail-establishment')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('signing in to suggest a name comes back to this observation', async ({ page }) => {
    await backend(page);
    await open(page);
    const back = `/share/obs/?id=${ID}`;
    await expect(page.locator('#obs-invite-suggest')).toHaveAttribute('href', `/es/ingresar/?next=${encodeURIComponent(`${back}&suggest=1`)}`);
    await expect(page.locator('.comments-signin a')).toHaveAttribute('href', `/es/ingresar/?next=${encodeURIComponent(back)}`);
  });

  test('one read brings everything, and never asks for a display name', async ({ page }) => {
    const reads = await backend(page);
    await open(page);
    await expect(page.locator('[data-photo-hero] img')).toHaveAttribute('src', PHOTO);
    await expect(page.locator('#community-ids-empty')).toBeVisible();
    expect(reads).toHaveLength(1);
    expect(reads[0].searchParams.get('select')).not.toContain('display_name');
  });

  test.describe('main photo', () => {
    const FULL = 'https://media.rastrum.org/observations/e2e/coyote.jpg';
    const SMALL = 'https://media.rastrum.org/cdn-cgi/image/width=640,format=avif,fit=cover,quality=80/observations/e2e/coyote.jpg';
    const stored = { ...coyote, media_files: [{ ...coyote.media_files[0], url: FULL }] };

    async function photoServer(page: Page, smallStatus = 200) {
      const asked: string[] = [];
      await page.route((url) => url.hostname === 'media.rastrum.org', (r) => {
        const url = r.request().url();
        asked.push(url);
        const status = url.includes('/cdn-cgi/') ? smallStatus : 200;
        return r.fulfill({ status, contentType: 'image/png', body: status === 200 ? PNG : '' });
      });
      await backend(page, () => ({ rows: [stored] }));
      return asked;
    }

    test('a phone downloads the small copy, and the viewer opens the original', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      const asked = await photoServer(page);
      await open(page);
      const hero = page.locator('[data-photo-hero] img');
      await expect(hero).toHaveAttribute('src', SMALL);
      await expect(hero).toHaveAttribute('alt', 'Coyote'); // the gallery took over
      await expect(hero).toHaveAttribute('src', SMALL);
      expect(asked).not.toContain(FULL);
      await page.locator('[data-photo-hero]').click();
      await expect(page.locator('[data-photo-lightbox-img]')).toHaveAttribute('src', FULL);
    });

    test('shows the original when the small copy cannot be made', async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await photoServer(page, 503);
      await open(page);
      const hero = page.locator('[data-photo-hero] img');
      await expect(hero).toHaveAttribute('alt', 'Coyote');
      await expect(hero).toHaveAttribute('src', FULL);
      await expect.poll(() => hero.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(0);
    });

    test('a wide screen shows the original', async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      const asked = await photoServer(page);
      await open(page);
      await expect(page.locator('[data-photo-hero] img')).toHaveAttribute('src', FULL);
      expect(asked).not.toContain(SMALL);
    });
  });

  test('a deleted observation says so and offers somewhere to go', async ({ page }) => {
    await backend(page, () => ({ rows: [] }));
    await open(page);
    await expect(page.locator('#err')).toContainText('no está disponible');
    await expect(page.locator('#err-retry')).toBeHidden();
    await expect(page.locator('#err a').first()).toHaveAttribute('href', '/es/explorar/recientes/');
  });

  test('a failed load can be retried', async ({ page }) => {
    let up = false;
    await backend(page, () => (up ? { rows: [coyote] } : { status: 500 }));
    await open(page);
    await expect(page.locator('#err')).toContainText('No pudimos cargar');
    up = true;
    await page.locator('#err-retry').click();
    await expect(page.locator('#species')).toHaveText('Coyote');
  });

  test('a link without an id explains itself', async ({ page }) => {
    await backend(page);
    await page.goto('/share/obs/');
    await expect(page.locator('#err')).toContainText('le falta el número');
  });
});

test.describe('someone with an account', () => {
  test.use({ locale: 'es-MX' });
  const VISITOR = '22222222-2222-4222-8222-222222222222';

  test('returning from sign-in to suggest opens the form once', async ({ page }) => {
    await backend(page, undefined, VISITOR);
    await page.goto(`/share/obs/?id=${ID}&suggest=1`);
    await expect(page.locator('#sid-name')).toBeVisible();
    await expect(page).toHaveURL(`/share/obs/?id=${ID}`);
    await expect(page.locator('#follow-mount')).toBeVisible();
    await expect(page.locator('#ask-rastrum-link')).toHaveAttribute('href', `/es/chat/?attach=observation:${ID}`);
    await expect(page.locator('#manage-panel')).toBeHidden();
  });

  test('the observer gets the edit panel, not an invitation to their own record', async ({ page }) => {
    await backend(page, undefined, OWNER);
    await open(page);
    await expect(page.locator('#manage-panel')).toBeVisible();
    await expect(page.locator('#m-sci')).toHaveValue('Canis latrans');
    await expect(page.locator('#obs-invite-suggest')).toBeHidden();
    await expect(page.locator('#follow-mount')).toBeHidden();
    await expect(page.locator('#obs-report-btn')).toBeHidden();
  });
});

// Names follow each person's setting: a signed-in reader gets them from
// member_names() after the first paint; a visitor's page never asks.
test.describe('names', () => {
  test.use({ locale: 'es-MX' });

  test('a visitor makes no extra request and sees the username', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const asked: string[] = [];
    page.on('request', (r) => { if (r.url().includes('/rpc/member_names')) asked.push(r.url()); });
    await backend(page);
    await open(page);
    await expect(page.locator('#observer')).toHaveText('@ana');
    await expect(page.locator('#observer-name')).toBeHidden();
    await page.waitForLoadState('networkidle');
    expect(asked).toEqual([]);
  });

  test('a signed-in reader sees the name arrive without anything moving (390 px)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const VIEWER = '22222222-2222-4222-8222-222222222222';
    await backend(page, undefined, VIEWER);
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    await page.route('**/rest/v1/rpc/member_names*', async (r) => {
      await answered;
      await r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify([{ id: OWNER, display_name: 'Ana Pérez Hernández de la Fuente' }]) });
    });
    await open(page);
    await expect(page.locator('#observer')).toHaveText('@ana');
    await expect(page.locator('#observer-name')).toBeVisible();
    // The species link appears on its own schedule; wait for it, then measure.
    await expect(page.locator('#obs-species-link')).toBeVisible();
    const boxes = async () => Promise.all(['#observer', '#meta', '#obs-species-link', '#species', '#follow-mount'].map(async (s) => {
      const b = await page.locator(s).boundingBox();
      return b ? [s, Math.round(b.x), Math.round(b.y)] : [s, null];
    }));
    const before = await boxes();
    answer();
    await expect(page.locator('#observer-name')).toHaveText('Ana Pérez Hernández de la Fuente');
    await expect(page.locator('#observer')).toHaveText('@ana');
    expect(await boxes()).toEqual(before);
  });
});
