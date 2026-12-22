import { test, expect, type Page } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

// A failed load says so, with a "Try again" that re-runs it, instead of an
// empty page that looks like "nothing here"; and no database text reaches
// the visitor. Supabase REST answers 500 (with a telltale message) until the
// test flips it to an empty success.

const LEAK = 'permission denied for relation secret_table';

// The explore map only queries once MapLibre fires `load`, which needs a style.
const STUB_STYLE = JSON.stringify({
  version: 8,
  sources: { stub: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } } },
  layers: [{ id: 'stub', type: 'circle', source: 'stub' }],
});

async function failThenRecover(page: Page, failing: RegExp) {
  let down = true;
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const url = new URL(route.request().url());
      if (url.hostname === 'tiles.openfreemap.org' && url.pathname.startsWith('/styles/')) {
        return route.fulfill({ contentType: 'application/json', body: STUB_STYLE });
      }
      if (url.hostname.endsWith('.supabase.co') && url.pathname.startsWith('/rest/v1/')) {
        if (down && failing.test(url.pathname)) {
          return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
        }
        return route.fulfill({ contentType: 'application/json', body: '[]' });
      }
      return route.abort();
    },
  );
  return () => { down = false; };
}

const CASES = [
  { name: 'explore map', path: '/en/explore/map/', block: '#map-load-error', failing: /^\/rest\/v1\/observations$/ },
  { name: 'recent observations', path: '/es/explorar/recientes/', block: '#er-load-error', failing: /^\/rest\/v1\/observations$/ },
  { name: 'species grid', path: '/en/explore/species/', block: '#es-load-error', failing: /^\/rest\/v1\/mv_taxon_obs_counts$/ },
];

for (const c of CASES) {
  test(`${c.name}: a failed load is shown and "Try again" re-runs it`, async ({ page }) => {
    const recover = await failThenRecover(page, c.failing);
    await dismissConsent(page);
    await page.goto(c.path);
    const block = page.locator(c.block);
    await expect(block).toBeVisible();
    await expect(block).toHaveAttribute('role', 'alert');
    await expect(page.locator('body')).not.toContainText(LEAK);
    recover();
    await block.getByRole('button').click();
    await expect(block).toBeHidden();
  });
}

test('species hero shows "—", not 0, for numbers it could not read', async ({ page }) => {
  await failThenRecover(page, /^\/rest\/v1\/(mv_platform_stats|featured_species_current|mv_taxon_obs_counts)$/);
  await dismissConsent(page);
  await page.goto('/en/explore/species/');
  await expect(page.locator('#es-load-error')).toBeVisible();
  const counters = page.locator('[data-es-hero-row] .text-3xl');
  await expect(counters.first()).toHaveText('—');
  await expect(counters).not.toContainText(['0']);
});

// The observation page: comments that could not be read are not "no comments
// yet", and a comment that could not be posted stays in the box.
const OBS_ID = '7d0c9c3e-5a1b-4c2d-9e8f-1a2b3c4d5e6f';
const VIEWER = '22222222-2222-4222-8222-222222222222';
const OBS = {
  id: OBS_ID, observed_at: '2026-05-02T18:00:00Z', obscure_level: 'none', state_province: null, habitat: null, weather: null,
  establishment_means: 'wild', observer_id: '11111111-1111-4111-8111-111111111111', last_material_edit_at: null,
  is_range_extension: false, location_public: null, evidence_type: 'direct_sighting', content_sensitive: false,
  vital_status: null, primary_taxon_id: null, places: null, taxa: null, media_files: [],
  users: { username: 'ana', profile_public: true }, identifications: [],
};

const POSTED = {
  id: 'c0000000-0000-4000-8000-000000000001', observation_id: OBS_ID, author_id: VIEWER, body: 'Nice find',
  parent_id: null, created_at: '2026-05-03T00:00:00Z', edited_at: null, deleted_at: null,
};

