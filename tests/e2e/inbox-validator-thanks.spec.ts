/**
 * The weekly validator thank-you (kind expert_id_lottery_win) renders with
 * its own template in the inbox, EN and ES, and its "Why am I seeing this?"
 * link opens the validator_thanks_draw disclosure. Recognition only: the
 * row shows no prize wording.
 */
import { test, expect } from './fixtures/auth';

const ROWS = [
  {
    id: 'n-1',
    kind: 'expert_id_lottery_win',
    payload: { pool: 12, cta_url: '/en/profile/' },
    read_at: null,
    created_at: new Date().toISOString(),
  },
  {
    id: 'n-2',
    kind: 'expert_id_lottery_win',
    payload: {},
    read_at: '2026-12-01T00:00:00Z',
    created_at: '2026-11-30T06:17:00Z',
  },
];

for (const { lang, path, count, noCount, why } of [
  { lang: 'en', path: '/en/inbox/', count: 'drawn among 12', noCount: 'this week it was you', why: 'Why am I seeing this?' },
  { lang: 'es', path: '/es/bandeja/', count: 'saliste entre 12', noCount: 'esta semana te tocó a ti', why: '¿Por qué veo esto?' },
] as const) {
  test(`validator thank-you renders its own template (${lang})`, async ({ authedPage: page }) => {
    // getCachedUser() asks the server who the session belongs to.
    await page.route('**/auth/v1/user*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' }),
    }));
    await page.route('**/rest/v1/notifications*', (route) => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(ROWS),
    }));
    await page.goto(path);
    const rows = page.locator('#inbox-list li');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText(count);
    await expect(rows.nth(1)).toContainText(noCount);
    const text = (await page.locator('#inbox-list').innerText()).toLowerCase();
    for (const bad of ['prize', 'claim', 'free', 'premio', 'gratis', 'reclama', '🎉']) expect(text).not.toContain(bad);
    await expect(rows.nth(0).locator('a.inbox-row')).toHaveAttribute('href', lang === 'es' ? '/es/perfil/' : '/en/profile/');

    await rows.nth(0).getByRole('button', { name: why }).click();
    const dialog = page.locator('#rastrum-why-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-why-block="validator_thanks_draw"]')).toBeVisible();
  });
}
