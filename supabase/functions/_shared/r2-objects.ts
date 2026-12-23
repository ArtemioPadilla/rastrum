/**
 * R2 objects through the S3 API with a hand-rolled SigV4 signer (no AWS SDK
 * in the bundles that use it): list, server-side copy (confirmed by a
 * CopyObjectResult body), delete, quarantine to trash/ and purge. Moved out
 * of gc-orphan-media so the account-deletion drain can copy too; signatures
 * are pinned against botocore in gc-orphan-media/index.test.ts.
 */
const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 500;

// ── R2 S3-compatible helpers ──────────────────────────────────────────────────
//
// Hand-rolled SigV4 (no AWS SDK in this bundle). Signatures are pinned
// against botocore in index.test.ts. Path-style addressing on the
// configured endpoint, like get-upload-url's S3Client.

async function hmacSha256(key: ArrayBuffer, data: string): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data));
}
async function sha256Hex(data: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return toHex(buf);
}
function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/** RFC 3986 encoding SigV4 requires (encodeURIComponent leaves !'()* alone). */
export function rfc3986(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export interface R2Config {
  /** Origin, e.g. https://<account>.r2.cloudflarestorage.com (no bucket). */
  endpoint: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucketName: string;
}


/** Sign one request. `key` is the object key ('' for the bucket itself). */
export async function signR2(
  cfg: R2Config,
  method: string,
  key: string,
  query: Record<string, string>,
  now: Date = new Date(),
  /** Extra x-amz-* headers; S3 requires them to be signed. Lower-case names. */
  extraHeaders: Record<string, string> = {},
): Promise<{ url: string; headers: Record<string, string> }> {
  const host = new URL(cfg.endpoint).host;
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const dateStamp = amzDate.slice(0, 8);
  const region = 'auto';
  const service = 's3';

  const path = '/' + [cfg.bucketName, ...(key ? key.split('/') : [])].map(rfc3986).join('/');
  // SigV4: parameters sorted by encoded name (then value).
  const canonicalQuery = Object.entries(query)
    .map(([k, v]) => [rfc3986(k), rfc3986(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');

  const payloadHash = await sha256Hex('');
  const signed: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
    ...Object.fromEntries(Object.entries(extraHeaders).map(([k, v]) => [k.toLowerCase(), v.trim()])),
  };
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map((n) => `${n}:${signed[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${credentialScope}\n${await sha256Hex(canonicalRequest)}`;

  let k: ArrayBuffer = new TextEncoder().encode(`AWS4${cfg.secretAccessKey}`).buffer as ArrayBuffer;
  for (const msg of [dateStamp, region, service, 'aws4_request']) k = await hmacSha256(k, msg);
  const sig = toHex(await hmacSha256(k, stringToSign));

  return {
    url: `${cfg.endpoint}${path}${canonicalQuery ? '?' + canonicalQuery : ''}`,
    headers: {
      'Authorization': `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${sig}`,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      ...extraHeaders,
    },
  };
}

/** An R2 failure reduced to what is safe to log: the HTTP status and the S3
 *  error code (a fixed vocabulary such as AccessDenied, NoSuchBucket,
 *  SignatureDoesNotMatch). Never a key, URL or response body. */
export class R2Error extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(`r2_${status}_${code}`);
    this.name = 'R2Error';
  }
}

export function s3ErrorCode(body: string): string {
  const m = body.match(/<Code>([A-Za-z]{1,64})<\/Code>/);
  return m ? m[1] : 'unknown';
}

export interface R2Object {
  key: string;
  /** null when R2 sent no date or an unparseable one: such objects are kept. */
  lastModified: Date | null;
  /** null when R2 sent no size. */
  size: number | null;
}

function xmlUnescape(s: string): string {
  return s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (_, e: string) => {
    switch (e) {
      case 'amp': return '&';
      case 'lt': return '<';
      case 'gt': return '>';
      case 'quot': return '"';
      case 'apos': return "'";
      default: return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    }
  });
}

/** Parse one ListObjectsV2 page, object by object. */
export function parseListPage(xml: string): { objects: R2Object[]; nextToken: string | null } {
  const objects: R2Object[] = [];
  for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = m[1];
    const key = block.match(/<Key>([\s\S]*?)<\/Key>/)?.[1];
    if (!key) continue;
    const lm = block.match(/<LastModified>([^<]+)<\/LastModified>/)?.[1];
    const lmMs = lm ? Date.parse(lm) : NaN;
    const sz = block.match(/<Size>(\d+)<\/Size>/)?.[1];
    objects.push({
      key: xmlUnescape(key),
      lastModified: Number.isFinite(lmMs) ? new Date(lmMs) : null,
      size: sz !== undefined ? Number(sz) : null,
    });
  }
  const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
  const token = xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1];
  return { objects, nextToken: truncated && token ? xmlUnescape(token) : null };
}

