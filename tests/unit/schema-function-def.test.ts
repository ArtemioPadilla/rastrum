/**
 * scripts/schema-function-def.sh prints the live (last) definition of a
 * function from the schema file, for a rollback (docs/runbooks/rollback.md).
 * Many functions are defined more than once; the first match is a
 * superseded body, and restoring it would change production behaviour.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const SCRIPT = join(ROOT, 'scripts/schema-function-def.sh');

function def(sql: string, ...args: string[]) {
  const r = spawnSync('bash', [SCRIPT, ...args], { input: sql, encoding: 'utf8' });
  return { status: r.status, out: r.stdout, err: r.stderr };
}

const SQL = `CREATE OR REPLACE FUNCTION public.f(a int)
RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;

CREATE OR REPLACE FUNCTION public.fx() RETURNS int LANGUAGE sql AS $$ SELECT 9 $$;

CREATE FUNCTION public.f(a int)
RETURNS int
LANGUAGE plpgsql AS $body$
BEGIN
  -- a $$ inside a differently tagged body is text
  RETURN 2;
END;
$body$;

CREATE OR REPLACE FUNCTION public.f(a int)
RETURNS int AS $$
BEGIN
  RETURN 3;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
   SET search_path = public, pg_temp;

GRANT EXECUTE ON FUNCTION public.f(int) TO authenticated;
`;

describe('scripts/schema-function-def.sh', () => {
  it('prints the last definition through its closing statement', () => {
    const r = def(SQL, 'f');
    expect(r.status).toBe(0);
    expect(r.out).toBe(`CREATE OR REPLACE FUNCTION public.f(a int)
RETURNS int AS $$
BEGIN
  RETURN 3;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER
   SET search_path = public, pg_temp;
`);
  });

  it('handles CREATE FUNCTION, named tags and one-line bodies', () => {
    const named = SQL.slice(0, SQL.indexOf('CREATE OR REPLACE FUNCTION public.f(a int)\nRETURNS int AS $$\nBEGIN'));
    expect(def(named, 'f').out).toContain('RETURN 2;\nEND;\n$body$;\n');
    expect(def(named, 'f').out.startsWith('CREATE FUNCTION public.f(')).toBe(true);
    expect(def(SQL, 'fx').out).toBe('CREATE OR REPLACE FUNCTION public.fx() RETURNS int LANGUAGE sql AS $$ SELECT 9 $$;\n');
  });

  it('--lines gives the range of that definition', () => {
    const lines = def(SQL, '--lines', 'f').out.trim();
    const [a, b] = lines.split(',').map(Number);
    expect(SQL.split('\n').slice(a - 1, b).join('\n') + '\n').toBe(def(SQL, 'f').out);
  });

  it('--list gives every function once, with the range of its last definition', () => {
    const list = def(SQL, '--list').out.trim().split('\n').sort();
    expect(list).toEqual([
      `f ${def(SQL, '--lines', 'f').out.trim()}`,
      `fx ${def(SQL, '--lines', 'fx').out.trim()}`,
    ]);
    const cut = SQL.replace('$$ SELECT 9 $$;', '$$ SELECT 9');
    expect(def(cut, '--list').out).not.toMatch(/^fx /m);
  });

  it('refuses an unknown function and anything that is not a name', () => {
    expect(def(SQL, 'nope').status).toBe(1);
    expect(def(SQL, 'f(').status).toBe(2);
    expect(def(SQL, 'f;drop').status).toBe(2);
  });

  it('finds a complete definition for every function in the real schema', () => {
    const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');
    const names = [...new Set([...schema.matchAll(/^CREATE (?:OR REPLACE )?FUNCTION public\.([a-z0-9_]+)/gm)].map((m) => m[1]))];
    expect(names.length).toBeGreaterThan(100);
    // One pass for all of them: a process per function took 5 s on CI.
    const listed = new Map(def(schema, '--list').out.trim().split('\n').map((l) => l.split(' ') as [string, string]));
    expect(names.filter((n) => !listed.has(n))).toEqual([]);
    expect(listed.size).toBe(names.length);
    // --list and a single lookup agree, on a function defined several times too.
    for (const n of ['recompute_consensus', 'may_interact_with', names[0], names.at(-1)!]) {
      expect(def(schema, '--lines', n).out.trim(), n).toBe(listed.get(n));
    }
  });
});
