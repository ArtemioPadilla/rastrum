/**
 * The contract check reads .or() filters (scripts/check-client-schema-contract.mjs):
 * each branch's column must exist, a cast or a malformed branch fails (PostgREST
 * answers 400 PGRST100 to both), and the parts built at run time are counted in
 * infra/client-schema-contract-or-baseline.json, which may only go down.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import * as contract from '../../scripts/check-client-schema-contract.mjs';

afterAll(() => contract.closeParser());
const H = contract.HOLE;
const all = { select: true, insert: true, update: true, delete: true };
const col = { type: 'text', auth: all };
const catalog = {
  relations: {
    admin_audit: { kind: 'r', auth: all, columns: { id: col, reason: col, before: { type: 'jsonb', auth: all }, after: { type: 'jsonb', auth: all }, created_at: col }, uniques: [] },
    user_bans: { kind: 'r', auth: all, columns: { id: col, expires_at: col, revoked_at: col }, uniques: [] },
    taxa: { kind: 'r', auth: all, columns: { id: col, scientific_name: col }, uniques: [] },
  },
  fks: [],
  functions: {},
};

function run(code: string, file = 'src/lib/x.ts') {
  const unresolved: string[] = [];
  const calls = contract.extractCalls(code, file);
  const findings = calls.flatMap((c: unknown) => contract.checkCall(c, catalog, file, unresolved))
    .map((f: { code: string; detail: string }) => `${f.code}: ${f.detail}`);
  return { findings, unresolved, calls };
}

describe('or(): parsing', () => {
  it('the old audit-log search (a cast inside or=()) fails', () => {
    const { findings } = run(
      "const s = q.replace(/[%,()]/g, '');\n" +
      "await sb.from('admin_audit').select('*').or(`reason.ilike.%${s}%,before::text.ilike.%${s}%,after::text.ilike.%${s}%`);",
    );
    expect(findings).toEqual([
      'or-filter: admin_audit: cast in "before::text": or() filters cannot cast a column',
      'or-filter: admin_audit: cast in "after::text": or() filters cannot cast a column',
    ]);
  });

  it('a column that does not exist fails, also inside a nested and()', () => {
    expect(run("await sb.from('user_bans').select('id').or('expires_at.is.null,expiry.gt.now')").findings)
      .toEqual(['unknown-column: user_bans.expiry (or)']);
    expect(run("await sb.from('user_bans').select('id').or('and(revoked_at.is.null,ends_at.is.null),expires_at.is.null')").findings)
      .toEqual(['unknown-column: user_bans.ends_at (or)']);
  });

  it('a branch with no known operator, an empty branch or unbalanced parentheses fail', () => {
    expect(contract.parseLogicTree('expires_at.isnull').errors).toEqual(['"expires_at.isnull" has no known operator']);
    expect(contract.parseLogicTree('expires_at.before.2026').errors).toEqual(['"expires_at.before.2026" has no known operator']);
    expect(contract.parseLogicTree('expires_at.is.null,').errors).toEqual(['empty branch']);
    expect(contract.parseLogicTree('and(expires_at.is.null').errors[0]).toMatch(/unbalanced/);
    expect(contract.parseLogicTree('expires_at').errors).toEqual(['branch "expires_at" has no operator']);
  });

  it('the shapes the app uses pass: values from the user, quoted values, lists, arrays, not., json paths', () => {
    for (const expr of [
      `expires_at.is.null,expires_at.gt.${H}`,
      `last_digest_sent_at.is.null,last_digest_sent_at.lt."${H}"`,
      'username.is.null,username.not.like.deleted_merged_*',
      'and(expires_at.is.null,or(revoked_at.is.null,revoked_at.gt.x)),id.in.(a,b)',
      'tags.cs.{a,b},name.like(any).{a*,b*},meta->>kind.eq.x',
      'title.fts(spanish).colibri,notes.plfts(english).hummingbird,body.wfts.x',
    ]) expect(contract.parseLogicTree(expr), expr).toMatchObject({ errors: [], unresolved: 0 });
  });

  it('a column or operator built at run time is counted, not judged', () => {
    expect(contract.parseLogicTree(`${H}.eq.1`)).toMatchObject({ errors: [], unresolved: 1 });
    expect(contract.parseLogicTree(`expires_at.${H}.1`)).toMatchObject({ errors: [], unresolved: 1 });
    expect(contract.parseLogicTree(H)).toMatchObject({ errors: [], unresolved: 1 });
    const { findings, unresolved } = run('await sb.from(\'user_bans\').select(\'id\').or(buildFilter(q))');
    expect(findings).toEqual([]);
    expect(unresolved).toHaveLength(1);
  });

  it('string concatenation is read, and an or() on a query kept in a variable is counted', () => {
    expect(run("await sb.from('user_bans').select('id').or('expires_at.is.null,expiry.gt.' + new Date().toISOString())").findings)
      .toEqual(['unknown-column: user_bans.expiry (or)']);
    const { calls } = run("let q = sb.from('taxa').select('id');\nif (x) q = q.or(`scientific_name.eq.${x}`);");
    expect(contract.unresolvedOrCount(calls)).toBe(1);
  });

  it('on a referencedTable the branches name that table\'s columns', () => {
    expect(run("await sb.from('user_bans').select('id').or('scientific_name.eq.x', { referencedTable: 'taxa' }).or('reason.eq.x', { referencedTable: 'taxa' })").findings)
      .toEqual(['unknown-column: taxa.reason (or)']);
  });
});

describe('or(): parts built at run time only go down', () => {
  const baseline: Record<string, number> = JSON.parse(readFileSync('infra/client-schema-contract-or-baseline.json', 'utf8'));
  const current: Record<string, number> = {};
  for (const c of contract.scanRepo()) {
    const n = contract.unresolvedOrCount([c]);
    if (n) current[c.file] = (current[c.file] ?? 0) + n;
  }

  it('no file has more than its baseline', () => {
    const over = Object.entries(current).filter(([f, n]) => n > (baseline[f] ?? 0)).map(([f, n]) => `${f}: ${n} (baseline ${baseline[f] ?? 0})`);
    expect(over, 'an or() filter whose column or operator is built at run time: write it so the check can read it').toEqual([]);
  });

  it('a file that improved lowers its baseline', () => {
    const under = Object.entries(baseline).filter(([f, n]) => (current[f] ?? 0) < n).map(([f, n]) => `${f}: ${current[f] ?? 0} (baseline ${n})`);
    expect(under, 'lower infra/client-schema-contract-or-baseline.json').toEqual([]);
  });
});
