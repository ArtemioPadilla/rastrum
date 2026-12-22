// Replays recorded /rest/v1 reads and RPC calls against a PostgREST in front of
// a local database with the schema applied, and sorts each answer: ok, or the
// reason it was refused (parse error, unknown column/relation/function,
// ambiguous embed or overload, permission). Writes are not replayed.
//   node replay.mjs <requests.json> <out.json> [base-url]   (PGRST_JWT_SECRET in env)
// See docs/runbooks/postgrest-replay.md.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
const [, , inFile, outFile, base = 'http://localhost:3010'] = process.argv;
const secret = process.env.PGRST_JWT_SECRET;
if (!secret) { console.error('PGRST_JWT_SECRET is not set'); process.exit(2); }
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const head = b64({ alg: 'HS256', typ: 'JWT' });
const tokenFor = (role) => {
  const body = b64({ role, sub: 'e2e00000-0000-4000-8000-000000000001', aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 });
  return `${head}.${body}.${createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url')}`;
};
const tokens = { authenticated: tokenFor('authenticated'), service_role: tokenFor('service_role') };
const reqs = JSON.parse(readFileSync(inFile, 'utf8'));
const results = [];
function classify(status, j) {
  if (status < 300) return 'ok';
  const code = j?.code ?? '';
  if (code === 'PGRST116') return 'ok-result'; // object requested, 0 or >1 rows: depends on data
  if (code === 'PGRST100') return 'parse';
  if (['PGRST200', 'PGRST201'].includes(code)) return code === 'PGRST201' ? 'ambiguous-embed' : 'unknown-relationship';
  if (['42P01', 'PGRST205'].includes(code)) return 'unknown-relation';
  if (['42703', 'PGRST204'].includes(code)) return 'unknown-column';
  if (['42883', 'PGRST202'].includes(code)) return 'unknown-function-or-operator';
  if (code === '42501') return 'permission';
  if (['22P02', '22007', '22008', '22023'].includes(code)) return 'value';
  return `other:${code || status}`;
}
for (const r0 of reqs) {
  let r = r0;
  if (r.method === 'POST' && r.path.startsWith('/rpc/')) {
    // Function calls: only the argument names were recorded; call with nulls.
    const [q, args = ''] = r.query.split('#args=');
    const payload = Object.fromEntries(args.split(',').filter((k) => k && k !== '-').map((k) => [k, null]));
    for (const as of r.as ?? ['anon', 'authenticated']) {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (as !== 'anon') headers.Authorization = `Bearer ${tokens[as]}`;
      const res = await fetch(`${base}${r.path}${q ? `?${q}` : ''}`, { method: 'POST', headers, body: JSON.stringify(payload) });
      let j = null; try { j = await res.json(); } catch {}
      let kind = classify(res.status, Array.isArray(j) ? null : j);
      // With null arguments a function may refuse its input; only "no such function" matters here.
      if (!['ok', 'unknown-function-or-operator', 'parse', 'permission', 'ambiguous-embed', 'unknown-relationship', 'unknown-relation', 'unknown-column'].includes(kind) && j?.code !== 'PGRST203') kind = 'ran';
      if (j?.code === 'PGRST203') kind = 'ambiguous-function';
      results.push({ ...r, as, status: res.status, kind, code: j?.code ?? null, message: ['ok', 'ran'].includes(kind) ? null : (j?.message ?? null), hint: j?.hint ?? null });
    }
    continue;
  }
  if (!['GET', 'HEAD'].includes(r.method)) continue;
  for (const as of r.as ?? ['anon', 'authenticated']) {
    const headers = { Accept: r.accept === 'object' ? 'application/vnd.pgrst.object+json' : 'application/json' };
    if (r.prefer) headers.Prefer = r.prefer;
    if (as !== 'anon') headers.Authorization = `Bearer ${tokens[as]}`;
    // A made-up id in a test fixture ("u1", "e2e-user-…") fails as a value
    // before the query's shape is checked: swap it for a valid uuid and ask again.
    let path = r.path, query = r.query, swapped = [];
    let res, j, kind;
    for (let attempt = 0; attempt < 20; attempt++) {
      const url = `${base}${path}${query ? `?${query}` : ''}`;
      // HEAD has no body to read the error code from: ask with GET instead.
      try {
        res = await fetch(url, { method: 'GET', headers });
      } catch (err) {
        res = { status: 0, json: async () => ({ code: 'fetch-error', message: String(err?.cause?.code ?? err) }) };
      }
      j = null;
      try { j = await res.json(); } catch {}
      kind = classify(res.status, Array.isArray(j) ? null : j);
      const bad = kind === 'value' && /invalid input syntax for type uuid: "(.*)"/.exec(j?.message ?? '')?.[1];
      if (!bad) break;
      // Swap the exact filter value only (eq.X, in.(…,X,…)), never part of a name.
      const sub = '00000000-0000-4000-8000-' + String(swapped.length).padStart(12, '0');
      // Rebuild from the entries so repeated keys (col=gte.…&col=lt.…) all stay.
      const entries = [...new URLSearchParams(query).entries()];
      let changed = false;
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const next = entries.map(([k, v]) => {
        const m = /^((?:not\.)?)(eq|neq)\.(.*)$/.exec(v);
        if (m && m[3] === bad) { changed = true; return [k, `${m[1]}${m[2]}.${sub}`]; }
        const l = /^((?:not\.)?)in\.\((.*)\)$/.exec(v);
        if (l) {
          const items = l[2].split(',');
          // A list of made-up ids: swap every one that is not a uuid at once.
          if (items.includes(bad)) {
            changed = true;
            return [k, `${l[1]}in.(${items.map((x, i) => (UUID.test(x) ? x : `${sub.slice(0, 24)}${String(i).padStart(12, '0')}`)).join(',')})`];
          }
        }
        return [k, v];
      });
      if (!changed) break;
      query = new URLSearchParams(next).toString();
      swapped.push(bad);
    }
    if (swapped.length) r = { ...r, swapped };
    results.push({ ...r, as, status: res.status, kind, code: j?.code ?? null, message: kind === 'ok' || kind === 'ok-result' ? null : (j?.message ?? null), hint: j?.hint ?? null });
  }
}
writeFileSync(outFile, JSON.stringify(results, null, 1));
const tally = {};
for (const x of results) tally[`${x.as}:${x.kind}`] = (tally[`${x.as}:${x.kind}`] ?? 0) + 1;
console.log(tally);
