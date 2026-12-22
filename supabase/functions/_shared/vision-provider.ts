/**
 * Multi-provider vision abstraction (#116, #118).
 *
 * The cascade in `identify/index.ts` used to call `api.anthropic.com`
 * directly with a hard-coded model string. This module replaces that
 * with a `VisionProvider` interface so the same call site can speak
 * Anthropic-direct, AWS Bedrock, OpenAI / Azure OpenAI, Google Gemini
 * (direct), or Vertex AI — picked at runtime from the credential row.
 *
 * Each provider is responsible for:
 *   - building its own auth header / signing
 *   - encoding the image (base64 + mime type) into the provider's request format
 *   - normalising the JSON response into the shared `VisionResult` shape
 *
 * The biodiversity system prompt is shared across all providers so the
 * downstream parser sees the same shape regardless of vendor.
 */

import { parseServiceAccount, getAccessToken } from './vertex-token.ts';
import { defaultBedrockModel, extraModelsEnv, readEnvList } from './model-config.ts';

export type CredentialKind =
  | 'api_key'              // Anthropic direct
  | 'oauth_token'          // Anthropic direct (OAT)
  | 'bedrock'              // AWS Bedrock IAM
  | 'openai_api_key'       // OpenAI direct
  | 'azure_openai'         // Azure OpenAI deployment
  | 'gemini_api_key'       // Google Gemini direct
  | 'vertex_ai';           // Google Vertex AI (service account)

export interface ResolvedCredential {
  kind: CredentialKind;
  /** The raw secret string. Format depends on `kind`. For Bedrock /
   *  Vertex AI this is a JSON document encoded as text. */
  secret: string;
  /** Provider-specific endpoint URL. Required for `azure_openai` and
   *  optional for `bedrock` (defaults to `bedrock-runtime.us-east-1`). */
  endpoint?: string | null;
  /** Model identifier as the provider expects it. */
  model: string;
}

export interface VisionResult {
  scientific_name: string;
  common_name_es: string | null;
  common_name_en: string | null;
  family: string | null;
  kingdom: 'Plantae' | 'Animalia' | 'Fungi' | 'Unknown';
  confidence: number;
  source: string;
  raw: unknown;
}

export interface VisionInput {
  imageBase64: string;
  mimeType: string;
  systemPrompt: string;
  userText: string;
  signal?: AbortSignal;
  /** Pixel-space bounding box [x1, y1, x2, y2] from MegaDetector.
   *  When set, providers append a focus instruction to the system prompt
   *  so the model concentrates on the detected animal region. */
  crop_bbox?: [number, number, number, number];
  /** Called when the provider answers that the model does not exist or was
   *  retired. The provider still returns null (the cascade's fallback is
   *  unchanged); the callback only makes the failure visible. Must not
   *  throw; errors from it are swallowed. */
  onModelUnavailable?: (info: ModelUnavailableInfo) => void | Promise<void>;
  /** Called with the HTTP status when the provider answers non-OK, and a
   *  fixed reason when the body says the account or key cannot be used
   *  (never the body itself). The provider still returns null. Must not throw. */
  onHttpError?: (status: number, reason: AccountErrorReason | null) => void;
  /** Called when the credential cannot be used as stored (unparseable
   *  secret, missing endpoint, token mint failed), before any call. */
  onConfigError?: () => void;
}

function configError(input: VisionInput): null {
  try { input.onConfigError?.(); } catch { /* reporting never changes the result */ }
  return null;
}

export type ModelUnavailableReason = 'model_not_found' | 'model_retired';

export interface ModelUnavailableInfo {
  kind: CredentialKind;
  model: string;
  status: number;
  reason: ModelUnavailableReason;
}

const RETIRED_RE = /deprecat|retire|decommission|end[- ]of[- ](its[- ])?life|no longer (available|supported)|has been (shut ?down|discontinued)/i;
const NOT_FOUND_RE = /not[ _-]?found|does not exist|doesn't exist|model_not_found|DeploymentNotFound|invalid model|model identifier is invalid|unknown model|unsupported model/i;
const MODELISH_RE = /model|deployment/i;

