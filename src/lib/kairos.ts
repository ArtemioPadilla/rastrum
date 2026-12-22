/**
 * Field alerts (kairos): one `kairos_subscriptions` row per person and kind.
 *
 * Spec: docs/specs/modules/34-kairos-prompts.md (#724). The cron-fired
 * `kairos-fire` Edge Function reads the rows with opt_in = true and sends
 * at most one push per person per day, to every device of theirs in
 * push_subscriptions.
 */
import { getSupabase, getCachedUser } from './supabase';
import { subscribeDevice, type PushSetupResult } from './push';
import { errorCode, logLoadFailure } from './load-error';

export type KairosKind = 'golden_hour' | 'after_rain' | 'migration_window' | 'lunar_event';

export async function isKairosOptIn(kind: KairosKind): Promise<boolean> {
  const user = await getCachedUser();
  if (!user) return false;
  const { data, error } = await getSupabase()
    .from('kairos_subscriptions')
    .select('opt_in')
    .eq('user_id', user.id)
    .eq('kind', kind)
    .maybeSingle();
  if (error) logLoadFailure('field alert', error);
  return !!data?.opt_in;
}

/** Writes the choice only; the device is subscribeDevice()'s business. */
export async function setKairosOptIn(kind: KairosKind, on: boolean): Promise<PushSetupResult> {
  const user = await getCachedUser();
  if (!user) return { ok: false, reason: 'no_user' };
  const { error } = await getSupabase()
    .from('kairos_subscriptions')
    .upsert(
      { user_id: user.id, kind, opt_in: on, updated_at: new Date().toISOString() },
      { onConflict: 'user_id,kind' },
    );
  if (error) {
    console.warn(`[rastrum] field alert save failed (${errorCode(error)})`);
    return { ok: false, reason: 'unknown' };
  }
  return { ok: true };
}

/** Subscribes this device (permission prompt included), then turns the kind on. */
export async function enableKairos(kind: KairosKind): Promise<PushSetupResult> {
  const sub = await subscribeDevice();
  return sub.ok ? setKairosOptIn(kind, true) : sub;
}

/** Turns the kind off; the device stays subscribed for the other alerts. */
export function disableKairos(kind: KairosKind): Promise<PushSetupResult> {
  return setKairosOptIn(kind, false);
}
