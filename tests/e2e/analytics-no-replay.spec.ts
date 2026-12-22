/**
 * The privacy page promises no session replay and anonymous analytics. The
 * client must hold to that whatever the PostHog project says, so this spec
 * runs the real PostHog SDK against a mocked project whose remote config
 * turns session recording ON, with consent given, and asserts the recorder
 * script is never fetched and nothing is sent to the recording endpoint.
 *
 * Needs a build with PUBLIC_POSTHOG_HOST=https://posthog.e2e.invalid (the
 * CI test job sets a dummy token and this unroutable host, so no event can
 * ever reach a real project). Skips when the build has no PostHog.
 */
import { test, expect, type Page } from '@playwright/test';
import { gunzipSync } from 'node:zlib';

const HOST = 'https://posthog.e2e.invalid';

// PostHog drops events from user agents that look like bots, and headless
// Chromium's does; a normal desktop UA lets the SDK behave as for a visitor.
test.use({
  userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
});
const SDK = 'https://us-assets.i.posthog.com/static/array.js';

/** Remote config / flags answer with session recording switched on. */
const RECORDING_ON = {
  sessionRecording: { endpoint: '/s/', recorderVersion: 'v2', sampleRate: '1' },
  supportedCompression: ['gzip-js'],
  featureFlags: {},
  flags: {},
  autocaptureExceptions: false,
};

/** Event bodies the SDK sent, decoded (gzip or plain). */
function decode(body: Buffer | null): string {
  if (!body?.length) return '';
  try { return body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body).toString('utf8') : body.toString('utf8'); }
  catch { return body.toString('latin1'); }
}

async function mockPosthog(page: Page, sdk: string, requests: string[], bodies: string[] = []) {
  // The SDK's bot filter also reads navigator.webdriver, which Playwright
  // sets, and navigator.userAgentData's brands ("HeadlessChrome" in CI's
  // headless shell).
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined });
  });
  await page.route(`${HOST}/**`, (route) => {
    const url = route.request().url();
    requests.push(url);
    if (route.request().method() === 'POST') bodies.push(decode(route.request().postDataBuffer()));
    if (url.includes('/static/array.js')) {
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: sdk });
    }
    if (/\/static\/.*recorder/.test(url)) {
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    }
    if (/\/(flags|decide)\b|\/config(\.js)?\b/.test(url)) {
      const body = url.includes('config.js')
        ? `window._POSTHOG_REMOTE_CONFIG = window._POSTHOG_REMOTE_CONFIG || {}; window._POSTHOG_REMOTE_CONFIG[${JSON.stringify(url.split('/array/')[1]?.split('/')[0] ?? '')}] = { config: ${JSON.stringify(RECORDING_ON)}, siteApps: [] };`
        : JSON.stringify(RECORDING_ON);
      return route.fulfill({ status: 200, contentType: url.includes('.js') ? 'application/javascript' : 'application/json', body });
    }
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{"status":1}' });
  });
}

