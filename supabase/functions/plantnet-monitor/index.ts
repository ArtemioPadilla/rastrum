/**
 * /functions/v1/plantnet-monitor — daily PlantNet quota probe.
 *
 * Reads PlantNet's GET /v2/quota/daily with the project's API key and
 * upserts a row in `public.api_usage` keyed by (PlantNet's day, provider).
 * Cron runs hourly at :55. PlantNet documents a UTC day, but the first
 * 23:55 UTC run saw a `day` that was not the UTC date (likely labelled in
 * Europe/Paris time), so the function no longer depends on running just
 * before a reset: every run overwrites the row of the day PlantNet names,
 * and the last run before PlantNet's day turns leaves its near-final count.
 * Quota-low alerts fire once per PlantNet day: the plantnet_quota_low row
 * (which carries the day) is the record, and the optional webhook goes out
 * with it, at the same threshold. Failure rows (usage_failed, unparsed per
 * reason) are written once per UTC day, not on every hourly run.
 *
 * Documented shape (https://my.plantnet.org/doc/api/quota):
 *   { "day": "2025-02-04",
 *     "quota": { "identify": { "count": 3362, "total": 5000, "remaining": 1638 }, … } }
 * Only the `identify` request type is read. When the daily answer carries
 * no `total`, GET /v2/quota ({ "quota": { "identify": 5000, … } }) supplies
 * the granted limit. Until 2026-12 this function called /v2/usage, which
 * never existed (404 on every run).
 *
 * Optional: when PLANTNET_QUOTA_WEBHOOK_URL is set, each plantnet_quota_low
 * alert (once per day, at the warn threshold) also posts a single message
 * to the webhook (Slack/Discord compatible payload). The function is gated behind that secret so a forgotten /
 * leaked webhook doesn't ping a stranger's channel.
 *
 * Schedule via `pg_cron` — see docs/specs/infra/cron-schedules.sql.
 *
 * Required env vars (set via `supabase secrets set`):
 *   PLANTNET_API_KEY              PlantNet v2 API key (operator project key)
 *   SUPABASE_SERVICE_ROLE_KEY     Bypasses RLS to upsert into api_usage
 *   SUPABASE_URL                  Supabase project URL
 *
 * Optional:
 *   PLANTNET_QUOTA_WEBHOOK_URL    Slack/Discord webhook, sent with each
 *                                 plantnet_quota_low alert, so at
 *                                 PLANTNET_QUOTA_WARN_PERCENT (it used to
 *                                 be a fixed 80 %, the same default)
 *   PLANTNET_QUOTA_WARN_PERCENT   Used-% at which a warn row is written
 *                                 (default 80)
 *
 * Alerts don't depend on the optional webhook (S11). Every outcome other
 * than "healthy" writes one function_errors row:
 *   plantnet_quota_low       warn   used-% at or over the threshold
 *   plantnet_usage_failed    error  non-2xx or network failure; context
 *                                   holds only { status, status_class,
 *                                   route } (status null when no
 *                                   response). Never the URL, which carries
 *                                   the key, nor any error message.
 *   plantnet_usage_unparsed  error  a 2xx whose body has no usable numbers
 *                                   or names another day; context holds
 *                                   { reason, shape } (shape: key names and
 *                                   JSON types, never values; see
 *                                   describeQuotaShape). No api_usage row, no
 *                                   value is read as 0, no "low" is guessed.
 *   api_usage_upsert_failed  error  the api_usage write failed
 */
import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';

const FN = 'plantnet-monitor';
const DEFAULT_WARN_PERCENT = 80;

/** Used-% threshold from env; falls back to 80 on unset or nonsense. */
export function warnPercent(): number {
  const raw = Number(Deno.env.get('PLANTNET_QUOTA_WARN_PERCENT'));
  return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : DEFAULT_WARN_PERCENT;
}

/** Pure: should today's usage raise a warning? Only meaningful with a
 *  positive quota; a missing one is reported separately as unparsed. */
export function isQuotaLow(quota: number, remaining: number, thresholdPercent: number): boolean {
  if (!(quota > 0) || !Number.isFinite(remaining)) return false;
  const usedPct = ((quota - remaining) / quota) * 100;
  return usedPct >= thresholdPercent;
}

/**
 * Pure: alert once per PlantNet day. Hourly runs see the same day many
 * times; only a run that finds it at or over the threshold while no alert
 * for that day exists yet alerts. `priorAlert` is that day's existing
 * plantnet_quota_low row (null when there is none: a first crossing, or a
 * new day, which alerts again). The row is written as the alert, so an
 * alert whose write failed is retried on the next run. A row recorded at
 * another threshold does not count: changing the threshold alerts anew.
 */
