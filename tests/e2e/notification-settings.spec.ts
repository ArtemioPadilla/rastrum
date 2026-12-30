import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';
import { dismissConsent } from './fixtures/journey-helpers';

// Profile → Notifications: a switch is on only when that alert will arrive.
// The browser's push service is a fake (nothing leaves the machine); the
// tables answer as the real ones do, permissions included.

const ME = 'e2e-user-00000000-0000-0000-0000-000000000001';
const HERE = 'https://push.invalid/this-device';

interface Backend {
  devices: string[];
  kairos: Record<string, boolean>;
  me: Record<string, unknown>;
}

async function backend(page: Page, init: Partial<Backend> = {}): Promise<Backend> {
  const db: Backend = { devices: [], kairos: {}, me: {}, ...init };
  db.me = {
    id: ME, username: 'e2e_tester', observation_count: 3, created_at: '2026-01-01T00:00:00Z',
    streak_digest_opt_in: false, notification_prefs: {}, onboarding_completed_at: '2026-01-02T00:00:00Z', ...db.me,
  };
  await page.route(/\.supabase\.co\/(rest|functions)\/v1\//, (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/(rest|functions)\/v1\//, '');
    const one = (req.headers()['accept'] ?? '').includes('vnd.pgrst.object');
    const json = (b: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(b) });
    const method = req.method();
    if (path === 'push_subscriptions') {
      if (method === 'GET') return json(db.devices.map((endpoint) => ({ endpoint })));
      if (method === 'DELETE') {
        const only = url.searchParams.get('endpoint')?.replace(/^eq\./, '');
        db.devices = only ? db.devices.filter((d) => d !== only) : [];
        return route.fulfill({ status: 204, body: '' });
      }
      const row = req.postDataJSON() as { endpoint: string };
      // No UPDATE policy: storing a device that is already stored is refused.
      if (db.devices.includes(row.endpoint)) return json({ code: '42501', message: 'new row violates row-level security policy' }, 403);
      db.devices.push(row.endpoint);
      return route.fulfill({ status: 201, body: '' });
    }
    if (path === 'kairos_subscriptions') {
      if (method === 'GET') return json(Object.entries(db.kairos).map(([kind, opt_in]) => ({ kind, opt_in })));
      const row = req.postDataJSON() as { kind: string; opt_in: boolean };
      db.kairos[row.kind] = row.opt_in;
      return route.fulfill({ status: 201, body: '' });
    }
    if (path === 'users' && method === 'PATCH') {
      Object.assign(db.me, req.postDataJSON());
      return route.fulfill({ status: 204, body: '' });
    }
    if (path === 'users' || path === 'rpc/get_my_profile') return json(one ? db.me : [db.me]);
    if (path === 'rpc/member_profiles') return json([db.me]);
    if (path === 'app_feature_flags') return json(one ? { value: false } : [{ value: false }]);
    return json(one ? null : []);
  });
  await page.route('**/auth/v1/**', (route) => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ id: ME, aud: 'authenticated', role: 'authenticated' }),
  }));
  await dismissConsent(page);
  return db;
}

async function fakePush(page: Page, answer: 'granted' | 'denied', subscribed = false) {
  await page.addInitScript(({ endpoint, permission, on }) => {
    const KEY = 'e2e-fake-push';
    if (on && !sessionStorage.getItem(KEY)) sessionStorage.setItem(KEY, 'on');
    const sub = {
      endpoint,
      unsubscribe: async () => { sessionStorage.setItem(KEY, 'off'); return true; },
      toJSON: () => ({ keys: { p256dh: 'k', auth: 'a' } }),
      getKey: () => new ArrayBuffer(0),
    };
    const pushManager = {
      getSubscription: async () => (sessionStorage.getItem(KEY) === 'on' ? sub : null),
      subscribe: async () => { sessionStorage.setItem(KEY, 'on'); return sub; },
    };
    // No service worker is registered on localhost (BaseLayout), so the
    // registration is a fake too.
    const registration = Object.assign(new EventTarget(), { pushManager, active: null, waiting: null, installing: null });
    Object.defineProperty(ServiceWorkerContainer.prototype, 'ready', { configurable: true, get: async () => registration });
    ServiceWorkerContainer.prototype.getRegistration = async () => registration as unknown as ServiceWorkerRegistration;
    const state = { permission: 'default', requestPermission: async () => (state.permission = permission) };
    Object.defineProperty(window, 'Notification', { configurable: true, value: state });
  }, { endpoint: HERE, permission: answer, on: subscribed });
}

