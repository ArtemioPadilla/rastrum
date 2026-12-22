/**
 * /functions/v1/weekly-digest — hourly cron Edge Function.
 *
 * OFF until the owner turns it on: the admin-console feature flag
 * `weeklyDigest` (app_feature_flags, default false) and UNSUBSCRIBE_SECRET
 * must both be set; otherwise every run answers 200 with sent: 0 before any
 * recipient query or send.
 *
 * When on: users with email notifications on, the "weekly digest" email
 * toggle on (notification_prefs.email.weekly_digest, default on) and no
 * observation in 7 days (digest_recipients) get one digest a week, on
 * Monday at 14:00 their time, never twice within six days (schedule.ts).
 *
 * Issue #868: Weekly email digest for inactive users.
 *
 * Schedule via pg_cron (see docs/specs/infra/supabase-schema.sql):
 *   SELECT cron.schedule('weekly-digest', '0 * * * *', $$...$$);
 */

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { requireCronSecret } from '../_shared/cron-auth.ts';
import { sendEmail } from '../_shared/email.ts';
import { renderDigest, DigestData, DigestUser } from '../_shared/render-digest.ts';
import { signUnsubscribeToken } from '../_shared/unsubscribe-token.ts';
import { isDigestDue, MIN_DAYS_BETWEEN_DIGESTS, observationShareUrl } from './schedule.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import { checkResendBudget, emailErrorCode, recordResendSends } from '../_shared/email-budget.ts';

// ---------------------------------------------------------------------------
// Types matching DB rows
// ---------------------------------------------------------------------------

interface UserRow {
  id: string;
  display_name: string | null;
  email: string;
  preferred_language: string | null;
  country_code: string | null;
  timezone: string | null;
  last_digest_sent_at: string | null;
}

/** The admin-console flag that turns the digest on (off by default). */
export const DIGEST_FLAG = 'weeklyDigest';
const TOP_TAXA = 50;

function toLanguage(raw: string | null): 'en' | 'es' {
  return raw === 'es' ? 'es' : 'en';
}

/** Resend refused the message (or no API key): nothing went out. */
export function certainlyNotSent(result: { skipped?: boolean; error?: string }): boolean {
  if (result.skipped) return true;
  const m = /^resend_(\d{3})/.exec(result.error ?? '');
  if (!m) return false;
  const status = Number(m[1]);
  return status >= 400 && status < 500 && status !== 408 && status !== 409;
}

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

// ---------------------------------------------------------------------------
// Main handler
// ---------------------------------------------------------------------------

export function handler(req: Request): Promise<Response> {
  return runDigest(req, new Date());
}

