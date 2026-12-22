/**
 * retry-unidentified — cron-triggered Edge Function
 *
 * Retries identification for synced observations that don't have a primary
 * taxon yet. Refactored for #590 to coordinate with the client-side idQueue
 * retry worker (#588): we now SKIP obs whose observer was recently active —
 * those will retry client-side with the full plugin cascade (MegaDetector,
 * BirdNET, on-device EfficientNet, BYO key Claude). The cron's job is to
 * be a fallback for dormant users only.
 *
 * Behaviour:
 *   - Skip when the owner was active in the last 7 days.
 *   - Cap at MAX_AGE_DAYS (30) — older obs flip to identification_status
 *     'abandoned' (one UPDATE per run, independent of the batch) so
 *     /console/identifications/ can flag them for human ID.
 *   - Pass user_hint derived from evidence_type to bias PlantNet vs Claude.
 *   - Sends the batch to the identify EF concurrently (each call capped at
 *     IDENTIFY_TIMEOUT_MS, below pg_net's 120 s) and waits for the answers;
 *     classifyIdentifyAnswer says what each one means. A row counts as
 *     identified only when identify says it was saved. A failed write, no
 *     engine configured, a 5xx, a timeout or no answer is recorded and
 *     makes the run answer 500; nothing recognised, an unusable photo (4xx)
 *     or a row deleted meanwhile is not a failure of the run.
 *   - Every row picked is marked identify_retried_at before anything is
 *     sent; picks go never-tried / longest-ago first and skip rows tried in
 *     the last RETRY_AFTER_HOURS, so skipped or failing rows cannot fill
 *     every batch or be re-sent to identify every run.
 *   - Answers 500 when a read or write it depends on failed.
 */

import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { deriveHint } from './_helpers.ts';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';

const BATCH_SIZE = 20;
/** Per identify call; the batch runs concurrently, under pg_net's 120 s. */
const IDENTIFY_TIMEOUT_MS = 90_000;

export type IdentifyOutcome = 'identified' | 'no_result' | 'unusable' | 'gone' | 'not_saved' | 'identify_failed';

/** What one identify answer means for this run (only not_saved and identify_failed fail it). */
export function classifyIdentifyAnswer(status: number, body: unknown): IdentifyOutcome {
  if (status >= 500) return 'identify_failed';
  // 4xx: this row's input (an unreadable or missing photo, a bad request) —
  // not something the next run would get right.
  if (status >= 400) return 'unusable';
  if (!body || typeof body !== 'object') return 'identify_failed';
  const b = body as { persisted?: boolean; persist_skipped_reason?: string; error?: string };
  if (b.persisted === true) return 'identified';
  if (b.persisted === false) return b.persist_skipped_reason === 'observation_not_found' ? 'gone' : 'not_saved';
  // No result: nothing recognised, unless no engine could be used at all.
  if (b.error === 'no_id_engine_available') return 'identify_failed';
  return 'no_result';
}
const MIN_AGE_MINUTES = 10;
const SKIP_ACTIVE_USER_DAYS = 7;
const MAX_AGE_DAYS = 30;
/** A row is not picked again for this long after a try (see identify_retried_at). */
const RETRY_AFTER_HOURS = 24;

