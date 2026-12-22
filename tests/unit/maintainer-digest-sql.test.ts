/**
 * The maintainer-digest SQL (scripts/sql/maintainer-digest{,-gc}.sql) run
 * against a throwaway Postgres cluster with stand-in tables holding only
 * the columns the queries read (skipped where no Postgres binaries are
 * installed; GitHub's ubuntu runners have them). The column names are the
 * real schema's; db-validate applies the schema, and the queries were also
 * run against it by hand.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDbSection, parseGcSection, parsePlantnetSection, plantnetLine, renderDigest, findPii } from '../../scripts/lib/maintainer-digest';

const ROOT = join(__dirname, '../..');
const MAIN = join(ROOT, 'scripts/sql/maintainer-digest.sql');
const GC = join(ROOT, 'scripts/sql/maintainer-digest-gc.sql');
const PLANTNET = join(ROOT, 'scripts/sql/maintainer-digest-plantnet.sql');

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

describe.skipIf(!available)('maintainer-digest SQL', () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'md-pg-'));
    if (asPostgres) {
      const pw = execFileSync('id', ['-u', 'postgres'], { encoding: 'utf8' }).trim();
      const gid = execFileSync('id', ['-g', 'postgres'], { encoding: 'utf8' }).trim();
      chownSync(dir, Number(pw), Number(gid));
    }
    timed('initdb', () => server('initdb', ['-N', '--no-instructions', '-D', join(dir, 'data'), '-U', 'postgres', '-A', 'trust']));
    timed('pg_ctl start', () =>
      server('pg_ctl', [
        '-D', join(dir, 'data'), '-l', join(dir, 'server.log'),
        '-o', `-k ${dir} -p ${PORT} -c listen_addresses='' -c fsync=off -c synchronous_commit=off -c full_page_writes=off -c TimeZone=America/Mexico_City`,
        '-w', '-t', '50', 'start',
      ]),
    );
    // The server runs in a non-UTC zone on purpose: week bounds must be UTC.
    timed('fixtures', () => psql(['-c', `
      CREATE TABLE public.users (id text PRIMARY KEY, joined_at timestamptz NOT NULL);
      INSERT INTO public.users VALUES
        ('u1','2026-10-01T10:00Z'),            -- observed in W49 and W51: came back
        ('u2','2026-11-23T00:00:00Z'),         -- first moment of the 28 days; o3 only (o5 is after the week, o4 not synced)
        ('u3','2026-11-22T23:59:59Z'),         -- one second before the 28 days; observed in W47 and W51
        ('u4','2026-10-30T10:00Z'),            -- two observations 23 h 59 min apart, on two UTC dates: did not come back
        ('u5','2026-12-20T23:59:59Z'),         -- joined, nothing recorded
        ('u6','2026-10-30T10:00Z'),            -- two observations exactly 24 h apart: came back
        ('u7','2026-12-21T00:00:00Z');         -- joined after the week
      CREATE TABLE public.taxa (id text PRIMARY KEY, taxon_rank text NOT NULL, kingdom text);
      CREATE TABLE public.observations (id text PRIMARY KEY, observer_id text NOT NULL, sync_status text NOT NULL,
        created_at timestamptz NOT NULL, primary_taxon_id text);
      CREATE TABLE public.identifications (observation_id text, taxon_id text, source text NOT NULL,
        is_primary boolean NOT NULL DEFAULT false, is_research_grade boolean DEFAULT false, created_at timestamptz NOT NULL);
      CREATE TABLE public.ai_accuracy_public (iso_week date, source text, n integer, n_exact integer, exact_rate numeric(5,4));
      CREATE TABLE public.reports (id text PRIMARY KEY, reporter_id text, target_type text NOT NULL, target_id text NOT NULL,
        reason text NOT NULL, note text, status text NOT NULL, created_at timestamptz NOT NULL);
      CREATE TABLE public.admin_audit (id serial PRIMARY KEY, actor_id text NOT NULL, op text NOT NULL, target_type text,
        target_id text, reason text NOT NULL, created_at timestamptz NOT NULL);
      INSERT INTO public.reports VALUES
        ('r1','u9','comment','c1','harassment','private words','open',  '2026-12-15T10:00Z'),  -- filed in W51
        ('r2','u9','comment','c2','spam',NULL,'open',                    '2026-12-02T10:00Z'),  -- oldest waiting
        ('r3','u8','user','u1','other',NULL,'triaged',                   '2026-12-16T10:00Z'),  -- filed in W51
        ('r4','u8','observation','o1','spam',NULL,'resolved',            '2026-12-10T10:00Z'),
        ('r5','u8','observation','o2','spam',NULL,'dismissed',           '2026-12-21T00:00Z'),  -- W52
        ('r6','u8','photo','m1','copyright',NULL,'resolved',             '2026-11-20T10:00Z');  -- closed: not waiting, however old
      INSERT INTO public.admin_audit (actor_id, op, target_type, target_id, reason, created_at) VALUES
        ('m1','report_resolved','report','r4','handled','2026-12-15T09:00Z'),
        ('m1','report_dismissed','report','r5','not a problem','2026-12-21T01:00Z'),
        ('m1','report_triaged','report','r3','looking','2026-12-16T11:00Z');
      CREATE TABLE public.gc_orphan_media_log (run_at timestamptz NOT NULL, prefix text NOT NULL, deleted int NOT NULL,
        errors int NOT NULL, notes text);
      INSERT INTO public.taxa VALUES ('oak','species','Plantae'), ('puma','species','Animalia'), ('quercus','genus','Plantae'), ('fern','species',NULL);
      INSERT INTO public.observations VALUES
        ('o1','u1','synced','2026-12-01T10:00Z','oak'),          -- oak first seen in W49
        ('o2','u1','synced','2026-12-15T10:00Z','oak'),          -- W51, oak not new
        ('o3','u2','synced','2026-12-20T23:59:59Z','puma'),      -- W51 (last second, UTC), puma new
        ('o4','u2','pending','2026-12-16T10:00Z','fern'),        -- not synced: ignored everywhere
        ('o5','u2','synced','2026-12-21T00:00:00Z','fern'),      -- W52: outside the week
        ('o6','u3','synced','2026-12-14T00:00:00Z','quercus'),   -- W51 (first second), genus: not a species
        ('o7','u3','synced','2026-11-17T08:00Z',NULL),            -- W47
        -- before the five weeks: only the funnel reads these
        ('o8','u4','synced','2026-11-01T10:00Z',NULL),
        ('o9','u4','synced','2026-11-02T09:59Z',NULL),
        ('o10','u6','synced','2026-11-01T10:00Z',NULL),
        ('o11','u6','synced','2026-11-02T10:00Z',NULL);
      INSERT INTO public.identifications VALUES
        ('o2','oak','plantnet',true,true,'2026-12-15T10:00Z'),
        ('o3','puma','claude_haiku',true,false,'2026-12-20T12:00Z'),
        ('o3','puma','human',false,false,'2026-12-20T13:00Z'),
        ('o6','quercus','plantnet',true,true,'2026-12-14T01:00Z'),
        ('o1','oak','plantnet',true,true,'2026-12-01T10:00Z'),
        ('o5',NULL,'onnx_offline',true,false,'2026-12-21T00:00:01Z');
      INSERT INTO public.ai_accuracy_public VALUES
        ('2026-12-07','plantnet',55,40,0.7273), ('2026-12-14','plantnet',60,45,0.75), ('2026-12-14','claude_haiku',50,30,0.6);
      INSERT INTO public.gc_orphan_media_log VALUES
        ('2026-12-13T03:00Z','all',9,0,'{"mode":"delete","trash":{"purged":1}}'),
        ('2026-12-20T03:00Z','all',4,1,'{"mode":"delete","trash":{"purged":2},"orphans":{"observations/":{"deleted":4}}}'),
        ('2026-12-21T03:00Z','observations/',99,0,'not json');
      CREATE TABLE public.plantnet_benchmark_runs (run_at timestamptz NOT NULL, status text NOT NULL, reason text,
        n int, unavailable int, top1_species int, top1_genus int, top5_species int, no_answer int,
        median_conf_right numeric(4,3), median_conf_wrong numeric(4,3));
      INSERT INTO public.plantnet_benchmark_runs VALUES
        (now() - interval '10 days', 'measured', NULL, 30, 0, 20, 25, 27, 1, 0.81, 0.33),
        (now() - interval '3 days 1 hour', 'measured', NULL, 34, 1, 24, 28, 30, 2, 0.8, 0.31),
        (now() - interval '1 day', 'skipped', 'quota_low', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
    `]));
  }, STARTUP_TIMEOUT_MS);

  afterAll(() => {
    if (!dir) return;
    try { server('pg_ctl', ['-D', join(dir, 'data'), '-m', 'immediate', 'stop']); } catch { /* already down */ }
    rmSync(dir, { recursive: true, force: true });
    if (timings.length) process.stderr.write(`maintainer-digest SQL: ${timings.join(', ')}\n`);
  });

  const run = () => JSON.parse(psql(['-v', 'week_start=2026-12-14', '-f', MAIN]));

  it('counts the week in UTC and the four weeks before it', () => {
    const doc = run();
    expect(doc.weeks.map((w: { week_start: string }) => w.week_start)).toEqual(['2026-12-14', '2026-12-07', '2026-11-30', '2026-11-23', '2026-11-16']);
    expect(doc.weeks[0]).toEqual({ week_start: '2026-12-14', observations: 3, observers: 3, new_species: 1, research_grade: 2 });
    expect(doc.weeks[2]).toEqual({ week_start: '2026-11-30', observations: 1, observers: 1, new_species: 1, research_grade: 1 });
    expect(doc.weeks[4]).toEqual({ week_start: '2026-11-16', observations: 1, observers: 1, new_species: 0, research_grade: 0 });
  });

  it('groups the week\'s identifications by source and kingdom', () => {
    const ids = run().ids_by_source_kingdom.sort((a: { source: string; kingdom: string }, b: { source: string; kingdom: string }) =>
      (a.source + a.kingdom).localeCompare(b.source + b.kingdom));
    expect(ids).toEqual([
      { source: 'claude_haiku', kingdom: 'Animalia', n: 1 },
      { source: 'human', kingdom: 'Animalia', n: 1 },
      { source: 'plantnet', kingdom: 'Plantae', n: 2 },
    ]);
  });

  it('reads only the latest ai_accuracy_public week', () => {
    const doc = run();
    expect(doc.ai_accuracy_week).toBe('2026-12-14');
    expect(doc.ai_accuracy).toHaveLength(2);
  });

  it('counts the reports that wait for a moderator', () => {
    const r = run().reports;
    expect(Object.keys(r).sort()).toEqual(['oldest_waiting_days', 'waiting']);
    expect(r.waiting).toBe(3);
    // Age of the oldest waiting report (2026-12-02T10:00Z), computed by the server at run time.
    const expected = Math.floor((Date.now() - Date.parse('2026-12-02T10:00Z')) / 86_400_000);
    expect(Math.abs(r.oldest_waiting_days - expected)).toBeLessThanOrEqual(1);
    expect(JSON.stringify(r)).not.toMatch(/private words|harassment|u9|c1|r1/);
  });

  it('counts sign-up, first observation and coming back as of the end of the week', () => {
    expect(run().funnel).toEqual({
      all: { joined: 6, observed: 5, came_back: 3 },
      recent: { joined: 2, observed: 1, came_back: 0 },
    });
    // Four weeks earlier: nothing that happened later is counted.
    const earlier = JSON.parse(psql(['-v', 'week_start=2026-11-16', '-f', MAIN]));
    expect(earlier.funnel).toEqual({
      all: { joined: 4, observed: 3, came_back: 1 },
      recent: { joined: 3, observed: 3, came_back: 1 },
    });
  });

  it('returns only counts from the latest full gc report', () => {
    const gc = JSON.parse(psql(['-f', GC]));
    expect(Object.keys(gc).sort()).toEqual(['errors', 'mode', 'moved', 'purged', 'run_at']);
    expect(parseGcSection(gc)).toEqual({ run_date: '2026-12-20', mode: 'delete', moved: 4, purged: 2, errors: 1 });
  });

  it('reads the latest measured PlantNet benchmark with its age, and a newer skip', () => {
    const b = parsePlantnetSection(JSON.parse(psql(['-f', PLANTNET])));
    expect(b?.measured).toMatchObject({ age_days: 3, n: 34, unavailable: 1, top1_species: 24, top1_genus: 28, top5_species: 30, no_answer: 2, median_conf_right: 0.8 });
    expect(b?.latest).toMatchObject({ status: 'skipped', reason: 'quota_low' });
    expect(plantnetLine(b)).toMatch(/^- PlantNet benchmark \(labelled plant photos, \d{4}-\d{2}-\d{2}, 3 d ago\): top-1 species 24\/34, genus 28\/34, top-5 30\/34, no answer 2; median confidence right 0\.80 \/ wrong 0\.31; 1 photos unavailable; latest run \d{4}-\d{2}-\d{2}: skipped \(quota_low\)$/);
  });

  it('feeds a clean digest end to end', () => {
    const db = parseDbSection(run());
    expect(db.weeks).not.toBeNull();
    const { body } = renderDigest({
      week_start: '2026-12-14', ...db, ops_alerts: null, failed_runs: null, heartbeat: null, schema_drift: null, backup: null,
      gc: null, plantnet: null, pages_deploys: null, owner_prs: null, claude_prs: null, stale_dependabot: null,
    });
    expect(body).toContain('| New observations | 3 | 0 | +3 | 0.5 |');
    expect(body).toContain('| Created an account | 6 | 2 |');
    expect(findPii(body)).toEqual([]);
  });

  it('prints nothing that is not a count', () => {
    const out = psql(['-v', 'week_start=2026-12-14', '-f', MAIN]);
    for (const id of ['o1', 'o2', 'o3', 'u1', 'u2', 'oak', 'puma']) expect(out).not.toContain(`"${id}"`);
  });
});
