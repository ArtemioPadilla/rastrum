/**
 * Sync engine — flushes the Dexie outbox to Supabase.
 *
 * Order matters: media blobs upload first, observation write second. If
 * the upload succeeds but the write fails, a replay sees uploaded=true and
 * skips re-uploading.
 *
 * Storage backend: src/lib/upload.ts auto-selects R2 (when
 * PUBLIC_R2_MEDIA_URL is set) or Supabase Storage (fallback). See module 10.
 */
import { getDB, type ObservationRecord } from './db';
import { getSupabase, getCachedSession, getCachedUser } from './supabase';
import { uploadMedia, resizeImage, r2Enabled, UploadRejectedError } from './upload';
import { LocationNotClearedError, withoutLocation } from './media-location';
import type { Observation } from './types';
import {
  SYNC_EVENTS, emit, setLastSyncAt, announcePendingCount,
  type MediaRejectedDetail, type SyncDoneDetail, type SyncProgressDetail, type SyncRowDetail,
} from './sync-events';
import { resolveIdentificationSource } from './identification-source';
import { capConfidence, isCappedSource } from './confidence-ceiling';
import { saveOwnObservation } from './observation-write';
import { observedAtFor } from './photo-meta';
import { photosReady, readPhotosLater } from './photo-date-later';
import { errorMessage } from './error-message';
import { lookupTaxonId } from './taxon-lookup';
import { oneAtATime } from './one-at-a-time';
import { errorCode as errorCodeOf } from './load-error';
import { isOtherAccount, pruneOrphanBlobs } from './unsynced';

export interface SyncResult {
  synced: number;
  failed: number;
  skipped_guest: number;
  /** Rows saved by another account on this device: skipped, not failed. */
  other_account?: number;
  /**
   * The most recent failure's error message + the offending stage. Lets
   * the form surface the real reason ("R2 upload 401", "PostgREST 403",
   * "Edge Function not configured: CF_ACCOUNT_ID", etc.) instead of
   * staying silent on the silent-fail path. Null when no failure.
   */
  last_error: string | null;
}

/** How many flushes retry the person's own identification before the server cascade takes over. */
export const CLIENT_ID_RETRIES = 5;

/**
 * After the identification the person saved (their own name, or an
 * on-device result such as BirdNET for audio, which no server identifier
 * covers) failed to reach the server: keep the row in the outbox and retry,
 * or, once the retries are spent, let the server cascade identify it.
 */
export function afterClientIdFailure(attempts: number): 'retry' | 'cascade' {
  return attempts < CLIENT_ID_RETRIES ? 'retry' : 'cascade';
}

/**
 * Nothing else tells the person a file didn't upload (it stays on this
 * device). Called once syncOne has finished for the observation: one notice
 * for the files not yet mentioned, read from the stored refusal, so a
 * refusal on an earlier, failed flush is still said.
 */
async function notifyRejectedFiles(observationId: string): Promise<void> {
  const db = getDB();
  const blobs = await db.mediaBlobs.where('observation_id').equals(observationId).toArray();
  const unsaid = blobs.filter((b) => b.upload_rejected && !b.rejection_notified);
  if (!unsaid.length) return;
  for (const b of unsaid) await db.mediaBlobs.update(b.id, { rejection_notified: true });
  const said = (r: string) => unsaid.some((b) => b.upload_rejected === r);
  const reason = said('location') ? 'location' : said('too_large') ? 'too_large' : 'unsupported_type';
  const { notifyMediaRejected } = await import('./sync-notices');
  await notifyMediaRejected(reason);
}

type FirstCount = { count: Promise<number | null>; userId: string; obsId: string };

async function syncOne(record: ObservationRecord): Promise<void> {
  let first: FirstCount | null = null;
  await syncOneSteps(record, (f) => { first = f; });
  // Only once every step went through (media, the identification): the
  // welcome then reads a complete observation. The count is the server's,
  // for the account, so a new device does not make an old one "first".
  const f = first as FirstCount | null;
  if (f && (await f.count) === 1) void announceFirstObservation(f.userId, f.obsId);
}

/** The account's first observation reached the server: record it for the welcome and say so. */
async function announceFirstObservation(userId: string, obsId: string): Promise<void> {
  try {
    const { recordFirstObservation } = await import('./onboarding-state');
    recordFirstObservation(userId, obsId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('rastrum:first-observation-synced', { detail: { obsId } }));
    }
  } catch { /* storage disabled: no welcome, nothing else changes */ }
}