/**
 * Pure: does this failed provider response mean "the model id is gone"?
 * Covers Anthropic (404 not_found_error "model: …"), OpenAI
 * (404 model_not_found / "has been deprecated"), Gemini and Vertex
 * (404 "models/… is not found"), Bedrock (400 ValidationException "The
 * provided model identifier is invalid" / end-of-life) and Azure
 * (404 DeploymentNotFound). Auth (401/403) and rate limits (429) are never
 * classified here.
 */
export function classifyModelUnavailable(status: number, body: string): ModelUnavailableReason | null {
  if (status !== 400 && status !== 404 && status !== 410) return null;
  if (!MODELISH_RE.test(body)) return null;
  if (RETIRED_RE.test(body)) return 'model_retired';
  if (status === 410 || NOT_FOUND_RE.test(body)) return 'model_not_found';
  return null;
}

export type AccountErrorReason = 'billing' | 'key_invalid';

const BILLING_RE = /credit balance|billing|insufficient_quota|exceeded your current quota/i;
const KEY_INVALID_RE = /API_KEY_INVALID|api key not valid|invalid api key|invalid x-api-key|incorrect api key/i;

/** A non-OK answer whose body says the account or key cannot be used (some
 *  providers answer these with 400, like a bad request). */
export function classifyAccountError(body: string): AccountErrorReason | null {
  if (BILLING_RE.test(body)) return 'billing';
  if (KEY_INVALID_RE.test(body)) return 'key_invalid';
  return null;
}

/** On a non-OK response, read the body (only when someone listens) and fire
 *  onModelUnavailable if it says the model is gone. Always resolves null so
 *  the caller's `return null` fallback stays exactly as before. */
async function failedResponse(
  res: Response,
  input: VisionInput,
  kind: CredentialKind,
  model: string,
): Promise<null> {
  if (!input.onModelUnavailable && !input.onHttpError) return null;
  let body = '';
  try { body = (await res.text()).slice(0, 4000); } catch { /* status alone */ }
  try { input.onHttpError?.(res.status, classifyAccountError(body)); } catch { /* reporting never changes the result */ }
  try {
    const reason = input.onModelUnavailable ? classifyModelUnavailable(res.status, body) : null;
    if (reason) await input.onModelUnavailable!({ kind, model, status: res.status, reason });
  } catch {
    // Reporting must never change the provider's result.
  }
  return null;
}

/** Build the bbox focus instruction appended to the system prompt when
 *  a MegaDetector bounding box is supplied. Pure helper — exported for
 *  unit testing. */
export function buildBboxHint(bbox: [number, number, number, number]): string {
  const [x1, y1, x2, y2] = bbox;
  return `\nAn animal detector identified a subject in the bounding box from pixel (${x1},${y1}) to (${x2},${y2}). Focus your identification on the animal in that region.`;
}

export interface VisionProvider {
  identify(input: VisionInput): Promise<VisionResult | null>;
}

/**
 * Thrown by a VisionProvider when the upstream API rejects the
 * credential with HTTP 401 (key revoked, expired, or never valid).
 * The cascade catches this specifically so it can fall through to
 * the next credential rather than treating it as a hard failure.
 */
export class CredentialUnauthorizedError extends Error {
  constructor(public readonly kind: CredentialKind) {
    super(`credential_unauthorized: ${kind}`);
    this.name = 'CredentialUnauthorizedError';
  }
}

/**
 * Source of truth for the model identifiers each `CredentialKind`
 * accepts as `preferred_model`. Used by `assertValidModel()` to
 * reject a typo at the EF boundary instead of silently storing it
 * and failing later at `consume_pool_slot()` / `buildProvider()`.
 *
 * The lists mirror what `buildProvider()` actually dispatches to,
 * plus the per-provider suggestions surfaced in `SponsoringView`'s
 * `data-suggestions`. Add a model id here whenever a provider
 * grows a new accepted shorthand.
 *
 * `azure_openai` and `vertex_ai` are intentionally not validated
 * (see `SKIP_MODEL_VALIDATION` below).
 */