export function shouldAlert(
  priorAlert: { threshold_percent: number } | null,
  current: { quota: number; remaining: number },
  thresholdPercent: number,
): boolean {
  if (!isQuotaLow(current.quota, current.remaining, thresholdPercent)) return false;
  return !(priorAlert && priorAlert.threshold_percent === thresholdPercent);
}

const PLANTNET = 'https://my-api.plantnet.org';

export interface ParsedQuota {
  used: number;
  quota: number;
  remaining: number;
}

export type QuotaOutcome =
  | ({ ok: true; day: string | null } & ParsedQuota)
  | { ok: false; reason: QuotaUnparsedReason };

export type QuotaUnparsedReason =
  | 'not_an_object'
  | 'no_identify_entry'
  | 'bad_count'
  | 'bad_total'
  | 'bad_remaining'
  | 'no_total'
  | 'inconsistent'
  | 'wrong_day';

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A JSON number that is a non-negative safe integer; anything else (strings included) is null. */
function count(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

/** A real calendar date in YYYY-MM-DD form (2026-02-30 is not), or null. */
export function isoDay(v: unknown): string | null {
  const m = typeof v === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(v) : null;
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return new Date(t).toISOString().slice(0, 10) === v ? v : null;
}

/** Whole days from `from` to `to` (both YYYY-MM-DD). */
function dayOffset(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Pure: reads the identify entry of a /v2/quota/daily body, with the
 * granted limit from a /v2/quota body when the daily one has no `total`.
 * Only the documented nesting (quota.identify) is accepted: a different
 * shape is reported as unparsed rather than guessed at.
 *
 * `day` is the day PlantNet's counter belongs to. PlantNet documents a
 * UTC day, but its label has been seen a day ahead of UTC near midnight
 * (a Europe/Paris label is the likely cause), so a real ISO date within
 * one day of `today` (UTC) is accepted and returned: the count is stored
 * under PlantNet's own day. Further off, or not an ISO date, is
 * wrong_day. Without a `day`, the count is today's (UTC).
 */
export function parseQuota(daily: unknown, limits?: unknown, today?: string): QuotaOutcome {
  if (!isObj(daily)) return { ok: false, reason: 'not_an_object' };
  let day: string | null = today ?? null;
  if (daily.day !== undefined && daily.day !== null) {
    day = isoDay(daily.day);
    if (day === null) return { ok: false, reason: 'wrong_day' };
    if (today !== undefined && Math.abs(dayOffset(today, day)) > 1) return { ok: false, reason: 'wrong_day' };
  }
  const entry = isObj(daily.quota) ? daily.quota.identify : undefined;
  if (!isObj(entry)) return { ok: false, reason: 'no_identify_entry' };

  const used = count(entry.count);
  if (used === null) return { ok: false, reason: 'bad_count' };

  let total: number | null = null;
  if (entry.total !== undefined) {
    total = count(entry.total);
    if (total === null) return { ok: false, reason: 'bad_total' };
  } else if (isObj(limits) && isObj(limits.quota) && limits.quota.identify !== undefined) {
    total = count(limits.quota.identify);
    if (total === null) return { ok: false, reason: 'bad_total' };
  }
  if (total === null) return { ok: false, reason: 'no_total' };
  if (total === 0) return { ok: false, reason: 'bad_total' };

  let remaining: number;
  if (entry.remaining !== undefined) {
    const r = count(entry.remaining);
    if (r === null) return { ok: false, reason: 'bad_remaining' };
    remaining = r;
  } else {
    remaining = Math.max(0, total - used);
  }
  if (remaining > total) return { ok: false, reason: 'inconsistent' };
  return { ok: true, day, used, quota: total, remaining };
}

/** JSON type of a value: null, array, object, string, boolean, integer or number. */
function jsonType(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

const SHAPE_MAX_KEYS = 20;
const SHAPE_KEY_RE = /^[A-Za-z0-9_.-]{1,40}$/;
/**
 * Names that look like data rather than a field name (a date, a number, a
 * key or token) are dropped too: a map keyed by data would otherwise put
 * that data in function_errors.
 */
const DATA_LIKE_KEY_RE = /\d{4}-\d{2}-\d{2}|^\d+$|^[A-Za-z0-9_-]{24,}$/;
const safeKey = (k: string) => SHAPE_KEY_RE.test(k) && !DATA_LIKE_KEY_RE.test(k);

/** Key name -> JSON type, at most SHAPE_MAX_KEYS keys of a safe shape. */
function keyTypes(o: unknown): { keys: Record<string, string>; dropped: number } | null {
  if (!isObj(o)) return null;
  const keys: Record<string, string> = {};
  let dropped = 0;
  for (const [k, v] of Object.entries(o)) {
    if (Object.keys(keys).length < SHAPE_MAX_KEYS && safeKey(k)) keys[k] = jsonType(v);
    else dropped++;
  }
  return { keys, dropped };
}

export interface QuotaShape {
  top_type: string;
  top_keys?: Record<string, string>;
  quota_type?: string;
  quota_keys?: Record<string, string>;
  identify_type?: string;
  identify_keys?: Record<string, string>;
  keys_dropped: number;
  day_present: boolean;
  day_is_iso_date: boolean;
  day_offset_days?: number;
}

/**
 * Pure: the shape of a quota answer, for diagnosing an unparsed one without
 * storing anything PlantNet sent. Key names (a bounded set of safe names,
 * none that looks like data) and JSON types only, plus booleans and a day offset for `day`: never a
 * value from the body.
 */
export function describeQuotaShape(body: unknown, today: string): QuotaShape {
  const shape: QuotaShape = { top_type: jsonType(body), keys_dropped: 0, day_present: false, day_is_iso_date: false };
  const top = keyTypes(body);
  if (!top || !isObj(body)) return shape;
  shape.top_keys = top.keys;
  shape.keys_dropped += top.dropped;
  if ('quota' in body) {
    shape.quota_type = jsonType(body.quota);
    const q = keyTypes(body.quota);
    if (q && isObj(body.quota)) {
      shape.quota_keys = q.keys;
      shape.keys_dropped += q.dropped;
      if ('identify' in body.quota) {
        shape.identify_type = jsonType(body.quota.identify);
        const id = keyTypes(body.quota.identify);
        if (id) {
          shape.identify_keys = id.keys;
          shape.keys_dropped += id.dropped;
        }
      }
    }
  }
  shape.day_present = 'day' in body;
  const day = typeof body.day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.day) : null;
  if (day) {
    const t = Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]));
    const real = new Date(t).toISOString().slice(0, 10) === body.day;
    const ref = Date.parse(`${today}T00:00:00Z`);
    shape.day_is_iso_date = real;
    if (real && Number.isFinite(ref)) shape.day_offset_days = Math.round((t - ref) / 86_400_000);
  }
  return shape;
}

