/**
 * Where a sign-in may send the user back to (?next=). Only a same-origin
 * relative path into the site's own pages is kept: /en/…, /es/… or the
 * locale-neutral /share/obs/…. Never another site (//host, scheme:,
 * backslash tricks), never encoded or literal traversal, and never the auth
 * pages, the console or the sign-in pages themselves (no loops, no landing a
 * fresh session on a privileged surface by link). Returns the normalised
 * path + query, or null.
 */
const ALLOWED = /^\/(?:en|es)\/|^\/share\/obs\//;
const BLOCKED = [
  /^\/auth\//,
  /^\/(?:en|es)\/(?:console|consola)(?:\/|$)/,
  /^\/(?:en|es)\/(?:sign-in|ingresar)(?:\/|$)/,
];

export function safeReturnPath(path: string | null | undefined): string | null {
  if (typeof path !== 'string' || !path.startsWith('/')) return null;
  // Repeated slashes anywhere: //host, and /en//console/ slipping past the
  // blocked prefixes (hosts that collapse slashes would serve the console).
  if (path.split(/[?#]/)[0].includes('//')) return null;
  if (/[\\\s\u0000-\u001f\u007f]/.test(path)) return null;
  // Encoded dot, slash or backslash: no legitimate page needs them.
  if (/%(?:2e|2f|5c)/i.test(path)) return null;
  if (/(?:^|\/)\.\.?(?:\/|$|\?|#)/.test(path)) return null;
  let url: URL;
  try {
    url = new URL(path, 'https://rastrum.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'https://rastrum.invalid') return null;
  const out = url.pathname + url.search;
  if (!ALLOWED.test(url.pathname) || BLOCKED.some((re) => re.test(url.pathname))) return null;
  return out;
}
