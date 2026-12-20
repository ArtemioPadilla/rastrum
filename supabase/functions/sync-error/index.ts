/**
 * /functions/v1/sync-error — receive a single beacon when a client-side
 * sync attempt fails. Lets us catch the next "every upload silently
 * failing" regression in minutes instead of waiting for a user to
 * notice. See docs/runbooks/post-launch-improvements.md (#2).
 *
 * Body (strict; unknown keys are rejected):
 *   { user_id: uuid|null, error_message: string(1..500),
 *     blob_count?: int 0..10000, sync_attempts?: int 1..1000,
 *     app_version?: string(<=64, [A-Za-z0-9._+-]) | null }
 *
 * Storage: upserts public.sync_failures (admin-read). Idempotent on
 * (user_id, error_hash, day); a repeat bumps hit_count.
 *
 * Auth: anonymous by design. The client posts with navigator.sendBeacon,
 * which cannot send an Authorization header, so this function is deployed
 * --no-verify-jwt (deploy-functions.yml, OTHER_NO_JWT). Because anyone can
 * reach it, it:
 *   - caps the body at MAX_BODY_BYTES (413),
 *   - validates the schema strictly (400) and never echoes the payload,
 *   - rate-limits per caller (429) through public.anon_rate_limit. The
 *     row holds an HMAC of the IP (keyed with the service-role key), never
 *     the IP itself, and the existing 6-hourly cron deletes rows older
 *     than 2 hours. The user-agent is not read or stored.
 *   - answers CORS only for rastrum.org and the local dev/preview ports.
 * user_id cannot be verified without a JWT: it is a hint for grouping, and
 * an id that is not a real user is stored as NULL (FK) instead of failing.
 */
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { checkAnonRateLimit } from '../_shared/anon-rate-limit.ts';

export const MAX_BODY_BYTES = 8 * 1024;
export const RATE_LIMIT = 30;
export const RATE_WINDOW_SEC = 60 * 60;

const ALLOWED_ORIGINS = [
  'https://rastrum.org',
  'http://localhost:4321', // astro dev
  'http://localhost:4329', // astro preview (e2e)
];

function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    // sendBeacon always sends credentials mode "include"; a preflight for it
    // needs this. No cookie is read here.
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'content-type, x-client-info, x-rastrum-build',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

export interface SyncErrorBody {
  user_id: string | null;
  error_message: string;
  blob_count: number;
  sync_attempts: number;
  app_version: string | null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const KEYS = new Set(['user_id', 'error_message', 'blob_count', 'sync_attempts', 'app_version']);

function isInt(v: unknown, min: number, max: number): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
}

/** Pure: the validated body, or a stable error code. */
export function parseSyncErrorBody(raw: unknown): { ok: true; body: SyncErrorBody } | { ok: false; error: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'invalid_body' };
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!KEYS.has(k)) return { ok: false, error: 'unknown_field' };
  if (typeof o.error_message !== 'string' || o.error_message.length === 0 || o.error_message.length > 500) {
    return { ok: false, error: 'invalid_error_message' };
  }
  if (o.user_id !== undefined && o.user_id !== null && !(typeof o.user_id === 'string' && UUID_RE.test(o.user_id))) {
    return { ok: false, error: 'invalid_user_id' };
  }
  if (o.blob_count !== undefined && !isInt(o.blob_count, 0, 10_000)) return { ok: false, error: 'invalid_blob_count' };
  if (o.sync_attempts !== undefined && !isInt(o.sync_attempts, 1, 1_000)) return { ok: false, error: 'invalid_sync_attempts' };
  if (o.app_version !== undefined && o.app_version !== null && !(typeof o.app_version === 'string' && VERSION_RE.test(o.app_version))) {
    return { ok: false, error: 'invalid_app_version' };
  }
  return {
    ok: true,
    body: {
      user_id: (o.user_id as string | null | undefined) ?? null,
      error_message: o.error_message,
      blob_count: (o.blob_count as number | undefined) ?? 0,
      sync_attempts: (o.sync_attempts as number | undefined) ?? 1,
      app_version: (o.app_version as string | null | undefined) ?? null,
    },
  };
}

async function sha256(s: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 16);
}

/** Keyed hash of the caller IP, so the rate-limit table never holds an IP. */
export async function callerKey(ip: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(ip));
  return 'h:' + Array.from(new Uint8Array(sig)).slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function handler(req: Request): Promise<Response> {
  const cors = corsHeaders(req);
  const reply = (body: Record<string, unknown>, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'content-type': 'application/json' } });

  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  if (req.method !== 'POST') return reply({ error: 'method_not_allowed' }, 405);

  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return reply({ error: 'payload_too_large' }, 413);
  // content-length can be absent or wrong (chunked): count the bytes read.
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (bytes.byteLength > MAX_BODY_BYTES) return reply({ error: 'payload_too_large' }, 413);

  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return reply({ error: 'invalid_json' }, 400);
  }
  const parsed = parseSyncErrorBody(raw);
  if (!parsed.ok) return reply({ error: parsed.error }, 400);
  const body = parsed.body;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return reply({ error: 'not_configured' }, 500);
  const supa = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  const ip = req.headers.get('cf-connecting-ip')
    ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    ?? 'unknown';
  const allowed = await checkAnonRateLimit(supa, await callerKey(ip, role), 'sync-error', RATE_LIMIT, RATE_WINDOW_SEC);
  if (!allowed) return reply({ error: 'rate_limited', retry_after_seconds: RATE_WINDOW_SEC }, 429);

  const row = {
    user_id: body.user_id,
    error_hash: await sha256(body.error_message),
    error_message: body.error_message,
    blob_count: body.blob_count,
    sync_attempts: body.sync_attempts,
    app_version: body.app_version,
    failure_day: new Date().toISOString().slice(0, 10),
  };
  let { error } = await supa.from('sync_failures').upsert(row, { onConflict: 'user_id,error_hash,failure_day' });
  if (error && (error as { code?: string }).code === '23503' && row.user_id !== null) {
    // Not a real user (sendBeacon can't prove who it is): keep the report.
    ({ error } = await supa.from('sync_failures').upsert({ ...row, user_id: null }, { onConflict: 'user_id,error_hash,failure_day' }));
  }
  if (error) {
    console.error('[sync-error] insert failed', (error as { code?: string }).code ?? 'unknown');
    return reply({ error: 'insert_failed' }, 500);
  }
  return reply({ ok: true }, 200);
}

serve(withErrorReporting('sync-error', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
