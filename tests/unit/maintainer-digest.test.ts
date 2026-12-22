/**
 * Weekly maintainer digest (audit 3.4): the pure formatter, the parsers that
 * stand between the database / GitHub and the issue body, the PII ratchet,
 * and the open/update/close plan.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cleanPrTitle,
  lastStoredBackup,
  latestRun,
  countRuns,
  digestTitle,
  failedRunsByWorkflow,
  findPii,
  FUNNEL_MIN_COHORT,
  isoWeekLabel,
  isoWeekStart,
  needsYou,
  NO_DATA,
  opsAlertCounts,
  parseDbSection,
  parseGcSection,
  planIssues,
  previousIsoWeekStart,
  parsePlantnetSection,
  plantnetLine,
  renderDigest,
  type DigestInput,
} from '../../scripts/lib/maintainer-digest';
import { collectGitHub, makeGitHub, publish } from '../../scripts/maintainer-digest';

const ROOT = join(__dirname, '../..');

const week = (ws: string, o: number | null, u: number | null, s: number | null, rg: number | null) => ({
  week_start: ws, observations: o, observers: u, new_species: s, research_grade: rg,
});

const FULL: DigestInput = {
  week_start: '2026-12-14',
  weeks: [
    week('2026-12-14', 120, 30, 7, 12),
    week('2026-12-07', 100, 25, 5, 10),
    week('2026-11-30', 80, 20, 4, 9),
    week('2026-11-23', 90, 22, 6, 11),
    week('2026-11-16', 110, 28, 5, 14),
  ],
  ids_by_source_kingdom: [
    { source: 'plantnet', kingdom: 'Plantae', n: 40 },
    { source: 'claude_haiku', kingdom: 'Animalia', n: 12 },
    { source: 'claude_haiku', kingdom: 'Plantae', n: 3 },
    { source: 'human', kingdom: 'unknown', n: 2 },
  ],
  ai_accuracy_week: '2026-12-14',
  ai_accuracy: [{ source: 'plantnet', n: 60, n_exact: 45, exact_rate: 0.75 }],
  reports: { waiting: 4, oldest_waiting_days: 9 },
  funnel: { all: { joined: 40, observed: 30, came_back: 10 }, recent: { joined: 8, observed: 4, came_back: 1 } },
  ops_alerts: { opened: 2, closed: 1, open_now: 1 },
  failed_runs: [{ workflow: 'Nightly Smoke Test', n: 3 }],
  heartbeat: { success: 27, failure: 1, other: 0 },
  schema_drift: { conclusion: 'failure', date: '2026-12-21' },
  backup: '2026-12-20',
  gc: { run_date: '2026-12-20', mode: 'delete', moved: 4, purged: 2, errors: 0 },
  plantnet: {
    measured: { run_date: '2026-12-21', age_days: 1, reason: null, n: 35, unavailable: 0, top1_species: 28, top1_genus: 31, top5_species: 33, no_answer: 1, median_conf_right: 0.82, median_conf_wrong: 0.3 },
    latest: { run_date: '2026-12-21', status: 'measured', reason: null },
  },
  pages_deploys: { success: 5, failure: 0, other: 1 },
  owner_prs: [{ number: 1280, title: 'feat: something', age_days: 3 }],
  claude_prs: [{ number: 1296, title: 'fix(ops): lane work', age_days: 1 }],
  stale_dependabot: [{ number: 1100, title: 'build(deps): bump types/node from 22 to 24', age_days: 30 }],
};

const NONE: DigestInput = {
  week_start: '2026-12-14',
  weeks: null,
  ids_by_source_kingdom: null,
  ai_accuracy_week: null,
  ai_accuracy: null,
  reports: null,
  funnel: null,
  ops_alerts: null,
  failed_runs: null,
  heartbeat: null,
  schema_drift: null, backup: null,
  gc: null,
  plantnet: null,
  pages_deploys: null,
  owner_prs: null,
  claude_prs: null,
  stale_dependabot: null,
};

describe('ISO weeks', () => {
  it('labels and bounds weeks in UTC', () => {
    expect(isoWeekLabel(new Date('2026-12-14T00:00:00Z'))).toBe('2026-W51');
    expect(isoWeekLabel(new Date('2026-12-28T00:00:00Z'))).toBe('2026-W53');
    expect(isoWeekLabel(new Date('2027-01-04T00:00:00Z'))).toBe('2027-W01');
    expect(isoWeekLabel(new Date('2024-12-30T00:00:00Z'))).toBe('2025-W01');
    expect(isoWeekStart(new Date('2026-12-20T23:59:59Z')).toISOString()).toBe('2026-12-14T00:00:00.000Z');
    expect(previousIsoWeekStart(new Date('2026-12-21T10:17:00Z')).toISOString()).toBe('2026-12-14T00:00:00.000Z');
    expect(previousIsoWeekStart(new Date('2026-12-27T23:00:00Z')).toISOString()).toBe('2026-12-14T00:00:00.000Z');
    expect(digestTitle(new Date('2026-12-14T00:00:00Z'))).toBe('Weekly digest 2026-W51');
  });
});

describe('renderDigest', () => {
  it('renders every section from a full fixture', () => {
    const { title, body } = renderDigest(FULL);
    expect(title).toBe('Weekly digest 2026-W51');
    expect(body).toContain('2026-12-14 to 2026-12-20');
    expect(body).toContain('| New observations | 120 | 100 | +20 | 95 |');
    expect(body).toContain('| Active observers | 30 | 25 | +5 | 23.8 |');
    expect(body).toContain('| Source | Animalia | Plantae | unknown | Total |');
    expect(body).toContain('| plantnet | 0 | 40 | 0 | 40 |');
    expect(body).toContain('| claude_haiku | 12 | 3 | 0 | 15 |');
    expect(body).toContain('| plantnet | 60 | 45 | 75% |');
    expect(body).toContain('2 opened, 1 closed this week; 1 open now');
    expect(body).toContain('  - Nightly Smoke Test: 3');
    expect(body).toContain('Ops heartbeat runs: 27 succeeded, 1 failed, 0 other');
    expect(body).toContain('- Schema drift: last report failure, 2026-12-21');
    expect(body).toContain('- Backup: last stored 2026-12-20');
    expect(body).toContain('(2026-12-20, delete): 4 moved to trash, 2 purged, 0 errors');
    expect(body).toContain('GitHub Pages deploys: 5 succeeded, 0 failed, 1 other');
    expect(body).toContain("- Owner's open PRs (1):\n  - #1280 feat: something (3 d)");
    expect(body).toContain('- Claude PRs awaiting review (1):\n  - #1296 fix(ops): lane work (1 d)');
    expect(body).toContain('  - #1100 build(deps): bump types/node from 22 to 24 (30 d)');
    expect(body).toContain('| Created an account | 40 | 8 |');
    expect(body).toContain('| Recorded a first observation | 30 (75%) | 4 (50%) |');
    expect(body).toContain('| Came back and recorded another (a day or more later) | 10 (25%) | 1 (12.5%) |');
    expect(body).toContain('- User reports waiting: 4, oldest 9 d. Review them in the console: https://rastrum.org/en/console/flag-queue/');
    // Public issue, small community: no type, reason or weekly count that could point at someone.
    const line = body.split('\n').find((l) => l.includes('User reports'))!;
    expect(line).not.toMatch(/comment|observation|user |photo|identification|filed|closed|triaged|this week/);
    expect(body).not.toContain(NO_DATA + ' ');
  });

  it('shows "no data", never 0, for every section that could not be read', () => {
    const { body } = renderDigest(NONE);
    for (const label of ['New observations', 'Active observers', 'New species', 'Research grade']) {
      const row = body.split('\n').find((l) => l.startsWith(`| ${label}`))!;
      expect(row.split('|').slice(2, 6).map((c) => c.trim())).toEqual([NO_DATA, NO_DATA, NO_DATA, NO_DATA]);
    }
    expect(body).toContain(`Identifications by source and kingdom: ${NO_DATA}.`);
    expect(body).toContain(`AI accuracy: ${NO_DATA}.`);
    expect(body).toContain(`- ops-alert issues: ${NO_DATA}`);
    expect(body).toContain(`- Failed workflow runs on main: ${NO_DATA}`);
    expect(body).toContain(`- Ops heartbeat runs: ${NO_DATA}`);
    expect(body).toContain(`- Schema drift: ${NO_DATA}`);
    expect(body).toContain(`- Backup: ${NO_DATA}`);
    expect(body).toContain(`- gc-orphan-media, last report: ${NO_DATA}`);
    expect(body).toContain(`- GitHub Pages deploys: ${NO_DATA}`);
    expect(body).toContain(`- Owner's open PRs: ${NO_DATA}`);
    expect(body).toContain(`- Claude PRs awaiting review: ${NO_DATA}`);
    expect(body).toContain(`- User reports: ${NO_DATA}`);
    expect(body).toContain(`| Created an account | ${NO_DATA} | ${NO_DATA} |`);
    expect(body).toContain(`| Recorded a first observation | ${NO_DATA} | ${NO_DATA} |`);
    expect(body).toMatch(/Dependabot PRs older than 14 days: no data/);
    // No digit in the data rows at all: nothing defaulted to 0.
    const data = body.split('\n').filter((l) => /^(\| (?!Metric|---)|- )/.test(l));
    expect(data.filter((l) => /\d/.test(l.replace(/14 days/, '')))).toEqual([]);
  });

  it('does not print what a handful of new accounts did next', () => {
    const digest = (joined: number, observed: number) => renderDigest({
      ...FULL, funnel: { all: { joined: 12, observed: 7, came_back: 4 }, recent: { joined, observed, came_back: 0 } },
    }).body;
    const few = digest(FUNNEL_MIN_COHORT - 1, 1);
    expect(few).toContain('| Created an account | 12 | 4 |');
    expect(few).toContain('| Recorded a first observation | 7 (58.3%) | too few to show |');
    expect(few).toContain('| Came back and recorded another (a day or more later) | 4 (33.3%) | too few to show |');
    expect(digest(FUNNEL_MIN_COHORT, 1)).toContain('| Recorded a first observation | 7 (58.3%) | 1 (20%) |');
    expect(digest(0, 0)).toContain('| Recorded a first observation | 7 (58.3%) | – |');
  });

  it('tells a real zero from no data', () => {
    const zero: DigestInput = {
      ...NONE,
      weeks: FULL.weeks!.map((w) => week(w.week_start, 0, 0, 0, 0)),
      ids_by_source_kingdom: [],
      ai_accuracy: [],
      failed_runs: [],
      owner_prs: [],
      claude_prs: [],
      stale_dependabot: [],
      reports: { waiting: 0, oldest_waiting_days: null },
    };
    const { body } = renderDigest(zero);
    expect(body).toContain('- User reports: none waiting');
    expect(body).toContain('| New observations | 0 | 0 | ±0 | 0 |');
    expect(body).toContain('No identifications this week.');
    expect(body).toContain('AI accuracy: no source has n ≥ 50 yet.');
    expect(body).toContain('- Failed workflow runs on main: none');
    expect(body).toContain("- Owner's open PRs: none");
  });

  it('gives no 4-week average when any of the four weeks is unknown', () => {
    const partial = { ...FULL, weeks: FULL.weeks!.map((w, i) => (i === 3 ? { ...w, observations: null } : w)) };
    expect(renderDigest(partial).body).toContain(`| New observations | 120 | 100 | +20 | ${NO_DATA} |`);
  });

  it('words a dry-run gc report as what would happen, and a delete run as what did', () => {
    const dry = renderDigest({ ...FULL, gc: { ...FULL.gc!, mode: 'dry_run' } }).body;
    expect(dry).toContain('- gc-orphan-media, last report (2026-12-20, dry run): would move 4 to trash, would purge 2, 0 errors');
    expect(dry).not.toMatch(/moved to trash|\d purged/);
    const unknownPurge = renderDigest({ ...FULL, gc: { ...FULL.gc!, mode: 'dry_run', purged: null } }).body;
    expect(unknownPurge).toContain(`would purge ${NO_DATA}`);
    const live = renderDigest(FULL).body;
    expect(live).toContain('- gc-orphan-media, last report (2026-12-20, delete): 4 moved to trash, 2 purged, 0 errors');
    expect(live).not.toContain('would');
  });
});

describe('parsers keep only aggregates', () => {
  const doc = {
    weeks: FULL.weeks,
    ids_by_source_kingdom: [
      { source: 'plantnet', kingdom: 'Plantae', n: 4 },
      { source: 'evil@example.com', kingdom: 'x@y.org', n: 1 },
      { source: '0b6f0c51-2a9e-4b37-9c3c-4b2c1e7d0f11', kingdom: '19.4326,-99.1332', n: 2 },
      { source: 'human', kingdom: null, n: 3 },
    ],
    ai_accuracy_week: '2026-12-14',
    ai_accuracy: [
      { source: 'plantnet', n: 60, n_exact: 30, exact_rate: '0.5000' },
      { source: 'gemini', n: 49, n_exact: 40, exact_rate: 0.8 },
      { source: 'not-a-source', n: 900, n_exact: 1, exact_rate: 0.1 },
    ],
  };

  it('maps unknown sources and kingdoms to fixed labels and drops small samples', () => {
    const s = parseDbSection(doc);
    expect(s.weeks).toHaveLength(5);
    expect(s.ids_by_source_kingdom).toEqual([
      { source: 'plantnet', kingdom: 'Plantae', n: 4 },
      { source: 'other', kingdom: 'unknown', n: 3 },
      { source: 'human', kingdom: 'unknown', n: 3 },
    ]);
    expect(s.ai_accuracy).toEqual([{ source: 'plantnet', n: 60, n_exact: 30, exact_rate: 0.5 }]);
  });

  it('turns malformed documents into no data, not zeros', () => {
    expect(parseDbSection(null).weeks).toBeNull();
    expect(parseDbSection({ weeks: FULL.weeks!.slice(0, 4) }).weeks).toBeNull();
    expect(parseDbSection({ weeks: [...FULL.weeks!.slice(0, 4), { week_start: 'nope' }] }).weeks).toBeNull();
    expect(parseDbSection({ ...doc, ids_by_source_kingdom: [{ source: 'plantnet', kingdom: 'Plantae', n: -1 }] }).ids_by_source_kingdom).toBeNull();
    const w = parseDbSection({ ...doc, weeks: [{ ...FULL.weeks![0], observations: '12a' }, ...FULL.weeks!.slice(1)] }).weeks!;
    expect(w[0].observations).toBeNull();
  });

  it('reads the funnel, and rejects one whose steps do not add up', () => {
    const all = { joined: 12, observed: 7, came_back: 4 };
    const recent = { joined: 2, observed: 1, came_back: 0 };
    expect(parseDbSection({ ...doc, funnel: { all, recent, ids: ['x'] } }).funnel).toEqual({ all, recent });
    expect(parseDbSection(doc).funnel).toBeNull();
    for (const bad of [
      { all: { ...all, observed: 13 }, recent },
      { all: { ...all, came_back: 8 }, recent },
      { all, recent: { ...recent, joined: 13 } },
      { all: { ...all, joined: '12a' }, recent },
      { all },
    ]) expect(parseDbSection({ ...doc, funnel: bad }).funnel).toBeNull();
  });

  it('reads only the waiting total and the oldest age of reports, and rejects malformed ones', () => {
    const reports = { waiting: 3, oldest_waiting_days: 4, open_by_type: [{ target_type: 'user', n: 3 }] };
    expect(parseDbSection({ ...doc, reports }).reports).toEqual({ waiting: 3, oldest_waiting_days: 4 });
    expect(parseDbSection(doc).reports).toBeNull();
    expect(parseDbSection({ ...doc, reports: { ...reports, waiting: -1 } }).reports).toBeNull();
    expect(parseDbSection({ ...doc, reports: { ...reports, oldest_waiting_days: 'old' } }).reports).toBeNull();
    expect(parseDbSection({ ...doc, reports: { waiting: 0, oldest_waiting_days: null } }).reports).toEqual({ waiting: 0, oldest_waiting_days: null });
  });

  it('reads the gc report counts and nothing else', () => {
    expect(parseGcSection({ run_at: '2026-12-20T03:10:00+00:00', mode: 'delete', moved: 4, purged: '2', errors: 0, prefix: 'observations/abc' }))
      .toEqual({ run_date: '2026-12-20', mode: 'delete', moved: 4, purged: 2, errors: 0 });
    expect(parseGcSection({ run_at: 'yesterday' })).toBeNull();
    expect(parseGcSection(null)).toBeNull();
    expect(parseGcSection({ run_at: '2026-12-20T00:00:00Z', mode: 'rm -rf' })!.mode).toBe('unknown');
  });

  it('counts runs and failed runs per workflow', () => {
    expect(countRuns([{ conclusion: 'success' }, { conclusion: 'failure' }, { conclusion: 'timed_out' }, { conclusion: 'cancelled' }]))
      .toEqual({ success: 1, failure: 2, other: 1 });
    expect(failedRunsByWorkflow([
      { name: 'CodeQL', conclusion: 'failure' },
      { name: 'Ops heartbeat', conclusion: 'failure' },
      { name: 'Ops heartbeat', conclusion: 'timed_out' },
      { name: 'Deploy for a@b.co', conclusion: 'failure' },
      { name: 'CodeQL', conclusion: 'success' },
    ])).toEqual([{ workflow: 'Ops heartbeat', n: 2 }, { workflow: 'CodeQL', n: 1 }, { workflow: 'other', n: 1 }]);
  });

  it('takes the newest non-PR schema drift run, or says there is none', () => {
    expect(latestRun([])).toBe('none');
    expect(latestRun([{ event: 'pull_request', status: 'completed', conclusion: 'success', updated_at: '2026-12-21T06:00:00Z' }])).toBe('none');
    expect(latestRun([
      { event: 'schedule', status: 'completed', conclusion: 'success', updated_at: '2026-12-14T08:50:00Z' },
      { event: 'workflow_dispatch', status: 'completed', conclusion: 'failure', updated_at: '2026-12-21T06:00:00Z' },
      { event: 'pull_request', status: 'completed', conclusion: 'success', updated_at: '2026-12-21T07:00:00Z' },
      { event: 'schedule', status: 'in_progress', conclusion: null, updated_at: '2026-12-21T08:00:00Z' },
    ])).toEqual({ conclusion: 'failure', date: '2026-12-21' });
    expect(latestRun([{ event: 'schedule', status: 'completed', conclusion: 'a@b.co', updated_at: '2026-12-21T00:00:00Z' }]))
      .toEqual({ conclusion: 'other', date: '2026-12-21' });
    expect(renderDigest({ ...FULL, schema_drift: 'none' }).body).toContain('- Schema drift: no report yet');
  });

  it('counts a backup only when its `stored` job succeeded, whatever the run says', () => {
    const run = (updated_at: string, conclusion: string | null, name = 'stored') => ({ updated_at, jobs: [{ name: 'backup', conclusion: 'success' }, { name, conclusion }] });
    expect(lastStoredBackup([])).toBe('none');
    // Settings missing, or a rehearsal: the run is green and `stored` skipped.
    expect(lastStoredBackup([run('2026-12-27T05:30:00Z', 'skipped'), run('2026-12-20T05:30:00Z', 'success', 'selftest')])).toBe('none');
    expect(lastStoredBackup([run('2026-12-27T05:30:00Z', 'skipped'), run('2026-12-13T05:30:00Z', 'success'), run('2026-12-20T05:30:00Z', 'success')])).toBe('2026-12-20');
    expect(renderDigest({ ...FULL, backup: 'none' }).body).toContain('- Backup: none stored in the last runs');
  });

  it('counts ops-alert issues opened and closed inside the week only', () => {
    const from = new Date('2026-12-14T00:00:00Z');
    const to = new Date('2026-12-21T00:00:00Z');
    expect(opsAlertCounts([
      { created_at: '2026-12-15T00:00:00Z', closed_at: null },
      { created_at: '2026-12-01T00:00:00Z', closed_at: '2026-12-20T23:59:59Z' },
      { created_at: '2026-12-21T00:00:00Z', closed_at: null },
      { created_at: '2026-12-16T00:00:00Z', pull_request: {} },
    ], [{}, {}, { pull_request: {} }], from, to)).toEqual({ opened: 1, closed: 1, open_now: 2 });
  });

  it('splits open PRs into the owner\'s, Claude branches and stale Dependabot ones without printing logins', () => {
    const now = new Date('2026-12-21T10:00:00Z');
    const r = needsYou([
      { number: 5, title: 'Mine', created_at: '2026-12-20T10:00:00Z', user: { login: 'OwnerName' }, head: { ref: 'feature/x', repo: { full_name: 'OwnerName/rastrum' } } },
      { number: 6, title: 'Bump x', created_at: '2026-12-01T10:00:00Z', user: { login: 'dependabot[bot]' }, head: { ref: 'dependabot/npm/x' } },
      { number: 7, title: 'Bump y', created_at: '2026-12-10T10:00:00Z', user: { login: 'dependabot[bot]' } },
      { number: 8, title: 'Fork named claude/', created_at: '2026-11-01T10:00:00Z', user: { login: 'other' }, head: { ref: 'claude/theirs', repo: { full_name: 'other/rastrum' } } },
      { number: 13, title: 'Bot lane PR', created_at: '2026-12-17T10:00:00Z', user: { login: 'claude[bot]' }, head: { ref: 'claude/wave3-l3-z', repo: { full_name: 'ownername/rastrum' } } },
      { number: 9, title: 'Leaks mail a@b.co', created_at: '2026-12-19T10:00:00Z', user: { login: 'ownername' } },
      { number: 10, title: 'Lane PR', created_at: '2026-12-18T10:00:00Z', user: { login: 'ownername' }, head: { ref: 'claude/wave3-l1-x', repo: { full_name: 'OwnerName/rastrum' } } },
      { number: 11, title: 'Lane PR 2', created_at: '2026-12-21T09:00:00Z', user: { login: 'ownername' }, head: { ref: 'claude/wave3-l2-y', repo: { full_name: 'OwnerName/rastrum' } } },
      { number: 12, title: 'Not a lane', created_at: '2026-12-21T09:00:00Z', user: { login: 'ownername' }, head: { ref: 'claudette/x', repo: { full_name: 'OwnerName/rastrum' } } },
    ], 'OwnerName/rastrum', now);
    expect(r.owner_prs).toEqual([
      { number: 9, title: '', age_days: 2 },
      { number: 5, title: 'Mine', age_days: 1 },
      { number: 12, title: 'Not a lane', age_days: 0 },
    ]);
    expect(r.claude_prs).toEqual([
      { number: 13, title: 'Bot lane PR', age_days: 4 },
      { number: 10, title: 'Lane PR', age_days: 3 },
      { number: 11, title: 'Lane PR 2', age_days: 0 },
    ]);
    expect(r.stale_dependabot).toEqual([{ number: 6, title: 'Bump x', age_days: 20 }]);
    const body = renderDigest({ ...FULL, ...r }).body;
    expect(body).not.toMatch(/ownername|claude\/wave3|dependabot\[bot\]/i);
  });

  it('cleans PR titles to one plain line', () => {
    expect(cleanPrTitle('Bump @types/node\nfrom 22 to 24')).toBe('Bump types/node from 22 to 24');
    expect(cleanPrTitle('x'.repeat(300))).toHaveLength(120);
    expect(cleanPrTitle('see 0b6f0c51-2a9e-4b37-9c3c-4b2c1e7d0f11')).toBeNull();
    expect(cleanPrTitle(42)).toBeNull();
  });
});

describe('PII ratchet', () => {
  it('detects emails, uuids, coordinates and mentions', () => {
    expect(findPii('mail me: someone@example.org')).toEqual(['email']);
    expect(findPii('obs 0b6f0c51-2a9e-4b37-9c3c-4b2c1e7d0f11')).toEqual(['uuid']);
    expect(findPii('at 19.43261, -99.13321')).toEqual(['coordinate']);
    expect(findPii('thanks @someone')).toEqual(['mention']);
    expect(findPii('75% of 1,234 observations, 23.8 average')).toEqual([]);
  });

  it('the rendered body stays clean even when every input string is hostile', () => {
    const hostile = [
      'leak a@b.co',
      '0b6f0c51-2a9e-4b37-9c3c-4b2c1e7d0f11',
      '19.4326123,-99.1332456',
      'cc @owner',
    ];
    for (const h of hostile) {
      const db = parseDbSection({
        weeks: FULL.weeks,
        ids_by_source_kingdom: [{ source: h, kingdom: h, n: 1 }],
        ai_accuracy_week: h,
        ai_accuracy: [{ source: h, n: 60, n_exact: 1, exact_rate: 0.1 }],
      });
      const prs = needsYou([{ number: 1, title: h, created_at: '2026-12-01T00:00:00Z', user: { login: 'o' } }], 'o/r', new Date('2026-12-21T00:00:00Z'));
      const input: DigestInput = {
        ...FULL,
        ...db,
        failed_runs: failedRunsByWorkflow([{ name: h, conclusion: 'failure' }]),
        gc: parseGcSection({ run_at: h, mode: h, moved: h, purged: h, errors: h }),
        owner_prs: prs.owner_prs,
      };
      const { title, body } = renderDigest(input);
      expect(findPii(`${title}\n${body}`)).toEqual([]);
      expect(body).not.toContain(h);
    }
  });

  it('the full and empty fixtures pass the check the publisher runs', () => {
    for (const f of [FULL, NONE]) {
      const { title, body } = renderDigest(f);
      expect(findPii(`${title}\n${body}`)).toEqual([]);
    }
  });
});

describe('planIssues', () => {
  it('creates this week\'s issue and closes older digests', () => {
    expect(planIssues([
      { number: 10, title: 'Weekly digest 2026-W50' },
      { number: 11, title: 'Something else' },
    ], 'Weekly digest 2026-W51')).toEqual({ update: null, create: true, close: [10] });
  });

  it('updates an existing issue for the same week (re-run) and closes duplicates', () => {
    expect(planIssues([
      { number: 13, title: 'Weekly digest 2026-W51' },
      { number: 12, title: 'Weekly digest 2026-W51' },
      { number: 10, title: 'Weekly digest 2026-W50' },
    ], 'Weekly digest 2026-W51')).toEqual({ update: 12, create: false, close: [10, 13] });
  });
});

describe('publish', () => {
  type Call = { method: string; path: string; body?: unknown };
  function fakeGitHub(open: Array<{ number: number; title: string; pull_request?: unknown }>) {
    const calls: Call[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      const u = new URL(url);
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path: u.pathname + u.search, body });
      if (method === 'GET') return new Response(JSON.stringify(open), { status: 200 });
      if (method === 'POST' && u.pathname.endsWith('/issues')) return new Response(JSON.stringify({ number: 99 }), { status: 201 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;
    return { gh: makeGitHub('o/r', 't', fetchImpl), calls };
  }

  it('opens the new week, labels it, and closes last week with a pointer', async () => {
    const { gh, calls } = fakeGitHub([{ number: 10, title: 'Weekly digest 2026-W50' }, { number: 20, title: 'x', pull_request: {} }]);
    const log = await publish(gh, 'Weekly digest 2026-W51', 'body');
    expect(log).toEqual(['opened #99', 'closed #10']);
    expect(calls[0].path).toContain('/repos/o/r/issues?labels=weekly-digest&state=open');
    expect(calls[1]).toEqual({ method: 'POST', path: '/repos/o/r/issues', body: { title: 'Weekly digest 2026-W51', body: 'body', labels: ['weekly-digest'] } });
    expect(calls[2]).toEqual({ method: 'POST', path: '/repos/o/r/issues/10/comments', body: { body: 'Superseded by #99.' } });
    expect(calls[3]).toEqual({ method: 'PATCH', path: '/repos/o/r/issues/10', body: { state: 'closed', state_reason: 'completed' } });
  });

  it('updates in place on a re-run of the same week', async () => {
    const { gh, calls } = fakeGitHub([{ number: 12, title: 'Weekly digest 2026-W51' }]);
    expect(await publish(gh, 'Weekly digest 2026-W51', 'new body')).toEqual(['updated #12']);
    expect(calls.slice(1)).toEqual([{ method: 'PATCH', path: '/repos/o/r/issues/12', body: { body: 'new body' } }]);
  });

  it('fails loudly instead of guessing when GitHub refuses', async () => {
    const gh = makeGitHub('o/r', 't', (async () => new Response('nope', { status: 403 })) as unknown as typeof fetch);
    await expect(publish(gh, 'Weekly digest 2026-W51', 'b')).rejects.toThrow(/answered 403/);
  });
});

describe('collectGitHub', () => {
  it('counts failed and timed-out runs, and marks only the sections that failed', async () => {
    const paths: string[] = [];
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      paths.push(u.pathname + u.search);
      const st = u.searchParams.get('status');
      if (u.pathname === '/repos/o/r/actions/runs') {
        const runs = st === 'failure'
          ? [{ name: 'CodeQL', conclusion: 'failure' }]
          : st === 'timed_out' ? [{ name: 'Nightly Smoke Test', conclusion: 'timed_out' }] : [];
        return new Response(JSON.stringify({ workflow_runs: runs }), { status: 200 });
      }
      if (u.pathname.endsWith('/pulls')) return new Response('down', { status: 502 });
      if (u.pathname.endsWith('/actions/workflows/backup.yml/runs')) return new Response(JSON.stringify({ workflow_runs: [{ id: 7, updated_at: '2026-12-20T05:40:00Z' }] }), { status: 200 });
      if (u.pathname.endsWith('/actions/runs/7/jobs')) return new Response(JSON.stringify({ jobs: [{ name: 'stored', conclusion: 'success' }] }), { status: 200 });
      if (u.pathname.includes('/actions/workflows/')) return new Response(JSON.stringify({ workflow_runs: [{ conclusion: 'success' }] }), { status: 200 });
      return new Response('[]', { status: 200 });
    }) as unknown as typeof fetch;
    const failed: string[] = [];
    const g = await collectGitHub(makeGitHub('o/r', 't', fetchImpl), new Date('2026-12-14T00:00:00Z'), new Date('2026-12-21T00:00:00Z'), new Date('2026-12-21T10:00:00Z'), failed);
    expect(g.failedRuns).toEqual([{ workflow: 'CodeQL', n: 1 }, { workflow: 'Nightly Smoke Test', n: 1 }]);
    expect(paths.some((p) => p.includes('status=timed_out') && p.includes('created=2026-12-14T00:00:00Z..2026-12-20T23:59:59Z'))).toBe(true);
    expect(g.heartbeat).toEqual({ success: 1, failure: 0, other: 0 });
    expect(g.alerts).toEqual({ opened: 0, closed: 0, open_now: 0 });
    expect(g.backup).toBe('2026-12-20');
    expect(g.prs).toBeNull();
    expect(failed).toEqual(['open PRs']);
  });
});

describe('maintainer-digest.yml', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/maintainer-digest.yml'), 'utf8');
  const alert = readFileSync(join(ROOT, '.github/workflows/ops-alert.yml'), 'utf8');

  it('is watched by ops-alert under its exact name', () => {
    expect(wf).toMatch(/^name: Weekly maintainer digest$/m);
    expect(alert).toMatch(/^ {6}- Weekly maintainer digest$/m);
  });

  it('never prints the database output and asks for no new secrets', () => {
    expect(wf).not.toMatch(/\b(cat|head|tail|jq)\b[^\n]*mdigest-(db|gc)\.json/);
    expect(wf).not.toMatch(/tee\b/);
    const secrets = [...wf.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]);
    expect([...new Set(secrets)].sort()).toEqual(['GITHUB_TOKEN', 'SUPABASE_DB_URL']);
  });

  it('has the label it files under', () => {
    expect(readFileSync(join(ROOT, '.github/labels.yml'), 'utf8')).toMatch(/^- name: weekly-digest$/m);
  });
});

describe('maintainer digest: PlantNet benchmark line', () => {
  const measured = { run_date: '2026-12-21', age_days: 1, reason: null, n: 35, unavailable: 0, top1_species: 28, top1_genus: 31, top5_species: 33, no_answer: 1, median_conf_right: 0.82, median_conf_wrong: 0.3 };

  it('gives the counts and the age of the latest measured run', () => {
    expect(plantnetLine({ measured, latest: { run_date: '2026-12-21', status: 'measured', reason: null } })).toBe(
      '- PlantNet benchmark (labelled plant photos, 2026-12-21, 1 d ago): top-1 species 28/35, genus 31/35, top-5 33/35, no answer 1; median confidence right 0.82 / wrong 0.30',
    );
    expect(renderDigest(FULL).body).toContain('- PlantNet benchmark (labelled plant photos, 2026-12-21, 1 d ago)');
  });

  it('says plainly when nothing was measured for 3 weeks or more, whatever the reason', () => {
    const old = { ...measured, run_date: '2026-11-23', age_days: 29 };
    expect(plantnetLine({ measured: old, latest: { run_date: '2026-12-21', status: 'skipped', reason: 'quota_low' } })).toBe(
      '- PlantNet benchmark: no run in the last 4 weeks (last measured 2026-11-23); latest run 2026-12-21: skipped (quota_low)',
    );
    // A disabled workflow leaves no newer row at all.
    expect(plantnetLine({ measured: { ...measured, age_days: 21 }, latest: { run_date: measured.run_date, status: 'measured', reason: null } }))
      .toMatch(/^- PlantNet benchmark: no run in the last 3 weeks/);
    expect(plantnetLine({ measured: { ...measured, age_days: 20 }, latest: null })).toMatch(/20 d ago/);
  });

  it('tells no run yet, a failure and unreadable data apart', () => {
    expect(plantnetLine({ measured: null, latest: null })).toBe('- PlantNet benchmark: no measured run yet');
    expect(plantnetLine({ measured: null, latest: { run_date: '2026-12-28', status: 'skipped', reason: 'no_key' } }))
      .toBe('- PlantNet benchmark: no measured run yet; latest run 2026-12-28: skipped (no_key)');
    expect(plantnetLine({ measured: null, latest: { run_date: '2026-12-21', status: 'failed', reason: 'plantnet_key_rejected' } }))
      .toBe('- PlantNet benchmark: no measured run yet; latest run 2026-12-21: failed (plantnet_key_rejected)');
    expect(plantnetLine({ measured: { ...measured, unavailable: 6, reason: 'photos_unavailable' }, latest: null }))
      .toContain('; 6 photos unavailable; failed: photos_unavailable');
    expect(plantnetLine(null)).toBe('- PlantNet benchmark: no data');
    expect(renderDigest(NONE).body).toContain('- PlantNet benchmark: no data');
  });

  it('parses only clean documents', () => {
    expect(parsePlantnetSection({ measured: null, latest: null })).toEqual({ measured: null, latest: null });
    expect(parsePlantnetSection({})).toBeNull();
    expect(parsePlantnetSection({ measured: { ...measured, top1_species: 99 }, latest: null })).toBeNull();
    expect(parsePlantnetSection({ measured: null, latest: { run_date: '2026-12-21', status: 'measured', reason: '<b>x</b>' } }))
      .toEqual({ measured: null, latest: { run_date: '2026-12-21', status: 'measured', reason: null } });
  });
});
