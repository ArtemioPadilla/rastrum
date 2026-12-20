/**
 * Playwright auth fixtures — inject mock Supabase sessions into localStorage
 * so journey tests can exercise authenticated flows against the static
 * preview server without a real backend.
 *
 * Usage:
 *   import { test } from './fixtures/auth';
 *   test('my journey', async ({ authedPage }) => { ... });
 */
import { test as base, type Page } from '@playwright/test';
import { SUPABASE_AUTH_STORAGE_KEY } from '../../../src/lib/auth-storage-key';

interface MockProfile {
  userId?: string;
  email?: string;
  displayName?: string;
  username?: string;
  role?: string;
  is_expert?: boolean;
  expert_taxa?: string[];
  is_admin?: boolean;
  is_moderator?: boolean;
}

const MOCK_ACCESS_TOKEN = 'mock-jwt-for-e2e-testing';

async function injectMockSession(page: Page, profile: MockProfile): Promise<void> {
  // The key comes from the app (one source): a fixture writing a key the
  // client never reads leaves every "signed-in" test signed out.
  await page.addInitScript(({ p, storageKey, mockToken }: { p: MockProfile; storageKey: string; mockToken: string }) => {
    const session = {
      // These are NOT real secrets — they are mock values for E2E testing
      // against the static preview server. The Supabase project ref
      // (reppvlqejgoqvitturxp) is public and appears throughout the codebase.
      access_token: mockToken,
      refresh_token: 'mock-refresh-for-e2e-testing',
      expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      token_type: 'bearer',
      user: {
        id: p.userId ?? 'e2e-user-00000000-0000-0000-0000-000000000001',
        email: p.email ?? 'e2e@rastrum.test',
        role: 'authenticated',
        aud: 'authenticated',
        user_metadata: {
          display_name: p.displayName ?? 'E2E Test User',
          username: p.username ?? 'e2e_tester',
          is_expert: p.is_expert ?? false,
          expert_taxa: p.expert_taxa ?? [],
          is_admin: p.is_admin ?? (p.role === 'admin'),
          is_moderator: p.is_moderator ?? (p.role === 'moderator'),
        },
      },
    };
    localStorage.setItem(storageKey, JSON.stringify(session));
  }, { p: profile, storageKey: SUPABASE_AUTH_STORAGE_KEY, mockToken: MOCK_ACCESS_TOKEN });

  // Requests carrying the mock token never reach the real project: answer
  // them here the way Supabase answers an invalid JWT. Other traffic is
  // untouched, and a spec's own page.route() still takes precedence.
  await page.route('**/*.supabase.co/**', (route) => {
    const auth = route.request().headers()['authorization'] ?? '';
    if (!auth.includes(MOCK_ACCESS_TOKEN)) return route.fallback();
    return route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'PGRST301', message: 'JWT invalid (e2e mock session)' }),
    });
  });
}

type AuthFixtures = {
  authedPage: Page;
  expertPage: Page;
  adminPage: Page;
  modPage: Page;
};

export const test = base.extend<AuthFixtures>({
  authedPage: async ({ page }, use) => {
    await injectMockSession(page, { role: 'authenticated' });
    await use(page);
  },
  expertPage: async ({ page }, use) => {
    await injectMockSession(page, {
      role: 'authenticated',
      is_expert: true,
      expert_taxa: ['Plantae', 'Fungi'],
    });
    await use(page);
  },
  adminPage: async ({ page }, use) => {
    await injectMockSession(page, { role: 'admin', is_admin: true });
    await use(page);
  },
  modPage: async ({ page }, use) => {
    await injectMockSession(page, { role: 'moderator', is_moderator: true });
    await use(page);
  },
});

export { expect } from '@playwright/test';
export { injectMockSession };
export type { MockProfile };
