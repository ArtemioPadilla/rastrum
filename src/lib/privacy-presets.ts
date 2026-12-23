/**
 * Module 25 — privacy preset definitions and detection helper.
 *
 * Pure TypeScript: no DOM, no Supabase. The only definition of the
 * preset matrices: PrivacyMatrix.astro, the welcome tour and the privacy
 * intro banner all read them from here (privacy-presets.test.ts checks
 * that nothing else defines one). Keep this module side-effect-free so the test runner
 * doesn't pull in browser globals.
 */

export type PrivacyLevel = 'public' | 'signed_in' | 'private';

export type PrivacyFacetKey =
  | 'profile'
  | 'real_name'
  | 'bio'
  | 'location'
  | 'stats_counts'
  | 'observation_map'
  | 'calendar_heatmap'
  | 'taxonomic_donut'
  | 'top_species'
  | 'streak'
  | 'badges'
  | 'activity_feed'
  | 'validation_rep'
  | 'obs_list'
  | 'watchlist'
  | 'goals'
  | 'karma_total'
  | 'expertise'
  | 'pokedex';

export type PrivacyMatrix = Record<PrivacyFacetKey, PrivacyLevel>;

export type PresetKey = 'open_scientist' | 'researcher' | 'private_observer';

export const FACET_KEYS: PrivacyFacetKey[] = [
  'profile', 'real_name', 'bio', 'location',
  'stats_counts', 'observation_map', 'calendar_heatmap', 'taxonomic_donut',
  'top_species', 'streak', 'badges', 'activity_feed',
  'validation_rep', 'obs_list', 'watchlist', 'goals',
  'karma_total', 'expertise', 'pokedex',
];

/**
 * Default matrix (also the JSONB default in supabase-schema.sql).
 * Single source of truth for the SQL DEFAULT and the client default.
 */
export const DEFAULT_MATRIX: PrivacyMatrix = {
  profile:          'public',
  real_name:        'signed_in',
  bio:              'public',
  location:         'signed_in',
  stats_counts:     'public',
  observation_map:  'public',
  calendar_heatmap: 'public',
  taxonomic_donut:  'public',
  top_species:      'public',
  streak:           'signed_in',
  badges:           'public',
  activity_feed:    'signed_in',
  validation_rep:   'public',
  obs_list:         'public',
  watchlist:        'private',
  goals:            'private',
  karma_total:      'public',
  expertise:        'public',
  pokedex:          'public',
};

const OPEN_SCIENTIST: PrivacyMatrix = {
  profile:          'public',
  real_name:        'public',
  bio:              'public',
  location:         'public',
  stats_counts:     'public',
  observation_map:  'public',
  calendar_heatmap: 'public',
  taxonomic_donut:  'public',
  top_species:      'public',
  streak:           'public',
  badges:           'public',
  activity_feed:    'public',
  validation_rep:   'public',
  obs_list:         'public',
  watchlist:        'private',
  goals:            'private',
  karma_total:      'public',
  expertise:        'public',
  pokedex:          'public',
};

const RESEARCHER: PrivacyMatrix = {
  profile:          'public',
  real_name:        'signed_in',
  bio:              'public',
  location:         'signed_in',
  stats_counts:     'public',
  observation_map:  'public',
  calendar_heatmap: 'public',
  taxonomic_donut:  'public',
  top_species:      'public',
  streak:           'signed_in',
  badges:           'public',
  activity_feed:    'signed_in',
  validation_rep:   'public',
  obs_list:         'public',
  watchlist:        'private',
  goals:            'private',
  karma_total:      'public',
  expertise:        'public',
  pokedex:          'public',
};

// profile 'private': the profile and observations open to approved
// followers and staff only (docs/runbooks/private-profiles.md).
const PRIVATE_OBSERVER: PrivacyMatrix = {
  profile:          'private',
  real_name:        'private',
  bio:              'private',
  location:         'private',
  stats_counts:     'private',
  observation_map:  'private',
  calendar_heatmap: 'private',
  taxonomic_donut:  'private',
  top_species:      'private',
  streak:           'private',
  badges:           'private',
  activity_feed:    'private',
  validation_rep:   'private',
  obs_list:         'private',
  watchlist:        'private',
  goals:            'private',
  karma_total:      'private',
  expertise:        'private',
  pokedex:          'private',
};