export async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405 });
  }

  const denied = requireCronSecret(req);
  if (denied) return denied;

  const supabaseUrl  = Deno.env.get('SUPABASE_URL') ?? '';
  const serviceRole  = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
  if (!supabaseUrl || !serviceRole) {
    return new Response(JSON.stringify({ error: 'missing env' }), { status: 500 });
  }

  const db = createClient(supabaseUrl, serviceRole, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const cutoffMin = new Date(Date.now() - MIN_AGE_MINUTES * 60 * 1000).toISOString();
  const cutoffMax = new Date(Date.now() - MAX_AGE_DAYS * 86_400_000).toISOString();
  const activeCutoff = new Date(Date.now() - SKIP_ACTIVE_USER_DAYS * 86_400_000).toISOString();
  const retryBefore = new Date(Date.now() - RETRY_AFTER_HOURS * 3_600_000).toISOString();

  // Abandon everything past MAX_AGE_DAYS in one statement, whatever the
  // batch below picks: a backlog of old rows must not wait behind new ones.
  const { data: abandonedRows, error: abandonError } = await db
    .from('observations')
    .update({ identification_status: 'abandoned' })
    .eq('sync_status', 'synced')
    .is('primary_taxon_id', null)
    .neq('identification_status', 'abandoned')
    .lt('observed_at', cutoffMax)
    .select('id');
  if (abandonError) {
    console.error('[retry-unidentified] abandon update failed');
    return new Response(JSON.stringify({ error: 'abandon_failed' }), { status: 500 });
  }
  const abandoned = abandonedRows?.length ?? 0;

  const { data: obs, error } = await db
    .from('observations')
    .select('id, observer_id, evidence_type, observed_at')
    .eq('sync_status', 'synced')
    .is('primary_taxon_id', null)
    .neq('identification_status', 'abandoned')
    .gte('observed_at', cutoffMax)
    .lt('observed_at', cutoffMin)
    .or(`identify_retried_at.is.null,identify_retried_at.lt.${retryBefore}`)
    .order('identify_retried_at', { ascending: true, nullsFirst: true })
    .order('observed_at', { ascending: false })
    .limit(BATCH_SIZE);

  if (error) {
    console.error('[retry-unidentified] query failed', error.message);
    return new Response(JSON.stringify({ error: error.message }), { status: 500 });
  }

  if (!obs || obs.length === 0) {
    return new Response(JSON.stringify({ queued: 0, abandoned }), {
      headers: { 'content-type': 'application/json' },
    });
  }

  // Mark the whole batch first: if the mark cannot be written, send nothing,
  // or the same rows would be sent again on every run.
  const { error: markError } = await db.from('observations')
    .update({ identify_retried_at: new Date().toISOString() })
    .in('id', obs.map((o) => o.id));
  if (markError) {
    console.error('[retry-unidentified] could not mark the batch');
    return new Response(JSON.stringify({ error: 'mark_failed' }), { status: 500 });
  }

  const identifyUrl = `${supabaseUrl}/functions/v1/identify`;
  let queued = 0;
  let skippedActive = 0;
  let failed = 0;
  const calls: Promise<IdentifyOutcome>[] = [];

  for (const o of obs) {
    if (o.observer_id) {
      const { data: ownerRow, error: ownerError } = await db
        .from('users')
        .select('last_active_at')
        .eq('id', o.observer_id)
        .maybeSingle();
      if (ownerError) { failed++; continue; }
      if (ownerRow?.last_active_at && ownerRow.last_active_at > activeCutoff) {
        skippedActive++;
        continue;
      }
    }

    const { data: media, error: mediaError } = await db
      .from('media_files')
      .select('url, media_type')
      .eq('observation_id', o.id)
      .is('deleted_at', null)
      .order('is_primary', { ascending: false })
      .limit(1)
      .maybeSingle();

    if (mediaError) { failed++; continue; }
    if (!media?.url) continue;

    const hint = deriveHint(o.evidence_type as string | null);
    calls.push(fetch(identifyUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(IDENTIFY_TIMEOUT_MS),
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${serviceRole}`,
      },
      body: JSON.stringify({
        observation_id: o.id,
        image_url: media.url,
        cascade: true,
        user_hint: hint,
        force_provider: hint === 'plant' ? 'plantnet' : undefined,
      }),
    }).then(async (res) => classifyIdentifyAnswer(res.status, await res.json().catch(() => null)))
      .catch((): IdentifyOutcome => 'identify_failed'));

    queued++;
  }

  const outcomes = await Promise.all(calls);
  const count = (o: IdentifyOutcome) => outcomes.filter((x) => x === o).length;
  const identified = count('identified');
  const notSaved = count('not_saved');
  const identifyFailed = count('identify_failed');
  const unusable = count('unusable');
  if (notSaved + identifyFailed > 0) {
    await recordFunctionError('retry-unidentified', 'identify_not_saved', {
      severity: 'error', context: { not_saved: notSaved, identify_failed: identifyFailed },
    });
  }

  console.log(`[retry-unidentified] queued=${queued} identified=${identified} not_saved=${notSaved} identify_failed=${identifyFailed} abandoned=${abandoned} skipped_active=${skippedActive} failed=${failed}/${obs.length}`);
  return new Response(JSON.stringify({
    queued, identified, not_saved: notSaved, identify_failed: identifyFailed, unusable,
    abandoned, skipped_active: skippedActive, failed, total_found: obs.length,
  }), {
    status: failed + notSaved + identifyFailed > 0 ? 500 : 200,
    headers: { 'content-type': 'application/json' },
  });
}

serve(withErrorReporting('retry-unidentified', handler));