async function observationBackend(page: Page, opts: { signedIn?: boolean } = {}) {
  const state = { commentsDown: true, postDown: true, posted: false, reactionsDown: false };
  if (opts.signedIn) {
    await page.addInitScript((id) => localStorage.setItem('rastrum-auth-v1', JSON.stringify({
      access_token: 'mock-jwt-for-e2e-testing', refresh_token: 'mock-refresh', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600, token_type: 'bearer',
      user: { id, aud: 'authenticated', role: 'authenticated', email: 'someone@e2e.test' },
    })), VIEWER);
  }
  await page.route(
    (url) => !['localhost', '127.0.0.1'].includes(url.hostname),
    (route) => {
      const req = route.request();
      const url = new URL(req.url());
      if (!url.hostname.endsWith('.supabase.co')) return route.abort();
      if (url.pathname.startsWith('/auth/v1/')) {
        return opts.signedIn && url.pathname.endsWith('/user')
          ? route.fulfill({ contentType: 'application/json', body: JSON.stringify({ id: VIEWER, aud: 'authenticated', role: 'authenticated' }) })
          : route.fulfill({ status: 401, contentType: 'application/json', body: '{"message":"no session"}' });
      }
      const fail = () => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
      if (url.pathname === '/rest/v1/observations') {
        const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one ? OBS : [OBS]) });
      }
      if (url.pathname === '/rest/v1/observation_comments') {
        if (req.method() === 'POST') {
          if (state.postDown) return fail();
          state.posted = true;
          return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify(POSTED) });
        }
        if (state.commentsDown) return fail();
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(state.posted ? [POSTED] : []) });
      }
      if (url.pathname === '/rest/v1/observation_reactions' && state.reactionsDown) return fail();
      if (url.pathname === '/functions/v1/react' && state.reactionsDown) return fail();
      return route.fulfill({ contentType: 'application/json', body: '[]' });
    },
  );
  await dismissConsent(page);
  return state;
}

test('observation comments: a failed load is not "no comments yet", and "Try again" re-reads', async ({ page }) => {
  const state = await observationBackend(page);
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const block = page.locator('.rastrum-comments [data-load-error]');
  await expect(block).toBeVisible();
  await expect(page.locator('.rastrum-comments .comments-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);
  state.commentsDown = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('.rastrum-comments .comments-empty')).toBeVisible();
});

test('observation comments: a comment that could not be posted stays in the box', async ({ page }) => {
  const state = await observationBackend(page, { signedIn: true });
  state.commentsDown = false;
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const input = page.locator('.rastrum-comments .composer-input');
  await expect(input).toBeVisible();
  await input.fill('Nice find');
  await page.locator('.rastrum-comments .comments-composer [type="submit"]').click();
  await expect(page.locator('.rastrum-comments .comments-composer')).toContainText("We couldn't save that");
  await expect(input).toHaveValue('Nice find');
  await expect(page.locator('body')).not.toContainText(LEAK);
});

test('observation comments: a comment posted while the list could not load is listed once after "Try again"', async ({ page }) => {
  const state = await observationBackend(page, { signedIn: true });
  state.postDown = false;
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const block = page.locator('.rastrum-comments [data-load-error]');
  await expect(block).toBeVisible();
  await page.locator('.rastrum-comments .composer-input').fill('Nice find');
  await page.locator('.rastrum-comments .comments-composer [type="submit"]').click();
  await expect(page.locator('.rastrum-comments .comments-list')).toContainText('Nice find');
  state.commentsDown = false;
  const reread = page.waitForResponse((r) => r.url().includes('/rest/v1/observation_comments') && r.request().method() === 'GET');
  await block.getByRole('button').click();
  await reread;
  await expect(block).toBeHidden();
  await expect(page.locator('.rastrum-comments .comments-list')).toContainText('Nice find');
  await expect(page.locator(`.rastrum-comments li[data-comment-id="${POSTED.id}"]`)).toHaveCount(1);
});

test('reactions: counts that could not be read stay blank, even after a click', async ({ page }) => {
  const state = await observationBackend(page, { signedIn: true });
  state.reactionsDown = true;
  state.commentsDown = false;
  // Hydrated once the viewer's own reactions have been asked for.
  const hydrated = page.waitForResponse((r) => r.url().includes('/rest/v1/observation_reactions') && r.url().includes('user_id='));
  await page.goto(`/share/obs/en/?id=${OBS_ID}`);
  const fave = page.locator('#reactions-mount button[data-kind="fave"]');
  await hydrated;
  await expect(fave.locator('.reaction-count')).toHaveText('');
  await fave.click();
  // The reaction itself fails too: the person is told, and the count does
  // not come back as a guess, before or after the rollback.
  await expect(page.getByText("That didn't go through")).toBeVisible();
  await expect(fave.locator('.reaction-count')).toHaveText('');
});
