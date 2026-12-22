import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { detectKind, detectAnyKind, validateAnthropicCredential } from '../_shared/anthropic-validate.ts';
import { decryptCredential } from '../_shared/sponsorship.ts';
import { assertValidModel, isAllowedEndpoint, type CredentialKind } from '../_shared/vision-provider.ts';
import { recordFunctionError, withErrorReporting } from '../_shared/error-reporter.ts';
import { isNoRow } from '../_shared/no-row.ts';
import { defaultClaudeModel } from '../_shared/model-config.ts';

const SUPABASE_URL            = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE   = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SPONSORSHIPS_CRON_TOKEN = Deno.env.get('SPONSORSHIPS_CRON_TOKEN');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-rastrum-build, x-http-method-override',
  'Access-Control-Max-Age': '86400',
};

/**
 * Claude subscription tokens (sk-ant-oat…) are not accepted: a sponsorship
 * needs an Anthropic API key. Stored ones are kept but no longer used.
 */
export function isSubscriptionToken(kind: string | null | undefined, secret?: string): boolean {
  return kind === 'oauth_token' || (typeof secret === 'string' && secret.trim().startsWith('sk-ant-oat'));
}

function subscriptionTokenRefused(): Response {
  return jsonResponse(400, {
    error: 'subscription_token_not_accepted',
    hint: 'Claude subscription tokens cannot be used for sponsoring. Add an Anthropic API key (sk-ant-api03-…).',
  });
}

function jsonResponse(status: number, body: unknown): Response {
  // Per Fetch spec, statuses 101/103/204/205/304 are "null body status" —
  // constructing `new Response(JSON.stringify(...), { status: 204 })` throws
  // "Response with null body status cannot have body", which the outer
  // try/catch then surfaces as a 500. Drop the body for those statuses.
  if (status === 204 || status === 205 || status === 304 || status === 101 || status === 103) {
    return new Response(null, { status, headers: CORS_HEADERS });
  }
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...CORS_HEADERS },
  });
}

async function withUser(req: Request): Promise<{ userId: string } | Response> {
  const auth = req.headers.get('authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return jsonResponse(401, { error: 'no_auth' });
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);
  const { data, error } = await supabase.auth.getUser(auth.slice('Bearer '.length));
  if (error || !data.user) return jsonResponse(401, { error: 'invalid_token' });
  return { userId: data.user.id };
}

function withCronToken(req: Request): boolean {
  if (!SPONSORSHIPS_CRON_TOKEN) return false;
  const auth = req.headers.get('authorization') ?? '';
  return auth === `Bearer ${SPONSORSHIPS_CRON_TOKEN}`;
}

const UUID_RE = /^[0-9a-f-]{36}$/;

type DbError = { message: string; code?: string; details?: string | null } | null;

/**
 * .single() reports "no row" as an error, and Postgres rejects an id that is
 * not a uuid (22P02): both are a 404. Anything else, more than one row
 * included, is a failure.
 */
function readFailed(error: DbError): boolean {
  return !!error && !isNoRow(error) && error.code !== '22P02';
}

/** The answer depends on this read or write: say it failed (codes only in the log). */
function dbFailed(code: string, error: DbError): Response {
  console.error(`[sponsorships] ${code} (${error?.code ?? 'no code'})`);
  return jsonResponse(500, { error: code });
}

/** A write the answer does not depend on: kept visible in function_errors. */
async function noteFailedWrite(code: string, error: DbError, actorId: string | null): Promise<void> {
  if (!error) return;
  console.warn(`[sponsorships] ${code} (${error.code ?? 'no code'})`);
  await recordFunctionError('sponsorships', code, { severity: 'warn', actorId, context: { pg_code: error.code ?? null } });
}

async function writeAudit(supabase: SupabaseClient, row: Record<string, unknown> & { actor_id: string | null }): Promise<void> {
  const { error } = await supabase.from('admin_audit').insert(row);
  await noteFailedWrite('audit_insert_failed', error, row.actor_id);
}

// Map a CredentialKind to the matching ai_provider enum. Server keeps
// the two consistent so downstream resolvers (resolve_sponsorship) can
// dispatch by either column.
const KIND_TO_PROVIDER: Record<string, string> = {
  api_key:        'anthropic',
  oauth_token:    'anthropic',
  bedrock:        'bedrock',
  openai_api_key: 'openai',
  azure_openai:   'azure_openai',
  gemini_api_key: 'gemini',
  vertex_ai:      'vertex_ai',
};

