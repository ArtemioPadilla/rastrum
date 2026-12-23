/**
 * For an observation saved before its photos were read (the reader was
 * still downloading when the person tapped Save), read them now from the
 * files kept in the outbox, the way the form would have:
 *  - the photos' own date, unless the person typed one;
 *  - their own place over the position the device had, never over a map pick;
 *  - an old photo with no place loses that position (it may be elsewhere):
 *    the observation becomes a draft until the person says where.
 * If the reader cannot load, nothing changes and `read` is false: the row
 * waits, and the next sync tries again. Nothing read is logged.
 */
import { getDB, type ObservationRecord } from './db';
import { askWhereTaken, combinePhotoMeta } from './photo-meta';
import type { Observation } from './types';
import { hasPlace } from './draft-place';

const NO_PLACE: Observation['location'] = { lat: 0, lng: 0, accuracyM: 0, altitudeM: null, capturedFrom: 'gps' };

export async function readPhotosLater(record: ObservationRecord): Promise<{ rec: ObservationRecord; read: boolean }> {
  if (!record.data?.observedAtPending) return { rec: record, read: true };
  let read: typeof import('./photo-meta-read');
  try {
    read = await import('./photo-meta-read');
    await import('exifr');
  } catch {
    return { rec: record, read: false };
  }
  // A stored photo that cannot be read now (evicted, a storage error) only holds
  // this row back; the rest of the outbox goes on.
  try {
    const db = getDB();
    const obs = record.data;
    // "Old" and "in the future" are judged at the moment it was saved, not now.
    const savedAt = Date.parse(obs.createdAt) || Date.now();
    const order = new Map(obs.photos.map((p, i) => [p.id, i]));
    const blobs = (await db.mediaBlobs.where('observation_id').equals(record.id).toArray())
      .filter((b) => b.mime_type.startsWith('image/') && b.blob)
      .sort((a, b) => (order.get(a.id) ?? Infinity) - (order.get(b.id) ?? Infinity));
    // Bytes, not the Blob: the stored Blob may come from another realm than exifr's check.
    const meta = combinePhotoMeta(await Promise.all(blobs.map(async (b) => read.readPhotoMeta(await b.blob.arrayBuffer(), savedAt))));

    // Applied to the row as it is now: the person may have changed it while the photos were read.
    let out = record;
    // Set here, from the row as it is now: only the call that drops a real
    // position tells the person, so it is said once.
    let dropped = false;
    await db.transaction('rw', db.observations, async () => {
      const cur = await db.observations.get(record.id);
      if (!cur) return;
      out = cur;
      if (!cur.data.observedAtPending) return;
      const data: Observation = { ...cur.data, observedAtPending: false };
      if (meta.takenAt && !data.observedAt) data.observedAt = meta.takenAt;
      let sync_status = cur.sync_status;
      if (data.location.capturedFrom !== 'manual' && !data.placeFromPerson) {
        if (meta.place) data.location = { ...meta.place, capturedFrom: 'exif' };
        else if (askWhereTaken(meta, savedAt)) {
          // Only a position that was there and is not used now is "elsewhere";
          // a save that never had one is still "no location when saved".
          if (hasPlace(data.location)) { data.placeMissing = 'photo_elsewhere'; dropped = true; }
          data.location = NO_PLACE;
          sync_status = 'draft';
          data.syncStatus = 'draft';
        }
      }
      out = { ...cur, data, sync_status };
      await db.observations.update(record.id, { data, sync_status });
    });
    // It was going to upload with that position and now needs the person: say so.
    if (dropped) {
      void import('./sync-notices').then((m) => m.notifyNeedsPlace(out.id)).catch(() => {});
    }
    return { rec: out, read: true };
  } catch {
    return { rec: record, read: false };
  }
}

/** The row to sync now, with its photos read; null while it must wait (reader not loaded, or no place). */
export async function photosReady(record: ObservationRecord): Promise<ObservationRecord | null> {
  const { rec, read } = await readPhotosLater(record);
  return read && rec.sync_status !== 'draft' ? rec : null;
}
