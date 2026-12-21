/**
 * Every RPC an Edge Function calls must exist in supabase-schema.sql.
 *
 * PostgREST answers a call to a missing function with an error, and a
 * caller that only checks for one specific answer carries on as if all is
 * well. streak-push and kairos-fire called notification_prefs_get() for
 * months; it never existed, they read the error as "not opted out" and
 * pushed to people who had turned pushes off. Nothing else would catch it.
 *
 * ALLOWLIST: known missing functions, each with why it is not fixed here.
 * An entry that starts to exist must be removed (last test).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const FN_DIR = join(ROOT, 'supabase/functions');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8')
  .replace(/--.*$/gm, '');

const ALLOWLIST: Record<string, string> = {
  badge_eligible_country_diversity:
    'award-badges "country_diversity" (Globetrotter, #867): the SQL predicate was never written, '
    + 'so the badge is never awarded. Schema work for lane L1.',
  refresh_materialized_view_safely:
    'recompute-user-stats refreshes mv_user_observation_counts and mv_recent_species through it; '
    + 'every call errors and is logged per view. Schema work for lane L1.',
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [p] : [];
  });
}

function calledRpcs(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const file of sourceFiles(FN_DIR)) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/\.rpc\(\s*(['"`])([A-Za-z0-9_]+)\1/g)) {
      const list = out.get(m[2]) ?? [];
      list.push(relative(ROOT, file));
      out.set(m[2], list);
    }
  }
  return out;
}

function defined(name: string): boolean {
  return new RegExp(`CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:public\\.)?"?${name}"?\\s*\\(`, 'i').test(schema);
}

const rpcs = calledRpcs();

describe('Edge Function RPCs exist in the schema', () => {
  it('finds the calls (sanity)', () => {
    expect(rpcs.size).toBeGreaterThan(20);
    expect(rpcs.has('notification_prefs_get')).toBe(true);
    expect(defined('recompute_consensus')).toBe(true);
  });

  it('every called RPC is defined in supabase-schema.sql', () => {
    const missing = [...rpcs.keys()]
      .filter((name) => !defined(name) && !(name in ALLOWLIST))
      .map((name) => `${name} (${rpcs.get(name)!.join(', ')})`);
    expect(missing, 'define it in supabase-schema.sql, or allowlist it with the reason').toEqual([]);
  });

  it('every allowlist entry is still called and still missing', () => {
    for (const name of Object.keys(ALLOWLIST)) {
      expect(rpcs.has(name), `${name} is no longer called: remove it`).toBe(true);
      expect(defined(name), `${name} now exists: remove it from the allowlist`).toBe(false);
    }
  });
});
