/**
 * VAPID-authenticated Web Push, shared between the `streak-push` and
 * `kairos-fire` Edge Functions.
 *
 * VAPID:
 *   1. ES256 JWT with `aud` (origin of the push endpoint), `exp`,
 *      `sub` (operator contact mailto:).
 *   2. `Authorization: vapid t=<jwt>, k=<public-key-base64url>` header.
 *
 * `streak-push` sends no payload and the SW renders fixed bilingual copy.
 * `kairos-fire` sends `{ title, body, url }` encrypted per RFC 8291
 * (`Content-Encoding: aes128gcm`).
 */

function b64UrlEncode(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64UrlDecode(s: string): Uint8Array<ArrayBuffer> {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const norm = (s + pad).replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(norm);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

export async function importVapidPrivateKey(
  privateKeyB64Url: string,
  publicKeyB64Url: string,
): Promise<CryptoKey> {
  const priv = b64UrlDecode(privateKeyB64Url);
  const pub = b64UrlDecode(publicKeyB64Url);
  if (pub.length !== 65 || pub[0] !== 0x04) {
    throw new Error('VAPID public key must be uncompressed (65 bytes, starts with 0x04)');
  }
  const x = pub.slice(1, 33);
  const y = pub.slice(33, 65);
  const jwk = {
    kty: 'EC', crv: 'P-256',
    d: b64UrlEncode(priv),
    x: b64UrlEncode(x),
    y: b64UrlEncode(y),
    ext: true,
  };
  return await crypto.subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'],
  );
}

async function signVapidJwt(
  privateKey: CryptoKey,
  audience: string,
  subject: string,
  ttlSeconds = 12 * 3600,
): Promise<string> {
  const header = { typ: 'JWT', alg: 'ES256' };
  const payload = {
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    sub: subject,
  };
  const headerB64 = b64UrlEncode(new TextEncoder().encode(JSON.stringify(header)));
  const payloadB64 = b64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const signingInput = `${headerB64}.${payloadB64}`;
  const sig = new Uint8Array(
    await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      privateKey,
      new TextEncoder().encode(signingInput),
    ),
  );
  return `${signingInput}.${b64UrlEncode(sig)}`;
}

const enc = new TextEncoder();

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function hkdf(
  salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey('raw', concat(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: concat(salt), info: concat(info) }, key, bytes * 8,
  ));
}

/** Record size written in the header; one record holds the whole message. */
const RECORD_SIZE = 4096;

/**
 * Encrypt a push message for one subscription: RFC 8291 key derivation and
 * the RFC 8188 `aes128gcm` content coding, as Chrome, Firefox and Safari
 * expect. Returns the request body: header (salt, record size, sender
 * public key) followed by the single encrypted record.
 *
 * `opts` fixes the salt and the sender's key pair, for the RFC 8291
 * appendix A test vector only.
 */
export async function encryptAes128gcm(
  plaintext: Uint8Array,
  uaPublic: Uint8Array,
  authSecret: Uint8Array,
  opts: { salt?: Uint8Array; senderKeys?: CryptoKeyPair } = {},
): Promise<Uint8Array<ArrayBuffer>> {
  if (plaintext.length + 1 + 16 > RECORD_SIZE) throw new Error('push payload too large');
  const uaKey = await crypto.subtle.importKey(
    'raw', concat(uaPublic), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const sender = opts.senderKeys ?? await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', sender.publicKey));
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: uaKey }, sender.privateKey, 256,
  ));
  const salt = opts.salt ?? crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 §3.4: IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info" 0x00 ua_public as_public, 32)
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  // RFC 8188 §2.2-2.3
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt']);
  // The last (and only) record ends with the 0x02 delimiter and no padding.
  const record = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, tagLength: 128 }, key, concat(plaintext, new Uint8Array([2])),
  ));
  const header = new Uint8Array(16 + 4 + 1);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD_SIZE);
  header[20] = asPublic.length;
  return concat(header, asPublic, record);
}

/**
 * The encrypted body for a `{ title, body, url }` notification, or null when
 * the subscription's keys are unusable (the caller then sends no payload).
 */
export async function buildEncryptedPayload(
  p256dhB64Url: string,
  authB64Url: string,
  payloadObj: { title: string; body: string; url?: string },
): Promise<Uint8Array<ArrayBuffer> | null> {
  try {
    return await encryptAes128gcm(
      enc.encode(JSON.stringify(payloadObj)), b64UrlDecode(p256dhB64Url), b64UrlDecode(authB64Url),
    );
  } catch {
    return null;
  }
}

/**
 * Send a VAPID-authenticated push (RFC 8292) with an encrypted payload.
 * Falls back to payload-less push if encryption fails.
 */
export async function sendPushWithPayload(
  endpoint: string,
  privateKey: CryptoKey,
  publicKeyB64Url: string,
  subject: string,
  p256dhB64Url: string,
  authB64Url: string,
  payload: { title: string; body: string; url?: string },
): Promise<{ ok: boolean; status: number }> {
  const body = await buildEncryptedPayload(p256dhB64Url, authB64Url, payload);
  if (!body) return sendPushNoPayload(endpoint, privateKey, publicKeyB64Url, subject);

  const aud = new URL(endpoint).origin;
  const jwt = await signVapidJwt(privateKey, aud, subject);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `vapid t=${jwt}, k=${publicKeyB64Url}`,
      'TTL': '86400',
      'Content-Type': 'application/octet-stream',
      'Content-Encoding': 'aes128gcm',
      'Content-Length': String(body.length),
    },
    body,
  });
  return { ok: res.ok, status: res.status };
}

export async function sendPushNoPayload(
  endpoint: string,
  privateKey: CryptoKey,
  publicKeyB64Url: string,
  subject: string,
): Promise<{ ok: boolean; status: number }> {
  const aud = new URL(endpoint).origin;
  const jwt = await signVapidJwt(privateKey, aud, subject);
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Authorization': `vapid t=${jwt}, k=${publicKeyB64Url}`,
      'TTL': '86400',
      'Content-Length': '0',
    },
  });
  return { ok: res.ok, status: res.status };
}