type Fetched = { ok: true; body: unknown } | { ok: false; status: number | null };

/**
 * GET a PlantNet quota route. Never throws and never surfaces an error
 * message: Deno's fetch errors include the request URL, and the URL
 * carries the key. A failure is reduced to its HTTP status (null when no
 * response arrived or the body was not JSON).
 */
async function getPlantNet(path: string, apiKey: string): Promise<Fetched> {
  let res: Response;
  try {
    res = await fetch(`${PLANTNET}${path}?api-key=${encodeURIComponent(apiKey)}`, {
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, status: null };
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    return { ok: false, status: res.status };
  }
  try {
    return { ok: true, body: await res.json() };
  } catch {
    return { ok: false, status: res.status };
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

async function postWebhook(url: string, message: string): Promise<void> {
  // Slack and Discord both accept `{ "text": "…" }` / `{ "content": "…" }`.
  // We send both keys so the same secret works regardless.
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: message, content: message }),
  });
}

// deno-lint-ignore no-explicit-any
type Db = SupabaseClient<any, "public", any>;

/**
 * This function's newest function_errors row with `code` since `sinceIso`
 * whose context matches every `match` entry, or null. A failed read is
 * null: better a repeated row than a missing one.
 */
async function findRecorded(
  db: Db,
  code: string,
  sinceIso: string,
  match: Record<string, string> = {},
  unacknowledgedOnly = false,
): Promise<Record<string, unknown> | null> {
  let q = db.from('function_errors')
    .select('context')
    .eq('function_name', FN)
    .eq('code', code)
    .gte('created_at', sinceIso);
  if (unacknowledgedOnly) q = q.is('acknowledged_at', null);
  for (const [k, v] of Object.entries(match)) q = q.eq(`context->>${k}`, v);
  const { data, error } = await q.order('created_at', { ascending: false }).limit(1);
  if (error || !Array.isArray(data) || data.length === 0) return null;
  const ctx = (data[0] as { context?: unknown }).context;
  return isObj(ctx) ? ctx : {};
}

/**
 * Failure rows once per UTC day per code and `match` (status class and
 * route, or reason): hourly runs would otherwise write up to 24 identical
 * rows during one outage. A different failure, or the same one after the
 * operator acknowledged it, is written again.
 */
async function recordFailureOncePerDay(
  db: Db,
  code: string,
  today: string,
  context: Record<string, unknown>,
  match: Record<string, string> = {},
): Promise<void> {
  if (await findRecorded(db, code, `${today}T00:00:00Z`, match, true)) return;
  await recordFunctionError(FN, code, { severity: 'error', context: { ...context, ...match } });
}