async function syncOneSteps(record: ObservationRecord, onFirst: (f: FirstCount) => void): Promise<void> {
  const db = getDB();
  const supabase = getSupabase();

  // Guest observations don't sync — they have no server-side owner.
  if (record.observer_kind === 'guest') return;

  // 1. Upload every media blob that hasn't been uploaded yet. We resize
  //    images client-side first (saves storage + bandwidth, see module 10).
  const blobs = await db.mediaBlobs.where('observation_id').equals(record.id).toArray();
  for (const b of blobs) {
    if (b.uploaded) continue;
    let payload: Blob = b.blob;
    let mime = b.mime_type;
    if (b.mime_type.startsWith('image/')) {
      try {
        payload = await resizeImage(new File([b.blob], b.id, { type: b.mime_type }));
        mime = 'image/jpeg';
      } catch {
        // Resize failed (older browser?) — fall back to the original blob
      }
    }
    const ext = mime === 'image/jpeg' ? '.jpg' : '';
    const key = `observations/${record.id}/${b.id}${ext}`;
    let url: string;
    try {
      // The canvas drops all metadata; originals (HEIC, video) keep theirs,
      // and one whose position cannot be removed is never sent.
      if (payload === b.blob) {
        payload = await withoutLocation(b.blob).catch((err: unknown) => {
          throw err instanceof LocationNotClearedError ? new UploadRejectedError('location') : err;
        });
      }
      url = await uploadMedia(payload, key, mime, {
        onProgress: (loaded, total) => {
          emit<SyncProgressDetail>(SYNC_EVENTS.progress, {
            observation_id: record.id,
            blob_id: b.id,
            loaded,
            total,
          });
        },
      });
    } catch (err) {
      // A file the server never stores (e.g. SVG) or one over the size cap
      // would fail on every retry and hold back the whole observation: let
      // the rest sync without it. No URL, so no media_files row (step 3).
      if (err instanceof UploadRejectedError) {
        console.warn(`[rastrum] media file not uploaded (${err.reason}); syncing the observation without it`);
        await db.mediaBlobs.update(b.id, { uploaded: true, upload_rejected: err.reason });
        emit<MediaRejectedDetail>(SYNC_EVENTS.mediaRejected, { observation_id: record.id, blob_id: b.id, reason: err.reason });
        continue;
      }
      throw err;
    }
    await db.mediaBlobs.update(b.id, { uploaded: true, upload_url: url });
  }

  // 2. Upsert the observation row
  const obs: Observation = record.data;

  // If the observation was saved while the user was not yet authenticated (guest),
  // try to re-resolve the observer now. If there's an active session, upgrade
  // the record in Dexie so future syncs also pick it up.
  //
  // NOTE: syncOutboxInner() also has a guest-upgrade path added in the fix for
  // the skipped_guest bug (2026-04-28). If this upgrade logic changes, update
  // both places. The duplication is intentional: syncOutboxInner upgrades before
  // the loop so the re-fetched record has the right observer_kind; this path
  // handles edge cases where syncOne is called directly.
  let observerRef = obs.observerRef;
  if (observerRef.kind !== 'user') {
    try {
      const session = await getCachedSession();
      if (session?.user?.id) {
        observerRef = { kind: 'user', id: session.user.id };
        const db = await getDB();
        await db.observations.update(record.id, {
          data: { ...obs, observerRef },
          observer_kind: 'user',
        });
      }
    } catch { /* leave as guest, will retry next sync */ }
  }

  if (observerRef.kind !== 'user') return;

  // The identification this sync will persist from the client, if any
  // (step 4.5). Its taxon goes in with the observation so the taxon's
  // level applies from the first write; a failed lookup fails this sync
  // attempt (retried later) rather than writing the row without it.
  const clientId = obs.identification;
  const hasIdentification = clientId.scientificName || (clientId.confidence > 0 && clientId.source !== 'human');
  // #582: never persist identifications whose source produces non-binomial
  // scientific names. EfficientNet writes English ImageNet labels into
  // scientific_name which corrupts taxa rows + DwC exports. Treat as a
  // hint only — fall through to the server cascade for a real ID.
  const NON_BINOMIAL_SOURCES = new Set(['onnx_efficientnet_lite0']);
  const persistsClientId = !!hasIdentification
    && !NON_BINOMIAL_SOURCES.has(clientId.source ?? '')
    && (clientId.status === 'accepted' || clientId.status === 'needs_review');
  const primaryTaxonId = persistsClientId
    ? await lookupTaxonId(supabase, clientId.scientificName)
    : null;

  const serverRow = {
    id:              obs.id,
    observer_id:     observerRef.id,
    observed_at:     observedAtFor(obs),
    location:        `SRID=4326;POINT(${obs.location.lng} ${obs.location.lat})`,
    accuracy_m:      obs.location.accuracyM,
    altitude_m:      obs.location.altitudeM,
    location_source: obs.location.capturedFrom,
    habitat:         obs.habitat,
    weather:         obs.weather,
    evidence_type:   obs.evidenceType ?? 'direct_sighting',
    camera_station_id: obs.cameraStationId ?? null,
    license:         obs.license ?? null,
    content_sensitive: obs.contentSensitive ?? false,
    notes:           obs.notes,
    // M22-range (#742): user-confirmed outlier alert.
    is_range_extension: obs.isRangeExtension ?? false,
    // #941: life stage + vital status
    life_stage:  obs.lifeStage  ?? null,
    vital_status: obs.vitalStatus ?? null,
    review_requested: obs.reviewRequested ?? false,
    // The observer's choice for this observation; without one the server
    // applies their profile default (observation_location_privacy).
    ...(obs.locationPrecision
      ? { obscure_level_requested: obs.locationPrecision === 'exact' ? 'none' : '1km' }
      : {}),
    sync_status:     'synced' as const,
    app_version:     obs.appVersion,
    device_os:       obs.deviceOs,
    ...(primaryTaxonId ? { primary_taxon_id: primaryTaxonId } : {}),
  };
  // A retry never overwrites a precision or a date changed on the server since.
  await saveOwnObservation(supabase, serverRow, { insertOnly: ['primary_taxon_id', 'obscure_level_requested', 'observed_at'] });

  // Onboarding instrumentation: fire first_observation on the user's very first
  // successful sync. We check observation count BEFORE this write completed —
  // the count query uses a HEAD request so it's cheap.
  // Only count observations that have been fully synced to the server
  // (sync_status='synced'). Drafts or locally-pending rows don't count.
  // select('id'), not '*': observations has column-level SELECT grants
  // (precise `location` is owner-RPC-only) and PostgREST expands '*'
  // to every column, which now fails with permission denied.
  // An unread count is null: no first-observation event, no welcome.
  const syncedCount = (async (): Promise<number | null> => {
    const { count, error } = await supabase
      .from('observations')
      .select('id', { count: 'exact', head: true })
      .eq('observer_id', observerRef.id)
      .eq('sync_status', 'synced');
    return error ? null : count;
  })().catch(() => null);
  // The welcome (per account) is announced by syncOne once every step is done.
  onFirst({ count: syncedCount, userId: observerRef.id, obsId: serverRow.id });
  void (async () => {
    try {
      const count = await syncedCount;
      if (count === 1) {
        // This was the first synced observation.        // Mark the moment so InstallDiscoveryHint can defer the PWA install
        // prompt until after the value has been demonstrated. Idempotent —
        // a later sync with count!==1 won't overwrite the timestamp.
        // A retried sync of the same first observation (the identification
        // write failed) must not count it twice.
        let alreadyCounted = false;
        try {
          if (typeof localStorage !== 'undefined') {
            alreadyCounted = !!localStorage.getItem('rastrum.obs.firstSyncedAt');
            if (!alreadyCounted) localStorage.setItem('rastrum.obs.firstSyncedAt', new Date().toISOString());
          }
        } catch { /* private mode / storage disabled — non-fatal */ }
        if (alreadyCounted) return;
        // created_at is not a public users column: read through get_my_profile()
        // (the observer here is the signed-in user).
        const { getMyProfile } = await import('./my-profile');
        const userRow = await getMyProfile();
        const { cohortWeek, daysSince } = await import('./posthog-events');
        (window as unknown as { posthog?: { capture: (e: string, p?: Record<string, unknown>) => void } })
          .posthog?.capture('onboarding:first_observation', {
            days_since_signup: userRow?.created_at ? daysSince(userRow.created_at as string) : 0,
            cohort_week: cohortWeek(),
          });
      }
    } catch { /* non-fatal */ }
  })();

  // 3. Insert media_files rows for every uploaded blob
  const uploaded = await db.mediaBlobs.where('observation_id').equals(record.id).toArray();
  if (uploaded.length) {
    // Keep each blob's own index: a blob without a URL (refused by the
    // server) must not shift which photo is primary.
    const mediaRows = uploaded
      .map((b, idx) => ({ b, idx }))
      .filter(({ b }) => b.upload_url)
      .map(({ b, idx }) => ({
        id: b.id,
        observation_id: record.id,
        media_type: ((): 'photo' | 'audio' | 'video' => {
          const mime = b.mime_type || '';
          if (mime.startsWith('image/')) return 'photo';
          if (mime.startsWith('audio/')) return 'audio';
          if (mime.startsWith('video/')) return 'video';
          // Fallback: check the upload URL or blob ID for audio/video extensions
          const ref = (b.upload_url ?? b.id ?? '').toLowerCase();
          if (/\.(webm|ogg|mp3|wav|m4a|aac|flac|opus)$/i.test(ref)) return 'audio';
          if (/\.(mp4|mov|avi|mkv|webm)$/i.test(ref)) return 'video';
          // Last resort: check the observation's evidence_type — sound evidence is audio
          if (obs.evidenceType === 'sound') return 'audio';
          return 'photo';
        })(),
        url: b.upload_url!,
        mime_type: b.mime_type,
        file_size_bytes: b.size_bytes,
        sort_order: idx,
        is_primary: idx === obs.primaryPhotoIndex,
      }));
    // The primary file itself may have been refused: then the first photo
    // that did upload (or the first file) is primary, so the observation
    // never ends up without one.
    if (mediaRows.length > 0 && !mediaRows.some((r) => r.is_primary)) {
      (mediaRows.find((r) => r.media_type === 'photo') ?? mediaRows[0]).is_primary = true;
    }
    const { error: mediaErr } = await supabase
      .from('media_files')
      .upsert(mediaRows, { onConflict: 'id' });
    if (mediaErr) throw mediaErr;
  }

  // 3.5. Render the OG card client-side and PUT it to R2 alongside
  //      the photo. The card lives at og/<obs-id>.png and is referenced
  //      by share/obs/<id> via the og:image meta tag — a static file
  //      served by the Cloudflare CDN, no per-request server compute.
  //      Best-effort: a render failure does NOT fail the whole sync.
  try {
    const primaryBlob = blobs.find(b => b.mime_type.startsWith('image/')) ?? blobs[0];
    if (primaryBlob?.upload_url) {
      const { renderObservationOgPng } = await import('./og-card');
      const png = await renderObservationOgPng({
        scientificName: obs.identification.scientificName || '',
        commonName:     obs.identification.commonNameEs || obs.identification.commonNameEn,
        observedAt:     observedAtFor(obs),
        photoUrl:       primaryBlob.upload_url,
        meta:           [obs.habitat, obs.weather].filter(Boolean).join(' · '),
      });
      const ogKey = `og/${record.id}.png`;
      await uploadMedia(png, ogKey, 'image/png').catch(err => {
        console.warn('[rastrum] OG card upload failed (non-fatal)', err);
      });
    }
  } catch (err) {
    console.warn('[rastrum] OG card render failed (non-fatal)', err);
  }

  // 4. Mark synced in Dexie
  await db.observations.update(record.id, {
    sync_status: 'synced',
    updated_at: new Date().toISOString(),
  });

  // 4.5. If the client already identified the species (e.g. BirdNET on audio,
  //      EfficientNet on image), persist that identification directly. Audio
  //      has no server-side identifier in the cascade, so without this step
  //      the observation lands as "Unknown species" forever.
  //
  //      Fix #343: also persist identifications with status 'needs_review',
  //      and accept pipeline results that have confidence > 0 even when
  //      scientificName is still empty (partial results with common names).
  if (hasIdentification && NON_BINOMIAL_SOURCES.has(clientId.source ?? '')) {
    console.warn('[rastrum] skipping non-binomial source persist:', clientId.source);
  } else if (persistsClientId) {
    const supabase = getSupabase();

    // taxa rows are written by service_role only — RLS denies client writes
    // (only `taxa_public_read` SELECT policy exists). `upsert_primary_identification`
    // accepts a null `p_taxon_id` and the `sync_primary_identification` trigger
    // resolves it from `scientific_name` server-side. Closes #1164.
    const taxonId: string | null = null;

    // Route through upsert_primary_identification RPC (#589) which honors
    // the UNIQUE(observation_id) WHERE is_primary partial index — demoting
    // lower-confidence existing primary rows instead of fighting the
    // constraint.
    //
    // #618: wrap with an 8-second timeout. PostgREST returns 404 when the RPC
    // doesn't exist yet (e.g. schema not yet applied), and some network
    // conditions can stall the fetch indefinitely. Without a per-call timeout
    // syncOne() hangs, which means the form's 15-second outer race can never
    // fire — the observation button stays "Guardando…" forever.
    let clientIdErr: unknown = null;
    let resolvedSource: string | null = null;
    try {
      resolvedSource = resolveIdentificationSource({ machineSource: clientId.source, hasMachineResult: !!clientId.source && clientId.source !== 'human' });
      const rpcPromise = supabase.rpc('upsert_primary_identification', {
        p_observation_id: record.id,
        p_scientific_name: clientId.scientificName,
        p_taxon_id: taxonId,
        p_confidence: capConfidence(resolvedSource, clientId.confidence ?? 0),
        p_source: resolvedSource,
        p_raw_response: {
          common_name_en: clientId.commonNameEn,
          common_name_es: clientId.commonNameEs,
          client_persisted: true,
        },
      });
      const timeoutPromise = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('upsert_primary_identification timeout after 8s')), 8_000)
      );
      const result = await Promise.race([rpcPromise, timeoutPromise]);
      if (result.error) clientIdErr = result.error;
    } catch (err) {
      clientIdErr = err;
    }
    if (clientIdErr) {
      console.warn(`[rastrum] client identification persist failed (${errorCodeOf(clientIdErr)})`);
      // The observation is on the server, the identification isn't: falling
      // through would replace the person's name with a machine guess (or, for
      // audio, leave it unidentified for good). The row goes back to the
      // outbox; every earlier step is idempotent on the retry.
      const idAttempts = record.client_id_attempts ?? 0;
      if (afterClientIdFailure(idAttempts) === 'retry') {
        // Its own counter: upload or network failures on earlier flushes
        // must not use up the identification's retries.
        await db.observations.update(record.id, { client_id_attempts: idAttempts + 1 });
        throw new Error('identification not saved yet');
      }
      // Retries spent: the server cascade is the backstop.
    } else if (isCappedSource(resolvedSource)) {
      // A capped on-device guess is persisted as the provisional primary, but
      // it can never pass the research-grade floor, so the server cascade
      // still runs and a cloud result replaces it when more confident.
    } else {
      // Identification persisted; skip the server cascade for this observation.
      // Emit photo-praise-refresh only for accepted IDs (not needs_review).
      if (typeof window !== 'undefined' && clientId.status === 'accepted') {
        window.dispatchEvent(new CustomEvent('rastrum:photo-praise-refresh', {
          detail: { observationId: record.id, taxonGroup: null },
        }));
      }
      triggerEnvEnrichment(record).catch(err => console.warn('[rastrum] enrich failed', err));
      return;
    }
  }

  // 5. No client identification, a capped one, or persistence failed — queue the server cascade.
  const existingQueue = await db.idQueue.get(record.id);
  if (!existingQueue) {
    await db.idQueue.put({
      observation_id: record.id,
      queued_at: new Date().toISOString(),
      attempts: 0,
    });
  }

  // 5b. Trigger the identify Edge Function async (fire-and-forget; the queue
  //     catches retries). The function does its own DB writes.
  triggerIdentify(record.id).catch(err => console.warn('[rastrum] identify failed', err));

  // 6. Trigger environmental enrichment (lunar / weather). Also fire-and-forget.
  //    Skip if the observation has no location — the EF returns 422 in that case.
  triggerEnvEnrichment(record).catch(err => console.warn('[rastrum] enrich failed', err));
}

