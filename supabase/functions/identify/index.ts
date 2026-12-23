/**
 * /functions/v1/identify — parallel cascade entry point.
 *
 * See docs/specs/modules/01-photo-id.md for the cascade logic. This function
 * runs on Supabase Edge (Deno runtime). Invoke it from the PWA with a signed
 * media URL; this function re-fetches the image server-side so the client
 * never ships the Anthropic / PlantNet keys.
 *
 * v1.0.x — `identify-server-cascade` refactor:
 *   The previous implementation ran PlantNet, waited, then fell through to
 *   Claude — adding ~7 s latency for non-plant photos. Now both runners
 *   race in parallel; the first response with confidence ≥ 0.7 wins and the
 *   slower runner is aborted. If neither crosses the threshold, we return
 *   the highest-confidence response we did get. (See the client mirror in
 *   `src/lib/identify-cascade-client.ts`.)
 *
 *   Key resolution rule (server-side, post-sponsorship migration):
 *     1. Owner-personal Vault credential (#655) — when the JWT user owns
 *        a `sponsor_credentials` row with `use_personally = true`, decrypt
 *        and use it WITHOUT recording sponsorship_usage / consuming a pool
 *        slot. It's the owner's own credit, no quota.
 *     2. BYO key from `client_keys.anthropic` / `client_anthropic_key`.
 *     3. Otherwise, if a JWT user is present, resolve a sponsorship via
 *        `_shared/sponsorship.ts` (rate-limit, decrypt vault, record usage).
 *     4. Otherwise the Claude runner is skipped (returns null) — the
 *        operator-key fallback (`Deno.env.get('ANTHROPIC_API_KEY')`) is
 *        intentionally NOT consulted; sponsorships replace that path.
 *
 * Required env vars (set via `supabase secrets set`):
 *   PLANTNET_API_KEY        PlantNet v2 API (optional — no-op if unset)
 *   SUPABASE_SERVICE_ROLE_KEY  Write-path for identifications rows + sponsorship lookups
 */
import { serve } from '@std/http/server';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import {
  resolveSponsorship,
  decryptCredential,
  recordUsage,
  checkAndBumpRateLimit,
  autoPauseSponsorship,
  maybeNotifyThreshold,
  type ResolvedSponsorship,
  type CredentialKind,
} from '../_shared/sponsorship.ts';
import {
  buildProvider,
  DEFAULT_SYSTEM_PROMPT,
  CredentialUnauthorizedError,
  type ModelUnavailableInfo,
  type ResolvedCredential,
  type VisionResult,
} from '../_shared/vision-provider.ts';
import { recordFunctionError, reportFunctionError } from '../_shared/error-reporter.ts';
import { defaultClaudeModel } from '../_shared/model-config.ts';
import { checkAnonRateLimit } from '../_shared/anon-rate-limit.ts';
import { coarsePoint } from '../_shared/coarse-point.ts';
import { fetchImageBytes, IMAGE_FETCH_HINT, ImageFetchError, imageHostPolicy } from './image-fetch.ts';
import { GUEST_LIMIT_PER_HOUR, GUEST_LIMIT_WINDOW_SEC, needsAnonRateLimit } from './anon-limit-policy.ts';

type IdentifyRequest = {
  observation_id: string;
  /**
   * Public URL of the image to identify. Mutually exclusive with image_data.
   * The function fetches the image server-side so the client never needs
   * to expose provider keys.
   */
  image_url?: string;
  /**
   * Base64 data-URL (e.g. "data:image/jpeg;base64,...") sent directly from
   * the client. Use this when the image is not yet publicly accessible
   * (e.g. before it has been uploaded to storage). Mutually exclusive with
   * image_url; image_data takes precedence when both are provided.
   */
  image_data?: string;
  user_hint?: 'plant' | 'animal' | 'fungi' | 'unknown';
  location?: { lat: number; lng: number };
  /**
   * Bring-your-own keys keyed by provider name. The function uses each
   * key only for this single call; nothing is logged or persisted
   * server-side. PLANTNET_API_KEY is the operator-side fallback for
   * `plantnet`; for `anthropic` there is no env fallback — when the BYO
   * key is missing the function resolves a sponsorship (see file header).
   *
   * Supported names today: 'anthropic', 'plantnet'.
   */
  client_keys?: Record<string, string>;
  /**
   * Legacy field — same effect as client_keys.anthropic. Kept for
   * backwards compat with older clients that haven't migrated yet.
   */
  client_anthropic_key?: string;
  /**
   * Force a specific provider — used by the client cascade engine when it
   * wants to call exactly one server-side identifier (skip the default
   * parallel race). Values: 'plantnet' | 'claude_haiku'.
   */
  force_provider?: 'plantnet' | 'claude_haiku';
  /**
   * When true, run ALL available server-side runners in parallel (mirrors
   * the client-side cascade from `src/lib/identifiers/cascade.ts`).
   * Default false — existing behaviour unchanged.
   */
  cascade?: boolean;
  /** Provider ids to exclude from the cascade (e.g. ['plantnet']). */
  excluded_providers?: string[];
  /** Provider ids to run first, in declared order. Others follow in
   *  default order after the preferred set. */
  preferred_providers?: string[];
  /**
   * Pixel-space bounding box [x1, y1, x2, y2] from MegaDetector. When
   * provided, vision providers append a focus instruction to their system
   * prompt so the model concentrates on the detected animal region.
   * PlantNet ignores this (plant-focused, no bbox hint support).
   */
  crop_bbox?: [number, number, number, number];
  /**
   * Server-to-server only (api, mcp): the token user the service-role
   * caller acts for. When set, that user must own observation_id for the
   * result to be written. Ignored for non-service callers.
   */
  actor_user_id?: string;
};

type IDResult = {
  scientific_name: string;
  common_name_es: string | null;
  common_name_en: string | null;
  kingdom: 'Plantae' | 'Animalia' | 'Fungi' | 'Chromista' | 'Bacteria' | 'Unknown';
  family: string | null;
  confidence: number;
  source: 'plantnet' | 'claude_haiku';
  raw: unknown;
};

