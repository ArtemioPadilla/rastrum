import { test, expect } from './fixtures/auth';

// My observations: a failed read is not "no observations yet", and what is
// still waiting on this device is listed even when the server can't be read
// (offline is the usual reason).

const LEAK = 'permission denied for relation secret_table';
const LOCAL_ID = 'local-0000-4000-8000-000000000001';

test('a failed read keeps the observations waiting on this device, and "Try again" starts over', async ({ authedPage: page }) => {
  let down = true;
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({ id: 'e2e-user-00000000-0000-0000-0000-000000000001', aud: 'authenticated', role: 'authenticated' }),
  }));
  await page.route('**/rest/v1/**', (route) => {
    const url = new URL(route.request().url());
    if (down && url.pathname === '/rest/v1/observations') {
      return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ code: 'XX000', message: LEAK }) });
    }
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });

  // Put one unsynced observation in the device's outbox.
  await page.goto('/en/profile/observations/');
  await page.evaluate((id) => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('rastrum-v1');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('observations', 'readwrite');
      tx.objectStore('observations').put({ id, observer_kind: 'user', sync_status: 'pending', created_at: '2026-05-01T00:00:00Z', data: {} });
      tx.oncomplete = () => { open.result.close(); resolve(); };
      tx.onerror = () => reject(tx.error);
    };
  }), LOCAL_ID);
  await page.reload();

  const block = page.locator('#mo-load-error');
  await expect(block).toBeVisible();
  await expect(page.locator('#mo-list > li')).toHaveCount(1);
  await expect(page.locator('#mo-empty')).toBeHidden();
  await expect(page.locator('body')).not.toContainText(LEAK);

  down = false;
  await block.getByRole('button').click();
  await expect(block).toBeHidden();
  await expect(page.locator('#mo-list > li')).toHaveCount(1);
});
