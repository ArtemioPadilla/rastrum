/**
 * delete-account — "Delete my account" (docs/runbooks/account-deletion.md).
 *
 * POST { mode: 'delete' | 'anonymous', username } with the person's own
 * session. Only ever acts on the signed-in caller: there is no user id in the
 * request. Refuses unless the session making the request signed in recently
 * (REAUTH_WINDOW_MS, from the token's amr: a sign-in elsewhere does not
 * count) and the typed username is theirs, and is rate-limited per account.
 *
 *  1. delete_account() does the database step in one transaction and queues
 *     the R2 objects and the auth account (account_deletion_queue).
 *  2. The queue for this deletion is drained here; whatever fails is retried
 *     by account-deletion-drain until the queue is empty. The answer does not
 *     wait on that: the account is gone from the database either way.
 *  3. A retry after step 1 (the profile row is gone) drains what is left,
 *     without asking again: nothing more can be deleted by it.
 *
 * Never logs the person's id, name or email: codes and counts only.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { drainQueue, liveDrainOps, type DrainOps } from '../_shared/account-deletion.ts';
import { resolveR2Endpoint } from '../_shared/r2-endpoint.ts';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

/** How recent the session's sign-in must be. */
export const REAUTH_WINDOW_MS = 10 * 60_000;
/** How long the request drains before leaving the rest to the cron. */
const DRAIN_BUDGET_MS = 20_000;
/** Rate limit: a handful of tries, then one every two minutes. */
const RL_CAPACITY = 5;
const RL_REFILL_PER_SECOND = 1 / 120;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, 'content-type': 'application/json' } });
}

/**
 * When the session that holds `jwt` signed in, in ms: the latest `amr`
 * timestamp (kept across token refreshes). The token has already been
 * checked by getUser. Null when it carries none.
 */
export function sessionSignedInAt(jwt: string): number | null {
  const part = jwt.split('.')[1];
  if (!part) return null;
  try {
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))) as { amr?: unknown };
    if (!Array.isArray(claims.amr)) return null;
    const times = claims.amr
      .map((e) => (e && typeof e === 'object' ? (e as { timestamp?: unknown }).timestamp : undefined))
      .filter((t): t is number => typeof t === 'number' && Number.isFinite(t));
    return times.length > 0 ? Math.max(...times) * 1000 : null;
  } catch {
    return null;
  }
}

/** Whether a sign-in at `signedInAt` (ms) is recent enough at `now`. */
export function signedInRecently(signedInAt: number | null, now = Date.now()): boolean {
  if (signedInAt === null || !Number.isFinite(signedInAt)) return false;
  return now - signedInAt >= -60_000 && now - signedInAt <= REAUTH_WINDOW_MS;
}

/** Built per request so tests can stand in for R2 and auth. */
export let makeDrainOps: (db: SupabaseClient) => DrainOps | null = (db) => {
  const endpoint = resolveR2Endpoint((k) => Deno.env.get(k));
  const accessKeyId = Deno.env.get('R2_ACCESS_KEY_ID');
  const secretAccessKey = Deno.env.get('R2_SECRET_ACCESS_KEY');
  const bucket = Deno.env.get('R2_BUCKET_NAME');
  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) return null;
  return liveDrainOps(db, { endpoint, accessKeyId, secretAccessKey, bucket });
};
export function setDrainOpsForTests(f: typeof makeDrainOps): void { makeDrainOps = f; }

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return json(405, { error: 'method_not_allowed' });

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return json(500, { error: 'not_configured' });

  const auth = req.headers.get('authorization') ?? '';
  const jwt = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!jwt) return json(401, { error: 'unauthorized' });

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: who, error: whoErr } = await db.auth.getUser(jwt);
  const user = who?.user;
  if (whoErr || !user) return json(401, { error: 'unauthorized' });

  const { data: rl, error: rlErr } = await db.rpc('consume_rate_limit_token', {
    p_actor_id: user.id, p_cost: 1, p_capacity: RL_CAPACITY, p_refill_per_second: RL_REFILL_PER_SECOND,
  });
  if (rlErr) return json(503, { error: 'rate_limit_unavailable' });
  const bucket = (Array.isArray(rl) ? rl[0] : rl) as { allowed?: boolean; retry_after_seconds?: number } | null;
  if (bucket && bucket.allowed === false) {
    return json(429, { error: 'rate_limited', retry_after_seconds: bucket.retry_after_seconds ?? 120 });
  }

  const body = await req.json().catch(() => null) as { mode?: unknown; username?: unknown } | null;
  const mode = body?.mode;
  const username = body?.username;
  if (mode !== 'delete' && mode !== 'anonymous') return json(400, { error: 'invalid_mode' });
  if (typeof username !== 'string' || username.length === 0 || username.length > 64) {
    return json(400, { error: 'username_required' });
  }

  const { data: profile, error: profileErr } = await db.from('users').select('username').eq('id', user.id).maybeSingle();
  if (profileErr) return json(500, { error: 'profile_read_failed' });

  let batch: string | null = null;
  if (profile) {
    if (!signedInRecently(sessionSignedInAt(jwt))) return json(401, { error: 'reauth_required' });
    const mine = (profile as { username: string | null }).username;
    // Without a username there is nothing to type: the person sets one first.
    if (!mine) return json(409, { error: 'username_missing' });
    if (mine !== username) return json(400, { error: 'username_mismatch' });
    const { data: res, error: delErr } = await db.rpc('delete_account', { p_user_id: user.id, p_mode: mode });
    if (delErr) {
      if (delErr.message === 'last_admin') {
        return json(409, {
          error: 'last_admin',
          hint: 'You are the only admin without an expiry date. Give another person the admin role without one (Console → Roles) first.',
        });
      }
      return json(500, { error: 'delete_failed' });
    }
    batch = ((res ?? {}) as { batch?: string }).batch ?? null;
  } else {
    // A previous call did the database step: finish what is left.
    const { data: left, error: leftErr } = await db.from('account_deletion_queue')
      .select('batch').eq('kind', 'auth_user').eq('value', user.id).limit(1).maybeSingle();
    if (leftErr) return json(500, { error: 'queue_read_failed' });
    batch = (left as { batch?: string } | null)?.batch ?? null;
    // No profile and nothing queued: this is not a deletion in progress.
    if (!batch) return json(404, { error: 'nothing_to_delete' });
  }

  let pending = false;
  if (batch) {
    const ops = makeDrainOps(db);
    if (!ops) {
      pending = true;
    } else {
      // A short drain now; account-deletion-drain finishes the rest, so the
      // answer never waits on a large number of photos.
      const r = await drainQueue(db, ops, { batch, limit: 200, deadline: Date.now() + DRAIN_BUDGET_MS });
      pending = Boolean(r.read_failed) || r.failed > 0 || r.waiting > 0 || Boolean(r.more);
    }
  }
  console.log(`[delete-account] mode=${mode} pending=${pending}`);
  return json(200, { status: 'deleted', mode, pending });
}

Deno.serve(withErrorReporting('delete-account', handler));
