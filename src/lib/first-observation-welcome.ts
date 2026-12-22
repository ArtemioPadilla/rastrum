/**
 * The welcome after a person's first observation: when to show it and what
 * it says. Pure; the component (FirstObservationCelebration.astro) does the
 * reads and the DOM.
 *
 * "First" is the account's first synced observation, confirmed with the
 * server before showing; the state is per account (onboarding-state
 * firstObsWelcomes). Every sentence states what is true for that
 * observation, and nothing when a fact could not be read.
 */
import type { FirstObsWelcome } from './onboarding-state';

/** A welcome not shown within this many days of the first sync is let go. */
export const WELCOME_MAX_AGE_DAYS = 7;

export type WelcomeDecision = 'show' | 'expired' | 'none';

/** Whether this account's entry is still owed a welcome. */
export function welcomeDue(entry: FirstObsWelcome | null, now: Date): WelcomeDecision {
  if (!entry || entry.shown) return 'none';
  const at = Date.parse(entry.at);
  if (!Number.isFinite(at)) return 'expired';
  return now.getTime() - at > WELCOME_MAX_AGE_DAYS * 86_400_000 ? 'expired' : 'show';
}

/**
 * The account's first observation must itself be recent, by the server's
 * created_at: re-syncing an old one (a species correction sets it back to
 * pending) records a fresh entry, but is no first observation.
 */
export function firstIsRecent(createdAt: string | null | undefined, now: Date): boolean {
  const t = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(t) && now.getTime() - t <= WELCOME_MAX_AGE_DAYS * 86_400_000;
}

const LICENSES = new Set(['CC BY 4.0', 'CC BY-NC 4.0', 'CC0']);
const LEVELS = new Set(['none', '1km', '0.1deg', '0.2deg', '5km', 'full']);

export interface WelcomeFacts {
  /** The observation has an identification; null when it could not be read. */
  hasIdentification: boolean | null;
  /** observations.obscure_level; null when it could not be read. */
  obscureLevel: string | null;
  /** observations.license: the observation's own licence, or null for the default. */
  ownLicense: string | null;
  /** users.observer_license; null when it could not be read. */
  defaultLicense: string | null;
}

export interface WelcomeStrings {
  id_known: string;
  id_unknown: string;
  location_hidden: string;
  license_default: string;
  license_own: string;
}

/**
 * At most two sentences. First, how the name gets settled: anyone can
 * confirm or correct it (no promise that a person will). Second, the one
 * privacy fact that holds: the hidden location when the level hides it,
 * else the licence it is shared under. A fact that could not be read
 * gives no sentence.
 */
export function welcomeLines(f: WelcomeFacts, s: WelcomeStrings): string[] {
  const lines: string[] = [];
  if (f.hasIdentification === true) lines.push(s.id_known);
  else if (f.hasIdentification === false) lines.push(s.id_unknown);

  const level = f.obscureLevel !== null && LEVELS.has(f.obscureLevel) ? f.obscureLevel : null;
  if (level !== null && level !== 'none') {
    lines.push(s.location_hidden);
  } else if (level === 'none') {
    if (f.ownLicense !== null && LICENSES.has(f.ownLicense)) {
      lines.push(s.license_own.replace('{license}', f.ownLicense));
    } else if (f.ownLicense === null && f.defaultLicense !== null && LICENSES.has(f.defaultLicense)) {
      lines.push(s.license_default.replace('{license}', f.defaultLicense));
    }
  }
  return lines.slice(0, 2);
}

const TEXT_INPUT = new Set(['text', 'search', 'email', 'url', 'tel', 'number', '']);

/**
 * Something the welcome must not cover or interrupt; it then waits for the
 * next page: a running identification card, or a text field with unsaved
 * text. It sits at the top of the screen, so the mobile bottom bar is never
 * under it, and below modal layers, so an open dialog covers it.
 */
export function welcomeBlocked(doc: Document, own: Element | null = null): string | null {
  const card = doc.getElementById('obs2-card-v2');
  if (card && !card.classList.contains('hidden') && !card.closest('.hidden')) return 'identification';
  const fields = doc.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input, textarea');
  for (const el of Array.from(fields)) {
    if (own && own.contains(el)) continue;
    if (el instanceof HTMLInputElement && !TEXT_INPUT.has(el.type)) continue;
    if (el.readOnly || el.disabled) continue;
    if (el.value !== el.defaultValue) return 'unsaved_text';
  }
  return null;
}
