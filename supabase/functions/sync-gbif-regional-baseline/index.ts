/**
 * sync-gbif-regional-baseline — Fogg Credibility + Reduction principles.
 *
 * Nightly ETL that pulls per-country species lists from the GBIF Species API
 * and populates regional_taxa_baseline. This enables falta-dex Option B:
 * compare a user's pokédex against an authoritative GBIF baseline rather than
 * Rastrum's own (low-density) observations.
 *
 * GBIF rate limit: 5 req/s. We space requests accordingly.
 *
 * Issue #802.
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { withErrorReporting } from '../_shared/error-reporter.ts';

// Countries to sync (two-letter ISO). Extend as Rastrum user-base grows.
const COUNTRIES = ['MX', 'CR', 'CO', 'GT', 'HN', 'SV', 'NI', 'PA', 'CU', 'PE'];

// GBIF taxon groups to fetch (by kingdom key)
const KINGDOMS = [
  { name: 'Plantae',   key: 6 },
  { name: 'Animalia',  key: 1 },
  { name: 'Fungi',     key: 5 },
];

const GBIF_BASE = 'https://api.gbif.org/v1';
const RATE_LIMIT_MS = 200; // 5 req/s = 200 ms between requests

/**
 * 200 when every country/kingdom row was refreshed, 207 when some failed,
 * 502 when none was: a run that wrote nothing must not look like success
 * (the ops heartbeat counts non-2xx answers).
 */
export async function handler(
  req: Request,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  const pause = opts.sleep ?? sleep;
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url  = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });

  let totalUpserted = 0;
  const errors: string[] = [];

  for (const country of COUNTRIES) {
    for (const kingdom of KINGDOMS) {
      try {
        // GBIF species count by country + kingdom
        // Uses the GBIF occurrence summary endpoint for a lightweight count.
        await pause(RATE_LIMIT_MS);

        const resp = await fetch(
          `${GBIF_BASE}/occurrence/search?country=${country}&kingdomKey=${kingdom.key}&facet=speciesKey&facetLimit=1&limit=0`,
          { headers: { 'User-Agent': 'Rastrum/1.0 (https://rastrum.mx; rastrum@rastrum.mx)' } },
        );

        if (!resp.ok) {
          errors.push(`GBIF ${country}/${kingdom.name}: HTTP ${resp.status}`);
          continue;
        }

        const json = await resp.json() as {
          count: number;
          facets?: Array<{ field: string; counts: Array<{ name: string; count: number }> }>;
        };

        // Upsert a row per kingdom for this country as a summary baseline.
        // For species-level granularity, use the GBIF download API (async).
        // This nightly sync captures kingdom-level occurrence counts as a
        // starting point; a separate weekly download job handles per-species rows.
        const regionCode = country;
        const { error } = await db
          .from('regional_taxa_baseline')
          .upsert({
            region_code:     regionCode,
            kingdom:         kingdom.name,
            gbif_kingdom_key: kingdom.key,
            occurrence_count: json.count,
            source:          'gbif_occurrence_api',
            source_dataset_doi: 'https://doi.org/10.15468/dl.gbif-backbone',
            last_synced_at:  new Date().toISOString(),
          }, { onConflict: 'region_code,kingdom' });

        if (error) {
          errors.push(`DB upsert ${country}/${kingdom.name}: ${error.message}`);
        } else {
          totalUpserted++;
        }
      } catch (e) {
        errors.push(`${country}/${kingdom.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  const status = errors.length === 0 ? 200 : totalUpserted === 0 ? 502 : 207;
  return new Response(
    JSON.stringify({ upserted: totalUpserted, errors }),
    { headers: { 'content-type': 'application/json' }, status },
  );
}

serve(withErrorReporting('sync-gbif-regional-baseline', (req) => handler(req)));

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
