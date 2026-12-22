/**
 * This device's Web Push subscription. Which alerts it receives is the
 * account's choice, in src/lib/push-alerts.ts (Profile → Notifications).
 *
 * The PWA registers /sw.js (see BaseLayout). We piggy-back on that
 * registration: ask for `Notification` permission, subscribe to the
 * pushManager with the configured VAPID public key, then store the
 * subscription in `public.push_subscriptions` so the Edge Functions can
 * fan out. Unsubscribe is the reverse.
 *
 * We do NOT generate VAPID keys on the client — that's an operator
 * step documented in `docs/runbooks/rotate-secret.md` (VAPID setup).
 */
import {getCachedUser, getSupabase} from './supabase';
import { errorCode } from './load-error';

export interface PushSetupResult {
  ok: boolean;
  reason?: 'unsupported' | 'permission_blocked' | 'vapid_missing' | 'no_user' | 'unknown';
}

const SW_READY_TIMEOUT_MS = 10_000;

export function pushSupported(): boolean {
  return typeof window !== 'undefined'
    && 'serviceWorker' in navigator
    && 'PushManager' in window
    && typeof Notification !== 'undefined';
}

function urlB64ToUint8Array(b64: string): Uint8Array {
  const padding = '='.repeat((4 - (b64.length % 4)) % 4);
  const base64 = (b64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function ab2b64(buf: ArrayBuffer | null): string {
  if (!buf) return '';
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** This browser's subscription, or null. Never waits for a service worker that is not there. */
async function browserSubscription(): Promise<PushSubscription | null> {
  if (!pushSupported()) return null;
  try {
    const reg = await navigator.serviceWorker.getRegistration();
    return (await reg?.pushManager.getSubscription()) ?? null;
  } catch {
    return null;
  }
}

/** The endpoint this browser receives pushes at, or null. */
export async function deviceEndpoint(): Promise<string | null> {
  return (await browserSubscription())?.endpoint ?? null;
}

function failed(what: string, err: unknown): PushSetupResult {
  console.warn(`[rastrum] ${what} failed (${errorCode(err)})`);
  return { ok: false, reason: 'unknown' };
}

async function createSubscription(vapidKey: string): Promise<PushSubscription> {
  const reg = await Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => { setTimeout(() => reject(new Error('sw_not_ready')), SW_READY_TIMEOUT_MS); }),
  ]);
  return (await reg.pushManager.getSubscription()) ?? reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlB64ToUint8Array(vapidKey).buffer as ArrayBuffer,
  });
}

/**
 * Asks for permission and stores this device for the signed-in account.
 * Call it straight from the click: browsers only show the permission
 * prompt while the click is being handled.
 */
export async function subscribeDevice(): Promise<PushSetupResult> {
  if (!pushSupported()) return { ok: false, reason: 'unsupported' };

  const vapidKey = import.meta.env.PUBLIC_VAPID_PUBLIC_KEY;
  if (!vapidKey) return { ok: false, reason: 'vapid_missing' };

  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return { ok: false, reason: 'permission_blocked' };

  const user = await getCachedUser();
  if (!user) return { ok: false, reason: 'no_user' };

  let sub: PushSubscription;
  try {
    sub = await createSubscription(vapidKey);
  } catch (err) {
    return failed('push subscribe', err);
  }

  const keys = sub.toJSON().keys as { p256dh?: string; auth?: string } | undefined;
  const supabase = getSupabase();
  // Delete then insert, not upsert: push_subscriptions has no UPDATE policy,
  // so ON CONFLICT DO UPDATE is refused once the row exists, which made
  // every alert after the first fail on the same device.
  const { error: delError } = await supabase.from('push_subscriptions').delete()
    .eq('user_id', user.id).eq('endpoint', sub.endpoint);
  if (delError) return failed('push device refresh', delError);
  const { error } = await supabase.from('push_subscriptions').insert({
    user_id: user.id,
    endpoint: sub.endpoint,
    p256dh: keys?.p256dh ?? ab2b64(sub.getKey('p256dh')),
    auth: keys?.auth ?? ab2b64(sub.getKey('auth')),
    user_agent: navigator.userAgent.slice(0, 200),
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Mexico_City',
    last_seen_at: new Date().toISOString(),
  });
  if (error) return failed('push device save', error);
  return { ok: true };
}

/**
 * Stops every alert on this device; the account's choices and its other
 * devices stay as they are. `everywhere` also forgets the other devices.
 */
export async function unsubscribeDevice(opts: { everywhere?: boolean } = {}): Promise<PushSetupResult> {
  const sub = await browserSubscription();
  const user = await getCachedUser();
  if (user && (sub || opts.everywhere)) {
    const mine = getSupabase().from('push_subscriptions').delete().eq('user_id', user.id);
    const { error } = await (opts.everywhere ? mine : mine.eq('endpoint', sub!.endpoint));
    // Unsubscribing below still silences this browser: the push service
    // answers 410 and the Edge Function then drops the row.
    if (error) {
      const r = failed('push device removal', error);
      if (!sub) return r;
    }
  }
  if (!sub) return { ok: true };
  try {
    return (await sub.unsubscribe()) ? { ok: true } : { ok: false, reason: 'unknown' };
  } catch (err) {
    return failed('push unsubscribe', err);
  }
}
