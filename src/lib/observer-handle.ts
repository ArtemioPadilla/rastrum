/**
 * Whether a reader may see who made an observation, and by which handle.
 * One rule for every list of observations (Explore → Recent's cards and
 * Explore → Map's observer filter): the observer's `real_name` privacy
 * level, else the older `profile_public` flag.
 */

export interface ObserverPrivacy {
  username: string | null;
  profile_public: boolean | null;
  profile_privacy: Record<string, string> | null;
}

export function canShowObserver(observer: ObserverPrivacy | null, viewerAuthed: boolean): boolean {
  if (!observer) return false;
  const level = observer.profile_privacy?.real_name;
  if (level === 'public') return true;
  if (level === 'signed_in') return viewerAuthed;
  if (level === 'private') return false;
  // Forward-compat: missing level falls through to legacy boolean.
  return !!observer.profile_public;
}

/** The username this reader may see, or '' (never the display name). */
export function visibleObserverHandle(observer: ObserverPrivacy | null, viewerAuthed: boolean): string {
  return canShowObserver(observer, viewerAuthed) ? observer?.username ?? '' : '';
}
