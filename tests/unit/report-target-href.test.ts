import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { reportTargetHref } from '../../src/lib/report-target-href';

describe('reportTargetHref', () => {
  it('links a reported person to the localized public profile (there is no /u/ without a locale)', () => {
    expect(reportTargetHref({ type: 'user', username: 'ana_b' }, 'en')).toBe('/en/u/?username=ana_b');
    expect(reportTargetHref({ type: 'user', username: 'ana b' }, 'es')).toBe('/es/u/?username=ana%20b');
  });

  it('links observations to the one shared observation address', () => {
    expect(reportTargetHref({ type: 'observation', observationId: 'abc' }, 'en')).toBe('/share/obs/?id=abc');
    expect(reportTargetHref({ type: 'observation', observationId: 'abc' }, 'es')).toBe('/share/obs/?id=abc');
  });

  it('is the only way the flag queue builds target links', () => {
    const view = readFileSync('src/components/ConsoleFlagQueueView.astro', 'utf8');
    expect(view).not.toMatch(/href = `\//);
    expect(view.match(/reportTargetHref\(/g)?.length).toBe(5);
  });
});
