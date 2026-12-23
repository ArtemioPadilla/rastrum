import { describe, expect, it } from 'vitest';
import {
  applyPreset,
  detectPreset,
  DEFAULT_MATRIX,
  FACET_KEYS,
  normalizeMatrix,
  nuclearPrivateMatrix,
  classifySavedPrivacy,
  tourSelectedPreset,
  tourSaveOnNext,
  PRESETS,
  type PrivacyMatrix,
  bannerOffersDefaults,
} from './privacy-presets';

describe('privacy presets', () => {
  it('exposes all 19 facet keys', () => {
    expect(FACET_KEYS).toHaveLength(19);
    expect(new Set(FACET_KEYS).size).toBe(19);
  });

  it('applyPreset(open_scientist) makes everything public except watchlist + goals', () => {
    const m = applyPreset('open_scientist');
    expect(m.watchlist).toBe('private');
    expect(m.goals).toBe('private');
    expect(m.profile).toBe('public');
    expect(m.real_name).toBe('public');
    expect(m.location).toBe('public');
    expect(m.streak).toBe('public');
    expect(m.activity_feed).toBe('public');
    expect(m.karma_total).toBe('public');
    expect(m.expertise).toBe('public');
    expect(m.pokedex).toBe('public');

    for (const key of FACET_KEYS) {
      const v = m[key];
      if (key === 'watchlist' || key === 'goals') {
        expect(v).toBe('private');
      } else {
        expect(v).toBe('public');
      }
    }
  });

  it('applyPreset(researcher) matches the spec defaults', () => {
    const m = applyPreset('researcher');
    expect(m.profile).toBe('public');
    expect(m.bio).toBe('public');
    expect(m.stats_counts).toBe('public');
    expect(m.observation_map).toBe('public');
    expect(m.calendar_heatmap).toBe('public');
    expect(m.validation_rep).toBe('public');
    expect(m.obs_list).toBe('public');
    expect(m.karma_total).toBe('public');
    expect(m.expertise).toBe('public');
    expect(m.pokedex).toBe('public');

    expect(m.real_name).toBe('signed_in');
    expect(m.location).toBe('signed_in');
    expect(m.streak).toBe('signed_in');
    expect(m.activity_feed).toBe('signed_in');

    expect(m.watchlist).toBe('private');
    expect(m.goals).toBe('private');
  });

  it('applyPreset(private_observer) makes the profile private (approved followers only) and every facet private', () => {
    const m = applyPreset('private_observer');
    expect(m.profile).toBe('private');
    for (const key of FACET_KEYS) expect(m[key]).toBe('private');
  });

  it('a matrix saved under the old private preset (profile signed_in) now reads as custom, not as a preset nobody chose', () => {
    const old = { ...applyPreset('private_observer'), profile: 'signed_in' as const };
    expect(detectPreset(old)).toBe('custom');
  });

  it('the default stays Researcher', () => {
    expect(detectPreset(DEFAULT_MATRIX)).toBe('researcher');
  });

  it('applyPreset returns a fresh object each call (no aliasing)', () => {
    const a = applyPreset('researcher');
    const b = applyPreset('researcher');
    expect(a).not.toBe(b);
    a.profile = 'private';
    expect(b.profile).toBe('public');
  });

  it('the Researcher preset matches DEFAULT_MATRIX (it IS the default)', () => {
    expect(applyPreset('researcher')).toEqual(DEFAULT_MATRIX);
  });
});

describe('detectPreset', () => {
  it('identifies an unmodified open_scientist matrix', () => {
    expect(detectPreset(applyPreset('open_scientist'))).toBe('open_scientist');
  });

  it('identifies an unmodified researcher matrix', () => {
    expect(detectPreset(applyPreset('researcher'))).toBe('researcher');
  });

  it('identifies an unmodified private_observer matrix', () => {
    expect(detectPreset(applyPreset('private_observer'))).toBe('private_observer');
  });

  it('returns "custom" when one row differs from a preset', () => {
    const m = applyPreset('researcher');
    m.bio = 'private';
    expect(detectPreset(m)).toBe('custom');
  });

  it('returns "custom" for a matrix that mixes preset shapes', () => {
    const a = applyPreset('open_scientist');
    a.profile = 'signed_in';
    expect(detectPreset(a)).toBe('custom');
  });

  it('detects each preset across all 3 inputs round-trip', () => {
    for (const preset of Object.keys(PRESETS) as Array<keyof typeof PRESETS>) {
      expect(detectPreset(applyPreset(preset))).toBe(preset);
    }
  });
});

