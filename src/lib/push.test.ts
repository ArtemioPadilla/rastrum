import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The minimum of the browser's push surface that push.ts touches.
const ENDPOINT = 'https://push.example.com/sub/abc';
const unsubscribe = vi.fn();
const subscription = {
  endpoint: ENDPOINT,
  unsubscribe,
  toJSON: () => ({ keys: { p256dh: 'key', auth: 'secret' } }),
  getKey: () => new ArrayBuffer(0),
} as unknown as PushSubscription;
const getSubscription = vi.fn<() => Promise<PushSubscription | null>>();
const subscribe = vi.fn();
const registration = { pushManager: { getSubscription, subscribe } };
const requestPermission = vi.fn();

function installPush() {
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve(registration), getRegistration: async () => registration },
  });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} });
  Object.defineProperty(globalThis, 'Notification', { configurable: true, value: { requestPermission, permission: 'default' } });
}

/**
 * push_subscriptions as the database guards it: SELECT, INSERT and DELETE
 * policies, no UPDATE policy, unique (user_id, endpoint). An upsert that
 * meets an existing row is refused, as Postgres refuses it
 * (tests/sql/rls.sql, push-subs-1).
 */
type Row = { user_id: string; endpoint: string; tz?: string };
let rows: Row[] = [];
let failOn: 'insert' | 'delete' | null = null;
const refused = { code: '42501', message: 'new row violates row-level security policy (USING expression)' };
const same = (a: Row, b: Row) => a.user_id === b.user_id && a.endpoint === b.endpoint;
const table = {
  upsert: async (row: Row) => {
    if (rows.some((r) => same(r, row))) return { error: refused };
    rows.push(row);
    return { error: null };
  },
  insert: async (row: Row) => {
    if (failOn === 'insert') return { error: refused };
    if (rows.some((r) => same(r, row))) return { error: { code: '23505', message: 'duplicate key' } };
    rows.push(row);
    return { error: null };
  },
  delete: () => {
    const filters: Array<[string, string]> = [];
    const chain = {
      eq: (column: string, value: string) => { filters.push([column, value]); return chain; },
      then: (resolve: (r: { error: unknown }) => void) => {
        if (failOn === 'delete') return resolve({ error: refused });
        rows = rows.filter((r) => !filters.every(([c, v]) => (r as unknown as Record<string, string>)[c] === v));
        return resolve({ error: null });
      },
    };
    return chain;
  },
};
const user = vi.fn();
vi.mock('./supabase', () => ({
  getCachedUser: () => user(),
  getSupabase: () => ({ from: () => table }),
}));

import { deviceEndpoint, subscribeDevice, unsubscribeDevice } from './push';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PUBLIC_VAPID_PUBLIC_KEY', 'AAAA');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  installPush();
  rows = [];
  failOn = null;
  user.mockResolvedValue({ id: 'me' });
  requestPermission.mockResolvedValue('granted');
  getSubscription.mockResolvedValue(null);
  subscribe.mockResolvedValue(subscription);
  unsubscribe.mockResolvedValue(true);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('subscribeDevice', () => {
  it('stores this device for the signed-in account', async () => {
    expect(await subscribeDevice()).toEqual({ ok: true });
    expect(rows).toEqual([expect.objectContaining({ user_id: 'me', endpoint: ENDPOINT, p256dh: 'key', auth: 'secret' })]);
  });

  it('works again on a device already stored: every alert after the first', async () => {
    await subscribeDevice();
    getSubscription.mockResolvedValue(subscription);
    expect(await subscribeDevice()).toEqual({ ok: true });
    expect(rows).toHaveLength(1);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('asks for permission before anything else, while the click is handled', () => {
    void subscribeDevice();
    expect(requestPermission).toHaveBeenCalledTimes(1);
  });

  it('keeps other accounts and other devices', async () => {
    rows = [{ user_id: 'someone', endpoint: ENDPOINT }, { user_id: 'me', endpoint: 'https://push.example.com/phone' }];
    await subscribeDevice();
    expect(rows).toHaveLength(3);
  });

  it.each([
    ['permission_blocked', () => requestPermission.mockResolvedValue('denied')],
    ['vapid_missing', () => vi.stubEnv('PUBLIC_VAPID_PUBLIC_KEY', '')],
    ['no_user', () => user.mockResolvedValue(null)],
    ['unknown', () => { failOn = 'insert'; }],
    ['unknown', () => { failOn = 'delete'; }],
    ['unknown', () => subscribe.mockRejectedValue(new Error('push service unreachable'))],
    ['unsupported', () => { delete (navigator as unknown as Record<string, unknown>).serviceWorker; }],
  ])('says %s and stores nothing', async (reason, arrange) => {
    arrange();
    expect(await subscribeDevice()).toEqual({ ok: false, reason });
    expect(rows).toEqual([]);
  });
});

describe('unsubscribeDevice', () => {
  const phone = { user_id: 'me', endpoint: 'https://push.example.com/phone' };

  it('forgets this device only', async () => {
    getSubscription.mockResolvedValue(subscription);
    rows = [{ user_id: 'me', endpoint: ENDPOINT }, phone];
    expect(await unsubscribeDevice()).toEqual({ ok: true });
    expect(unsubscribe).toHaveBeenCalled();
    expect(rows).toEqual([phone]);
  });

  it('forgets every device of the account when asked, this browser subscribed or not', async () => {
    rows = [phone, { user_id: 'someone', endpoint: ENDPOINT }];
    expect(await unsubscribeDevice({ everywhere: true })).toEqual({ ok: true });
    expect(rows).toEqual([{ user_id: 'someone', endpoint: ENDPOINT }]);
  });

  it('still silences this browser when the row cannot be deleted', async () => {
    getSubscription.mockResolvedValue(subscription);
    failOn = 'delete';
    expect(await unsubscribeDevice()).toEqual({ ok: true });
    expect(unsubscribe).toHaveBeenCalled();
  });

  it('is fine with nothing to stop, or no push at all', async () => {
    expect(await unsubscribeDevice()).toEqual({ ok: true });
    delete (navigator as unknown as Record<string, unknown>).serviceWorker;
    expect(await unsubscribeDevice()).toEqual({ ok: true });
  });
});

describe('deviceEndpoint', () => {
  it('is this browser\'s endpoint, or null', async () => {
    expect(await deviceEndpoint()).toBeNull();
    getSubscription.mockResolvedValue(subscription);
    expect(await deviceEndpoint()).toBe(ENDPOINT);
  });

  it('does not wait for a service worker that was never registered', async () => {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true, value: { ready: new Promise(() => {}), getRegistration: async () => undefined },
    });
    expect(await deviceEndpoint()).toBeNull();
  });
});
