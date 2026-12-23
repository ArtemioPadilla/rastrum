/**
 * The welcome tour's privacy step, loaded when the step shows. It reads
 * the account's saved matrix, paints which preset is selected, and decides
 * what leaving with Next saves. The tour only saves a choice the person
 * makes: a matrix they set (or one that can't be read) is never written
 * over. The rules are pure and tested in privacy-presets.ts.
 */
import { getCachedSession, getSupabase } from './supabase';
import { invalidateMyProfile } from './my-profile';
import { logLoadFailure } from './load-error';
import { showToast } from './toast';
import {
  PRESETS, classifySavedPrivacy, tourSaveOnNext, tourSelectedPreset,
  type PresetKey, type SavedPrivacy,
} from './privacy-presets';

export interface SaveOpts {
  /** The toast shown when a pick isn't saved. */
  error: string;
  /** Marks the tour done (a saved pick does it too). */
  done: () => Promise<void>;
  /** Replaces the PATCH, for tests. */
  persist?: (key: PresetKey) => Promise<boolean>;
}

// null: not read yet, or signed out (no settings to keep, nothing to save).
let saved: SavedPrivacy | null = null;
let load: Promise<void> | null = null;
// Each run of the tour reads and saves afresh; a read or a save from an
// earlier run that lands late is ignored.
let run = 0;
// The last tapped pick of this run and whether its save worked. A replay
// drops it, so a save from an earlier run never counts for the new one.
let pick: { key: PresetKey; result: Promise<boolean> } | null = null;

/** Forget what was read and picked (the tour is replayed). */
export function resetSavedPrivacy(): void {
  run++;
  saved = null;
  load = null;
  pick = null;
}

/**
 * Reads the account's own saved matrix. A good read is kept for the run;
 * a failed one (or no session yet) is not, so the next call reads again.
 */
export function readSavedPrivacy(): Promise<void> {
  const mine = run;
  const set = (v: SavedPrivacy | null) => {
    if (mine !== run) return;
    saved = v;
    if (v === null || v.state === 'unreadable') load = null;
  };
  load ??= (async () => {
    try {
      const session = await getCachedSession();
      if (!session) return set(null);
      const { data, error } = await getSupabase()
        .from('users')
        .select('profile_privacy')
        .eq('id', session.user.id)
        .maybeSingle<{ profile_privacy: Record<string, string> | null }>();
      set(error ? { state: 'unreadable' } : classifySavedPrivacy(data?.profile_privacy ?? null));
    } catch {
      set({ state: 'unreadable' });
    }
  })();
  return load;
}

/** Saves a preset to the account; true when it got there. */
async function persist(preset: PresetKey, o: SaveOpts): Promise<boolean> {
  try {
    const session = await getCachedSession();
    if (!session) return false;
    // profile_public follows the profile facet, as Settings → Privacy writes it
    // (older policies still read the boolean).
    const matrix = PRESETS[preset];
    const { error } = await getSupabase().from('users')
      .update({ profile_privacy: matrix, profile_public: matrix.profile === 'public' })
      .eq('id', session.user.id);
    if (error) throw error;
    invalidateMyProfile();
    o.done().catch(() => { /* env not configured */ });
    return true;
  } catch (err) {
    // The person chose who sees their profile: if that wasn't saved, say so.
    logLoadFailure('onboarding privacy preset', err);
    showToast({ message: o.error, variant: 'error' });
    return false;
  }
}

// Saves run one after another, so the last pick is the last write.
let chain: Promise<unknown> = Promise.resolve();

/** Saves a pick (after any save still running) and remembers how it went. */
export function pickPreset(key: PresetKey, o: SaveOpts): void {
  const save = o.persist ?? ((k: PresetKey) => persist(k, o));
  const result = chain.then(() => save(key)).catch(() => false);
  chain = result;
  pick = { key, result };
}

/**
 * Leaving the step with Next. A tapped pick is saved once: Next waits for
 * its save and tries again only if it failed. Without a pick, the saved
 * matrix is read first (Next may come before the step finished reading),
 * and only an account still on the database default takes the
 * recommendation; otherwise nothing is written over, and the tour is
 * still marked done.
 */
export async function leavePrivacyStep(tapped: PresetKey | null, o: SaveOpts): Promise<void> {
  const mine = run;
  if (tapped) {
    const ok = pick && pick.key === tapped ? await pick.result : false;
    if (!ok && mine === run) pickPreset(tapped, o);
    return;
  }
  await readSavedPrivacy();
  // A pick made while this waited is the person's choice: it saves itself.
  if (mine !== run || pick) return;
  const toSave = tourSaveOnNext(saved, null);
  if (toSave) pickPreset(toSave, o);
  else await o.done();
}

const ACTIVE = ['border-emerald-600', 'bg-emerald-50', 'dark:bg-emerald-900/30', 'text-emerald-900', 'dark:text-emerald-100', 'ring-2', 'ring-emerald-500'];
const IDLE = ['border-zinc-300', 'dark:border-zinc-700', 'text-zinc-700', 'dark:text-zinc-300'];

/**
 * Marks the selected preset (the pick, else what the account has) and,
 * when none is selected once the saved matrix is known, shows the line
 * saying the current settings stay.
 */
export function paintPrivacyStep(wrap: HTMLElement, tapped: PresetKey | null): void {
  const selected = tourSelectedPreset(saved, tapped);
  wrap.querySelectorAll<HTMLButtonElement>('[data-preset]').forEach((b) => {
    const on = b.dataset.preset === selected;
    for (const c of ACTIVE) b.classList.toggle(c, on);
    for (const c of IDLE) b.classList.toggle(c, !on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  wrap.querySelector('[data-preset-keep]')?.classList.toggle('hidden', selected !== null || saved === null);
}
