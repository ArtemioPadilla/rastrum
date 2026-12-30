/**
 * public.users reads use explicit column lists, and signed-out surfaces read
 * only the columns anon is granted.
 *
 * RLS admits every users row (users_public_read), so column grants are the
 * only gate. anon gets the column list in the "ANON: USERS COLUMN-LEVEL
 * SELECT" block at the end of supabase-schema.sql; PostgREST answers
 * select=* (or a column outside the list) with "permission denied", so a
 * signed-out page that asks for one breaks outright. Same rule as the
 * observations column block.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MY_PRIVATE_COLUMNS, MY_PROFILE_FIELDS, MY_PUBLIC_COLUMNS, MY_TABLE_COLUMNS } from '../../src/lib/my-profile';
import { observationSelect } from '../../src/lib/share-obs/query';

const ROOT = join(__dirname, '../..');
const schema = readFileSync(join(ROOT, 'docs/specs/infra/supabase-schema.sql'), 'utf8');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.isFile() && /\.(astro|ts)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

/** Columns selected from users in a source file: direct reads and embeds. */
function usersReads(src: string, viewer: 'member' | 'visitor' = 'member'): Array<{ cols: string[]; raw: string }> {
  // `${nameCol}` is ', display_name', or nothing for a signed-out visitor
  // (src/lib/member-name.ts).
  src = src.replaceAll('${nameCol}', viewer === 'member' ? ', display_name' : '');
  const out: Array<{ cols: string[]; raw: string }> = [];
  for (const m of src.matchAll(/\.from\(\s*['"]users['"]\s*\)([\s\S]{0,200}?)\.(select|update|insert|upsert|delete)\(\s*(?:(['"`])([^'"`]*)\3|([A-Z_]+)\b)?/g)) {
    if (m[2] !== 'select') continue;
    // A named list: only the my-profile lists are known; anything else is unreadable here.
    const named: Record<string, string> = {
      MY_PUBLIC_COLUMNS, MY_PRIVATE_COLUMNS,
      // getMyProfile()'s table read: the name comes from member_name().
      MY_TABLE_COLUMNS: MY_PUBLIC_COLUMNS,
    };
    const list = m[4] ?? (m[5] && named[m[5]] ? named[m[5]] : '*');
    out.push({ cols: list.split(',').map((c) => c.trim()).filter(Boolean), raw: m[0].slice(0, 80) });
  }
  // Embeds: users(...), users!fk(...), users:fk(...), alias:users!fk!inner(...)
  for (const m of src.matchAll(/\busers(?:\s*![\w!]+|\s*:\s*\w+(?:![\w!]+)?)?\s*\(([^()]*)\)/g)) {
    const before = src.slice(Math.max(0, m.index! - 1), m.index!);
    if (/[\w.]/.test(before)) continue; // part of another identifier
    if (/^\s*$/.test(m[1]) || /\b(the|for|signed|last|with)\b/.test(m[1])) continue; // prose
    out.push({ cols: m[1].split(',').map((c) => c.trim()).filter(Boolean), raw: m[0] });
  }
  return out;
}

function usersColumns(): Set<string> {
  const cols = new Set<string>();
  const table = schema.match(/CREATE TABLE IF NOT EXISTS public\.users\s*\(([\s\S]*?)\n\);/);
  for (const m of (table?.[1] ?? '').matchAll(/^\s+([a-z0-9_]+)\s+[a-z]/gm)) cols.add(m[1]);
  for (const m of schema.matchAll(/ALTER TABLE (?:IF EXISTS )?public\.users\b([^;]*);/g)) {
    for (const c of m[1].matchAll(/ADD COLUMN IF NOT EXISTS\s+([a-z0-9_]+)/g)) cols.add(c[1]);
  }
  return cols;
}

function anonGrant(): string[] {
  const block = schema.split('-- ANON: USERS COLUMN-LEVEL SELECT')[1] ?? '';
  const m = block.match(/GRANT SELECT \(([^)]*)\) ON public\.users TO anon;/);
  return m ? m[1].split(',').map((c) => c.trim()).filter(Boolean) : [];
}

/** Pages a signed-out visitor can open, and the code they run. */
const PUBLIC_SURFACES = [
  'src/components/PublicProfileViewV2.astro',
  'src/components/ExploreRecentView.astro',
  'src/components/DiscoverFeedView.astro',
  'src/lib/share-obs/query.ts',
  'src/components/Comments.astro',
  'src/components/FollowersView.astro',
  'src/components/FollowingView.astro',
  'src/components/PokedexView.astro',
  'src/components/UserListDetailView.astro',
  'src/components/SpeciesListsView.astro',
  'src/components/home/HomeObservadorDelMes.astro',
  'src/lib/home-loaders.ts',
  'cloudflare-workers/og-card/src/observation.ts',
];

/** Reads in a PUBLIC_SURFACES file that only run with a session, with where
 *  they are. */
