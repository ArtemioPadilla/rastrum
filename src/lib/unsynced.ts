/**
 * Nothing unsynced is lost quietly: what this device holds that hasn't
 * reached the server, whose it is, and the files that only exist here.
 * The decisions are pure (and unit-tested); the Dexie reads are thin.
 */
import type { MediaBlobRecord, ObservationRecord } from './db';
import { splitNotUploaded } from './draft-place';

const NOT_UPLOADED = ['pending', 'error', 'draft'] as const;
export const ORPHAN_BLOB_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * A row saved by a signed-in account other than `uid` (guest rows are
 * nobody's yet). Signed out (`uid` empty), every account's row is another's.
 */
export function isOtherAccount(rec: Pick<ObservationRecord, 'observer_kind' | 'data'>, uid: string | null | undefined): boolean {
  if (rec.observer_kind !== 'user') return false;
  const id = (rec.data as { observerRef?: { kind?: string; id?: string } } | undefined)?.observerRef?.id;
  return !!id && id !== uid;
}

/**
 * A file with no observation left on this device (a save that wrote the
 * files but not the row): removed once it is a day old, so a save still in
 * progress is never touched. Files from before timestamps count as old. A
 * file the server refused is never removed: it may be the only copy.
 */
export function isOrphanToPrune(blob: Pick<MediaBlobRecord, 'observation_id' | 'created_at' | 'upload_rejected'>, liveIds: ReadonlySet<string>, now: number): boolean {
  if (blob.upload_rejected) return false;
  if (liveIds.has(blob.observation_id)) return false;
  const at = blob.created_at ? Date.parse(blob.created_at) : NaN;
  return Number.isNaN(at) || now - at > ORPHAN_BLOB_AGE_MS;
}

/** Files of synced observations that the server refused: they only exist here. */
export function filesOnlyHere(blobs: readonly MediaBlobRecord[]): MediaBlobRecord[] {
  return blobs.filter((b) => !!b.upload_rejected);
}

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
  'image/gif': 'gif', 'image/avif': 'avif', 'image/tiff': 'tif', 'image/svg+xml': 'svg',
  'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/mpeg': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
};

/** A file name extension for a saved file ("audio/webm;codecs=opus" -> "webm"). */
export function fileExtension(mime: string | null | undefined): string {
  const type = (mime ?? '').split(';')[0].trim().toLowerCase();
  return EXTENSIONS[type] ?? 'bin';
}

async function db() {
  const { getDB } = await import('./db');
  return getDB();
}

/** This account's (and guest) rows not uploaded yet, split into those waiting for a place and the rest. */
export async function countNotUploadedByNeed(uid: string | null | undefined): Promise<{ needsPlace: number; waiting: number }> {
  const rows = await (await db()).observations.where('sync_status').anyOf([...NOT_UPLOADED]).toArray();
  return splitNotUploaded(rows.filter((r) => !isOtherAccount(r, uid)));
}

/** The sign-out warning's sentences: one for rows that only wait to upload, one for rows that need a place. */
export function signOutWarning(o: Record<string, string>, counts: { needsPlace: number; waiting: number }): string {
  const parts: string[] = [];
  if (counts.waiting > 0) parts.push(counts.waiting === 1 ? o.signout_unsynced_body_one : o.signout_unsynced_body_other.replace('{n}', String(counts.waiting)));
  if (counts.needsPlace > 0) parts.push(counts.needsPlace === 1 ? o.signout_unsynced_place_one : o.signout_unsynced_place_other.replace('{n}', String(counts.needsPlace)));
  return parts.join(' ');
}

/** What a sync would try to upload for `uid`: pending or failed, not another account's. */
export async function countWaitingToUpload(uid: string | null | undefined): Promise<number> {
  const rows = await (await db()).observations.where('sync_status').anyOf(['pending', 'error']).toArray();
  return rows.filter((r) => !isOtherAccount(r, uid)).length;
}

/** Saved here signed out and not uploaded yet: it reaches an account only from this browser. */
export function isGuestNotUploaded(rec: Pick<ObservationRecord, 'observer_kind' | 'sync_status'>): boolean {
  return rec.observer_kind === 'guest' && (NOT_UPLOADED as readonly string[]).includes(rec.sync_status);
}

/** How many observations saved signed out wait in this browser (the sign-in page says so). */
export async function countGuestNotUploaded(): Promise<number> {
  const rows = await (await db()).observations.where('sync_status').anyOf([...NOT_UPLOADED]).toArray();
  return rows.filter(isGuestNotUploaded).length;
}

/** Observations waiting here for another account than `uid`. */
export async function countOtherAccount(uid: string): Promise<number> {
  // Pending or failed only: a sync uploads those when that account signs in,
  // which is what the line promises; drafts wait for their author.
  const rows = await (await db()).observations.where('sync_status').anyOf(['pending', 'error']).toArray();
  return rows.filter((r) => isOtherAccount(r, uid)).length;
}

/** Remove files whose observation is gone; returns how many. */
export async function pruneOrphanBlobs(now = Date.now()): Promise<number> {
  const d = await db();
  const live = new Set((await d.observations.toCollection().primaryKeys()) as string[]);
  // Only the files whose observation is gone are read, not every file here.
  const candidates = await d.mediaBlobs.where('observation_id').noneOf([...live]).toArray();
  const orphans = candidates.filter((b) => isOrphanToPrune(b, live, now));
  if (orphans.length) await d.mediaBlobs.bulkDelete(orphans.map((b) => b.id));
  return orphans.length;
}

/** observation id -> its refused files still on this device. */
export async function refusedFilesFor(observationIds: readonly string[]): Promise<Map<string, MediaBlobRecord[]>> {
  const out = new Map<string, MediaBlobRecord[]>();
  if (!observationIds.length) return out;
  const blobs = await (await db()).mediaBlobs.where('observation_id').anyOf([...observationIds]).toArray();
  for (const b of filesOnlyHere(blobs)) {
    const list = out.get(b.observation_id) ?? [];
    list.push(b);
    out.set(b.observation_id, list);
  }
  return out;
}

/**
 * Before signing out: if this device holds observations not uploaded yet,
 * ask (the focused, default answer is "Stay signed in") and link to them.
 * Resolves true to go ahead with the sign-out.
 */
export async function confirmSignOutWithUnsynced(lang: 'en' | 'es'): Promise<boolean> {
  // Anything going wrong here (storage unreadable, a chunk that won't load)
  // must not keep the person from signing out.
  try {
    const { getCachedSession } = await import('./supabase');
    const uid = (await getCachedSession())?.user?.id;
    const counts = await countNotUploadedByNeed(uid);
    if (counts.needsPlace + counts.waiting === 0) return true;
    const [{ t, getLocalizedPath, routes }, { openConfirmDialog }] = await Promise.all([
      import('../i18n/utils'), import('./confirm-dialog'),
    ]);
    const o = t(lang).observe as unknown as Record<string, string>;
    return await openConfirmDialog({
      title: o.signout_unsynced_title,
      message: signOutWarning(o, counts),
      confirmLabel: o.signout_unsynced_leave,
      cancelLabel: o.signout_unsynced_stay,
      variant: 'danger',
      link: { href: getLocalizedPath(lang, routes.profileObservations[lang] + '/'), label: o.signout_unsynced_link },
    });
  } catch {
    return true;
  }
}