export const PRESETS: Record<PresetKey, PrivacyMatrix> = {
  open_scientist:   OPEN_SCIENTIST,
  researcher:       RESEARCHER,
  private_observer: PRIVATE_OBSERVER,
};

export function applyPreset(preset: PresetKey): PrivacyMatrix {
  return { ...PRESETS[preset] };
}

/**
 * Coerces a stored matrix that might miss new keys (older row from
 * before a facet was added) by filling each blank with DEFAULT_MATRIX.
 */
export function normalizeMatrix(raw: Partial<Record<string, string>> | null | undefined): PrivacyMatrix {
  const out: PrivacyMatrix = { ...DEFAULT_MATRIX };
  if (!raw) return out;
  for (const key of FACET_KEYS) {
    const v = raw[key];
    if (v === 'public' || v === 'signed_in' || v === 'private') {
      out[key] = v;
    }
  }
  return out;
}

function matricesEqual(a: PrivacyMatrix, b: PrivacyMatrix): boolean {
  for (const key of FACET_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

/**
 * Detects whether a matrix matches one of the known presets exactly.
 * Returns 'custom' if it doesn't.
 */
export function detectPreset(matrix: PrivacyMatrix): PresetKey | 'custom' {
  for (const key of Object.keys(PRESETS) as PresetKey[]) {
    if (matricesEqual(matrix, PRESETS[key])) return key;
  }
  return 'custom';
}

/** "Make everything private": the Private observer matrix. */
export function nuclearPrivateMatrix(): PrivacyMatrix {
  return { ...PRIVATE_OBSERVER };
}

/** What an account has saved, as the welcome tour needs to know it. */
export type SavedPrivacy =
  | { state: 'default' }                    // never set: the database default
  | { state: 'preset'; preset: PresetKey }  // set, and equal to a preset
  | { state: 'custom' }                     // set to something no preset matches
  | { state: 'unreadable' };                // could not be read

/** Classifies a stored `profile_privacy` value (null: no row or no value yet). */
export function classifySavedPrivacy(raw: Partial<Record<string, string>> | null | undefined): SavedPrivacy {
  if (raw == null) return { state: 'default' };
  const m = normalizeMatrix(raw);
  if (matricesEqual(m, DEFAULT_MATRIX)) return { state: 'default' };
  const p = detectPreset(m);
  return p === 'custom' ? { state: 'custom' } : { state: 'preset', preset: p };
}

/**
 * Whether the intro banner may offer its one-tap recommended defaults: only to
 * an account whose saved settings are still the untouched default. Anyone who
 * already chose, or whose settings couldn't be read, reviews them instead.
 */
export function bannerOffersDefaults(
  profile: { profile_privacy?: Partial<Record<string, string>> | null; profile_public?: boolean | null } | null | undefined,
): boolean {
  if (!profile) return false;
  if (profile.profile_public === false) return false;
  return classifySavedPrivacy(profile.profile_privacy).state === 'default';
}

/** The preset the tour shows selected: the person's pick, else what the account has. */
export function tourSelectedPreset(saved: SavedPrivacy | null, tapped: PresetKey | null): PresetKey | null {
  if (tapped) return tapped;
  if (saved?.state === 'default') return 'researcher';
  if (saved?.state === 'preset') return saved.preset;
  return null;
}

/**
 * What leaving the tour's privacy step with Next saves. A pick was saved
 * when it was tapped, so nothing more. Without a pick, only an account
 * still on the database default takes the recommendation (the first-time
 * flow); a matrix the person set, or one that could not be read (or is
 * still loading, `null`), is never written over.
 */
export function tourSaveOnNext(saved: SavedPrivacy | null, tapped: PresetKey | null): PresetKey | null {
  if (tapped) return null;
  return saved?.state === 'default' ? 'researcher' : null;
}
