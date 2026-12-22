/**
 * db-apply runs supabase-schema.sql statement by statement, not in one
 * transaction. A SECURITY DEFINER function that is dropped and created
 * again on every apply holds the default EXECUTE grants (PUBLIC, and
 * anon/authenticated through Supabase's default privileges) from its
 * CREATE until its REVOKE commits. So an unconditional, top-level
 * DROP FUNCTION of a definer function must sit inside BEGIN … COMMIT with
 * its CREATE and REVOKE (a conditional drop inside a DO block, run once,
 * is fine).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');

/** Existing drops that predate this guard (do not add to this list). */
const KNOWN = new Set([
  'resolve_sponsorship',
  'has_active_sponsorship',
  'chat_find_location',
]);

function unguardedDefinerDrops(sql: string): string[] {
  const lines = sql.split('\n');
  const out: string[] = [];
  let inTx = false;
  let offset = 0;
  for (const line of lines) {
    offset += line.length + 1;
    if (/^BEGIN;\s*$/.test(line)) inTx = true;
    if (/^COMMIT;\s*$/.test(line)) inTx = false;
    const m = /^DROP FUNCTION (?:IF EXISTS )?public\.(\w+)\s*\(/.exec(line);
    if (!m || inTx) continue;
    const rest = sql.slice(offset);
    const c = new RegExp(`CREATE (?:OR REPLACE )?FUNCTION public\\.${m[1]}\\s*\\(`).exec(rest);
    if (!c) continue;
    const header = rest.slice(c.index, rest.indexOf('AS $', c.index));
    if (/SECURITY DEFINER/.test(header)) out.push(m[1]);
  }
  return out;
}

describe('SECURITY DEFINER functions are not dropped unguarded on every apply', () => {
  it('no new unguarded drop', () => {
    expect(unguardedDefinerDrops(schema).filter((f) => !KNOWN.has(f))).toEqual([]);
  });

  it('the known list only holds drops that are still unguarded', () => {
    const now = new Set(unguardedDefinerDrops(schema));
    expect([...KNOWN].filter((f) => !now.has(f))).toEqual([]);
  });

  it('the detector sees a bare drop, and accepts one inside a transaction', () => {
    const bare = 'DROP FUNCTION IF EXISTS public.f();\nCREATE FUNCTION public.f() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;\n';
    expect(unguardedDefinerDrops(bare)).toEqual(['f']);
    expect(unguardedDefinerDrops(`BEGIN;\n${bare}REVOKE ALL ON FUNCTION public.f() FROM PUBLIC;\nCOMMIT;\n`)).toEqual([]);
    expect(unguardedDefinerDrops(bare.replace('SECURITY DEFINER', 'SECURITY INVOKER'))).toEqual([]);
  });

  it('the digest functions are created and revoked inside one transaction, by name', () => {
    for (const sig of ['digest_recipients()', 'digest_unsubscribe(uuid)', 'digest_followee_observations(uuid, integer)']) {
      const name = sig.slice(0, sig.indexOf('('));
      const create = schema.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
      const revoke = schema.indexOf(`REVOKE ALL    ON FUNCTION public.${sig} FROM PUBLIC, anon, authenticated;`);
      expect(create, sig).toBeGreaterThan(-1);
      expect(revoke, sig).toBeGreaterThan(create);
      const begin = schema.lastIndexOf('\nBEGIN;\n', create);
      const commit = schema.indexOf('\nCOMMIT;\n', revoke);
      expect(begin, sig).toBeGreaterThan(-1);
      expect(schema.slice(begin, create)).not.toContain('\nCOMMIT;\n');
      expect(commit, sig).toBeGreaterThan(revoke);
      expect(schema.slice(revoke, commit)).not.toContain('\nBEGIN;\n');
    }
    // digest_recipients is dropped only when the stored one lacks the new column.
    expect(schema).not.toMatch(/^DROP FUNCTION IF EXISTS public\.digest_recipients\(\);$/m);
  });
});