async function triggerEnvEnrichment(record: ObservationRecord): Promise<void> {
  // Guard: skip enrichment when the observation has no GPS coordinates.
  // The edge function requires a location and returns 422 otherwise.
  // Also reject (0,0) null-island — matches the CLI batch import contract
  // and catches uninitialized lat/lng that slipped past Number.isFinite.
  // Closes #1164 (partial — full root cause needs a reproducing obs_id).
  const loc = record.data?.location;
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return;
  if (loc.lat === 0 && loc.lng === 0) return;

  const supabase = getSupabase();
  await supabase.functions.invoke('enrich-environment', {
    body: { observation_id: record.id },
  });
}

/**
 * Fire-and-forget post-sync surprise check. Lazy-imported so the
 * surprises bundle (~2 KB + the curated facts catalog) is only paid
 * for when sync actually succeeds. Closes #727.
 *
 * Any failure is swallowed — a missing surprise is invisible by
 * definition. Never blocks sync.
 */
function maybeFireSurprise(observationId: string): void {
  // Don't await — explicitly fire-and-forget so the outbox loop keeps
  // moving. The trigger module also has its own daily-cap and opt-in
  // gates so a stale call (e.g. observation already had a surprise)
  // is a no-op.
  import('./surprise-trigger').then(({ maybeShowSurpriseAfterSync }) => {
    maybeShowSurpriseAfterSync(observationId).catch(() => { /* swallow */ });
  }).catch(() => { /* surprises module not bundled — fine */ });
}

