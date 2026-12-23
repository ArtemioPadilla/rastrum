/**
 * /functions/v1/recompute-user-stats — nightly cron job (M28).
 *
 * Calls public.recompute_user_stats() — a SECURITY DEFINER function that
 * runs a single CTE+UPDATE recomputing denormalized counters
 * (species_count, obs_count_7d, obs_count_30d), the user's centroid_geog,
 * and backfills country_code from region_primary via
 * normalize_country_code() for users where country_code is currently NULL.
 *
 * The aggregate lives in SQL because supabase-js can't run multi-statement
 * CTE+UPDATE; the wrapper is GRANTed to service_role only, and this
 * function authenticates with the auto-injected SUPABASE_SERVICE_ROLE_KEY.
 *
 * Schedule via pg_cron — see docs/specs/infra/cron-schedules.sql.
 * Cron-only; deployed --no-verify-jwt like recompute-streaks/award-badges.
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting, type ErrorSinkClient } from '../_shared/error-reporter.ts';

/**
 * REFRESH each MV through the helper RPC. Errors are per-view and non-fatal
 * (next run retries). This used to chain `.catch()` onto the PostgREST
 * builder, which is only thenable, so every run threw a TypeError after the
 * stats recompute had already succeeded and answered 500.
 *
 * The answer says 'ok' or 'error' per view, nothing more: callers print it
 * (community-backfill.yml), and Actions logs are public. The message goes to
 * function_errors only.
 */
export async function refreshMaterializedViews(
  db: { rpc(fn: string, args: Record<string, unknown>): PromiseLike<{ error: { message: string } | null }> },
  views: readonly string[] = ['mv_user_observation_counts', 'mv_recent_species'],
  sink?: ErrorSinkClient | null,
): Promise<Record<string, 'ok' | 'error'>> {
  const results: Record<string, 'ok' | 'error'> = {};
  for (const mv of views) {
    let message: string | null = null;
    try {
      const { error } = await db.rpc('refresh_materialized_view_safely', { view_name: mv });
      message = error ? (error.message ?? 'error') : null;
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    if (message !== null) {
      console.warn(`[recompute-user-stats] REFRESH MV ${mv} failed (code=mv_refresh_failed)`);
      await recordFunctionError('recompute-user-stats', 'mv_refresh_failed', {
        severity: 'warn',
        context: { view: mv },
        err: message,
        client: sink,
      });
      results[mv] = 'error';
    } else {
      results[mv] = 'ok';
    }
  }
  return results;
}

/** A Postgres SQLSTATE (five characters), or nothing. */
function sqlstate(code: unknown): string | undefined {
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const sink = db as unknown as ErrorSinkClient;

  const started = Date.now();
  const { data, error } = await db.rpc('recompute_user_stats');

  if (error) {
    // The message stays in function_errors; the answer is a code.
    await recordFunctionError('recompute-user-stats', 'recompute_failed', {
      severity: 'error',
      context: { sqlstate: sqlstate((error as { code?: unknown }).code) },
      err: error.message,
      client: sink,
    });
    return new Response(JSON.stringify({ ok: false, error: 'recompute_failed' }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    });
  }

  // #713 — Refresh materialized views after the user-stats recompute so
  // profile pages can query pre-computed aggregates instead of live COUNTs.
  // REFRESH MATERIALIZED VIEW CONCURRENTLY requires the unique indexes on
  // each MV (created in supabase-schema.sql under #713).
  const mvResults = await refreshMaterializedViews(db, undefined, sink);

  return new Response(JSON.stringify({
    ok: true,
    elapsed_ms: Date.now() - started,
    rows_updated: typeof data === 'number' ? data : 0,
    materialized_views: mvResults,
  }), {
    headers: { 'content-type': 'application/json' },
  });
}

// The handler records its own failure with the message; the wrapper would add
// a second, status-only row for the same 500.
serve(withErrorReporting('recompute-user-stats', handler, { report5xx: false }));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
