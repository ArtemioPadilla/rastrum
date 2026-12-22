import { describe, it, expect, vi, beforeEach } from 'vitest';

const calls: string[] = [];
let stored: { notification_prefs: Record<string, unknown> };
vi.mock('./supabase', () => ({
  getCachedUser: async () => ({ id: 'me' }),
  getSupabase: () => ({
    from: (t: string) => ({
      update: (patch: Record<string, unknown>) => ({
        eq: async () => { calls.push(`${t} ${JSON.stringify(patch)}`); return { error: null }; },
      }),
      upsert: async (row: { kind: string; opt_in: boolean }) => {
        calls.push(`${t} ${row.kind}=${row.opt_in}`);
        return { error: null };
      },
    }),
  }),
}));
vi.mock('./my-profile', () => ({ getMyProfile: async () => stored, invalidateMyProfile: () => {} }));

import { alertIsOn, day3CanStillCome, setAlert, type AlertFacts } from './push-alerts';

const facts = (f: Partial<AlertFacts> = {}): AlertFacts => ({ devices: 1, streakOptIn: false, kairos: new Set(), prefs: {}, ...f });

beforeEach(() => { calls.length = 0; stored = { notification_prefs: {} }; });

describe('alertIsOn: on only when it will arrive', () => {
  it('nothing is on without a device, whatever was chosen', () => {
    const f = facts({ devices: 0, streakOptIn: true, kairos: new Set(['golden_hour', 'after_rain', 'lunar_event']) });
    for (const k of ['streak_reminder', 'kairos_golden_hour', 'after_rain', 'lunar_event', 'day3_nudge'] as const) {
      expect(alertIsOn(k, f), k).toBe(false);
    }
  });

  it('a field alert needs its own opt-in, not just a missing preference', () => {
    expect(alertIsOn('after_rain', facts())).toBe(false);
    expect(alertIsOn('after_rain', facts({ kairos: new Set(['golden_hour']) }))).toBe(false);
    expect(alertIsOn('after_rain', facts({ kairos: new Set(['after_rain']) }))).toBe(true);
    expect(alertIsOn('kairos_golden_hour', facts({ kairos: new Set(['golden_hour']) }))).toBe(true);
  });

  it('the streak needs its opt-in: a device subscribed for something else is not enough', () => {
    expect(alertIsOn('streak_reminder', facts())).toBe(false);
    expect(alertIsOn('streak_reminder', facts({ streakOptIn: true }))).toBe(true);
  });

  it('a preference turned off wins', () => {
    const prefs = { push: { after_rain: false, streak_reminder: false, day3_nudge: false } };
    const f = facts({ streakOptIn: true, kairos: new Set(['after_rain']), prefs });
    expect(alertIsOn('after_rain', f)).toBe(false);
    expect(alertIsOn('streak_reminder', f)).toBe(false);
    expect(alertIsOn('day3_nudge', f)).toBe(false);
  });
});

describe('setAlert', () => {
  it('writes the opt-in each Edge Function reads', async () => {
    await setAlert('after_rain', true, facts());
    await setAlert('kairos_golden_hour', false, facts());
    await setAlert('streak_reminder', true, facts());
    expect(calls).toEqual([
      'kairos_subscriptions after_rain=true',
      'kairos_subscriptions golden_hour=false',
      'users {"streak_digest_opt_in":true}',
    ]);
  });

  it('turning on also lifts a preference turned off before, and leaves the rest alone', async () => {
    stored = { notification_prefs: { push: { lunar_event: false, after_rain: false }, quiet_hours: { start: 21, end: 8 } } };
    await setAlert('lunar_event', true, facts());
    expect(calls).toEqual([
      'kairos_subscriptions lunar_event=true',
      'users {"notification_prefs":{"push":{"lunar_event":true,"after_rain":false},"quiet_hours":{"start":21,"end":8}}}',
    ]);
  });

  it('the first device does not start a streak reminder nobody asked for here', async () => {
    await setAlert('after_rain', true, facts({ devices: 0, streakOptIn: true }));
    expect(calls[0]).toBe('users {"streak_digest_opt_in":false}');
    calls.length = 0;
    await setAlert('streak_reminder', true, facts({ devices: 0, streakOptIn: true }));
    await setAlert('after_rain', true, facts({ devices: 1, streakOptIn: true }));
    expect(calls).toEqual(['users {"streak_digest_opt_in":true}', 'kairos_subscriptions after_rain=true']);
  });
});

describe('day3CanStillCome', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  it.each([
    ['2026-12-20T12:00:00Z', 0, true],
    ['2026-12-20T12:00:00Z', 1, false],
    ['2026-12-18T11:00:00Z', 0, false],
    [null, 0, false],
  ] as const)('created %s with %i observations: %s', (created, n, expected) => {
    expect(day3CanStillCome(created, n, now)).toBe(expected);
  });
});