export async function listR2Objects(cfg: R2Config, prefix: string, doFetch: typeof fetch = fetch): Promise<R2Object[]> {
  const objects: R2Object[] = [];
  let token: string | null = null;
  do {
    const query: Record<string, string> = { 'list-type': '2', prefix, 'max-keys': '1000' };
    if (token) query['continuation-token'] = token;
    const { url, headers } = await signR2(cfg, 'GET', '', query);
    let res: Response;
    try {
      res = await doFetch(url, { headers });
    } catch {
      throw new R2Error(0, 'network');
    }
    const body = await res.text();
    if (!res.ok) throw new R2Error(res.status, s3ErrorCode(body));
    const page = parseListPage(body);
    objects.push(...page.objects);
    token = page.nextToken;
  } while (token);
  return objects;
}

/** Prefixes the function may ever touch. */
export const QUARANTINE_FROM = ['observations/', 'avatars/'] as const;
export const TRASH_PREFIX = 'trash/';

function assertPrefix(key: string, allowed: readonly string[]): void {
  if (!allowed.some((p) => key.startsWith(p)) || key.includes('..')) {
    throw new R2Error(0, 'forbidden_prefix');
  }
}

/** trash/<yyyy-mm-dd>/<16 random hex>/<original key>. The random segment
 *  keeps a quarantined photo off a guessable public URL. */
export function trashKeyFor(key: string, now: Date, rand: () => string = randomHex): string {
  return `${TRASH_PREFIX}${now.toISOString().slice(0, 10)}/${rand()}/${key}`;
}

function randomHex(): string {
  const b = new Uint8Array(8);
  crypto.getRandomValues(b);
  return Array.from(b).map((x) => x.toString(16).padStart(2, '0')).join('');
}

async function call(doFetch: typeof fetch, url: string, init: RequestInit): Promise<{ status: number; body: string; ok: boolean }> {
  let res: Response;
  try { res = await doFetch(url, init); } catch { throw new R2Error(0, 'network'); }
  const body = await res.text();
  return { status: res.status, body, ok: res.ok };
}

/** Server-side copy. S3 can answer 200 with an <Error> body: that is a failure. */
export async function copyR2Object(cfg: R2Config, from: string, to: string, doFetch: typeof fetch = fetch, signedAt = new Date()): Promise<void> {
  const source = '/' + [cfg.bucketName, ...from.split('/')].map(rfc3986).join('/');
  const { url, headers } = await signR2(cfg, 'PUT', to, {}, signedAt, { 'x-amz-copy-source': source });
  const r = await call(doFetch, url, { method: 'PUT', headers });
  if (!r.ok) throw new R2Error(r.status, s3ErrorCode(r.body));
  if (/<Error>/.test(r.body) || !/<CopyObjectResult/.test(r.body)) throw new R2Error(r.status, s3ErrorCode(r.body));
}

export async function deleteR2Object(cfg: R2Config, key: string, doFetch: typeof fetch = fetch): Promise<void> {
  const { url, headers } = await signR2(cfg, 'DELETE', key, {});
  const r = await call(doFetch, url, { method: 'DELETE', headers });
  if (!r.ok && r.status !== 204) throw new R2Error(r.status, s3ErrorCode(r.body));
}

export async function withRetry(fn: () => Promise<void>): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try { await fn(); return; } catch (err) {
      lastErr = err;
      if (err instanceof R2Error && err.status === 404) break;
      if (attempt < MAX_RETRIES) await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)));
    }
  }
  throw lastErr;
}

/** Move an object to trash/: copy first, delete the original only after a
 *  confirmed copy. Only observations/ and avatars/ can be quarantined. */
export async function quarantineR2Object(cfg: R2Config, key: string, now: Date, doFetch: typeof fetch = fetch, rand?: () => string): Promise<'moved' | 'gone'> {
  assertPrefix(key, QUARANTINE_FROM);
  const dest = trashKeyFor(key, now, rand);
  try {
    await withRetry(() => copyR2Object(cfg, key, dest, doFetch));
  } catch (err) {
    // The source no longer exists (an earlier partial run, an upload that
    // never landed): nothing to move or delete.
    if (err instanceof R2Error && err.status === 404 && err.code === 'NoSuchKey') return 'gone';
    throw err;
  }
  await withRetry(() => deleteR2Object(cfg, key, doFetch));
  return 'moved';
}

/** Permanently delete an expired trash/ object. Nothing else can be purged. */
export async function purgeR2Object(cfg: R2Config, key: string, doFetch: typeof fetch = fetch): Promise<void> {
  assertPrefix(key, [TRASH_PREFIX]);
  await withRetry(() => deleteR2Object(cfg, key, doFetch));
}