export const VALID_MODELS: Record<Exclude<CredentialKind, 'azure_openai' | 'vertex_ai'>, readonly string[]> = {
  // Anthropic-direct (api_key) and Claude Pro/Max OAuth (oauth_token)
  // share the same model id space.
  api_key: [
    'claude-haiku-4-5',
    'claude-haiku-4-6',
    'claude-sonnet-4-5',
    'claude-sonnet-4-6',
    'claude-opus-4',
    'claude-opus-4-5',
  ],
  oauth_token: [
    'claude-haiku-4-5',
    'claude-sonnet-4-5',
    'claude-opus-4-5',
  ],
  // Bedrock accepts the Anthropic shorthand (bedrockModelId() auto-
  // translates) and any pre-prefixed Bedrock model id (`us.…`,
  // `eu.…`, `apac.…`, or contains `:`). Pre-prefixed ids are
  // accepted as-is by `isAcceptedBedrockId()` below.
  bedrock: [
    'claude-haiku-4-5',
    'claude-sonnet-4-5',
    'claude-opus-4',
    'claude-opus-4-5',
    'amazon.titan-text-express-v1',
  ],
  openai_api_key: [
    'gpt-4o',
    'gpt-4o-mini',
    'gpt-5',
    'gpt-5-mini-2025-08-07',
    'gpt-5-nano-2025-08-07',
    'gpt-5.4-mini',
  ],
  gemini_api_key: [
    'gemini-1.5-flash',
    'gemini-1.5-pro',
    'gemini-2.0-flash',
    'gemini-2.0-flash-exp',
    'gemini-2.5-pro-preview',
  ],
};

/**
 * Credential kinds where `preferred_model` is intentionally
 * accepted as free text:
 *
 *   - `azure_openai`: the model is implicit in the deployment URL
 *     (`/openai/deployments/<deployment>/…`); the `model` field is
 *     a deployment alias chosen by the operator and there is no
 *     authoritative list at the platform level.
 *   - `vertex_ai`: the `model` field is a Vertex resource path like
 *     `projects/.../models/...` chosen at deployment time; not a
 *     fixed identifier.
 */
export const SKIP_MODEL_VALIDATION: ReadonlySet<CredentialKind> = new Set([
  'azure_openai',
  'vertex_ai',
]);

/**
 * VALID_MODELS[kind] plus the ids an operator added through
 * `VISION_EXTRA_MODELS_<KIND>` (comma-separated), so a provider's new model
 * can be accepted without a code change. Undefined for unvalidated kinds.
 */
export function validModelsFor(kind: CredentialKind): readonly string[] | undefined {
  const base = VALID_MODELS[kind as keyof typeof VALID_MODELS];
  if (!base) return undefined;
  const extra = readEnvList(extraModelsEnv(kind)).filter((m) => !base.includes(m));
  return extra.length > 0 ? [...base, ...extra] : base;
}

/** Bedrock pre-prefixed regional id, e.g. `us.anthropic.claude-haiku-4-5-v1:0`. */
function isAcceptedBedrockId(model: string): boolean {
  return model.includes(':') || /^(us|eu|apac)\./.test(model);
}

/**
 * Throw if `model` is not a registered identifier for `kind`.
 *
 * Null / undefined / empty `model` is accepted: callers pass it
 * through and the provider falls back to its built-in default
 * (e.g. `bedrockModelId('')` → `us.anthropic.claude-haiku-4-5-v1:0`).
 *
 * The thrown `Error` has a `valid` property listing the accepted
 * ids so the caller can echo the list back to the client. EF
 * handlers wrap this in `400 {error:'invalid_model', valid:[…]}`.
 */
export function assertValidModel(kind: CredentialKind, model: string | null | undefined): void {
  if (model === null || model === undefined || model === '') return;
  if (SKIP_MODEL_VALIDATION.has(kind)) return;
  if (kind === 'bedrock' && isAcceptedBedrockId(model)) return;
  const valid = validModelsFor(kind);
  if (!valid || !valid.includes(model)) {
    const err = new Error(`invalid_model: ${model} not valid for ${kind}`) as Error & { valid?: readonly string[] };
    err.valid = valid ?? [];
    throw err;
  }
}

/**
 * Build a provider for a given credential. Pure dispatcher — does
 * NOT touch network. Throws on unknown kinds so the cascade fails
 * fast instead of silently dropping a sponsorship credential.
 */
