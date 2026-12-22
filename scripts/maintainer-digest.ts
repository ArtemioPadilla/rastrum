#!/usr/bin/env tsx
/**
 * Weekly maintainer digest (audit 3.4). Opens or updates ONE issue
 * "Weekly digest <ISO week>" labelled weekly-digest for the last complete
 * ISO week, and closes the previous weeks' digests. Run by
 * .github/workflows/maintainer-digest.yml.
 *
 *   tsx scripts/maintainer-digest.ts --db <json file> --gc <json file> [--plantnet <json file>] [--dry-run]
 *
 * --db / --gc / --plantnet are the outputs of scripts/sql/maintainer-digest{,-gc,-plantnet}.sql; a
 * missing or unreadable file renders "no data". Env: GH_TOKEN, REPO
 * (owner/name). With --dry-run the body is written to stdout instead.
 *
 * Exit code 1 when any section could not be read (the digest is still
 * published, and ops-alert opens an issue for the failed run), or when the
 * body fails the PII check (nothing is published). Logs print issue
 * numbers and section names only.
 */
import { readFileSync } from 'node:fs';
import {
  countRuns,
  DIGEST_LABEL,
  EMPTY_DB,
  failedRunsByWorkflow,
  findPii,
  lastStoredBackup,
  latestRun,
  needsYou,
  opsAlertCounts,
  parseDbSection,
  parseGcSection,
  parsePlantnetSection,
  planIssues,
  previousIsoWeekStart,
  renderDigest,
  type DigestInput,
  type OpenIssue,
} from './lib/maintainer-digest';

const DAY_MS = 86_400_000;
const MAX_PAGES = 10;
/** Backup runs looked at for the last stored copy (weekly, so two months). */
const BACKUP_RUNS = 8;

function arg(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

function readJson(path: string | null): unknown {
  if (!path) return null;
  try {
    const text = readFileSync(path, 'utf8').trim();
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export function makeGitHub(repo: string, token: string, fetchImpl: typeof fetch = fetch) {
  const base = 'https://api.github.com';
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'rastrum-maintainer-digest',
  };
  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`GitHub ${method} ${path.split('?')[0]} answered ${res.status}`);
    return res.status === 204 ? null : res.json();
  }
  /** Every page of a list endpoint (array, or an object holding the array under `key`). */
  async function list(path: string, key?: string): Promise<Array<Record<string, unknown>>> {
    const out: Array<Record<string, unknown>> = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const raw = await call('GET', `${path}${sep}per_page=100&page=${page}`);
      const items = (key ? (raw as Record<string, unknown> | null)?.[key] : raw) as unknown;
      if (!Array.isArray(items)) throw new Error(`GitHub ${path.split('?')[0]} returned no list`);
      out.push(...(items as Array<Record<string, unknown>>));
      if (items.length < 100) return out;
    }
    throw new Error(`GitHub ${path.split('?')[0]} has more than ${MAX_PAGES} pages`);
  }
  return { call, list, repo };
}

type GitHub = ReturnType<typeof makeGitHub>;

/** Returns the value, or null after logging which section failed (never the error body). */
async function section<T>(name: string, failed: string[], fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    failed.push(name);
    console.warn(`maintainer-digest: ${name} could not be read (${e instanceof Error ? e.message : 'error'})`);
    return null;
  }
}

export async function collectGitHub(gh: GitHub, from: Date, to: Date, now: Date, failed: string[]) {
  const r = `/repos/${gh.repo}`;
  const created = `${from.toISOString().slice(0, 19)}Z..${new Date(to.getTime() - 1000).toISOString().slice(0, 19)}Z`;

  const [alerts, failedRuns, heartbeat, deploys, prs, drift, backup] = await Promise.all([
    section('ops-alert issues', failed, async () =>
      opsAlertCounts(
        await gh.list(`${r}/issues?labels=ops-alert&state=all&since=${from.toISOString()}`),
        await gh.list(`${r}/issues?labels=ops-alert&state=open`),
        from,
        to,
      )),
    // The status filter matches one conclusion, so timed-out runs need their own query.
    section('failed workflow runs', failed, async () =>
      failedRunsByWorkflow((await Promise.all(['failure', 'timed_out'].map((st) =>
        gh.list(`${r}/actions/runs?branch=main&status=${st}&created=${created}`, 'workflow_runs')))).flat())),
    section('ops heartbeat runs', failed, async () =>
      countRuns(await gh.list(`${r}/actions/workflows/ops-heartbeat.yml/runs?branch=main&status=completed&created=${created}`, 'workflow_runs'))),
    section('Pages deploys', failed, async () =>
      countRuns(await gh.list(`${r}/actions/workflows/deploy.yml/runs?branch=main&status=completed&created=${created}`, 'workflow_runs'))),
    section('open PRs', failed, async () => needsYou(await gh.list(`${r}/pulls?state=open`), gh.repo, now)),
    section('schema drift report', failed, async () =>
      latestRun(await gh.list(`${r}/actions/workflows/schema-drift-report.yml/runs?branch=main&status=completed`, 'workflow_runs'))),
    section('backup', failed, async () => {
      const page = (await gh.call('GET', `${r}/actions/workflows/backup.yml/runs?branch=main&status=completed&per_page=${BACKUP_RUNS}`)) as { workflow_runs?: Array<Record<string, unknown>> } | null;
      if (!Array.isArray(page?.workflow_runs)) throw new Error('GitHub returned no backup runs list');
      return lastStoredBackup(await Promise.all(page.workflow_runs.map(async (run) => ({
        updated_at: run.updated_at,
        jobs: await gh.list(`${r}/actions/runs/${Number(run.id)}/jobs`, 'jobs'),
      }))));
    }),
  ]);
  return { alerts, failedRuns, heartbeat, deploys, prs, drift, backup };
}