const toggle = (page: Page, name: string | RegExp) => page.getByRole('switch', { name });
const isOn = (page: Page, name: string | RegExp, on: boolean) =>
  expect(toggle(page, name)).toHaveAttribute('aria-checked', String(on));

test('with no device nothing is shown as on, and only alerts that are sent are offered', async ({ authedPage: page }) => {
  await fakePush(page, 'granted');
  await backend(page, { kairos: { golden_hour: true }, me: { streak_digest_opt_in: true } });
  await page.goto('/en/profile/notifications/');
  const push = page.locator('section[aria-labelledby="push-section-heading"]');
  await expect(push.getByRole('switch')).toHaveCount(4);
  for (const name of ['Your streak is about to end', 'Golden hour', 'After the rain', /^Full moon/]) {
    await expect(toggle(page, name)).toBeEnabled();
    await isOn(page, name, false);
  }
  await expect(page.locator('#push-device-state')).toHaveText('When you turn on the first one, your browser will ask for permission.');
  await expect(page.getByText("We don't send it yet.")).toBeVisible();
});

test('a second alert on the same device works, and both survive a reload', async ({ authedPage: page }) => {
  await fakePush(page, 'granted');
  const db = await backend(page);
  await page.goto('/en/profile/notifications/');
  await toggle(page, 'After the rain').click();
  await isOn(page, 'After the rain', true);
  await toggle(page, 'Golden hour').click();
  await isOn(page, 'Golden hour', true);
  await isOn(page, 'Your streak is about to end', false);
  expect(db.devices).toEqual([HERE]);
  expect(db.kairos).toEqual({ after_rain: true, golden_hour: true });

  await page.reload();
  await isOn(page, 'After the rain', true);
  await isOn(page, 'Golden hour', true);
  await expect(page.locator('#push-device-state')).toHaveText('This device gets the alerts you turn on.');

  // Turning one off leaves the other, and the device, alone.
  await toggle(page, 'After the rain').click();
  await isOn(page, 'After the rain', false);
  await isOn(page, 'Golden hour', true);
  expect(db.devices).toEqual([HERE]);
});

test('this device can stop getting alerts while another keeps them', async ({ authedPage: page }) => {
  await fakePush(page, 'granted', true);
  const db = await backend(page, { devices: [HERE, 'https://push.invalid/phone'], kairos: { lunar_event: true } });
  await page.goto('/es/perfil/notificaciones/');
  await isOn(page, /^Luna llena/, true);
  await page.getByRole('button', { name: 'Dejar de recibirlos aquí' }).click();
  await expect(page.locator('#push-device-state')).toHaveText('Tus avisos llegan a otro dispositivo tuyo, no a este.');
  expect(db.devices).toEqual(['https://push.invalid/phone']);
  await isOn(page, /^Luna llena/, true);
  await page.getByRole('button', { name: 'Recibirlos también aquí' }).click();
  await expect(page.locator('#push-device-state')).toHaveText('Este dispositivo recibe los avisos que actives.');
  expect(db.devices).toHaveLength(2);
});

