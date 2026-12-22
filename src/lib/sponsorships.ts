import {getCachedSession, getSupabase} from './supabase';
import type { SponsorCredential, Sponsorship, SponsorshipRequest, SponsorshipUsage } from './types.sponsorship';

const FN_BASE = `${import.meta.env.PUBLIC_SUPABASE_URL}/functions/v1/sponsorships`;

// M32 (#152): credential kinds + provider variants for the
// multi-provider abstraction. The legacy `detectKind` returns just
// the two Anthropic-direct values; richer detection lives in
// `detectAnyKind` for the new sponsorship UI.
export type CredentialKind =
  | 'api_key' | 'oauth_token'
  | 'bedrock' | 'openai_api_key' | 'azure_openai' | 'gemini_api_key' | 'vertex_ai';

export function detectKind(secret: string): 'api_key' | null {
  if (secret.startsWith('sk-ant-api03-')) return 'api_key';
  return null;
}

/** Claude subscription tokens (sk-ant-oat…) cannot be used for sponsoring;
 *  the server refuses them too (subscription_token_not_accepted). */
export function isSubscriptionToken(secret: string): boolean {
  return secret.trim().startsWith('sk-ant-oat');
}

/** Best-effort prefix detection across all 7 supported credential
 *  kinds. Returns null when the prefix is ambiguous (the operator
 *  must pick from the dropdown for Bedrock / Azure / Vertex JSON
 *  envelopes). Pure helper — exported for tests. */
export function detectAnyKind(secret: string): CredentialKind | null {
  if (secret.startsWith('sk-ant-api03-')) return 'api_key';
  if (secret.startsWith('sk-ant-'))       return null;
  if (secret.startsWith('sk-'))           return 'openai_api_key';
  if (secret.startsWith('AIza'))          return 'gemini_api_key';
  // Bedrock + Vertex are JSON envelopes; can't disambiguate by prefix.
  return null;
}

export interface CreateCredentialArgs {
  label: string;
  secret: string;
  /** New in M32: provider kind. Optional for back-compat — server falls
   *  back to detectKind() if absent. */
  kind?: CredentialKind;
  /** Per-credential model. Defaults to 'claude-haiku-4-5' server-side. */
  preferred_model?: string;
  /** Azure deployment URL or Vertex region; NULL for direct providers. */
  endpoint?: string | null;
}

async function authedFetch(path: string, init?: RequestInit): Promise<Response> {
  const session = await getCachedSession();
  if (!session) throw new Error('not_authenticated');
  // Belt-and-braces: a corrupted/persisted session can produce a token
  // with non-ByteString characters which makes fetch() reject at
  // construction with a cryptic "headers ... not a valid ByteString"
  // error. Fail loudly with a clearer message + force re-auth.
  const token = session.access_token;
  if (typeof token !== 'string' || !/^[\x20-\x7E]+$/.test(token)) {
    // Local scope: a global sign-out needs the server to accept this
    // token, fails, and then leaves the corrupted session in place.
    await getSupabase().auth.signOut({ scope: 'local' }).catch(() => {});
    throw new Error('session_token_corrupted_please_sign_in_again');
  }
  return fetch(`${FN_BASE}${path}`, {
    ...init,
    headers: {
      ...(init?.headers ?? {}),
      'authorization': `Bearer ${token}`,
      'content-type':  'application/json',
    },
  });
}

async function readErrorBody(r: Response): Promise<string> {
  try {
    const body = await r.json() as { error?: string; detail?: string; hint?: string };
    return [body.error, body.detail, body.hint].filter(Boolean).join(' | ');
  } catch {
    return String(r.status);
  }
}

export async function listCredentials(): Promise<SponsorCredential[]> {
  const r = await authedFetch('/credentials');
  if (!r.ok) throw new Error(`listCredentials: ${await readErrorBody(r)}`);
  return r.json();
}

