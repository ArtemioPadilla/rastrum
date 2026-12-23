/**
 * /functions/v1/delete-observation — atomic delete across Supabase
 * (observation row + cascaded children) AND Cloudflare R2 (photo
 * blobs + the OG card).
 *
 * Why an Edge Function and not a client-side DELETE:
 *   - R2 access keys are server-side only.
 *   - Atomic from the user's perspective: we own the deletion of
 *     both halves; if either fails the user sees a single error
 *     and nothing partial is left in front of them.
 *   - Listing the media_files keys requires a query the client
 *     would do anyway, so doing it server-side saves a round-trip.
 *
 * Auth: requires a Supabase JWT (Authorization: Bearer …). The
 * function validates the JWT, looks up the observation, refuses
 * unless the caller is the observer.
 *
 * Body: { observation_id: uuid }
 *
 * Env (set via `supabase secrets set`):
 *   R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY / R2_BUCKET_NAME
 *   R2_ENDPOINT_URL   (or CF_ACCOUNT_ID — derived)
 *   SUPABASE_URL / SUPABASE_ANON_KEY (JWT validation)
 *   SUPABASE_SERVICE_ROLE_KEY (bypass RLS for the DELETE — we do
 *                              the ownership check ourselves above)
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { r2Client } from '../_shared/r2-client.ts';
import {
  KeyCheckError, likeContains, mediaHosts, observationDeleteKeys, OTHER_REFERENCES,
} from '../_shared/r2-media-keys.ts';

/** Time budget for the media ownership and reference checks together. */
const REFERENCE_BUDGET_MS = 5000;

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-rastrum-build',
  'Access-Control-Max-Age': '86400',
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'content-type': 'application/json' },
  });
}
function textResponse(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { ...CORS_HEADERS, 'content-type': 'text/plain' },
  });
}

type FolderClient = Pick<ReturnType<typeof createClient>, 'from' | 'rpc'>;

/**
 * Whether observations/<id>/ is not the caller's to empty: <id> is some
 * user's id, or someone else's media rows point into it (a deleted
 * account's kept photos stay under its old id, which an observation id can
 * be made to equal). Throws when either answer is missing.
 */