type CascadeAttempt = {
  provider: string;
  confidence: number | null;
  error?: string;
};

import { isPlantLikeHint } from './_helpers.ts';
import { buildCredentialChain, tryCredentialChain, type CredSupplier } from './credential-chain.ts';
import { CASCADE_ONLY, decideIdentificationWrite, timingSafeEqual, type ObserverLookup } from './write-auth.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
import { withErrorReporting } from '../_shared/error-reporter.ts';

const CONFIDENCE_THRESHOLD = 0.7;
const RACE_TIMEOUT_MS = 30_000;
/** Abort reason when the race runs out of time (another runner winning aborts with none). */
export const RACE_TIMED_OUT = 'race_timeout';

interface PersonalCredential {
  secret: string;
  kind: CredentialKind;
  model: string;
  endpoint: string | null;
}

/**
 * #655: resolve the JWT user's own Vault credential when they have one
 * marked `use_personally = true`. This bypasses sponsorship_usage and
 * pool consumption — the owner pays for their own calls. Returns null
 * when the user has no personal credential set up.
 *
 * Currently scoped to `provider = 'anthropic'` to match the existing
 * cascade contract; pool/sponsorship + the Claude runner are the only
 * paths that consume server-side credentials today.
 */
async function resolvePersonalCredential(
  supabase: SupabaseClient,
  userId: string,
): Promise<PersonalCredential | null> {
  const { data, error } = await supabase
    .from('sponsor_credentials')
    .select('id, kind, vault_secret_id, preferred_model, endpoint')
    .eq('user_id', userId)
    .eq('use_personally', true)
    .eq('provider', 'anthropic')
    // Claude subscription tokens are kept but no longer used.
    .neq('kind', 'oauth_token')
    .is('revoked_at', null)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as {
    id: string; kind: CredentialKind; vault_secret_id: string;
    preferred_model: string | null; endpoint: string | null;
  };
  const secret = await decryptCredential(supabase, row.vault_secret_id);
  return {
    secret,
    kind: row.kind,
    model: row.preferred_model ?? defaultClaudeModel(),
    endpoint: row.endpoint,
  };
}

// ─────────────── pure helpers ───────────────

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

// ─────────────── runner: PlantNet ───────────────

/**
 * Set by a runner that returns null because its provider could not be used,
 * not because it found nothing. Only an HTTP status or a fixed word: never
 * provider text, which can echo a key or the request.
 */
type ProviderFailure = { error?: string };

/**
 * What a provider call that threw means: nothing when another runner won
 * (the race aborted it), 'timeout' when the race ran out of time.
 */
export function failureWordForThrow(signal?: AbortSignal): string | null {
  if (!signal?.aborted) return 'request_failed';
  return signal.reason === RACE_TIMED_OUT ? 'timeout' : null;
}

/** Thrown by a runner to record a ProviderFailure word as its attempt's error. */
export class RunnerFailure extends Error {
  constructor(word: string) {
    super(word);
    this.name = 'RunnerFailure';
  }
}

async function callPlantNet(
  imageBytes: Uint8Array<ArrayBuffer>,
  clientKey?: string,
  signal?: AbortSignal,
  failure?: ProviderFailure,
): Promise<IDResult | null> {
  const key = clientKey || Deno.env.get('PLANTNET_API_KEY');
  if (!key) {
    // retry-unidentified reads this exact text as "not configured" (PROVIDER_NO_KEY).
    if (failure) failure.error = 'no key';
    // Why: a missing key returns null silently, which presents to the user
    // as "no plant suggestion" indistinguishable from "PlantNet found nothing".
    // Surface the misconfig so an operator grepping function logs sees it.
    console.warn(`[identify] callPlantNet skipped: no key (clientKey=${clientKey ? 'set' : 'unset'}, env=unset)`);
    return null;
  }

  const form = new FormData();
  form.append('images', new Blob([imageBytes], { type: 'image/jpeg' }), 'photo.jpg');
  form.append('organs', 'auto');

  const res = await fetch(
    `https://my-api.plantnet.org/v2/identify/all?api-key=${encodeURIComponent(key)}&lang=es&nb-results=5`,
    { method: 'POST', body: form, signal },
  );
  if (!res.ok) {
    // Auth, quota and server errors mean PlantNet could not answer at all; other
    // 4xx (404 "species not found", a photo it rejects) are about this photo.
    if (failure && (res.status === 401 || res.status === 403 || res.status === 429 || res.status >= 500)) {
      failure.error = `HTTP ${res.status}`;
    }
    // Why: PlantNet failures (401 revoked key, 403 IP allowlist, 429 quota
    // exhausted, 5xx upstream) previously returned null silently. Log status
    // + body snippet so operators can distinguish the cases. Key itself is
    // never logged — only whether the call used a BYO or operator key.
    let bodySnippet = '';
    try { bodySnippet = (await res.text()).slice(0, 200); } catch { /* ignore */ }
    console.warn(`[identify] callPlantNet failed: HTTP ${res.status} ${res.statusText}, body=${bodySnippet}, key_source=${clientKey ? 'byo' : 'operator'}`);
    return null;
  }
  const json = await res.json() as {
    results: Array<{
      score: number;
      species: {
        scientificNameWithoutAuthor: string;
        commonNames: string[];
        family: { scientificNameWithoutAuthor: string };
      };
    }>;
  };

  const top = json.results?.[0];
  if (!top) return null;

  return {
    scientific_name: top.species.scientificNameWithoutAuthor,
    common_name_es: top.species.commonNames?.[0] ?? null,
    common_name_en: null,
    kingdom: 'Plantae',
    family: top.species.family?.scientificNameWithoutAuthor ?? null,
    confidence: top.score,
    source: 'plantnet',
    raw: json,
  };
}

