import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// A private profile opens to followers its owner approves. A signed-in
// visitor who is not one sees that it is private and can ask to follow.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const ANA = { id: '11111111-1111-4111-8111-111111111111', username: 'ana', display_name: null, bio: null, avatar_url: null,
  region_primary: null, joined_at: '2026-01-01T00:00:00Z', karma_total: 0, credentialed_researcher: false,
  follower_count: 0, following_count: 0 };

/** The profile is private to this viewer; a follow request is stored as pending. */
async function backend(page: Page, followCalls: unknown[]) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    if (path === 'follow') {
      followCalls.push(req.postDataJSON());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ ok: true, status: 'pending' }) });
    }
    const rows: Record<string, unknown> = { users: [ANA], 'rpc/can_see_facets': { profile: false } };
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const body = path in rows ? rows[path] : (path.startsWith('rpc/') ? null : []);
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(one && Array.isArray(body) ? (body[0] ?? null) : body) });
  });
}

for (const [lang, path, follow, requested, body] of [
  ['en', '/en/profile/u/?username=ana', 'Follow', 'Requested', 'Only followers this person approves can see it.'],
  ['es', '/es/perfil/u/?username=ana', 'Seguir', 'Solicitado', 'Solo pueden verlo los seguidores que aprueba esta persona.'],
] as const) {
  test(`private profile (${lang}): a visitor who does not follow can ask to`, async ({ authedPage: page }) => {
    const followCalls: unknown[] = [];
    await backend(page, followCalls);
    await dismissConsent(page);
    await page.goto(path);
    const panel = page.locator('[data-pp-private]');
    await expect(panel).toBeVisible();
    await expect(panel).toContainText(body);
    await expect(page.locator('[data-pp-profile]')).toBeHidden();
    const btn = panel.locator('.follow-btn');
    await expect(btn).toHaveText(follow);
    await btn.click();
    await expect(btn).toHaveText(requested);
    expect(followCalls).toEqual([{ action: 'follow', target_user_id: ANA.id, tier: 'follower' }]);
  });
}
