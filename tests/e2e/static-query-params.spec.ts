import { test, expect, type Page, type Route } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// The site is built static: a page cannot see ?slug= / ?year= when it is
// built. Each of these pages ships both states and reads the parameter in
// the browser (src/lib/page-params.ts). Before that, every one of them
// showed its "no parameter" state for every link.

const VIEWER = '00000000-0000-4000-8000-0000000000e2';
const TRAIL = {
  id: '7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee', name: 'Sendero del Río', name_es: 'Sendero del Río', created_at: '2026-12-01T00:00:00Z',
  visibility: 'public', total_species: 3, total_observations: 5, distance_km: 2.5, waypoints: [],
};
const PIT = {
  id: 'p1', slug: 'ojo-de-agua', name: 'Water Eye', name_es: 'Ojo de Agua', lat: 17.06, lng: -96.72,
  qr_payload: '', trail_id: '7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee', created_at: '2026-12-01T00:00:00Z',
};
const LIST = { id: 'l1', name_en: 'Garden birds', name_es: 'Aves del jardín', description_en: null, description_es: null, visibility: 'public', slug: 'jardin' };

type Backend = { asked: string[]; down: boolean };

async function backend(page: Page, opts: { signedIn?: boolean } = {}): Promise<Backend> {
  const state: Backend = { asked: [], down: false };
  if (opts.signedIn) {
    await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
      access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
      user: { id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' },
    })), VIEWER);
  }
  const one = (route: Route, row: unknown) => {
    const single = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(single ? row : [row]) });
  };
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) {
        return opts.signedIn && url.pathname.endsWith('/user')
          ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: VIEWER, aud: 'authenticated', role: 'authenticated' }) })
          : route.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' });
      }
      const table = url.pathname.replace('/rest/v1/', '');
      state.asked.push(`${table}?${url.searchParams.toString()}`);
      if (state.down && url.pathname.startsWith('/rest/v1/')) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"XX000","message":"boom"}' });
      }
      if (table === 'pits') return one(route, PIT);
      if (table === 'trails' && url.searchParams.get('id')) return one(route, TRAIL);
      if (table === 'users') return one(route, { id: 'owner-1' });
      if (table === 'species_lists') return one(route, LIST);
      if (url.pathname === '/functions/v1/generate-wrapped') {
        state.asked.push(`wrapped year=${url.searchParams.get('year')}`);
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          year: Number(url.searchParams.get('year')), total_observations: 7, total_species: 4, top_species: [],
          habitats: [], longest_streak_days: 2, first_obs_date: null, last_obs_date: null, top_photo_url: null,
          top_photo_obs_id: null, dwc_export_count: 0, threatened_species_count: 0, peak_hour: null,
        }) });
      }
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await dismissConsent(page);
  return state;
}

test.describe('user list', () => {
  test('with ?username= and ?slug= it shows the list', async ({ page }) => {
    const b = await backend(page);
    await page.goto('/es/perfil/u/listas/?username=ana&slug=jardin');
    await expect(page.locator('#ld-title')).toHaveText('Aves del jardín');
    expect(b.asked.some((a) => a.startsWith('users?') && a.includes('username=eq.ana'))).toBe(true);
    expect(b.asked.some((a) => a.startsWith('species_lists?') && a.includes('slug=eq.jardin'))).toBe(true);
  });

  test('without them it says the list was not found', async ({ page }) => {
    await backend(page);
    await page.goto('/en/profile/u/lists/');
    await expect(page.locator('#ld-not-found')).toBeVisible();
  });

  test('a failed read is a load error, not "not found"', async ({ page }) => {
    const b = await backend(page);
    b.down = true;
    await page.goto('/en/profile/u/lists/?username=ana&slug=jardin');
    await expect(page.locator('#ld-load-error')).toBeVisible();
    await expect(page.locator('#ld-not-found')).toBeHidden();
    b.down = false;
    await page.locator('#ld-load-error [data-load-error-retry]').click();
    await expect(page.locator('#ld-title')).toHaveText('Garden birds');
  });
});

