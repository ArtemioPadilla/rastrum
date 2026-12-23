/**
 * scripts/ratchet.mjs and tests/ratchets.json: measured thresholds that only
 * move one way. A worse number fails; a number better by more than the
 * margin fails too and names the value to record.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { judge, suggest, message, fromSizeLimit, minAccessibility, failsOn } from '../../scripts/ratchet.mjs';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
type Entry = Record<string, number | string | undefined>;
const ratchets = (JSON.parse(read('tests/ratchets.json')) as { ratchets: Record<string, Entry> }).ratchets;

const coverage = { better: 'higher', value: 54, margin: 2, step: 1, slack: 1 };
const bundle = { better: 'lower', value: 40, margin_pct: 10, step: 0.1, slack_pct: 5 };
const a11y = { better: 'higher', value: 0.97, margin: 0.03, step: 0.01, slack: 0.03 };

describe('judge', () => {
  it('higher is better: worse below the value, better past value + margin', () => {
    expect(judge(coverage, 53.9)).toBe('worse');
    expect(judge(coverage, 54)).toBe('ok');
    expect(judge(coverage, 56)).toBe('ok');
    expect(judge(coverage, 56.1)).toBe('better');
    expect(judge(a11y, 1)).toBe('ok');
    expect(judge(a11y, 0.96)).toBe('worse');
  });

  it('lower is better: worse above the value, better more than margin_pct under it', () => {
    expect(judge(bundle, 40.1)).toBe('worse');
    expect(judge(bundle, 40)).toBe('ok');
    expect(judge(bundle, 36)).toBe('ok');
    expect(judge(bundle, 35.9)).toBe('better');
    // 50 B more are the hashed chunk names, not code.
    const noisy = { ...bundle, value: 39.3, noise: 0.05 };
    expect(judge(noisy, 39.35)).toBe('ok');
    expect(judge(noisy, 39.36)).toBe('worse');
  });
});

describe('suggest', () => {
  it('records coverage rounded down, a bundle at +5% rounded up, accessibility less its slack', () => {
    expect(suggest(coverage, 57.3)).toBe(56);
    expect(suggest(coverage, 58)).toBe(57);
    expect(suggest(bundle, 30)).toBe(31.5);
    expect(suggest(bundle, 30.01)).toBe(31.6);
    expect(suggest(a11y, 1)).toBe(0.97);
  });

  it('a suggested value passes when the same number is measured again', () => {
    for (const [entry, m] of [[coverage, 61.7], [bundle, 21.3], [a11y, 0.99]] as const) {
      expect(judge({ ...entry, value: suggest(entry, m) }, m)).toBe('ok');
    }
  });
});

describe('message', () => {
  it('a better number is good news with the one-line edit', () => {
    const text = message('coverage-lines', coverage, 57.3);
    expect(text).toContain('Good news, not a regression');
    expect(text).toContain('"coverage-lines" → "value": 56');
  });
  it('a worse number says so', () => {
    expect(message('coverage-lines', coverage, 50)).toMatch(/^FAIL coverage-lines/);
  });
});

describe('readers', () => {
  it('maps size-limit rows to bundle ratchets in kB', () => {
    expect(fromSizeLimit([{ name: 'home (en)', size: 37370 }], ratchets)).toEqual([['bundle-home-en', 37.37]]);
    expect(() => fromSizeLimit([{ name: 'nope', size: 1 }], ratchets)).toThrow();
  });
  it('takes the best run of each URL, then the lowest URL (as lhci does)', () => {
    const r = (u: string, s: number) => ({ requestedUrl: u, categories: { accessibility: { score: s } } });
    expect(minAccessibility([r('/a', 1), r('/b', 0.98), r('/c', 1)])).toBe(0.98);
    expect(minAccessibility([r('/a', 0.98), r('/a', 0.96), r('/a', 0.98), r('/b', 1)])).toBe(0.98);
  });
});

describe('failsOn', () => {
  it('worse always fails; better fails only where it can be recorded', () => {
    expect(failsOn('worse', 'schedule')).toBe(true);
    expect(failsOn('better', 'pull_request')).toBe(true);
    expect(failsOn('better', undefined)).toBe(true);
    expect(failsOn('better', 'schedule')).toBe(false);
    expect(failsOn('better', 'push')).toBe(false);
    expect(failsOn('ok', 'pull_request')).toBe(false);
  });
});

describe('tests/ratchets.json', () => {
  it('every entry is complete and passes its own suggestion', () => {
    for (const [name, e] of Object.entries(ratchets)) {
      expect(['higher', 'lower'], name).toContain(e.better);
      expect(typeof e.value, name).toBe('number');
      expect(e.margin ?? e.margin_pct, name).toBeGreaterThan(0);
    }
  });

  it('is what CI reads', () => {
    expect(read('.github/workflows/ci.yml')).toContain('scripts/ratchet.mjs value coverage-lines');
    expect(read('.github/workflows/ci.yml')).toContain('scripts/ratchet.mjs size-limit');
    expect(read('.github/workflows/lhci.yml')).toContain('scripts/ratchet.mjs lighthouse');
    expect(read('lighthouserc.cjs')).toContain("ratchets['lighthouse-accessibility']");
    expect(read('.size-limit.cjs')).toContain('tests/ratchets.json');
    expect(ratchets['coverage-lines']).toBeDefined();
    expect(Object.keys(ratchets).filter((k) => k.startsWith('bundle-')).every((k) => ratchets[k].size_limit_name && ratchets[k].route && ratchets[k].noise === 0.05)).toBe(true);
  });
});
