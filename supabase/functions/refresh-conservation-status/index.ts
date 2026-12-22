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
 *     with gbif_taxon_key IS NOT NULL (NULL iucn_category prioritised).
 *     Auth: X-Cron-Secret only.
 *   • **delta**   `{ backfill: false }` or empty body — processes taxa where
 *     iucn_category IS NULL OR conservation_synced_at < NOW() - INTERVAL '30 days'.
 *     Auth: X-Cron-Secret only.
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
 * Returns: { ok, enriched, attempted, iucn_set, errors? }
 */

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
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

serve(withErrorReporting('refresh-conservation-status', async (req) => {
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
  const supabase: SupabaseClient = createClient(supabaseUrl, serviceKey);

  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* empty body is fine */ }

  const isBackfill = body.backfill === true;
  const limit      = Math.min(Number(body.limit ?? BATCH_DEFAULT), BATCH_MAX);

  // Fetch taxa to process
  let query = supabase
    .from('taxa')
    .select('id, scientific_name, gbif_taxon_key, iucn_category')
    .not('gbif_taxon_key', 'is', null)
    .limit(limit);

  if (!isBackfill) {
    // Delta: only stale or missing
    query = query.or('iucn_category.is.null,conservation_synced_at.lt.' +
      new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString());
  } else {
    // Backfill: prioritise rows with NULL iucn_category
    query = query.order('iucn_category', { ascending: true, nullsFirst: true });
  }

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
        await supabase
          .from('taxa')
          .update({ conservation_synced_at: new Date().toISOString() })
          .eq('id', taxon.id);
      }
    } catch (e) {
      errors.push(`${taxon.scientific_name}: ${String(e)}`);
    }

    // Rate-limit GBIF calls
    await new Promise(r => setTimeout(r, RATE_DELAY_MS));
  }

  const result: Record<string, unknown> = {
    ok: true,
    enriched,
    attempted: taxa.length,
    iucn_set,
  };
  if (errors.length) result.errors = errors;

  return new Response(JSON.stringify(result), {
    headers: { 'Content-Type': 'application/json' },
  });
}));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
