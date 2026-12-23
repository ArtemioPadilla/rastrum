/**
 * Blanket grants near the top of supabase-schema.sql give anon SELECT and
 * authenticated SELECT/INSERT/UPDATE/DELETE on every table. db-apply runs the
 * file statement by statement, so each object stays that open until its own
 * narrowing further down: for the whole apply, or until the next good one if
 * an apply stops part-way. Where RLS admits the rows, the narrowing is the
 * only gate, so it must also happen right after the blanket grants.
 *
 * 1. The early lists in the "OTHER COLUMN-GATED OBJECTS" block equal the
 *    grants restated further down.
 * 2. Ratchet: every later REVOKE that narrows a blanket anon/authenticated
 *    table privilege is either narrowed early too or listed in RLS_GATED
 *    with the reason RLS alone already prevents harm.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
const sql = schema.replace(/--[^\n]*/g, '');

const BLANKET = sql.indexOf('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES    IN SCHEMA public TO authenticated;');
const EARLY_START = sql.indexOf('DO $narrow_column_gated$');
const EARLY_END = sql.indexOf('$narrow_column_gated$;', EARLY_START);
const USERS_EARLY_START = sql.indexOf('DO $narrow_users_select_anon$');
const USERS_EARLY_END = sql.indexOf('$narrow_users_select$;');
const early = sql.slice(EARLY_START, EARLY_END);

