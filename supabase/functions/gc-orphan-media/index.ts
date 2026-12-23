/**
 * gc-orphan-media — weekly cron Edge Function (audit 1.6 / S4: deleted
 * photos stayed public on R2).
 *
 * DRY RUN BY DEFAULT. It deletes only when the request body is
 * {"mode":"delete"}; GC_DRY_RUN=true and GC_ORPHAN_MEDIA_DISABLED=true both
 * override that. A dry run computes exactly what a real run would do
 * (including the re-checks) and reports counts.
 *
 * "Delete" is reversible: an object is copied to
 * trash/<yyyy-mm-dd>/<16 random hex>/<original key> and the original is
 * deleted only after the copy is confirmed (a 200 whose body is a
 * CopyObjectResult, not an <Error>). The random segment keeps a quarantined
 * photo off a guessable public URL. Restore: docs/runbooks/gc-orphan-media-trash.md.
 * Only observations/ and avatars/ can be quarantined and only trash/ can be
 * purged; nothing else in the bucket is listed or deleted.
 *
 * Phase 1 — soft-deleted media: media_files rows with deleted_at at least
 *   SOFT_DELETE_MIN_DAYS (7) ago. A url / thumbnail_url object is deleted
 *   only if it is on the R2 public host (or a bare key) and its key is
 *   under that row's own observation or observer
 *   (observations/<observation_id|observer_id>/…); photo URLs can be set by
 *   users, so anything else ("foreign") is never touched in R2. Observation
 *   ids are chosen by clients, so an observation folder whose id is another
 *   user's id is foreign too. Right before deleting, the row must still be
 *   soft-deleted past the cutoff (a restore wins), and a key any other row
 *   references, in any state, is kept: it belongs to that row. The
 *   soft-deleted row is then hard-deleted (still filtered on deleted_at).
 * Phase 2 — orphan blobs: R2 objects under observations/ and avatars/ that
 *   no row references at all (media_files url / thumbnail_url in any state,
 *   users.avatar_url, featured_observers.custom_photo_url,
 *   institutions.logo_url, badges.art_url) and are at least
 *   ORPHAN_MIN_DAYS (30; GC_ORPHAN_MIN_AGE_DAYS, never below 7) old: the
 *   PWA uploads blobs before it writes their rows, so a device offline for
 *   days must not lose its photos. The reference set is read page by page;
 *   any read error aborts the phase (fail closed). Each candidate is
 *   re-checked right before deletion.
 *   An orphan under observations/<folder>/ is kept until
 *   PENDING_SYNC_MIN_DAYS (180) unless the folder is an observation with
 *   at least one media_files row, or a user id (the API/CLI layout):
 *   otherwise its rows may still be waiting in a device's outbox. At most
 *   MAX_ORPHAN_CHECKS (1000) candidates are examined per run.
 *   A copy whose source is already missing (404 NoSuchKey) counts as
 *   already_gone, so its row can still be hard-deleted.
 * Phase 3 — trash/ objects at least TRASH_RETENTION_DAYS (30) old are
 *   deleted for good, with their own budget of the same size. The age is
 *   the later of the move date in the key and LastModified.
 * Objects with no LastModified or Size from R2 are kept (unknown_age /
 *   unknown_size), never treated as 1970.
 * At most MAX_DELETES objects are moved per run (phases 1 and 2) and as
 *   many purged (phase 3): 50 by default in delete mode, 500 in a dry run,
 *   GC_MAX_DELETES 1..500.
 *
 * Output is counts and byte totals only (response, gc_orphan_media_log,
 * function_errors): never object keys or URLs.
 *
 * Deployed --no-verify-jwt (cron-only); gated by X-Cron-Secret.
 * Env: R2_ACCOUNT_ID (or CF_ACCOUNT_ID), R2_ACCESS_KEY_ID,
 * R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME, SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY. Optional: GC_ORPHAN_MEDIA_DISABLED,
 * GC_DRY_RUN, GC_MAX_DELETES (1..500), GC_ORPHAN_MIN_AGE_DAYS (>= 7).
 */

import { FORMER_MEMBER_ID } from '../_shared/former-member.ts';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { resolveR2Endpoint } from '../_shared/r2-endpoint.ts';

