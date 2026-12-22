/**
 * Encrypted Web Push payloads (#801):
 *   - supabase/functions/_shared/web-push.ts encrypts (RFC 8291, aes128gcm);
 *   - the RFC 8291 appendix A test vector pins the exact bytes;
 *   - `decryptAes128gcm` below decrypts the way a browser does, written from
 *     RFC 8188 §2 and RFC 8291 §3.4, not from web-push.ts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildEncryptedPayload, encryptAes128gcm, sendPushWithPayload } from '../../supabase/functions/_shared/web-push';

const enc = new TextEncoder();
const b64u = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const unb64u = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey('raw', concat(ikm), 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: concat(salt), info: concat(info) }, key, bytes * 8,
  ));
}

async function subscriber() {
  const pair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'],
  ) as CryptoKeyPair;
  const publicKey = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return { privateKey: pair.privateKey, publicKey, auth };
}
type Subscriber = Awaited<ReturnType<typeof subscriber>>;

/** What the browser does with an `aes128gcm` push message body. */
async function decryptAes128gcm(sub: Subscriber, body: Uint8Array): Promise<string> {
  const salt = body.subarray(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  expect(record.length).toBeLessThanOrEqual(rs);
  const asKey = await crypto.subtle.importKey(
    'raw', concat(asPublic), { name: 'ECDH', namedCurve: 'P-256' }, false, [],
  );
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: asKey }, sub.privateKey, 256,
  ));
  const ikm = await hkdf(sub.auth, ecdh, concat(enc.encode('WebPush: info\0'), sub.publicKey, asPublic), 32);
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
  const key = await crypto.subtle.importKey('raw', concat(cek), 'AES-GCM', false, ['decrypt']);
  const padded = new Uint8Array(await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: concat(nonce), tagLength: 128 }, key, concat(record),
  ));
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end--;
  expect(padded[end]).toBe(2); // last-record delimiter
  return new TextDecoder().decode(padded.subarray(0, end));
}

describe('encryptAes128gcm — RFC 8291 appendix A', () => {
  it('produces the RFC\'s message byte for byte', async () => {
    const asPublic = unb64u('BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8');
    const privateKey = await crypto.subtle.importKey('jwk', {
      kty: 'EC', crv: 'P-256', d: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
      x: b64u(asPublic.slice(1, 33)), y: b64u(asPublic.slice(33)),
    }, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    const publicKey = await crypto.subtle.importKey(
      'raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, true, [],
    );
    const body = await encryptAes128gcm(
      enc.encode('When I grow up, I want to be a watermelon'),
      unb64u('BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4'),
      unb64u('BTBZMqHH6r4Tts7J_aSIgg'),
      { salt: unb64u('DGv6ra1nlYgDCS1FRnbzlw'), senderKeys: { privateKey, publicKey } },
    );
    expect(b64u(body)).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    );
  });
});

describe('buildEncryptedPayload', () => {
  it('returns null for an invalid p256dh (the caller sends no payload)', async () => {
    expect(await buildEncryptedPayload(b64u(new Uint8Array(10)), b64u(new Uint8Array(16)), { title: 'T', body: 'B' })).toBeNull();
  });

  it('can be decrypted by the subscriber, as a browser would', async () => {
    const sub = await subscriber();
    const payload = { title: 'Después de la lluvia 🌿', body: '¿Saliste?', url: '/es/observar/' };
    const body = await buildEncryptedPayload(b64u(sub.publicKey), b64u(sub.auth), payload);
    expect(JSON.parse(await decryptAes128gcm(sub, body!))).toEqual(payload);
  });

  it('cannot be decrypted with another subscription\'s auth secret', async () => {
    const sub = await subscriber();
    const body = await buildEncryptedPayload(b64u(sub.publicKey), b64u(sub.auth), { title: 'T', body: 'B' });
    const other = { ...sub, auth: crypto.getRandomValues(new Uint8Array(16)) };
    await expect(decryptAes128gcm(other, body!)).rejects.toThrow();
  });

  it('uses a fresh salt and sender key for every message', async () => {
    const sub = await subscriber();
    const a = await buildEncryptedPayload(b64u(sub.publicKey), b64u(sub.auth), { title: 'T', body: 'B' });
    const b = await buildEncryptedPayload(b64u(sub.publicKey), b64u(sub.auth), { title: 'T', body: 'B' });
    expect(b64u(a!.subarray(0, 16))).not.toBe(b64u(b!.subarray(0, 16)));
    expect(b64u(a!.subarray(21, 86))).not.toBe(b64u(b!.subarray(21, 86)));
  });
});

