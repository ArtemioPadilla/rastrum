import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// The welcome after a first observation (FirstObservationCelebration.astro):
// shown once, for this account, only when the server says that observation
// is the account's first, with the facts read for it.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const KEY = 'rastrum.user.onboardingState';

async function seed(page: Page, welcomes: Record<string, { obs: string; at: string; shown: boolean }>) {
  await page.addInitScript(({ key, w }) => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(key, JSON.stringify({ version: 1, firstObsWelcomes: w, tourCompletedAt: '2026-01-01T00:00:00Z' }));
  }, { key: KEY, w: welcomes });
}

async function backend(page: Page, f: { id: string; license: string | null; obscure_level: string; primary_taxon_id: string | null; created_at?: string }) {
  const first = { created_at: new Date().toISOString(), ...f };
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(/^\/(rest|functions)\/v1\//, '');
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const json = (b: unknown) => route.fulfill({ contentType: 'application/json', body: JSON.stringify(b) });
    if (path === 'observations' && new URL(req.url()).searchParams.get('select')?.includes('obscure_level')) return json(one ? first : [first]);
    if (path === 'users') return json(one ? { id: ME, observer_license: 'CC BY 4.0' } : [{ id: ME, observer_license: 'CC BY 4.0' }]);
    if (path === 'rpc/get_my_profile') return json(one ? { id: ME } : [{ id: ME }]);
    if (path === 'rpc/member_profiles') return json([{ id: ME }]);
    return json(one ? null : []);
  });
  await page.route('**/auth/v1/user*', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await dismissConsent(page);
}

const now = () => new Date().toISOString();

test('welcomes the first observation once, with what is true for it', async ({ authedPage: page }) => {
  await seed(page, { [ME]: { obs: 'obs-1', at: now(), shown: false } });
  await backend(page, { id: 'obs-1', license: null, obscure_level: 'none', primary_taxon_id: null });
  await page.goto('/en/');
  const card = page.locator('#first-obs-welcome');
  await expect(card).toBeVisible();
  const lines = card.locator('#first-obs-welcome-lines li');
  await expect(lines).toHaveText([
    'Anyone can suggest a name for it, or correct one.',
    'It is shared under CC BY 4.0; you can change your default licence in your profile.',
  ]);
  await expect(card.locator('#first-obs-welcome-see')).toHaveAttribute('href', '/share/obs/?id=obs-1');
  await card.getByRole('button', { name: 'Close' }).click();
  await expect(card).toBeHidden();
  await page.reload();
  await page.waitForLoadState('networkidle');
  await expect(card).toBeHidden();
});

test('a hidden location is said instead of the licence', async ({ authedPage: page }) => {
  await seed(page, { [ME]: { obs: 'obs-1', at: now(), shown: false } });
  await backend(page, { id: 'obs-1', license: 'CC0', obscure_level: '5km', primary_taxon_id: 'taxon-1' });
  await page.goto('/en/');
  await expect(page.locator('#first-obs-welcome-lines li')).toHaveText([
    'Anyone can confirm or correct its identification.',
    'Its exact location is hidden from the public.',
  ]);
});

test('no welcome when the server says the account\'s first observation is another one', async ({ authedPage: page }) => {
  await seed(page, { [ME]: { obs: 'obs-on-this-device', at: now(), shown: false } });
  await backend(page, { id: 'obs-from-another-device', license: null, obscure_level: 'none', primary_taxon_id: null });
  await page.goto('/en/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#first-obs-welcome')).toBeHidden();
});

test('no welcome when the first observation is old and was only synced again', async ({ authedPage: page }) => {
  await seed(page, { [ME]: { obs: 'obs-1', at: now(), shown: false } });
  await backend(page, { id: 'obs-1', license: null, obscure_level: 'none', primary_taxon_id: null, created_at: '2026-03-01T10:00:00Z' });
  await page.goto('/en/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#first-obs-welcome')).toBeHidden();
});

test('another account\'s first observation is never shown to this one', async ({ authedPage: page }) => {
  await seed(page, { 'someone-else': { obs: 'obs-1', at: now(), shown: false } });
  await backend(page, { id: 'obs-1', license: null, obscure_level: 'none', primary_taxon_id: null });
  await page.goto('/en/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#first-obs-welcome')).toBeHidden();
});