// Local-AI prefs extracted to ./local-ai-prefs.ts (#583). Re-exported for
// backwards compat with consumers importing from sync.ts.
export {
  hasShownLocalAIDownloadWarning,
  markLocalAIDownloadWarningShown,
} from './local-ai-prefs';

/**
 * Run the identifier cascade against the freshly-synced observation.
 *
 * The cascade is the *plugin* layer (src/lib/identifiers/) rather than the
 * Edge Function's hardcoded list. It walks every registered plugin
 * whose capabilities match (media + taxa + runtime), in cost order, and
 * stops at the first result above the accept threshold. Falls back to
 * Phi-3.5-vision on-device when the user opted in and cloud paths fail.
 */
async function triggerIdentify(observationId: string): Promise<void> {
  const supabase = getSupabase();
  const db = getDB();

  // Find the primary uploaded blob — prefer image when both photos and audio
  // exist, since the photo cascade has more registered providers today.
  // BirdNET-Lite (audio) is wired but not yet bundled; it'll auto-route once
  // the model lands. See docs/specs/modules/12-birdnet-audio.md.
  const blobs = await db.mediaBlobs.where('observation_id').equals(observationId).toArray();
  const uploadedBlobs = blobs.filter(b => b.upload_url);
  if (uploadedBlobs.length === 0) return;

  const photoBlob = uploadedBlobs.find(b => b.mime_type.startsWith('image/'));
  const audioBlob = uploadedBlobs.find(b => b.mime_type.startsWith('audio/'));
  const primary = photoBlob ?? audioBlob ?? uploadedBlobs[0];
  const mediaKind: 'photo' | 'audio' | 'video' =
    primary.mime_type.startsWith('image/') ? 'photo' :
    primary.mime_type.startsWith('audio/') ? 'audio' :
    primary.mime_type.startsWith('video/') ? 'video' : 'photo';

  const obsRecord = await db.observations.get(observationId);
  const loc = obsRecord?.data.location;
  const habitat = obsRecord?.data.habitat ?? undefined;
  const evidenceType = obsRecord?.data.evidenceType;

  const { bootstrapIdentifiers, runCascade } = await import('./identifiers');
  const registry = bootstrapIdentifiers();

  // Single source of truth for cascade options — see src/lib/identify-options.ts.
  const { buildCascadeOptions } = await import('./identify-options');
  const opts = await buildCascadeOptions({ mediaKind, evidenceType });

  // The observation already carries a capped on-device ID (persisted as the
  // provisional primary): this run is for a better ID, so don't re-run the
  // capped on-device models, which would only add a duplicate capped guess.
  if (isCappedSource(obsRecord?.data.identification?.source)) {
    const capped = registry.list().map(p => p.id).filter(id => isCappedSource(id));
    opts.excluded = [...(opts.excluded ?? []), ...capped];
  }

  // Plugins read their own keys from byo-keys.ts at identify-time, so we
  // don't pre-collect them here. Pass an empty byo_keys object as a default.
  const cascadeResult = await runCascade(
    {
      media: { kind: 'url', url: primary.upload_url! },
      mediaKind,
      location: loc ? { lat: loc.lat, lng: loc.lng } : undefined,
      habitat,
      byo_keys: {},
    },
    {
      media: mediaKind,
      ...opts,
    },
  );

  if (!cascadeResult.best) {
    await db.idQueue.update(observationId, {
      attempts: ((await db.idQueue.get(observationId))?.attempts ?? 0) + 1,
      last_error: 'cascade exhausted: ' + cascadeResult.attempts.map(a => a.id + (a.ok ? '✓' : '✗')).join(','),
    });
    return;
  }

  // Write the chosen identification to public.identifications. The
  // sync_primary_id_trigger then materialises denormalised columns on
  // the observation row (primary_taxon_id, obscure_level, location_obscured).
  const r = cascadeResult.best;

  // #582: skip non-binomial sources — they produce English ImageNet labels
  // that pollute taxa.scientific_name and DwC exports. Cascade can still
  // surface them as alternates in the UI, but never as the primary ID.
  const NON_BINOMIAL_SOURCES_ID = new Set(['onnx_efficientnet_lite0']);
  if (NON_BINOMIAL_SOURCES_ID.has(r.source)) {
    console.warn('[rastrum] cascade winner is non-binomial source, not persisting:', r.source);
    await db.idQueue.update(observationId, {
      attempts: ((await db.idQueue.get(observationId))?.attempts ?? 0) + 1,
      last_error: 'non-binomial source: ' + r.source,
    });
    return;
  }

  // Apply taxonomy synonym correction for known outdated names (#345)
  const { correctIdentificationName } = await import('./taxonomy-synonyms');
  const correctedName = correctIdentificationName(r.scientific_name);
  // #589: route through upsert_primary_identification RPC for UNIQUE-safe insert.
  // #586: persist full cascade trace (attempts + winner + raw provider response)
  // for forensics and future re-rank passes. Bounded to 4 KB.
  // #618: same 8-second timeout as the client-id path above.
  const { serializeClientCascade } = await import('./cascade-trace');
  const trace = serializeClientCascade(cascadeResult);
  let insertErr: unknown = null;
  try {
    const rpcPromise2 = supabase.rpc('upsert_primary_identification', {
      p_observation_id: observationId,
      p_scientific_name: correctedName,
      p_taxon_id: null,
      p_confidence: capConfidence(r.source, r.confidence),
      p_source: r.source,
      p_raw_response: trace as unknown as object,
    });
    const timeout2 = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('upsert_primary_identification timeout after 8s')), 8_000)
    );
    const result2 = await Promise.race([rpcPromise2, timeout2]);
    if (result2.error) insertErr = result2.error;
  } catch (err) {
    insertErr = err;
  }

  if (insertErr) {
    const msg = errorMessage(insertErr);
    await db.idQueue.update(observationId, {
      attempts: ((await db.idQueue.get(observationId))?.attempts ?? 0) + 1,
      last_error: 'identification insert failed: ' + msg,
    });
    return;
  }

  // Emit rastrum:photo-praise-refresh after primary_taxon_id is materialised
  // by sync_primary_id_trigger. Keyed by observationId so a page can refresh
  // the badge for only the photos belonging to this observation.
  // Only fires for cascade winners (server-side accepted). Safe to no-op if
  // the user has already navigated away.
  if (typeof window !== 'undefined') {
    const kingdom = (r as { kingdom?: string }).kingdom ?? null;
    const taxonGroup = kingdom === 'Plantae' ? 'plant'
      : kingdom === 'Fungi' ? 'fungus'
      : r.source === 'birdnet_lite' ? 'bird'
      : null;
    window.dispatchEvent(new CustomEvent('rastrum:photo-praise-refresh', {
      detail: { observationId, taxonGroup },
    }));
  }

  // #334: Persist secondary species detections from BirdNET's sliding-window
  // analysis. Each distinct species detected across audio segments gets its
  // own non-primary identification row, enabling the obs-detail page to show
  // "Also detected: ..." and Darwin Core exports to include all species.
  const rawResponse = r.raw as Record<string, unknown> | undefined;
  const allSpecies = rawResponse?.allSpecies as Array<{
    scientific_name: string;
    common_name_en: string | null;
    maxScore: number;
  }> | undefined;

  if (allSpecies && allSpecies.length > 1 && r.source === 'birdnet_lite') {
    const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
    const secondarySpecies = allSpecies
      .filter(sp => sp.scientific_name !== r.scientific_name)
      .slice(0, 4); // Cap at 4 secondary IDs to avoid noise

    for (const sp of secondarySpecies) {
      const correctedSecondary = correctIdentificationName(sp.scientific_name);
      await supabase.from('identifications').insert({
        observation_id: observationId,
        scientific_name: correctedSecondary,
        confidence: sigmoid(sp.maxScore),
        source: 'birdnet_lite',
        is_primary: false,
        raw_response: { secondary_detection: true, max_score: sp.maxScore, common_name_en: sp.common_name_en },
      }).then(({ error }) => {
        if (error) console.warn('[rastrum] secondary BirdNET ID insert failed', correctedSecondary, error.message);
      });
    }
  }

  await db.idQueue.delete(observationId);
}