/**
 * Where a credential's `endpoint` may send photos, per kind. Bedrock and
 * Vertex take a region that is spliced into the official hostname, so only
 * a bare region name is accepted; OpenAI and Azure take a full https URL on
 * the provider's own domain; the other kinds ignore the field, so it must be
 * empty. Mirrors public.ai_endpoint_allowed() in supabase-schema.sql: keep
 * the two in step (tests/unit/vision-endpoint-allowlist.test.ts).
 */
export const ENDPOINT_PATTERNS: Record<CredentialKind, RegExp | null> = {
  api_key:        null,
  oauth_token:    null,
  gemini_api_key: null,
  bedrock:        /^[a-z]{2}(-gov)?-[a-z]+-[0-9]{1,2}$/,
  vertex_ai:      /^[a-z]+-[a-z]+[0-9]{1,2}$/,
  openai_api_key: /^https:\/\/api\.openai\.com\/v1\/[A-Za-z0-9\/_.-]*$/,
  azure_openai:   /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.(openai\.azure\.com|cognitiveservices\.azure\.com)\/[A-Za-z0-9\/_.~%=&?-]*$/,
};

export function isAllowedEndpoint(kind: CredentialKind, endpoint: string | null | undefined): boolean {
  if (endpoint == null || endpoint === '') return true;
  const pattern = ENDPOINT_PATTERNS[kind];
  return pattern !== null && pattern !== undefined && pattern.test(endpoint);
}

export function buildProvider(credential: ResolvedCredential): VisionProvider {
  if (!isAllowedEndpoint(credential.kind, credential.endpoint)) {
    throw new Error(`endpoint not allowed for credential kind ${credential.kind}`);
  }
  switch (credential.kind) {
    case 'api_key':
    case 'oauth_token':     return new AnthropicProvider(credential);
    case 'bedrock':         return new BedrockProvider(credential);
    case 'openai_api_key':  return new OpenAIProvider(credential);
    case 'azure_openai':    return new AzureOpenAIProvider(credential);
    case 'gemini_api_key':  return new GeminiProvider(credential);
    case 'vertex_ai':       return new VertexAIProvider(credential);
    default: {
      const _exhaustive: never = credential.kind;
      throw new Error(`unknown credential kind: ${String(_exhaustive)}`);
    }
  }
}

/** Default biodiversity system prompt used by all providers. */
export const DEFAULT_SYSTEM_PROMPT = [
  'You are a field biologist assistant specializing in Mexican biodiversity.',
  'Identify the species in the photo. Respond ONLY with valid JSON matching the schema.',
  'If you cannot identify, set confidence to 0 and explain in notes.',
  'Focus on species found in Mexico, Central America, and the Caribbean.',
].join('\n');

export const RESPONSE_SCHEMA_HINT =
  '\n\nRespond with JSON only: {"scientific_name": "", "common_name_es": "", "common_name_en": "", "family": "", "kingdom": "Plantae|Animalia|Fungi|Unknown", "confidence": 0.0, "nom_059_status": null, "notes": null, "alternative_species": []}';

// ── Helpers ──────────────────────────────────────────────────────────

interface ParsedJson {
  scientific_name?: string;
  common_name_es?: string | null;
  common_name_en?: string | null;
  family?: string | null;
  kingdom?: VisionResult['kingdom'];
  confidence?: number;
}

/** Strip markdown code fences and parse the JSON body. Returns null
 *  if the response can't be parsed — never throws. */
export function parseModelJson(text: string): ParsedJson | null {
  const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  try {
    return JSON.parse(cleaned) as ParsedJson;
  } catch {
    return null;
  }
}

/** Normalize a parsed JSON envelope into a VisionResult. Returns null
 *  if required fields are missing. */
export function toVisionResult(
  parsed: ParsedJson | null,
  source: string,
  raw: unknown,
): VisionResult | null {
  if (!parsed?.scientific_name) return null;
  return {
    scientific_name: parsed.scientific_name,
    common_name_es:  parsed.common_name_es ?? null,
    common_name_en:  parsed.common_name_en ?? null,
    family:          parsed.family ?? null,
    kingdom:         parsed.kingdom ?? 'Unknown',
    confidence:      typeof parsed.confidence === 'number' ? parsed.confidence : 0,
    source,
    raw,
  };
}

// ── Shared prompt helper ─────────────────────────────────────────────

