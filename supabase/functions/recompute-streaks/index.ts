/**
 * /functions/v1/recompute-streaks — nightly cron job.
 *
 * Calls the public.recompute_streak() SQL function for every user who's
 * opted into gamification. Cheap on small populations; switch to a paged
 * scan when MAU > 100K.
 *
 * Schedule via Supabase pg_cron:
 *   SELECT cron.schedule('streaks-nightly', '5 7 * * *',
 *     $$ SELECT net.http_post(
 *          url := 'https://<project>.supabase.co/functions/v1/recompute-streaks',
 *          headers := '{"Authorization":"Bearer <anon>"}'::jsonb
 *        ) $$);
 */
import { serve } from '@std/http/server';
import { createClient } from '@supabase/supabase-js';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { withErrorReporting } from '../_shared/error-reporter.ts';

/**
 * 200 only when every opted-in user's streak was recomputed. A failed read
 * or any failed recompute answers 500 with the counts, so the run shows up
 * in the ops heartbeat (non-2xx and function_errors) instead of as success.
 */
export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;
  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });

  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: users, error: readError } = await db
    .from('users')
    .select('id')
    .eq('gamification_opt_in', true);
  if (readError) return json({ error: 'users_read_failed', processed: 0 }, 500);

  let processed = 0;
  let failed = 0;
  for (const u of users ?? []) {
    const { error } = await db.rpc('recompute_streak', { p_user_id: u.id });
    if (error) failed++; else processed++;
  }
  const total = users?.length ?? 0;
  return json(
    failed > 0 ? { error: 'recompute_failed', processed, failed, total } : { processed, total },
    failed > 0 ? 500 : 200,
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

serve(withErrorReporting('recompute-streaks', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