/** PlantNet as a race runner: a PlantNet that could not answer is an errored attempt. */
function plantnetRunner(imageBytes: Uint8Array<ArrayBuffer>, clientKey?: string): ServerRunner {
  return async (signal) => {
    const failure: ProviderFailure = {};
    const r = await callPlantNet(imageBytes, clientKey, signal, failure);
    if (failure.error) throw new RunnerFailure(failure.error);
    return r;
  };
}

// ─────────────── runner: Claude Haiku vision ───────────────

interface ClaudeContext {
  /** Already coarse: the provider is a third party and never gets the precise point. */
  place?: { lat: number; lng: number };
  /** When set, overrides the credential.kind → provider mapping. Used
   *  for sponsored / pool calls where the provider/model came from
   *  the sponsor_credentials row. */
  resolvedCredential?: ResolvedCredential;
  plantnet_candidates?: string[];
  /**
   * Pre-resolved Anthropic credential. Either the BYO key forwarded by the
   * client, or a sponsor-supplied secret decrypted from Vault. The runner
   * does NOT fall back to env vars — the caller decides credential source.
   */
  credential?: { secret: string; kind: CredentialKind };
  signal?: AbortSignal;
  /** MegaDetector bounding box forwarded to the vision provider. */
  crop_bbox?: [number, number, number, number];
  /** Filled when the provider could not answer (see ProviderFailure). */
  failure?: ProviderFailure;
}

/** Auth, quota and server errors: the provider could not answer at all. */
function isServiceFailureStatus(status: number): boolean {
  return status === 401 || status === 403 || status === 429 || status >= 500;
}

async function callClaudeHaiku(
  imageBytes: Uint8Array,
  mimeType: string,
  context: ClaudeContext,
): Promise<IDResult | null> {
  // Multi-provider path (M27.1, #116/#118): when a resolved credential
  // is supplied, dispatch via the abstraction layer. The legacy
  // BYO-key path (no resolvedCredential, just `credential`) falls
  // through to direct-Anthropic for backwards compat.
  if (context.resolvedCredential) {
    return await callViaProvider(imageBytes, mimeType, context, context.resolvedCredential);
  }
  if (!context.credential) return null;

  // Legacy BYO direct-Anthropic path.
  const legacyCred: ResolvedCredential = {
    kind: context.credential.kind,
    secret: context.credential.secret,
    model: defaultClaudeModel(),
    endpoint: null,
  };
  return await callViaProvider(imageBytes, mimeType, context, legacyCred);
}

/**
 * A retired or unknown model id used to degrade cloud ID to PlantNet-only
 * with nothing but a null result (S10). The cascade still falls back the
 * same way; this makes it an `error` row the ops heartbeat counts.
 * Model ids are not secret; no key or body is recorded.
 */
async function reportModelUnavailable(info: ModelUnavailableInfo): Promise<void> {
  console.warn(`[identify] vision model unavailable kind=${info.kind} model=${info.model} status=${info.status} reason=${info.reason}`);
  await recordFunctionError('identify', 'vision_model_unavailable', {
    severity: 'error',
    context: {
      provider_kind: info.kind,
      model: info.model,
      http_status: info.status,
      reason: info.reason,
    },
  });
}

export async function callViaProvider(
  imageBytes: Uint8Array,
  mimeType: string,
  context: ClaudeContext,
  cred: ResolvedCredential,
): Promise<IDResult | null> {
  const b64 = bytesToBase64(imageBytes);

  const userText = context.plantnet_candidates?.length
    ? `PlantNet suggests: ${context.plantnet_candidates.join(', ')}. Confirm or correct.`
    : context.place
      ? `Approximate location: ${context.place.lat}, ${context.place.lng}. Identify this species.`
      : 'Identify this species.';

  const failure = context.failure;
  let provider;
  try {
    provider = buildProvider(cred);
  } catch (err) {
    console.warn(`[identify] buildProvider failed for kind=${cred.kind}: ${err instanceof Error ? err.message : String(err)}`);
    if (failure) failure.error = 'provider_config';
    return null;
  }
  let visionResult: VisionResult | null;
  try {
    visionResult = await provider.identify({
      imageBase64: b64,
      mimeType,
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      userText,
      signal: context.signal,
      crop_bbox: context.crop_bbox,
      onModelUnavailable: async (info) => {
        if (failure) failure.error = 'model_unavailable';
        await reportModelUnavailable(info);
      },
      onConfigError: () => {
        if (failure) failure.error = 'provider_config';
      },
      onHttpError: (status, reason) => {
        if (!failure || failure.error) return;
        if (reason) failure.error = reason;
        else if (isServiceFailureStatus(status)) failure.error = `HTTP ${status}`;
      },
    });
  } catch (err) {
    // Re-throw 401s so the cascade can fall through to the next credential.
    if (err instanceof CredentialUnauthorizedError) throw err;
    // The name only: a fetch error's message can carry the request URL (and a key in it).
    console.warn(`[identify] provider.identify failed kind=${cred.kind}: ${err instanceof Error ? err.name : 'unknown'}`);
    const word = failureWordForThrow(context.signal);
    if (failure && word) failure.error = word;
    return null;
  }
  if (!visionResult) return null;
  return {
    scientific_name: visionResult.scientific_name,
    common_name_es:  visionResult.common_name_es,
    common_name_en:  visionResult.common_name_en,
    kingdom:         visionResult.kingdom,
    family:          visionResult.family,
    confidence:      visionResult.confidence,
    source:          visionResult.source as IDResult['source'],
    raw:             visionResult.raw,
  };
}

// ─────────────── runner: ONNX-base placeholder ───────────────
//
// Server-side ONNX inference is not bundled into the EF (no onnxruntime in
// Deno Deploy without WASM weights). The runner is wired in so the parallel
// race shape is symmetric; it always returns null and never participates.
// When we ship a server-side ONNX-base path (likely behind a flag), this
// is the only function that needs to grow.
async function callOnnxBase(
  _imageBytes: Uint8Array,
  _signal?: AbortSignal,
): Promise<IDResult | null> {
  return null;
}

