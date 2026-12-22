/**
 * /functions/v1/refresh-conservation-status — IUCN ETL pipeline (#550)
 *
 * Refreshes taxa.iucn_category (IUCN Red List category as published by
 * GBIF) for all taxa with a non-NULL gbif_taxon_key.
 *
 * taxa.nom059_status is not written here: it comes from the official
 * NOM-059 list in public.nom059_species, applied by the
 * taxa_conservation_privacy trigger (docs/runbooks/sensitive-species.md).
 *
 * Two modes:
 *   • **backfill** `{ backfill: true, limit?: number }` — processes all taxa
 *     with gbif_taxon_key IS NOT NULL. Auth: X-Cron-Secret only.
 *   • **delta**   `{ backfill: false }` or empty body — processes taxa never
 *     checked or last checked more than 30 days ago
 *     (conservation_synced_at). Auth: X-Cron-Secret only.
 *
 * Both take never-asked / longest-ago-asked taxa first
 * (conservation_attempted_at, marked for the whole batch before GBIF is
 * asked), so successive runs move through the table and a taxon whose
 * request keeps failing goes to the back. A taxon with no IUCN category
 * counts as checked once GBIF answered; it is not re-asked every run.
 *
 * Both modes are idempotent: they UPSERT only when a value has changed.
 *
 * IUCN source: GBIF Species API (free, no auth),
 * /v1/species/{key}/iucnRedListCategory — IUCN Red List categories as GBIF
 * publishes them (see _shared/iucn.ts).
 *
 * A GBIF request that fails leaves the stored category as it is; only a
 * successful answer (a category, or none) is written.
 *
 * Scheduled: monthly via pg_cron (see schema migration at the end of
 * docs/specs/infra/supabase-schema.sql — #550 cron entry).
 *
 * Returns: { ok, enriched, attempted, iucn_set, errors? }; 502 with ok:false
 * when every taxon in the batch failed, 500 when the batch could not be read
 * or marked.
 */

import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { fetchIucnCategory } from '../_shared/iucn.ts';

// ── Auth ──────────────────────────────────────────────────────────────────────

function authOk(req: Request): boolean {
  const expected = Deno.env.get('CRON_SECRET');
  const sent     = req.headers.get('x-cron-secret');
  return !!(expected && sent === expected);
}

// ── Main handler ──────────────────────────────────────────────────────────────

const RATE_DELAY_MS   = 220; // ~4.5 req/s — GBIF polite limit
const BATCH_DEFAULT   = 100;
const BATCH_MAX       = 500;
const MARK_CHUNK      = 100;

export async function handler(
  req: Request,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  const pause = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  if (req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Origin':  '*',
        'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'authorization, x-cron-secret, content-type',
      },
    });
  }

  if (!authOk(req)) {
    return new Response(JSON.stringify({ ok: false, error: 'unauthorized' }), {
      status: 401, headers: { 'Content-Type': 'application/json' },
    });
  }

  const supabaseUrl  = Deno.env.get('SUPABASE_URL')!;
  const serviceKey   = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const supabase: SupabaseClient = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }

  const isBackfill = body.backfill === true;
  const limit      = Math.min(Number(body.limit ?? BATCH_DEFAULT), BATCH_MAX);

  // Fetch taxa to process
  let query = supabase
    .from('taxa')
    .select('id, scientific_name, gbif_taxon_key, iucn_category')
    .not('gbif_taxon_key', 'is', null);

  if (!isBackfill) {
    // Delta: never checked, or checked more than 30 days ago
    query = query.or('conservation_synced_at.is.null,conservation_synced_at.lt.' +
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
  }
  query = query
    .order('conservation_attempted_at', { ascending: true, nullsFirst: true })
    .limit(limit);

  const { data: taxa, error: fetchErr } = await query;
  if (fetchErr) {
    return new Response(JSON.stringify({ ok: false, error: fetchErr.message }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }
  if (!taxa || taxa.length === 0) {
    return new Response(JSON.stringify({ ok: true, enriched: 0, attempted: 0, iucn_set: 0 }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  // Mark the batch first, so the next run starts after it even if this one
  // stops part-way or GBIF keeps failing for some of these taxa.
  // In chunks: a 500-row backfill would put ~18 KB of ids in one URL.
  const ids = (taxa as Array<{ id: string }>).map((t) => t.id);
  const attemptedAt = new Date().toISOString();
  let markErr: unknown = null;
  for (let i = 0; i < ids.length && !markErr; i += MARK_CHUNK) {
    ({ error: markErr } = await supabase
      .from('taxa')
      .update({ conservation_attempted_at: attemptedAt })
      .in('id', ids.slice(i, i + MARK_CHUNK)));
  }
  if (markErr) {
    return new Response(JSON.stringify({ ok: false, error: 'mark_failed' }), {
      status: 500, headers: { 'Content-Type': 'application/json' },
    });
  }

  const errors: string[] = [];
  let enriched  = 0;
  let iucn_set  = 0;

  for (const taxon of taxa as Array<{
    id: string;
    scientific_name: string;
    gbif_taxon_key: number;
    iucn_category: string | null;
  }>) {
    try {
      const newIucn = await fetchIucnCategory(taxon.gbif_taxon_key);
      const changed = newIucn !== taxon.iucn_category;

      if (changed) {
        const { error: updErr } = await supabase
          .from('taxa')
          .update({
            iucn_category:          newIucn,
            conservation_synced_at: new Date().toISOString(),
          })
          .eq('id', taxon.id);

        if (updErr) {
          errors.push(`${taxon.scientific_name}: ${updErr.message}`);
        } else {
          enriched++;
          iucn_set++;
        }
      } else {
        // Still bump the sync timestamp so we don't re-check for 30 days
        const { error: bumpErr } = await supabase
          .from('taxa')
          .update({ conservation_synced_at: new Date().toISOString() })
          .eq('id', taxon.id);
        if (bumpErr) errors.push(`${taxon.scientific_name}: ${bumpErr.message}`);
      }
    } catch (e) {
      errors.push(`${taxon.scientific_name}: ${String(e)}`);
    }

    // Rate-limit GBIF calls
    await pause(RATE_DELAY_MS);
  }

  const allFailed = errors.length >= taxa.length;
  const result: Record<string, unknown> = {
    ok: !allFailed,
    enriched,
    attempted: taxa.length,
    iucn_set,
  };
  if (errors.length) result.errors = errors;

  return new Response(JSON.stringify(result), {
    status: allFailed ? 502 : 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

serve(withErrorReporting('refresh-conservation-status', (req) => handler(req)));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