// Legacy runLocalFallback was replaced by the cascade engine above; the
// Phi-3.5-vision fallback is now a registered plugin (phi-vision.ts).

/**
 * Flush all pending observations. Safe to call on every `online` event.
 *
 * Drafts (sync_status='draft') are intentionally skipped — they're missing
 * required GPS and live local-only until the user adds location and the UI
 * flips them back to 'pending'. See `ux-save-as-draft` in the v1.1 backlog.
 */
/**
 * Wraps the actual outbox flush in a Web Lock so two tabs of the same
 * user can't both walk the queue simultaneously (which double-uploads
 * blobs and can cause UNIQUE conflicts on identifications). Lock is
 * scoped per-origin via navigator.locks. Without the API (Safari before
 * 15.4) flushes still run one at a time within this page: two started
 * together would both read a blob as not yet uploaded and PUT it twice.
 */
export async function syncOutbox(): Promise<SyncResult> {
  const locks = (typeof navigator !== 'undefined' ? (navigator as Navigator & { locks?: LockManager }).locks : undefined);
  if (locks?.request) {
    return await locks.request('rastrum-sync-outbox', { mode: 'exclusive' }, async () => syncOutboxInner());
  }
  return syncOutboxInPage();
}

const syncOutboxInPage = oneAtATime(() => syncOutboxInner());