// ─────────────── parallel cascade ───────────────

type ServerRunner = (signal: AbortSignal) => Promise<IDResult | null>;

interface RunCascadeResult {
  result: IDResult | null;
  errors: Record<string, string>;
  attempts: CascadeAttempt[];
}

/**
 * Run every supplied runner in parallel; resolve as soon as one returns a
 * result with confidence ≥ CONFIDENCE_THRESHOLD (and abort the rest). If
 * none crosses the threshold, return the highest-confidence response that
 * did succeed. If everything fails, `result: null` and the caller can
 * surface the per-runner errors.
 *
 * Pure orchestration — kept here so the runner functions stay testable in
 * isolation when we eventually build a Deno test harness.
 */
export async function runServerCascade(
  runners: Record<string, ServerRunner>,
  threshold = CONFIDENCE_THRESHOLD,
  timeoutMs = RACE_TIMEOUT_MS,
): Promise<RunCascadeResult> {
  const entries = Object.entries(runners);
  if (entries.length === 0) return { result: null, errors: { _: 'no runners' }, attempts: [] };

  const ctrl = new AbortController();
  const timeoutId = setTimeout(() => ctrl.abort(RACE_TIMED_OUT), timeoutMs);

  const collected: Array<{ id: string; result: IDResult }> = [];
  const errors: Record<string, string> = {};
  const attempts: CascadeAttempt[] = [];
  let winner: { id: string; result: IDResult } | null = null;

  const promises = entries.map(([id, runner]) =>
    runner(ctrl.signal)
      .then((r) => {
        if (r && r.confidence >= threshold && !winner) {
          winner = { id, result: r };
          attempts.push({ provider: id, confidence: r.confidence });
          ctrl.abort();
        } else if (r) {
          collected.push({ id, result: r });
          attempts.push({ provider: id, confidence: r.confidence });
        } else {
          attempts.push({ provider: id, confidence: null });
        }
      })
      .catch((err: unknown) => {
        // Only a fixed word or status goes in an attempt: a raw message can
        // carry the request URL, and a key in it.
        if (err instanceof RunnerFailure) {
          errors[id] = err.message;
          attempts.push({ provider: id, confidence: null, error: err.message });
        } else if (!ctrl.signal.aborted) {
          console.warn(`[identify] runner ${id} failed: ${err instanceof Error ? err.name : 'unknown'}`);
          errors[id] = 'request_failed';
          attempts.push({ provider: id, confidence: null, error: 'request_failed' });
        }
      }),
  );

  try {
    await Promise.allSettled(promises);
  } finally {
    clearTimeout(timeoutId);
  }

  if (winner) return { result: (winner as { id: string; result: IDResult }).result, errors, attempts };
  if (collected.length > 0) {
    collected.sort((a, b) => b.result.confidence - a.result.confidence);
    return { result: collected[0].result, errors, attempts };
  }
  return { result: null, errors, attempts };
}

// ─────────────── HTTP handler ───────────────

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-rastrum-build, x-rastrum-cascade',
  'Access-Control-Max-Age': '86400',
};

