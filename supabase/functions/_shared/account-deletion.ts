/**
 * Draining account_deletion_queue: what is left to remove after
 * delete_account() has done the database step (docs/runbooks/account-deletion.md).
 *
 * Rows are R2 object keys (in the person's own folders, or the share card
 * og/<observation>.png) and the auth account. A row is deleted once
 * its work is done; a failure bumps attempts and records a fixed code, and the
 * row is tried again by the next drain (delete-account right away, then
 * account-deletion-drain on its schedule). Only values of those exact shapes
 * are acted on: anything else is left alone and reported.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { r2Client } from './r2-client.ts';

export interface QueueRow {
  id: number;
  batch: string;
  kind: 'r2_object' | 'storage_object' | 'auth_user';
  value: string;
  attempts: number;
}

export interface DrainOps {
  /** Delete these R2 keys; a missing key is not an error. */
  deleteKeys(keys: string[]): Promise<void>;
  /** Delete these keys from the Supabase Storage 'media' bucket. */
  deleteStorageKeys(keys: string[]): Promise<void>;
  /** Delete the auth account; one already gone is not an error. */
  deleteAuthUser(id: string): Promise<void>;
  /** After the auth account: rows that keep their id without a foreign key
   *  (a rate-limit bucket written by a retry, errors recorded since). */
  forgetActor(id: string): Promise<void>;
}

export interface DrainResult {
  done: number;
  failed: number;
  /** Auth accounts left for later because their batch still has objects. */
  waiting: number;
  /** The read hit its limit: there may be more rows. */
  more?: true;
  objects_deleted: number;
  /** A failure could not be written back to its queue row. */
  note_failed?: true;
  /** Object rows that reached MAX_ATTEMPTS in this drain: left for the operator. */
  gave_up: number;
}

/**
 * An object row that has failed this many times is not tried again (hourly,
 * about a day) and no longer holds back its batch's auth account, so a photo
 * that cannot be removed never keeps the sign-in record. An auth account row
 * is never given up: it is tried, and reported, until it goes.
 */
export const MAX_ATTEMPTS = 24;

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OBJECT_RE = new RegExp(`^(og/${UUID}\\.png|(avatars|observations)/${UUID}/[^\\x00-\\x1f\\x7f]+)$`);
const USER_RE = new RegExp(`^${UUID}$`);

/** Whether a queue row's value has the only shape its kind may take. */
export function validQueueValue(kind: string, value: string): boolean {
  if (kind === 'r2_object' || kind === 'storage_object') return OBJECT_RE.test(value) && !value.includes('..');
  if (kind === 'auth_user') return USER_RE.test(value);
  return false;
}

/** Do one row's work. Throws a short fixed code on failure. */
export async function drainRow(row: QueueRow, ops: DrainOps): Promise<number> {
  if (!validQueueValue(row.kind, row.value)) throw new Error('bad_value');
  if (row.kind === 'auth_user') {
    try { await ops.deleteAuthUser(row.value); } catch { throw new Error('auth_delete_failed'); }
    try { await ops.forgetActor(row.value); } catch { throw new Error('forget_failed'); }
    return 0;
  }
  if (row.kind === 'storage_object') {
    try { await ops.deleteStorageKeys([row.value]); } catch { throw new Error('storage_delete_failed'); }
    return 1;
  }
  try { await ops.deleteKeys([row.value]); } catch { throw new Error('r2_delete_failed'); }
  return 1;
}

/**
 * Drain the queue (one batch, or every batch when `batch` is omitted), at
 * most `limit` rows, least-tried first so rows that keep failing cannot hold
 * back newer ones. An auth account goes only once nothing else of its batch
 * is left in the queue.
 */
export async function drainQueue(
  db: SupabaseClient,
  ops: DrainOps,
  opts: { batch?: string; limit?: number; deadline?: number } = {},
): Promise<DrainResult & { read_failed?: true }> {
  const limit = opts.limit ?? 200;
  let q = db.from('account_deletion_queue')
    .select('id, batch, kind, value, attempts')
    .or(`kind.eq.auth_user,attempts.lt.${MAX_ATTEMPTS}`)
    .order('attempts', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit);
  if (opts.batch) q = q.eq('batch', opts.batch);
  const { data, error } = await q;
  if (error) return { done: 0, failed: 0, waiting: 0, objects_deleted: 0, gave_up: 0, read_failed: true };
  const all = (data ?? []) as QueueRow[];
  const rows = [...all].sort((a, b) => Number(a.kind === 'auth_user') - Number(b.kind === 'auth_user'));

  const result: DrainResult = { done: 0, failed: 0, waiting: 0, objects_deleted: 0, gave_up: 0 };
  if (all.length >= limit) result.more = true;
  for (const row of rows) {
    // Out of time: the rest is left for the next drain.
    if (opts.deadline !== undefined && Date.now() > opts.deadline) { result.more = true; break; }
    if (row.kind === 'auth_user') {
      // Only once nothing else of its batch is left that is still being
      // tried (this read may not have held all of it).
      const { count, error: leftErr } = await db.from('account_deletion_queue')
        .select('id', { count: 'exact', head: true })
        .eq('batch', row.batch)
        .neq('kind', 'auth_user')
        .lt('attempts', MAX_ATTEMPTS);
      if (leftErr) { result.failed++; continue; }
      if ((count ?? 0) > 0) { result.waiting++; continue; }
    }
    try {
      result.objects_deleted += await drainRow(row, ops);
      const { error: delErr } = await db.from('account_deletion_queue').delete().eq('id', row.id);
      if (delErr) throw new Error('queue_delete_failed');
      result.done++;
    } catch (e) {
      result.failed++;
      const code = e instanceof Error && /^[a-z0-9_]+$/.test(e.message) ? e.message : 'failed';
      const { error: noteErr } = await db.from('account_deletion_queue')
        .update({ attempts: row.attempts + 1, last_error: code })
        .eq('id', row.id);
      if (noteErr) result.note_failed = true;
      else if (row.kind !== 'auth_user' && row.attempts + 1 >= MAX_ATTEMPTS) result.gave_up++;
    }
  }
  return result;
}

/** The real R2 and auth operations: the service-role client deletes the auth
 *  account; R2 keys are deleted 1000 at a time. */
export function liveDrainOps(
  db: SupabaseClient,
  r2: { endpoint: string; accessKeyId: string; secretAccessKey: string; bucket: string },
): DrainOps {
  const s3 = r2Client(r2.endpoint, { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey });
  return {
    async deleteKeys(keys) {
      for (let i = 0; i < keys.length; i += 1000) {
        const out = await s3.send(new DeleteObjectsCommand({
          Bucket: r2.bucket,
          Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })), Quiet: true },
        }));
        if ((out.Errors ?? []).length > 0) throw new Error('r2_delete_failed');
      }
    },
    async deleteStorageKeys(keys) {
      const { error } = await db.storage.from('media').remove(keys);
      if (error) throw new Error('storage_delete_failed');
    },
    async deleteAuthUser(id) {
      const { error } = await db.auth.admin.deleteUser(id);
      // Already gone is done.
      if (error && (error as { status?: number }).status !== 404) throw new Error('auth_delete_failed');
    },
    async forgetActor(id) {
      const { error: rlErr } = await db.from('rate_limit_buckets').delete().eq('actor_id', id);
      if (rlErr) throw new Error('forget_failed');
      const { error: feErr } = await db.from('function_errors').update({ actor_id: null }).eq('actor_id', id);
      if (feErr) throw new Error('forget_failed');
    },
  };
}
