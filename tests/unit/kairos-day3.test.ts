/**
 * The day-3 nudge (#897), through kairos-fire's own module
 * (supabase/functions/kairos-fire/picks.ts): who is in the sign-up window,
 * and the text in each language. That the nudge goes only to people with no
 * observation, once, and through the consent check is tested against the
 * function in supabase/functions/kairos-fire/index.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildDay3Nudge, day3SignupWindow } from '../../supabase/functions/kairos-fire/picks';

const HOUR = 60 * 60 * 1_000;
const now = new Date('2026-05-10T15:00:00Z');
const inWindow = (createdAt: Date) => {
  const { from, to } = day3SignupWindow(now);
  const t = createdAt.toISOString();
  return t >= from && t <= to;
};

describe('day3SignupWindow', () => {
  it('runs from 4 days to 3 days before now', () => {
    expect(day3SignupWindow(now)).toEqual({ from: '2026-05-06T15:00:00.000Z', to: '2026-05-07T15:00:00.000Z' });
  });

  it('includes someone who signed up 3 days and an hour ago, and both edges', () => {
    expect(inWindow(new Date(now.getTime() - 73 * HOUR))).toBe(true);
    expect(inWindow(new Date(now.getTime() - 72 * HOUR))).toBe(true);
    expect(inWindow(new Date(now.getTime() - 96 * HOUR))).toBe(true);
  });

  it('leaves out anyone newer than 3 days or older than 4', () => {
    expect(inWindow(new Date(now.getTime() - 48 * HOUR))).toBe(false);
    expect(inWindow(now)).toBe(false);
    expect(inWindow(new Date(now.getTime() - 97 * HOUR))).toBe(false);
  });

  it('kairos-fire reads users with exactly this window', () => {
    const src = readFileSync('supabase/functions/kairos-fire/index.ts', 'utf-8');
    expect(src).toContain('const day3 = day3SignupWindow(now);');
    expect(src).toMatch(/\.gte\('created_at', day3\.from\)\s*\.lte\('created_at', day3\.to\)/);
    expect(src).not.toMatch(/3 \* 24 \* 60 \* 60/);
  });
});

describe('buildDay3Nudge', () => {
  it('English: title, body and the observe page', () => {
    const p = buildDay3Nudge('en');
    expect(p.title).toBe('Go explore! 🌿');
    expect(p.body).toContain('3 days');
    expect(p.body).not.toContain('\n');
    expect(p.url).toBe('/en/observe/');
  });

  it('Spanish: title, body and the observe page', () => {
    const p = buildDay3Nudge('es');
    expect(p.title).toBe('¡Sal a explorar! 🌿');
    expect(p.body).toContain('3 días');
    expect(p.body).not.toContain('\n');
    expect(p.url).toBe('/es/observar/');
  });

  it('a weather line goes on its own line in the body', () => {
    expect(buildDay3Nudge('en', 'Golden hour now.').body).toContain('\nGolden hour now.');
    expect(buildDay3Nudge('es', 'Hora dorada ahora.').body).toContain('\nHora dorada ahora.');
    expect(buildDay3Nudge('en', null).body).not.toContain('\n');
  });
});