export async function folderIsSomeoneElses(db: FolderClient, id: string, callerId: string): Promise<boolean> {
  const { data, error } = await db.from('users').select('id').eq('id', id).maybeSingle();
  if (error) throw new Error('users lookup failed');
  if (data) return true;
  const { data: inUse, error: useErr } = await db.rpc('media_folder_used_by_others', { p_folder: id, p_user: callerId });
  if (useErr || typeof inUse !== 'boolean') throw new Error('folder lookup failed');
  return inUse;
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') return textResponse('Method not allowed', 405);

  const env = (k: string) => Deno.env.get(k);
  const r2Endpoint = env('R2_ENDPOINT_URL')
    ?? (env('CF_ACCOUNT_ID') ? `https://${env('CF_ACCOUNT_ID')}.r2.cloudflarestorage.com` : null);
  if (!r2Endpoint) return textResponse('Function not configured: R2_ENDPOINT_URL or CF_ACCOUNT_ID', 500);
  for (const k of ['R2_ACCESS_KEY_ID','R2_SECRET_ACCESS_KEY','R2_BUCKET_NAME','SUPABASE_URL','SUPABASE_ANON_KEY','SUPABASE_SERVICE_ROLE_KEY']) {
    if (!env(k)) return textResponse(`Function not configured: ${k}`, 500);
  }

  // Authenticate the caller.
  const auth = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!auth) return textResponse('Missing Authorization header', 401);
  const supaUser = createClient(env('SUPABASE_URL')!, env('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: `Bearer ${auth}` } },
  });
  const { data: { user }, error: userErr } = await supaUser.auth.getUser();
  if (userErr || !user) return textResponse('Invalid token', 401);

  let body: { observation_id?: string };
  try { body = await req.json(); } catch { return textResponse('Invalid JSON', 400); }
  const obsId = body?.observation_id;
  if (!obsId || typeof obsId !== 'string') return textResponse('Missing observation_id', 400);

  // Ownership check + media key lookup. We use the user's JWT so RLS
  // gates the read — a non-owner can't even probe whether an obs id
  // exists via this function.
  const { data: obs, error: obsErr } = await supaUser
    .from('observations')
    .select('id, observer_id')
    .eq('id', obsId)
    .maybeSingle();
  if (obsErr) return textResponse('Lookup failed: ' + obsErr.message, 500);
  if (!obs) return textResponse('Observation not found', 404);
  if (obs.observer_id !== user.id) return textResponse('Not the observer', 403);

  // List the media keys to delete. media_files.url is client-written, so
  // only keys on our media host inside this observation's or this
  // observer's own folder are removed; anything else is skipped and counted.
  const { data: media, error: mediaErr } = await supaUser
    .from('media_files')
    .select('url, thumbnail_url')
    .eq('observation_id', obsId);
  if (mediaErr) return textResponse('Media list failed: ' + mediaErr.message, 500);
  const supaAdmin = createClient(env('SUPABASE_URL')!, env('SUPABASE_SERVICE_ROLE_KEY')!);
  // The media checks have a 5 s budget together (the R2 call below has 8 s
  // and the client gives up at 15 s); see observationDeleteKeys() for what
  // happens when a check fails.
  let planned: Awaited<ReturnType<typeof observationDeleteKeys>>;
  try {
    planned = await observationDeleteKeys(
      (media ?? []) as Array<{ url: string | null; thumbnail_url: string | null }>,
      { observation_id: obsId, observer_id: user.id },
      mediaHosts(env('R2_PUBLIC_URL'), true),
      {
        isUserId: (id) => folderIsSomeoneElses(supaAdmin, id, user.id),
        isKeyUsedElsewhere: async (spellings) => {
          const count = async (table: string, column: string, pattern: string): Promise<number> => {
            let q;
            if (table === 'media_files') {
              q = supaAdmin.from('media_files')
                .select('id, observations!inner(observer_id)', { count: 'exact', head: true })
                .eq('observations.observer_id', user.id)
                .neq('observation_id', obsId)
                .like(column, pattern);
            } else {
              // Admin-set columns (featured photos, logos, badge art) and the
              // observer's own avatar keep an object. Rows other users control
              // (their media rows, their avatars) do not: they cannot stop
              // someone's delete.
              q = supaAdmin.from(table).select(column, { count: 'exact', head: true }).like(column, pattern);
              // users rows are user-controlled: only the observer's own avatar counts.
              if (table === 'users') q = q.eq('id', user.id);
            }
            const { count: n, error } = await q;
            if (error || typeof n !== 'number') throw new Error('reference lookup failed');
            return n;
          };
          const lookups: Array<Promise<number>> = [];
          for (const sp of spellings) {
            const pattern = likeContains(sp);
            lookups.push(count('media_files', 'url', pattern), count('media_files', 'thumbnail_url', pattern));
            for (const { table, column } of OTHER_REFERENCES) lookups.push(count(table, column, pattern));
          }
          return (await Promise.all(lookups)).some((n) => n > 0);
        },
      },
      REFERENCE_BUDGET_MS,
    );
  } catch (err) {
    // Nothing has been deleted: the client can retry.
    if (err instanceof KeyCheckError) {
      return jsonResponse({ ok: false, stage: 'media_check', error: 'Media check failed; try again' }, 503);
    }
    throw err;
  }
  if (planned.reference_check === 'skipped') console.warn(`[delete-observation] reference check did not finish; ${planned.deferred} key(s) left for gc`);
  const r2Keys = planned.keys;
  const r2Skipped = planned.skipped;
  if (r2Skipped > 0) console.warn(`[delete-observation] skipped ${r2Skipped} media key(s) not owned by the observation`);
  // OG card lives at og/<obs-id>.png — always attempt to remove it.
  r2Keys.push(`og/${obsId}.png`);

  // Delete from R2. DeleteObjectsCommand handles up to 1000 keys per
  // call; way more than any observation will have.
  const r2 = r2Client(r2Endpoint, {
    accessKeyId: env('R2_ACCESS_KEY_ID')!,
    secretAccessKey: env('R2_SECRET_ACCESS_KEY')!,
  });
  let r2Deleted = 0;
  let r2Errors: Array<{ Key?: string; Code?: string; Message?: string }> = [];
  let r2Deferred = false;
  if (r2Keys.length > 0) {
    // The esm.sh @aws-sdk/client-s3 client can *hang* (not throw) inside
    // the Deno edge runtime if R2 is slow/unreachable. A bare try/catch
    // does not catch a hang, so an unbounded `r2.send` stalls the whole
    // function and the DB soft-delete below never runs (observed in prod
    // — issue #1098). Bound it with an AbortController so a hang aborts
    // and we still proceed: leaving orphan blobs is acceptable here
    // (gc-orphan-media is the v1.1 sweep, per the obs-detail runbook),
    // whereas leaving the metadata row is worse.
    const r2Ac = new AbortController();
    const r2Timer = setTimeout(() => r2Ac.abort(), 8000);
    try {
      const out = await r2.send(new DeleteObjectsCommand({
        Bucket: env('R2_BUCKET_NAME')!,
        Delete: { Objects: r2Keys.map(Key => ({ Key })), Quiet: false },
      }), { abortSignal: r2Ac.signal });
      r2Deleted = (out.Deleted ?? []).length;
      r2Errors  = (out.Errors  ?? []) as typeof r2Errors;
    } catch (err) {
      // R2 deletion failure/timeout is non-fatal for the DB delete — we
      // surface the error in the response body so the caller knows
      // the orphan situation, but we still proceed with the DB
      // delete because leaving the metadata row + R2 blobs is worse
      // than just leaving the R2 blobs.
      console.warn('[delete-observation] R2 delete failed or timed out', err);
      r2Deferred = true;
      r2Errors = [{ Code: 'r2_request_failed', Message: err instanceof Error ? err.message : String(err) }];
    } finally {
      clearTimeout(r2Timer);
    }
  }

  // Delete the observation row using the SERVICE ROLE key. We've
  // already verified ownership above; this bypasses RLS so we're
  // guaranteed the cascade actually happens (the ON DELETE CASCADE
  // FKs on identifications + media_files do the rest).
  const { error: delErr } = await supaAdmin
    .from('observations')
    .delete()
    .eq('id', obsId)
    .eq('observer_id', user.id);    // double-belt
  if (delErr) {
    return jsonResponse({
      ok: false,
      stage: 'db_delete',
      error: delErr.message,
      r2_deleted: r2Deleted,
      r2_skipped: r2Skipped,
      r2_kept_shared: planned.kept_shared,
      r2_reference_check: planned.reference_check,
      r2_deferred: planned.deferred,
      r2_errors: r2Errors,
    }, 500);
  }

  return jsonResponse({
    ok: true,
    observation_id: obsId,
    r2_deleted: r2Deleted,
    r2_skipped: r2Skipped,
    r2_kept_shared: planned.kept_shared,
    r2_reference_check: planned.reference_check,
    r2_deferred: planned.deferred,
    r2_errors: r2Errors,
    r2_cleanup: r2Deferred || planned.deferred > 0 ? 'deferred' : 'done',
  });
}

serve(withErrorReporting('delete-observation', handler));
