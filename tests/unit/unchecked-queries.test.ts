/**
 * Ratchet: supabase-js queries in src/ whose result never looks at `error`.
 * A failed load must not read as "nothing here", nor a failed write as
 * success. scripts/lib/unchecked-queries.mjs parses every .from()/.rpc()
 * chain with the TypeScript parser; tests/unit/unchecked-queries-baseline.json
 * holds today's count per file and may only go down:
 *
 *   - a file with more unchecked queries than its baseline fails (a new
 *     query must check `error`: show <LoadError> for a load, a toast for a
 *     write, or at least log it when the data is decorative);
 *   - a file with fewer fails too, until its baseline is lowered, so the
 *     gain is kept.
 *
 * Regenerate after fixing queries: see the update hint in the failure.
 */
import { describe, it, expect, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyQueries, scanSrc, uncheckedByFile, closeParser } from '../../scripts/lib/unchecked-queries.mjs';

const ROOT = join(__dirname, '../..');
const BASELINE: Record<string, number> = JSON.parse(readFileSync(join(__dirname, 'unchecked-queries-baseline.json'), 'utf8'));

afterAll(() => closeParser());

const kinds = (code: string) => classifyQueries(code).map((q: { kind: string }) => q.kind);

describe('classifyQueries', () => {
  it.each([
    ['destructured error that is used', "const { data, error } = await sb.from('t').select('a'); if (error) throw error;", 'checked'],
    ['renamed error that is used', "const { data, error: e } = await sb.rpc('f'); if (e) show();", 'checked'],
    ['whole result read for .error', "const res = await sb.from('t').select('a'); if (res.error) show();", 'checked'],
    ['whole result handed on', "const res = await sb.from('t').select('a'); handle(res);", 'checked'],
    ['throwOnError()', "const { data } = await sb.from('t').select('a').throwOnError();", 'checked'],
    ['then with a second callback', "sb.from('t').select('a').then(ok, fail);", 'checked'],
    ['then reading error', "sb.from('t').select('a').then(({ data, error }) => { if (error) show(); });", 'checked'],
    ['stored query awaited with error', "let q = sb.from('t').select('a'); if (x) q = q.eq('b', 1); const { data, error } = await q; if (error) show();", 'checked'],
    ['Promise.all element with error', "const [{ data: a, error: ea }, b] = await Promise.all([sb.from('t').select('a'), sb.from('u').select('b')]); if (ea || b.error) show();", ['checked', 'checked']],
    ['only data destructured', "const { data } = await sb.from('t').select('a');", 'unchecked'],
    ['error destructured but never used', "const { data, error } = await sb.from('t').select('a'); use(data);", 'unchecked'],
    ['result dropped', "await sb.from('t').update({ a: 1 }).eq('id', 1);", 'unchecked'],
    ['void', "void sb.from('t').delete().eq('id', 1);", 'unchecked'],
    ['only .data read off the result', "const res = await sb.from('t').select('a'); use(res.data);", 'unchecked'],
    ['(await q).data', "use((await sb.from('t').select('a')).data);", 'unchecked'],
    ['then ignoring error', "sb.from('t').select('a').then(({ data }) => use(data));", 'unchecked'],
    ['stored query awaited without error', "let q = sb.from('t').select('a'); const { data } = await q;", 'unchecked'],
    ['Promise.all element without error', "const [{ data: a }] = await Promise.all([sb.from('t').select('a')]);", 'unchecked'],
    ['conditional Promise.all element, checked', "const [r] = await Promise.all([on ? sb.from('t').select('a') : Promise.resolve(null)]); if (r?.error) show();", 'checked'],
    ['conditional Promise.all element, unchecked', "const [r] = await Promise.all([on ? sb.from('t').select('a') : Promise.resolve(null)]); use(r?.data);", 'unchecked'],
    ['returned promise', "function f() { return sb.from('t').select('a'); }", 'passed'],
    ['another query\'s error does not count', "const { data: a, error } = await sb.from('t').select(); const { data: b, error: e2 } = await sb.from('u').select(); if (e2) show();", ['unchecked', 'checked']],
    ['a property called error does not count', "const { data, error } = await sb.from('t').select('a'); log(other.error, { error: 1 });", 'unchecked'],
    ['a shadowing error in a callback does not count', "const { data, error } = await sb.from('t').select('a'); items.forEach((error) => use(error));", 'unchecked'],
    ['error used inside a nested block', "const { data, error } = await sb.from('t').select('a'); if (data) { if (error) show(); }", 'checked'],
  ] as Array<[string, string, string | string[]]>)('%s', (_name, body, expected) => {
    expect(kinds(`async function run() { ${body} }`)).toEqual(Array.isArray(expected) ? expected : [expected]);
  });

  it('ignores Array.from, storage.from and other schemas', () => {
    expect(kinds("const a = Array.from(x); await sb.storage.from('media').upload(p, b); await sb.schema('auth').from('users').select();")).toEqual([]);
  });
});

describe('unchecked queries in src/ (ratchet)', () => {
  const current: Record<string, number> = uncheckedByFile(scanSrc(ROOT));
  const hint = 'node -e "import(\'./scripts/lib/unchecked-queries.mjs\').then(m=>{const q=m.scanSrc(process.cwd());m.closeParser();require(\'fs\').writeFileSync(\'tests/unit/unchecked-queries-baseline.json\',JSON.stringify(m.uncheckedByFile(q),null,2)+\'\\\\n\')})"';

  it('no file has more unchecked queries than its baseline', () => {
    const over = Object.entries(current)
      .filter(([f, n]) => n > (BASELINE[f] ?? 0))
      .map(([f, n]) => `${f}: ${n} (baseline ${BASELINE[f] ?? 0})`);
    expect(over, 'check `error` on the new query (LoadError for a load, a toast for a write)').toEqual([]);
  });

  it('the baseline is lowered when a file improves', () => {
    const under = Object.entries(BASELINE)
      .filter(([f, n]) => (current[f] ?? 0) < n)
      .map(([f, n]) => `${f}: ${current[f] ?? 0} (baseline ${n})`);
    expect(under, `lower the baseline: ${hint}`).toEqual([]);
  });
});
