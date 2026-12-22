/**
 * #869 — Birthday Naturalist badge.
 *
 * The rule itself (birthday today in the user's timezone, a synced sighting
 * today there) is badge_eligible_birthday_observation(), tested against
 * Postgres in tests/sql/edge-function-rpcs.sql. Here: the profile form is
 * where a user sets the birthday that rule reads.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

describe('Birthday Naturalist badge (#869)', () => {
  it('the profile form has a date field named birthday', () => {
    const src = readFileSync(join(process.cwd(), 'src/components/ProfileEditForm.astro'), 'utf-8');
    expect(src).toMatch(/<input[^>]*name="birthday"[^>]*>/);
    const input = src.match(/<input[^>]*name="birthday"[^>]*>/)![0];
    expect(input).toContain('type="date"');
  });
});
