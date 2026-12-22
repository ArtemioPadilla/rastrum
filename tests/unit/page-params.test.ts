import { describe, it, expect, beforeEach } from 'vitest';
import { pageParam, revealByParam, yearParam, isUuidParam } from '../../src/lib/page-params';

describe('pageParam', () => {
  it('reads and trims a parameter, or gives an empty string', () => {
    expect(pageParam('slug', '?slug=%20ojo-de-agua%20&x=1')).toBe('ojo-de-agua');
    expect(pageParam('slug', '?x=1')).toBe('');
    expect(pageParam('slug', '')).toBe('');
  });

  it('reads the page URL by default', () => {
    window.history.replaceState({}, '', '/es/explorar/pits/?slug=abc');
    expect(pageParam('slug')).toBe('abc');
  });
});

describe('revealByParam', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <p id="loading" class="flex" data-param-loading="slug">…</p>
      <div id="present" data-param-present="slug" class="hidden flex"></div>
      <div id="absent" data-param-absent="slug" class="hidden flex"></div>
      <div id="other" data-param-present="year" class="hidden flex"></div>`;
  });
  const hidden = (id: string) => document.getElementById(id)!.classList.contains('hidden');

  it('with a value: shows the present state, hides loading and absent', () => {
    expect(revealByParam('slug', document, '?slug=a')).toBe('a');
    expect([hidden('loading'), hidden('present'), hidden('absent'), hidden('other')]).toEqual([true, false, true, true]);
  });

  it('without one: shows the absent state', () => {
    expect(revealByParam('slug', document, '?slug=')).toBe('');
    expect([hidden('loading'), hidden('present'), hidden('absent')]).toEqual([true, true, false]);
  });
});

describe('yearParam', () => {
  const now = new Date('2026-12-22T12:00:00Z');
  it('takes a year from min to now, else the current year', () => {
    expect(yearParam('year', 2020, '?year=2024', now)).toBe(2024);
    expect(yearParam('year', 2020, '?year=2026', now)).toBe(2026);
    expect(yearParam('year', 2020, '?year=2027', now)).toBe(2026);
    expect(yearParam('year', 2020, '?year=2019', now)).toBe(2026);
    expect(yearParam('year', 2020, '?year=24', now)).toBe(2026);
    expect(yearParam('year', 2020, '?year=2024x', now)).toBe(2026);
    expect(yearParam('year', 2020, '', now)).toBe(2026);
  });
});

describe('isUuidParam', () => {
  it('accepts a uuid, in either case, and nothing else', () => {
    expect(isUuidParam('7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee')).toBe(true);
    expect(isUuidParam('7B1E0A52-4C1F-4E2A-9D3B-6A8F00C0FFEE')).toBe(true);
    expect(isUuidParam('sendero-del-rio')).toBe(false);
    expect(isUuidParam('7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee-x')).toBe(false);
    expect(isUuidParam('x-7b1e0a52-4c1f-4e2a-9d3b-6a8f00c0ffee')).toBe(false);
    expect(isUuidParam('')).toBe(false);
  });
});