async function syncOutboxInner(): Promise<SyncResult> {
  const db = getDB();
  const supabase = getSupabase();

  // Auth guard: bail early when there's no valid session. Without this,
  // Supabase queries fail silently with an expired/missing JWT and the
  // UI stays in a loading state indefinitely (#342).
  const session = await getCachedSession();
  if (!session) {
    const noAuth: SyncResult = { synced: 0, failed: 0, skipped_guest: 0, last_error: 'no_session' };
    emit<SyncDoneDetail>(SYNC_EVENTS.done, noAuth);
    return noAuth;
  }

  // Files left by a save that wrote them but not their observation.
  await pruneOrphanBlobs().catch(() => { /* housekeeping only */ });

  // Pending AND error rows both belong in the queue. An 'error' row is one
  // that previously failed (e.g. CORS, network blip); we want manual retry
  // and the auto-retry-on-mount to re-attempt them, not just the never-tried
  // 'pending' rows.
  const waiting = await db.observations
    .where('sync_status').anyOf('pending', 'error')
    .toArray();
  // Saved by another account on this device: this session can't write them
  // (RLS refuses), so they wait here, untouched, for that account instead of
  // turning into errors.
  const queued = waiting.filter((rec) => !isOtherAccount(rec, session.user.id));
  const other_account = waiting.length - queued.length;
  if (!queued.length) {
    const empty: SyncResult = { synced: 0, failed: 0, skipped_guest: 0, other_account, last_error: null };
    emit<SyncDoneDetail>(SYNC_EVENTS.done, empty);
    await announcePendingCount();
    return empty;
  }

  emit(SYNC_EVENTS.start, { total: queued.length });

  let synced = 0, failed = 0, skipped_guest = 0;
  let last_error: string | null = null;

  for (const rec of queued) {
    // Guest rows were saved before the user authenticated. Before skipping,
    // try to upgrade the record to the current authenticated user so it can
    // be synced. The same upgrade runs inside syncOne() but the guard below
    // was skipping guest rows before syncOne() ever ran — meaning observations
    // saved offline before login never synced even after the user logged in.
    if (rec.observer_kind === 'guest') {
      try {
        const session = await getCachedSession();
        if (session?.user?.id) {
          const upgradedData: Observation = {
            ...(rec.data as Observation),
            observerRef: { kind: 'user', id: session.user.id },
          };
          await db.observations.update(rec.id, {
            observer_kind: 'user',
            data: upgradedData,
          });
          // Re-fetch the updated record so syncOne uses the upgraded observer
          const upgraded = await db.observations.get(rec.id);
          if (upgraded) {
            // Saved before its photos were read: it waits for them (photo-date-later.ts).
            const ready = await photosReady(upgraded);
            if (!ready) continue;
            try {
              await syncOne(ready);
              synced++;
              emit<SyncRowDetail>(SYNC_EVENTS.rowDone, { observation_id: rec.id });
              maybeFireSurprise(rec.id);
              void notifyRejectedFiles(rec.id).catch(() => {});
            } catch (err) {
              failed++;
              const msg = errorMessage(err);
              last_error = msg;
              console.warn('[rastrum] syncOne (upgraded guest) failed', rec.id, msg);
              await db.observations.update(rec.id, {
                sync_status: 'error', sync_error: msg,
                sync_attempts: (rec.sync_attempts ?? 0) + 1,
                updated_at: new Date().toISOString(),
              });
              emit<SyncRowDetail>(SYNC_EVENTS.rowFail, { observation_id: rec.id, error: msg });
            }
            continue;
          }
        }
      } catch { /* couldn't upgrade, leave as guest for next sync */ }
      skipped_guest++;
      continue;
    }
    // Saved before its photos were read: it waits until their date (and,
    // for an old photo, a place) is known instead of syncing the save time.
    const ready = await photosReady(rec);
    if (!ready) continue;
    try {
      await syncOne(ready);
      synced++;
      emit<SyncRowDetail>(SYNC_EVENTS.rowDone, { observation_id: rec.id });
      maybeFireSurprise(rec.id);
      void notifyRejectedFiles(rec.id).catch(() => {});
    } catch (err) {
      failed++;
      const msg = errorMessage(err);
      last_error = msg;
      console.warn('[rastrum] syncOne failed', rec.id, msg);
      await db.observations.update(rec.id, {
        sync_status: 'error',
        sync_error: msg,
        sync_attempts: (rec.sync_attempts ?? 0) + 1,
        updated_at: new Date().toISOString(),
      });
      emit<SyncRowDetail>(SYNC_EVENTS.rowFail, { observation_id: rec.id, error: msg });
    }
  }
  if (synced > 0) setLastSyncAt();

  // Telemetry beacon — fire-and-forget after we record any failure. One
  // beacon per syncOutbox call, regardless of how many rows failed; the
  // Edge Function aggregates per (user, error_hash, day). See runbook #2.
  if (failed > 0 && last_error) {
    void sendSyncErrorBeacon({ message: last_error, blob_count: failed });
  }

  // #588 — process the idQueue retry worker before reporting done. Stuck
  // identifications get reattempted with exponential backoff. Cheap when
  // the queue is empty; bounded when it isn't.
  await processIdQueue().catch(err => console.warn('[rastrum] idQueue worker failed', err));

  const result: SyncResult = { synced, failed, skipped_guest, other_account, last_error };
  emit<SyncDoneDetail>(SYNC_EVENTS.done, result);
  await announcePendingCount();
  return result;
}

