/**
 * Unit tests for the OnboardingTour privacy-preset step (#1146 / PR-A C4).
 *
 * The privacy step renders 3 buttons (Open scientist / Researcher / Private
 * observer) with Researcher pre-selected as the recommended default. The
 * interactive script lives inside an Astro <script> tag — it isn't directly
 * importable in vitest — so we pin the contract via source-string assertion.
 * The behaviour (default pick, a different pick saved, still shown on going back)
 * runs in the real tour in tests/e2e/onboarding.spec.ts.
 *
 * Contract this test guards:
 *   1. The localStorage key is the single source of truth across the tour
 *      and any consumer that reads the user's preset choice later.
 *   2. The component initialises `chosenPreset = 'researcher'` (the
 *      recommended default).
 *   3. The "Next" button on the privacy step persists the (possibly
 *      defaulted) preset — no silent drop.
 *   4. The button keyset matches the PRESET_DEFS map keys.
 *   5. The visual selected state uses `ring-2 ring-emerald-500`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SRC = readFileSync(
  resolve(process.cwd(), 'src/components/OnboardingTour.astro'),
  'utf-8',
);

const PRIVACY_PRESET_KEY = 'rastrum.onboarding.privacyPreset';

describe('OnboardingTour — privacy-preset constants', () => {
  it('uses the canonical PRIVACY_PRESET_KEY storage key', () => {
    expect(SRC).toContain("const PRIVACY_PRESET_KEY = 'rastrum.onboarding.privacyPreset';");
  });

  it('initialises chosenPreset to researcher (recommended default)', () => {
    expect(SRC).toMatch(/let chosenPreset[^=]+=\s*'researcher'/);
  });

  it('PRESET_KEYS contains the three documented presets', () => {
    expect(SRC).toContain("'open_scientist'");
    expect(SRC).toContain("'researcher'");
    expect(SRC).toContain("'private_observer'");
  });
});

describe('OnboardingTour — privacy-preset persistence wiring', () => {
  it('Next-button handler persists when leaving privacy_preset', () => {
    expect(SRC).toMatch(/leavingStep\?\.kind === 'privacy_preset'/);
    expect(SRC).toMatch(/persistPreset\(chosenPreset\)/);
  });

  it('persistPreset writes to localStorage', () => {
    expect(SRC).toMatch(/localStorage\.setItem\(PRIVACY_PRESET_KEY, preset\)/);
  });

  it('renderPresetButtons mirrors auto-default into localStorage', () => {
    expect(SRC).toMatch(/localStorage\.setItem\(PRIVACY_PRESET_KEY, chosenPreset\)/);
  });

  it('renderPresetButtons hydrates a prior choice from localStorage', () => {
    expect(SRC).toMatch(/localStorage\.getItem\(PRIVACY_PRESET_KEY\)/);
  });
});

describe('OnboardingTour — privacy-preset visual affordance', () => {
  it('selected button gets ring-2 ring-emerald-500', () => {
    expect(SRC).toContain("'ring-2'");
    expect(SRC).toContain("'ring-emerald-500'");
  });

  it('selected button sets aria-pressed', () => {
    expect(SRC).toMatch(/aria-pressed/);
  });

  it('researcher preset shows ✓ recommendation glyph', () => {
    expect(SRC).toMatch(/check\.textContent = '✓'/);
  });
});
