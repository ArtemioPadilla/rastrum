import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { belowKarmaGate } from '../../src/lib/karma-gate';

describe('belowKarmaGate', () => {
  it('a threshold of 0 gates nobody, not even karma below zero', () => {
    expect(belowKarmaGate(0, 0)).toBe(false);
    expect(belowKarmaGate(0, -5)).toBe(false);
  });

  it('a raised threshold gates those below it only', () => {
    expect(belowKarmaGate(10, 3)).toBe(true);
    expect(belowKarmaGate(10, 10)).toBe(false);
    expect(belowKarmaGate(10, 20)).toBe(false);
  });

  it('matches the schema rule and is what the suggest modal uses', () => {
    const schema = readFileSync('docs/specs/infra/supabase-schema.sql', 'utf8');
    expect(schema).toMatch(/SELECT kt\.min_karma <= 0 OR u\.karma_total >= kt\.min_karma/);
    const modal = readFileSync('src/components/SuggestIdModal.astro', 'utf8');
    expect(modal).toMatch(/belowKarmaGate\(minKarma, karma\)/);
  });
});
