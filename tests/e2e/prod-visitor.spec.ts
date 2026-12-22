/**
 * A signed-out visitor in production, once a night (nightly-visitor.yml):
 * a species page, one photo on the identify page, one public observation.
 *
 * Read-only and cheap by construction, not by hope. The page's network is
 * routed so that:
 *   - `identify` is let through once, and only as the free PlantNet call
 *     (observation_id 'cascade-only', force_provider 'plantnet', no keys);
 *     any other identify request is refused;
 *   - paid AI hosts are refused;
 *   - writes are refused: anything but GET/HEAD/OPTIONS to the database,
 *     storage, auth or another Edge Function (RPC reads are let through).
 * A refused request fails the test, by name. No retries: a retry would be a
 * second PlantNet call.
 *
 * Runs only against a real deployment with PROD_VISITOR=1, never in the PR
 * e2e job.
 */
import { test, expect, type Page, type Request } from '@playwright/test';
import { readFileSync } from 'node:fs';

const LIVE = !!(process.env.PLAYWRIGHT_BASE_URL && process.env.PROD_VISITOR === '1');
test.skip(!LIVE, 'production visitor test: set PLAYWRIGHT_BASE_URL and PROD_VISITOR=1');
test.describe.configure({ retries: 0 });
// A service worker would serve requests the route guard never sees.
test.use({ serviceWorkers: 'block' });

const PHOTO = readFileSync(new URL('../../public/demo/dahlia-coccinea.jpg', import.meta.url));
const PAID_AI = /(^|\.)(anthropic\.com|openai\.com|openai\.azure\.com|generativelanguage\.googleapis\.com|aiplatform\.googleapis\.com|bedrock[\w.-]*\.amazonaws\.com)$/;
const READ = new Set(['GET', 'HEAD', 'OPTIONS']);

/** Route the page so it can only read, plus one free identify call. */
async function guard(page: Page) {
  const refused: string[] = [];
  const identify = { calls: 0, status: 0, body: null as Record<string, unknown> | null };

  await page.route(() => true, async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();

    if (PAID_AI.test(url.hostname)) {
      refused.push(`paid AI host ${url.hostname}`);
      return route.abort('blockedbyclient');
    }
    if (!url.hostname.endsWith('.supabase.co') || READ.has(method)) return route.continue();

    const path = url.pathname;
    if (path === '/functions/v1/identify') {
      const body = (req.postDataJSON() ?? {}) as Record<string, unknown>;
      const free = body.observation_id === 'cascade-only' && body.force_provider === 'plantnet' && !body.client_keys;
      if (identify.calls > 0 || !free) {
        refused.push(identify.calls > 0 ? 'a second identify call' : `identify with ${describe(body)}`);
        return route.abort('blockedbyclient');
      }
      identify.calls++;
      const res = await route.fetch();
      identify.status = res.status();
      try { identify.body = await res.json(); } catch { identify.body = null; }
      return route.fulfill({ response: res });
    }
    if (method === 'POST' && path.startsWith('/rest/v1/rpc/')) return route.continue();
    refused.push(`${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`);
    return route.abort('blockedbyclient');
  });
  return { refused, identify };
}

/** Field names and the two values that matter; never the image or keys. */
function describe(body: Record<string, unknown>): string {
  return `observation_id=${String(body.observation_id)} force_provider=${String(body.force_provider)} keys=${body.client_keys ? 'yes' : 'no'}`;
}

function failedRequests(page: Page): string[] {
  const bad: string[] = [];
  page.on('requestfailed', (r: Request) => {
    if (r.failure()?.errorText.includes('BLOCKED_BY_CLIENT')) return;
    const u = new URL(r.url());
    if (u.origin === new URL(page.url() || 'https://x').origin) bad.push(`${r.method()} ${u.pathname}`);
  });
  return bad;
}

test('a visitor opens a species page', async ({ page }) => {
  const { refused } = await guard(page);
  await page.goto('/en/species/');
  // Inside <main>: the header menu links to the index too, and hidden.
  const first = page.locator('main a[href^="/en/species/"]:not([href="/en/species/"])').first();
  await expect(first).toBeVisible();
  const href = await first.getAttribute('href');
  await page.goto(href!);
  await expect(page.locator('h1')).not.toBeEmpty();
  expect(refused).toEqual([]);
});