export async function createCredential(args: CreateCredentialArgs): Promise<SponsorCredential> {
  const r = await authedFetch('/credentials', { method: 'POST', body: JSON.stringify(args) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const detail = (body as { error?: string; detail?: string }).detail;
    const error  = (body as { error?: string }).error ?? r.status;
    throw new Error(`createCredential: ${[error, detail].filter(Boolean).join(' | ')}`);
  }
  return r.json();
}

/** Probe a not-yet-saved secret. Lets the user click "Test" in the
 *  add-credential modal before committing. Returns the same shape as
 *  testCredential() so consumers can render uniformly. */
export async function validateUnsavedCredential(args: {
  secret: string;
  kind?: CredentialKind;
  preferred_model?: string;
  endpoint?: string | null;
}): Promise<{ ok: boolean; latency_ms: number; error: string | null }> {
  const r = await authedFetch('/credentials/validate', { method: 'POST', body: JSON.stringify(args) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    const detail = (body as { error?: string; detail?: string }).detail;
    const error  = (body as { error?: string }).error ?? r.status;
    throw new Error(`validateUnsavedCredential: ${[error, detail].filter(Boolean).join(' | ')}`);
  }
  return r.json();
}

// ── M32 #115: platform-pool donations ────────────────────────────
export interface SponsorPool {
  id: string;
  credential_id: string;
  total_cap: number;
  used: number;
  monthly_reset: boolean;
  status: 'pending' | 'active' | 'paused' | 'exhausted';
  preferred_model: string;
  daily_user_cap: number;
  created_at: string;
}

export async function listMyPools(): Promise<SponsorPool[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('sponsor_pools')
    .select('id, credential_id, total_cap, used, monthly_reset, status, preferred_model, daily_user_cap, created_at')
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []) as SponsorPool[];
}

export async function createPool(input: {
  credential_id: string;
  total_cap: number;
  preferred_model: string;
  daily_user_cap?: number;
  monthly_reset?: boolean;
}): Promise<string> {
  const sb = getSupabase();
  const session = await getCachedSession();
  if (!session?.user) throw new Error('not_authenticated');
  const { data, error } = await sb
    .from('sponsor_pools')
    .insert({
      sponsor_id:      session.user.id,
      credential_id:   input.credential_id,
      total_cap:       input.total_cap,
      preferred_model: input.preferred_model,
      daily_user_cap:  input.daily_user_cap  ?? 10,
      monthly_reset:   input.monthly_reset   ?? false,
    })
    .select('id')
    .single();
  if (error) throw new Error(error.message);
  return (data as { id: string }).id;
}

export async function setPoolStatus(poolId: string, status: 'active' | 'paused' | 'exhausted'): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb.from('sponsor_pools').update({ status }).eq('id', poolId);
  if (error) throw new Error(error.message);
}

