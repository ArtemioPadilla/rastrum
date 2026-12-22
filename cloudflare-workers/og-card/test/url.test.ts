import { describe, expect, it } from 'vitest';
import { stripTrailingSlashes } from '../src/url';

describe('stripTrailingSlashes', () => {
  it('trims only trailing slashes', () => {
    expect(stripTrailingSlashes('https://rastrum.org///')).toBe('https://rastrum.org');
    expect(stripTrailingSlashes('https://rastrum.org')).toBe('https://rastrum.org');
    expect(stripTrailingSlashes('/')).toBe('');
  });

  it('is linear on long runs of slashes', () => {
    const s = 'a' + '/'.repeat(200_000) + 'b';
    const t = performance.now();
    expect(stripTrailingSlashes(s)).toBe(s);
    expect(performance.now() - t).toBeLessThan(50);
  });
});