/** Resolve the effective system prompt, appending bbox hint when present. */
function effectiveSystemPrompt(input: VisionInput): string {
  return input.crop_bbox
    ? input.systemPrompt + buildBboxHint(input.crop_bbox)
    : input.systemPrompt;
}

// ── Anthropic direct ────────────────────────────────────────────────
class AnthropicProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  async identify(input: VisionInput): Promise<VisionResult | null> {
    const headers: Record<string, string> = {
      'anthropic-version': '2023-06-01',
      'content-type':      'application/json',
    };
    if (this.cred.kind === 'oauth_token') headers['Authorization'] = `Bearer ${this.cred.secret}`;
    else                                  headers['x-api-key']     = this.cred.secret;

    const sysPrompt = effectiveSystemPrompt(input);
    const body = {
      model: this.cred.model,
      max_tokens: 512,
      system: [{ type: 'text', text: sysPrompt, cache_control: { type: 'ephemeral' } }],
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: input.mimeType, data: input.imageBase64 } },
          { type: 'text', text: input.userText + RESPONSE_SCHEMA_HINT },
        ],
      }],
    };

    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', headers, body: JSON.stringify(body), signal: input.signal,
    });
    if (res.status === 401) throw new CredentialUnauthorizedError(this.cred.kind);
    if (!res.ok) return await failedResponse(res, input, this.cred.kind, this.cred.model);
    const json = await res.json() as { content: Array<{ type: string; text?: string }> };
    const text = json.content?.find(c => c.type === 'text')?.text;
    if (!text) return null;
    return toVisionResult(parseModelJson(text), 'claude_haiku', json);
  }
}

// ── AWS Bedrock ─────────────────────────────────────────────────────
// Bedrock secret shape: JSON `{ region, accessKeyId, secretAccessKey, sessionToken? }`.
class BedrockProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  async identify(input: VisionInput): Promise<VisionResult | null> {
    const creds = parseBedrockSecret(this.cred.secret);
    if (!creds) return configError(input);
    const region = this.cred.endpoint || creds.region || 'us-east-1';
    // Auto-translate Anthropic-direct shorthand → Bedrock model ID.
    // The shared `preferred_model` column defaults to
    // `claude-haiku-4-5`; a Bedrock credential created without an
    // explicit Bedrock model still routes correctly.
    const modelId = bedrockModelId(this.cred.model);
    const url = `https://bedrock-runtime.${region}.amazonaws.com/model/${encodeURIComponent(modelId)}/invoke`;
    const body = {
      anthropic_version: 'bedrock-2023-05-31',
      max_tokens: 512,
      system: effectiveSystemPrompt(input),
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: input.mimeType, data: input.imageBase64 } },
          { type: 'text',  text: input.userText + RESPONSE_SCHEMA_HINT },
        ],
      }],
    };
    const headers = await signAwsV4({
      method: 'POST',
      service: 'bedrock',
      region,
      url,
      body: JSON.stringify(body),
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    });
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: input.signal });
    if (res.status === 401 || res.status === 403) throw new CredentialUnauthorizedError(this.cred.kind);
    if (!res.ok) return await failedResponse(res, input, this.cred.kind, modelId);
    const json = await res.json() as { content?: Array<{ type: string; text?: string }> };
    const text = json.content?.find(c => c.type === 'text')?.text;
    if (!text) return null;
    return toVisionResult(parseModelJson(text), 'bedrock', json);
  }
}