test('with consent, analytics run but never load the session recorder', async ({ page, request }) => {
  const html = await (await request.get('/en/')).text();
  test.skip(!html.includes('posthog.e2e.invalid'), 'build has no e2e PostHog host');

  const sdkRes = await request.get(SDK);
  expect(sdkRes.ok(), 'fetch the real PostHog SDK').toBe(true);
  const sdk = await sdkRes.text();

  const requests: string[] = [];
  await mockPosthog(page, sdk, requests);
  await page.addInitScript(() => localStorage.setItem('rastrum_analytics_consent', 'true'));
  await page.goto('/en/');

  // The SDK really ran: it loaded and sent at least one event.
  await expect.poll(() => requests.some((u) => u.includes('/static/array.js')), { timeout: 15_000 }).toBe(true);
  await expect.poll(() => requests.some((u) => /\/(e|i\/v0\/e|batch|capture)\//.test(u)), { timeout: 15_000 }).toBe(true);
  // Give a would-be recorder time to start.
  await page.waitForTimeout(3_000);

  expect(requests.filter((u) => /recorder/.test(u)), 'recorder script').toEqual([]);
  expect(requests.filter((u) => /\/s\/|\/ses\//.test(new URL(u).pathname)), 'recording endpoint').toEqual([]);

  // No cookies: PostHog persists to localStorage only.
  const cookies = await page.context().cookies();
  expect(cookies.filter((c) => c.name.startsWith('ph_') || /posthog/i.test(c.name))).toEqual([]);
});

test('event URLs carry no query or fragment (no observation id, no username)', async ({ page, request }) => {
  const html = await (await request.get('/en/')).text();
  test.skip(!html.includes('posthog.e2e.invalid'), 'build has no e2e PostHog host');
  const sdk = await (await request.get(SDK)).text();

  const requests: string[] = [];
  const bodies: string[] = [];
  await mockPosthog(page, sdk, requests, bodies);
  await page.addInitScript(() => localStorage.setItem('rastrum_analytics_consent', 'true'));
  const OBS = '11111111-2222-3333-4444-555555555555';
  await page.goto(`/share/obs/?id=${OBS}#photo-2`);
  await expect.poll(() => bodies.some((b) => b.includes('$pageview')), { timeout: 15_000 }).toBe(true);
  await page.evaluate(() => (window as unknown as { posthog: { capture(e: string, p: object): void } })
    .posthog.capture('e2e_probe', { link: `${location.origin}/en/profile/u/?username=jane#top` }));
  await expect.poll(() => bodies.some((b) => b.includes('e2e_probe')), { timeout: 15_000 }).toBe(true);

  const all = bodies.join('\n');
  expect(all).toContain('/share/obs/');
  expect(all).not.toContain(OBS);
  expect(all).not.toContain('username=jane');
  expect(all).not.toContain('#photo-2');
});

test('withdrawing consent stops capture and clears the PostHog id', async ({ page, request }) => {
  const html = await (await request.get('/en/')).text();
  test.skip(!html.includes('posthog.e2e.invalid'), 'build has no e2e PostHog host');
  const sdk = await (await request.get(SDK)).text();

  const requests: string[] = [];
  await mockPosthog(page, sdk, requests);
  await page.addInitScript(() => {
    if (sessionStorage.getItem('e2e-consent-set')) return;
    sessionStorage.setItem('e2e-consent-set', '1');
    localStorage.setItem('rastrum_analytics_consent', 'true');
  });
  await page.goto('/en/privacy/');
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((k) => k.startsWith('ph_'))), { timeout: 15_000 }).toBe(true);
  const idBefore = await page.evaluate(() => (window as unknown as { posthog: { get_distinct_id(): string } }).posthog.get_distinct_id());

  const section = page.locator('.rastrum-analytics-consent').first();
  await section.getByRole('button', { name: 'Disable analytics' }).click();
  await expect(section).toContainText('Analytics disabled');
  expect(await page.evaluate(() => localStorage.getItem('rastrum_analytics_consent'))).toBe('false');

  const state = await page.evaluate(() => {
    const ph = (window as unknown as { posthog: { has_opted_out_capturing(): boolean; get_distinct_id(): string } }).posthog;
    return { optedOut: ph.has_opted_out_capturing(), id: ph.get_distinct_id() };
  });
  expect(state.optedOut).toBe(true);
  expect(state.id).not.toBe(idBefore);
  // Nothing of PostHog's is left in this browser.
  const leftover = () => page.evaluate(() => [...Object.keys(localStorage), ...Object.keys(sessionStorage)]
    .filter((k) => k.startsWith('ph_') || k.startsWith('__ph_')));
  expect(await leftover()).toEqual([]);

  const before = requests.length;
  await page.evaluate(() => (window as unknown as { posthog: { capture(e: string): void } }).posthog.capture('e2e_after_withdrawal'));
  await page.waitForTimeout(2_000);
  expect(requests.slice(before).filter((u) => /\/(e|i\/v0\/e|batch|capture)\//.test(u))).toEqual([]);

  // Reloading with consent withdrawn loads no PostHog at all.
  const reqsAtReload = requests.length;
  await page.reload();
  await page.waitForTimeout(2_000);
  expect(requests.slice(reqsAtReload).filter((u) => u.includes('/static/array.js'))).toEqual([]);
  expect(await leftover()).toEqual([]);
});