export { resolveR2Endpoint };
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import {
  fetchAllPages, keysFromUrl, likeContains, OTHER_REFERENCES, ownedKey, r2KeyFromUrl, R2_PUBLIC_HOSTS, type OwnedKey,
} from '../_shared/r2-media-keys.ts';

export { fetchAllPages, keysFromUrl, ownedKey, r2KeyFromUrl, R2_PUBLIC_HOSTS, type OwnedKey };

// ── Constants ─────────────────────────────────────────────────────────────────

export const SOFT_DELETE_MIN_DAYS = 7;
export const ORPHAN_MIN_DAYS = 30;
export const MAX_DELETES = 500;
/** Delete-mode default for the first weeks; GC_MAX_DELETES can change it (≤ 500). */
export const DELETE_MODE_DEFAULT_MAX = 50;
/** Quarantined objects are purged for good after this many days in trash/. */
export const TRASH_RETENTION_DAYS = 30;
/** The PWA uploads blobs first, then upserts the observation, then all of
 *  its media_files rows in one call. An orphan under observations/<folder>/
 *  whose folder is not an observation with at least one media row may still
 *  be waiting in a device's outbox: keep it this long. */
export const PENDING_SYNC_MIN_DAYS = 180;
/** Phase 2 examines at most this many candidates per run (each costs DB
 *  queries), so a large backlog of kept objects cannot run past the timeout. */
export const MAX_ORPHAN_CHECKS = 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PREFIXES = ['observations/', 'avatars/'] as const;
export * from '../_shared/r2-objects.ts';
import {
  listR2Objects, purgeR2Object, quarantineR2Object, R2Error, TRASH_PREFIX, type R2Config, type R2Object,
} from '../_shared/r2-objects.ts';

// ── Helpers ───────────────────────────────────────────────────────────────────


// ── Pure planning ─────────────────────────────────────────────────────────────

export type GcMode = 'disabled' | 'dry_run' | 'delete';

/** Deletes only on an explicit {"mode":"delete"}; env switches win. */
export function resolveMode(env: { disabled?: string; dryRun?: string }, body: unknown): GcMode {
  if (env.disabled === 'true') return 'disabled';
  if (env.dryRun === 'true') return 'dry_run';
  const wants = typeof body === 'object' && body !== null && (body as { mode?: unknown }).mode === 'delete';
  return wants ? 'delete' : 'dry_run';
}

export function resolveOrphanMinDays(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isInteger(n) && n >= SOFT_DELETE_MIN_DAYS ? n : ORPHAN_MIN_DAYS;
}

export function resolveMaxDeletes(raw: string | undefined, mode: 'dry_run' | 'delete' = 'dry_run'): number {
  const n = Number(raw);
  if (Number.isInteger(n) && n >= 1 && n <= MAX_DELETES) return n;
  return mode === 'delete' ? DELETE_MODE_DEFAULT_MAX : MAX_DELETES;
}

export interface SoftDeletedRow {
  id: string;
  url: string | null;
  thumbnail_url: string | null;
  file_size_bytes: number | null;
  deleted_at: string;
  observation_id: string | null;
  observer_id: string | null;
}

export function cutoffFor(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}


/** Rows soft-deleted at least SOFT_DELETE_MIN_DAYS ago, with the keys they
 *  own (deletable) and how many of their URLs were foreign (never touched). */
export function eligibleSoftDeleted(rows: SoftDeletedRow[], now: Date): Array<{ row: SoftDeletedRow; keys: OwnedKey[]; foreign: number }> {
  const cutoff = cutoffFor(now, SOFT_DELETE_MIN_DAYS).getTime();
  const out: Array<{ row: SoftDeletedRow; keys: OwnedKey[]; foreign: number }> = [];
  for (const row of rows) {
    const at = Date.parse(row.deleted_at);
    if (!Number.isFinite(at) || at > cutoff) continue;
    const keys = new Map<string, OwnedKey>();
    let foreign = 0;
    for (const u of [row.url, row.thumbnail_url]) {
      if (!u) continue;
      const k = ownedKey(u, row);
      if (k) keys.set(k.key, k); else foreign++;
    }
    out.push({ row, keys: [...keys.values()], foreign });
  }
  return out;
}