const MAX_ID_RETRIES = 5;
const RETRY_BACKOFF_MS_BASE = 60_000;
const RETRY_BACKOFF_MS_CAP = 86_400_000;

/** Wait before retry number `attempts + 1`: 60 s × 2^attempts, capped at 1 day (#588). */
export function idRetryBackoffMs(attempts: number): number {
  return Math.min(RETRY_BACKOFF_MS_BASE * Math.pow(2, attempts), RETRY_BACKOFF_MS_CAP);
}

/** Whether a stuck identification has waited out its backoff. */
export function idRetryDue(attempts: number, lastAttemptAt: string | undefined, now: number): boolean {
  const lastAttempt = lastAttemptAt ? Date.parse(lastAttemptAt) : 0;
  return now - lastAttempt >= idRetryBackoffMs(attempts);
}

/**
 * Reattempts stuck identifications. Backoff is 60s × 2^attempts capped
 * at 1 day; after MAX_ID_RETRIES the row is marked `status: 'failed'`
 * and the UI surfaces a "Identification failed" badge with manual retry.
 *
 * Bounded: walks at most 50 rows per call (chosen to keep p99 < 100 ms).
 */
export async function processIdQueue(): Promise<void> {
  const db = getDB();
  const now = Date.now();
  const stuck = await db.idQueue
    .where('attempts').belowOrEqual(MAX_ID_RETRIES)
    .limit(50)
    .toArray();

  for (const row of stuck) {
    if (row.status === 'failed') continue;
    const attempts = row.attempts ?? 0;
    if (!idRetryDue(attempts, row.last_attempt_at, now)) continue;

    await db.idQueue.update(row.observation_id, {
      last_attempt_at: new Date(now).toISOString(),
    });
    try {
      await triggerIdentify(row.observation_id);
      // triggerIdentify writes the identification on success; if the row
      // is still here with the same attempts count it failed silently —
      // bumped via update inside triggerIdentify. If the cascade WON,
      // delete the queue row.
      const fresh = await db.idQueue.get(row.observation_id);
      if (fresh && fresh.attempts === attempts) {
        // No bump → success path completed
        await db.idQueue.delete(row.observation_id);
      } else if (fresh && (fresh.attempts ?? 0) >= MAX_ID_RETRIES) {
        await db.idQueue.update(row.observation_id, { status: 'failed' });
      }
    } catch (err) {
      console.warn('[rastrum] idQueue retry threw', row.observation_id, err);
    }
  }
}

