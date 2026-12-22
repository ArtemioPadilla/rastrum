/**
 * What a presigned R2 upload may be: which content types and sizes per key
 * prefix, and which keys need an ownership lookup. Used by get-upload-url
 * (PWA) and api /upload-url (CLI). Pure: no Deno APIs, so vitest can import
 * it; the ownership lookups themselves stay in the handlers.
 *
 * The content type and (when the client sends it) the size are signed into
 * the URL, so the PUT must carry exactly those headers.
 */

const MB = 1024 * 1024;

export type UploadKind = 'observation' | 'avatar' | 'og_observation' | 'og_user';

/** Media the app uploads, by family. Nothing the browser renders as a page
 *  or script (text/html, image/svg+xml, xml, javascript, …). */
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/avif'];
const AUDIO_TYPES = [
  'audio/webm', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/wav', 'audio/x-wav',
  'audio/wave', 'audio/x-m4a', 'audio/flac', 'audio/3gpp', 'audio/amr',
];
const VIDEO_TYPES = ['video/mp4', 'video/webm', 'video/quicktime', 'video/3gpp'];

export const ALLOWED_TYPES: Record<UploadKind, readonly string[]> = {
  observation: [...IMAGE_TYPES, ...AUDIO_TYPES, ...VIDEO_TYPES],
  avatar: ['image/jpeg', 'image/png', 'image/webp'],
  og_observation: ['image/png'],
  og_user: ['image/png'],
};

/** Largest upload per kind and media family. */
export function maxBytesFor(kind: UploadKind, baseType: string): number {
  if (kind === 'og_observation' || kind === 'og_user') return 2 * MB;
  if (kind === 'avatar') return 5 * MB;
  if (baseType.startsWith('video/')) return 200 * MB;
  if (baseType.startsWith('audio/')) return 50 * MB;
  return 25 * MB;
}

/** The base type ("image/jpeg") when `raw` is an allowed type for the kind,
 *  optionally with a codecs parameter (MediaRecorder sends those); else null. */
export function allowedContentType(kind: UploadKind, raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const m = /^([a-z0-9]+\/[a-z0-9.+-]+)(\s*;\s*codecs="?[a-z0-9.,\s-]+"?)?$/i.exec(raw.trim());
  if (!m) return null;
  const base = m[1].toLowerCase();
  return ALLOWED_TYPES[kind].includes(base) ? base : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_RE = /^[a-zA-Z0-9_]{3,30}$/;

export type KeyClass =
  | { kind: 'observation'; segment: string }
  | { kind: 'avatar' }
  | { kind: 'og_observation'; observationId: string }
  | { kind: 'og_user'; username: string };

/** What a key is, or null when no caller may sign it. The ownership of an
 *  observation segment, an og observation id or an og username is checked
 *  by the caller against the database. */
export function classifyKey(key: unknown, userId: string): KeyClass | null {
  if (typeof key !== 'string' || key.includes('..') || key.startsWith('/') || key.includes('//')) return null;
  const parts = key.split('/');
  if (parts[0] === 'observations') {
    const [, segment, ...rest] = parts;
    if (!segment || !UUID_RE.test(segment) || rest.length === 0 || rest[rest.length - 1] === '') return null;
    return { kind: 'observation', segment };
  }
  if (parts[0] === 'avatars') {
    return parts[1] === userId && parts.length >= 3 && parts[parts.length - 1] !== '' ? { kind: 'avatar' } : null;
  }
  if (parts[0] === 'og') {
    if (parts.length === 2) {
      const m = /^([0-9a-f-]{36})\.png$/i.exec(parts[1]);
      return m && UUID_RE.test(m[1]) ? { kind: 'og_observation', observationId: m[1] } : null;
    }
    if (parts.length === 3 && parts[1] === 'u') {
      const m = /^(.+)\.png$/.exec(parts[2]);
      return m && USERNAME_RE.test(m[1]) ? { kind: 'og_user', username: m[1] } : null;
    }
  }
  return null;
}

export type SizeCheck = { ok: true; size: number | null } | { ok: false; reason: 'bad_size' | 'too_large' };

/**
 * The declared size. Clients from before this change send none: they are
 * still served (unsigned length) so installed apps keep syncing, and the
 * current PWA and CLI always send one, which is then signed.
 */
export function checkSize(kind: UploadKind, baseType: string, raw: unknown): SizeCheck {
  if (raw === undefined || raw === null) return { ok: true, size: null };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) return { ok: false, reason: 'bad_size' };
  if (raw > maxBytesFor(kind, baseType)) return { ok: false, reason: 'too_large' };
  return { ok: true, size: raw };
}