describe('sendPushWithPayload', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('sends an aes128gcm body with RFC 8292 VAPID auth and no legacy headers', async () => {
    const vapid = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']) as CryptoKeyPair;
    const vapidPub = b64u(new Uint8Array(await crypto.subtle.exportKey('raw', vapid.publicKey)));
    const sub = await subscriber();
    const requests: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(null, { status: 201 });
    });
    const res = await sendPushWithPayload(
      'https://push.example/send/abc', vapid.privateKey, vapidPub, 'mailto:ops@example.org',
      b64u(sub.publicKey), b64u(sub.auth), { title: 'T', body: 'B', url: '/es/observar/' },
    );
    expect(res).toEqual({ ok: true, status: 201 });
    const headers = requests[0].init.headers as Record<string, string>;
    expect(headers['Content-Encoding']).toBe('aes128gcm');
    expect(headers['Authorization']).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${vapidPub}$`));
    expect(headers).not.toHaveProperty('Crypto-Key');
    expect(headers).not.toHaveProperty('Encryption');
    const body = requests[0].init.body as Uint8Array;
    expect(headers['Content-Length']).toBe(String(body.length));
    expect(JSON.parse(await decryptAes128gcm(sub, body))).toEqual({ title: 'T', body: 'B', url: '/es/observar/' });
  });
});

// ── SW push handler logic tests (inline port) ─────────────────────────────

describe('SW push handler — payload extraction', () => {
  function resolveNotification(eventData: unknown | null, localHour = 14, lang: 'en' | 'es' = 'es') {
    let payloadTitle: string | null = null;
    let payloadBody: string | null = null;
    let payloadUrl: string | null = null;

    try {
      if (eventData) {
        const data = eventData as { title?: string; body?: string; url?: string };
        if (data && data.title) {
          payloadTitle = data.title;
          payloadBody = data.body ?? '';
          payloadUrl = data.url ?? null;
        }
      }
    } catch { /* fallback */ }

    const isKairosWindow = localHour >= 16 && localHour < 21;
    const COPY = isKairosWindow
      ? {
          en: { title: 'Sunset in ~30 min', body: 'Good time for birds and pollinators. 20-min walk?' },
          es: { title: 'Atardecer en ~30 min', body: 'Buena hora para aves y polinizadores. ¿20 min de caminata?' },
        }
      : {
          en: { title: 'Your streak is 1 day from breaking', body: 'Log one observation today' },
          es: { title: 'Tu racha está a 1 día de romperse', body: 'Registra una observación hoy' },
        };

    const fallbackTarget = isKairosWindow
      ? (lang === 'en' ? '/en/observe/' : '/es/observar/')
      : (lang === 'en' ? '/en/profile/notifications/' : '/es/perfil/notificaciones/');

    return {
      title: payloadTitle ?? COPY[lang].title,
      body: payloadBody ?? COPY[lang].body,
      target: payloadUrl ?? fallbackTarget,
    };
  }

  it('uses payload title/body when event.data provides them', () => {
    const result = resolveNotification({ title: 'Lluvia terminó', body: 'Sal a explorar', url: '/es/observar/' });
    expect(result.title).toBe('Lluvia terminó');
    expect(result.body).toBe('Sal a explorar');
    expect(result.target).toBe('/es/observar/');
  });

  it('falls back to golden-hour heuristic when event.data is null (kairos window)', () => {
    const result = resolveNotification(null, 17, 'es');
    expect(result.title).toBe('Atardecer en ~30 min');
    expect(result.target).toBe('/es/observar/');
  });
});
