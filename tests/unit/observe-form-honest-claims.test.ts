/**
 * #1024 (backfill of #942 plan §Task 1.2) — pin the n>=50 honest-claim
 * invariant of `public.is_first_in_sector(uuid)`.
 *
 * Why this test exists:
 *   - PR #942 PR1 introduced the SQL helper used by ObservationSuccess to
 *     show "Primera en este sector hoy" / "First in this sector today".
 *   - The v1.1.5 Persuasive-Tech audit ("Honest-norms invariant", CLAUDE.md)
 *     forbids any peer-comparison surface from showing when n < 50. The
 *     function enforces this gate inside Postgres: sectors with < 50
 *     historical observations always return `false`, even when no other
 *     observation has been logged that day.
 *   - What the function answers (49 vs 50 neighbours, same UTC day, hidden,
 *     unsynced and farther observations, another person's observation) is
 *     tested on Postgres in tests/sql/rls.sql (first-in-sector-1..3). This
 *     file pins the SQL text: the `< 50` gate against MIN_N_THRESHOLD, the
 *     `same_day_neighbours = 0` branch and the grants.
 *
 * If this test ever fails: the change to the SQL function or the threshold
 * is intentional only if `docs/runbooks/observe-progressive-card.md` and the
 * CLAUDE.md "Honest-norms invariant" section are updated in the same PR.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SCHEMA_PATH = join(process.cwd(), 'docs/specs/infra/supabase-schema.sql');
const SCHEMA = readFileSync(SCHEMA_PATH, 'utf8');

function extractFunctionBody(name: string): string {
  // Capture from `CREATE OR REPLACE FUNCTION public.<name>(` through the
  // matching `$$;` terminator. Each function definition is delimited by
  // `AS $$ ... $$;`, which is unique inside a single CREATE FUNCTION block.
  const start = SCHEMA.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  if (start < 0) throw new Error(`function ${name} not found in schema`);
  const tail = SCHEMA.slice(start);
  const asMarker = tail.indexOf('AS $$');
  if (asMarker < 0) throw new Error(`AS $$ marker not found for ${name}`);
  const after = tail.slice(asMarker + 'AS $$'.length);
  const endMarker = after.indexOf('$$;');
  if (endMarker < 0) throw new Error(`closing $$; not found for ${name}`);
  return after.slice(0, endMarker);
}

describe('is_first_in_sector — schema snapshot (honest-norms invariant)', () => {
  const body = extractFunctionBody('is_first_in_sector');

  it('has the n>=50 gate (literal "< 50")', () => {
    // The literal threshold is the load-bearing part of the invariant.
    // If someone raises it (e.g. 100) or lowers it (e.g. 10) this assertion
    // breaks and the PR author has to justify the change.
    expect(body).toMatch(/<\s*50/);
  });

  it('returns false when the sector is too sparse (CASE branch)', () => {
    // The "too sparse" branch must explicitly return false, not NULL —
    // SQL three-valued logic would otherwise leak into the UI as a missing
    // pill instead of an honest no-claim.
    expect(body).toMatch(/total_neighbours\s*<\s*50\s+THEN\s+false/i);
  });

  it('the second branch checks "first today" via same-day neighbour count', () => {
    // Two ways the function could be wrong while still compiling:
    //   (a) using `<= 0` would let same-day neighbours through if the count
    //       column went negative (impossible, but defensive)
    //   (b) using `>=` would invert the meaning
    // Pin the exact comparison the design intended.
    expect(body).toMatch(/same_day_neighbours\s*=\s*0/);
  });

  it('uses ST_DWithin with a 1000-metre radius (1 km sector)', () => {
    // The sector size is half of the contract — moving it changes the n>=50
    // pool too. CLAUDE.md describes the sector as 1 km radius.
    expect(body).toMatch(/ST_DWithin[^,]+,[^,]+,\s*1000\s*\)/);
  });

  it('is declared SECURITY DEFINER with pinned search_path', () => {
    // Schema-security invariant (CLAUDE.md "Schema security invariants" #3):
    // a definer function in public must pin search_path to defend against
    // an attacker who can create objects in an earlier-resolving schema.
    const start = SCHEMA.indexOf('CREATE OR REPLACE FUNCTION public.is_first_in_sector(');
    const header = SCHEMA.slice(start, start + 600);
    expect(header).toMatch(/SECURITY DEFINER/);
    expect(header).toMatch(/SET search_path\s*=\s*public,\s*extensions,\s*pg_temp/);
  });

  it('grants EXECUTE only to authenticated (REVOKE PUBLIC)', () => {
    // The definer gate is meaningless if anon can call it.
    expect(SCHEMA).toMatch(/REVOKE EXECUTE ON FUNCTION public\.is_first_in_sector\(uuid\) FROM PUBLIC/);
    expect(SCHEMA).toMatch(/GRANT\s+EXECUTE ON FUNCTION public\.is_first_in_sector\(uuid\) TO authenticated/);
  });
});

describe('is_first_in_sector — the threshold', () => {
  // What the function answers is tested on Postgres: tests/sql/rls.sql
  // (first-in-sector-1..3).
  it('the threshold matches the v1.1.5 honest-norms MIN_N_THRESHOLD (=50)', async () => {
    // The MIN_N_THRESHOLD constant in peer-norms.ts is the single source of
    // truth for the honest-norms gate across the codebase. If anyone changes
    // it without updating the SQL (or vice versa) the two layers desync.
    const { MIN_N_THRESHOLD } = await import('../../src/lib/peer-norms');
    expect(MIN_N_THRESHOLD).toBe(50);
    expect(extractFunctionBody('is_first_in_sector')).toContain(
      `< ${MIN_N_THRESHOLD}`,
    );
  });
});