/** Objects no row references and old enough to delete. */
export function orphanCandidates(objects: R2Object[], referenced: Set<string>, now: Date, minDays = ORPHAN_MIN_DAYS): {
  candidates: R2Object[]; tooNew: number; referenced: number; unknownAge: number; unknownSize: number;
} {
  const cutoff = cutoffFor(now, minDays).getTime();
  let tooNew = 0;
  let ref = 0;
  let unknownAge = 0;
  let unknownSize = 0;
  const candidates: R2Object[] = [];
  for (const o of objects) {
    if (referenced.has(o.key)) { ref++; continue; }
    // No date or size from R2: never guess (a missing date is not 1970).
    if (!o.lastModified || !Number.isFinite(o.lastModified.getTime())) { unknownAge++; continue; }
    if (o.size === null || !Number.isFinite(o.size)) { unknownSize++; continue; }
    if (!(o.lastModified.getTime() <= cutoff)) { tooNew++; continue; }
    candidates.push(o);
  }
  return { candidates, tooNew, referenced: ref, unknownAge, unknownSize };
}

/** trash/ objects old enough to purge. The age is the later of the move
 *  date in the key (trash/<yyyy-mm-dd>/…) and LastModified, so an object is
 *  never purged early even if a copy kept the source's LastModified. A
 *  missing or invalid date of either kind keeps the object. */