/** The handler with the clock passed in (tests). */
export async function runDigest(req: Request, now: Date): Promise<Response> {
  const denied = requireCronSecret(req);
  if (denied) return denied;

  // Every digest must carry a working unsubscribe link: without the secret,
  // send nothing (before any query). 200, not an error: the hourly cron
  // would otherwise raise an ops alert every hour while the digest is off
  // on purpose.
  const unsubscribeSecret = Deno.env.get('UNSUBSCRIBE_SECRET') ?? '';
  if (!unsubscribeSecret) {
    return new Response(JSON.stringify({ sent: 0, disabled: 'unsubscribe_secret_missing' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  const url = Deno.env.get('SUPABASE_URL');
  const role = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !role) {
    return new Response(JSON.stringify({ error: 'Function not configured' }), { status: 500 });
  }

  const db = createClient(url, role);

  // Off until the owner turns it on (Console → Feature flags → weeklyDigest).
  // Checked before any recipient query or send.
  const { data: flag, error: flagError } = await db
    .from('app_feature_flags').select('value').eq('key', DIGEST_FLAG).maybeSingle();
  if (flagError) {
    console.warn('[weekly-digest] feature flag read failed');
    return new Response(JSON.stringify({ error: 'flag_read_failed' }), { status: 500 });
  }
  if ((flag as { value?: boolean } | null)?.value !== true) return ok({ sent: 0, disabled: 'flag_off' });

  // Recipients: email on, the digest toggle in notification settings on,
  // inactive for 7 days (digest_recipients). Due now: Monday 14:00 their
  // time, not sent in the last six days (schedule.ts).
  const { data: users, error: usersError } = await db.rpc('digest_recipients');
  if (usersError) {
    console.warn('[weekly-digest] digest_recipients failed');
    return new Response(JSON.stringify({ error: 'recipients_failed' }), { status: 500 });
  }
  const targetUsers = ((users ?? []) as UserRow[]).filter((u) => isDigestDue(now, u.timezone, u.last_digest_sent_at));

  let sent = 0;
  let failed = 0;
  const failureCodes: Record<string, number> = {};
  if (targetUsers.length === 0) return ok({ total_eligible: 0, sent: 0, failed: 0 });

  // S11: Resend allows 100/day. Warn before this hour's batch would go
  // over; sending itself is unchanged.
  await checkResendBudget(db, 'weekly-digest', targetUsers.length);

  // ── Shared for every recipient ───────────────────────────────────────────
  const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const { count: totalObsWeek, error: totalError } = await db
    .from('observations')
    .select('id', { count: 'exact', head: true })
    .eq('sync_status', 'synced').eq('hidden', false)
    .gte('created_at', weekAgo);
  const { count: newSpeciesWeek, error: speciesError } = await db
    .from('observations')
    .select('primary_taxon_id', { count: 'exact', head: true })
    .eq('sync_status', 'synced').eq('hidden', false)
    .gte('created_at', weekAgo)
    .not('primary_taxon_id', 'is', null);
  const community_stats = { total_obs_week: totalObsWeek ?? 0, new_species_week: newSpeciesWeek ?? 0 };

  // Most-observed taxa (taxon_rarity), for the "missing species" suggestion.
  const { data: topRaw, error: topError } = await db
    .from('taxon_rarity').select('taxon_id').order('obs_count', { ascending: false }).limit(TOP_TAXA);
  const topIds = ((topRaw ?? []) as Array<{ taxon_id: string }>).map((r) => r.taxon_id);
  const taxonNames = new Map<string, { scientific_name: string; common_name_en: string | null; common_name_es: string | null }>();
  let taxaError: unknown = null;
  if (topIds.length > 0) {
    const { data: taxa, error } = await db.from('taxa').select('id, scientific_name, common_name_en, common_name_es').in('id', topIds);
    taxaError = error;
    for (const t of (taxa ?? []) as Array<{ id: string; scientific_name: string; common_name_en: string | null; common_name_es: string | null }>) {
      taxonNames.set(t.id, t);
    }
  }

  // A digest with wrong shared numbers cannot be corrected (the claim lasts
  // six days): if any shared read failed, send nothing; the next hour retries.
  if (totalError || speciesError || topError || taxaError) {
    console.warn('[weekly-digest] shared reads failed; nothing sent');
    return new Response(JSON.stringify({ error: 'shared_reads_failed' }), { status: 500 });
  }

  for (const u of targetUsers) {
    try {
      const lang = toLanguage(u.preferred_language);

      // ── Recent public observations by people they follow (top 3) ─────────
      const { data: followRows } = await db
        .from('follows').select('followee_id').eq('follower_id', u.id).eq('status', 'accepted');
      const followees = ((followRows ?? []) as Array<{ followee_id: string }>).map((r) => r.followee_id);
      let follower_obs: DigestData['follower_obs'] = [];
      if (followees.length > 0) {
        // Same rows obs_public_read shows anyone (the service role bypasses RLS).
        const { data: obsRows } = await db
          .from('observations')
          .select('id, observer_id, observed_at, primary_taxon_id')
          .in('observer_id', followees)
          .eq('sync_status', 'synced').eq('hidden', false)
          .or('obscure_level.eq.none,location_obscured.not.is.null')
          .not('primary_taxon_id', 'is', null)
          .order('observed_at', { ascending: false })
          .limit(3);
        const rows = (obsRows ?? []) as Array<{ id: string; observer_id: string; observed_at: string; primary_taxon_id: string }>;
        const [{ data: names }, { data: people }] = await Promise.all([
          db.from('taxa').select('id, scientific_name').in('id', rows.map((r) => r.primary_taxon_id)),
          db.from('users').select('id, display_name, username').in('id', rows.map((r) => r.observer_id)),
        ]);
        const nameOf = new Map(((names ?? []) as Array<{ id: string; scientific_name: string }>).map((t) => [t.id, t.scientific_name]));
        const personOf = new Map(((people ?? []) as Array<{ id: string; display_name: string | null; username: string | null }>)
          .map((p) => [p.id, p.display_name ?? p.username ?? '']));
        follower_obs = rows.map((r) => ({
          scientific_name: nameOf.get(r.primary_taxon_id) ?? '',
          observer_name: personOf.get(r.observer_id) ?? '',
          observed_at: r.observed_at,
          share_url: observationShareUrl(r.id),
        })).filter((o) => o.scientific_name !== '');
      }

      // ── A common species they have not recorded yet ─────────────────────
      let missing_species: DigestData['missing_species'] = [];
      if (topIds.length > 0) {
        const { data: mine } = await db
          .from('observations').select('primary_taxon_id').eq('observer_id', u.id).in('primary_taxon_id', topIds);
        const seen = new Set(((mine ?? []) as Array<{ primary_taxon_id: string }>).map((r) => r.primary_taxon_id));
        const pick = topIds.find((id) => !seen.has(id) && taxonNames.has(id));
        if (pick) {
          const t = taxonNames.get(pick)!;
          missing_species = [{
            scientific_name: t.scientific_name,
            common_name: lang === 'es' ? (t.common_name_es ?? t.common_name_en) : t.common_name_en,
          }];
        }
      }

      // ── Unsubscribe token (the footer link carries uid + token) ───────────
      const unsubToken = await signUnsubscribeToken(u.id, unsubscribeSecret);

      // ── Render & send ─────────────────────────────────────────────────────
      const digestUser: DigestUser = {
        id: u.id,
        display_name: u.display_name,
        email: u.email,
        preferred_language: lang,
        country_code: u.country_code,
      };

      const digestData: DigestData = {
        user: digestUser,
        follower_obs,
        missing_species,
        community_stats,
        rank_delta: null, // not implemented in v1
      };

      // Inject real HMAC token into rendered HTML/text
      const rendered = renderDigest(digestData);
      const finalHtml = rendered.html.replace(/PLACEHOLDER/g, unsubToken);
      const finalText = rendered.text.replace(/PLACEHOLDER/g, unsubToken);

      // Claim the send first: mark last_digest_sent_at only if it is still
      // older than six days. A run that cannot claim (another run did, or
      // the mark failed) sends nothing, so retries can never send twice.
      const claimAt = new Date().toISOString();
      const claimBefore = new Date(now.getTime() - MIN_DAYS_BETWEEN_DIGESTS * 24 * 60 * 60 * 1000).toISOString();
      const { data: claimed, error: claimError } = await db
        .from('users')
        .update({ last_digest_sent_at: claimAt })
        .eq('id', u.id)
        .or(`last_digest_sent_at.is.null,last_digest_sent_at.lt."${claimBefore}"`)
        .select('id');
      if (claimError) {
        failed++;
        failureCodes.claim_failed = (failureCodes.claim_failed ?? 0) + 1;
        continue;
      }
      if (!claimed || claimed.length === 0) continue;

      const result = await sendEmail({
        to: u.email,
        subject: rendered.subject,
        html: finalHtml,
        text: finalText,
      });

      if (result.ok) {
        sent++;
      } else {
        // Release the claim (so the next hour retries) only when the email
        // certainly was not sent. After a network error or a 5xx it may have
        // gone out: keep the claim, a missed digest beats a duplicate.
        if (certainlyNotSent(result)) {
          await db.from('users').update({ last_digest_sent_at: u.last_digest_sent_at })
            .eq('id', u.id).eq('last_digest_sent_at', claimAt);
        }
        if (!result.skipped) {
          failed++;
          const code = emailErrorCode(result.error);
          failureCodes[code] = (failureCodes[code] ?? 0) + 1;
          // Over Resend's quota or rate limit: the rest of this run would
          // fail the same way. Stop; the next hour retries.
          if (code === 'resend_429') break;
        }
      }
    } catch {
      // Counts and codes only: no recipient ids or addresses in logs.
      failed++;
      failureCodes.exception = (failureCodes.exception ?? 0) + 1;
      console.warn('[weekly-digest] digest for one recipient failed');
    }
  }

  await recordResendSends(db, 'weekly-digest', sent);
  if (failed > 0) {
    // The run still answers 200 (pg_cron can't tell), so the failures go
    // where the heartbeat looks. Counts and codes only, no recipients.
    await recordFunctionError('weekly-digest', 'digest_send_failed', {
      severity: 'error',
      context: { failed, sent, eligible: targetUsers.length, reasons: failureCodes },
    });
  }

  return new Response(
    JSON.stringify({
      total_eligible: targetUsers.length,
      sent,
      failed,
      ...(failed > 0 ? { reasons: failureCodes } : {}),
    }),
    { headers: { 'content-type': 'application/json' } }
  );
}

serve(withErrorReporting('weekly-digest', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
