/**
 * /functions/v1/plantnet-monitor — daily PlantNet quota probe.
 *
 * Reads PlantNet's `/v2/usage` endpoint with the project's API key and
 * upserts a row in `public.api_usage` keyed by (date, provider). Cron runs
 * at 23:55 UTC so we capture the day before it rolls over.
 *
 * Optional: when PLANTNET_QUOTA_WEBHOOK_URL is set and usage > 80% of the
 * remaining quota, post a single message to the webhook (Slack/Discord
 * compatible payload). The function is gated behind that secret so a
 * forgotten / leaked webhook doesn't ping a stranger's channel.
 *
 * Schedule via `pg_cron` — see docs/specs/infra/cron-schedules.sql.
 *
 * Required env vars (set via `supabase secrets set`):
 *   PLANTNET_API_KEY              PlantNet v2 API key (operator project key)
 *   SUPABASE_SERVICE_ROLE_KEY     Bypasses RLS to upsert into api_usage
 *   SUPABASE_URL                  Supabase project URL
 *
 * Optional:
 *   PLANTNET_QUOTA_WEBHOOK_URL    Slack/Discord webhook for >80% alerts
 *   PLANTNET_QUOTA_WARN_PERCENT   Used-% at which a warn row is written
 *                                 (default 80)
 *
 * Alerts no longer depend on the optional webhook (S11): crossing the
 * threshold writes a function_errors row (code=plantnet_quota_low,
 * severity=warn), and a failed usage probe or api_usage write is an
 * error row, so the monitor can't go blind without anyone seeing it.
 */
import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';

const FN = 'plantnet-monitor';
const DEFAULT_WARN_PERCENT = 80;

/** Used-% threshold from env; falls back to 80 on unset or nonsense. */
export function warnPercent(): number {
  const raw = Number(Deno.env.get('PLANTNET_QUOTA_WARN_PERCENT'));
  return Number.isFinite(raw) && raw > 0 && raw <= 100 ? raw : DEFAULT_WARN_PERCENT;
}

/** Pure: should today's usage raise a warning? Only meaningful with a
 *  positive quota; a missing one is reported separately as unparsed. */
export function isQuotaLow(quota: number, remaining: number, thresholdPercent: number): boolean {
  if (!(quota > 0) || !Number.isFinite(remaining)) return false;
  const usedPct = ((quota - remaining) / quota) * 100;
  return usedPct >= thresholdPercent;
}

interface PlantNetUsage {
  remaining: number;
  quota: number;
  // PlantNet's /v2/usage shape isn't formally documented; the function
  // tolerates extra fields so the operator can probe and add columns later.
  [k: string]: unknown;
}

async function fetchPlantNetUsage(apiKey: string): Promise<PlantNetUsage | null> {
  const res = await fetch(
    `https://my-api.plantnet.org/v2/usage?api-key=${encodeURIComponent(apiKey)}`,
  );
  if (!res.ok) return null;
  return (await res.json()) as PlantNetUsage;
}

async function postWebhook(url: string, message: string): Promise<void> {
  // Slack and Discord both accept `{ "text": "…" }` / `{ "content": "…" }`.
  // We send both keys so the same secret works regardless.
  await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: message, content: message }),
  });
}

export async function handler(req: Request): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const apiKey = Deno.env.get('PLANTNET_API_KEY');
  if (!url || !role) return new Response('Function not configured', { status: 500 });
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'no_plantnet_key', skipped: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  const usage = await fetchPlantNetUsage(apiKey);
  if (!usage) {
    await recordFunctionError(FN, 'plantnet_usage_failed', { severity: 'error' });
    return new Response(JSON.stringify({ error: 'plantnet_usage_failed' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  const quota = Number(usage.quota ?? 0);
  const remaining = Number(usage.remaining ?? 0);
  const used = Math.max(0, quota - remaining);
  const percent = quota > 0 ? used / quota : 0;

  const today = new Date().toISOString().slice(0, 10);
  const db = createClient(url, role, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await db.from('api_usage').upsert(
    {
      date: today,
      provider: 'plantnet',
      used,
      quota,
      remaining,
      raw: usage,
    },
    { onConflict: 'date,provider' },
  );
  if (error) {
    await recordFunctionError(FN, 'api_usage_upsert_failed', {
      severity: 'error',
      context: { provider: 'plantnet' },
      err: error.message,
    });
  }

  const threshold = warnPercent();
  if (!(quota > 0) || !Number.isFinite(remaining)) {
    // /v2/usage isn't formally documented: if its shape drifts the monitor
    // would read 0/0 forever and never warn. Say so instead.
    await recordFunctionError(FN, 'plantnet_usage_unparsed', { severity: 'warn' });
  } else if (isQuotaLow(quota, remaining, threshold)) {
    await recordFunctionError(FN, 'plantnet_quota_low', {
      severity: 'warn',
      context: { used, quota, remaining, threshold_percent: threshold },
    });
  }

  // Optional alert path — only fires when the operator opted in by setting
  // the webhook secret. > 80% of quota used == "tell me" threshold.
  const webhook = Deno.env.get('PLANTNET_QUOTA_WEBHOOK_URL');
  if (webhook && percent >= 0.8) {
    const pct = Math.round(percent * 100);
    await postWebhook(
      webhook,
      `Rastrum: PlantNet daily quota at ${pct}% (${used} / ${quota}). Remaining: ${remaining}.`,
    ).catch(() => { /* swallow webhook errors — alerts are best-effort */ });
  }

  return new Response(
    JSON.stringify({ provider: 'plantnet', used, quota, remaining, percent, db_error: error?.message ?? null }),
    { headers: { 'content-type': 'application/json' } },
  );
}

serve(withErrorReporting('plantnet-monitor', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
