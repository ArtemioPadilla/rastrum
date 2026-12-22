/**
 * The phone and computer alerts of Profile → Notifications: only the ones an
 * Edge Function really sends, each shown on only when it will arrive.
 *
 * What must hold for one alert to be sent (streak-push, kairos-fire):
 *   - at least one device of the person's in push_subscriptions;
 *   - their opt-in: users.streak_digest_opt_in for the streak, a
 *     kairos_subscriptions row for the field alerts, nothing for the day-3
 *     nudge;
 *   - notification_prefs.push.<key> not turned off (a missing key is on).
 */
import { getSupabase, getCachedUser } from './supabase';
import { getMyProfile, invalidateMyProfile } from './my-profile';
import { applyPrefChanges } from './notification-prefs-merge';
import { setKairosOptIn, type KairosKind } from './kairos';
import { deviceEndpoint, pushSupported, type PushSetupResult } from './push';
import { errorCode } from './load-error';

export type PushAlert = 'streak_reminder' | 'kairos_golden_hour' | 'after_rain' | 'lunar_event' | 'day3_nudge';

const KAIROS_KIND: Partial<Record<PushAlert, KairosKind>> = {
  kairos_golden_hour: 'golden_hour',
  after_rain: 'after_rain',
  lunar_event: 'lunar_event',
};

export interface AlertFacts {
  /** The person's devices that receive pushes, this one included. */
  devices: number;
  streakOptIn: boolean;
  /** The kinds with opt_in = true. */
  kairos: ReadonlySet<string>;
  prefs: unknown;
}

function pushPrefOff(prefs: unknown, key: PushAlert): boolean {
  const push = (prefs as { push?: Record<string, unknown> } | null | undefined)?.push;
  return push?.[key] === false;
}

/** Whether this alert would be sent when its moment comes. */
export function alertIsOn(key: PushAlert, f: AlertFacts): boolean {
  if (f.devices === 0 || pushPrefOff(f.prefs, key)) return false;
  const kind = KAIROS_KIND[key];
  if (kind) return f.kairos.has(kind);
  return key === 'streak_reminder' ? f.streakOptIn : true;
}

const DAY_MS = 24 * 60 * 60 * 1_000;

/** kairos-fire sends the nudge once, between days 3 and 4, to people with no observation. */
export function day3CanStillCome(createdAt: string | null, observationCount: number | null, now = Date.now()): boolean {
  if (!createdAt || (observationCount ?? 0) > 0) return false;
  return now - Date.parse(createdAt) < 4 * DAY_MS;
}

/** This browser: subscribed for this account, able to be, or why not. */
export type DeviceState = 'here' | 'ready' | 'blocked' | 'unsupported';

export interface AlertState {
  facts: AlertFacts;
  device: DeviceState;
  day3: boolean;
}

/** Reads everything the switches need; throws when any part cannot be read. */
export async function readAlertState(): Promise<AlertState> {
  const user = await getCachedUser();
  if (!user) throw new Error('signed_out');
  const sb = getSupabase();
  const [profile, kairos, devices, here] = await Promise.all([
    getMyProfile({ fresh: true }),
    sb.from('kairos_subscriptions').select('kind, opt_in').eq('user_id', user.id),
    sb.from('push_subscriptions').select('endpoint').eq('user_id', user.id),
    deviceEndpoint(),
  ]);
  if (!profile) throw new Error('profile');
  if (kairos.error) throw kairos.error;
  if (devices.error) throw devices.error;
  const endpoints = (devices.data ?? []).map((d) => d.endpoint as string);
  return {
    facts: {
      devices: endpoints.length,
      streakOptIn: !!profile.streak_digest_opt_in,
      kairos: new Set((kairos.data ?? []).filter((k) => k.opt_in).map((k) => k.kind as string)),
      prefs: profile.notification_prefs,
    },
    // The endpoint must be stored for this account: on a shared browser it
    // may be another account's.
    device: here && endpoints.includes(here) ? 'here'
      : !pushSupported() ? 'unsupported'
      : Notification.permission === 'denied' ? 'blocked'
      : 'ready',
    day3: day3CanStillCome(profile.created_at, profile.observation_count),
  };
}

async function updateMe(patch: Record<string, unknown>): Promise<PushSetupResult> {
  const user = await getCachedUser();
  if (!user) return { ok: false, reason: 'no_user' };
  const { error } = await getSupabase().from('users').update(patch).eq('id', user.id);
  invalidateMyProfile();
  if (!error) return { ok: true };
  console.warn(`[rastrum] alert choice save failed (${errorCode(error)})`);
  return { ok: false, reason: 'unknown' };
}

/** Turns push.<key> on or off in the preferences as they are stored now. */
async function setPushPref(key: PushAlert, value: boolean): Promise<PushSetupResult> {
  const profile = await getMyProfile({ fresh: true });
  if (!profile) return { ok: false, reason: 'unknown' };
  if (pushPrefOff(profile.notification_prefs, key) === !value) return { ok: true };
  return updateMe({ notification_prefs: applyPrefChanges(profile.notification_prefs, [{ path: ['push', key], value }]) });
}

/**
 * Saves the choice for one alert. Turning one on needs a subscribed device
 * first: call subscribeDevice() straight from the click, then this.
 * `before` is the state the person saw when they clicked.
 */
export async function setAlert(key: PushAlert, on: boolean, before: AlertFacts): Promise<PushSetupResult> {
  // streak_digest_opt_in was also written by a "weekly email" checkbox of
  // the profile form. With no device it did nothing; the first device must
  // not start the streak reminder unless that is what was turned on.
  if (on && before.devices === 0 && before.streakOptIn && key !== 'streak_reminder') {
    const cleared = await updateMe({ streak_digest_opt_in: false });
    if (!cleared.ok) return cleared;
  }
  const kind = KAIROS_KIND[key];
  const choice = kind ? await setKairosOptIn(kind, on)
    : key === 'streak_reminder' ? await updateMe({ streak_digest_opt_in: on })
    : await setPushPref(key, on);
  if (!choice.ok || !on) return choice;
  return setPushPref(key, true);
}
