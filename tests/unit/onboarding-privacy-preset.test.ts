/**
 * Wiring of the OnboardingTour privacy step (#1146), pinned by source
 * assertion because the tour script lives in an Astro <script>. The rules
 * themselves (what is selected, what Next saves) are pure and tested in
 * src/lib/privacy-presets.test.ts; the behaviour in the real tour runs in
 * tests/e2e/onboarding-privacy-preset-mobile.spec.ts and onboarding.spec.ts.
 *
 * Contract: the tour only saves a privacy choice the person makes.
 *   1. Leaving the step with Next goes through onboarding-privacy.ts,
 *      which saves nothing over a matrix the person set or one it couldn't
 *      read (its rules are tested in tests/unit/onboarding-privacy.test.ts).
 *   2. This browser's localStorage is not a source for what to save.
 *   3. Nothing in the tour picks a preset for the person on its own.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(resolve(process.cwd(), 'src/components/OnboardingTour.astro'), 'utf-8');
const MOD = readFileSync(resolve(process.cwd(), 'src/lib/onboarding-privacy.ts'), 'utf-8');
const BANNER = readFileSync(resolve(process.cwd(), 'src/components/PrivacyIntroBanner.astro'), 'utf-8');

describe('OnboardingTour — privacy step wiring', () => {
  it('offers the three documented presets', () => {
    expect(SRC).toContain("'open_scientist'");
    expect(SRC).toContain("'researcher'");
    expect(SRC).toContain("'private_observer'");
  });

  it('Next saves only what onboarding-privacy.ts says to', () => {
    expect(SRC).toMatch(/leavingStep\?\.kind === 'privacy_preset'/);
    expect(SRC).toMatch(/m\.leavePrivacyStep\(tappedPreset, saveOpts\)/);
    expect(MOD).toMatch(/tourSaveOnNext\(saved, null\)/);
  });

  it('a tap saves that pick and remembers whether it was saved', () => {
    expect(SRC).toMatch(/tappedPreset = key;[\s\S]{0,120}m\.pickPreset\(key, saveOpts\)\)\.catch\(saveFailed\)/);
  });

  it('saves one after another, so the last pick is the last write', () => {
    expect(MOD).toMatch(/const result = chain\.then\(\(\) => save\(key\)\)\.catch\(\(\) => false\);\s*chain = result;/);
  });

  it('reads the account\'s own saved matrix, not this browser\'s storage', () => {
    expect(MOD).toMatch(/\.select\('profile_privacy'\)/);
    expect(SRC).not.toMatch(/rastrum\.onboarding\.privacyPreset/);
    expect(SRC).not.toMatch(/pickPreset\(\s*'researcher'/);
  });
});

describe('OnboardingTour — privacy step visual affordance', () => {
  it('the selected button gets ring-2 ring-emerald-500 and aria-pressed', () => {
    expect(MOD).toContain("'ring-2'");
    expect(MOD).toContain("'ring-emerald-500'");
    expect(MOD).toMatch(/aria-pressed/);
  });

  it('the researcher preset shows the ✓ recommendation glyph', () => {
    expect(SRC).toMatch(/check\.textContent = '✓'/);
  });

  it('the banner\'s recommended defaults keep profile_public in step with the profile facet', () => {
    expect(BANNER).toMatch(/profile_privacy: PRESETS\.researcher,\s*profile_public: PRESETS\.researcher\.profile === 'public',/);
  });

  it('the banner offers one-tap defaults only when bannerOffersDefaults says so', () => {
    expect(BANNER).toMatch(/const offerDefaults = bannerOffersDefaults\(data\);/);
    expect(BANNER).toMatch(/getElementById\('privacy-intro-default'\)\?\.classList\.toggle\('hidden', !offerDefaults\)/);
    expect(BANNER).toMatch(/addEventListener\('click', async \(\) => \{\s*if \(!offerDefaults\) return;/);
    // Decided again from a fresh read at tap time, before anything is written.
    const click = BANNER.slice(BANNER.indexOf("'privacy-intro-default')?.addEventListener"));
    const recheck = click.indexOf('bannerOffersDefaults(await getMyProfile({ fresh: true }))');
    expect(recheck).toBeGreaterThan(-1);
    expect(recheck).toBeLessThan(click.indexOf('.update('));
  });
});
