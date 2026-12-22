/**
 * Encrypted Web Push payloads (#801), end to end:
 *   - supabase/functions/_shared/web-push.ts#buildEncryptedPayload encrypts;
 *   - `decryptAesgcm` below decrypts the way a browser does, written from
 *     draft-ietf-webpush-encryption-04 / draft-ietf-httpbis-encryption-
 *     encoding-03 (`aesgcm`), not from web-push.ts;
 *   - public/sw.js's push handler shows the notification.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildEncryptedPayload } from '../../supabase/functions/_shared/web-push';
import { loadServiceWorker, fakeClient } from '../helpers/sw-harness';

const enc = new TextEncoder();

function b64u(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

function lengthPrefixed(key: Uint8Array): Uint8Array {
  return concat(new Uint8Array([key.length >> 8, key.length & 0xff]), key);
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey('raw', concat(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: concat(salt), info: concat(info) }, key, bytes * 8,
  );
  return new Uint8Array(bits);
}

async function subscriber() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { pair, publicKey, auth, p256dh: b64u(publicKey), authB64: b64u(auth) };
}

/** What the browser does with an `aesgcm` push message. */
async function decryptAesgcm(
  sub: Awaited<ReturnType<typeof subscriber>>,
  msg: { ciphertext: Uint8Array; serverPublicKey: Uint8Array; salt: Uint8Array },
): Promise<unknown> {
  const serverKey = await crypto.subtle.importKey(
    'raw', concat(msg.serverPublicKey), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: serverKey }, sub.pair.privateKey, 256,
  ));
  const ikm = await hkdf(sub.auth, shared, enc.encode('Content-Encoding: auth\0'), 32);
  const context = concat(
    enc.encode('P-256\0'), lengthPrefixed(sub.publicKey), lengthPrefixed(msg.serverPublicKey),
  );
  const cek = await hkdf(msg.salt, ikm, concat(enc.encode('Content-Encoding: aesgcm\0'), context), 16);
  const nonce = await hkdf(msg.salt, ikm, concat(enc.encode('Content-Encoding: nonce\0'), context), 12);
  const key = await crypto.subtle.importKey('raw', concat(cek), 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: concat(nonce), tagLength: 128 }, key, concat(msg.ciphertext),
  ));
  const padLength = (padded[0] << 8) | padded[1];
  return JSON.parse(new TextDecoder().decode(padded.subarray(2 + padLength)));
}

describe('buildEncryptedPayload', () => {
  it('returns null for invalid p256dh (graceful fallback)', async () => {
    const result = await buildEncryptedPayload(b64u(new Uint8Array(10)), b64u(new Uint8Array(16)), { title: 'T', body: 'B' });
    expect(result).toBeNull();
  });

  it('produces a 65-byte uncompressed server key and a 16-byte salt', async () => {
    const sub = await subscriber();
    const result = await buildEncryptedPayload(sub.p256dh, sub.authB64, { title: 'Golden Hour', body: 'Walk?' });
    expect(result).not.toBeNull();
    expect(result!.serverPublicKey).toHaveLength(65);
    expect(result!.serverPublicKey[0]).toBe(0x04);
    expect(result!.salt).toHaveLength(16);
  });

  it('can be decrypted by the subscriber, as a browser would', async () => {
    const sub = await subscriber();
    const payload = { title: 'Después de la lluvia 🌿', body: '¿Saliste?', url: '/es/observar/' };
    const result = await buildEncryptedPayload(sub.p256dh, sub.authB64, payload);
    await expect(decryptAesgcm(sub, result!)).resolves.toEqual(payload);
  });

  it('cannot be decrypted with another subscription auth secret', async () => {
    const sub = await subscriber();
    const result = await buildEncryptedPayload(sub.p256dh, sub.authB64, { title: 'T', body: 'B' });
    const other = { ...sub, auth: crypto.getRandomValues(new Uint8Array(16)) };
    await expect(decryptAesgcm(other, result!)).rejects.toThrow();
  });

  it('uses a fresh salt for every message', async () => {
    const sub = await subscriber();
    const r1 = await buildEncryptedPayload(sub.p256dh, sub.authB64, { title: 'T', body: 'B' });
    const r2 = await buildEncryptedPayload(sub.p256dh, sub.authB64, { title: 'T', body: 'B' });
    expect(b64u(r1!.salt)).not.toBe(b64u(r2!.salt));
  });
});

describe('public/sw.js push handler', () => {
  afterEach(() => { vi.useRealTimers(); });

  function at(hourUtc: number) {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.UTC(2026, 5, 1, hourUtc, 0, 0)));
  }

  it('shows the payload title, body and url when the push carries one', async () => {
    at(10);
    const sw = loadServiceWorker();
    await sw.push({ title: 'Lluvia terminó', body: 'Sal a explorar', url: '/es/observar/' });
    expect(sw.notifications).toHaveLength(1);
    expect(sw.notifications[0].title).toBe('Lluvia terminó');
    expect(sw.notifications[0].options.body).toBe('Sal a explorar');
    expect(sw.notifications[0].options.data).toMatchObject({ target: '/es/observar/' });
  });

  it('falls back to the golden-hour copy without a payload in the evening', async () => {
    at(17);
    const sw = loadServiceWorker();
    await sw.push();
    expect(sw.notifications[0].title).toBe('Atardecer en ~30 min');
    expect(sw.notifications[0].options.data).toMatchObject({ lang: 'es', target: '/es/observar/' });
  });

  it('falls back to the streak copy in English for an English reader', async () => {
    at(10);
    const sw = loadServiceWorker();
    sw.clients.push(fakeClient('https://rastrum.org/en/explore/'));
    await sw.push();
    expect(sw.notifications[0].title).toBe('Your streak is 1 day from breaking');
    expect(sw.notifications[0].options.data).toMatchObject({ lang: 'en', target: '/en/profile/notifications/' });
  });
});
