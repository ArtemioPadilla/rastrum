/**
 * What the chat composer says when attaching context fails. Chat cards are
 * for signed-in users only (the database refuses anon), so a signed-out
 * failure asks the user to sign in; any other failure gets the generic
 * text. Database error text is never shown.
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

export function attachErrorView(signedIn: boolean, s: AttachErrorStrings): AttachErrorView {
  if (!signedIn) {
    return { text: s.signIn, link: { label: s.signInLink, href: s.signInHref }, persist: true };
  }
  return { text: s.failed, persist: false };
}