describe('normalizeMatrix', () => {
  it('returns DEFAULT_MATRIX for null / undefined input', () => {
    expect(normalizeMatrix(null)).toEqual(DEFAULT_MATRIX);
    expect(normalizeMatrix(undefined)).toEqual(DEFAULT_MATRIX);
  });

  it('fills missing facet keys with DEFAULT_MATRIX values (forward-compat)', () => {
    const partial: Record<string, string> = { profile: 'private' };
    const norm = normalizeMatrix(partial);
    expect(norm.profile).toBe('private');
    expect(norm.bio).toBe(DEFAULT_MATRIX.bio);
    expect(norm.pokedex).toBe(DEFAULT_MATRIX.pokedex);
  });

  it('drops unknown keys without throwing', () => {
    const noisy: Record<string, string> = {
      profile: 'public',
      something_unknown: 'banana',
    };
    expect(() => normalizeMatrix(noisy)).not.toThrow();
    expect((normalizeMatrix(noisy) as unknown as Record<string, string>).something_unknown).toBeUndefined();
  });

  it('rejects a value with an invalid level', () => {
    const bad: Record<string, string> = { profile: 'invalid_level' };
    const norm = normalizeMatrix(bad);
    expect(norm.profile).toBe(DEFAULT_MATRIX.profile);
  });
});

describe('nuclearPrivateMatrix', () => {
  it('mirrors private_observer: everything private, the profile included', () => {
    const m: PrivacyMatrix = nuclearPrivateMatrix();
    expect(m).toEqual(applyPreset('private_observer'));
    for (const key of FACET_KEYS) expect(m[key]).toBe('private');
  });
});

describe('one source for the preset matrices', () => {
  it('no other file in src/ spells out a preset matrix', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|astro|mjs|js)$/.test(f) && !/\.test\.ts$/.test(f)) files.push(p);
      }
    };
    walk('src');
    // A matrix literal: a facet key with a level, for keys no other object uses.
    const matrixLiteral = /\bpokedex\s*:\s*['"](public|signed_in|private)['"]/;
    const offenders = files.filter((f) => !f.endsWith('privacy-presets.ts') && matrixLiteral.test(readFileSync(f, 'utf8')));
    expect(offenders).toEqual([]);
  });
});

describe('what the welcome tour reads and writes', () => {
  it('classifies what an account has saved', () => {
    expect(classifySavedPrivacy(null)).toEqual({ state: 'default' });
    expect(classifySavedPrivacy(DEFAULT_MATRIX)).toEqual({ state: 'default' });
    expect(classifySavedPrivacy(applyPreset('private_observer'))).toEqual({ state: 'preset', preset: 'private_observer' });
    expect(classifySavedPrivacy(applyPreset('open_scientist'))).toEqual({ state: 'preset', preset: 'open_scientist' });
    expect(classifySavedPrivacy({ ...DEFAULT_MATRIX, bio: 'private' })).toEqual({ state: 'custom' });
  });

  it('selects the pick, else what the account has, else nothing', () => {
    expect(tourSelectedPreset({ state: 'default' }, null)).toBe('researcher');
    expect(tourSelectedPreset({ state: 'preset', preset: 'private_observer' }, null)).toBe('private_observer');
    expect(tourSelectedPreset({ state: 'custom' }, null)).toBeNull();
    expect(tourSelectedPreset({ state: 'unreadable' }, null)).toBeNull();
    expect(tourSelectedPreset(null, null)).toBeNull();
    expect(tourSelectedPreset({ state: 'custom' }, 'open_scientist')).toBe('open_scientist');
  });

  it('Next never writes over a matrix the person set, nor one it could not read', () => {
    expect(tourSaveOnNext({ state: 'preset', preset: 'private_observer' }, null)).toBeNull();
    expect(tourSaveOnNext({ state: 'custom' }, null)).toBeNull();
    expect(tourSaveOnNext({ state: 'unreadable' }, null)).toBeNull();
    expect(tourSaveOnNext(null, null)).toBeNull();
  });

  it('Next gives a new account the recommendation, and adds nothing to a pick already saved', () => {
    expect(tourSaveOnNext({ state: 'default' }, null)).toBe('researcher');
    expect(tourSaveOnNext({ state: 'default' }, 'private_observer')).toBeNull();
  });
});

describe('the intro banner\'s one-tap defaults', () => {
  it('is offered only to an account still on the untouched default', () => {
    expect(bannerOffersDefaults({ profile_privacy: null, profile_public: true })).toBe(true);
    expect(bannerOffersDefaults({ profile_privacy: { ...DEFAULT_MATRIX }, profile_public: true })).toBe(true);
  });

  it('is not offered to someone who chose, or whose settings could not be read', () => {
    expect(bannerOffersDefaults({ profile_privacy: { ...PRESETS.private_observer }, profile_public: false })).toBe(false);
    expect(bannerOffersDefaults({ profile_privacy: { ...DEFAULT_MATRIX, profile: 'signed_in' }, profile_public: true })).toBe(false);
    expect(bannerOffersDefaults({ profile_privacy: null, profile_public: false })).toBe(false);
    expect(bannerOffersDefaults(null)).toBe(false);
  });
});