interface BedrockSecret {
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

/**
 * Translate the Anthropic-direct model shorthand into a Bedrock
 * model identifier. Pass-through for any string that already looks
 * like a Bedrock ID (contains `:` or starts with `us.`/`eu.`/`apac.`).
 *
 * Pure helper — exported for unit testing.
 */
export function bedrockModelId(model: string): string {
  if (!model) return defaultBedrockModel();
  if (model.includes(':')) return model;                   // already a Bedrock ID
  if (/^(us|eu|apac)\./.test(model)) return model;         // already prefixed
  // Map a small set of known Anthropic shorthands → Bedrock equivalents.
  const map: Record<string, string> = {
    'claude-haiku-4-5':  'us.anthropic.claude-haiku-4-5-v1:0',
    'claude-sonnet-4-5': 'us.anthropic.claude-sonnet-4-5-v1:0',
    'claude-opus-4':     'us.anthropic.claude-opus-4-v1:0',
  };
  return map[model] ?? model;
}

export function parseBedrockSecret(secret: string): BedrockSecret | null {
  try {
    const o = JSON.parse(secret) as Partial<BedrockSecret>;
    if (typeof o.accessKeyId !== 'string' || typeof o.secretAccessKey !== 'string') return null;
    return {
      region: o.region,
      accessKeyId: o.accessKeyId,
      secretAccessKey: o.secretAccessKey,
      sessionToken: o.sessionToken,
    };
  } catch {
    return null;
  }
}

/** Minimal AWS Sig V4 signer for the Bedrock InvokeModel POST. We
 *  hand-roll this to avoid pulling the full AWS SDK into the Edge
 *  Function bundle. The request shape (single POST with JSON body) is
 *  narrow enough that we don't need full SDK generality. */
async function signAwsV4(args: {
  method: string; service: string; region: string; url: string; body: string;
  accessKeyId: string; secretAccessKey: string; sessionToken?: string;
}): Promise<Record<string, string>> {
  const u = new URL(args.url);
  const now = new Date();
  const amzDate    = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const dateStamp  = amzDate.slice(0, 8);
  const host       = u.host;
  const payloadHash = await sha256Hex(args.body);
  const canonicalUri = u.pathname.replace(/%2F/g, '/');  // bedrock keeps slashes
  const canonicalRequest = [
    args.method,
    canonicalUri,
    '',                              // query string is empty
    `host:${host}`,
    `x-amz-content-sha256:${payloadHash}`,
    `x-amz-date:${amzDate}`,
    args.sessionToken ? `x-amz-security-token:${args.sessionToken}` : '',
    '',
    args.sessionToken
      ? 'host;x-amz-content-sha256;x-amz-date;x-amz-security-token'
      : 'host;x-amz-content-sha256;x-amz-date',
    payloadHash,
  ].filter((line, i, arr) => !(line === '' && arr[i + 1] === '')).join('\n');

  const credentialScope = `${dateStamp}/${args.region}/${args.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');
  const kDate    = await hmacRaw(`AWS4${args.secretAccessKey}`, dateStamp);
  const kRegion  = await hmacRaw(kDate,    args.region);
  const kService = await hmacRaw(kRegion,  args.service);
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const signature = bytesToHex(await hmacRaw(kSigning, stringToSign));
  const signedHeaders = args.sessionToken
    ? 'host;x-amz-content-sha256;x-amz-date;x-amz-security-token'
    : 'host;x-amz-content-sha256;x-amz-date';
  const auth = `AWS4-HMAC-SHA256 Credential=${args.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const out: Record<string, string> = {
    Authorization: auth,
    'X-Amz-Date': amzDate,
    'X-Amz-Content-Sha256': payloadHash,
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (args.sessionToken) out['X-Amz-Security-Token'] = args.sessionToken;
  return out;
}

async function sha256Hex(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return bytesToHex(new Uint8Array(buf));
}
async function hmacRaw(key: string | Uint8Array, msg: string): Promise<Uint8Array> {
  const keyBytes = typeof key === 'string' ? new TextEncoder().encode(key) : new Uint8Array(key);
  const k = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg));
  return new Uint8Array(sig);
}
function bytesToHex(b: Uint8Array): string {
  return Array.from(b).map(x => x.toString(16).padStart(2, '0')).join('');
}

// ── OpenAI direct ───────────────────────────────────────────────────
class OpenAIProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  async identify(input: VisionInput): Promise<VisionResult | null> {
    const url = (this.cred.endpoint && this.cred.endpoint.length > 0)
      ? this.cred.endpoint
      : 'https://api.openai.com/v1/chat/completions';
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.cred.secret}`,
      'Content-Type':  'application/json',
    };
    return await callOpenAICompatible(url, headers, this.cred.model, input, this.cred.kind, 'openai');
  }
}

// ── Azure OpenAI ─────────────────────────────────────────────────────
// `endpoint` is the full deployment URL, e.g.
//   https://<resource>.openai.azure.com/openai/deployments/<deployment>/chat/completions?api-version=2024-02-01
// `model` is unused for the request body (Azure routes by deployment name in the URL).
class AzureOpenAIProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  async identify(input: VisionInput): Promise<VisionResult | null> {
    const url = this.cred.endpoint ?? '';
    if (!url) return configError(input);
    const headers: Record<string, string> = {
      'api-key':      this.cred.secret,
      'Content-Type': 'application/json',
    };
    return await callOpenAICompatible(url, headers, this.cred.model || 'azure', input, this.cred.kind, 'azure_openai');
  }
}

async function callOpenAICompatible(
  url: string,
  headers: Record<string, string>,
  model: string,
  input: VisionInput,
  kind: CredentialKind,
  source: string,
): Promise<VisionResult | null> {
  const body = {
    model,
    max_tokens: 512,
    messages: [
      { role: 'system', content: effectiveSystemPrompt(input) },
      {
        role: 'user',
        content: [
          { type: 'text',      text: input.userText + RESPONSE_SCHEMA_HINT },
          { type: 'image_url', image_url: { url: `data:${input.mimeType};base64,${input.imageBase64}` } },
        ],
      },
    ],
  };
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: input.signal });
  if (res.status === 401) throw new CredentialUnauthorizedError(kind);
  if (!res.ok) return await failedResponse(res, input, kind, model);
  const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> };
  const text = json.choices?.[0]?.message?.content;
  if (!text) return null;
  return toVisionResult(parseModelJson(text), source, json);
}

// ── Google Gemini direct ────────────────────────────────────────────
class GeminiProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  async identify(input: VisionInput): Promise<VisionResult | null> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this.cred.model)}:generateContent?key=${encodeURIComponent(this.cred.secret)}`;
    return await callGeminiCompatible(url, {}, input, this.cred.kind, 'gemini', this.cred.model);
  }
}

