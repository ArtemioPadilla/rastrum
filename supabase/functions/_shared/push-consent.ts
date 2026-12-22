/**
 * Push consent: may we send this person this push right now?
 *
 * The answer honours Profile → Notifications (users.notification_prefs):
 *   - the per-trigger toggle, read through notification_prefs_get()
 *     (missing key = on, the opt-out model the UI documents);
 *   - quiet hours (notification_prefs.quiet_hours {start, end}, whole hours
 *     in the person's timezone). The UI shows 22:00–07:00 until the person
 *     changes it, so those defaults apply when the key is missing.
 *
 * It FAILS CLOSED: if the preference cannot be read (RPC error, no
 * boolean, no users row), the verdict is 'unknown' and nothing is sent.
 * Until 2026-12-21 notification_prefs_get did not exist, every call
 * errored, and the callers treated "not false" as consent, so people who
 * had turned pushes off still got them.
 */

export type PushVerdict = 'send' | 'off' | 'quiet' | 'unknown';

/** The users columns the verdict needs. */
export interface ConsentRow {
  notification_prefs: unknown;
  timezone: string | null;
}

export const DEFAULT_QUIET_START = 22;
export const DEFAULT_QUIET_END = 7;

interface RpcClient {
  rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ data: unknown; error?: unknown }>;
}

/** true / false from notification_prefs_get, or null when it cannot be read. */
export async function triggerAllowed(db: RpcClient, userId: string, trigger: string): Promise<boolean | null> {
  try {
    const { data, error } = await db.rpc('notification_prefs_get', {
      p_uid: userId,
      p_channel: 'push',
      p_trigger: trigger,
    });
    if (error) return null;
    return typeof data === 'boolean' ? data : null;
  } catch {
    return null;
  }
}

function validHour(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 23 ? v : null;
}

/** The hour (0–23) at `now` in `tz`, or null for an unknown timezone. */
export function localHour(tz: string, now: Date): number | null {
  try {
    const h = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', hourCycle: 'h23' }).format(now);
    const n = Number(h);
    return Number.isInteger(n) && n >= 0 && n <= 23 ? n : null;
  } catch {
    return null;
  }
}

/** The first timezone that resolves: the device's, the profile's, then UTC. */
export function resolveTz(...candidates: Array<string | null | undefined>): string {
  for (const tz of candidates) {
    if (tz && localHour(tz, new Date(0)) !== null) return tz;
  }
  return 'UTC';
}

/** Is `now` inside the person's quiet hours? start == end means none. */
export function inQuietHours(prefs: unknown, tz: string, now: Date): boolean {
  const qh = (prefs as { quiet_hours?: { start?: unknown; end?: unknown } } | null | undefined)?.quiet_hours;
  const start = validHour(qh?.start) ?? DEFAULT_QUIET_START;
  const end = validHour(qh?.end) ?? DEFAULT_QUIET_END;
  if (start === end) return false;
  const h = localHour(tz, now) ?? localHour('UTC', now)!;
  return start < end ? h >= start && h < end : h >= start || h < end;
}

/**
 * The verdict for one push. `row` is the person's users row (undefined when
 * it could not be read); `deviceTz` is the push subscription's timezone.
 * `known` is a triggerAllowed() answer already read this run, so the RPC is
 * not called twice.
 */
export async function pushVerdict(
  db: RpcClient,
  userId: string,
  trigger: string,
  row: ConsentRow | undefined,
  deviceTz: string | null | undefined,
  now: Date,
  known?: boolean | null,
): Promise<PushVerdict> {
  if (!row) return 'unknown';
  if (inQuietHours(row.notification_prefs, resolveTz(deviceTz, row.timezone), now)) return 'quiet';
  const allowed = known !== undefined ? known : await triggerAllowed(db, userId, trigger);
  if (allowed === null) return 'unknown';
  return allowed ? 'send' : 'off';
}

/** Per-run counters; never user ids. */
export interface ConsentCounts { pref_off: number; quiet_hours: number; pref_unknown: number }

export function newConsentCounts(): ConsentCounts {
  return { pref_off: 0, quiet_hours: 0, pref_unknown: 0 };
}

export function countVerdict(c: ConsentCounts, v: PushVerdict): void {
  if (v === 'off') c.pref_off++;
  else if (v === 'quiet') c.quiet_hours++;
  else if (v === 'unknown') c.pref_unknown++;
}