test.describe('wrapped', () => {
  test('?year= picks the year shown and asked for', async ({ page }) => {
    const b = await backend(page, { signedIn: true });
    await page.goto('/en/profile/wrapped/?year=2024');
    await expect(page.locator('h1')).toHaveText('Your 2024');
    await expect.poll(() => b.asked).toContain('wrapped year=2024');
    await expect(page).toHaveTitle('Your 2024 in Rastrum · Wrapped');
    // The layout owns the page's <main>; Wrapped must not nest a second one.
    await expect(page.locator('main')).toHaveCount(1);
  });

  test('without one it is this year', async ({ page }) => {
    const b = await backend(page, { signedIn: true });
    await page.goto('/es/perfil/wrapped/');
    const year = String(new Date().getFullYear());
    await expect(page.locator('h1')).toHaveText(`Tu ${year}`);
    await expect.poll(() => b.asked).toContain(`wrapped year=${year}`);
  });
});

test.describe('PIT landing', () => {
  test('with ?slug= it shows that PIT and links its trail', async ({ page }) => {
    const b = await backend(page);
    await page.goto('/es/explorar/pits/?slug=ojo-de-agua');
    await expect(page.getByRole('heading', { level: 1, name: 'Ojo de Agua' })).toBeVisible();
    expect(b.asked.filter((a) => a.startsWith('pits?'))).toHaveLength(1);
    await expect(page.locator('a[href="/es/explorar/senderos/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee"]')).toHaveCount(1);
  });

  test('without one it says so and reads nothing', async ({ page }) => {
    const b = await backend(page);
    await page.goto('/en/explore/pits/');
    await expect(page.locator('#pit-landing-no-slug')).toBeVisible();
    expect(b.asked.filter((a) => a.startsWith('pits?'))).toEqual([]);
  });

  test('a failed read is a load error', async ({ page }) => {
    const b = await backend(page);
    b.down = true;
    await page.goto('/en/explore/pits/?slug=ojo-de-agua');
    await expect(page.locator('#pit-landing-load-error')).toBeVisible();
  });
});

test.describe('trail', () => {
  test('with ?slug= it shows the trail, not the list', async ({ page }) => {
    const b = await backend(page);
    await page.goto('/es/explorar/senderos/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee');
    await expect(page.locator('#trail-detail-content')).toContainText('Sendero del Río');
    await expect(page.locator('#trails-view-root')).toBeHidden();
    expect(b.asked.filter((a) => a.startsWith('trails?') && !a.includes('id=eq.'))).toEqual([]);
  });

  test('a slug that is no trail id is "not found", without a read', async ({ page }) => {
    const b = await backend(page);
    await page.goto('/es/explorar/senderos/?slug=sendero-del-rio');
    await expect(page.locator('#trail-detail-error')).toBeVisible();
    await expect(page.locator('#trail-detail-load-error')).toBeHidden();
    expect(b.asked.filter((a) => a.startsWith('trails?') && a.includes('id=eq.'))).toEqual([]);
  });

  test('without one it shows the list of trails', async ({ page }) => {
    await backend(page);
    await page.goto('/en/explore/trails/');
    await expect(page.locator('#trails-view-root')).toBeVisible();
    await expect(page.locator('#trail-detail-root')).toBeHidden();
  });

  test('a failed read is a load error', async ({ page }) => {
    const b = await backend(page);
    b.down = true;
    await page.goto('/en/explore/trails/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee');
    await expect(page.locator('#trail-detail-load-error')).toBeVisible();
    await expect(page.locator('#trail-detail-error')).toBeHidden();
  });
});

test.describe('trail field guide', () => {
  test('links back to its trail', async ({ page }) => {
    await backend(page);
    await page.goto('/es/explorar/senderos/guia-de-campo/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee');
    await expect(page.locator('#field-guide-back')).toHaveAttribute('href', '/es/explorar/senderos/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee');
  });

  test('a failed read is a load error, not a redirect', async ({ page }) => {
    const b = await backend(page);
    b.down = true;
    await page.goto('/en/explore/trails/field-guide/?slug=7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee');
    await expect(page.locator('#field-guide-load-error')).toBeVisible();
    expect(new URL(page.url()).pathname).toBe('/en/explore/trails/field-guide/');
  });
});
