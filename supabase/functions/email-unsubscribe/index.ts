/**
 * /functions/v1/email-unsubscribe — public (no JWT) unsubscribe endpoint.
 *
 * The digest footer links to the /{en,es} unsubscribe page, which asks the
 * reader to confirm and then POSTs here, so a mail scanner that opens the
 * link changes nothing.
 *
 *   POST { uid, token }  → verifies HMAC-SHA256(uid + 'weekly-digest') under
 *                          UNSUBSCRIBE_SECRET and turns the "Weekly digest"
 *                          email toggle off (notification_prefs.email.
 *                          weekly_digest = false), keeping the rest.
 *                          200 { ok: true } | 400 invalid_request |
 *                          403 invalid_token | 503 not_configured | 500 error
 *   GET  ?uid&token[&lang] → 302 to that page (links that pointed here).
 *
 * Deployed with --no-verify-jwt (the reader is not signed in): the HMAC is
 * the authorization. A missing UNSUBSCRIBE_SECRET fails closed.
 *
 * Issue #868: Weekly email digest for inactive users.
 */

import { serve } from 'https://deno.land/std@0.224.0/http/server.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7';
import { withErrorReporting } from '../_shared/error-reporter.ts';
import { UNSUBSCRIBE_PATHS, verifyUnsubscribeToken } from '../_shared/unsubscribe-token.ts';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
  'Access-Control-Max-Age': '86400',
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS_HEADERS, 'content-type': 'application/json' } });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });

  if (req.method === 'GET') {
    const q = new URL(req.url).searchParams;
    const lang = q.get('lang') === 'es' ? 'es' : 'en';
    const target = new URL(`https://rastrum.org${UNSUBSCRIBE_PATHS[lang]}`);
    for (const k of ['uid', 'token']) {
      const v = q.get(k);
      if (v) target.searchParams.set(k, v);
    }
    return new Response(null, { status: 302, headers: { Location: target.toString() } });
  }

  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);

  const secret = Deno.env.get('UNSUBSCRIBE_SECRET') ?? '';
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  const serviceRole = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!secret || !supabaseUrl || !serviceRole) {
    console.warn('[email-unsubscribe] not configured');
    return json({ error: 'not_configured' }, 503);
  }

  let body: { uid?: unknown; token?: unknown };
  try { body = await req.json(); } catch { return json({ error: 'invalid_request' }, 400); }
  const uid = typeof body?.uid === 'string' ? body.uid : '';
  const token = typeof body?.token === 'string' ? body.token : '';
  if (!uid || !token) return json({ error: 'invalid_request' }, 400);

  if (!(await verifyUnsubscribeToken(uid, token, secret))) return json({ error: 'invalid_token' }, 403);

  // Turn off the same switch Profile → Notifications shows ("Weekly digest"),
  // so the settings page reflects it and the user can turn it back on there.
  // One SQL statement (digest_unsubscribe) changes only that key.
  const db = createClient(supabaseUrl, serviceRole, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: done, error } = await db.rpc('digest_unsubscribe', { p_uid: uid });
  if (error) {
    console.warn('[email-unsubscribe] update failed');
    return json({ error: 'error' }, 500);
  }
  if (done !== true) return json({ error: 'invalid_token' }, 403);
  return json({ ok: true }, 200);
}

serve(withErrorReporting('email-unsubscribe', handler));