function corsResponse(body: BodyInit | null, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(body, { ...init, headers });
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== 'POST') {
    return corsResponse('Method not allowed', { status: 405 });
  }

  const hasAuth = req.headers.has('authorization')
    && req.headers.get('authorization')!.toLowerCase().startsWith('bearer ');

  // Service-role client for sponsorship lookups, vault decryption, usage
  // writes, and the eventual identifications insert. Created lazily so
  // anonymous BYO calls (no JWT, no sponsorship) don't pay the round trip.
  const serviceRole = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  const supabaseUrl = Deno.env.get('SUPABASE_URL');
  let serviceDb: SupabaseClient | null = null;
  function db(): SupabaseClient {
    if (!serviceDb) {
      if (!serviceRole || !supabaseUrl) {
        throw new Error('Missing SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY');
      }
      serviceDb = createClient(supabaseUrl, serviceRole, { auth: { persistSession: false, autoRefreshToken: false } });
    }
    return serviceDb;
  }

  // Resolve the JWT-bearing user (if any). Used as the sponsorship beneficiary
  // and as the rate-limit subject. Anonymous callers fall through to BYO-only.
  let beneficiaryId: string | null = null;
  const bearer = hasAuth ? req.headers.get('authorization')!.slice('Bearer '.length).trim() : '';
  // Server-to-server callers (retry-unidentified, api, mcp) send the
  // service-role key itself as the bearer.
  const isServiceCaller = !!serviceRole && bearer.length > 0 && timingSafeEqual(bearer, serviceRole);
  if (hasAuth && !isServiceCaller && serviceRole && supabaseUrl) {
    try {
      const { data, error } = await db().auth.getUser(bearer);
      if (!error && data.user) beneficiaryId = data.user.id;
    } catch {
      beneficiaryId = null;
    }
  }

  // Per-IP rate limit for every caller that is neither a verified user nor
  // the service caller: guests on the /identify page (supabase-js sends the
  // anon key as the bearer), a missing header, or a token that does not
  // resolve to a user. Otherwise they could drain the shared PlantNet quota.
  if (needsAnonRateLimit({ isServiceCaller, userId: beneficiaryId })) {
    // Persistent rate-limit (#581): backed by Postgres (anon_rate_limit
    // table + 6h cleanup cron), not per-isolate memory.
    const ip = req.headers.get('cf-connecting-ip')
      ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
      ?? 'unknown';
    if (supabaseUrl && serviceRole) {
      const allowed = await checkAnonRateLimit(db(), ip, 'identify', GUEST_LIMIT_PER_HOUR, GUEST_LIMIT_WINDOW_SEC);
      if (!allowed) {
        return corsResponse(
          JSON.stringify({ error: 'rate_limited', retry_after_seconds: GUEST_LIMIT_WINDOW_SEC }),
          { status: 429, headers: { 'content-type': 'application/json' } },
        );
      }
    }
    // If env is not set we fail open — better to serve traffic than to
    // brick the EF when env is misconfigured. Misconfiguration is loud
    // elsewhere (the function would 500 on serviceRole reads anyway).
  }

  let body: IdentifyRequest;
  try {
    body = await req.json();
  } catch {
    return corsResponse('Invalid JSON', { status: 400 });
  }

  if (!body.observation_id || (!body.image_url && !body.image_data)) {
    return corsResponse('Missing observation_id and image_url or image_data', { status: 400 });
  }

  // observation_id is 'cascade-only' or an observation UUID. Anything else
  // would only reach the owner lookup as a Postgres cast error.
  if (body.observation_id !== CASCADE_ONLY && !UUID_RE.test(String(body.observation_id))) {
    return corsResponse(
      JSON.stringify({ error: 'invalid_observation_id' }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    );
  }

  const byoPlantnet = body.client_keys?.plantnet;
  const byoAnthropicRaw = body.client_keys?.anthropic ?? body.client_anthropic_key;
  // A Claude subscription token is not an API key: ignored as if absent.
  const byoAnthropic = typeof byoAnthropicRaw === 'string' && byoAnthropicRaw.trim().startsWith('sk-ant-oat')
    ? undefined : byoAnthropicRaw;

  // Write gate: decide up front whether a result may be written onto
  // body.observation_id, so a caller who may not write is refused before
  // any provider quota is spent. See ./write-auth.ts.
  const writeDecision = await decideIdentificationWrite({
    observationId: body.observation_id,
    isServiceCaller,
    userId: beneficiaryId,
    actorUserId: isServiceCaller && typeof body.actor_user_id === 'string' && body.actor_user_id.length > 0
      ? body.actor_user_id
      : null,
    lookupObserver: async (id: string): Promise<ObserverLookup> => {
      const { data, error } = await db()
        .from('observations')
        .select('observer_id')
        .eq('id', id)
        .maybeSingle();
      if (error) return { error: true };
      if (!data) return { found: false };
      return { found: true, observerId: (data as { observer_id: string | null }).observer_id };
    },
  });
  if (writeDecision.kind === 'deny') {
    return corsResponse(
      JSON.stringify({ error: 'forbidden', reason: writeDecision.reason }),
      { status: 403, headers: { 'content-type': 'application/json' } },
    );
  }
  if (writeDecision.kind === 'skip' && writeDecision.reason === 'owner_lookup_failed') {
    await recordFunctionError('identify', 'write_owner_lookup_failed', { severity: 'error' });
  }

  // Resolve image bytes — prefer image_data (already on the wire) over
  // image_url. Both paths can throw (malformed base64, non-OK fetch); a
  // bad image is a client/input problem, not a server fault — return a
  // clean 422 JSON instead of an opaque 500 so the caller can show why.
  let imageBytes: Uint8Array<ArrayBuffer>;
  try {
    if (body.image_data) {
      const base64 = body.image_data.replace(/^data:[^;]+;base64,/, '');
      const binary = atob(base64);
      imageBytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) imageBytes[i] = binary.charCodeAt(i);
    } else {
      imageBytes = await fetchImageBytes(body.image_url!, imageHostPolicy((k) => Deno.env.get(k)));
    }
  } catch (e) {
    const hint = e instanceof ImageFetchError
      ? IMAGE_FETCH_HINT[e.code]
      : 'Could not decode the image. Re-upload a JPEG or PNG.';
    return corsResponse(
      JSON.stringify({ error: 'image_unreadable', hint }),
      { status: 422, headers: { 'content-type': 'application/json' } },
    );
  }
  if (imageBytes.byteLength === 0) {
    return corsResponse(
      JSON.stringify({ error: 'image_unreadable', hint: 'The image was empty. Re-upload a JPEG or PNG.' }),
      { status: 422, headers: { 'content-type': 'application/json' } },
    );
  }
  const mimeType = 'image/jpeg';

  // Credential resolution — ordered fallback chain (#693).
  //
  // Each supplier is lazy: it's only invoked when the previous credential
  // returned 401. The pool slot is consumed atomically at resolve-time via
  // `consume_pool_slot()`; if the pool credential then 401s, we surface a
  // hard failure (the slot is already spent, and the issue spec says pool
  // is the last resort).
  //
  // Resolution order:
  //   1. Owner-personal Vault credential (#655, #664) — `use_personally = true`.
  //   2. BYO key forwarded by the client (client_keys.anthropic).
  //   3. Sponsor-supplied credential via _shared/sponsorship.ts.
  //   4. Platform pool — round-robin via `consume_pool_slot()` RPC.
  //   5. Nothing — the Claude runner is skipped.

  interface CredentialWithMeta {
    cred: ResolvedCredential;
    sponsorCtx: ResolvedSponsorship | null;
    poolInfo: { poolId: string; credentialId: string } | null;
    label: string;   // for logging only — never contains the secret
  }

  // Step 1: personal Vault credential (#655).
  let personalCred: CredentialWithMeta | null = null;
  if (beneficiaryId) {
    try {
      const personal = await resolvePersonalCredential(db(), beneficiaryId);
      if (personal) {
        personalCred = {
          cred: {
            kind:     personal.kind as ResolvedCredential['kind'],
            secret:   personal.secret,
            model:    personal.model,
            endpoint: personal.endpoint,
          },
          sponsorCtx: null,
          poolInfo: null,
          label: 'personal',
        };
      }
    } catch (err) {
      console.warn(`[identify] personal credential resolution failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Lazy suppliers for steps 2–4. Each returns null if the slot is
  // unavailable (no sponsorship, no pool capacity, rate-limited, etc.).
  let sponsorshipSkipReason: string | null = null;

  const byoSupplier = (): CredentialWithMeta | null => {
    if (!byoAnthropic) return null;
    return {
      cred: { kind: 'api_key', secret: byoAnthropic, model: defaultClaudeModel(), endpoint: null },
      sponsorCtx: null,
      poolInfo: null,
      label: 'byo',
    };
  };

  const sponsorshipSupplier = async (): Promise<CredentialWithMeta | null> => {
    if (!beneficiaryId) return null;
    try {
      const rl = await checkAndBumpRateLimit(db(), beneficiaryId, 'anthropic');
      if (!rl.allowed) {
        sponsorshipSkipReason = rl.reason ?? 'rate_limit';
        if (rl.reason?.startsWith('rate_limit:')) {
          const ctxNow = await resolveSponsorship(db(), beneficiaryId, 'anthropic');
          if (ctxNow) await autoPauseSponsorship(db(), ctxNow.sponsorshipId, rl.reason, beneficiaryId);
        }
        return null;
      }
      const ctx = await resolveSponsorship(db(), beneficiaryId, 'anthropic');
      // resolve_sponsorship skips subscription tokens; never use one either way.
      if (!ctx || ctx.kind === 'oauth_token') return null;
      const secret = await decryptCredential(db(), ctx.vaultSecretId);
      return {
        cred: {
          kind:     ctx.kind as ResolvedCredential['kind'],
          secret,
          model:    ctx.preferredModel,
          endpoint: ctx.endpoint,
        },
        sponsorCtx: ctx,
        poolInfo: null,
        label: 'sponsorship',
      };
    } catch (err) {
      console.warn(`[identify] sponsorship resolution failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const poolSupplier = async (): Promise<CredentialWithMeta | null> => {
    if (!beneficiaryId) return null;
    try {
      const { data: poolRows, error: poolErr } = await db().rpc('consume_pool_slot', {
        p_user_id: beneficiaryId,
      });
      if (poolErr) {
        console.warn(`[identify] consume_pool_slot failed: ${poolErr.message}`);
        return null;
      }
      if (!Array.isArray(poolRows) || poolRows.length === 0) return null;
      const slot = poolRows[0] as {
        pool_id: string; credential_id: string; preferred_model: string;
      };
      const { data: credRow, error: credErr } = await db()
        .from('sponsor_credentials')
        .select('kind, vault_secret_id, endpoint')
        .eq('id', slot.credential_id)
        .single();
      if (credErr) {
        console.warn(`[identify] pool credential lookup failed: ${credErr.message}`);
        return null;
      }
      if (!credRow) return null;
      const kind = (credRow as { kind: CredentialKind }).kind;
      // consume_pool_slot skips subscription-token pools; never use one either way.
      if (kind === 'oauth_token') return null;
      const secret = await decryptCredential(db(), (credRow as { vault_secret_id: string }).vault_secret_id);
      return {
        cred: {
          kind:     kind as ResolvedCredential['kind'],
          secret,
          model:    slot.preferred_model,
          endpoint: (credRow as { endpoint: string | null }).endpoint,
        },
        sponsorCtx: null,
        poolInfo: { poolId: slot.pool_id, credentialId: slot.credential_id },
        label: 'pool',
      };
    } catch (err) {
      console.warn(`[identify] pool resolution failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const credChain = buildCredentialChain<CredentialWithMeta>({
    personal: personalCred,
    byo: byoSupplier,
    sponsorship: sponsorshipSupplier,
    pool: poolSupplier,
  });

  function callClaudeWithFallback(
    imgBytes: Uint8Array,
    mime: string,
    context: Omit<ClaudeContext, 'credential' | 'resolvedCredential'>,
    chain: CredSupplier<CredentialWithMeta>[],
  ): Promise<{ result: IDResult | null; winner: CredentialWithMeta | null }> {
    let refused = false;
    return tryCredentialChain(
      chain,
      (meta) => callClaudeHaiku(imgBytes, mime, {
        ...context,
        credential: { secret: meta.cred.secret, kind: meta.cred.kind as CredentialKind },
        resolvedCredential: meta.cred,
      }),
      (err) => err instanceof CredentialUnauthorizedError,
      (meta) => {
        refused = true;
        console.warn(`[identify] credential 401 on label=${meta.label} kind=${meta.cred.kind} — falling through to next (user_id=${beneficiaryId ?? 'anon'})`);
        // Best-effort structured log — never blocks.
        if (serviceRole && supabaseUrl) {
          reportFunctionError(
            db(),
            'identify',
            'byo_401_fallthrough',
            beneficiaryId,
            { credential_label: meta.label, credential_kind: meta.cred.kind },
          ).catch(() => {/* swallow — reporter is best-effort */});
        }
      },
    ).then((out) => {
      // Every credential tried was refused: Claude could not answer at all.
      if (!out.winner && refused && context.failure && !context.failure.error) context.failure.error = 'unauthorized';
      return out;
    });
  }

  // Snapshot the resolved state after identification so usage recording
  // and pool-drip work correctly regardless of which credential won.
  let sponsorshipCtx: ResolvedSponsorship | null = null;
  let poolUsed: { poolId: string; credentialId: string } | null = null;
  // hasAnyCred: true when at least one supplier would have produced a
  // credential, used for the error hint message.
  const hasAnyCred = personalCred !== null || !!byoAnthropic || !!beneficiaryId;

  let result: IDResult | null = null;
  let cascadeAttempts: CascadeAttempt[] | null = null;
  let providerUsed: string | null = null;

  const claudeContext: Omit<ClaudeContext, 'credential' | 'resolvedCredential'> = {
    place: Number.isFinite(body.location?.lat) && Number.isFinite(body.location?.lng)
      ? coarsePoint(body.location!)
      : undefined,
    crop_bbox: body.crop_bbox,
  };

  if (body.force_provider === 'plantnet') {
    const failure: ProviderFailure = {};
    result = await callPlantNet(imageBytes, byoPlantnet, undefined, failure);
    if (failure.error) cascadeAttempts = [{ provider: 'plantnet', confidence: null, error: failure.error }];
  } else if (body.force_provider === 'claude_haiku') {
    const failure: ProviderFailure = {};
    const { result: r, winner } = await callClaudeWithFallback(
      imageBytes, mimeType, { ...claudeContext, failure }, credChain,
    );
    result = r;
    if (!r && failure.error) cascadeAttempts = [{ provider: 'claude_haiku', confidence: null, error: failure.error }];
    if (winner) {
      sponsorshipCtx = winner.sponsorCtx;
      poolUsed = winner.poolInfo;
      providerUsed = winner.label;
    }
  } else if (body.cascade) {
    // Cascade mode: build the runners map dynamically based on user_hint,
    // apply excluded_providers filter, then preferred_providers ordering.
    // Mirrors the client-side cascade from src/lib/identifiers/cascade.ts.
    const allRunners: Record<string, ServerRunner> = {};
    const isPlantLike = isPlantLikeHint(body.user_hint);
    if (isPlantLike) {
      // A PlantNet that could not answer is an errored attempt, not "nothing found".
      allRunners.plantnet = plantnetRunner(imageBytes, byoPlantnet);
    }
    // Claude runner uses the fallback chain — the signal is forwarded for
    // abort on cascade timeout, but credential fallback is still sequential.
    allRunners.claude_haiku = async (signal) => {
      const failure: ProviderFailure = {};
      const { result: r, winner } = await callClaudeWithFallback(
        imageBytes, mimeType, { ...claudeContext, signal, failure }, credChain,
      );
      if (winner) {
        sponsorshipCtx = winner.sponsorCtx;
        poolUsed = winner.poolInfo;
        providerUsed = winner.label;
      }
      // A Claude that could not answer is an errored attempt, not "nothing found".
      if (!r && failure.error) throw new RunnerFailure(failure.error);
      return r;
    };
    allRunners.onnx_base = (signal) => callOnnxBase(imageBytes, signal);
    // Future: add new server-side plugins here.

    // Apply excluded_providers filter.
    const excluded = new Set(body.excluded_providers ?? []);
    for (const id of excluded) {
      delete allRunners[id];
    }

    // Apply preferred_providers ordering: preferred first (in declared
    // order), then remaining runners in their default insertion order.
    const preferred = body.preferred_providers ?? [];
    const orderedRunners: Record<string, ServerRunner> = {};
    for (const id of preferred) {
      if (allRunners[id]) {
        orderedRunners[id] = allRunners[id];
      }
    }
    const preferredSet = new Set(preferred);
    for (const [id, runner] of Object.entries(allRunners)) {
      if (!preferredSet.has(id)) {
        orderedRunners[id] = runner;
      }
    }

    const cascaded = await runServerCascade(orderedRunners);
    result = cascaded.result;
    cascadeAttempts = cascaded.attempts;
  } else {
    // Default: race PlantNet, Claude Haiku (with credential fallback chain),
    // and (placeholder) ONNX-base in parallel. The first to return confidence
    // ≥ threshold wins; the rest are aborted.
    const runners: Record<string, ServerRunner> = {};
    const isPlantLike = isPlantLikeHint(body.user_hint);
    if (isPlantLike) {
      runners.plantnet = plantnetRunner(imageBytes, byoPlantnet);
    }
    runners.claude_haiku = async (signal) => {
      const failure: ProviderFailure = {};
      const { result: r, winner } = await callClaudeWithFallback(
        imageBytes, mimeType, { ...claudeContext, signal, failure }, credChain,
      );
      if (winner) {
        sponsorshipCtx = winner.sponsorCtx;
        poolUsed = winner.poolInfo;
        providerUsed = winner.label;
      }
      // A Claude that could not answer is an errored attempt, not "nothing found".
      if (!r && failure.error) throw new RunnerFailure(failure.error);
      return r;
    };
    runners.onnx_base = (signal) => callOnnxBase(imageBytes, signal);

    const cascaded = await runServerCascade(runners);
    result = cascaded.result;
    // On success the single-attempt stub below stays (aborted runners would read as failed).
    if (!result) cascadeAttempts = cascaded.attempts;
  }

  // If a sponsorship paid for the winning ID, record usage + threshold notify.
  // Gate on source !== 'plantnet' so we cover Anthropic-direct, Bedrock, Vertex,
  // OpenAI, Azure, Gemini — anything that consumed the sponsored credential.
  // PlantNet has its own quota and never pulls from sponsorship.
  if (
    result
    && result.source !== 'plantnet'
    && sponsorshipCtx
    && beneficiaryId
  ) {
    try {
      const usageBlock = (result.raw as { usage?: { input_tokens?: number; output_tokens?: number } }).usage;
      const usage = await recordUsage(db(), {
        sponsorshipId: sponsorshipCtx.sponsorshipId,
        sponsorId:     sponsorshipCtx.sponsorId,
        beneficiaryId,
        provider:      'anthropic',
        tokensIn:      usageBlock?.input_tokens,
        tokensOut:     usageBlock?.output_tokens,
      });
      await maybeNotifyThreshold(db(), sponsorshipCtx.sponsorshipId, usage.pctUsed);
    } catch (err) {
      // allowed: log level + no secret
      console.warn(`[identify] recordUsage failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Pool call sponsor drip: award 0.5 karma to the pool's sponsor each
  // time a beneficiary successfully uses a pool-funded identification.
  if (result && poolUsed) {
    try {
      const { data: poolRow, error: poolLookupErr } = await db()
        .from('sponsor_pools')
        .select('sponsor_id')
        .eq('id', poolUsed.poolId)
        .single();
      if (poolLookupErr) {
        console.warn(`[identify] pool sponsor lookup failed: ${poolLookupErr.message}`);
      } else if (poolRow) {
        const sponsorId = (poolRow as { sponsor_id: string }).sponsor_id;
        const { error: dripErr } = await db().rpc('add_karma_simple', {
          p_user_id: sponsorId,
          p_delta: 0.5,
          p_reason: 'pool_call_sponsor_drip',
        });
        if (dripErr) console.warn(`[identify] pool sponsor karma drip failed (${dripErr.code ?? 'no code'})`);
      }
    } catch (err) {
      console.warn(`[identify] pool sponsor karma drip failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (!result) {
    // force_provider:'plantnet' callers (the PWA's PlantNet runner) get a
    // PlantNet-specific message. The generic Claude-centric hints below are
    // nonsensical for a forced single-provider call and previously surfaced
    // verbatim to the user. The exact PlantNet HTTP failure is in the
    // function logs (callPlantNet warn, #1059).
    const errorPayload: Record<string, unknown> = body.force_provider === 'plantnet'
      ? {
          error: 'plantnet_no_result',
          hint: 'PlantNet could not identify this photo. Try a sharper photo of the whole plant (leaves, flowers, or fruit), or a different angle.',
        }
      : {
          error: hasAnyCred ? 'identification_failed' : 'no_id_engine_available',
          hint: hasAnyCred
            ? 'PlantNet returned nothing and Claude failed to parse the response.'
            : sponsorshipSkipReason
              ? `Claude skipped (${sponsorshipSkipReason}). Supply a BYO key, accept a sponsorship, or wait for the rate-limit window to reset.`
              : 'No Claude credential available. Supply a BYO key (client_keys.anthropic) or accept a sponsorship; the operator no longer provides a fallback key.',
        };
    if (cascadeAttempts) {
      errorPayload.cascade_attempts = cascadeAttempts;
    }
    return corsResponse(JSON.stringify(errorPayload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }

  // Whether the identification row was actually written: the answer says so.
  let persistFailure: string | null = null;
  if (writeDecision.kind === 'persist') {
    if (!serviceRole || !supabaseUrl) persistFailure = 'not_configured';
    if (serviceRole && supabaseUrl) {
      // Upsert the taxon so observations.primary_taxon_id can be resolved.
      // The identify cascade returns enough metadata (scientific_name, kingdom,
      // family, common names) to create a minimal taxa row. On conflict we
      // update the common names in case they improved (PlantNet → Claude or
      // vice-versa). We do NOT overwrite kingdom/family since those come from
      // authoritative sources (PlantNet / GBIF) and should not be clobbered.
      let taxonId: string | null = null;
      try {
        const taxonPayload = {
          scientific_name: result.scientific_name,
          common_name_es: result.common_name_es ?? null,
          common_name_en: result.common_name_en ?? null,
          kingdom: result.kingdom !== 'Unknown' ? result.kingdom : null,
          family: result.family ?? null,
          taxon_rank: 'species',
        };
        const { data: taxonRow, error: taxonErr } = await db()
          .from('taxa')
          .upsert(taxonPayload, {
            onConflict: 'scientific_name',
            ignoreDuplicates: false,
          })
          .select('id')
          .maybeSingle();
        if (taxonErr) {
          console.warn('[identify] taxa upsert failed (non-fatal)', taxonErr.message);
        } else if (taxonRow?.id) {
          taxonId = taxonRow.id as string;
        }
      } catch (e) {
        console.warn('[identify] taxa upsert exception (non-fatal)', e);
      }

      // #589: UNIQUE-safe insert via upsert RPC.
      const { error: writeErr } = await db().rpc('upsert_primary_identification', {
        p_observation_id: body.observation_id,
        p_scientific_name: result.scientific_name,
        p_taxon_id: taxonId,
        p_confidence: result.confidence,
        p_source: result.source,
        p_raw_response: result.raw as object,
      });
      if (writeErr) {
        persistFailure = 'write_failed';
        await recordFunctionError('identify', 'identification_write_failed', { severity: 'error', context: { pg_code: writeErr.code ?? null } });
      }

      // Fire-and-forget GBIF lineage enrichment for the upserted taxon.
      // The identify cascade only writes kingdom + family at insert; this
      // backfills phylum/class/order/genus from GBIF so the species/tree
      // visualisations can group properly. We never block the response on
      // this — failures are logged and absorbed.
      if (taxonId) {
        const efUrl = `${supabaseUrl}/functions/v1/enrich-taxon`;
        fetch(efUrl, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'authorization': `Bearer ${serviceRole}`,
          },
          body: JSON.stringify({ taxon_id: taxonId }),
        }).catch((err) => {
          console.warn(`[identify] enrich-taxon dispatch failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    }
  }

  const responsePayload: Record<string, unknown> = { ...result };
  // #591: always include cascade_attempts for trace replay. Stub a single-
  // attempt array when the runner didn't go through the cascade path
  // (force_provider, or a default race that found a result).
  responsePayload.cascade_attempts = cascadeAttempts
    ?? [{ provider: result.source, confidence: result.confidence }];
  // #693: surface which credential tier ultimately succeeded so the UI can
  // render correctly (e.g. "Identified via sponsorship" after BYO key 401).
  if (providerUsed) responsePayload.credential_used = providerUsed;
  // Callers that named a real observation learn whether the result was
  // saved (it is not when the row does not exist yet or the owner lookup
  // failed). cascade-only responses are unchanged.
  if (writeDecision.kind === 'persist' && persistFailure) {
    responsePayload.persisted = false;
    responsePayload.persist_skipped_reason = persistFailure;
  } else if (writeDecision.kind === 'persist') {
    responsePayload.persisted = true;
  } else if (writeDecision.kind === 'skip') {
    responsePayload.persisted = false;
    responsePayload.persist_skipped_reason = writeDecision.reason;
  }

  return corsResponse(JSON.stringify(responsePayload), {
    headers: { 'content-type': 'application/json' },
  });
}

serve(withErrorReporting('identify', handler));

// rastrum incident 2026-05-16: forced re-upload to recover from a
// Supabase Edge serving-layer drop (function ACTIVE in the control plane
// but 404 at the runtime; `supabase functions deploy` skipped unchanged
// bundles as a silent no-op). Behavior-neutral bundle-hash buster; safe to
// remove once Supabase confirms the platform root cause (support ticket).
;(globalThis as Record<string, unknown>).__rastrumRedeploy = "2026-05-16-serving-layer-recovery";
