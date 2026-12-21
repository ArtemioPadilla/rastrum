/**
 * db-validate gives anon EXECUTE on every function the schema creates (its
 * default-privileges mirror), which production does not. So a tests/sql
 * assertion that anon CAN call a function proves nothing about production
 * unless production would let anon call it too. That holds when the schema:
 *   - grants it explicitly (GRANT ... TO anon or TO PUBLIC), or
 *   - leaves Postgres's built-in PUBLIC grant alone: a SECURITY INVOKER
 *     function the schema never revokes from PUBLIC (by statement or by name
 *     in a revoke loop).
 * Calls under SET LOCAL ROLE anon that expect "insufficient_privilege"
 * (inside BEGIN ... EXCEPTION WHEN insufficient_privilege) are negative
 * tests and are skipped, as are names inside string literals.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8')
  .replace(/--[^\n]*/g, '');
const SQL_DIR = join(ROOT, 'tests/sql');

/** Positive calls to public.<fn>( made while the role is anon. */
function anonCalls(sql: string): string[] {
  const src = sql.replace(/--[^\n]*/g, '');
  const out: string[] = [];
  const sections = src.split(/SET LOCAL ROLE anon\s*;/).slice(1)
    .map((s) => s.split(/RESET ROLE|SET LOCAL ROLE \w+\s*;|\bROLLBACK\b|\bCOMMIT\b/)[0]);
  for (const sec of sections) {
    for (const m of sec.matchAll(/(['"]?)\bpublic\.([a-z_][a-z0-9_]*)\s*\(/g)) {
      if (m[1]) continue; // inside a string literal (has_function_privilege args)
      const after = sec.slice(m.index!);
      const blockEnd = after.search(/\bEND\b\s*(;|\$)/);
      const tail = blockEnd < 0 ? after : after.slice(0, blockEnd);
      if (/EXCEPTION\s+WHEN\s+insufficient_privilege/i.test(tail)) continue;
      out.push(m[2]);
    }
  }
  return out;
}

function anonCanExecuteInProduction(fn: string, ddl: string): boolean {
  const name = `public\\.${fn}\\b`;
  const stmts = ddl.split(';');
  if (stmts.some((s) => new RegExp(`\\bGRANT\\b[\\s\\S]*${name}[\\s\\S]*\\bTO\\b[\\s\\S]*\\b(anon|PUBLIC)\\b`).test(s))) return true;
  const revoked = stmts.some((s) => new RegExp(`\\bREVOKE\\b[\\s\\S]*${name}[\\s\\S]*\\bFROM\\b[\\s\\S]*\\bPUBLIC\\b`).test(s))
    || new RegExp(`'${name}\\(`).test(ddl); // named in a revoke loop
  const header = ddl.match(new RegExp(`CREATE (?:OR REPLACE )?FUNCTION ${name}[\\s\\S]*?\\bAS\\s*\\$`));
  const definer = !!header && /SECURITY DEFINER/.test(header[0]);
  return !revoked && !definer;
}

describe('tests/sql anon calls are to functions production lets anon run', () => {
  const files = readdirSync(SQL_DIR).filter((f) => f.endsWith('.sql'));
  const calls = files.flatMap((f) => anonCalls(readFileSync(join(SQL_DIR, f), 'utf8')).map((fn) => ({ f, fn })));

  it('finds the anon calls (sanity)', () => {
    expect(calls.map((c) => c.fn)).toEqual(expect.arrayContaining([
      'can_see_facet', 'community_active_observers_today', 'region_species_pool_size', 'falta_dex_summary',
    ]));
    // Negative tests (expect insufficient_privilege) are not positive calls.
    expect(calls.map((c) => c.fn)).not.toContain('merge_user_accounts');
    expect(calls.map((c) => c.fn)).not.toContain('get_own_observation_locations');
  });

  it('each is explicitly granted to anon/PUBLIC or keeps the built-in PUBLIC grant', () => {
    const bad = calls.filter((c) => !anonCanExecuteInProduction(c.fn, schema)).map((c) => `${c.f}: public.${c.fn}()`);
    expect(bad, 'add GRANT EXECUTE ... TO anon in the schema, or test it as denied').toEqual([]);
  });
});

describe('the detectors', () => {
  it('skip negative tests and string literals; read positive calls', () => {
    const sql = `SET LOCAL ROLE anon;
      DO $$ BEGIN IF current_user <> 'anon' THEN RAISE EXCEPTION 'SET LOCAL ROLE outside a transaction is a no-op'; END IF; END $$;
      DO $$ BEGIN
        BEGIN PERFORM public.nope(1); EXCEPTION WHEN insufficient_privilege THEN NULL; END;
        IF has_function_privilege('anon', 'public.lit()', 'EXECUTE') THEN NULL; END IF;
        PERFORM public.yes();
      END $$;
      RESET ROLE;
      PERFORM public.after_reset();`;
    expect(anonCalls(sql)).toEqual(['yes']);
  });

  it('grant rules', () => {
    const ddl = `CREATE FUNCTION public.g() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ select 1 $$;
      REVOKE ALL ON FUNCTION public.g() FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.g()
        TO anon, authenticated;
      CREATE FUNCTION public.r() RETURNS int LANGUAGE sql SECURITY INVOKER AS $$ select 1 $$;
      REVOKE EXECUTE ON FUNCTION public.r() FROM PUBLIC; GRANT EXECUTE ON FUNCTION public.r() TO authenticated;
      CREATE FUNCTION public.i() RETURNS int LANGUAGE sql SECURITY INVOKER AS $$ select 1 $$;
      CREATE FUNCTION public.d() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ select 1 $$;
      CREATE FUNCTION public.l() RETURNS int LANGUAGE sql AS $$ select 1 $$;
      DO $x$ BEGIN PERFORM 'public.l()'; END $x$;`;
    expect(anonCanExecuteInProduction('g', ddl)).toBe(true);
    expect(anonCanExecuteInProduction('r', ddl)).toBe(false);
    expect(anonCanExecuteInProduction('i', ddl)).toBe(true);
    expect(anonCanExecuteInProduction('d', ddl)).toBe(false);
    expect(anonCanExecuteInProduction('l', ddl)).toBe(false);
  });
});