test('a visitor identifies a photo, with one free PlantNet call', async ({ page }) => {
  test.setTimeout(150_000);
  const { refused, identify } = await guard(page);
  const lost = failedRequests(page);
  // A visitor who declines analytics: the banner stays out of the way.
  await page.addInitScript(() => {
    try { localStorage.setItem('rastrum_analytics_consent', 'false'); } catch { /* noop */ }
  });
  await page.goto('/en/identify/');
  await expect(page).toHaveURL(/\/en\/observe\//);

  // The Gallery button opens a file chooser only once the drop zone's script
  // has attached, so the photo is handed over exactly once, to a page that
  // will take it.
  let chooser = null;
  for (let i = 0; i < 30 && !chooser; i++) {
    const next = page.waitForEvent('filechooser', { timeout: 2_000 }).catch(() => null);
    await page.locator('#dz-gallery-btn').click();
    chooser = await next;
  }
  expect(chooser, 'the drop zone never opened a file chooser').not.toBeNull();
  const answered = page.waitForResponse(
    (r) => r.url().includes('/functions/v1/identify') && r.request().method() === 'POST',
    { timeout: 90_000 },
  );
  await chooser!.setFiles({ name: 'dahlia.jpg', mimeType: 'image/jpeg', buffer: PHOTO });
  await answered;

  expect(refused).toEqual([]);
  expect(identify.calls).toBe(1);
  expect(identify.status, 'identify answered with an error status').toBe(200);
  const name = typeof identify.body?.scientific_name === 'string' ? identify.body.scientific_name : '';
  if (name) {
    // Whatever PlantNet named, the visitor sees it.
    await expect(page.locator('#obs2-card-v2').getByText(name).first()).toBeVisible({ timeout: 30_000 });
  } else {
    // Only PlantNet's honest "no result" counts as a pass without a name.
    expect(identify.body?.error, 'identify returned neither a name nor plantnet_no_result').toBe('plantnet_no_result');
    await expect(page.locator('#obs2-identify-error-msg')).toBeVisible({ timeout: 30_000 });
  }
  expect(lost).toEqual([]);
});

test('a visitor opens a public observation', async ({ page }) => {
  const { refused } = await guard(page);
  await page.goto('/en/explore/recent/');
  const link = page.locator('a[href*="/share/obs/?id="]').first();
  await expect(link).toBeVisible({ timeout: 30_000 });
  await link.click();
  await expect(page.locator('h1#species')).not.toBeEmpty({ timeout: 30_000 });
  await expect(page.locator('#err')).toBeHidden();
  expect(refused).toEqual([]);
});

test('the guard refuses writes, paid AI and any identify call past the first', async ({ page }) => {
  // Costs nothing: every request below is refused in the browser before it
  // leaves (CORS preflights, which are reads, do go out).
  const { refused, identify } = await guard(page);
  await page.goto('/en/');
  const api = `https://${process.env.SUPABASE_HOST ?? 'reppvlqejgoqvitturxp.supabase.co'}`;
  identify.calls = 1; // as if tonight's free call had been made
  await page.evaluate(async (base) => {
    const post = (url: string, body: unknown) =>
      fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    await post(`${base}/rest/v1/observations`, { id: 'x' });
    await post(`${base}/functions/v1/identify`, { observation_id: 'cascade-only', force_provider: 'plantnet' });
    await post('https://api.anthropic.com/v1/messages', {});
  }, api);
  identify.calls = 0;
  await page.evaluate(async (base) => {
    await fetch(`${base}/functions/v1/identify`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ observation_id: 'cascade-only', force_provider: 'claude_haiku' }),
    }).catch(() => null);
  }, api);
  expect(refused).toEqual([
    'POST /rest/v1/observations',
    'a second identify call',
    'paid AI host api.anthropic.com',
    'identify with observation_id=cascade-only force_provider=claude_haiku keys=no',
  ]);
  expect(identify.calls).toBe(0);
});

test('a missing Spanish page answers 404, in Spanish', async ({ page }) => {
  const { refused } = await guard(page);
  const res = await page.goto('/es/no-existe/');
  expect(res?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'Esta página no está aquí' })).toBeVisible();
  await expect(page.getByRole('heading', { name: "This page isn't here" })).toBeHidden();
  expect(refused).toEqual([]);
});

test('the Spanish privacy page has the account deletion section', async ({ page }) => {
  const { refused } = await guard(page);
  const res = await page.goto('/es/privacidad/');
  expect(res?.status()).toBe(200);
  await expect(page.locator('#delete')).toBeVisible();
  expect(refused).toEqual([]);
});
