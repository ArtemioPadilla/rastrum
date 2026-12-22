/**
 * /functions/v1/plantnet-monitor — daily PlantNet quota probe.
 *
 * Reads PlantNet's GET /v2/quota/daily with the project's API key and
 * upserts a row in `public.api_usage` keyed by (date, provider). Cron runs
 * at 23:55 UTC, just before PlantNet's quota day resets (00:00 UTC).
 *
 * Documented shape (https://my.plantnet.org/doc/api/quota):
 *   { "day": "2025-02-04",
 *     "quota": { "identify": { "count": 3362, "total": 5000, "remaining": 1638 }, … } }
 * Only the `identify` request type is read. When the daily answer carries
 * no `total`, GET /v2/quota ({ "quota": { "identify": 5000, … } }) supplies
 * the granted limit. Until 2026-12 this function called /v2/usage, which
 * never existed (404 on every run).
 *
 * Optional: when PLANTNET_QUOTA_WEBHOOK_URL is set and usage > 80% of the
 * quota, post a single message to the webhook (Slack/Discord compatible
 * payload). The function is gated behind that secret so a forgotten /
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
 *   PLANTNET_QUOTA_WEBHOOK_URL    Slack/Discord webhook for >80% alerts
 *   PLANTNET_QUOTA_WARN_PERCENT   Used-% at which a warn row is written
 *                                 (default 80)
 *
 * Alerts don't depend on the optional webhook (S11). Every outcome other
 * than "healthy" writes one function_errors row:
 *   plantnet_quota_low       warn   used-% at or over the threshold
 *   plantnet_usage_failed    error  non-2xx or network failure; context
 *                                   holds only { status } (null when no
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
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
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

const PLANTNET = 'https://my-api.plantnet.org';

export interface ParsedQuota {
  used: number;
  quota: number;
  remaining: number;
}

export type QuotaOutcome =
  | ({ ok: true } & ParsedQuota)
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

/**
 * Pure: reads the identify entry of a /v2/quota/daily body, with the
 * granted limit from a /v2/quota body when the daily one has no `total`.
 * Only the documented nesting (quota.identify) is accepted: a different
 * shape is reported as unparsed rather than guessed at. When `today`
 * (YYYY-MM-DD, UTC) is given and the body names another `day`, the count
 * belongs to another day and is not stored under this one.
 */
export function parseQuota(daily: unknown, limits?: unknown, today?: string): QuotaOutcome {
  if (!isObj(daily)) return { ok: false, reason: 'not_an_object' };
  if (today !== undefined && typeof daily.day === 'string' && daily.day !== today) {
    return { ok: false, reason: 'wrong_day' };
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
  return { ok: true, used, quota: total, remaining };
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

export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const apiKey = Deno.env.get('PLANTNET_API_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  if (!apiKey) {
    return json({ error: 'no_plantnet_key', skipped: true });
  }

  const daily = await getPlantNet('/v2/quota/daily', apiKey);
  if (!daily.ok) {
    await recordFunctionError(FN, 'plantnet_usage_failed', { severity: 'error', context: { status: daily.status } });
    return json({ error: 'plantnet_usage_failed', status: daily.status });
  }

  const today = new Date().toISOString().slice(0, 10);
  let parsed = parseQuota(daily.body, undefined, today);
  let limits: unknown;
  if (!parsed.ok && parsed.reason === 'no_total') {
    const q = await getPlantNet('/v2/quota', apiKey);
    if (!q.ok) {
      await recordFunctionError(FN, 'plantnet_usage_failed', { severity: 'error', context: { status: q.status, route: 'quota' } });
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
    await recordFunctionError(FN, 'plantnet_usage_unparsed', { severity: 'error', context });
    return json({ error: 'plantnet_usage_unparsed', reason: parsed.reason });
  }

  const { used, quota, remaining } = parsed;
  // One used-% for both alerts (the warn row and the webhook), from the
  // same field isQuotaLow reads, so they can never disagree.
  const percent = (quota - remaining) / quota;

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await db.from('api_usage').upsert(
    {
      date: today,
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

  const threshold = warnPercent();
  if (isQuotaLow(quota, remaining, threshold)) {
    await recordFunctionError(FN, 'plantnet_quota_low', {
      severity: 'warn',
      context: { used, quota, remaining, threshold_percent: threshold },
    });
  }

  // Optional alert path — only fires when the operator opted in by setting
  // the webhook secret. > 80% of quota used == "tell me" threshold.
  const webhook = Deno.env.get('PLANTNET_QUOTA_WEBHOOK_URL');
  if (webhook && percent >= 0.8) {
    const pct = Math.round(percent * 100);
    await postWebhook(
      webhook,
      `Rastrum: PlantNet daily quota at ${pct}% (${used} / ${quota}). Remaining: ${remaining}.`,
    ).catch(() => { /* swallow webhook errors — alerts are best-effort */ });
  }

  return json({ provider: 'plantnet', used, quota, remaining, percent, db_error: error ? 'api_usage_upsert_failed' : null });
}

serve(withErrorReporting('plantnet-monitor', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