class VertexAIProvider implements VisionProvider {
  constructor(private readonly cred: ResolvedCredential) {}

  // Vertex AI auto-rotation (#155): when the secret is a
  // service-account JSON envelope, the provider mints an OAuth2
  // access token via JWT-bearer flow and caches it for ~50 min in
  // the EF instance. When the secret is a literal `ya29.…` access
  // token (legacy v1 path), we use it directly — operators on the
  // legacy path are responsible for rotation themselves until they
  // migrate to the JSON envelope.
  async identify(input: VisionInput): Promise<VisionResult | null> {
    const region = this.cred.endpoint || 'us-central1';
    const url = `https://${region}-aiplatform.googleapis.com/v1/${this.cred.model}:streamGenerateContent`;
    const accessToken = await this.resolveAccessToken();
    if (!accessToken) return configError(input);
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${accessToken}`,
      'Content-Type':  'application/json',
    };
    return await callGeminiCompatible(url, headers, input, this.cred.kind, 'vertex_ai', this.cred.model);
  }

  private async resolveAccessToken(): Promise<string | null> {
    const sa = parseServiceAccount(this.cred.secret);
    if (sa) {
      try {
        const t = await getAccessToken(sa);
        return t.access_token;
      } catch (err) {
        console.warn(`[vertex] auto-rotation failed: ${(err as Error).message}`);
        return null;
      }
    }
    // Legacy: secret is a literal access token.
    return this.cred.secret.trim().length > 0 ? this.cred.secret : null;
  }
}

async function callGeminiCompatible(
  url: string,
  headers: Record<string, string>,
  input: VisionInput,
  kind: CredentialKind,
  source: string,
  model: string,
): Promise<VisionResult | null> {
  const body = {
    systemInstruction: { parts: [{ text: effectiveSystemPrompt(input) }] },
    contents: [{
      role: 'user',
      parts: [
        { text: input.userText + RESPONSE_SCHEMA_HINT },
        { inline_data: { mime_type: input.mimeType, data: input.imageBase64 } },
      ],
    }],
    generationConfig: { maxOutputTokens: 512, temperature: 0.2 },
  };
  const res = await fetch(url, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: input.signal,
  });
  if (res.status === 401 || res.status === 403) throw new CredentialUnauthorizedError(kind);
  if (!res.ok) return await failedResponse(res, input, kind, model);
  const json = await res.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const text = json.candidates?.[0]?.content?.parts?.find(p => typeof p.text === 'string')?.text;
  if (!text) return null;
  return toVisionResult(parseModelJson(text), source, json);
}
