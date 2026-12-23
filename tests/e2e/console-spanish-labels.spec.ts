import type { Page, Route } from '@playwright/test';
import { test, expect } from './fixtures/auth';

// The Spanish console shows Spanish words in what its scripts draw (role
// chips, statuses, column headings, the slide-over titles), not English
// written into the code.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';

async function mock(page: Page, rows: Record<string, unknown[]>) {
  await page.addInitScript(() => { try { localStorage.setItem('rastrum.console.onboardingDone', 'true'); } catch { /* none */ } });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    if (path === 'user_roles' && url.searchParams.get('user_id') === `eq.${ME}`) {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify([{ role: 'admin', revoked_at: null }]) });
    }
    const body = rows[path] ?? [];
    const one = (route.request().headers()['accept'] ?? '').includes('vnd.pgrst.object');
    return route.fulfill({
      contentType: 'application/json',
      headers: { 'content-range': body.length ? `0-${body.length - 1}/${body.length}` : '*/0', 'access-control-expose-headers': 'content-range' },
      body: JSON.stringify(one ? (body[0] ?? null) : body),
    });
  });
}

test('users (es): role chips and the grant slide-over are in Spanish', async ({ adminPage: page }) => {
  const other = 'a0000000-0000-0000-0000-0000000000b1';
  await mock(page, {
    users: [{ id: other, username: 'ana', avatar_url: null }],
    user_roles: [{ user_id: other, role: 'moderator', granted_at: '2026-12-01T00:00:00Z', revoked_at: null, expires_at: null }],
  });
  await page.goto('/es/consola/usuarios/');
  await page.locator(`li[data-user-id="${other}"]`).click();
  const roles = page.locator('#detail-roles');
  await expect(roles).toContainText('Moderación');
  await expect(roles).toContainText('+ Investigador');
  await expect(roles).not.toContainText(/moderator|researcher/);
  await expect(roles.locator('[data-revoke-role]')).toHaveAttribute('title', 'Revocar');
  await roles.locator('[data-grant-role="expert"]').click();
  await expect(page.locator('#console-slideover-users [data-slideover-title]')).toHaveText('Otorgar rol: Experto');
});

test('cron (es): statuses and the force-run button are in Spanish', async ({ adminPage: page }) => {
  await mock(page, {
    'rpc/list_admin_cron_runs_guarded': [{
      jobname: 'nightly', schedule: '0 8 * * *', last_run_at: '2026-12-22T08:00:00Z', last_status: 'succeeded',
      last_duration_ms: 1200, return_message: null, runs_today: 1, success_rate_24h: 1,
    }],
  });
  await page.goto('/es/consola/cron/');
  const body = page.locator('#cron-table-body');
  await expect(body).toContainText('exitoso');
  await expect(body).toContainText('Forzar ejecución');
  await expect(body).not.toContainText(/succeeded|Force run/);
});
