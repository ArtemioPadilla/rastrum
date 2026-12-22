/**
 * scripts/check-client-schema-contract.mjs and scripts/check-plpgsql.mjs:
 * the db-validate 'contracts' job. A synthetic catalog stands in for the
 * one CI dumps from the applied schema.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as contract from '../../scripts/check-client-schema-contract.mjs';
import * as plc from '../../scripts/check-plpgsql.mjs';

const ROOT = join(__dirname, '../..');
afterAll(() => contract.closeParser());
const all = { select: true, insert: true, update: true, delete: true };

const catalog = {
  relations: {
    observations: {
      kind: 'r', auth: all,
      columns: {
        id: { type: 'uuid', auth: all },
        observer_id: { type: 'uuid', auth: all },
        status: { type: 'text', check: ['draft', 'synced'], auth: all },
        obscure_level: { type: 'obscure_level', enum: ['none', 'coarse'], auth: all },
        is_research_grade: { type: 'boolean', auth: { ...all, update: false } },
      },
      uniques: [{ cols: ['id'], partial: false, expr: false }],
    },
    media_files: {
      kind: 'r', auth: all,
      columns: { id: { type: 'uuid', auth: all }, observation_id: { type: 'uuid', auth: all }, url: { type: 'text', auth: all } },
      uniques: [{ cols: ['observation_id', 'url'], partial: true, expr: false }],
    },
    users: {
      kind: 'r', auth: { ...all, delete: false },
      columns: { id: { type: 'uuid', auth: all }, username: { type: 'text', auth: all } },
      uniques: [{ cols: ['id'], partial: false, expr: false }],
    },
    secrets: { kind: 'r', auth: { select: false, insert: false, update: false, delete: false }, columns: { id: { type: 'uuid', auth: { select: false, insert: false, update: false, delete: false } } }, uniques: [] },
  },
  fks: [
    { from: 'media_files', to: 'observations', name: 'media_files_observation_id_fkey', cols: ['observation_id'] },
    { from: 'observations', to: 'users', name: 'observations_observer_id_fkey', cols: ['observer_id'] },
  ],
  functions: {
    do_thing: [{ argnames: ['p_id', 'p_limit'], argmodes: [], nargs: 2, ndefaults: 1, auth: true }],
    admin_only: [{ argnames: [], argmodes: [], nargs: 0, ndefaults: 0, auth: false }],
  },
};

function run(code: string, file = 'src/lib/x.ts') {
  const calls = contract.extractCalls(code, file);
  return calls.flatMap((c: unknown) => contract.checkCall(c, catalog, file)).map((f: { code: string; detail: string }) => `${f.code}: ${f.detail}`);
}

describe('client-schema contract: extraction', () => {
  it('reads a chain, consts and .astro script blocks', () => {
    const calls = contract.extractCalls(
      `const COLS = ['id', 'status'].join(', ');\nawait db.from('observations').select(COLS).eq('observer_id', u).order('id');`,
      'src/a.ts',
    );
    expect(calls).toHaveLength(1);
    expect(calls[0].target).toBe('observations');
    expect(calls[0].ops.map((o: { method: string }) => o.method).sort()).toEqual(['eq', 'order', 'select']);
    expect(calls[0].ops.find((o: { method: string }) => o.method === 'select').select).toBe('id, status');

    const src = contract.astroSources('---\nconst a = 1;\n---\n<div/>\n<script type="application/json">{}</script>\n<script>\nfoo();\n</script>\n');
    expect(src.map((s: { code: string }) => s.code.trim())).toEqual(['const a = 1;', 'foo();']);
    const codes = (t: string) => contract.astroSources(t).map((s: { code: string }) => s.code.trim());
    expect(codes('<SCRIPT>a();</Script >\n<script type="APPLICATION/JSON">{}</script>')).toEqual(['a();']);
    // `>` inside an attribute expression, a self-closing tag, and `<script>` as text.
    expect(codes('<script type="application/json" set:html={JSON.stringify(xs.map((x) => x))} />\n<script>b(); // a <script> tag\n</script>')).toEqual(['b(); // a <script> tag']);
    expect(codes('---\n// the inline <script> reads data-*\n---\n<div/>\n<script>c();</script>')).toEqual(['// the inline <script> reads data-*', 'c();']);
  });

  it('skips non-database .from() receivers and other schemas', () => {
    expect(contract.extractCalls(`Array.from(x); Buffer.from(y); sb.storage.from('media'); sb.schema('auth').from('users').select('x');`, 'src/a.ts')).toEqual([]);
  });

  it('counts a dynamic table name as unreadable, not as a finding', () => {
    const unresolved: string[] = [];
    const [c] = contract.extractCalls(`db.from(t).select('nope')`, 'src/a.ts');
    expect(contract.checkCall(c, catalog, 'src/a.ts', unresolved)).toEqual([]);
    expect(unresolved).toHaveLength(1);
  });

  it('folds only a const bound once in the file', () => {
    const unresolved: string[] = [];
    const check = (code: string) => contract.extractCalls(code, 'src/a.ts')
      .flatMap((c: unknown) => contract.checkCall(c, catalog, 'src/a.ts', unresolved))
      .map((f: { code: string; detail: string }) => `${f.code}: ${f.detail}`);
    expect(check(`const T = 'nope'; db.from(T).select('id')`)).toEqual(['unknown-relation: nope']);
    expect(check(`function a() { const T = 'nope'; } function b() { const T = 'observations'; db.from(T).select('id'); }`)).toEqual([]);
    expect(check(`let T = 'nope'; T = 'observations'; db.from(T).select('id')`)).toEqual([]);
    expect(unresolved).toHaveLength(2);
  });

  it('reads a template whose parts are known, nameColumn() included', () => {
    const read = (code: string) => contract.extractCalls(code, 'x.ts')
      .map((c: { ops: Array<{ method: string; select?: string }> }) => c.ops.find((o) => o.method === 'select')?.select);
    expect(read("const cols = 'id'; db.from('users').select(`${cols}, username`);")).toEqual(['id, username']);
    expect(read("const nameCol = await nameColumn(); db.from('users').select(`id${nameCol}`);")).toEqual(['id, display_name']);
    expect(read("const other = await f(); db.from('users').select(`id${other}`);")).toEqual([undefined]);
  });

  it('parses select lists', () => {
    const p = contract.parseSelect('id, n:status, obscure_level::text, "username", meta->>k, owner:users!observations_observer_id_fkey(username), ...media_files!inner(url), count');
    expect(p.columns).toEqual(['id', 'status', 'obscure_level', 'username', 'meta']);
    expect(p.embeds.map((e: { name: string }) => e.name)).toEqual(['users', 'media_files']);
    expect(run(`db.from('observations').select('observer_id, count()')`)).toEqual([]);
  });
});

describe('client-schema contract: checks', () => {
  it('passes a correct call', () => {
    expect(run(`db.from('observations').select('id, status, owner:users!observations_observer_id_fkey(username), media_files(url)').eq('status', 'draft').not('media_files', 'is', null)`)).toEqual([]);
  });

  it('flags an unknown table, column, filter column and embed', () => {
    expect(run(`db.from('nope').select('id')`)).toEqual(['unknown-relation: nope']);
    expect(run(`db.from('observations').select('id, quality_grade')`)).toEqual(['unknown-column: observations.quality_grade']);
    expect(run(`db.from('observations').select('id').order('quality_grade')`)).toEqual(['unknown-column: observations.quality_grade (order)']);
    expect(run(`db.from('observations').select('id, photos(url)')`)).toEqual(['unknown-embed: observations -> photos']);
    expect(run(`db.from('observations').select('id, users!nofk(username)')`)).toEqual(['unknown-embed-hint: observations -> users!nofk']);
    expect(run(`db.from('media_files').select('id, observations(nope)')`)).toEqual(['unknown-column: observations.nope']);
  });

  it('flags written columns and CHECK / enum literals', () => {
    expect(run(`db.from('observations').insert({ id, identifier_id: x })`)).toEqual(['unknown-column: observations.identifier_id (insert)']);
    expect(run(`db.from('observations').update({ status: 'gone' }).eq('id', id)`)).toEqual([`value-not-allowed: observations.status = 'gone'`]);
    expect(run(`db.from('observations').insert([{ obscure_level: 'none' }, { obscure_level: 'exact' }])`)).toEqual([`value-not-allowed: observations.obscure_level = 'exact'`]);
    expect(run(`db.from('observations').update({ status: 'synced', obscure_level: 'coarse' })`)).toEqual([]);
  });

  it('requires onConflict to name a non-partial unique index', () => {
    expect(run(`db.from('observations').upsert({ id }, { onConflict: 'id' })`)).toEqual([]);
    expect(run(`db.from('media_files').upsert({ observation_id: o, url }, { onConflict: 'observation_id,url' })`)).toEqual(['onconflict-partial-index: media_files(observation_id,url)']);
    expect(run(`db.from('observations').upsert({ id }, { onConflict: 'observer_id' })`)).toEqual(['onconflict-no-unique: observations(observer_id)']);
  });

  it('checks RPC names and arguments', () => {
    expect(run(`db.rpc('do_thing', { p_id: 1 })`)).toEqual([]);
    expect(run(`db.rpc('do_thing', { p_id: 1, p_limit: 2 })`)).toEqual([]);
    expect(run(`db.rpc('nope')`)).toEqual(['unknown-rpc: nope']);
    expect(run(`db.rpc('do_thing', { p_limit: 2 })`)).toEqual(['rpc-args: do_thing(p_limit) vs (p_id, p_limit)']);
    expect(run(`db.rpc('do_thing', { p_id: 1, p_other: 2 })`)).toEqual(['rpc-args: do_thing(p_id, p_other) vs (p_id, p_limit)']);
  });

  it('checks grants for browser code only', () => {
    expect(run(`db.from('observations').update({ is_research_grade: true })`)).toEqual(['no-update-grant: observations.is_research_grade']);
    expect(run(`db.from('users').delete().eq('id', id)`)).toEqual(['no-delete-grant: users']);
    expect(run(`db.from('secrets').select('id')`)).toEqual(['no-select-grant: secrets', 'no-select-grant: secrets.id']);
    expect(run(`db.rpc('admin_only')`)).toEqual(['no-execute-grant: admin_only']);
    const fn = 'supabase/functions/x/index.ts';
    expect(run(`db.from('observations').update({ is_research_grade: true }); db.rpc('admin_only'); db.from('secrets').select('id')`, fn)).toEqual([]);
  });
});

describe('allowlists only shrink', () => {
  it('reports new findings and stale entries', () => {
    const f = { file: 'src/a.ts', code: 'unknown-rpc', detail: 'nope' };
    const allow = contract.readAllowlist('# header\nsrc/a.ts | unknown-rpc | nope   # reason\nsrc/b.ts | unknown-rpc | gone\n');
    expect(contract.compare([f], allow)).toEqual({ fresh: [], stale: ['src/b.ts | unknown-rpc | gone'] });
    expect(contract.compare([f, { ...f, detail: 'other' }], new Set(['src/a.ts | unknown-rpc | nope'])).fresh).toHaveLength(1);
  });

  it('plpgsql: keys errors by signature, sqlstate and message', () => {
    const keys = plc.errorKeys('f(uuid)\t42P01\trelation "x" does not exist\nf(uuid)\t42P01\trelation "x" does not exist\ng()\t42702\tcolumn "n" is ambiguous\n');
    expect(keys).toEqual(['f(uuid) | 42P01 | relation "x" does not exist', 'g() | 42702 | column "n" is ambiguous']);
    const allow = plc.readAllowlist('# c\nf(uuid) | 42P01 | relation "x" does not exist   # reason\nh() | 1 | gone\n');
    expect(plc.compare(keys, allow)).toEqual({ fresh: ['g() | 42702 | column "n" is ambiguous'], stale: ['h() | 1 | gone'] });
  });

  it('every committed allowlist entry has a reason', () => {
    for (const p of ['infra/client-schema-contract-allowlist.txt', 'infra/plpgsql-check-allowlist.txt']) {
      const entries = readFileSync(join(ROOT, p), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('#'));
      expect(entries.length, p).toBeGreaterThan(0);
      for (const l of entries) expect(l, `${p}: ${l}`).toMatch(/ \| .+ \| .+\s#\s*\S/);
    }
  });
});

describe('db-validate wires the contracts job', () => {
  const yml = readFileSync(join(ROOT, '.github/workflows/db-validate.yml'), 'utf8');
  it('runs both checkers after applying the schema', () => {
    const job = yml.slice(yml.indexOf('\n  contracts:'));
    expect(job.length).toBeLessThan(yml.length);
    const apply = job.indexOf('supabase-schema.sql');
    expect(apply).toBeGreaterThan(-1);
    expect(job.indexOf('scripts/plpgsql-check.sql')).toBeGreaterThan(apply);
    expect(job.indexOf('node scripts/check-plpgsql.mjs')).toBeGreaterThan(apply);
    expect(job.indexOf('scripts/client-schema-catalog.sql')).toBeGreaterThan(apply);
    expect(job.indexOf('node scripts/check-client-schema-contract.mjs')).toBeGreaterThan(apply);
    expect(job).toMatch(/ON_ERROR_STOP=1/);
  });
});
