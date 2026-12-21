/**
 * scripts/sql/schema-fingerprint.sql against a throwaway Postgres cluster
 * (skipped where no Postgres binaries are installed; GitHub's ubuntu
 * runners have them): every kind is fingerprinted, a change to a
 * definition changes only that object's md5, extension-owned objects are
 * left out, and no definition, body or row data is ever in the output.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffFingerprints, parseExplain, parseFingerprints } from '../../scripts/lib/schema-drift';

const ROOT = join(__dirname, '../..');
const FP = join(ROOT, 'scripts/sql/schema-fingerprint.sql');
const ACL = join(ROOT, 'scripts/sql/schema-default-acl.sql');
const EXPLAIN = join(ROOT, 'scripts/sql/schema-drift-explain.sql');
const USAGE = join(ROOT, 'scripts/sql/schema-usage-check.sql');

function pgBin(): string | null {
  const base = '/usr/lib/postgresql';
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).sort((a, b) => Number(b) - Number(a));
  for (const v of versions) {
    const bin = join(base, v, 'bin');
    if (existsSync(join(bin, 'initdb')) && existsSync(join(bin, 'pg_ctl'))) return bin;
  }
  return null;
}

const bin = pgBin();
const isRoot = process.getuid?.() === 0;
const asPostgres = (() => {
  if (!isRoot) return false;
  try {
    execFileSync('id', ['postgres'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const available = !!bin && (!isRoot || asPostgres);

let dir = '';
const PORT = String(54000 + Math.floor(Math.random() * 900));

// beforeAll starts a whole cluster. It takes ~0.6 s on an idle machine, but
// it once ran past vitest's default 10 s hook timeout on a loaded CI runner
// (the suite runs twice there, the second time under coverage). Phases are
// timed to stderr so a slow run shows where the time went.
const STARTUP_TIMEOUT_MS = 60_000;
const timings: string[] = [];
function timed<T>(label: string, fn: () => T): T {
  const t0 = Date.now();
  try {
    return fn();
  } finally {
    timings.push(`${label} ${Date.now() - t0} ms`);
  }
}

function server(cmd: string, args: string[]) {
  const full = join(bin!, cmd);
  const res = asPostgres
    ? spawnSync('runuser', ['-u', 'postgres', '--', full, ...args], { encoding: 'utf8' })
    : spawnSync(full, args, { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`${cmd} failed: ${res.stderr}`);
}

function psql(args: string[]): string {
  const res = spawnSync('psql', ['-h', dir, '-p', PORT, '-U', 'postgres', '-d', 'postgres', '-X', '-At', '-v', 'ON_ERROR_STOP=1', ...args], {
    encoding: 'utf8',
  });
  if (res.status !== 0) throw new Error(`psql failed: ${res.stderr}`);
  return res.stdout.trim();
}

let hasPgcrypto = false;

describe.skipIf(!available)('schema-fingerprint.sql', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'fp-pg-'));
    if (asPostgres) {
      const pw = execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim();
      const gid = execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim();
      chownSync(dir, Number(pw), Number(gid));
    }
    timed('initdb', () => server('initdb', ['-N', '--no-instructions', '-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust']));
    timed('pg_ctl start', () =>
      server('pg_ctl', [
        '-D', join(dir, 'data'), '-l', join(dir, 'server.log'),
        '-o', `-k ${dir} -p ${PORT} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off`,
        '-w', '-t', '50', 'start',
      ]),
    );
    timed('fixtures', () => psql(['-c', `
      CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
      CREATE TABLE public.obs (id int PRIMARY KEY, note text NOT NULL DEFAULT 'SECRET_DEFAULT', score int CHECK (score > 0));
      ALTER TABLE public.obs ENABLE ROW LEVEL SECURITY;
      CREATE INDEX obs_note_idx ON public.obs (note);
      INSERT INTO public.obs VALUES (1, 'SECRET_ROW_DATA', 5);
      CREATE FUNCTION public.f(p_min integer DEFAULT 2) RETURNS int LANGUAGE sql AS $$ SELECT 'SECRET_BODY'::text::int $$;
      REVOKE EXECUTE ON FUNCTION public.f(integer) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.f(integer) TO authenticated;
      CREATE FUNCTION public.g() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$ BEGIN RETURN NEW; END $$;
      CREATE TRIGGER obs_g BEFORE INSERT ON public.obs FOR EACH ROW EXECUTE FUNCTION public.g();
      CREATE POLICY obs_read ON public.obs FOR SELECT TO anon USING (note <> 'SECRET_QUAL');
      CREATE VIEW public.v WITH (security_invoker = true) AS SELECT id FROM public.obs WHERE note <> 'SECRET_VIEW';
      GRANT SELECT ON public.obs TO anon;
      GRANT UPDATE (note) ON public.obs TO authenticated;
    `]));
    try {
      psql(['-c', 'CREATE EXTENSION pgcrypto SCHEMA public']);
      hasPgcrypto = true;
    } catch {
      hasPgcrypto = false;
    }
  }, STARTUP_TIMEOUT_MS);

  afterAll(() => {
    if (!dir) return;
    try { server('pg_ctl', ['-D', join(dir, 'data'), '-m', 'immediate', 'stop']); } catch { /* already down */ }
    rmSync(dir, { recursive: true, force: true });
    if (timings.length) process.stderr.write(`schema-fingerprint: ${timings.join(', ')}\n`);
  });

  const run = () => psql(['-f', FP]);

  it('fingerprints every kind the report compares', () => {
    const keys = [...parseFingerprints(run()).keys()];
    for (const k of [
      'table public.obs',
      'column public.obs.note',
      'constraint public.obs.obs_pkey',
      'constraint public.obs.obs_score_check',
      'index public.obs_note_idx',
      'function public.f(p_min integer)',
      'function public.g()',
      'execute_grant public.f(p_min integer) to authenticated',
      'execute_grant public.g() to PUBLIC',
      'trigger public.obs.obs_g',
      'policy public.obs.obs_read',
      'view public.v',
      'column public.v.id',
      'table_grant public.obs to anon: SELECT',
      'column_grant public.obs.note to authenticated: UPDATE',
    ]) expect(keys).toContain(k);
    expect(keys).not.toContain('execute_grant public.f(p_min integer) to PUBLIC');
  });

  it('prints no definition, body, default, qual or row data', () => {
    expect(run()).not.toMatch(/SECRET_/);
  });

  it('changes exactly the md5 of the object that changed', () => {
    const before = parseFingerprints(run());
    psql(['-c', `
      DROP FUNCTION public.f(integer);
      CREATE FUNCTION public.f(p_min integer) RETURNS int LANGUAGE sql AS $$ SELECT 'SECRET_BODY'::text::int $$;
      REVOKE EXECUTE ON FUNCTION public.f(integer) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.f(integer) TO authenticated;
      ALTER TABLE public.obs ALTER COLUMN note SET DEFAULT 'SECRET_OTHER';
    `]);
    const d = diffFingerprints(parseFingerprints(run()), before);
    expect(d).toEqual({ onlyProd: [], onlyFile: [], different: ['column public.obs.note', 'function public.f(p_min integer)'] });
  });

  it('tells USING from WITH CHECK, and STRICT / SETOF / RETURNS TABLE apart', () => {
    psql(['-c', `
      CREATE TABLE public.p (o int);
      CREATE POLICY pa ON public.p FOR ALL USING (o = 1);
      CREATE POLICY pb ON public.p FOR ALL WITH CHECK (o = 1);
      CREATE FUNCTION public.s1(int) RETURNS int LANGUAGE sql AS $$ SELECT $1 $$;
      CREATE FUNCTION public.s2(int) RETURNS int LANGUAGE sql STRICT AS $$ SELECT $1 $$;
      CREATE FUNCTION public.r1(int) RETURNS SETOF int LANGUAGE sql AS $$ SELECT $1 $$;
      CREATE FUNCTION public.r2(int) RETURNS TABLE(x int) LANGUAGE sql AS $$ SELECT $1 $$;
      CREATE FUNCTION public.r3(int) RETURNS TABLE(y bigint) LANGUAGE sql AS $$ SELECT $1::bigint $$;
    `]);
    const f = parseFingerprints(run());
    expect(f.get('policy public.p.pa')).not.toBe(f.get('policy public.p.pb'));
    expect(f.get('function public.s1(integer)')).not.toBe(f.get('function public.s2(integer)'));
    // same body text and argument list: only the result shape differs
    psql(['-c', `
      CREATE OR REPLACE FUNCTION public.s1(int) RETURNS int LANGUAGE sql AS $$ SELECT $1 $$;
    `]);
    const before = f.get('function public.r2(integer)');
    psql(['-c', `DROP FUNCTION public.r2(int); CREATE FUNCTION public.r2(int) RETURNS TABLE(x bigint) LANGUAGE sql AS $$ SELECT $1 $$;`]);
    expect(parseFingerprints(run()).get('function public.r2(integer)')).not.toBe(before);
    psql(['-c', 'DROP TABLE public.p; DROP FUNCTION public.s1(int), public.s2(int), public.r1(int), public.r2(int), public.r3(int);']);
  });

  it('explains production-only objects with names, booleans and counts only', () => {
    psql(['-c', `
      CREATE TABLE public.ex_parent (id int PRIMARY KEY, slug text UNIQUE, secret text);
      INSERT INTO public.ex_parent VALUES (1, 'a', 'SECRET_ROW'), (2, 'b', 'SECRET_ROW');
      CREATE TABLE public.ex_child (pid int REFERENCES public.ex_parent(id));
      CREATE INDEX ex_slug_dup ON public.ex_parent (slug);
      CREATE INDEX ex_slug_copy ON public.ex_parent USING btree (slug);
      CREATE VIEW public.ex_view WITH (security_invoker = true) AS SELECT id FROM public.ex_parent;
      CREATE FUNCTION public.ex_fn() RETURNS int LANGUAGE sql SECURITY DEFINER AS $$ SELECT 'SECRET_FN'::text::int $$;
      REVOKE EXECUTE ON FUNCTION public.ex_fn() FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION public.ex_fn() TO authenticated;
      CREATE FUNCTION public.ex_caller() RETURNS int LANGUAGE plpgsql AS $$ BEGIN RETURN public.ex_fn() + (SELECT count(*) FROM ex_parent); END $$;
      ALTER TABLE public.ex_child ADD COLUMN d int DEFAULT public.ex_fn();
    `]);
    const targets = JSON.stringify([
      { kind: 'index', name: 'public.ex_slug_dup' },
      { kind: 'function', name: 'public.ex_fn()' },
      { kind: 'table', name: 'public.ex_parent' },
    ]);
    const out = psql(['-v', `targets=${targets}`, '-f', EXPLAIN]);
    expect(out).not.toMatch(/SECRET_/);
    const facts = parseExplain(out);
    const get = (obj: string) => Object.fromEntries(facts.get(obj) ?? []);
    expect(get('index public.ex_slug_dup')).toEqual({
      same_definition_as: 'public.ex_slug_copy',
      same_columns_as: 'public.ex_parent_slug_key, public.ex_slug_copy',
    });
    const fn = get('function public.ex_fn()');
    expect(fn.security_definer).toBe('true');
    expect(fn.execute_by).toBe('authenticated, postgres');
    expect(fn.depended_on_by).toContain('default value for column d of table ex_child');
    expect(fn.mentioned_by).toBe('public.ex_caller()');
    expect(get('table public.ex_parent')).toEqual({
      rows: '2',
      inbound_fks: 'ex_child.ex_child_pid_fkey',
      depended_on_by: 'rule _RETURN on view ex_view',
      mentioned_by: 'public.ex_caller()',
    });
    psql(['-c', 'DROP VIEW public.ex_view; DROP TABLE public.ex_child, public.ex_parent; DROP FUNCTION public.ex_caller(), public.ex_fn();']);
  });

  it('fingerprints only public: an object moved to archive leaves the report', () => {
    psql(['-c', 'CREATE TABLE public.arch_me (id int); CREATE SCHEMA IF NOT EXISTS archive;']);
    expect([...parseFingerprints(run()).keys()]).toContain('table public.arch_me');
    psql(['-c', 'ALTER TABLE public.arch_me SET SCHEMA archive;']);
    const keys = [...parseFingerprints(run()).keys()];
    expect(keys.some((k) => k.includes('arch_me'))).toBe(false);
    expect(keys.some((k) => k.includes('archive.'))).toBe(false);
    psql(['-c', 'DROP TABLE archive.arch_me;']);
  });

  it('flags a private schema that grants USAGE to anon or authenticated, and nothing else', () => {
    psql(['-c', `
      CREATE SCHEMA IF NOT EXISTS archive; CREATE SCHEMA IF NOT EXISTS extensions; CREATE SCHEMA IF NOT EXISTS auth;
      GRANT USAGE ON SCHEMA extensions, auth TO anon, authenticated;
    `]);
    expect(psql(['-f', USAGE])).toBe('');
    psql(['-c', 'GRANT USAGE ON SCHEMA archive TO authenticated;']);
    expect(psql(['-f', USAGE])).toBe('archive|authenticated');
    psql(['-c', 'REVOKE USAGE ON SCHEMA archive FROM authenticated; GRANT USAGE ON SCHEMA archive TO PUBLIC;']);
    expect(psql(['-f', USAGE]).split('\n')).toEqual(['archive|anon', 'archive|authenticated']);
    psql(['-c', 'REVOKE USAGE ON SCHEMA archive FROM PUBLIC;']);
    expect(psql(['-f', USAGE])).toBe('');
  });

  it('leaves out extension-owned objects', () => {
    if (!hasPgcrypto) return;
    const out = run();
    expect(out).not.toMatch(/\|public\.(gen_salt|crypt|digest)\(/);
  });

  it('runs inside a read-only transaction that it rolls back', () => {
    const out = run();
    expect(out).not.toMatch(/^(BEGIN|ROLLBACK|SET|DO)$/m);
    expect(out.split('\n').length).toBeGreaterThan(10);
  });

  it('aborts, printing nothing, when the transaction is not read-only', () => {
    const sql = readFileSync(FP, 'utf8').replace('BEGIN TRANSACTION READ ONLY;', 'BEGIN;');
    const mutated = join(dir, 'fp-not-read-only.sql');
    writeFileSync(mutated, sql);
    const res = spawnSync('psql', ['-h', dir, '-p', PORT, '-U', 'postgres', '-d', 'postgres', '-X', '-At', '-f', mutated], { encoding: 'utf8' });
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('transaction is not read-only');
    expect(res.stdout.trim()).toBe('');
  });

  it('turns default privileges into statements that reproduce them', () => {
    psql(['-c', `
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT ON TABLES TO authenticated;
      ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO authenticated;
    `]);
    const out = psql(['-f', ACL]).split('\n');
    expect(out).toEqual([
      'ALTER DEFAULT PRIVILEGES REVOKE ALL ON FUNCTIONS FROM PUBLIC;',
      'ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO authenticated;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT INSERT, SELECT ON TABLES TO authenticated;',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO anon;',
    ]);
    // replayed on a fresh database, they give a new table and function the same grants
    psql(['-c', 'CREATE DATABASE replay']);
    const inReplay = (args: string[]) => {
      const res = spawnSync('psql', ['-h', dir, '-p', PORT, '-U', 'postgres', '-d', 'replay', '-X', '-At', '-v', 'ON_ERROR_STOP=1', ...args], { encoding: 'utf8' });
      if (res.status !== 0) throw new Error(res.stderr);
      return res.stdout.trim();
    };
    inReplay(['-c', out.join('\n')]);
    inReplay(['-c', 'CREATE TABLE public.t (id int); CREATE FUNCTION public.h() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$;']);
    const keys = [...parseFingerprints(inReplay(['-f', FP])).keys()].filter((k) => k.includes('public.t ') || k.includes('public.h()'));
    expect(keys.filter((k) => k.includes('_grant')).sort()).toEqual([
      'execute_grant public.h() to authenticated',
      'table_grant public.t to anon: SELECT',
      'table_grant public.t to authenticated: INSERT',
      'table_grant public.t to authenticated: SELECT',
    ]);
  });
});
