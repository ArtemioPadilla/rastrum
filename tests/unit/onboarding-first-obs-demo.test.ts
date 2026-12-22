/**
 * Unit tests for the OnboardingTour first_observation_demo step (#896).
 *
 * The i18n keys the step reads, in both languages. Where the step sits in
 * the tour (step 4 of 7) and that it shows the page language's title runs
 * in the real tour in tests/e2e/onboarding.spec.ts.
 */
import { describe, it, expect } from 'vitest';
import enJson from '../../src/i18n/en.json';
import esJson from '../../src/i18n/es.json';

// Re-export the expected step definitions matching the component
type OnbSteps = typeof enJson.onboarding.steps;

describe('OnboardingTour first_observation_demo i18n (en)', () => {
  const onb = enJson.onboarding;

  it('has first_observation_demo step in steps object', () => {
    expect(onb.steps).toHaveProperty('first_observation_demo');
  });

  it('first_observation_demo.title is a non-empty string', () => {
    const step = (onb.steps as OnbSteps & { first_observation_demo?: { title: string; body: string } }).first_observation_demo;
    expect(step?.title).toBeTruthy();
    expect(typeof step?.title).toBe('string');
  });

  it('first_observation_demo.body is a non-empty string', () => {
    const step = (onb.steps as OnbSteps & { first_observation_demo?: { title: string; body: string } }).first_observation_demo;
    expect(step?.body).toBeTruthy();
  });

  it('has first_obs_demo_cascade_label', () => {
    expect((onb as Record<string, unknown>).first_obs_demo_cascade_label).toBeTruthy();
  });

  it('has first_obs_demo_step_result (sample species)', () => {
    expect((onb as Record<string, unknown>).first_obs_demo_step_result).toBeTruthy();
  });

  it('has first_obs_demo_confidence', () => {
    expect((onb as Record<string, unknown>).first_obs_demo_confidence).toBeTruthy();
  });

  it('has first_obs_demo_try_cta', () => {
    expect((onb as Record<string, unknown>).first_obs_demo_try_cta).toBeTruthy();
  });
});

describe('OnboardingTour first_observation_demo i18n (es)', () => {
  const onb = esJson.onboarding;

  it('has first_observation_demo step in steps object (es)', () => {
    expect(onb.steps).toHaveProperty('first_observation_demo');
  });

  it('es first_observation_demo.title is different from en', () => {
    const esStep = (onb.steps as OnbSteps & { first_observation_demo?: { title: string; body: string } }).first_observation_demo;
    const enStep = (enJson.onboarding.steps as OnbSteps & { first_observation_demo?: { title: string; body: string } }).first_observation_demo;
    expect(esStep?.title).not.toBe(enStep?.title);
  });

  it('has es first_obs_demo_cascade_label', () => {
    expect((onb as Record<string, unknown>).first_obs_demo_cascade_label).toBeTruthy();
  });
});