function earlyArray(name: string): string[] {
  const m = early.match(new RegExp(`${name} CONSTANT text\\[\\] := ARRAY\\[([^\\]]*)\\]`));
  if (!m) throw new Error(`early block has no ${name}`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

/** Column lists of `GRANT <priv> (cols) ON public.<tbl> TO ...<role>...` after the early block. */
function lateColumnGrants(priv: string, tbl: string, role: string): string[][] {
  const late = sql.slice(EARLY_END);
  const re = new RegExp(`GRANT\\s+${priv}\\s*\\(([^)]*)\\)\\s*ON\\s+public\\.${tbl}\\s+TO\\s+([^;]*);`, 'g');
  return [...late.matchAll(re)]
    .filter((m) => m[2].split(',').map((r) => r.trim()).includes(role))
    .map((m) => m[1].split(',').map((c) => c.trim()).filter(Boolean));
}

const union = (lists: string[][]) => [...new Set(lists.flat())];
const sorted = (xs: string[]) => [...xs].sort();

describe('early narrowing lists equal the late grants', () => {
  it('the blocks exist, right after the blanket grants and the users block', () => {
    expect(BLANKET).toBeGreaterThan(0);
    expect(USERS_EARLY_START).toBeGreaterThan(BLANKET);
    expect(EARLY_START).toBeGreaterThan(USERS_EARLY_END);
    // Nothing but the two users blocks sits between the blanket grants and this one.
    expect(sql.slice(USERS_EARLY_END, EARLY_START)).not.toMatch(/CREATE|ALTER TABLE|INSERT INTO/);
  });

  it('observations SELECT (anon and authenticated)', () => {
    for (const role of ['anon', 'authenticated']) {
      const late = lateColumnGrants('SELECT', 'observations', role);
      expect(late).toHaveLength(1);
      expect(sorted(earlyArray('v_obs_select'))).toEqual(sorted(late[0]));
    }
    expect(earlyArray('v_obs_select')).not.toContain('location');
  });

  it('users UPDATE (authenticated): the union of every column grant', () => {
    const late = lateColumnGrants('UPDATE', 'users', 'authenticated');
    expect(late.length).toBeGreaterThan(1);
    expect(sorted(earlyArray('v_users_update'))).toEqual(sorted(union(late)));
  });

  // Trust, reputation and server-maintained counters: never writable by a
  // signed-in user, early or late.
  const USERS_GUARDED = [
    'id', 'is_expert', 'credentialed_researcher', 'credentialed_at', 'credentialed_by',
    'karma_total', 'karma_updated_at', 'vote_count', 'grace_until',
    'observation_count', 'species_count', 'obs_count_7d', 'obs_count_30d',
    'follower_count', 'following_count', 'last_observation_at', 'last_active_at',
    'stats_json', 'stats_cached_at', 'centroid_geog', 'joined_at', 'created_at', 'updated_at',
  ];

  it('no authenticated UPDATE grant on users includes a guarded column', () => {
    const lists = [earlyArray('v_users_update'), ...lateColumnGrants('UPDATE', 'users', 'authenticated')];
    for (const list of lists) {
      expect(list.filter((c) => USERS_GUARDED.includes(c))).toEqual([]);
    }
    // ...nor a table-level UPDATE on users to authenticated anywhere after the blanket grants.
    expect(sql.slice(BLANKET + 1)).not.toMatch(
      /GRANT\s+[^;(]*\bUPDATE\b[^;(]*\s+ON\s+(?:TABLE\s+)?public\.users\s+TO\s+[^;]*\bauthenticated\b/);
  });

  it('the early block prints nothing (no row data or ids)', () => {
    expect(early).not.toMatch(/\bRAISE\b|\bNOTICE\b|\bSELECT\b[^;]*\bFROM\s+public\.(?!pg_)/i);
  });

  it('media_files SELECT: every column but the photo GPS position', () => {
    for (const role of ['anon', 'authenticated']) {
      expect(sorted(earlyArray('v_media_select')))
        .toEqual(sorted(union(lateColumnGrants('SELECT', 'media_files', role))));
    }
    expect(earlyArray('v_media_select')).not.toContain('gps_lat');
    expect(earlyArray('v_media_select')).not.toContain('gps_lng');
  });

  it('sponsorships SELECT and sponsor_pools UPDATE', () => {
    for (const role of ['anon', 'authenticated']) {
      expect(sorted(earlyArray('v_sponsorships_select')))
        .toEqual(sorted(union(lateColumnGrants('SELECT', 'sponsorships', role))));
    }
    expect(sorted(earlyArray('v_sponsor_pools_update')))
      .toEqual(sorted(union(lateColumnGrants('UPDATE', 'sponsor_pools', 'authenticated'))));
    expect(sorted(earlyArray('v_sponsor_pools_insert')))
      .toEqual(sorted(union(lateColumnGrants('INSERT', 'sponsor_pools', 'authenticated'))));
    for (const serverOnly of ['status', 'used', 'created_at', 'updated_at', 'deleted_at']) {
      expect(earlyArray('v_sponsor_pools_insert')).not.toContain(serverOnly);
    }
  });

  it('expert_applications INSERT: what the form sends, never the review', () => {
    expect(sorted(earlyArray('v_expert_applications_insert')))
      .toEqual(sorted(union(lateColumnGrants('INSERT', 'expert_applications', 'authenticated'))));
    for (const reviewOnly of ['id', 'status', 'reviewer_id', 'reviewer_note', 'reviewed_at', 'created_at']) {
      expect(earlyArray('v_expert_applications_insert')).not.toContain(reviewOnly);
    }
  });

  it('objects without RLS: early revokes exactly the privilege the late block revokes', () => {
    const lateRevokes = (priv: string) => [...sql.slice(EARLY_END).matchAll(new RegExp(
      `REVOKE\\s+${priv}\\s+ON\\s+public\\.([a-z0-9_]+)\\s+FROM\\s+[^;]*\\b(?:anon|authenticated)\\b[^;]*;`, 'g'))]
      .map((m) => m[1]);
    const lateSelect = lateRevokes('SELECT');
    const lateAll = lateRevokes('ALL');
    expect(earlyArray('v_no_client_select').length).toBeGreaterThan(0);
    for (const obj of earlyArray('v_no_client_select')) {
      expect(lateSelect).toContain(obj);
      // A wider early revoke would drop privileges the late block keeps.
      expect(lateAll).not.toContain(obj);
    }
    for (const obj of earlyArray('v_no_client_all')) expect(lateAll).toContain(obj);
  });
});

// Late narrowings where RLS already prevents harm during the window.
const RLS_GATED: Record<string, string> = {
  environment_enrichment_attempts: 'RLS on with no client policy: every client read and write is denied',
  job_heartbeats: 'RLS on with no client policy: every client read and write is denied',
  pool_donation_awards: 'RLS on with no client policy: every client read and write is denied',
  account_deletion_queue: 'RLS on with no client policy: every client read and write is denied',
  ai_accuracy_weekly: 'RLS on with no client policy: every client read and write is denied',
  probable_taxa_cache: 'only writes are narrowed, and RLS has no write policy',
  ai_accuracy: 'security_invoker view over RLS-protected tables',
  ai_accuracy_public: 'public read is intended: revoked then SELECT re-granted to anon/authenticated',
  community_observers_with_centroid: 'security_invoker view; centroid_geog is gated early by the users block',
  moderator_trust_scores: 'security_invoker view over role-gated tables',
  nom059_species: 'public read is intended (an official list): revoked then SELECT re-granted; RLS has no write policy',
  nom059_sources: 'public read is intended (the dates of official lists): revoked then SELECT re-granted; RLS has no write policy',
  nom059_unhide_candidates: 'security_invoker view; revoked from anon and authenticated, SELECT granted to service_role only',
  taxon_traits_curated: 'RLS on with no client policy: every client read and write is denied',
  plantnet_benchmark_runs: 'RLS on with no client policy: every client read and write is denied',
  observation_location_backfill: 'RLS on with no client policy: every client read and write is denied',
  location_default_backfill_run: 'RLS on with no client policy: every client read and write is denied',
  user_location_prefs: 'RLS lets each signed-in person read and write only their own row; anon has no policy',
};

describe('ratchet: late narrowings of the blanket grants are covered early', () => {
  const earlyObjects = new Set([
    'observations', 'users', 'sponsorships', 'sponsor_pools', 'media_files', 'expert_applications', 'karma_leaderboard_30d',
    ...earlyArray('v_no_client_select'), ...earlyArray('v_no_client_all'),
  ]);

  const lateNarrowings = [...sql.slice(EARLY_END).matchAll(
    /REVOKE\s+([^;]*?)\s+ON\s+(?:TABLE\s+)?public\.([a-z0-9_]+)\s+FROM\s+([^;]*);/g)]
    .filter((m) => /\b(SELECT|INSERT|UPDATE|DELETE|ALL)\b/.test(m[1]) && !/\(/.test(m[1]))
    .filter((m) => /\b(anon|authenticated)\b/.test(m[3]))
    .map((m) => m[2]);

  it('finds the known late narrowings (sanity)', () => {
    expect(lateNarrowings).toEqual(expect.arrayContaining(['observations', 'users', 'sponsorships']));
  });

  it('the leaderboard is narrowed with the users columns, to the same list as where it is defined', () => {
    const grant = /REVOKE SELECT ON public\.karma_leaderboard_30d FROM anon;(?:\s|--[^\n]*\n)*GRANT SELECT \(([^)]*)\)\s+ON public\.karma_leaderboard_30d TO anon;/;
    const first = sql.slice(USERS_EARLY_START, USERS_EARLY_END).match(grant)?.[1];
    expect(first).toBeTruthy();
    expect(sql.slice(EARLY_END).match(grant)?.[1]).toBe(first);
    expect(first).not.toContain('display_name');
  });

  it('every one is narrowed early or listed with a reason', () => {
    const uncovered = [...new Set(lateNarrowings)].filter((t) => !earlyObjects.has(t) && !(t in RLS_GATED));
    expect(uncovered, 'narrow it in the early block, or add it to RLS_GATED with the reason RLS suffices').toEqual([]);
  });

  it('nothing after the early block re-grants a narrowed privilege at table level', () => {
    const narrowed: Array<[string, string[], string[]]> = [
      ['observations', ['SELECT'], ['anon', 'authenticated']],
      ['users', ['UPDATE'], ['authenticated']],
      ['sponsorships', ['SELECT'], ['anon', 'authenticated']],
      ['sponsor_pools', ['UPDATE', 'INSERT'], ['authenticated']],
      ['media_files', ['SELECT'], ['anon', 'authenticated']],
      ['karma_leaderboard_30d', ['SELECT'], ['anon']],
      ...earlyArray('v_no_client_select').map((o): [string, string[], string[]] =>
        [o, ['SELECT'], ['anon', 'authenticated']]),
      ...earlyArray('v_no_client_all').map((o): [string, string[], string[]] =>
        [o, ['SELECT', 'INSERT', 'UPDATE', 'DELETE'], ['anon', 'authenticated']]),
    ];
    const late = sql.slice(EARLY_END);
    const reopened: string[] = [];
    for (const m of late.matchAll(/GRANT\s+([^;(]*?)\s+ON\s+(?:TABLE\s+)?public\.([a-z0-9_]+)\s+TO\s+([^;]*);/g)) {
      const privs = m[1].split(',').map((p) => p.trim().toUpperCase());
      const roles = m[3].split(',').map((r) => r.trim());
      for (const [obj, ps, rs] of narrowed) {
        if (m[2] !== obj) continue;
        if (!ps.some((p) => privs.includes(p) || privs.includes('ALL'))) continue;
        if (!rs.some((r) => roles.includes(r))) continue;
        reopened.push(m[0].replace(/\s+/g, ' '));
      }
    }
    expect(reopened, 'grant columns, or a privilege the early block leaves alone').toEqual([]);
  });

  it('every RLS_GATED entry is still narrowed late', () => {
    for (const t of Object.keys(RLS_GATED)) expect(lateNarrowings, t).toContain(t);
  });
});