// Provider-specific minimal liveness probe shared by /credentials/:id/test
// (encrypted secret out of Vault) and /credentials/validate (raw secret
// from the Add-credential modal). For Bedrock / Azure / Vertex we'd need
// the full JSON envelope to sign — out of scope for v1, returns
// `test_not_supported_for_provider` so the UI can hint instead.
async function probeCredential(kind: string, secret: string, model: string): Promise<{ ok: boolean; latency_ms: number; error: string | null }> {
  const t0 = Date.now();
  try {
    if (kind === 'api_key') {
      const { pickAuthHeader } = await import('../_shared/sponsorship.ts');
      const headers = { ...pickAuthHeader(kind, secret), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } as Record<string,string>;
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST', headers,
        body: JSON.stringify({ model: model.includes('/') ? model : `${model}-20251001`, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
      });
      const ok = r.status !== 401 && r.status !== 403;
      return { ok, latency_ms: Date.now() - t0, error: ok ? null : `HTTP ${r.status}` };
    }
    if (kind === 'openai_api_key') {
      const r = await fetch('https://api.openai.com/v1/models', { headers: { 'Authorization': `Bearer ${secret}` } });
      return { ok: r.ok, latency_ms: Date.now() - t0, error: r.ok ? null : `HTTP ${r.status}` };
    }
    if (kind === 'gemini_api_key') {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(secret)}`);
      return { ok: r.ok, latency_ms: Date.now() - t0, error: r.ok ? null : `HTTP ${r.status}` };
    }
    return { ok: true, latency_ms: Date.now() - t0, error: 'test_not_supported_for_provider' };
  } catch (e) {
    return { ok: false, latency_ms: Date.now() - t0, error: (e as Error).message };
  }
}

export async function handler(req: Request): Promise<Response> {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  // Wrap the entire handler so unhandled throws still return CORS headers.
  // Without this, Deno returns a bare 500 with no Access-Control-* headers
  // and the browser reports a generic "Failed to fetch" instead of the real error.
  try {

  // Support X-HTTP-Method-Override for environments that block DELETE/PUT (mobile carriers)
  const methodOverride = req.headers.get('X-HTTP-Method-Override');
  const method = (methodOverride === 'DELETE' || methodOverride === 'PATCH' || methodOverride === 'PUT')
    ? methodOverride
    : req.method;
  const url = new URL(req.url);
  const path = url.pathname.replace(/^\/sponsorships/, '') || '/';

  // ───────────── Heartbeat (cron-only) ─────────────
  if (method === 'POST' && path === '/heartbeat') {
    if (!withCronToken(req)) return jsonResponse(401, { error: 'no_cron_token' });
    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
    const { data: stale, error: staleErr } = await supabase
      .from('sponsor_credentials')
      .select('id, vault_secret_id, user_id, label, kind')
      .is('revoked_at', null)
      .or(`validated_at.is.null,validated_at.lt.${sevenDaysAgo}`)
      .eq('kind', 'api_key')
      .limit(50);
    if (staleErr) return dbFailed('heartbeat_read_failed', staleErr);

    const results: Array<{ id: string; ok: boolean; error?: string }> = [];
    let writeFailures = 0;
    for (const cred of (stale ?? []) as Array<{ id: string; vault_secret_id: string; kind: 'api_key' }>) {
      try {
        const secret = await decryptCredential(supabase, cred.vault_secret_id);
        const result = await validateAnthropicCredential(secret, cred.kind);
        if (result.valid) {
          const { error: markErr } = await supabase.from('sponsor_credentials')
            .update({ validated_at: new Date().toISOString() })
            .eq('id', cred.id);
          await noteFailedWrite('mark_validated_failed', markErr, null);
          if (markErr) writeFailures++;
          results.push(markErr ? { id: cred.id, ok: false, error: 'mark_validated_failed' } : { id: cred.id, ok: true });
        } else {
          // Pause first: a revoked credential is not picked up again, so it is
          // revoked only once its sponsorships are paused.
          const { error: pauseErr } = await supabase.from('sponsorships').update({
            status: 'paused', paused_reason: 'cred:invalid', paused_at: new Date().toISOString(),
          }).eq('credential_id', cred.id);
          const { error: revokeErr } = pauseErr ? { error: null } : await supabase.from('sponsor_credentials')
            .update({ revoked_at: new Date().toISOString() })
            .eq('id', cred.id);
          await noteFailedWrite('heartbeat_revoke_failed', pauseErr ?? revokeErr, null);
          if (pauseErr || revokeErr) writeFailures++;
          results.push({ id: cred.id, ok: false, error: pauseErr || revokeErr ? 'revoke_failed' : result.error });
        }
      } catch (e) {
        results.push({ id: cred.id, ok: false, error: (e as Error).message });
      }
    }
    return jsonResponse(writeFailures > 0 ? 500 : 200, { processed: results.length, results, write_failures: writeFailures });
  }

  // ───────────── User-gated endpoints ─────────────
  const ctx = await withUser(req);
  if (ctx instanceof Response) return ctx;

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE);

  // POST /credentials
  if (method === 'POST' && path === '/credentials') {
    const body = await req.json().catch(() => ({}));
    const {
      label, secret,
      kind: kindHint,
      preferred_model: preferredModel,
      endpoint,
    } = body as {
      label?: string; secret?: string;
      kind?: string; preferred_model?: string; endpoint?: string | null;
    };
    if (!label || !secret) return jsonResponse(400, { error: 'label_and_secret_required' });
    if (label.length < 1 || label.length > 64) return jsonResponse(400, { error: 'label_length_1_64' });

    // Trust the client's explicit kind for ambiguous prefixes (Bedrock /
    // Azure / Vertex JSON envelopes) but fall back to prefix sniffing.
    const kind = (kindHint && kindHint in KIND_TO_PROVIDER) ? kindHint : detectAnyKind(secret);
    if (isSubscriptionToken(kind, secret)) return subscriptionTokenRefused();
    if (!kind) return jsonResponse(400, { error: 'unrecognized_secret_prefix' });
    const provider = KIND_TO_PROVIDER[kind];

    // Validate preferred_model against registered providers (#669).
    // Free-text would silently fail later at consume_pool_slot();
    // surfacing here returns the accepted list for the client to echo.
    if (preferredModel) {
      try {
        assertValidModel(kind as CredentialKind, preferredModel);
      } catch (e) {
        return jsonResponse(400, { error: 'invalid_model', valid: (e as Error & { valid?: readonly string[] }).valid ?? [] });
      }
    }

    // Photos and coordinates go to this endpoint: only the provider's own
    // hosts (or, for Bedrock / Vertex, a region name) are accepted.
    if (endpoint && (endpoint.length > 512 || !isAllowedEndpoint(kind as CredentialKind, endpoint))) {
      return jsonResponse(400, { error: 'invalid_endpoint' });
    }

    // Only validate Anthropic API keys at creation time.
    // Other providers (OpenAI, Gemini, Bedrock, Azure, Vertex) are stored as-is —
    // they'll fail at identify-time if invalid, which gives a clearer error.
    if (kind === 'api_key') {
      // Pass kind explicitly — older / non-`sk-ant-api03-` Anthropic
      // prefixes get rejected by the validator's own detect otherwise.
      const validation = await validateAnthropicCredential(secret, kind);
      if (!validation.valid) return jsonResponse(400, { error: 'validation_failed', detail: validation.error });
    }

    const { data: vaultRow, error: vaultErr } = await supabase.rpc('create_vault_secret', {
      p_secret: secret, p_name: `sponsor_credential:${ctx.userId}:${label}`,
    });
    if (vaultErr || !vaultRow) return jsonResponse(500, { error: 'vault_insert_failed', detail: vaultErr?.message });

    const insertRow: Record<string, unknown> = {
      user_id:         ctx.userId,
      provider,
      kind,
      label,
      vault_secret_id: vaultRow as string,
      validated_at:    new Date().toISOString(),
    };
    if (preferredModel && preferredModel.length >= 1 && preferredModel.length <= 64) {
      insertRow.preferred_model = preferredModel;
    }
    if (endpoint) insertRow.endpoint = endpoint;

    const { data: cred, error: insErr } = await supabase
      .from('sponsor_credentials')
      .insert(insertRow)
      .select('id, label, provider, kind, preferred_model, endpoint, validated_at, created_at')
      .single();
    if (insErr) {
      const { error: cleanupErr } = await supabase.rpc('delete_vault_secret', { p_secret_id: vaultRow });
      await noteFailedWrite('vault_cleanup_failed', cleanupErr, ctx.userId);
      // Postgres unique violation (sponsor_credentials_user_id_label_key)
      // — surface a friendly 409 so the client can prompt for a rename
      // instead of dumping the raw "duplicate key value" message.
      if (insErr.code === '23505') {
        return jsonResponse(409, { error: 'label_already_in_use', detail: `A credential with the label "${label}" already exists. Pick a different label or delete the existing one from your credentials list.` });
      }
      return jsonResponse(500, { error: 'credential_insert_failed', detail: insErr.message });
    }

    await writeAudit(supabase, {
      actor_id:    ctx.userId,
      op:          'ai_credential_create',
      target_type: 'sponsor_credential',
      target_id:   cred?.id ?? null,
      reason:      'user_created_credential',
      after:       { label, kind, provider, preferred_model: preferredModel ?? null },
    });
    return jsonResponse(201, cred);
  }

  // POST /credentials/validate — probe a secret WITHOUT saving (Test
  // button in the Add-credential modal).
  if (method === 'POST' && path === '/credentials/validate') {
    const body = await req.json().catch(() => ({}));
    const { secret, kind: kindHint, preferred_model: preferredModel } = body as {
      secret?: string; kind?: string; preferred_model?: string;
    };
    if (!secret) return jsonResponse(400, { error: 'secret_required' });
    const kind = (kindHint && kindHint in KIND_TO_PROVIDER) ? kindHint : detectAnyKind(secret);
    if (isSubscriptionToken(kind, secret)) return subscriptionTokenRefused();
    if (!kind) return jsonResponse(400, { error: 'unrecognized_secret_prefix' });
    const model = (preferredModel && preferredModel.length > 0) ? preferredModel : defaultClaudeModel();
    const result = await probeCredential(kind, secret, model);
    return jsonResponse(200, result);
  }

  // GET /credentials
  if (method === 'GET' && path === '/credentials') {
    const { data, error } = await supabase
      .from('sponsor_credentials')
      .select('id, label, provider, kind, preferred_model, validated_at, last_used_at, revoked_at, created_at, use_personally')
      .eq('user_id', ctx.userId)
      .order('created_at', { ascending: false });
    if (error) {
      console.error('[sponsorships] GET /credentials failed:', JSON.stringify({ code: error.code, message: error.message, details: error.details, hint: error.hint }));
      return jsonResponse(500, { error: 'list_failed', detail: error.message, hint: error.hint });
    }
    return jsonResponse(200, data ?? []);
  }

  // POST /credentials/:id/test — validate credential is working right now
  {
    const m = path.match(/^\/credentials\/([0-9a-f-]{36})\/test$/);
    if (m && method === 'POST') {
      const credId = m[1];
      const { data: cred, error: credErr } = await supabase
        .from('sponsor_credentials')
        .select('user_id, vault_secret_id, kind, provider, preferred_model')
        .eq('id', credId).single();
      if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
      if (!cred || (cred as { user_id: string }).user_id !== ctx.userId) {
        return jsonResponse(404, { error: 'not_found' });
      }
      const t0 = Date.now();
      try {
        const secret = await decryptCredential(supabase, (cred as { vault_secret_id: string }).vault_secret_id);
        const kind = (cred as { kind: string }).kind as import('../_shared/anthropic-validate.ts').AnyCredentialKind;
        if (isSubscriptionToken(kind)) return subscriptionTokenRefused();
        const provider = (cred as { provider: string }).provider;
        const model = (cred as { preferred_model: string }).preferred_model ?? defaultClaudeModel();

        // Provider-specific minimal ping
        let testOk = false;
        let testError: string | undefined;

        if (provider === 'anthropic' || kind === 'api_key') {
          const { pickAuthHeader } = await import('../_shared/sponsorship.ts');
          const headers = { ...pickAuthHeader(kind, secret), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' } as Record<string,string>;
          const r = await fetch('https://api.anthropic.com/v1/messages', {
            method: 'POST', headers,
            body: JSON.stringify({ model: model.includes('/') ? model : `${model}-20251001`, max_tokens: 1, messages: [{ role: 'user', content: 'hi' }] }),
          });
          testOk = r.status !== 401 && r.status !== 403;
          if (!testOk) testError = `HTTP ${r.status}`;
        } else if (provider === 'openai' || kind === 'openai_api_key') {
          const r = await fetch('https://api.openai.com/v1/models', {
            headers: { 'Authorization': `Bearer ${secret}` },
          });
          testOk = r.ok;
          if (!testOk) testError = `HTTP ${r.status}`;
        } else if (provider === 'gemini' || kind === 'gemini_api_key') {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${secret}`);
          testOk = r.ok;
          if (!testOk) testError = `HTTP ${r.status}`;
        } else {
          // Bedrock, Azure, Vertex — can't easily test without full config
          testOk = true;
          testError = 'test_not_supported_for_provider';
        }

        const latency_ms = Date.now() - t0;
        if (testOk) {
          const { error: markErr } = await supabase.from('sponsor_credentials').update({ validated_at: new Date().toISOString() }).eq('id', credId);
          await noteFailedWrite('mark_validated_failed', markErr, ctx.userId);
        }
        return jsonResponse(200, { ok: testOk, latency_ms, error: testError ?? null });
      } catch (e) {
        return jsonResponse(200, { ok: false, latency_ms: Date.now() - t0, error: (e as Error).message });
      }
    }
  }

  // POST /credentials/:id/rotate
  {
    const m = path.match(/^\/credentials\/([0-9a-f-]{36})\/rotate$/);
    if (m && method === 'POST') {
      const credId = m[1];
      const { data: cred, error: credErr } = await supabase
        .from('sponsor_credentials').select('user_id, vault_secret_id, label, endpoint')
        .eq('id', credId).single();
      if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
      if (!cred || (cred as { user_id: string }).user_id !== ctx.userId) {
        return jsonResponse(404, { error: 'not_found' });
      }
      const body = await req.json().catch(() => ({}));
      const { secret } = body as { secret?: string };
      if (!secret) return jsonResponse(400, { error: 'secret_required' });
      const kind = detectAnyKind(secret);
      if (isSubscriptionToken(kind, secret)) return subscriptionTokenRefused();
      if (!kind) return jsonResponse(400, { error: 'unrecognized_secret_prefix' });
      // The stored endpoint has to suit the new secret's kind; refuse before
      // anything is written to Vault.
      if (!isAllowedEndpoint(kind as CredentialKind, (cred as { endpoint: string | null }).endpoint)) {
        return jsonResponse(400, { error: 'invalid_endpoint' });
      }
      // Validate only Anthropic keys at rotate time
      if (kind === 'api_key') {
        const validation = await validateAnthropicCredential(secret);
        if (!validation.valid) return jsonResponse(400, { error: 'validation_failed', detail: validation.error });
      }

      const { data: newSecretId, error: vaultErr } = await supabase.rpc('create_vault_secret', {
        p_secret: secret,
        p_name: `sponsor_credential:${ctx.userId}:${(cred as { label: string }).label}:rotated:${Date.now()}`,
      });
      if (vaultErr || !newSecretId) return jsonResponse(500, { error: 'vault_insert_failed', detail: vaultErr?.message });

      const { error: updErr } = await supabase
        .from('sponsor_credentials')
        .update({ vault_secret_id: newSecretId, kind, validated_at: new Date().toISOString() })
        .eq('id', credId);
      if (updErr) return jsonResponse(500, { error: 'rotate_failed', detail: updErr.message });

      // The new secret is in place; the old one is unreferenced. If its
      // deletion fails it is recorded, so it can be removed later.
      const { error: oldSecretErr } = await supabase.rpc('delete_vault_secret', { p_secret_id: (cred as { vault_secret_id: string }).vault_secret_id });
      await noteFailedWrite('old_vault_secret_delete_failed', oldSecretErr, ctx.userId);

      // The rotation is done; sponsorships paused for the old key stay
      // paused if this fails, and the sponsor can unpause them.
      const { error: resumeErr } = await supabase
        .from('sponsorships')
        .update({ status: 'active', paused_reason: null, paused_at: null, updated_at: new Date().toISOString() })
        .eq('credential_id', credId)
        .eq('status', 'paused')
        .eq('paused_reason', 'cred:invalid');
      await noteFailedWrite('resume_sponsorships_failed', resumeErr, ctx.userId);

      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_credential_rotate',
        target_type: 'sponsor_credential',
        target_id:   credId,
        reason:      'user_rotated_credential',
      });
      return jsonResponse(200, { ok: true });
    }
  }

  // DELETE /credentials/:id
  {
    const m = path.match(/^\/credentials\/([0-9a-f-]{36})$/);
    if (m && method === 'DELETE') {
      const credId = m[1];
      const { data: cred, error: credErr } = await supabase
        .from('sponsor_credentials').select('user_id, vault_secret_id')
        .eq('id', credId).single();
      if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
      if (!cred || (cred as { user_id: string }).user_id !== ctx.userId) {
        return jsonResponse(404, { error: 'not_found' });
      }
      // Each step must happen before the next, and before the answer says
      // the credential is gone; a retry repeats them all safely.
      const { error: pauseErr } = await supabase.from('sponsorships').update({
        status: 'paused', paused_reason: 'credential_revoked', paused_at: new Date().toISOString(),
      }).eq('credential_id', credId);
      if (pauseErr) return dbFailed('pause_sponsorships_failed', pauseErr);
      const { error: revokeErr } = await supabase.from('sponsor_credentials')
        .update({ revoked_at: new Date().toISOString() })
        .eq('id', credId);
      if (revokeErr) return dbFailed('revoke_failed', revokeErr);
      const { error: secretErr } = await supabase.rpc('delete_vault_secret', { p_secret_id: (cred as { vault_secret_id: string }).vault_secret_id });
      if (secretErr) return dbFailed('vault_secret_delete_failed', secretErr);
      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_credential_revoke',
        target_type: 'sponsor_credential',
        target_id:   credId,
        reason:      'user_revoked_credential',
      });
      return jsonResponse(204, {});
    }
  }

  // POST /sponsorships
  if (method === 'POST' && path === '/sponsorships') {
    const body = await req.json().catch(() => ({}));
    const {
      beneficiary_username, credential_id,
      monthly_call_cap = 200, priority = 100, sponsor_public = true,
      provider = 'anthropic',
    } = body as {
      beneficiary_username?: string; credential_id?: string;
      monthly_call_cap?: number; priority?: number; sponsor_public?: boolean;
      provider?: string;
    };
    if (!beneficiary_username || !credential_id) return jsonResponse(400, { error: 'missing_fields' });
    if (monthly_call_cap < 1 || monthly_call_cap > 10000) return jsonResponse(400, { error: 'cap_out_of_range' });
    if (!UUID_RE.test(credential_id)) return jsonResponse(400, { error: 'invalid_credential_id' });

    const { data: beneficiary, error: benErr } = await supabase
      .from('users').select('id').eq('username', beneficiary_username).single();
    if (readFailed(benErr)) return dbFailed('beneficiary_read_failed', benErr);
    if (!beneficiary) return jsonResponse(404, { error: 'beneficiary_not_found' });

    const { data: cred, error: credErr } = await supabase
      .from('sponsor_credentials').select('user_id, provider, kind, revoked_at')
      .eq('id', credential_id).single();
    if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
    if (!cred || (cred as { user_id: string }).user_id !== ctx.userId) return jsonResponse(404, { error: 'credential_not_found' });
    if ((cred as { revoked_at: string | null }).revoked_at) return jsonResponse(400, { error: 'credential_revoked' });
    if (isSubscriptionToken((cred as { kind: string }).kind)) return subscriptionTokenRefused();
    if ((cred as { provider: string }).provider !== provider) return jsonResponse(400, { error: 'provider_mismatch' });

    const { data: sponsorship, error: insErr } = await supabase
      .from('sponsorships')
      .insert({
        sponsor_id:        ctx.userId,
        beneficiary_id:    (beneficiary as { id: string }).id,
        credential_id,
        provider,
        monthly_call_cap,
        priority,
        sponsor_public,
      })
      .select('*')
      .single();
    if (insErr) {
      if ((insErr as { code?: string }).code === '23505') return jsonResponse(409, { error: 'sponsorship_exists' });
      return jsonResponse(500, { error: 'insert_failed', detail: insErr.message });
    }

    await writeAudit(supabase, {
      actor_id:    ctx.userId,
      op:          'ai_sponsorship_create',
      target_type: 'sponsorship',
      target_id:   sponsorship?.id ?? null,
      reason:      'user_created_sponsorship',
      after:       { beneficiary_id: (beneficiary as { id: string }).id, monthly_call_cap, priority },
    });
    return jsonResponse(201, sponsorship);
  }

  // GET /sponsorships?role=sponsor|beneficiary
  if (method === 'GET' && path === '/sponsorships') {
    const role = url.searchParams.get('role') ?? 'sponsor';
    const col = role === 'beneficiary' ? 'beneficiary_id' : 'sponsor_id';
    const { data, error } = await supabase
      .from('sponsorships')
      .select('*')
      .eq(col, ctx.userId)
      .order('priority', { ascending: true })
      .order('created_at', { ascending: false });
    if (error) {
      console.error('[sponsorships] GET /sponsorships failed:', JSON.stringify({ code: error.code, message: error.message, details: error.details, hint: error.hint }));
      return jsonResponse(500, { error: 'list_failed', detail: error.message, hint: error.hint });
    }
    return jsonResponse(200, data ?? []);
  }

  // POST /sponsorships/:id/unpause (3-strike check)
  {
    const m = path.match(/^\/sponsorships\/([0-9a-f-]{36})\/unpause$/);
    if (m && method === 'POST') {
      const id = m[1];
      const { data: spons, error: sponsErr } = await supabase
        .from('sponsorships').select('sponsor_id, beneficiary_id, status, credential_id').eq('id', id).single();
      if (readFailed(sponsErr)) return dbFailed('sponsorship_read_failed', sponsErr);
      if (!spons) return jsonResponse(404, { error: 'not_found' });
      if ((spons as { sponsor_id: string }).sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'sponsor_only' });
      if ((spons as { status: string }).status !== 'paused') return jsonResponse(400, { error: 'not_paused' });

      // A sponsorship on a subscription token would never serve: not resumed.
      const { data: cred, error: credErr } = await supabase
        .from('sponsor_credentials').select('kind')
        .eq('id', (spons as { credential_id: string }).credential_id).single();
      if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
      if (isSubscriptionToken((cred as { kind?: string } | null)?.kind)) return subscriptionTokenRefused();

      const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000).toISOString();
      const { data: pauseRows, error: pausesErr } = await supabase
        .from('admin_audit')
        .select('id')
        .eq('op', 'ai_sponsorship_pause')
        .eq('target_id', id)
        .gte('created_at', sevenDaysAgo);
      // Unknown pause history is not zero pauses.
      if (pausesErr) return dbFailed('pause_history_read_failed', pausesErr);
      if ((pauseRows?.length ?? 0) >= 3) {
        return jsonResponse(409, { error: 'three_strike', advice: 'revoke_and_recreate' });
      }

      const { error: unpauseErr } = await supabase.from('sponsorships').update({
        status: 'active', paused_reason: null, paused_at: null, updated_at: new Date().toISOString(),
      }).eq('id', id);
      if (unpauseErr) return dbFailed('unpause_failed', unpauseErr);
      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_sponsorship_unpause',
        target_type: 'sponsorship',
        target_id:   id,
        reason:      'sponsor_unpaused',
      });
      return jsonResponse(200, { ok: true });
    }
  }

  // GET /sponsorships/:id/usage
  {
    const m = path.match(/^\/sponsorships\/([0-9a-f-]{36})\/usage$/);
    if (m && method === 'GET') {
      const id = m[1];
      const { data: spons, error: sponsErr } = await supabase
        .from('sponsorships').select('sponsor_id, beneficiary_id, monthly_call_cap').eq('id', id).single();
      if (readFailed(sponsErr)) return dbFailed('sponsorship_read_failed', sponsErr);
      if (!spons) return jsonResponse(404, { error: 'not_found' });
      const isParty =
        (spons as { sponsor_id: string }).sponsor_id === ctx.userId ||
        (spons as { beneficiary_id: string }).beneficiary_id === ctx.userId;
      if (!isParty) return jsonResponse(403, { error: 'forbidden' });

      const past = await supabase
        .from('ai_usage_monthly')
        .select('year_month, calls, tokens_in, tokens_out')
        .eq('sponsorship_id', id)
        .order('year_month', { ascending: false })
        .limit(12);

      const now = new Date();
      const monthStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
      const { data: currentMonth, error: monthErr } = await supabase
        .from('ai_usage')
        .select('occurred_at, tokens_in, tokens_out')
        .eq('sponsorship_id', id)
        .gte('occurred_at', monthStart)
        .order('occurred_at', { ascending: true });
      if (past.error) return dbFailed('usage_read_failed', past.error);
      if (monthErr) return dbFailed('usage_read_failed', monthErr);

      const byDay: Record<string, { calls: number; tokens_in: number; tokens_out: number }> = {};
      for (const row of (currentMonth ?? []) as Array<{ occurred_at: string; tokens_in?: number; tokens_out?: number }>) {
        const d = row.occurred_at.slice(0, 10);
        byDay[d] ??= { calls: 0, tokens_in: 0, tokens_out: 0 };
        byDay[d].calls      += 1;
        byDay[d].tokens_in  += row.tokens_in  ?? 0;
        byDay[d].tokens_out += row.tokens_out ?? 0;
      }
      const usedThisMonth = Object.values(byDay).reduce((s, d) => s + d.calls, 0);
      const cap = (spons as { monthly_call_cap: number }).monthly_call_cap;
      return jsonResponse(200, {
        cap, usedThisMonth,
        pctUsed: cap > 0 ? usedThisMonth / cap : 0,
        currentMonthByDay: byDay,
        pastMonths: past.data ?? [],
      });
    }
  }

  // PATCH /sponsorships/:id
  {
    const m = path.match(/^\/sponsorships\/([0-9a-f-]{36})$/);
    if (m && method === 'PATCH') {
      const id = m[1];
      const body = await req.json().catch(() => ({}));
      const { data: spons, error: sponsErr } = await supabase
        .from('sponsorships').select('sponsor_id, beneficiary_id').eq('id', id).single();
      if (readFailed(sponsErr)) return dbFailed('sponsorship_read_failed', sponsErr);
      if (!spons) return jsonResponse(404, { error: 'not_found' });
      const isSponsor     = (spons as { sponsor_id: string }).sponsor_id === ctx.userId;
      const isBeneficiary = (spons as { beneficiary_id: string }).beneficiary_id === ctx.userId;
      if (!isSponsor && !isBeneficiary) return jsonResponse(403, { error: 'forbidden' });

      const update: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (isSponsor) {
        if ('monthly_call_cap' in body) update.monthly_call_cap = (body as { monthly_call_cap: number }).monthly_call_cap;
        if ('priority'         in body) update.priority         = (body as { priority: number }).priority;
        if ('status'           in body) update.status           = (body as { status: string }).status;
        if ('sponsor_public'   in body) update.sponsor_public   = (body as { sponsor_public: boolean }).sponsor_public;
      }
      if (isBeneficiary) {
        if ('beneficiary_public' in body) update.beneficiary_public = (body as { beneficiary_public: boolean }).beneficiary_public;
      }
      if (Object.keys(update).length === 1) return jsonResponse(400, { error: 'no_valid_fields' });

      const { data: updated, error: updErr } = await supabase
        .from('sponsorships').update(update).eq('id', id).select('*').single();
      if (updErr) return jsonResponse(500, { error: 'update_failed', detail: updErr.message });
      return jsonResponse(200, updated);
    }
  }

  // DELETE /sponsorships/:id
  {
    const m = path.match(/^\/sponsorships\/([0-9a-f-]{36})$/);
    if (m && method === 'DELETE') {
      const id = m[1];
      const { data: spons, error: sponsErr } = await supabase
        .from('sponsorships').select('sponsor_id, beneficiary_id').eq('id', id).single();
      if (readFailed(sponsErr)) return dbFailed('sponsorship_read_failed', sponsErr);
      if (!spons) return jsonResponse(404, { error: 'not_found' });
      const isParty =
        (spons as { sponsor_id: string }).sponsor_id === ctx.userId ||
        (spons as { beneficiary_id: string }).beneficiary_id === ctx.userId;
      if (!isParty) return jsonResponse(403, { error: 'forbidden' });
      const { error: revokeErr } = await supabase.from('sponsorships').update({
        status: 'revoked', updated_at: new Date().toISOString(),
      }).eq('id', id);
      if (revokeErr) return dbFailed('revoke_failed', revokeErr);
      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_sponsorship_revoke',
        target_type: 'sponsorship',
        target_id:   id,
        reason:      'party_revoked_sponsorship',
      });
      return jsonResponse(204, {});
    }
  }

  // POST /requests — beneficiary creates a request to a sponsor by username
  // PATCH /pools/:id — update cap, daily_user_cap, preferred_model
  // Validates that total_cap >= used so we never shrink a pool below its
  // already-consumed slots (would break the `used < total_cap` invariant
  // consume_pool_slot relies on).
  {
    const m = path.match(/^\/pools\/([0-9a-f-]{36})$/);
    if (m && method === 'PATCH') {
      const poolId = m[1];
      const { data: pool, error: poolErr } = await supabase
        .from('sponsor_pools')
        .select('sponsor_id, used, deleted_at, credential_id, status')
        .eq('id', poolId)
        .single();
      if (readFailed(poolErr)) return dbFailed('pool_read_failed', poolErr);
      if (!pool) return jsonResponse(404, { error: 'not_found' });
      if ((pool as { sponsor_id: string }).sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'forbidden' });
      if ((pool as { deleted_at: string | null }).deleted_at) return jsonResponse(404, { error: 'not_found' });
      const body = await req.json().catch(() => ({}));
      const patch: Record<string, unknown> = {};
      if (typeof body.total_cap === 'number') {
        const used = (pool as { used: number }).used;
        if (body.total_cap < used) {
          return jsonResponse(400, {
            error: 'cap_below_used',
            detail: `Cannot shrink total_cap to ${body.total_cap}: pool has already used ${used} calls.`,
            used,
          });
        }
        if (body.total_cap < 1 || body.total_cap > 1_000_000) return jsonResponse(400, { error: 'cap_out_of_range' });
        patch.total_cap = body.total_cap;
      }
      if (typeof body.daily_user_cap === 'number') {
        if (body.daily_user_cap < 1 || body.daily_user_cap > 1000) return jsonResponse(400, { error: 'daily_cap_out_of_range' });
        patch.daily_user_cap = body.daily_user_cap;
      }
      if (typeof body.preferred_model === 'string') {
        if (body.preferred_model.length < 1 || body.preferred_model.length > 64) return jsonResponse(400, { error: 'model_length_1_64' });
        // #669: validate the model id against the credential's kind so a
        // typo is caught here instead of silently failing at consume_pool_slot.
        const { data: cred, error: credErr } = await supabase
          .from('sponsor_credentials')
          .select('kind')
          .eq('id', (pool as { credential_id: string }).credential_id)
          .single();
        // Without the kind the model cannot be checked: do not skip the check.
        if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
        const credKind = (cred as { kind?: string } | null)?.kind;
        if (credKind) {
          try {
            assertValidModel(credKind as CredentialKind, body.preferred_model);
          } catch (e) {
            return jsonResponse(400, { error: 'invalid_model', valid: (e as Error & { valid?: readonly string[] }).valid ?? [] });
          }
        }
        patch.preferred_model = body.preferred_model;
      }
      if (typeof body.status === 'string' && ['active','paused'].includes(body.status)) {
        // Only an admin takes a pool out of 'pending' (admin pool.approve);
        // the sponsor may pause and resume an approved pool.
        if ((pool as { status: string }).status === 'pending') {
          return jsonResponse(409, { error: 'pool_not_approved' });
        }
        patch.status = body.status;
      }
      if (Object.keys(patch).length === 0) return jsonResponse(400, { error: 'no_valid_fields' });
      patch.updated_at = new Date().toISOString();
      const { error } = await supabase.from('sponsor_pools').update(patch).eq('id', poolId);
      if (error) return jsonResponse(500, { error: 'update_failed', detail: error.message });
      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_pool_update',
        target_type: 'sponsor_pool',
        target_id:   poolId,
        reason:      'sponsor_updated_pool',
        after:       patch,
      });
      return jsonResponse(200, { ok: true });
    }
  }

  // DELETE /pools/:id — soft-delete via deleted_at column. Hard-delete
  // would cascade pool_user_usage + pool_usage_daily rows away (FK
  // ON DELETE CASCADE) and orphan beneficiaries' historic usage records.
  {
    const m = path.match(/^\/pools\/([0-9a-f-]{36})$/);
    if (m && method === 'DELETE') {
      const poolId = m[1];
      const { data: pool, error: poolErr } = await supabase
        .from('sponsor_pools')
        .select('sponsor_id, deleted_at')
        .eq('id', poolId)
        .single();
      if (readFailed(poolErr)) return dbFailed('pool_read_failed', poolErr);
      if (!pool) return jsonResponse(404, { error: 'not_found' });
      if ((pool as { sponsor_id: string }).sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'forbidden' });
      if ((pool as { deleted_at: string | null }).deleted_at) return jsonResponse(204, null);
      const { error } = await supabase
        .from('sponsor_pools')
        .update({ deleted_at: new Date().toISOString(), status: 'paused', updated_at: new Date().toISOString() })
        .eq('id', poolId);
      if (error) return jsonResponse(500, { error: 'delete_failed', detail: error.message });
      await writeAudit(supabase, {
        actor_id:    ctx.userId,
        op:          'ai_pool_delete',
        target_type: 'sponsor_pool',
        target_id:   poolId,
        reason:      'sponsor_deleted_pool',
      });
      return jsonResponse(204, null);
    }
  }

  // GET /pools/:id/beneficiaries?page=N — paginated list of users who have
  // drawn calls from this pool in the last 30 days. Owner-only via
  // pool_beneficiaries() SECURITY DEFINER + sponsor_id = auth.uid().
  {
    const m = path.match(/^\/pools\/([0-9a-f-]{36})\/beneficiaries$/);
    if (m && method === 'GET') {
      const poolId = m[1];
      const { data: pool, error: poolErr } = await supabase
        .from('sponsor_pools')
        .select('sponsor_id, deleted_at')
        .eq('id', poolId)
        .single();
      if (readFailed(poolErr)) return dbFailed('pool_read_failed', poolErr);
      if (!pool) return jsonResponse(404, { error: 'not_found' });
      if ((pool as { sponsor_id: string }).sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'forbidden' });
      const page = Math.max(0, Number(url.searchParams.get('page') ?? '0'));
      const pageSize = 50;
      const since = new Date(Date.now() - 30 * 24 * 60 * 60_000).toISOString().slice(0, 10);
      const { data: rows, error: rpcErr } = await supabase.rpc('pool_beneficiaries', {
        p_pool_id: poolId, p_since: since,
      });
      if (rpcErr) return jsonResponse(500, { error: 'rpc_failed', detail: rpcErr.message });
      const all = (rows ?? []) as Array<{ user_id: string; username: string; display_name: string | null; total_calls: number; last_seen: string }>;
      const start = page * pageSize;
      return jsonResponse(200, {
        items: all.slice(start, start + pageSize),
        page,
        page_size: pageSize,
        total: all.length,
        has_more: start + pageSize < all.length,
      });
    }
  }

  if (method === 'POST' && path === '/requests') {
    const body = await req.json().catch(() => ({}));
    const { sponsor_username, message } = body as { sponsor_username?: string; message?: string };
    if (!sponsor_username) return jsonResponse(400, { error: 'sponsor_username_required' });
    if (message && message.length > 280) return jsonResponse(400, { error: 'message_too_long' });

    const { data: target, error: targetErr } = await supabase.from('users').select('id').eq('username', sponsor_username).single();
    if (readFailed(targetErr)) return dbFailed('sponsor_read_failed', targetErr);
    if (!target) return jsonResponse(404, { error: 'sponsor_not_found' });
    const targetId = (target as { id: string }).id;
    if (targetId === ctx.userId) return jsonResponse(400, { error: 'cannot_request_self' });

    const { data: request, error: insErr } = await supabase
      .from('sponsorship_requests')
      .insert({ requester_id: ctx.userId, target_sponsor_id: targetId, message: message ?? null })
      .select('*')
      .single();
    if (insErr) {
      if ((insErr as { code?: string }).code === '23505') return jsonResponse(409, { error: 'request_exists' });
      return jsonResponse(500, { error: 'insert_failed', detail: insErr.message });
    }
    await writeAudit(supabase, {
      actor_id: ctx.userId, op: 'sponsorship_request_create',
      target_type: 'sponsorship_request', target_id: request?.id ?? null,
      reason: 'user_requested_sponsorship', after: { sponsor: sponsor_username, message },
    });
    return jsonResponse(201, request);
  }

  // GET /requests?role=requester|sponsor
  if (method === 'GET' && path === '/requests') {
    const role = url.searchParams.get('role') ?? 'requester';
    const col = role === 'sponsor' ? 'target_sponsor_id' : 'requester_id';
    const { data, error } = await supabase
      .from('sponsorship_requests').select('*').eq(col, ctx.userId)
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) {
      console.error('[sponsorships] GET /requests failed:', JSON.stringify({ code: error.code, message: error.message, details: error.details, hint: error.hint }));
      return jsonResponse(500, { error: 'list_failed', detail: error.message, hint: error.hint });
    }
    return jsonResponse(200, data ?? []);
  }

  // POST /requests/:id/approve — sponsor approves; creates a sponsorship row
  {
    const m = path.match(/^\/requests\/([0-9a-f-]{36})\/approve$/);
    if (m && method === 'POST') {
      const id = m[1];
      const body = await req.json().catch(() => ({}));
      const { credential_id, monthly_call_cap = 200, priority = 100 } = body as { credential_id?: string; monthly_call_cap?: number; priority?: number };
      if (!credential_id) return jsonResponse(400, { error: 'credential_id_required' });
      if (monthly_call_cap < 1 || monthly_call_cap > 10000) return jsonResponse(400, { error: 'cap_out_of_range' });

      const { data: request, error: requestErr } = await supabase
        .from('sponsorship_requests').select('requester_id, target_sponsor_id, status').eq('id', id).single();
      if (readFailed(requestErr)) return dbFailed('request_read_failed', requestErr);
      if (!request) return jsonResponse(404, { error: 'not_found' });
      const r = request as { requester_id: string; target_sponsor_id: string; status: string };
      if (r.target_sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'sponsor_only' });
      if (r.status !== 'pending') return jsonResponse(400, { error: 'not_pending' });

      const { data: cred, error: credErr } = await supabase
        .from('sponsor_credentials').select('user_id, provider, kind, revoked_at').eq('id', credential_id).single();
      if (readFailed(credErr)) return dbFailed('credential_read_failed', credErr);
      if (!cred || (cred as { user_id: string }).user_id !== ctx.userId) return jsonResponse(404, { error: 'credential_not_found' });
      if ((cred as { revoked_at: string | null }).revoked_at) return jsonResponse(400, { error: 'credential_revoked' });
      if (isSubscriptionToken((cred as { kind: string }).kind)) return subscriptionTokenRefused();

      // Create sponsorship
      const { data: sponsorship, error: insErr } = await supabase
        .from('sponsorships').insert({
          sponsor_id:       ctx.userId,
          beneficiary_id:   r.requester_id,
          credential_id,
          provider:         (cred as { provider: string }).provider,
          monthly_call_cap,
          priority,
        }).select('*').single();
      let resolvedSponsorship = sponsorship;
      if (insErr && (insErr as { code?: string }).code === '23505') {
        // Sponsorship already exists between this sponsor + beneficiary; fetch it.
        const { data: existing, error: existingErr } = await supabase
          .from('sponsorships')
          .select('*')
          .eq('sponsor_id', ctx.userId)
          .eq('beneficiary_id', r.requester_id)
          .single();
        if (existingErr) return dbFailed('sponsorship_read_failed', existingErr);
        resolvedSponsorship = existing;
      } else if (insErr) {
        return jsonResponse(500, { error: 'sponsorship_insert_failed', detail: insErr.message });
      }
      // Update request status
      const { error: respondErr } = await supabase.from('sponsorship_requests')
        .update({ status: 'approved', responded_at: new Date().toISOString() })
        .eq('id', id);
      if (respondErr) return dbFailed('request_update_failed', respondErr);
      await writeAudit(supabase, {
        actor_id: ctx.userId, op: 'sponsorship_request_approve',
        target_type: 'sponsorship_request', target_id: id,
        reason: 'sponsor_approved', after: { sponsorship_id: resolvedSponsorship?.id ?? null, monthly_call_cap, priority },
      });
      return jsonResponse(200, { ok: true, sponsorship: resolvedSponsorship });
    }
  }

  // POST /requests/:id/reject
  {
    const m = path.match(/^\/requests\/([0-9a-f-]{36})\/reject$/);
    if (m && method === 'POST') {
      const id = m[1];
      const { data: request, error: requestErr } = await supabase
        .from('sponsorship_requests').select('target_sponsor_id, status').eq('id', id).single();
      if (readFailed(requestErr)) return dbFailed('request_read_failed', requestErr);
      if (!request) return jsonResponse(404, { error: 'not_found' });
      const r = request as { target_sponsor_id: string; status: string };
      if (r.target_sponsor_id !== ctx.userId) return jsonResponse(403, { error: 'sponsor_only' });
      if (r.status !== 'pending') return jsonResponse(400, { error: 'not_pending' });
      const { error: respondErr } = await supabase.from('sponsorship_requests')
        .update({ status: 'rejected', responded_at: new Date().toISOString() })
        .eq('id', id);
      if (respondErr) return dbFailed('request_update_failed', respondErr);
      await writeAudit(supabase, {
        actor_id: ctx.userId, op: 'sponsorship_request_reject',
        target_type: 'sponsorship_request', target_id: id, reason: 'sponsor_rejected',
      });
      return jsonResponse(200, { ok: true });
    }
  }

  // DELETE /requests/:id — requester withdraws
  {
    const m = path.match(/^\/requests\/([0-9a-f-]{36})$/);
    if (m && method === 'DELETE') {
      const id = m[1];
      const { data: request, error: requestErr } = await supabase
        .from('sponsorship_requests').select('requester_id, status').eq('id', id).single();
      if (readFailed(requestErr)) return dbFailed('request_read_failed', requestErr);
      if (!request) return jsonResponse(404, { error: 'not_found' });
      const r = request as { requester_id: string; status: string };
      if (r.requester_id !== ctx.userId) return jsonResponse(403, { error: 'requester_only' });
      if (r.status !== 'pending') return jsonResponse(400, { error: 'not_pending' });
      const { error: respondErr } = await supabase.from('sponsorship_requests')
        .update({ status: 'withdrawn', responded_at: new Date().toISOString() })
        .eq('id', id);
      if (respondErr) return dbFailed('request_update_failed', respondErr);
      await writeAudit(supabase, {
        actor_id: ctx.userId, op: 'sponsorship_request_withdraw',
        target_type: 'sponsorship_request', target_id: id, reason: 'requester_withdrew',
      });
      return jsonResponse(204, {});
    }
  }

  return jsonResponse(404, { error: 'not_found', path, method: method });
  } catch (e) {
    // Unhandled error — return a CORS-safe 500 so the browser sees the real
    // status instead of a bare network failure ("Failed to fetch").
    console.error('[sponsorships] unhandled error', e);
    return jsonResponse(500, { error: 'internal_error', detail: (e as Error).message });
  }
}

serve(withErrorReporting('sponsorships', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
