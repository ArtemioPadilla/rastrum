// For table/RPC names in src/ that a request list does not reach: build each
// read call from the source (the contract check's extractor) with postgrest-js,
// placeholder values typed from the database, and send it as anon and as a
// signed-in user. Writes are skipped.
//   node from-source.mjs <requests.json> <columns.json> <out.json> [base-url]   (PGRST_JWT_SECRET in env)
// columns.json: psql -At -c "select json_agg(json_build_object('t',table_name,'c',column_name,'udt',udt_name)) from information_schema.columns where table_schema='public'"
// See docs/runbooks/postgrest-replay.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import { PostgrestClient } from '@supabase/postgrest-js';
import { scanRepo, closeParser } from '../check-client-schema-contract.mjs';
const [, , reqFile, colsFile, outFile, base = 'http://localhost:3010'] = process.argv;
const secret = process.env.PGRST_JWT_SECRET;
if (!secret) { console.error('PGRST_JWT_SECRET is not set'); process.exit(2); }
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const tok = (role) => { const h = b64({ alg: 'HS256', typ: 'JWT' }); const p = b64({ role, sub: '00000000-0000-4000-8000-000000000001', exp: Math.floor(Date.now() / 1000) + 3600 }); return `${h}.${p}.${createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url')}`; };
const reached = new Set(JSON.parse(readFileSync(reqFile, 'utf8')).map((r) => r.path.replace(/^\//, '')));
const cols = new Map(JSON.parse(readFileSync(colsFile, 'utf8')).map((x) => [`${x.t}.${x.c}`, x]));
const value = (table, col) => {
  const c = cols.get(`${table}.${col}`); const u = c?.udt ?? 'text';
  if (u === 'uuid') return '00000000-0000-4000-8000-000000000001';
  if (/^(int|float|numeric)/.test(u)) return 1;
  if (u === 'bool') return true;
  if (/^(timestamp|date)/.test(u)) return '2026-01-01T00:00:00Z';
  if (u.startsWith('_')) return [];
  if (u === 'jsonb' || u === 'json') return {};
  return 'x';
};
const calls = scanRepo().filter((c) => c.file.startsWith('src/'));
closeParser();
const results = [];
for (const c of calls) {
  if (!c.target) continue;
  const name = c.kind === 'rpc' ? `rpc/${c.target}` : c.target;
  if (reached.has(name)) continue;
  if (c.ops.some((o) => o.row || o.delete)) { results.push({ file: c.file, line: c.line, name, kind: 'write-skipped' }); continue; }
  if (c.unresolved || c.ops.some((o) => o.unresolved)) { results.push({ file: c.file, line: c.line, name, kind: 'not-static' }); continue; }
  for (const as of ['anon', 'authenticated']) {
    const headers = as === 'anon' ? {} : { Authorization: `Bearer ${tok(as)}` };
    const pg = new PostgrestClient(base, { headers });
    let q;
    if (c.kind === 'rpc') {
      const args = c.argsUnknown ? {} : Object.fromEntries([...(c.args?.keys?.keys() ?? [])].map((k) => [k, null]));
      q = pg.rpc(c.target, args);
    } else {
      const sel = c.ops.find((o) => o.select !== undefined)?.select ?? '*';
      q = pg.from(c.target).select(sel);
      for (const o of c.ops) {
        if (!o.column && !o.columns) continue;
        const v = o.column ? value(c.target, o.column) : null;
        switch (o.method) {
          case 'order': q = q.order(o.column); break;
          case 'is': q = q.is(o.column, null); break;
          case 'in': q = q.in(o.column, [v]); break;
          case 'not': q = q.not(o.column, 'is', null); break;
          case 'filter': q = q.filter(o.column, 'eq', v); break;
          case 'textSearch': q = q.textSearch(o.column, 'x'); break;
          case 'contains': case 'containedBy': case 'overlaps': q = q[o.method](o.column, Array.isArray(v) ? v : [v]); break;
          case 'likeAllOf': case 'likeAnyOf': case 'ilikeAllOf': case 'ilikeAnyOf': q = q[o.method](o.column, ['x']); break;
          case 'match': q = q.match(Object.fromEntries(o.columns.map((k) => [k, value(c.target, k)]))); break;
          default: if (typeof q[o.method] === 'function') q = q[o.method](o.column, v);
        }
      }
    }
    const { error, status } = await q;
    const code = error?.code ?? null;
    let kind = !error ? 'ok' : code === 'PGRST116' ? 'ok-result' : code === 'PGRST100' ? 'parse'
      : ['PGRST200', 'PGRST201'].includes(code) ? code : ['42P01', 'PGRST205'].includes(code) ? 'unknown-relation'
      : ['42703', 'PGRST204'].includes(code) ? 'unknown-column' : code === 'PGRST202' ? 'unknown-function'
      : code === 'PGRST203' ? 'ambiguous-function' : code === '42501' ? 'permission' : c.kind === 'rpc' ? 'ran' : `other:${code}`;
    results.push({ file: c.file, line: c.line, name, as, status, kind, code, message: error?.message ?? null, hint: error?.hint ?? null });
  }
}
writeFileSync(outFile, JSON.stringify(results, null, 1));
const t = {}; for (const r of results) t[`${r.as ?? '-'}:${r.kind}`] = (t[`${r.as ?? '-'}:${r.kind}`] ?? 0) + 1;
console.log(new Set(results.map((r) => r.name)).size, 'names;', t);