const SIGNED_IN_ONLY: Record<string, string> = {
  'src/lib/home-loaders.ts: timezone': 'loadHeroInputs(c, userId): the signed-in hero card',
  'src/lib/share-obs/query.ts: display_name': 'observationSelect(true); the visitor form is checked below',
};

/** Never readable by anon (owner decision). display_name: real names are for
 *  signed-in members; member_name() gives a visitor the ones made public. */
const PRIVATE = [
  'display_name', 'birthday', 'centroid_geog', 'timezone', 'notification_prefs', 'last_observation_defaults',
  'email_notifications_enabled', 'grace_until', 'credentialed_by', 'last_digest_sent_at',
  'last_active_at', 'dismissed_privacy_intro_at', 'onboarding_completed_at',
  'streak_digest_opt_in', 'surprises_opt_in',
];

describe('public.users reads', () => {
  const srcFiles = files(join(ROOT, 'src'));

  it('the parser finds reads (sanity)', () => {
    const all = srcFiles.flatMap((f) => usersReads(readFileSync(f, 'utf8')));
    // A floor for the parser, not a count to keep: reads move to RPCs.
    expect(all.length).toBeGreaterThan(40);
    expect(anonGrant()).toContain('username');
  });

  it("no select('*') (or no list) on users anywhere in src", () => {
    const bad = srcFiles.flatMap((f) => usersReads(readFileSync(f, 'utf8'))
      .filter((r) => r.cols.includes('*'))
      .map((r) => `${relative(ROOT, f)}: ${r.raw}`));
    expect(bad, 'use an explicit column list (getMyProfile() for the own row)').toEqual([]);
  });

  it('signed-out surfaces read only columns anon is granted', () => {
    const granted = new Set(anonGrant());
    const bad: string[] = [];
    for (const f of PUBLIC_SURFACES) {
      for (const r of usersReads(readFileSync(join(ROOT, f), 'utf8'), 'visitor')) {
        for (const c of r.cols) if (!granted.has(c) && !(`${f}: ${c}` in SIGNED_IN_ONLY)) bad.push(`${f}: ${c}`);
      }
    }
    expect(bad, 'grant it in the anon users block (if it is public) or stop reading it').toEqual([]);
  });

  it('the observation page asks for no more than that when signed out', () => {
    const granted = new Set(anonGrant());
    const embeds = [...observationSelect(false).matchAll(/(?:users:observer_id|validator:validated_by)\(([^)]*)\)/g)];
    expect(embeds).toHaveLength(2);
    expect(embeds.flatMap((m) => m[1].split(',')).filter((c) => !granted.has(c))).toEqual([]);
  });

  it('the anon grant never includes a private column', () => {
    const granted = anonGrant();
    expect(granted.length).toBeGreaterThan(10);
    expect(granted.filter((c) => PRIVATE.includes(c))).toEqual([]);
  });

  it('the profile forms load every users field they write back (saving must not blank one)', () => {
    // display_name: loaded through member_name(); the forms do not save when
    // it could not be read (tests/unit/member-name.test.ts).
    const loaded = new Set([...MY_PUBLIC_COLUMNS.split(','), ...MY_PRIVATE_COLUMNS.split(','), 'display_name'].map((c) => c.trim()));
    for (const f of ['src/components/ProfileEditForm.astro', 'src/components/ProfileBasicForm.astro']) {
      const src = readFileSync(join(ROOT, f), 'utf8');
      expect(src, f).toContain('getMyProfile({ fresh: true })');
      const payload = src.match(/const payload: Record<string, unknown> = \{([\s\S]*?)\n {4}\};/);
      expect(payload, f).toBeTruthy();
      const written = [...payload![1].matchAll(/^\s+([a-z_]+):/gm)].map((m) => m[1])
        .filter((k) => k !== 'country_code' && k !== 'community_visible'); // via buildCommunityDiscoveryPayload
      expect(written.length, f).toBeGreaterThan(8);
      expect(written.filter((k) => !loaded.has(k)), f).toEqual([]);
    }
  });

  it("authenticated's column grant is MY_PUBLIC_COLUMNS plus centroid_geog and observer_license", () => {
    const pub = MY_PUBLIC_COLUMNS.split(',').map((c) => c.trim());
    const block = schema.split('-- AUTHENTICATED: USERS COLUMN-LEVEL SELECT')[1] ?? '';
    const m = block.match(/GRANT SELECT \(([^)]*)\) ON public\.users TO authenticated;/);
    expect(m, 'end-of-file grant to authenticated').toBeTruthy();
    expect(m![1].split(',').map((c) => c.trim()).filter(Boolean)).toEqual([...pub, 'centroid_geog', 'observer_license']);
    expect(anonGrant()).toEqual(pub.filter((c) => c !== 'display_name'));
  });

  it('the early narrowing block grants the same lists and runs right after the blanket grants', () => {
    const pub = MY_PUBLIC_COLUMNS.split(',').map((c) => c.trim());
    const header = '-- USERS: NARROW SELECT RIGHT AFTER THE BLANKET GRANTS';
    const at = schema.indexOf(header);
    expect(at).toBeGreaterThan(schema.indexOf('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO authenticated;'));
    // Nothing between the blanket grants and the block (it is the next section).
    expect(schema.indexOf('-- HELPER FUNCTIONS')).toBeGreaterThan(at);
    const block = schema.slice(at, schema.indexOf('$narrow_users_select$;', at));
    const arrs = (name: string) =>
      [...block.matchAll(new RegExp(`${name} CONSTANT text\\[\\] := ARRAY\\[([^\\]]*)\\]`, 'g'))]
        .map((m) => [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]));
    // The anon block (no real names) and the guarded one.
    expect(arrs('v_public')).toEqual([pub, pub]);
    expect(arrs('v_auth_extra')).toEqual([['centroid_geog', 'observer_license']]);
    // anon is narrowed first, outside the guarded block, so a guard failure
    // cannot leave anon with the blanket full read.
    const anonRevoke = block.indexOf('REVOKE SELECT ON public.users FROM anon;');
    const guard = block.indexOf('DO $narrow_users_select$');
    expect(anonRevoke).toBeGreaterThan(-1);
    expect(anonRevoke).toBeLessThan(guard);
    // The guard's checks come before authenticated's revoke.
    const authRevoke = block.indexOf('REVOKE SELECT ON public.users FROM authenticated;');
    expect(block.indexOf('get_my_profile() returned')).toBeGreaterThan(guard);
    expect(block.indexOf('get_my_profile() returned')).toBeLessThan(authRevoke);
  });

  it('getMyProfile() covers every users column: public from the table (= the anon grant), private from get_my_profile(), the name from member_name()', () => {
    const cols = usersColumns();
    expect(cols.size).toBeGreaterThan(40);
    const pub = MY_PUBLIC_COLUMNS.split(',').map((c) => c.trim());
    const priv = MY_PRIVATE_COLUMNS.split(',').map((c) => c.trim());
    expect([...pub, ...priv, 'display_name'].sort()).toEqual([...cols].sort());
    expect([...pub].sort()).toEqual([...anonGrant()].sort());
    const fn = schema.match(/CREATE OR REPLACE FUNCTION public\.get_my_profile\(\)\s*RETURNS TABLE \(([\s\S]*?)\n\)/);
    const outs = [...(fn?.[1] ?? '').matchAll(/^\s+([a-z_]+)\s+[a-z]/gm)].map((m) => m[1]).filter((c) => c !== 'id');
    expect(outs.sort()).toEqual([...priv].sort());
  });

  it('getMyProfile() reads the profile fields through member_profiles(): exactly the fields it returns besides id, username, avatar and name', () => {
    const fn = schema.match(/CREATE OR REPLACE FUNCTION public\.member_profiles\(p_ids uuid\[\]\)\s*RETURNS TABLE \(([\s\S]*?)\n\)/);
    const outs = [...(fn?.[1] ?? '').matchAll(/^\s+([a-z_0-9]+)\s+[a-z]/gm)].map((m) => m[1])
      .filter((c) => !['id', 'username', 'avatar_url', 'display_name'].includes(c));
    expect(outs.length).toBeGreaterThan(10);
    expect([...MY_PROFILE_FIELDS].sort()).toEqual(outs.sort());
    const table = MY_TABLE_COLUMNS.split(', ');
    for (const c of MY_PROFILE_FIELDS) expect(table, c).not.toContain(c);
    const src = readFileSync(join(ROOT, 'src/lib/my-profile.ts'), 'utf8');
    expect(src).toMatch(/rpc\('member_profiles', \{ p_ids: \[uid\] \}\)/);
  });

  it('every users read in src names real users columns', () => {
    const cols = usersColumns();
    // my-profile.ts reads through its named lists; the parser must see them.
    const mine = usersReads(readFileSync(join(ROOT, 'src/lib/my-profile.ts'), 'utf8'));
    expect(mine.some((r) => r.cols.includes('hide_from_leaderboards')), 'my-profile.ts MY_PUBLIC_COLUMNS read').toBe(true);
    const bad = srcFiles.flatMap((f) => usersReads(readFileSync(f, 'utf8'))
      .flatMap((r) => r.cols
        // alias:column and column::cast forms
        .map((c) => c.split('::')[0].split(':').pop()!.trim())
        .filter((c) => c !== '*' && /^[a-z0-9_]+$/.test(c) && !cols.has(c))
        .map((c) => `${relative(ROOT, f)}: ${c} (${r.raw})`)));
    expect(bad, 'PostgREST answers an unknown column with 400').toEqual([]);
  });
});
