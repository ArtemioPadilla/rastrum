/**
 * A view the schema grants only to authenticated must not be readable by
 * anon. The blanket `GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon`
 * (views count as tables) re-grants it on every apply, so each such view
 * needs a REVOKE … FROM anon after the blanket grant, and an assertion in
 * tests/sql/rls.sql (anon-users-2), which runs after two applies.
 * community_observers_with_centroid was readable by anon this way.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const schemaRaw = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
const schema = schemaRaw.replace(/--[^\n]*/g, '');
const rls = readFileSync(join(ROOT, 'tests/sql/rls.sql'), 'utf8');

function authenticatedOnlyViews(): string[] {
  const views = new Set([...schema.matchAll(/CREATE (?:OR REPLACE )?(?:MATERIALIZED )?VIEW\s+(?:IF NOT EXISTS\s+)?(?:public\.)?(\w+)/g)].map((m) => m[1]));
  return [...views].filter((v) => {
    const roles = [...schema.matchAll(new RegExp(`GRANT\\s+SELECT\\s+ON\\s+(?:TABLE\\s+)?(?:public\\.)?${v}\\s+TO\\s+([^;]+);`, 'gi'))]
      .map((m) => m[1]).join(',');
    return /\bauthenticated\b/.test(roles) && !/\banon\b/.test(roles);
  }).sort();
}

/** Views anon reads column by column: revoked at table level like the others,
 *  but not closed. tests/sql/rls.sql (anon-users-3) asserts what is denied. */
const byColumn = (v: string) => new RegExp(`GRANT\\s+SELECT\\s*\\([^)]*\\)\\s+ON\\s+public\\.${v}\\s+TO\\s+anon;`, 'i').test(schema);

describe('authenticated-only views are closed to anon', () => {
  const found = authenticatedOnlyViews();

  it('finds them (sanity)', () => {
    expect(found).toContain('community_observers_with_centroid');
  });

  it.each(found)('%s: revoked from anon after the blanket grant', (v) => {
    const blanket = schema.indexOf('GRANT SELECT ON ALL TABLES    IN SCHEMA public TO anon;');
    const revoke = schema.search(new RegExp(`REVOKE SELECT ON public\\.${v} FROM anon;`));
    expect(blanket).toBeGreaterThan(-1);
    expect(revoke, `add REVOKE SELECT ON public.${v} FROM anon; to the anon block at the end`).toBeGreaterThan(blanket);
  });

  it('none is read column by column by anon only', () => {
    expect(found.filter(byColumn)).toEqual([]);
  });

  it('the 30-day leaderboard is read column by column by both roles, without names', () => {
    expect(found).not.toContain('karma_leaderboard_30d');
    for (const role of ['anon', 'authenticated']) {
      const grants = [...schema.matchAll(new RegExp(`GRANT\\s+SELECT\\s*\\(([^)]*)\\)\\s+ON\\s+public\\.karma_leaderboard_30d\\s+TO\\s+${role};`, 'gi'))];
      expect(grants.length, role).toBeGreaterThan(0);
      for (const g of grants) expect(g[1], role).not.toMatch(/display_name/);
    }
    expect(rls.split('Test anon-users-3')[1]?.split('END $$;')[0]).toContain('PERFORM display_name FROM public.karma_leaderboard_30d');
    expect(rls.split('Test auth-users-2')[1]?.split('END $$;')[0]).toContain('PERFORM display_name FROM public.karma_leaderboard_30d');
  });

  it.each(found.filter((v) => !byColumn(v)))('%s: asserted in tests/sql/rls.sql (anon-users-2)', (v) => {
    const block = rls.split('Test anon-users-2')[1]?.split('END $$;')[0] ?? '';
    expect(block).toContain(`'public.${v}'`);
  });
});