/** A string for status, matchable in SQL (a JSON null never equals anything). */
const statusClass = (status: number | null) => (status === null ? 'no_response' : `http_${status}`);

export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const apiKey = Deno.env.get('PLANTNET_API_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  // 503, not 200: without the key nothing is monitored, and the ops
  // heartbeat only sees a non-2xx answer (no function_errors row is written).
  if (!apiKey) {
    return json({ error: 'no_plantnet_key', skipped: true }, 503);
  }

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const today = new Date().toISOString().slice(0, 10);

  const daily = await getPlantNet('/v2/quota/daily', apiKey);
  if (!daily.ok) {
    await recordFailureOncePerDay(db, 'plantnet_usage_failed', today, { status: daily.status },
      { route: 'daily', status_class: statusClass(daily.status) });
    return json({ error: 'plantnet_usage_failed', status: daily.status });
  }

  let parsed = parseQuota(daily.body, undefined, today);
  let limits: unknown;
  if (!parsed.ok && parsed.reason === 'no_total') {
    const q = await getPlantNet('/v2/quota', apiKey);
    if (!q.ok) {
      await recordFailureOncePerDay(db, 'plantnet_usage_failed', today, { status: q.status },
        { route: 'quota', status_class: statusClass(q.status) });
      return json({ error: 'plantnet_usage_failed', status: q.status });
    }
    limits = q.body;
    parsed = parseQuota(daily.body, limits, today);
  }
  if (!parsed.ok) {
    // Nothing is written to api_usage: a row of zeros would read as "no use".
    // The shape (key names, types, day offset) says why without keeping
    // anything PlantNet sent; parseQuota's verdict is unchanged.
    const context: Record<string, unknown> = { reason: parsed.reason, shape: describeQuotaShape(daily.body, today) };
    if (limits !== undefined) context.limits_shape = describeQuotaShape(limits, today);
    await recordFailureOncePerDay(db, 'plantnet_usage_unparsed', today, context, { reason: parsed.reason });
    return json({ error: 'plantnet_usage_unparsed', reason: parsed.reason });
  }

  const { used, quota, remaining } = parsed;
  // PlantNet's own day (see parseQuota); each hourly run overwrites that
  // day's row, so the last run before PlantNet's day turns leaves its
  // near-final count, whatever timezone PlantNet labels days in.
  const day = parsed.day ?? today;
  // One used-% for both alerts (the warn row and the webhook), from the
  // same field isQuotaLow reads, so they can never disagree.
  const percent = (quota - remaining) / quota;

  const current = { quota, remaining };

  const { error } = await db.from('api_usage').upsert(
    {
      date: day,
      provider: 'plantnet',
      used,
      quota,
      remaining,
      raw: limits === undefined ? { daily: daily.body } : { daily: daily.body, quota: limits },
    },
    { onConflict: 'date,provider' },
  );
  if (error) {
    await recordFunctionError(FN, 'api_usage_upsert_failed', {
      severity: 'error',
      context: { provider: 'plantnet' },
      err: error.message,
    });
  }

  // Once per PlantNet day: the warn row records the alert (with the day),
  // and the optional webhook goes out with it.
  const threshold = warnPercent();
  let alerted = false;
  if (isQuotaLow(quota, remaining, threshold)) {
    // Looked back two days: PlantNet's day can start before the UTC one.
    const since = new Date(Date.parse(`${today}T00:00:00Z`) - 2 * 86_400_000).toISOString();
    const prev = await findRecorded(db, 'plantnet_quota_low', since, { day });
    const priorAlert = prev && typeof prev.threshold_percent === 'number' ? { threshold_percent: prev.threshold_percent } : null;
    if (shouldAlert(priorAlert, current, threshold)) {
      alerted = await recordFunctionError(FN, 'plantnet_quota_low', {
        severity: 'warn',
        context: { day, used, quota, remaining, threshold_percent: threshold },
      });
      // Optional, only when the operator set the webhook secret, and only
      // once the warn row (the once-a-day record) is written: otherwise a
      // table that cannot be written would repost every hour.
      const webhook = Deno.env.get('PLANTNET_QUOTA_WEBHOOK_URL');
      if (webhook && alerted) {
        const pct = Math.round(percent * 100);
        await postWebhook(
          webhook,
          `Rastrum: PlantNet daily quota at ${pct}% (${used} / ${quota}). Remaining: ${remaining}.`,
        ).catch(() => { /* swallow webhook errors — alerts are best-effort */ });
      }
    }
  }

  return json({ provider: 'plantnet', day, used, quota, remaining, percent, alerted, db_error: error ? 'api_usage_upsert_failed' : null });
}

serve(withErrorReporting('plantnet-monitor', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
