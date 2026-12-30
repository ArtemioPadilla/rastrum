/**
 * The profile fields come off the client roles' column grant on public.users
 * (a later PR). Until then, and after, nothing a browser runs may read them
 * from the table: select lists, embedded users(...) resources, filters and
 * orderings all need SELECT on the column. Pages read them through
 * member_profiles() (getMyProfile() for the reader's own), views and
 * functions through community_observer_rows(), member_ids_in_country() and
 * member_karma(). This list is the revoke PR's list.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MY_PROFILE_FIELDS, MY_TABLE_COLUMNS, MY_UNREAD_COLUMNS } from '../../src/lib/my-profile';

const ROOT = join(__dirname, '../..');

export const PROFILE_FIELDS_TO_REVOKE = [
  'bio', 'region_primary', 'country_code', 'joined_at', 'is_expert', 'expert_taxa',
  'karma_total', 'karma_updated_at', 'observation_count', 'species_count', 'obs_count_7d',
  'obs_count_30d', 'last_observation_at', 'follower_count', 'following_count',
];
const REVOKE = new Set(PROFILE_FIELDS_TO_REVOKE);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return walk(p);
    return /\.(ts|astro)$/.test(name) && !/\.test\.ts$/.test(name) ? [p] : [];
  });
}

// Edge Functions that query with the caller's token (a client built with the
// request's Authorization header): their reads run with the caller's grants.
function callerTokenFunctions(): string[] {
  return walk(join(ROOT, 'supabase/functions'))
    .filter((f) => /global:\s*\{\s*headers:\s*\{\s*Authorization/.test(readFileSync(f, 'utf8')));
}

const FILTER = /\.(eq|neq|gt|gte|lt|lte|in|is|like|ilike|contains|containedBy|overlaps|order|not|match|textSearch|filter)\(\s*['"`]([a-z_]+(?:\.[a-z_]+)?)['"`]/g;

/** Every read of a revoked column in one file, as "line: what". */
export function profileFieldReads(src: string): string[] {
  const out: string[] = [];
  const at = (i: number) => src.slice(0, i).split('\n').length;
  // Statements on the users table: .from('users') up to the end of the chain.
  for (const m of src.matchAll(/\.from\(\s*['"`]users['"`]\s*\)/g)) {
    const rest = src.slice(m.index! + m[0].length);
    const end = rest.search(/;\s*\n|\n\s*\n|\)\s*,\s*\n\s*(?:supabase|sb|c|db|client)\b/);
    const chain = rest.slice(0, end === -1 ? 600 : end);
    const sel = chain.match(/\.select\(\s*(['"`])([\s\S]*?)\1/);
    for (const c of (sel?.[2] ?? '').split(',').map((x) => x.trim().split('::')[0].split(':').pop()!.trim())) {
      if (REVOKE.has(c)) out.push(`${at(m.index!)}: users select ${c}`);
    }
    if (/\.select\(\s*MY_PUBLIC_COLUMNS\b/.test(chain)) out.push(`${at(m.index!)}: users select MY_PUBLIC_COLUMNS`);
    for (const f of chain.matchAll(FILTER)) {
      if (REVOKE.has(f[2])) out.push(`${at(m.index!)}: users .${f[1]}('${f[2]}')`);
    }
  }
  // Embedded users resources in any select: users(...), users!fk(...),
  // alias:users!fk!inner(...), and users:observer_id(...) (alias users, the
  // foreign key names the table).
  const aliases = new Set<string>(['users']);
  const embeds = [
    ...src.matchAll(/(?:([a-z_]+)\s*:\s*)?\busers(?:![a-z_]+)*\s*\(([^)]*)\)/g),
    ...src.matchAll(/()\busers\s*:\s*[a-z_]+_id(?:![a-z_]+)*\s*\(([^)]*)\)/g),
  ];
  for (const m of embeds) {
    if (m[1]) aliases.add(m[1]);
    for (const c of m[2].split(',').map((x) => x.trim().split('::')[0].split(':').pop()!.trim())) {
      if (REVOKE.has(c)) out.push(`${at(m.index!)}: embedded users(${c})`);
    }
  }
  // Filters on an embedded users resource: .eq('observer.country_code', …).
  for (const f of src.matchAll(FILTER)) {
    const [alias, col] = f[2].split('.');
    if (col && aliases.has(alias) && REVOKE.has(col)) out.push(`${at(f.index!)}: .${f[1]}('${f[2]}')`);
  }
  return out;
}

describe('profile fields are not read from public.users by client code', () => {
  it('the list is what member_profiles() gives, plus karma_updated_at (member_karma())', () => {
    expect([...PROFILE_FIELDS_TO_REVOKE].sort()).toEqual([...MY_PROFILE_FIELDS, ...MY_UNREAD_COLUMNS].sort());
  });

  it("getMyProfile()'s table read leaves every one of them out", () => {
    for (const c of MY_TABLE_COLUMNS.split(', ')) expect(REVOKE.has(c), c).toBe(false);
  });

  it('no file in src/, or Edge Function with the caller\'s token, reads one from users', () => {
    const files = [...walk(join(ROOT, 'src')), ...callerTokenFunctions()];
    expect(files.length).toBeGreaterThan(100);
    const bad = files.flatMap((f) => profileFieldReads(readFileSync(f, 'utf8')).map((r) => `${relative(ROOT, f)}:${r}`));
    expect(bad).toEqual([]);
  });

  it('the parser sees selects, embeds and filters (sanity)', () => {
    expect(profileFieldReads(`sb.from('users').select('id, bio').eq('id', x);\n`)).toHaveLength(1);
    expect(profileFieldReads(`sb.from('users').select('id').gte('joined_at', t).neq('id', y);\n`)).toHaveLength(1);
    expect(profileFieldReads(`sb.from('users').select('id').order('karma_total');\n`)).toHaveLength(1);
    expect(profileFieldReads("c.from('observations').select(`id, observer:users!observer_id!inner(country_code)`).eq('observer.country_code', 'MX');\n")).toHaveLength(2);
    expect(profileFieldReads("sb.from('observations').select(`id, users:observer_id(id, username, karma_total)`);\n")).toHaveLength(1);
    expect(profileFieldReads(`sb.from('users').select('id, username, avatar_url').in('id', ids);\n`)).toEqual([]);
    expect(profileFieldReads(`sb.from('observations').select('id').eq('country_code', 'MX');\n`)).toEqual([]);
  });
});
