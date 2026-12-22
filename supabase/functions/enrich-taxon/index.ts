/**
 * /functions/v1/enrich-taxon — fill taxon fields the identify cascade can't.
 *
 * Fills only EMPTY columns of a taxa row (never overwrites a value):
 *   - lineage kingdom→genus, from GBIF /species/match;
 *   - gbif_taxon_key: the accepted usage key, only for an EXACT/FUZZY match
 *     with confidence >= 90 (else left NULL);
 *   - common_name_es / common_name_en, from GBIF vernacular names;
 *   - description_es / description_en, from the Wikipedia REST summary, with
 *     description_<lang>_source_url and description_<lang>_license
 *     ('CC BY-SA 4.0') for attribution.
 * Logic lives in _shared/taxon-enrichment.ts. Every attempt stamps
 * taxa.enrich_attempted_at; the batch skips rows attempted in the last 30 days.
 *
 * Two modes (selected by request body):
 *
 * 1. **Single**:  { taxon_id?: uuid, scientific_name?: string }
 *    Enriches one taxon. Used as a fire-and-forget call from the `identify`
 *    EF after a new taxon row is upserted.
 *    Authentication: X-Cron-Secret OR a same-project service-role JWT.
 *
 * 2. **Batch**:   { batch: true, limit?: number }
 *    Sweeps up to `limit` (default 100, capped at 500) taxa rows missing any
 *    of those fields, in series with a 220 ms pause between outbound requests
 *    (GBIF asks <= 5 req/s), and stops starting new rows after ~100 s.
 *    Authentication: X-Cron-Secret only.
 *
 * Cron-only contract: deployed --no-verify-jwt; access gated by the
 * X-Cron-Secret header (or a service-role bearer for the single-mode
 * fire-and-forget call from identify).
 *
 * Returns: { ok, enriched: number, attempted: number, errors?: string[] }
 */
import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { needsEnrichment, planEnrichment, type TaxonRow } from '../_shared/taxon-enrichment.ts';
import { withErrorReporting } from '../_shared/error-reporter.ts';

const GBIF_RATE_DELAY_MS = 220; // ~4.5 req/s — under GBIF's polite ceiling
const BATCH_LIMIT_DEFAULT = 100;
const BATCH_LIMIT_MAX     = 500;
// Up to four outbound requests per taxon now (GBIF match, GBIF vernacular
// names, Wikipedia es + en); stop starting new taxa past this budget so a
// batch returns well inside the Edge Function wall-clock limit. The rest
// are picked up by the next run.
const BATCH_TIME_BUDGET_MS = 100_000;
// A taxon whose lookups found nothing is retried at most this often.
const RETRY_AFTER_DAYS = 30;
const TAXON_COLUMNS =
  'id, scientific_name, kingdom, phylum, class, "order", family, genus, gbif_taxon_key, '
  + 'common_name_es, common_name_en, description_es, description_en, enrich_attempted_at';
const MISSING_ANY =
  'kingdom.is.null,genus.is.null,gbif_taxon_key.is.null,common_name_es.is.null,'
  + 'common_name_en.is.null,description_es.is.null,description_en.is.null';

type SinglePayload = { taxon_id?: string; scientific_name?: string };
type BatchPayload  = { batch: true; limit?: number };
type Payload = SinglePayload | BatchPayload;

function isBatch(p: Payload): p is BatchPayload {
  return (p as BatchPayload).batch === true;
}

function authOk(req: Request): boolean {
  const expected = Deno.env.get('CRON_SECRET');
  const sentSecret = req.headers.get('x-cron-secret');
  if (expected && sentSecret === expected) return true;
  // Allow service-role JWT for the identify EF's fire-and-forget call:
  // the secret hop is redundant when the caller already has the role key.
  const auth = req.headers.get('authorization') ?? '';
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (role && auth === `Bearer ${role}`) return true;
  return false;
}


async function selectOne(db: SupabaseClient, payload: SinglePayload): Promise<TaxonRow | null> {
  if (payload.taxon_id) {
    const { data, error } = await db.from('taxa')
      .select(TAXON_COLUMNS)
      .eq('id', payload.taxon_id)
      .maybeSingle();
    if (error) throw new Error(`taxa read failed (${error.code ?? 'no code'})`);
    return (data as unknown as TaxonRow) ?? null;
  }
  if (payload.scientific_name) {
    const { data, error } = await db.from('taxa')
      .select(TAXON_COLUMNS)
      .eq('scientific_name', payload.scientific_name)
      .maybeSingle();
    if (error) throw new Error(`taxa read failed (${error.code ?? 'no code'})`);
    return (data as unknown as TaxonRow) ?? null;
  }
  return null;
}

