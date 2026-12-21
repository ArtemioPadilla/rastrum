/**
 * What the chat composer says when context can't be attached. Chat cards
 * are for signed-in users only (the database refuses anon), so signed out
 * the composer asks the user to sign in, with a link that carries the chat
 * URL (and its ?attach=) as ?next=; any other failure gets the generic text.
 * Database error text is never shown.
 */
export interface AttachErrorStrings {
  signIn: string;
  signInLink: string;
  signInHref: string;
  failed: string;
}

export interface AttachErrorView {
  text: string;
  link?: { label: string; href: string };
  /** Stays on screen: the user needs time to follow the link. */
  persist: boolean;
}

const CHAT_PATH = /^\/(en|es)\/chat\/(?:[?#]|$)/;

/**
 * A return path is only kept if it is a same-origin relative path to the
 * chat page (/en/chat/ or /es/chat/, with any query): never another site
 * (//host, scheme:, backslash tricks) or another page. Returns the
 * normalised path + query, or null.
 */
export function safeChatReturnPath(path: string | null | undefined): string | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) return null;
  if (/[\\\s\u0000-\u001f]/.test(path)) return null;
  let url: URL;
  try {
    url = new URL(path, 'https://rastrum.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'https://rastrum.invalid') return null;
  const out = url.pathname + url.search;
  return CHAT_PATH.test(out) ? out : null;
}

/** The sign-in URL, with ?next= when the return path is a safe chat path. */
export function signInHrefWithReturn(signInHref: string, returnPath?: string | null): string {
  const next = safeChatReturnPath(returnPath);
  if (!next) return signInHref;
  return `${signInHref}${signInHref.includes('?') ? '&' : '?'}next=${encodeURIComponent(next)}`;
}

export function attachErrorView(
  signedIn: boolean,
  s: AttachErrorStrings,
  returnPath?: string | null,
): AttachErrorView {
  if (!signedIn) {
    return {
      text: s.signIn,
      link: { label: s.signInLink, href: signInHrefWithReturn(s.signInHref, returnPath) },
      persist: true,
    };
  }
  return { text: s.failed, persist: false };
}
