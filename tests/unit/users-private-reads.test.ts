/**
 * Non-public users columns are read only through getMyProfile().
 *
 * public.users is readable by column: the public columns through the table,
 * the owner's private ones (timezone, birthday, notification_prefs,
 * last_observation_defaults, …) through get_my_profile(), which returns only
 * the caller's row. A table read of a private column — .from('users') or a
 * PostgREST embed like users!observer_id(…) — would break once table grants
 * narrow to public columns, or read another user's private data before then.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MY_PRIVATE_COLUMNS, MY_PUBLIC_COLUMNS, MY_TABLE_COLUMNS } from '../../src/lib/my-profile';

const ROOT = join(__dirname, '../..');
const PRIVATE = new Set(MY_PRIVATE_COLUMNS.split(',').map((c) => c.trim()));

/** Reads that stay, each with its reason. */
const ALLOWED: Record<string, string> = {
  'src/components/ConsoleObservationsView.astro: observer_license':
    'moderators filter and show other observers\' default license; to stay readable by authenticated (licences of published observations are public)',
};

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.isFile() && /\.(astro|ts)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Private columns a file reads from the users table (select or embed). */
function privateReads(src: string, named: Record<string, string>): string[] {
  // `${nameCol}` is ', display_name' or nothing (src/lib/member-name.ts).
  src = src.replaceAll('${nameCol}', ', display_name');
  const out = new Set<string>();
  for (const m of src.matchAll(/\.from\(\s*['"]users['"]\s*\)([\s\S]{0,200}?)\.(select|update|insert|upsert|delete)\(\s*(?:(['"`])([^'"`]*)\3|([A-Z_]+)\b)?/g)) {
    if (m[2] !== 'select') continue;
    const list = m[4] ?? (m[5] ? named[m[5]] ?? '*' : '*');
    for (const c of list.split(',').map((x) => x.trim())) if (PRIVATE.has(c) || c === '*') out.add(c);
  }
  for (const m of src.matchAll(/\busers(?:\s*![\w!]+|\s*:\s*\w+(?:![\w!]+)?)?\s*\(([^()]*)\)/g)) {
    if (/[\w.]/.test(src.slice(Math.max(0, m.index! - 1), m.index!))) continue;
    for (const c of m[1].split(',').map((x) => x.trim())) if (PRIVATE.has(c) || c === '*') out.add(c);
  }
  return [...out];
}

describe('private users columns', () => {
  const named = { MY_PRIVATE_COLUMNS, MY_PUBLIC_COLUMNS, MY_TABLE_COLUMNS };

  it('are read only through getMyProfile() (get_my_profile())', () => {
    const bad: string[] = [];
    for (const f of files(join(ROOT, 'src'))) {
      const rel = relative(ROOT, f);
      for (const c of privateReads(readFileSync(f, 'utf8'), named)) {
        const key = `${rel}: ${c}`;
        if (!(key in ALLOWED)) bad.push(key);
      }
    }
    expect(bad, 'read it with getMyProfile() from src/lib/my-profile.ts').toEqual([]);
  });

  it('are not filtered or sorted on in a users table query (needs SELECT too)', () => {
    // A filter or order on a column needs SELECT on it: once authenticated
    // reads only public columns, .gte('created_at', …) on users fails, and a
    // head-only count then silently shows 0.
    const bad: string[] = [];
    for (const f of files(join(ROOT, 'src'))) {
      const rel = relative(ROOT, f);
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/\.from\(\s*['"]users['"]\s*\)/g)) {
        const rest = src.slice(m.index! + m[0].length);
        const end = rest.search(/;|\.from\(|\n\s*\n|\),\s*\n/);
        const chain = end < 0 ? rest : rest.slice(0, end);
        for (const c of chain.matchAll(/\.(?:eq|neq|gt|gte|lt|lte|is|in|like|ilike|contains|containedBy|not|filter|order|match)\(\s*['"`]([a-z0-9_]+)['"`]/g)) {
          if (PRIVATE.has(c[1]) && !(`${rel}: ${c[1]}` in ALLOWED)) bad.push(`${rel}: ${c[1]}`);
        }
        for (const c of chain.matchAll(/\.or\(\s*['"`]([^'"`]*)['"`]/g)) {
          for (const col of c[1].matchAll(/(?:^|,|\()([a-z0-9_]+)\./g)) {
            if (PRIVATE.has(col[1]) && !(`${rel}: ${col[1]}` in ALLOWED)) bad.push(`${rel}: ${col[1]}`);
          }
        }
      }
    }
    expect(bad, 'filter on a public column (e.g. joined_at), or use an RPC').toEqual([]);
  });

  it('my-profile reads private columns only through the RPC (no table fallback)', () => {
    const src = readFileSync(join(ROOT, 'src/lib/my-profile.ts'), 'utf8');
    expect(src).toContain("sb.rpc('get_my_profile')");
    expect(src).not.toMatch(/select\(MY_PRIVATE_COLUMNS\)/);
    expect(src).not.toMatch(/TRANSITIONAL/);
  });

  it('the allowlist only holds reads that still exist', () => {
    for (const key of Object.keys(ALLOWED)) {
      const [file, col] = key.split(': ');
      expect(privateReads(readFileSync(join(ROOT, file), 'utf8'), named), key).toContain(col);
    }
  });
});