async function selectBatch(db: SupabaseClient, limit: number): Promise<TaxonRow[]> {
  const capped = Math.max(1, Math.min(BATCH_LIMIT_MAX, limit | 0));
  // Rows missing any enrichable field, never attempted or last attempted
  // more than RETRY_AFTER_DAYS ago, so a name GBIF / Wikipedia cannot
  // resolve is not retried on every run. Never-attempted rows first.
  //
  // Empty-string `scientific_name` rows would just waste lookups; skip them
  // so the run's attempted/enriched counters stay meaningful.
  const retryBefore = new Date(Date.now() - RETRY_AFTER_DAYS * 86_400_000).toISOString();
  const { data, error } = await db.from('taxa')
    .select(TAXON_COLUMNS)
    .or(`and(enrich_attempted_at.is.null,or(${MISSING_ANY})),`
      + `and(enrich_attempted_at.lt.${retryBefore},or(${MISSING_ANY}))`)
    .not('scientific_name', 'is', null)
    .neq('scientific_name', '')
    .order('enrich_attempted_at', { ascending: true, nullsFirst: true })
    .limit(capped);
  // A failed read is not "nothing to enrich": the run must not report 0 done.
  if (error) throw new Error(`taxa batch read failed (${error.code ?? 'no code'})`);
  return ((data as unknown as TaxonRow[]) ?? []);
}

function attemptedRecently(row: TaxonRow): boolean {
  if (!row.enrich_attempted_at) return false;
  return Date.now() - Date.parse(row.enrich_attempted_at) < RETRY_AFTER_DAYS * 86_400_000;
}

// Fills only empty columns (see planEnrichment). The attempt is recorded only
// when GBIF answered, so a timeout or 5xx is retried on the next run instead
// of waiting RETRY_AFTER_DAYS. gbif_taxon_key is UNIQUE: when another taxon
// already holds the key it is left NULL, not fatal.
async function enrichOne(db: SupabaseClient, row: TaxonRow): Promise<{ ok: boolean; reason?: string }> {
  const plan = await planEnrichment(row, { pause: () => sleep(GBIF_RATE_DELAY_MS) });
  const patch: Record<string, unknown> = { ...plan.update };
  if (plan.gbifAnswered) patch.enrich_attempted_at = new Date().toISOString();
  if (Object.keys(patch).length === 0) return { ok: false, reason: `GBIF unavailable for "${row.scientific_name}"` };
  const { error } = await db.from('taxa')
    .update(patch)
    .eq('id', row.id);
  if (error) return { ok: false, reason: error.message };
  if (plan.gbifKey != null) {
    const { error: keyErr } = await db.from('taxa')
      .update({ gbif_taxon_key: plan.gbifKey })
      .eq('id', row.id)
      .is('gbif_taxon_key', null);
    if (keyErr && (keyErr as { code?: string }).code !== '23505') {
      return { ok: false, reason: keyErr.message };
    }
  }
  const filled = Object.keys(plan.update).length + (plan.gbifKey != null ? 1 : 0);
  return filled > 0 ? { ok: true } : { ok: false, reason: `nothing found for "${row.scientific_name}"` };
}

async function sleep(ms: number): Promise<void> { return new Promise<void>(r => setTimeout(r, ms)); }

export async function handler(req: Request): Promise<Response> {
  if (!authOk(req)) return new Response('forbidden', { status: 403 });

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  const db = createClient(url, role, { auth: { persistSession: false } });

  let payload: Payload;
  try {
    payload = (await req.json()) as Payload;
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'invalid JSON' }), {
      status: 400, headers: { 'content-type': 'application/json' },
    });
  }

  const started = Date.now();
  const errors: string[] = [];
  let attempted = 0;
  let enriched = 0;

  if (isBatch(payload)) {
    const rows = await selectBatch(db, payload.limit ?? BATCH_LIMIT_DEFAULT);
    for (const row of rows) {
      if (Date.now() - started > BATCH_TIME_BUDGET_MS) break;
      attempted++;
      const r = await enrichOne(db, row);
      if (r.ok) enriched++;
      else if (r.reason) errors.push(r.reason);
      await sleep(GBIF_RATE_DELAY_MS);
    }
  } else {
    const row = await selectOne(db, payload as SinglePayload);
    if (!row) {
      return new Response(JSON.stringify({ ok: false, error: 'taxon not found' }), {
        status: 404, headers: { 'content-type': 'application/json' },
      });
    }
    // identify calls this on every identification: do nothing for a taxon
    // that is complete or was tried within RETRY_AFTER_DAYS.
    if (!needsEnrichment(row) || attemptedRecently(row)) {
      return new Response(JSON.stringify({
        ok: true, elapsed_ms: Date.now() - started, attempted: 0, enriched: 0, skipped: true,
      }), { headers: { 'content-type': 'application/json' } });
    }
    attempted = 1;
    const r = await enrichOne(db, row);
    if (r.ok) enriched = 1;
    else if (r.reason) errors.push(r.reason);
  }

  return new Response(JSON.stringify({
    ok: true,
    elapsed_ms: Date.now() - started,
    attempted,
    enriched,
    errors: errors.length ? errors.slice(0, 20) : undefined,
  }), { headers: { 'content-type': 'application/json' } });
}

serve(withErrorReporting('enrich-taxon', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