export async function publish(gh: GitHub, title: string, body: string): Promise<string[]> {
  const r = `/repos/${gh.repo}`;
  const open = (await gh.list(`${r}/issues?labels=${DIGEST_LABEL}&state=open`))
    .filter((i) => !i.pull_request && typeof i.number === 'number' && typeof i.title === 'string')
    .map((i): OpenIssue => ({ number: i.number as number, title: i.title as string }));
  const plan = planIssues(open, title);
  const log: string[] = [];
  let current: number;
  if (plan.update !== null) {
    await gh.call('PATCH', `${r}/issues/${plan.update}`, { body });
    current = plan.update;
    log.push(`updated #${current}`);
  } else {
    const made = (await gh.call('POST', `${r}/issues`, { title, body, labels: [DIGEST_LABEL] })) as { number?: unknown };
    current = typeof made?.number === 'number' ? made.number : NaN;
    log.push(`opened #${current}`);
  }
  for (const n of plan.close) {
    await gh.call('POST', `${r}/issues/${n}/comments`, { body: `Superseded by #${current}.` });
    await gh.call('PATCH', `${r}/issues/${n}`, { state: 'closed', state_reason: 'completed' });
    log.push(`closed #${n}`);
  }
  return log;
}

async function main(): Promise<number> {
  const dryRun = process.argv.includes('--dry-run');
  const repo = process.env.REPO ?? '';
  const token = process.env.GH_TOKEN ?? '';
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) || !token) {
    console.error('maintainer-digest: REPO=owner/name and GH_TOKEN are required');
    return 1;
  }

  const now = new Date();
  const from = previousIsoWeekStart(now);
  const to = new Date(from.getTime() + 7 * DAY_MS);
  const weekStart = from.toISOString().slice(0, 10);
  const failed: string[] = [];

  // A document for another week (a stale file) counts as unreadable.
  const parsed = parseDbSection(readJson(arg('--db')));
  const db = parsed.weeks !== null && parsed.weeks[0]?.week_start === weekStart ? parsed : EMPTY_DB;
  if (db.weeks === null || db.ids_by_source_kingdom === null || db.ai_accuracy === null || db.reports === null || db.funnel === null) failed.push('database');

  // The gc report is optional: no file or no row is "no data", not a failure.
  const gc = parseGcSection(readJson(arg('--gc')));
  // Also optional: the line then says "no data".
  const plantnet = parsePlantnetSection(readJson(arg('--plantnet')));

  const gh = makeGitHub(repo, token);
  const g = await collectGitHub(gh, from, to, now, failed);

  const input: DigestInput = {
    week_start: weekStart,
    weeks: db.weeks,
    ids_by_source_kingdom: db.ids_by_source_kingdom,
    ai_accuracy_week: db.ai_accuracy_week,
    ai_accuracy: db.ai_accuracy,
    reports: db.reports,
    funnel: db.funnel,
    ops_alerts: g.alerts,
    failed_runs: g.failedRuns,
    heartbeat: g.heartbeat,
    schema_drift: g.drift,
    backup: g.backup,
    gc,
    plantnet,
    pages_deploys: g.deploys,
    owner_prs: g.prs?.owner_prs ?? null,
    claude_prs: g.prs?.claude_prs ?? null,
    stale_dependabot: g.prs?.stale_dependabot ?? null,
  };
  const { title, body } = renderDigest(input);

  const pii = findPii(`${title}\n${body}`);
  if (pii.length > 0) {
    console.error(`maintainer-digest: refusing to publish, the body matched: ${pii.join(', ')}`);
    return 1;
  }

  if (dryRun) {
    process.stdout.write(`${title}\n\n${body}\n`);
  } else {
    for (const line of await publish(gh, title, body)) console.warn(`maintainer-digest: ${line}`);
  }
  if (failed.length > 0) {
    console.error(`maintainer-digest: published with "no data" for: ${failed.join('; ')}`);
    return 1;
  }
  return 0;
}

if (process.argv[1] && /maintainer-digest\.ts$/.test(process.argv[1])) {
  main().then((code) => process.exit(code), () => {
    console.error('maintainer-digest: unexpected failure');
    process.exit(1);
  });
}