export function expiredTrash(objects: R2Object[], now: Date, days = TRASH_RETENTION_DAYS): {
  expired: R2Object[]; unknownAge: number;
} {
  const cutoff = cutoffFor(now, days).getTime();
  let unknownAge = 0;
  const expired: R2Object[] = [];
  for (const o of objects) {
    if (!o.key.startsWith(TRASH_PREFIX)) continue;
    const day = o.key.slice(TRASH_PREFIX.length).match(/^(\d{4}-\d{2}-\d{2})\//)?.[1];
    const movedAt = day ? Date.parse(`${day}T00:00:00Z`) : NaN;
    const lm = o.lastModified ? o.lastModified.getTime() : NaN;
    if (!Number.isFinite(movedAt) || !Number.isFinite(lm)) { unknownAge++; continue; }
    if (Math.max(movedAt, lm) <= cutoff) expired.push(o);
  }
  return { expired, unknownAge };
}

/** Read every page; throws on the first error (callers fail closed). */

// ── Runner (I/O injected) ─────────────────────────────────────────────────────

export interface GcStore {
  /** Soft-deleted rows older than the cutoff, oldest first, at most `limit`. */
  softDeletedRows(cutoff: Date, limit: number): Promise<SoftDeletedRow[]>;
  /** Every key any row references (media in any state, avatars, other tables). Throws on error. */
  allReferencedKeys(): Promise<Set<string>>;
  /** Re-check one key against every row in any state (optionally ignoring
   *  one media_files row). Throws on error. */
  /** Does another row point at the key? With `owner` (the soft-deleted
   *  row's observer), only media rows of that observer's observations and
   *  kept (former-member) ones count: anyone can store any address on their
   *  own observation, and that must not keep someone's removed photo. */
  isReferenced(key: string, opts: { excludeMediaId?: string; owner?: string | null }): Promise<boolean>;
  /** Is the row still soft-deleted at or before the cutoff? Throws on error. */
  stillSoftDeleted(mediaId: string, cutoff: Date): Promise<boolean>;
  /** Is this id a users.id? Throws on error. */
  isUserId(id: string): Promise<boolean>;
  /** Is observations/<folder>/ a deleted account's kept folder (former-
   *  member media rows point into it)? Throws on error. */
  folderKept(folder: string): Promise<boolean>;
  /** Hard-deletes only rows still soft-deleted at or before the cutoff. */
  hardDeleteRows(ids: string[], cutoff: Date): Promise<number>;
  /** Does any media_files row (any state) belong to this observation id?
   *  False for an id that is not an observation. Throws on error. */
  observationHasMedia(id: string): Promise<boolean>;
}

export interface GcStorage {
  list(prefix: string): Promise<R2Object[]>;
  /** Move to trash/ (copy, then delete the original); 'gone' if the
   *  object no longer exists. */
  quarantine(key: string): Promise<'moved' | 'gone'>;
  /** Permanently delete an expired trash/ object. */
  purge(key: string): Promise<void>;
}

export interface GcReport {
  mode: 'dry_run' | 'delete';
  max_deletes: number;
  capped: boolean;
  soft_deleted: {
    eligible_rows: number; objects: number; bytes: number; foreign_url: number; restored: number;
    deleted: number; already_gone: number; kept_other_reference: number; rows_hard_deleted: number; errors: number;
  };
  orphans: Record<string, {
    scanned: number; too_new: number; referenced: number; unknown_age: number; unknown_size: number;
    candidates: number; bytes: number; pending_sync: number; deleted: number; already_gone: number;
    kept_on_recheck: number; errors: number;
  }>;
  /** trash/ retention: quarantined objects purged after TRASH_RETENTION_DAYS. */
  trash: { scanned: number; unknown_age: number; expired: number; bytes: number; purged: number; errors: number; capped: boolean };
  aborted: string[];
  /** Why each phase aborted: fixed label, HTTP status (0 = network / none)
   *  and a code (S3 error code, or db_read / unknown). No keys, no URLs. */
  abort_details: Array<{ phase: string; status: number; code: string }>;
}

/** Reduce a thrown error to { status, code } that is safe to report. */
export function errorClass(err: unknown): { status: number; code: string } {
  if (err instanceof R2Error) return { status: err.status, code: err.code };
  if (err instanceof Error && /read failed|re-check failed|check failed/.test(err.message)) return { status: 0, code: 'db_read' };
  return { status: 0, code: 'unknown' };
}

export async function runGc(
  opts: { mode: 'dry_run' | 'delete'; now: Date; maxDeletes: number; orphanMinDays?: number },
  store: GcStore,
  storage: GcStorage,
): Promise<GcReport> {
  const dry = opts.mode === 'dry_run';
  let budget = opts.maxDeletes;
  const report: GcReport = {
    mode: opts.mode,
    max_deletes: opts.maxDeletes,
    capped: false,
    soft_deleted: { eligible_rows: 0, objects: 0, bytes: 0, foreign_url: 0, restored: 0, deleted: 0, already_gone: 0, kept_other_reference: 0, rows_hard_deleted: 0, errors: 0 },
    orphans: {},
    trash: { scanned: 0, unknown_age: 0, expired: 0, bytes: 0, purged: 0, errors: 0, capped: false },
    aborted: [],
    abort_details: [],
  };
  const abort = (phase: string, err: unknown) => {
    report.aborted.push(phase);
    report.abort_details.push({ phase, ...errorClass(err) });
  };

  /** "Delete" = move to trash/. A dry run counts it without touching R2. */
  const removeOne = async (key: string): Promise<'deleted' | 'gone' | 'error'> => {
    if (dry) return 'deleted';
    try { return (await storage.quarantine(key)) === 'moved' ? 'deleted' : 'gone'; } catch { return 'error'; }
  };

  // Phase 1 — soft-deleted rows.
  try {
    const softCutoff = cutoffFor(opts.now, SOFT_DELETE_MIN_DAYS);
    const rows = eligibleSoftDeleted(await store.softDeletedRows(softCutoff, opts.maxDeletes), opts.now);
    const sd = report.soft_deleted;
    sd.eligible_rows = rows.length;
    const hardDelete: string[] = [];
    for (const { row, keys, foreign } of rows) {
      if (budget < keys.length) { report.capped = true; break; }
      // A restore since the read wins: leave the row and its objects alone.
      if (!(await store.stillSoftDeleted(row.id, softCutoff))) { sd.restored++; continue; }
      sd.foreign_url += foreign;
      sd.bytes += row.file_size_bytes ?? 0;
      // Only an R2 failure keeps the row for the next run. A key another row
      // uses belongs to that row: the object stays, this row still goes.
      let failed = false;
      let restoredMidRow = false;
      for (const k of keys) {
        if (k.via === 'observation' && k.folderId !== row.observer_id
            && (await store.isUserId(k.folderId) || await store.folderKept(k.folderId))) {
          sd.foreign_url++;
          continue;
        }
        sd.objects++;
        if (await store.isReferenced(k.key, { excludeMediaId: row.id, owner: row.observer_id })) {
          sd.kept_other_reference++;
          continue;
        }
        // The re-check above ignores this row; make sure it was not restored
        // in the meantime, as close to the delete as possible.
        if (!(await store.stillSoftDeleted(row.id, softCutoff))) { restoredMidRow = true; break; }
        budget--;
        const res = await removeOne(k.key);
        if (res === 'deleted') sd.deleted++;
        else if (res === 'gone') sd.already_gone++;
        else { sd.errors++; failed = true; }
      }
      if (restoredMidRow) { sd.restored++; continue; }
      if (!failed) hardDelete.push(row.id);
    }
    if (hardDelete.length > 0) {
      sd.rows_hard_deleted = dry ? hardDelete.length : await store.hardDeleteRows(hardDelete, softCutoff);
    }
  } catch (err) {
    abort('soft_deleted', err);
  }

  /** Under observations/<folder>/, younger than PENDING_SYNC_MIN_DAYS, and
   *  the folder is not an observation whose media rows landed: may still be
   *  waiting to sync. */
  const maybePendingSync = async (obj: R2Object): Promise<boolean> => {
    const ageCutoff = cutoffFor(opts.now, PENDING_SYNC_MIN_DAYS).getTime();
    if (obj.lastModified && obj.lastModified.getTime() <= ageCutoff) return false;
    const folder = obj.key.split('/')[1] ?? '';
    if (!UUID_RE.test(folder)) return true;
    if (await store.observationHasMedia(folder)) return false;
    // observations/<user_id>/ is the API/CLI layout: not a device outbox.
    return !(await store.isUserId(folder));
  };

  let checks = 0;

  // Phase 2 — orphans. No reference set, no phase.
  let referenced: Set<string> | null = null;
  try {
    referenced = await store.allReferencedKeys();
  } catch (err) {
    abort('orphans', err);
  }
  if (referenced) {
    for (const prefix of PREFIXES) {
      const r = { scanned: 0, too_new: 0, referenced: 0, unknown_age: 0, unknown_size: 0, candidates: 0, bytes: 0, pending_sync: 0, deleted: 0, already_gone: 0, kept_on_recheck: 0, errors: 0 };
      report.orphans[prefix] = r;
      let objects: R2Object[];
      try { objects = await storage.list(prefix); } catch (err) { abort(`list:${prefix}`, err); continue; }
      const plan = orphanCandidates(objects, referenced, opts.now, opts.orphanMinDays ?? ORPHAN_MIN_DAYS);
      r.scanned = objects.length;
      r.too_new = plan.tooNew;
      r.referenced = plan.referenced;
      r.unknown_age = plan.unknownAge;
      r.unknown_size = plan.unknownSize;
      r.candidates = plan.candidates.length;
      r.bytes = plan.candidates.reduce((s, o) => s + (o.size ?? 0), 0);
      for (const obj of plan.candidates) {
        if (budget <= 0 || checks >= MAX_ORPHAN_CHECKS) { report.capped = true; break; }
        checks++;
        try {
          // One cheap query first; the full re-check is several LIKE counts.
          if (prefix === 'observations/' && await maybePendingSync(obj)) { r.pending_sync++; continue; }
          if (await store.isReferenced(obj.key, {})) { r.kept_on_recheck++; continue; }
        } catch {
          r.errors++;
          continue;
        }
        budget--;
        const res = await removeOne(obj.key);
        if (res === 'deleted') r.deleted++;
        else if (res === 'gone') r.already_gone++;
        else r.errors++;
      }
    }
  }

  // Phase 3 — purge trash/ objects older than TRASH_RETENTION_DAYS, with
  // its own budget so a backlog of moves cannot starve the retention.
  {
    let purgeBudget = opts.maxDeletes;
    const t = report.trash;
    let objects: R2Object[] | null = null;
    try { objects = await storage.list(TRASH_PREFIX); } catch (err) { abort(`list:${TRASH_PREFIX}`, err); }
    if (objects) {
      const plan = expiredTrash(objects, opts.now);
      t.scanned = objects.length;
      t.unknown_age = plan.unknownAge;
      t.expired = plan.expired.length;
      t.bytes = plan.expired.reduce((s, o) => s + (o.size ?? 0), 0);
      for (const obj of plan.expired) {
        if (purgeBudget <= 0) { t.capped = true; report.capped = true; break; }
        purgeBudget--;
        if (dry) { t.purged++; continue; }
        try { await storage.purge(obj.key); t.purged++; } catch { t.errors++; }
      }
    }
  }
  return report;
}

// ── Supabase-backed store ─────────────────────────────────────────────────────

// deno-lint-ignore no-explicit-any
type Db = any;

/** LIKE pattern matching the key anywhere in the column (query strings,
 *  other hosts): a false match only keeps an object, never deletes one. */



export function supabaseStore(db: Db): GcStore {
  const countMatches = async (
    table: string, column: string, key: string, excludeMediaId?: string, owner?: string | null,
  ): Promise<number> => {
    let q = table === 'media_files' && owner
      ? db.from(table).select('id, observations!inner(observer_id)', { count: 'exact', head: true })
          .in('observations.observer_id', [owner, FORMER_MEMBER_ID]).like(column, likeContains(key))
      : db.from(table).select(column, { count: 'exact', head: true }).like(column, likeContains(key));
    if (excludeMediaId && table === 'media_files') q = q.neq('id', excludeMediaId);
    const { count, error } = await q;
    if (error || typeof count !== 'number') throw new Error('re-check failed');
    return count;
  };
  return {
    async softDeletedRows(cutoff, limit) {
      const { data, error } = await db.from('media_files')
        .select('id, url, thumbnail_url, file_size_bytes, deleted_at, observation_id, observations(observer_id)')
        .not('deleted_at', 'is', null)
        .lte('deleted_at', cutoff.toISOString())
        .order('deleted_at', { ascending: true })
        .limit(limit);
      if (error) throw new Error('soft-deleted read failed');
      // deno-lint-ignore no-explicit-any
      return (data ?? []).map((r: any) => ({
        id: r.id,
        url: r.url,
        thumbnail_url: r.thumbnail_url,
        file_size_bytes: r.file_size_bytes,
        deleted_at: r.deleted_at,
        observation_id: r.observation_id ?? null,
        observer_id: r.observations?.observer_id ?? null,
      }));
    },
    async allReferencedKeys() {
      const keys = new Set<string>();
      const add = (u: unknown) => {
        if (typeof u !== 'string' || !u) return;
        for (const k of keysFromUrl(u)) keys.add(k);
      };
      const media = await fetchAllPages<{ url: string | null; thumbnail_url: string | null }>((from, to) =>
        db.from('media_files').select('url, thumbnail_url').order('id').range(from, to));
      for (const m of media) { add(m.url); add(m.thumbnail_url); }
      for (const { table, column } of OTHER_REFERENCES) {
        const rows = await fetchAllPages<Record<string, unknown>>((from, to) =>
          db.from(table).select(column).not(column, 'is', null).order(column).range(from, to));
        for (const r of rows) add(r[column]);
      }
      return keys;
    },
    async isReferenced(key, { excludeMediaId, owner }) {
      const checks = [
        countMatches('media_files', 'url', key, excludeMediaId, owner),
        countMatches('media_files', 'thumbnail_url', key, excludeMediaId, owner),
        ...OTHER_REFERENCES.map(({ table, column }) => countMatches(table, column, key)),
      ];
      const counts = await Promise.all(checks);
      return counts.some((c) => c > 0);
    },
    async stillSoftDeleted(mediaId, cutoff) {
      const { count, error } = await db.from('media_files')
        .select('id', { count: 'exact', head: true })
        .eq('id', mediaId)
        .not('deleted_at', 'is', null)
        .lte('deleted_at', cutoff.toISOString());
      if (error || typeof count !== 'number') throw new Error('row re-check failed');
      return count > 0;
    },
    async isUserId(id) {
      const { count, error } = await db.from('users').select('id', { count: 'exact', head: true }).eq('id', id);
      if (error || typeof count !== 'number') throw new Error('user check failed');
      return count > 0;
    },
    async folderKept(folder) {
      const { data, error } = await db.rpc('media_folder_kept', { p_folder: folder });
      if (error || typeof data !== 'boolean') throw new Error('folder check failed');
      return data;
    },
    async observationHasMedia(id) {
      const { count, error } = await db.from('media_files').select('id', { count: 'exact', head: true }).eq('observation_id', id);
      if (error || typeof count !== 'number') throw new Error('observation media check failed');
      return count > 0;
    },
    async hardDeleteRows(ids, cutoff) {
      const { error, count } = await db.from('media_files').delete({ count: 'exact' })
        .in('id', ids)
        .not('deleted_at', 'is', null)
        .lte('deleted_at', cutoff.toISOString());
      if (error) throw new Error('hard-delete failed');
      return count ?? ids.length;
    },
  };
}

// ── Edge Function handler ─────────────────────────────────────────────────────

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  let body: unknown = null;
  try { body = await req.json(); } catch { body = null; }
  const mode = resolveMode(
    { disabled: Deno.env.get('GC_ORPHAN_MEDIA_DISABLED'), dryRun: Deno.env.get('GC_DRY_RUN') },
    body,
  );
  if (mode === 'disabled') return json({ skipped: true, reason: 'kill_switch' });

  const cfg: R2Config = {
    endpoint:        resolveR2Endpoint((k) => Deno.env.get(k)) ?? '',
    accessKeyId:     Deno.env.get('R2_ACCESS_KEY_ID') ?? '',
    secretAccessKey: Deno.env.get('R2_SECRET_ACCESS_KEY') ?? '',
    bucketName:      Deno.env.get('R2_BUCKET_NAME') ?? '',
  };
  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  // Names only: which settings are missing, never their values.
  const settings: Array<[string, string | undefined]> = [
    ['R2_ENDPOINT_URL|CF_ACCOUNT_ID', cfg.endpoint], ['R2_ACCESS_KEY_ID', cfg.accessKeyId],
    ['R2_SECRET_ACCESS_KEY', cfg.secretAccessKey], ['R2_BUCKET_NAME', cfg.bucketName],
    ['SUPABASE_URL', url], ['SUPABASE_SERVICE_ROLE_KEY', role],
  ];
  const missing = settings.filter(([, v]) => !v).map(([k]) => k);
  if (missing.length > 0) {
    await recordFunctionError('gc-orphan-media', 'not_configured', { severity: 'error', context: { missing } });
    return json({ error: 'not_configured', missing }, 500);
  }
  const db = createClient(url!, role!, { auth: { persistSession: false, autoRefreshToken: false } });

  const started = Date.now();
  const report = await runGc(
    {
      mode,
      now: new Date(),
      maxDeletes: resolveMaxDeletes(Deno.env.get('GC_MAX_DELETES'), mode),
      orphanMinDays: resolveOrphanMinDays(Deno.env.get('GC_ORPHAN_MIN_AGE_DAYS')),
    },
    supabaseStore(db),
    {
      list: (prefix) => listR2Objects(cfg, prefix),
      quarantine: (key) => quarantineR2Object(cfg, key, new Date()),
      purge: (key) => purgeR2Object(cfg, key),
    },
  );
  const durationMs = Date.now() - started;

  const orphanDeleted = Object.values(report.orphans).reduce((s, r) => s + r.deleted, 0);
  const errors = report.soft_deleted.errors + report.trash.errors
    + Object.values(report.orphans).reduce((s, r) => s + r.errors, 0);
  const { error: logErr } = await db.from('gc_orphan_media_log').insert({
    prefix: 'all',
    scanned: Object.values(report.orphans).reduce((s, r) => s + r.scanned, 0) + report.soft_deleted.eligible_rows,
    deleted: report.soft_deleted.deleted + orphanDeleted,
    bytes_freed: report.soft_deleted.bytes + Object.values(report.orphans).reduce((s, r) => s + r.bytes, 0),
    errors,
    duration_ms: durationMs,
    notes: JSON.stringify(report),
  });
  if (logErr) console.warn('gc-orphan-media: gc_orphan_media_log insert failed');
  if (errors > 0 || report.aborted.length > 0) {
    await recordFunctionError('gc-orphan-media', 'gc_incomplete', {
      severity: 'error',
      context: { mode: report.mode, errors, aborted: report.aborted, abort_details: report.abort_details },
    });
  }
  return json({ ...report, duration_ms: durationMs });
}

Deno.serve(withErrorReporting('gc-orphan-media', handler));
