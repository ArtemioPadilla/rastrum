/**
 * Every rule type in the seeded badge catalogue is either evaluated by the
 * award-badges Edge Function or listed there as having no data yet. A new
 * seeded type that neither handles would otherwise never be awarded.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const seed = readFileSync(join(ROOT, 'docs/specs/infra/seed-badges.sql'), 'utf8');
const fn = readFileSync(join(ROOT, 'supabase/functions/award-badges/index.ts'), 'utf8');

const seeded = [...new Set([...seed.matchAll(/"type"\s*:\s*"([a-z0-9_]+)"/g)].map((m) => m[1]))].sort();
const handled = new Set([...fn.matchAll(/case '([a-z0-9_]+)':/g)].map((m) => m[1]));
const noData = new Set(
  [...(fn.match(/NO_DATA_YET = new Set\(\[([^\]]*)\]\)/)?.[1] ?? '').matchAll(/'([a-z0-9_]+)'/g)].map((m) => m[1]),
);

describe('award-badges rule coverage', () => {
  it('reads the catalogue and the function', () => {
    expect(seeded.length).toBeGreaterThanOrEqual(22);
    expect(handled.size).toBeGreaterThan(10);
    expect(noData.size).toBeGreaterThan(0);
  });

  it('evaluates or explicitly defers every seeded rule type', () => {
    expect(seeded.filter((t) => !handled.has(t) && !noData.has(t))).toEqual([]);
  });

  it('does not list a handled type as having no data', () => {
    expect([...noData].filter((t) => handled.has(t))).toEqual([]);
  });

  it('every handled type calls a predicate that exists in the schema', () => {
    const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
    const called = [...fn.matchAll(/\.rpc\('([a-z0-9_]+)'/g)].map((m) => m[1]);
    expect(called.filter((name) => !new RegExp(`FUNCTION public\\.${name}\\(`).test(schema))).toEqual([]);
  });
});
