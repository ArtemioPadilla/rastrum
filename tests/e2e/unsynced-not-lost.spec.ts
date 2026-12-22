import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { SUPABASE_AUTH_STORAGE_KEY } from '../../src/lib/auth-storage-key';
import { seedOutbox as seed } from './fixtures/outbox';

// Nothing unsynced is lost quietly: signing out with observations still on
// this device asks first, another account's waiting rows are said (not
// listed, not failed), a device-storage failure is a load error, and a file
// the server refused can be saved from its row.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const SYNCED_ID = '00000000-0000-4000-8000-0000000000a1';

const pending = (id: string, owner = ME) => ({
  id, observer_kind: 'user', sync_status: 'pending', created_at: '2026-05-01T00:00:00Z',
  data: { observerRef: { kind: 'user', id: owner } },
});

async function mockServer(page: Page, opts: { remote?: unknown[] } = {}) {
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/auth/v1/logout*', (route) => route.fulfill({ status: 204, body: '' }));
  await page.route('**/rest/v1/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/rest/v1/observations') {
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify(opts.remote ?? []) });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
}

const hasSession = (page: Page) => page.evaluate((k) => localStorage.getItem(k) !== null, SUPABASE_AUTH_STORAGE_KEY);
const clickSignOut = (page: Page) => page.locator('#sign-out-btn').evaluate((el: HTMLElement) => el.click());

test.describe('sign-out', () => {
  // The first-visit tour would open over the dialog.
  test.beforeEach(async ({ authedPage: page }) => {
    await page.addInitScript(() => localStorage.setItem('rastrum.onboarding.seen', 'v1'));
  });

  test('with observations not uploaded asks first; "Stay signed in" is the default and keeps the session', async ({ authedPage: page }) => {
    await mockServer(page);
    await page.goto('/en/profile/observations/');
    await seed(page, { observations: [pending('local-a'), pending('local-b')] });

    await clickSignOut(page);
    const dialog = page.locator('#rastrum-confirm-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText('2 observations that');
    const stay = dialog.locator('[data-cd-cancel]');
    await expect(stay).toHaveText('Stay signed in');
    await expect(stay).toBeFocused();
    await expect(dialog.locator('[data-cd-link]')).toHaveAttribute('href', /\/en\/profile\/observations\/$/);

    await stay.click();
    await expect(dialog).toBeHidden();
    expect(await hasSession(page)).toBe(true);
    await expect(page).toHaveURL(/\/en\/profile\/observations\/$/);

    await clickSignOut(page);
    await dialog.locator('[data-cd-confirm]').click();
    // Signing out lands on the home page (the fixture's init script then
    // writes its session again, so localStorage is no witness after this).
    await page.waitForURL(/\/en\/$/);
  });

  test('with nothing of this account waiting signs out without asking', async ({ authedPage: page }) => {
    await mockServer(page);
    await page.goto('/en/profile/observations/');
    // Another account's rows are that account's to upload, not this one's.
    await seed(page, { observations: [pending('theirs-1', 'someone-else')] });
    await clickSignOut(page);
    await page.waitForURL(/\/en\/$/);
  });
});

test('another account\'s waiting observations are said, not listed', async ({ authedPage: page }) => {
  await mockServer(page);
  await page.goto('/en/profile/observations/');
  await seed(page, { observations: [pending('mine-1'), pending('theirs-1', 'someone-else'), pending('theirs-2', 'someone-else'),
    // A draft isn't uploaded by a sync, so the line doesn't count it.
    { ...pending('theirs-draft', 'someone-else'), sync_status: 'draft' }] });
  await page.reload();

  await expect(page.locator('#mo-other-account')).toContainText('2 observations from another account');
  await expect(page.locator('#mo-list > li')).toHaveCount(1);
  await expect(page.locator('#mo-list > li[data-obs-id="mine-1"]')).toHaveCount(1);
  // Counts say what this account can upload.
  await expect(page.locator('#mo-sync-now-label')).toHaveText('Upload 1 pending');
});

test.describe('device storage unreadable', () => {
  test.beforeEach(async ({ authedPage: page }) => {
    await page.addInitScript(() => {
      indexedDB.open = (() => { throw new DOMException('Internal error opening backing store', 'UnknownError'); }) as never;
    });
  });

  test('a device-only tab shows the load error, not an empty list', async ({ authedPage: page }) => {
    await mockServer(page);
    await page.goto('/en/profile/observations/');
    await page.locator('button[data-tab="pending"]').first().click();
    await expect(page.locator('#mo-load-error')).toBeVisible();
    await expect(page.locator('#mo-empty')).toBeHidden();
    await expect(page.locator('body')).not.toContainText('backing store');
  });

  test('"All" keeps the uploaded observations and says the device part failed', async ({ authedPage: page }) => {
    await mockServer(page, { remote: [{ id: SYNCED_ID, observed_at: '2026-05-02T00:00:00Z', sync_status: 'synced', identifications: [], media_files: [] }] });
    await page.goto('/en/profile/observations/');
    await expect(page.locator('#mo-load-error')).toBeVisible();
    await expect(page.locator(`#mo-list > li[data-obs-id="${SYNCED_ID}"]`)).toHaveCount(1);
  });
});

test('a file the server refused is said in its row and can be saved', async ({ authedPage: page }) => {
  await mockServer(page, { remote: [{ id: SYNCED_ID, observed_at: '2026-05-02T00:00:00Z', sync_status: 'synced', identifications: [], media_files: [] }] });
  await page.goto('/en/profile/observations/');
  await seed(page, {
    // The synced observation stays on the device; its refused file with it.
    observations: [{ id: SYNCED_ID, observer_kind: 'user', sync_status: 'synced', created_at: '2026-05-02T00:00:00Z', data: { observerRef: { kind: 'user', id: ME } } }],
    mediaBlobs: [{ id: 'blob-1', observation_id: SYNCED_ID, mime_type: 'image/jpeg', size_bytes: 10, uploaded: false, upload_rejected: 'too_large' }],
  });
  await page.reload();

  const row = page.locator(`#mo-list > li[data-obs-id="${SYNCED_ID}"]`);
  await expect(row.locator('[data-files-only-here]')).toContainText('1 file is only on this device');
  const download = page.waitForEvent('download');
  await row.getByRole('button', { name: 'Download' }).click();
  expect((await download).suggestedFilename()).toMatch(/^rastrum-00000000-1\.jpg$/);
});
