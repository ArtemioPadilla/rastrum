/**
 * Email unsubscribe links: HMAC-SHA256(uid + 'weekly-digest') under
 * UNSUBSCRIBE_SECRET, hex. weekly-digest signs, email-unsubscribe verifies.
 * Pure (Web Crypto only), so vitest can import it.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[0-9a-f]{64}$/i;

/** The page the footer links to, per locale (src/i18n/utils.ts routes.unsubscribe). */
export const UNSUBSCRIBE_PATHS = { en: '/en/unsubscribe/', es: '/es/cancelar-suscripcion/' } as const;

async function key(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

/** The hex token for a user. Throws without a secret: never sign with an empty key. */
export async function signUnsubscribeToken(uid: string, secret: string): Promise<string> {
  if (!secret) throw new Error('UNSUBSCRIBE_SECRET not set');
  const sig = await crypto.subtle.sign('HMAC', await key(secret, 'sign'), new TextEncoder().encode(uid + 'weekly-digest'));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** True only for a well-formed uid and token signed with this (non-empty) secret. */
export async function verifyUnsubscribeToken(uid: string, token: string, secret: string): Promise<boolean> {
  if (!secret || !UUID_RE.test(uid) || !TOKEN_RE.test(token)) return false;
  const bytes = new Uint8Array(token.match(/../g)!.map((h) => parseInt(h, 16)));
  try {
    return await crypto.subtle.verify('HMAC', await key(secret, 'verify'), bytes, new TextEncoder().encode(uid + 'weekly-digest'));
  } catch {
    return false;
  }
}

/** The footer link for one user. */
export function unsubscribeUrl(lang: 'en' | 'es', uid: string, token: string): string {
  return `https://rastrum.org${UNSUBSCRIBE_PATHS[lang]}?uid=${encodeURIComponent(uid)}&token=${encodeURIComponent(token)}`;
}

/** notification_prefs with the weekly-digest email toggle off and every
 *  other preference kept. */
export function withDigestOff(prefs: unknown): Record<string, unknown> {
  const base = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? { ...(prefs as Record<string, unknown>) } : {};
  const email = base.email && typeof base.email === 'object' && !Array.isArray(base.email)
    ? { ...(base.email as Record<string, unknown>) }
    : {};
  email.weekly_digest = false;
  base.email = email;
  return base;
}