export async function rotateCredential(id: string, secret: string): Promise<void> {
  const r = await authedFetch(`/credentials/${id}/rotate`, { method: 'POST', body: JSON.stringify({ secret }) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(`rotateCredential: ${(body as { error?: string }).error ?? r.status}`);
  }
}

export async function deleteCredential(id: string): Promise<void> {
  const r = await authedFetch(`/credentials/${id}`, { method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
  if (!r.ok && r.status !== 204) throw new Error(`deleteCredential: ${r.status}`);
}

/**
 * #655: toggle the per-credential `use_personally` flag. When enabled,
 * the identify EF resolves this credential for the owner's own
 * identifications BEFORE consulting the BYO localStorage key.
 *
 * Calls the SECURITY DEFINER `set_credential_personal` RPC, which
 * enforces `user_id = auth.uid()` server-side.
 */
export async function setCredentialPersonal(
  credentialId: string,
  usePersonally: boolean,
): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb.rpc('set_credential_personal', {
    p_credential_id: credentialId,
    p_use_personally: usePersonally,
  });
  if (error) throw new Error(error.message);
}

export async function updatePool(id: string, patch: { total_cap?: number; daily_user_cap?: number; preferred_model?: string; status?: 'active' | 'paused' }): Promise<void> {
  const r = await authedFetch(`/pools/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`updatePool: ${await readErrorBody(r)}`);
}

export async function deletePool(id: string): Promise<void> {
  const r = await authedFetch(`/pools/${id}`, { method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
  if (!r.ok && r.status !== 204) throw new Error(`deletePool: ${await readErrorBody(r)}`);
}

export interface PoolBeneficiary {
  user_id:      string;
  username:     string;
  display_name: string | null;
  total_calls:  number;
  last_seen:    string;
}

export interface PoolBeneficiariesPage {
  items:     PoolBeneficiary[];
  page:      number;
  page_size: number;
  total:     number;
  has_more:  boolean;
}

export async function listPoolBeneficiaries(poolId: string, page = 0): Promise<PoolBeneficiariesPage> {
  const r = await authedFetch(`/pools/${poolId}/beneficiaries?page=${page}`);
  if (!r.ok) throw new Error(`listPoolBeneficiaries: ${await readErrorBody(r)}`);
  return r.json();
}

export async function listSponsorships(role: 'sponsor' | 'beneficiary'): Promise<Sponsorship[]> {
  const r = await authedFetch(`/sponsorships?role=${role}`);
  if (!r.ok) throw new Error(`listSponsorships: ${await readErrorBody(r)}`);
  return r.json();
}

export async function createSponsorship(args: {
  beneficiary_username: string; credential_id: string;
  monthly_call_cap?: number; priority?: number; sponsor_public?: boolean;
}): Promise<Sponsorship> {
  const r = await authedFetch('/sponsorships', { method: 'POST', body: JSON.stringify(args) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(`createSponsorship: ${(body as { error?: string }).error ?? r.status}`);
  }
  return r.json();
}

export async function patchSponsorship(id: string, patch: Partial<Pick<Sponsorship,
  'monthly_call_cap' | 'priority' | 'status' | 'sponsor_public' | 'beneficiary_public'>>
): Promise<Sponsorship> {
  const r = await authedFetch(`/sponsorships/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
  if (!r.ok) throw new Error(`patchSponsorship: ${r.status}`);
  return r.json();
}

export async function unpauseSponsorship(id: string): Promise<{ ok?: boolean; error?: string; advice?: string }> {
  const r = await authedFetch(`/sponsorships/${id}/unpause`, { method: 'POST' });
  return r.json();
}

export async function testCredential(id: string): Promise<{ ok: boolean; latency_ms: number; error: string | null }> {
  const r = await authedFetch(`/credentials/${id}/test`, { method: 'POST' });
  if (!r.ok) throw new Error(`testCredential: ${await readErrorBody(r)}`);
  return r.json();
}

export async function revokeSponsorship(id: string): Promise<void> {
  const r = await authedFetch(`/sponsorships/${id}`, { method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
  if (!r.ok && r.status !== 204) throw new Error(`revokeSponsorship: ${r.status}`);
}

export async function getUsage(id: string): Promise<SponsorshipUsage> {
  const r = await authedFetch(`/sponsorships/${id}/usage`);
  if (!r.ok) throw new Error(`getUsage: ${r.status}`);
  return r.json();
}

export async function createRequest(args: { sponsor_username: string; message?: string }): Promise<SponsorshipRequest> {
  const r = await authedFetch('/requests', { method: 'POST', body: JSON.stringify(args) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(`createRequest: ${(body as { error?: string }).error ?? r.status}`);
  }
  return r.json();
}

export async function listRequests(role: 'requester' | 'sponsor'): Promise<SponsorshipRequest[]> {
  const r = await authedFetch(`/requests?role=${role}`);
  if (!r.ok) throw new Error(`listRequests: ${await readErrorBody(r)}`);
  return r.json();
}

export async function approveRequest(id: string, args: { credential_id: string; monthly_call_cap?: number; priority?: number }) {
  const r = await authedFetch(`/requests/${id}/approve`, { method: 'POST', body: JSON.stringify(args) });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    throw new Error(`approveRequest: ${(body as { error?: string }).error ?? r.status}`);
  }
  return r.json();
}

export async function rejectRequest(id: string): Promise<void> {
  const r = await authedFetch(`/requests/${id}/reject`, { method: 'POST' });
  if (!r.ok) throw new Error(`rejectRequest: ${r.status}`);
}

export async function withdrawRequest(id: string): Promise<void> {
  const r = await authedFetch(`/requests/${id}`, { method: 'POST', headers: { 'X-HTTP-Method-Override': 'DELETE' } });
  if (!r.ok && r.status !== 204) throw new Error(`withdrawRequest: ${r.status}`);
}

// ── Claude eligibility — what does the server side tell me? ──────
// The capability banner used to gate Claude on a BYO key only; a user
// with an active beneficiary sponsorship or sitting on top of an active
// platform pool would falsely see ❌ and the cascade would skip Claude
// client-side, never letting the EF resolve sponsor/pool. RPC is the
// single source of truth.
export interface ClaudeEligibility {
  has_sponsor:      boolean;
  has_pool:         boolean;
  pool_used_today:  number;
  pool_cap_today:   number;
}

export async function getClaudeEligibility(): Promise<ClaudeEligibility> {
  // Gate on a hydrated session before calling the RPC. The function has
  // `GRANT EXECUTE TO authenticated` only — PostgREST 401s for anon, and
  // even for authenticated callers a cold page load can fire the RPC
  // before the Supabase client has loaded the JWT from storage. Both
  // paths look the same on the wire and spammed the console with 401s
  // (issue #1167). The SQL function's `IF v_uid IS NULL THEN RETURN
  // defaults` branch returns the same shape, so anon callers get the
  // same answer without the round trip.
  // Same fix shape as #1155 (PATCH users 403 → getCachedSession() first).
  const session = await getCachedSession();
  if (!session) return { has_sponsor: false, has_pool: false, pool_used_today: 0, pool_cap_today: 0 };
  const sb = getSupabase();
  const { data, error } = await sb.rpc('claude_eligibility');
  if (error) throw new Error(error.message);
  const row = (Array.isArray(data) ? data[0] : data) as ClaudeEligibility | undefined;
  return row ?? { has_sponsor: false, has_pool: false, pool_used_today: 0, pool_cap_today: 0 };
}

// ── M32 #247: community pool donations ───────────────────────────
export async function listActivePools(): Promise<(SponsorPool & { credential_label: string })[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('sponsor_pools')
    .select('id, credential_id, total_cap, used, monthly_reset, status, preferred_model, daily_user_cap, created_at, sponsor_credentials(label)')
    .eq('status', 'active')
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);
  return (data ?? []).map((row: Record<string, unknown>) => {
    const cred = row.sponsor_credentials as { label: string } | null;
    return { ...row, credential_label: cred?.label ?? 'Pool' } as SponsorPool & { credential_label: string };
  });
}

export async function donateToPool(input: {
  pool_id: string;
  credential_id: string;
  calls: number;
}): Promise<{ ok: boolean; error?: string }> {
  const r = await authedFetch('/pools/donate', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    return { ok: false, error: (body as { error?: string }).error ?? `HTTP ${r.status}` };
  }
  return { ok: true };
}
