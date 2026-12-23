/**
 * Expert applications end to end, against a mocked backend:
 *   - applying needs no karma by default; if an operator raises the
 *     minimum, a user below it sees the requirement instead of failing on
 *     the insert policy;
 *   - an eligible user submits and sees the pending state;
 *   - the console Experts tab approves and rejects through the admin Edge
 *     Function (the browser cannot write the application or users.is_expert).
 */
import { test, expect } from './fixtures/auth';
import type { Page, Route } from '@playwright/test';
import { dismissConsent } from './fixtures/journey-helpers';

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const json = (r: Route, body: unknown, status = 200) =>
  r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

async function signedIn(page: Page) {
  // The consent banner would otherwise sit over the form's submit button.
  await dismissConsent(page);
  await page.route('**/auth/v1/user*', (r) => json(r, { id: ME, aud: 'authenticated', role: 'authenticated', email: 'e2e@rastrum.test' }));
}

test('below a raised karma minimum the form explains the requirement (en)', async ({ authedPage: page }) => {
  await signedIn(page);
  // The member's own is_expert and karma come from member_profiles().
  await page.route('**/rest/v1/rpc/member_profiles*', (r) => json(r, [{ id: ME, is_expert: false, karma_total: 78 }]));
  await page.route('**/rest/v1/expert_applications*', (r) => json(r, null));
  await page.route('**/rest/v1/rpc/has_karma_privilege*', (r) => json(r, false));
  await page.route('**/rest/v1/karma_thresholds*', (r) => json(r, { min_karma: 100 }));
  await page.goto('/en/profile/expert-apply/');
  await expect(page.locator('#expert-karma')).toBeVisible();
  await expect(page.locator('#expert-karma-text')).toHaveText(/100 karma; you have 78/);
  await expect(page.locator('#expert-form')).toBeHidden();
});

test('an eligible user applies and sees the pending state (es)', async ({ authedPage: page }) => {
  await signedIn(page);
  const inserted: unknown[] = [];
  // The member's own is_expert and karma come from member_profiles().
  await page.route('**/rest/v1/rpc/member_profiles*', (r) => json(r, [{ id: ME, is_expert: false, karma_total: 2000 }]));
  await page.route('**/rest/v1/rpc/has_karma_privilege*', (r) => json(r, true));
  await page.route('**/rest/v1/expert_applications*', (r) => {
    if (r.request().method() === 'POST') {
      inserted.push(JSON.parse(r.request().postData() ?? 'null'));
      return r.fulfill({ status: 201, body: '' });
    }
    return json(r, null);
  });
  await page.goto('/es/perfil/aplicar-experto/');
  const form = page.locator('#expert-form');
  await expect(form).toBeVisible();
  await form.locator('.taxa-checkbox').first().check();
  await form.locator('#credentials').fill('Biólogo de campo, 10 años con aves de Oaxaca.');
  await form.locator('#expert-submit').click();
  await expect(page.locator('#expert-pending')).toBeVisible();
  expect(inserted).toHaveLength(1);
  expect(inserted[0]).toMatchObject({ user_id: ME, credentials: 'Biólogo de campo, 10 años con aves de Oaxaca.' });
});

test('the Experts tab approves and rejects through the admin function (en)', async ({ authedPage: page }) => {
  await signedIn(page);
  const calls: Array<{ action: string; payload: Record<string, unknown> }> = [];
  await page.route('**/rest/v1/user_roles*', (r) => json(r, [{ role: 'admin', revoked_at: null }]));
  await page.route('**/rest/v1/expert_applications*', (r) => json(r, [
    { id: 'app-1', user_id: 'u-1', taxa: ['Aves'], credentials: 'Ornithologist', institution: null, orcid: null, status: 'pending', created_at: '2026-12-01T00:00:00Z' },
    { id: 'app-2', user_id: 'u-2', taxa: ['Fungi'], credentials: 'Mycologist', institution: null, orcid: null, status: 'pending', created_at: '2026-12-02T00:00:00Z' },
  ]));
  await page.route('**/rest/v1/rpc/member_profiles*', (r) => json(r, [
    { id: 'u-1', username: 'ana', display_name: 'Ana', is_expert: false, expert_taxa: null },
    { id: 'u-2', username: 'beto', display_name: 'Beto', is_expert: false, expert_taxa: null },
  ]));
  await page.route('**/functions/v1/admin*', async (r) => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({ status: 200, body: 'ok' });
    calls.push(JSON.parse(r.request().postData() ?? '{}'));
    return json(r, { ok: true });
  });
  await page.goto('/en/console/experts/');

  await page.locator('button[data-action="approve"][data-id="app-1"]').click();
  await expect(page.locator('tr[data-row="app-1"] [data-status]')).toContainText('Approved');
  expect(calls[0]).toMatchObject({ action: 'expert_app.approve', payload: { application_id: 'app-1' } });

  // Rejecting needs a reviewer note.
  await page.locator('button[data-action="reject"][data-id="app-2"]').click();
  await expect(page.locator('#admin-error')).toContainText('Write a reason before rejecting.');
  expect(calls).toHaveLength(1);
  await page.locator('input[data-note="app-2"]').fill('Not enough detail about field experience');
  await page.locator('button[data-action="reject"][data-id="app-2"]').click();
  await expect(page.locator('tr[data-row="app-2"] [data-status]')).toContainText('Rejected');
  expect(calls[1]).toMatchObject({
    action: 'expert_app.reject',
    payload: { application_id: 'app-2', reviewer_note: 'Not enough detail about field experience' },
  });
});
