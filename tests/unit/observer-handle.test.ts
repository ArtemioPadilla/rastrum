/**
 * src/lib/observer-handle.ts: who may be named next to an observation.
 * Explore → Recent's cards and Explore → Map's observer filter both use it.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { canShowObserver, visibleObserverHandle, type ObserverPrivacy } from '../../src/lib/observer-handle';

const o = (real_name: string | null, profile_public: boolean | null = true): ObserverPrivacy => ({
  username: 'ana', profile_public, profile_privacy: real_name === null ? null : { real_name },
});

describe('canShowObserver', () => {
  it.each([
    ['public', false, true],
    ['public', true, true],
    ['signed_in', false, false],
    ['signed_in', true, true],
    ['private', true, false],
  ])('real_name %s, signed in %s → %s', (level, authed, want) => {
    expect(canShowObserver(o(level), authed)).toBe(want);
  });

  it('without a level, the legacy profile_public flag decides', () => {
    expect(canShowObserver(o(null, true), false)).toBe(true);
    expect(canShowObserver(o(null, false), true)).toBe(false);
    expect(canShowObserver(null, true)).toBe(false);
  });
});

describe('visibleObserverHandle', () => {
  it('is the username, never the display name, or empty', () => {
    const withName = { ...o('public'), display_name: 'Ana Campo' } as ObserverPrivacy;
    expect(visibleObserverHandle(withName, false)).toBe('ana');
    expect(visibleObserverHandle(o('private'), true)).toBe('');
    expect(visibleObserverHandle({ ...o('public'), username: null }, false)).toBe('');
  });
});

describe('wiring', () => {
  const map = readFileSync('src/components/ExploreMap.astro', 'utf8');
  const recent = readFileSync('src/components/ExploreRecentView.astro', 'utf8');

  it('Recent and the map share the rule', () => {
    expect(recent).toContain("import { canShowObserver } from '../lib/observer-handle'");
    expect(recent).not.toMatch(/profile_privacy\?\.real_name/);
    expect(map).toContain('observer_handle: visibleObserverHandle(observerOf(row), viewerAuthed)');
  });

  it('the map popup never prints the handle', () => {
    const popup = map.slice(map.indexOf('const props = feat.properties'), map.indexOf('.setHTML(html)'));
    expect(popup.length).toBeGreaterThan(100);
    expect(popup).not.toContain('observer_handle');
  });
});