test('a refused permission stores nothing and says what to do', async ({ authedPage: page }) => {
  await fakePush(page, 'denied');
  const db = await backend(page);
  await page.goto('/es/perfil/notificaciones/');
  await toggle(page, 'Hora dorada').click();
  await expect(page.locator('#rastrum-toast-container')).toContainText('tiene bloqueados los avisos de Rastrum');
  await isOn(page, 'Hora dorada', false);
  await expect(toggle(page, 'Hora dorada')).toBeDisabled();
  expect(db.devices).toEqual([]);
  expect(db.kairos).toEqual({});
});

test('signing out stops the alerts on this device only', async ({ authedPage: page }) => {
  await fakePush(page, 'granted', true);
  const db = await backend(page, { devices: [HERE, 'https://push.invalid/phone'], kairos: { golden_hour: true } });
  await page.goto('/en/profile/notifications/');
  await isOn(page, 'Golden hour', true);
  await page.evaluate(() => document.getElementById('sign-out-btn')?.click());
  await page.waitForURL(/\/en\/$/);
  expect(db.devices).toEqual(['https://push.invalid/phone']);
});

test('the day-3 reminder is offered only while it can still come', async ({ authedPage: page }) => {
  await fakePush(page, 'granted', true);
  await backend(page, { devices: [HERE], me: { observation_count: 0, created_at: new Date(Date.now() - 86_400_000).toISOString() } });
  await page.goto('/en/profile/notifications/');
  await isOn(page, 'Your first observation', true);
});

test('saving keeps what changed elsewhere, and what is flipped while a save is running', async ({ authedPage: page }) => {
  await fakePush(page, 'granted', true);
  const db = await backend(page, { devices: [HERE], me: { notification_prefs: { push: { after_rain: false } } } });
  await page.goto('/en/profile/notifications/');
  const thanks = toggle(page, /^Weekly thank-you/);
  await isOn(page, 'Weekly digest', true);

  // The email unsubscribe link, used in another tab after this page loaded.
  db.me.notification_prefs = { push: { after_rain: false }, email: { weekly_digest: false } };
  await thanks.click();
  await expect.poll(() => db.me.notification_prefs).toEqual({
    push: { after_rain: false }, email: { weekly_digest: false }, inbox: { validator_thanks: false },
  });
  await isOn(page, 'Weekly digest', false); // and the page shows it

  // A slow save, and the same switch flipped back before it answers.
  let release = () => {};
  const held = new Promise<void>((r) => { release = r; });
  let slow = true;
  await page.route(/\/rest\/v1\/users\?/, async (route) => {
    if (route.request().method() === 'PATCH' && slow) { slow = false; await held; }
    return route.fallback();
  });
  const saving = page.waitForRequest((r) => r.method() === 'PATCH');
  await thanks.click();
  await saving;
  await thanks.click();
  await page.waitForTimeout(700); // past the save debounce: the second save now waits its turn
  release();
  await expect.poll(() => (db.me.notification_prefs as { inbox: unknown }).inbox).toEqual({ validator_thanks: false });
  await expect(thanks).toHaveAttribute('aria-checked', 'false');
});

test('signed out: the page asks to sign in and comes back here', async ({ page }) => {
  await dismissConsent(page);
  await page.goto('/es/perfil/notificaciones/');
  await expect(page.locator('#notif-sign-in')).toHaveAttribute('href', '/es/ingresar/?next=%2Fes%2Fperfil%2Fnotificaciones%2F');
  for (const s of await page.getByRole('switch').all()) await expect(s).toBeDisabled();
});

test('settings point here, and the profile form no longer touches the streak reminder', async ({ authedPage: page }) => {
  await backend(page);
  await page.goto('/es/perfil/ajustes/preferences/');
  await expect(page.getByRole('link', { name: /Elegir avisos/ })).toHaveAttribute('href', '/es/perfil/notificaciones/');
  await page.goto('/es/perfil/editar/');
  await expect(page.locator('#edit-form')).toBeVisible();
  await expect(page.locator('[name="streak_digest_opt_in"]')).toHaveCount(0);
});