/**
 * sendBeacon only skips the CORS preflight for a safelisted content type;
 * `application/json` is not one, so the browser preflights or drops the
 * beacon. The sync-error Edge Function parses the body as JSON regardless.
 */
export const SYNC_ERROR_BEACON_TYPE = 'text/plain;charset=UTF-8';

const SYNC_ERROR_VERSION_RE = /^[A-Za-z0-9._+-]{1,64}$/;

/** Coerces a build label into the Edge Function's app_version pattern, or null. */
export function sanitizeAppVersion(v: string | undefined | null): string | null {
  if (!v) return null;
  const cleaned = v.replace(/[^A-Za-z0-9._+-]/g, '-').slice(0, 64);
  return SYNC_ERROR_VERSION_RE.test(cleaned) ? cleaned : null;
}

/**
 * Body for the sync-error Edge Function. It rejects unknown keys and
 * out-of-range values with a 400, so every field is clamped to its schema:
 * error_message 1..500 chars, blob_count int 0..10000, sync_attempts 1..1000.
 */
export function buildSyncErrorPayload(opts: {
  message: string;
  blob_count: number;
  user_id: string | null;
  app_version: string | undefined | null;
}): string {
  const message = opts.message.trim() || 'unknown sync error';
  const count = Number.isFinite(opts.blob_count) ? Math.trunc(opts.blob_count) : 0;
  return JSON.stringify({
    user_id: opts.user_id,
    error_message: message.slice(0, 500),
    blob_count: Math.min(Math.max(count, 0), 10_000),
    sync_attempts: 1,
    app_version: sanitizeAppVersion(opts.app_version),
  });
}

export async function sendSyncErrorBeacon(opts: { message: string; blob_count: number }): Promise<void> {
  if (typeof navigator === 'undefined') return;
  try {
    const user = await getCachedUser();
    const supabaseUrl = (import.meta.env.PUBLIC_SUPABASE_URL as string | undefined) ?? '';
    if (!supabaseUrl) return;
    const url = `${supabaseUrl.replace(/\/$/, '')}/functions/v1/sync-error`;
    const body = buildSyncErrorPayload({
      message: opts.message,
      blob_count: opts.blob_count,
      user_id: user?.id ?? null,
      app_version: import.meta.env.PUBLIC_BUILD_VERSION as string | undefined,
    });
    if (typeof navigator.sendBeacon === 'function') {
      navigator.sendBeacon(url, new Blob([body], { type: SYNC_ERROR_BEACON_TYPE }));
    } else {
      fetch(url, {
        method: 'POST', body, keepalive: true,
        headers: { 'content-type': 'application/json' },
      }).catch(() => { /* swallow */ });
    }
  } catch { /* never let telemetry break sync */ }
}

/**
 * Promote any draft observation that now has a real GPS fix back to
 * 'pending', so the outbox flush picks it up. A "real fix" = lat+lng
 * are finite AND not (0,0). Drafts created at (0,0) by the form's
 * fallback path are explicitly excluded.
 */
export async function promoteDraftsWithGps(): Promise<number> {
  const db = getDB();
  const drafts = await db.observations.where('sync_status').equals('draft').toArray();
  let promoted = 0;
  for (const rec of drafts) {
    // A draft saved before its photos were read gets their date and place
    // first, and waits while the reader cannot load.
    if (rec.data?.observedAtPending) {
      const later = await readPhotosLater(rec);
      if (!later.read) continue;
      rec.data = later.rec.data;
    }
    const loc = rec.data?.location;
    const hasFix = loc
      && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)
      && !(loc.lat === 0 && loc.lng === 0);
    if (!hasFix) continue;
    await db.observations.update(rec.id, {
      sync_status: 'pending',
      updated_at: new Date().toISOString(),
    });
    // Mirror the change in the embedded Observation snapshot too — the row
    // marshals through `data` when the sync engine serialises it.
    if (rec.data) {
      rec.data.syncStatus = 'pending';
      await db.observations.update(rec.id, { data: rec.data });
    }
    promoted++;
  }
  if (promoted > 0) await announcePendingCount();
  return promoted;
}

/** Register listeners that auto-flush the outbox when the app is visible/online. */
export function registerSyncTriggers(): void {
  if (typeof window === 'undefined') return;
  const maybeSync = async () => {
    // Promote any drafts whose location got filled in since last visit
    // (manual entry on a previous mount, EXIF GPS recovered from a photo,
    // map-picker click). Without this, drafts stay in limbo even after the
    // user has fixed the missing field.
    await promoteDraftsWithGps().catch(() => { /* draft promotion non-fatal */ });
    if (navigator.onLine) {
      syncOutbox().catch(err => console.warn('[rastrum] sync failed', err));
    }
  };
  window.addEventListener('online', maybeSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') maybeSync();
  });

  // Warn the user before unload while a sync is in flight. Otherwise the
  // browser cancels the XHR PUT mid-upload and the row drops back to
  // 'error' state — the next page mount picks it up via auto-retry, but
  // the user just lost progress on a connection they may not have again.
  // Tracked via the start/done sync events.
  let busy = false;
  window.addEventListener(SYNC_EVENTS.start, () => { busy = true; });
  window.addEventListener(SYNC_EVENTS.done,  () => { busy = false; });
  window.addEventListener('beforeunload', (e: BeforeUnloadEvent) => {
    if (!busy) return;
    e.preventDefault();
    // Most browsers ignore the message and show their own generic prompt
    // ("Leave site? Changes you made may not be saved"), but legacy
    // Chrome/Firefox still honour the returnValue/return-string contract.
    e.returnValue = '';
  });
}
