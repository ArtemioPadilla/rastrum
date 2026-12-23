/**
 * account-deletion-drain — cron (X-Cron-Secret). Removes what deleted
 * accounts left in account_deletion_queue (R2 objects, auth accounts) when
 * delete-account could not finish it, until the queue is empty
 * (docs/runbooks/account-deletion.md). Answers 500 and records a
 * function_errors row when something is still failing. Counts only.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import { drainQueue, liveDrainOps, type DrainOps } from '../_shared/account-deletion.ts';
import { resolveR2Endpoint } from '../_shared/r2-endpoint.ts';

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
  const denied = requireCronSecret(req);
  if (denied) return denied;
  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response(JSON.stringify({ error: 'not_configured' }), { status: 500 });
  const db: SupabaseClient = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  const ops = makeDrainOps(db);
  if (!ops) {
    await recordFunctionError('account-deletion-drain', 'r2_not_configured', { severity: 'error' });
    return new Response(JSON.stringify({ error: 'r2_not_configured' }), { status: 500 });
  }
  const r = await drainQueue(db, ops, { limit: 500 });
  const failed = Boolean(r.read_failed) || r.failed > 0 || Boolean(r.note_failed);
  if (failed) {
    await recordFunctionError('account-deletion-drain', 'drain_incomplete', {
      severity: 'error',
      context: { done: r.done, failed: r.failed, gave_up: r.gave_up, read_failed: Boolean(r.read_failed) },
    });
  }
  console.log(`[account-deletion-drain] done=${r.done} failed=${r.failed} objects=${r.objects_deleted}`);
  return new Response(JSON.stringify({ done: r.done, failed: r.failed, objects_deleted: r.objects_deleted }), {
    status: failed ? 500 : 200,
    headers: { 'content-type': 'application/json' },
  });
}

Deno.serve(withErrorReporting('account-deletion-drain', handler));
