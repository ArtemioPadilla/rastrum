/**
 * What the chat composer says when context can't be attached. Chat cards
 * are for signed-in users only (the database refuses anon), so signed out
 * the composer asks the user to sign in, with a link that carries the chat
 * URL (and its ?attach=) as ?next=; any other failure gets the generic text.
 * Database error text is never shown.
 */
import { safeReturnPath } from './safe-return-path';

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

/** safeReturnPath() narrowed to the chat page (/en/chat/ or /es/chat/). */
export function safeChatReturnPath(path: string | null | undefined): string | null {
  const out = safeReturnPath(path);
  return out && CHAT_PATH.test(out) ? out : null;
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
