/**
 * Every kind of notice in the inbox says what happened and leads
 * somewhere: a comment opens the observation at its comments, a suspension
 * shows its reason and opens the appeal page, and a kind the page does not
 * know gets a plain sentence instead of an empty row. Mocked backend.
 */
import { test, expect } from './fixtures/auth';
import type { Page } from '@playwright/test';

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const ANA = '00000000-0000-4000-8000-0000000000a1';
const OBS = '00000000-0000-4000-8000-0000000000ob';
const now = new Date().toISOString();
const ROWS = [
  { id: 'n-c', kind: 'comment', payload: { comment_id: 'c1', observation_id: OBS, commenter_id: ANA }, read_at: null, created_at: now },
  { id: 'n-b', kind: 'ban_received', payload: { ban_id: 'b1', reason: 'spam links', appealable: true }, read_at: null, created_at: now },
  { id: 'n-r', kind: 'appeal_rejected', payload: { ban_id: 'b1', appeal_id: 'a1', reviewer_note: 'still spam' }, read_at: null, created_at: now },
  { id: 'n-l', kind: 'ban_lifted', payload: { ban_id: 'b1' }, read_at: null, created_at: now },
  { id: 'n-u', kind: 'something_new', payload: {}, read_at: null, created_at: now },
];

async function backend(page: Page) {
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  const asked: string[] = [];
  await page.route('**/auth/v1/user*', (r) => r.fulfill(json({ id: ME, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' })));
  await page.route('**/rest/v1/**', (r) => {
    const url = new URL(r.request().url());
    const path = url.pathname.replace('/rest/v1/', '');
    asked.push(`${path}?${url.searchParams.toString()}`);
    if (path === 'notifications') return r.fulfill(json(ROWS));
    if (path === 'rpc/member_profiles') return r.fulfill(json([{ id: ANA, username: 'ana', display_name: 'Ana', avatar_url: null }]));
    return r.fulfill(json([]));
  });
  return asked;
}

for (const { lang, path, comment, ban, rejected, lifted, unknown, appeal } of [
  { lang: 'en', path: '/en/inbox/', comment: 'Ana commented on your observation', ban: 'Reason: spam links', rejected: "Reviewer's note: still spam", lifted: 'Your suspension has been lifted', unknown: 'You have a new notice.', appeal: '/en/profile/appeal/' },
  { lang: 'es', path: '/es/bandeja/', comment: 'Ana comentó tu observación', ban: 'Motivo: spam links', rejected: 'Nota de quien la revisó: still spam', lifted: 'Se levantó tu suspensión', unknown: 'Tienes un aviso nuevo.', appeal: '/es/perfil/apelar/' },
] as const) {
  test(`every notice says what happened and where to go (${lang})`, async ({ authedPage: page }) => {
    const asked = await backend(page);
    await page.goto(path);
    const rows = page.locator('#inbox-list > li');
    await expect(rows).toHaveCount(ROWS.length);
    const row = (i: number) => rows.nth(i).locator('.inbox-row');

    await expect(row(0)).toContainText(comment);
    await expect(row(0)).toHaveAttribute('href', `/share/obs/?id=${OBS}#comments`);
    await expect(row(1)).toContainText(ban);
    await expect(row(1)).toHaveAttribute('href', appeal);
    await expect(row(2)).toContainText(rejected);
    await expect(row(2)).toHaveAttribute('href', appeal);
    await expect(row(3)).toContainText(lifted);
    // An unknown kind: a sentence, and no link to nowhere.
    await expect(row(4)).toContainText(unknown);
    await expect(row(4)).not.toHaveAttribute('href', /.*/);
    for (let i = 0; i < ROWS.length; i++) {
      expect((await row(i).locator('div.text-sm').first().innerText()).trim().length, `row ${i} is empty`).toBeGreaterThan(5);
    }
    // Names through member_profiles, never the users table.
    expect(asked.some((a) => a.startsWith('rpc/member_profiles?'))).toBe(true);
    expect(asked.filter((a) => a.startsWith('users?') && a.includes(ANA))).toEqual([]);
  });
}

test('the appeal page asks to try again when the suspension could not be read', async ({ authedPage: page }) => {
  const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });
  let down = true;
  await page.route('**/auth/v1/user*', (r) => r.fulfill(json({ id: ME, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' })));
  await page.route('**/rest/v1/**', (r) => {
    const path = new URL(r.request().url()).pathname.replace('/rest/v1/', '');
    if (path === 'user_bans') {
      return down
        ? r.fulfill(json({ code: 'XX000', message: 'boom' }, 500))
        : r.fulfill(json({ id: 'b1', reason: 'spam links', expires_at: null, created_at: now }));
    }
    return r.fulfill(json([]));
  });
  await page.goto('/en/profile/appeal/');
  await expect(page.locator('#appeal-load-error')).toBeVisible();
  await expect(page.locator('#appeal-no-ban')).toBeHidden();
  down = false;
  await page.locator('#appeal-load-error [data-load-error-retry]').click();
  await expect(page.locator('#appeal-ban-reason')).toContainText('spam links');
  await expect(page.locator('#appeal-form-wrap')).toBeVisible();
});
