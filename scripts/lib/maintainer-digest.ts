// Weekly maintainer digest (audit 3.4): one GitHub issue per ISO week,
// labelled weekly-digest. Pure parsing, rendering and issue planning; the
// I/O lives in scripts/maintainer-digest.ts.
//
// Rules: aggregates only, the same kind of data /metrics/ publishes. Never
// an email, a user name, a coordinate or an id. A number that could not be
// read is null and renders "no data", never 0. The rendered body is checked
// by findPii() before it is published, and the publisher refuses to post a
// body that fails it.

import {
  cleanCount,
  cleanIsoDate,
  cleanRate,
  knownSource,
  publishableAccuracy,
  type AiAccuracyRow,
} from './public-metrics';

export const NO_DATA = 'no data';
export const DIGEST_LABEL = 'weekly-digest';
export const DEPENDABOT_STALE_DAYS = 14;
const DAY_MS = 86_400_000;

// ── Weeks ────────────────────────────────────────────────────────────────

/** Monday 00:00 UTC of the ISO week that contains `d`. */
export function isoWeekStart(d: Date): Date {
  const day = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const isoDow = new Date(day).getUTCDay() || 7;
  return new Date(day - (isoDow - 1) * DAY_MS);
}

/** Monday of the last complete ISO week before `now`. */
export function previousIsoWeekStart(now: Date): Date {
  return new Date(isoWeekStart(now).getTime() - 7 * DAY_MS);
}

/** ISO 8601 week label, e.g. 2026-W51. */
export function isoWeekLabel(weekStart: Date): string {
  const thursday = new Date(isoWeekStart(weekStart).getTime() + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / DAY_MS / 7) + 1;
  return `${year}-W${String(week).padStart(2, '0')}`;
}

export function digestTitle(weekStart: Date): string {
  return `Weekly digest ${isoWeekLabel(weekStart)}`;
}

const TITLE_RE = /^Weekly digest \d{4}-W\d{2}$/;

// ── Input shapes ─────────────────────────────────────────────────────────

export interface WeekActivity {
  week_start: string;
  observations: number | null;
  observers: number | null;
  new_species: number | null;
  research_grade: number | null;
}

export interface SourceKingdomCount {
  source: string;
  kingdom: string;
  n: number;
}

export interface GcReport {
  run_date: string;
  mode: 'delete' | 'dry_run' | 'unknown';
  moved: number | null;
  purged: number | null;
  errors: number | null;
}

/** The PlantNet benchmark (scripts/sql/maintainer-digest-plantnet.sql). */
export interface PlantnetBench {
  measured: {
    run_date: string;
    age_days: number;
    reason: string | null;
    n: number;
    unavailable: number | null;
    top1_species: number;
    top1_genus: number;
    top5_species: number;
    no_answer: number;
    median_conf_right: number | null;
    median_conf_wrong: number | null;
  } | null;
  latest: { run_date: string; status: 'measured' | 'skipped' | 'failed'; reason: string | null } | null;
}

/** Without a measured run for this many days, the line says the benchmark stopped. */
export const PLANTNET_STALE_DAYS = 21;

export interface RunCounts {
  success: number;
  failure: number;
  other: number;
}

export interface LatestRun {
  conclusion: string;
  date: string;
}

export interface PrRef {
  number: number;
  title: string;
  age_days: number;
}

/**
 * User reports waiting for a moderator (open or triaged). Only the total and
 * the age of the oldest: the digest is a public issue and the community is
 * small, so a target type or a weekly count could point at the reported
 * person.
 */
export interface ReportsSummary {
  waiting: number;
  /** Age in days of the oldest waiting report; null when none waits. */
  oldest_waiting_days: number | null;
}

/** How many accounts reached each step, as of the end of the digest week. */
export interface FunnelCounts {
  joined: number;
  /** Recorded at least one observation. */
  observed: number;
  /** Recorded another at least 24 hours after the first. */
  came_back: number;
}

export interface Funnel {
  all: FunnelCounts;
  /** Accounts created in the four weeks up to the end of the digest week. */
  recent: FunnelCounts;
}

/**
 * The digest is a public issue: with fewer new accounts than this, what they
 * did next could point at one person, so only how many joined is printed.
 */
export const FUNNEL_MIN_COHORT = 5;

/** Where moderators work through reports (the moderator flag queue). */
export const REPORTS_CONSOLE_URL = 'https://rastrum.org/en/console/flag-queue/';

export interface DigestInput {
  week_start: string;
  /** Index 0 is the digest week, 1..4 the four weeks before it. Null when the database could not be read. */
  weeks: WeekActivity[] | null;
  ids_by_source_kingdom: SourceKingdomCount[] | null;
  ai_accuracy_week: string | null;
  ai_accuracy: AiAccuracyRow[] | null;
  reports: ReportsSummary | null;
  funnel: Funnel | null;
  ops_alerts: { opened: number; closed: number; open_now: number } | null;
  failed_runs: Array<{ workflow: string; n: number }> | null;
  heartbeat: RunCounts | null;
  /** Latest non-PR run of the schema drift report; 'none' when it never ran. */
  schema_drift: LatestRun | 'none' | null;
  /** Date of the last backup that reached the bucket; 'none' when no recent run stored one. */
  backup: string | 'none' | null;
  gc: GcReport | null;
  plantnet: PlantnetBench | null;
  pages_deploys: RunCounts | null;
  owner_prs: PrRef[] | null;
  /** The owner's PRs opened from a claude/ branch (lane work awaiting review). */
  claude_prs: PrRef[] | null;
  stale_dependabot: PrRef[] | null;
}

// ── Parsing the database JSON (scripts/sql/maintainer-digest*.sql) ───────────

const KINGDOM_RE = /^[A-Z][a-z]{2,20}$/;

/** A kingdom name from a fixed shape (Plantae, Animalia, …), else 'unknown'. */
export function cleanKingdom(v: unknown): string {
  return typeof v === 'string' && KINGDOM_RE.test(v) ? v : 'unknown';
}

/** Identifier source: the /metrics/ allowlist plus 'human', else 'other'. */
export function cleanSource(v: unknown): string {
  if (v === 'human') return 'human';
  return knownSource(v) ?? 'other';
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export interface DbSection {
  weeks: WeekActivity[] | null;
  ids_by_source_kingdom: SourceKingdomCount[] | null;
  ai_accuracy_week: string | null;
  ai_accuracy: AiAccuracyRow[] | null;
  reports: ReportsSummary | null;
  funnel: Funnel | null;
}

export const EMPTY_DB: DbSection = { weeks: null, ids_by_source_kingdom: null, ai_accuracy_week: null, ai_accuracy: null, reports: null, funnel: null };

/** The reports document (total waiting and oldest age), or null when malformed. */
export function parseReports(raw: unknown): ReportsSummary | null {
  if (!isObj(raw)) return null;
  const waiting = cleanCount(raw.waiting);
  if (waiting === null) return null;
  const oldest = raw.oldest_waiting_days === null ? null : cleanCount(raw.oldest_waiting_days);
  if (oldest === null && raw.oldest_waiting_days !== null) return null;
  return { waiting, oldest_waiting_days: oldest };
}

function parseFunnelCounts(raw: unknown): FunnelCounts | null {
  if (!isObj(raw)) return null;
  const joined = cleanCount(raw.joined);
  const observed = cleanCount(raw.observed);
  const cameBack = cleanCount(raw.came_back);
  if (joined === null || observed === null || cameBack === null) return null;
  // Each step is part of the one before it.
  return observed <= joined && cameBack <= observed ? { joined, observed, came_back: cameBack } : null;
}

/** The funnel document, or null when malformed. */
export function parseFunnel(raw: unknown): Funnel | null {
  if (!isObj(raw)) return null;
  const all = parseFunnelCounts(raw.all);
  const recent = parseFunnelCounts(raw.recent);
  return all !== null && recent !== null && recent.joined <= all.joined ? { all, recent } : null;
}

/** Parses the activity/AI JSON document. Anything malformed becomes null. */
export function parseDbSection(raw: unknown): DbSection {
  if (!isObj(raw)) return EMPTY_DB;
  const reports = parseReports(raw.reports);
  const funnel = parseFunnel(raw.funnel);

  let weeks: WeekActivity[] | null = null;
  if (Array.isArray(raw.weeks) && raw.weeks.length === 5) {
    const parsed = raw.weeks.map((w): WeekActivity | null => {
      if (!isObj(w)) return null;
      const ws = cleanIsoDate(w.week_start);
      if (ws === null) return null;
      return {
        week_start: ws,
        observations: cleanCount(w.observations),
        observers: cleanCount(w.observers),
        new_species: cleanCount(w.new_species),
        research_grade: cleanCount(w.research_grade),
      };
    });
    weeks = parsed.every((w): w is WeekActivity => w !== null) ? parsed : null;
  }

  let ids: SourceKingdomCount[] | null = null;
  if (Array.isArray(raw.ids_by_source_kingdom)) {
    const merged = new Map<string, SourceKingdomCount>();
    let ok = true;
    for (const r of raw.ids_by_source_kingdom) {
      const n = isObj(r) ? cleanCount(r.n) : null;
      if (!isObj(r) || n === null) { ok = false; break; }
      const source = cleanSource(r.source);
      const kingdom = cleanKingdom(r.kingdom);
      const k = `${source}\u0000${kingdom}`;
      const prev = merged.get(k);
      merged.set(k, { source, kingdom, n: (prev?.n ?? 0) + n });
    }
    ids = ok ? [...merged.values()] : null;
  }

  let accWeek: string | null = null;
  let acc: AiAccuracyRow[] | null = null;
  if (Array.isArray(raw.ai_accuracy)) {
    accWeek = cleanIsoDate(raw.ai_accuracy_week);
    const rows: AiAccuracyRow[] = [];
    for (const r of raw.ai_accuracy) {
      if (!isObj(r)) continue;
      const source = knownSource(r.source);
      const n = cleanCount(r.n);
      const nExact = cleanCount(r.n_exact);
      if (source === null || n === null || nExact === null) continue;
      rows.push({ source, n, n_exact: nExact, exact_rate: cleanRate(r.exact_rate) });
    }
    acc = publishableAccuracy(rows);
  }

  return { weeks, ids_by_source_kingdom: ids, ai_accuracy_week: accWeek, ai_accuracy: acc, reports, funnel };
}

/** Parses the gc-orphan-media JSON document (latest log row), or null. */
export function parseGcSection(raw: unknown): GcReport | null {
  if (!isObj(raw)) return null;
  const date = typeof raw.run_at === 'string' ? cleanIsoDate(raw.run_at.slice(0, 10)) : null;
  if (date === null) return null;
  const mode = raw.mode === 'delete' || raw.mode === 'dry_run' ? raw.mode : 'unknown';
  return { run_date: date, mode, moved: cleanCount(raw.moved), purged: cleanCount(raw.purged), errors: cleanCount(raw.errors) };
}

const REASON_RE = /^[a-z0-9_]{1,40}$/;
const cleanReason = (v: unknown): string | null => (typeof v === 'string' && REASON_RE.test(v) ? v : null);

/** Parses the PlantNet benchmark document, or null when it is malformed (a missing run is not). */
export function parsePlantnetSection(raw: unknown): PlantnetBench | null {
  if (!isObj(raw) || !('measured' in raw) || !('latest' in raw)) return null;
  let measured: PlantnetBench['measured'] = null;
  if (raw.measured !== null) {
    const m = raw.measured;
    if (!isObj(m)) return null;
    const date = cleanIsoDate(m.run_date);
    const age = cleanCount(m.age_days);
    const n = cleanCount(m.n);
    const t1 = cleanCount(m.top1_species), g1 = cleanCount(m.top1_genus), t5 = cleanCount(m.top5_species), na = cleanCount(m.no_answer);
    if (date === null || age === null || n === null || t1 === null || g1 === null || t5 === null || na === null) return null;
    if (t1 > n || g1 > n || t5 > n || na > n) return null;
    measured = {
      run_date: date, age_days: age, reason: cleanReason(m.reason), n, unavailable: cleanCount(m.unavailable),
      top1_species: t1, top1_genus: g1, top5_species: t5, no_answer: na,
      median_conf_right: cleanRate(m.median_conf_right), median_conf_wrong: cleanRate(m.median_conf_wrong),
    };
  }
  let latest: PlantnetBench['latest'] = null;
  if (raw.latest !== null) {
    const l = raw.latest;
    if (!isObj(l)) return null;
    const date = cleanIsoDate(l.run_date);
    const status = l.status === 'measured' || l.status === 'skipped' || l.status === 'failed' ? l.status : null;
    if (date === null || status === null) return null;
    latest = { run_date: date, status, reason: cleanReason(l.reason) };
  }
  return { measured, latest };
}

/** The digest line for the PlantNet benchmark: its age, and a plain "no run" when it stopped. */
export function plantnetLine(b: PlantnetBench | null): string {
  if (b === null) return `- PlantNet benchmark: ${NO_DATA}`;
  const m = b.measured;
  const l = b.latest;
  const newer = l !== null && (m === null || l.run_date > m.run_date) && l.status !== 'measured'
    ? `; latest run ${l.run_date}: ${l.status}${l.reason ? ` (${l.reason})` : ''}`
    : '';
  if (m === null) return `- PlantNet benchmark: no measured run yet${newer}`;
  if (m.age_days >= PLANTNET_STALE_DAYS) {
    return `- PlantNet benchmark: no run in the last ${Math.floor(m.age_days / 7)} weeks (last measured ${m.run_date})${newer}`;
  }
  const conf = (v: number | null) => (v === null ? 'none' : v.toFixed(2));
  const extra = [
    m.unavailable ? `${fmtInt(m.unavailable)} photos unavailable` : '',
    m.reason ? `failed: ${m.reason}` : '',
  ].filter(Boolean).join('; ');
  return `- PlantNet benchmark (labelled plant photos, ${m.run_date}, ${fmtInt(m.age_days)} d ago): `
    + `top-1 species ${m.top1_species}/${m.n}, genus ${m.top1_genus}/${m.n}, top-5 ${m.top5_species}/${m.n}, `
    + `no answer ${m.no_answer}; median confidence right ${conf(m.median_conf_right)} / wrong ${conf(m.median_conf_wrong)}`
    + (extra ? `; ${extra}` : '') + newer;
}

// ── GitHub data ──────────────────────────────────────────────────────────

const WORKFLOW_NAME_RE = /^[A-Za-z0-9 ()._\-–:/]{1,80}$/;

export function cleanWorkflowName(v: unknown): string {
  return typeof v === 'string' && WORKFLOW_NAME_RE.test(v) && findPii(v).length === 0 ? v : 'other';
}

/** A PR title safe to print: one line, ≤ 120 chars, no PII. Else null (the number alone is shown). */
export function cleanPrTitle(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  // Check the raw title before stripping anything: removing '@' first would
  // turn an email into an innocent-looking word. '@' itself is then dropped
  // so a scoped package (@types/node) cannot ping a user.
  if (findPii(v).some((k) => k !== 'mention')) return null;
  const t = v.replace(/[\r\n\t]+/g, ' ').replace(/[`<>|\\[\]]/g, '').replace(/@/g, '').trim().slice(0, 120);
  return t.length > 0 && findPii(t).length === 0 ? t : null;
}

const CONCLUSIONS = ['success', 'failure', 'timed_out', 'cancelled', 'skipped', 'neutral', 'action_required', 'stale', 'startup_failure'];

/**
 * The newest completed run that was not triggered by a pull request
 * (scheduled or dispatched: the ones that read production), or 'none'.
 */
export function latestRun(runs: Array<{ event?: unknown; status?: unknown; conclusion?: unknown; updated_at?: unknown }>): LatestRun | 'none' {
  const done = runs
    .filter((r) => r.event !== 'pull_request' && r.status === 'completed' && typeof r.updated_at === 'string')
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
  const r = done[0];
  if (!r) return 'none';
  const date = cleanIsoDate(String(r.updated_at).slice(0, 10)) ?? NO_DATA;
  const conclusion = typeof r.conclusion === 'string' && CONCLUSIONS.includes(r.conclusion) ? r.conclusion : 'other';
  return { conclusion, date };
}

/**
 * Date of the newest backup run whose `stored` job succeeded. A run can end
 * green without storing anything (settings missing, a rehearsal), so the
 * run's own conclusion is not looked at.
 */
export function lastStoredBackup(runs: Array<{ updated_at?: unknown; jobs: Array<{ name?: unknown; conclusion?: unknown }> }>): string | 'none' {
  const dates = runs
    .filter((r) => r.jobs.some((j) => j.name === 'stored' && j.conclusion === 'success'))
    .map((r) => cleanIsoDate(String(r.updated_at).slice(0, 10)))
    .filter((d): d is string => d !== null)
    .sort();
  return dates.at(-1) ?? 'none';
}

export function countRuns(runs: Array<{ conclusion?: unknown }>): RunCounts {
  const c: RunCounts = { success: 0, failure: 0, other: 0 };
  for (const r of runs) {
    if (r.conclusion === 'success') c.success++;
    else if (r.conclusion === 'failure' || r.conclusion === 'timed_out') c.failure++;
    else c.other++;
  }
  return c;
}

export function failedRunsByWorkflow(runs: Array<{ name?: unknown; conclusion?: unknown }>): Array<{ workflow: string; n: number }> {
  const m = new Map<string, number>();
  for (const r of runs) {
    if (r.conclusion !== 'failure' && r.conclusion !== 'timed_out') continue;
    const name = cleanWorkflowName(r.name);
    m.set(name, (m.get(name) ?? 0) + 1);
  }
  return [...m.entries()]
    .map(([workflow, n]) => ({ workflow, n }))
    .sort((a, b) => b.n - a.n || a.workflow.localeCompare(b.workflow));
}

/**
 * ops-alert issue counts. `touched` is every issue updated since `from`
 * (which includes all opened or closed in the week); `open` is every open
 * one, however old.
 */
export function opsAlertCounts(
  touched: Array<{ created_at?: unknown; closed_at?: unknown; pull_request?: unknown }>,
  open: Array<{ pull_request?: unknown }>,
  from: Date,
  to: Date,
): { opened: number; closed: number; open_now: number } {
  const inWeek = (v: unknown) => {
    if (typeof v !== 'string') return false;
    const t = Date.parse(v);
    return Number.isFinite(t) && t >= from.getTime() && t < to.getTime();
  };
  const issues = touched.filter((i) => !i.pull_request);
  return {
    opened: issues.filter((i) => inWeek(i.created_at)).length,
    closed: issues.filter((i) => inWeek(i.closed_at)).length,
    open_now: open.filter((i) => !i.pull_request).length,
  };
}

function ageDays(createdAt: unknown, now: Date): number | null {
  if (typeof createdAt !== 'string') return null;
  const t = Date.parse(createdAt);
  return Number.isFinite(t) ? Math.floor((now.getTime() - t) / DAY_MS) : null;
}

interface RawPr {
  number?: unknown;
  title?: unknown;
  created_at?: unknown;
  draft?: unknown;
  user?: { login?: unknown } | null;
  head?: { ref?: unknown; repo?: { full_name?: unknown } | null } | null;
}

export const CLAUDE_BRANCH_PREFIX = 'claude/';

/**
 * Splits open PRs into agent work awaiting review (a claude/ branch of
 * this repository, whoever opened it; a fork's branch name proves
 * nothing), the owner's other PRs, and stale Dependabot ones. Logins and
 * branch names are compared, never printed.
 */
export function needsYou(
  prs: RawPr[],
  repo: string,
  now: Date,
): { owner_prs: PrRef[]; claude_prs: PrRef[]; stale_dependabot: PrRef[] } {
  const owner = repo.split('/')[0].toLowerCase();
  const ownerPrs: PrRef[] = [];
  const claudePrs: PrRef[] = [];
  const stale: PrRef[] = [];
  for (const p of prs) {
    if (typeof p.number !== 'number' || !Number.isSafeInteger(p.number) || p.number <= 0) continue;
    const age = ageDays(p.created_at, now);
    if (age === null) continue;
    const login = typeof p.user?.login === 'string' ? p.user.login.toLowerCase() : '';
    const headRef = typeof p.head?.ref === 'string' ? p.head.ref : '';
    const headRepo = typeof p.head?.repo?.full_name === 'string' ? p.head.repo.full_name.toLowerCase() : '';
    const ref: PrRef = { number: p.number, title: cleanPrTitle(p.title) ?? '', age_days: age };
    if (headRef.startsWith(CLAUDE_BRANCH_PREFIX) && headRepo === repo.toLowerCase()) claudePrs.push(ref);
    else if (login === owner) ownerPrs.push(ref);
    else if (login === 'dependabot[bot]' && age > DEPENDABOT_STALE_DAYS) stale.push(ref);
  }
  const byAge = (a: PrRef, b: PrRef) => b.age_days - a.age_days || a.number - b.number;
  return { owner_prs: ownerPrs.sort(byAge), claude_prs: claudePrs.sort(byAge), stale_dependabot: stale.sort(byAge) };
}

// ── PII ratchet ──────────────────────────────────────────────────────────

const PII_PATTERNS: Array<[string, RegExp]> = [
  ['email', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g],
  ['uuid', /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi],
  // Any decimal with 4+ fractional digits: a coordinate at ~10 m. The
  // digest only ever prints integers and one-decimal percentages.
  ['coordinate', /-?\d{1,3}\.\d{4,}/g],
  ['mention', /(^|[^A-Za-z0-9`])@[A-Za-z0-9-]{1,39}\b/g],
];

/** Kinds of personal data found in `text` (empty when clean). */
export function findPii(text: string): string[] {
  const found: string[] = [];
  for (const [kind, re] of PII_PATTERNS) {
    re.lastIndex = 0;
    if (re.test(text)) found.push(kind);
  }
  return found;
}

// ── Rendering ────────────────────────────────────────────────────────────

const fmtInt = (v: number | null | undefined): string =>
  v === null || v === undefined || !Number.isFinite(v) ? NO_DATA : new Intl.NumberFormat('en-US').format(v);

function fmtAvg(values: Array<number | null>): string {
  if (values.length === 0 || values.some((v) => v === null)) return NO_DATA;
  const nums = values as number[];
  const avg = nums.reduce((s, v) => s + v, 0) / nums.length;
  return new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(avg);
}

function fmtDelta(cur: number | null, prev: number | null): string {
  if (cur === null || prev === null) return NO_DATA;
  const d = cur - prev;
  return d === 0 ? '±0' : `${d > 0 ? '+' : '−'}${new Intl.NumberFormat('en-US').format(Math.abs(d))}`;
}

const fmtPct = (v: number | null): string =>
  v === null || !Number.isFinite(v) ? NO_DATA : new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 }).format(v);

const fmtRuns = (c: RunCounts | null): string =>
  c === null ? NO_DATA : `${fmtInt(c.success)} succeeded, ${fmtInt(c.failure)} failed, ${fmtInt(c.other)} other`;

function activityTable(weeks: WeekActivity[] | null): string[] {
  const rows: Array<[string, keyof Omit<WeekActivity, 'week_start'>]> = [
    ['New observations', 'observations'],
    ['Active observers', 'observers'],
    ['New species (first record on Rastrum)', 'new_species'],
    ["Research grade (of the week's observations, as of today)", 'research_grade'],
  ];
  const out = ['| Metric | This week | Previous week | Change | 4-week average |', '|---|---:|---:|---:|---:|'];
  for (const [label, key] of rows) {
    const cur = weeks?.[0]?.[key] ?? null;
    const prev = weeks?.[1]?.[key] ?? null;
    const avg = weeks ? fmtAvg(weeks.slice(1, 5).map((w) => w[key])) : NO_DATA;
    out.push(`| ${label} | ${fmtInt(cur)} | ${fmtInt(prev)} | ${fmtDelta(cur, prev)} | ${avg} |`);
  }
  return out;
}

function idsTable(ids: SourceKingdomCount[] | null): string[] {
  if (ids === null) return [`Identifications by source and kingdom: ${NO_DATA}.`];
  if (ids.length === 0) return ['No identifications this week.'];
  const kingdoms = [...new Set(ids.map((r) => r.kingdom))].sort((a, b) => (a === 'unknown' ? 1 : b === 'unknown' ? -1 : a.localeCompare(b)));
  const totals = new Map<string, number>();
  for (const r of ids) totals.set(r.source, (totals.get(r.source) ?? 0) + r.n);
  const sources = [...totals.keys()].sort((a, b) => (totals.get(b) ?? 0) - (totals.get(a) ?? 0) || a.localeCompare(b));
  const cell = (s: string, k: string) => ids.filter((r) => r.source === s && r.kingdom === k).reduce((t, r) => t + r.n, 0);
  const out = [
    `| Source | ${kingdoms.join(' | ')} | Total |`,
    `|---|${kingdoms.map(() => '---:').join('|')}|---:|`,
  ];
  for (const s of sources) out.push(`| ${s} | ${kingdoms.map((k) => fmtInt(cell(s, k))).join(' | ')} | ${fmtInt(totals.get(s) ?? 0)} |`);
  return out;
}

function accuracyLines(week: string | null, rows: AiAccuracyRow[] | null): string[] {
  if (rows === null) return [`AI accuracy: ${NO_DATA}.`];
  if (rows.length === 0) return ['AI accuracy: no source has n ≥ 50 yet.'];
  return [
    `AI accuracy (snapshot of ${week ?? NO_DATA}, sources with n ≥ 50):`,
    '',
    '| Source | n | Exact | Exact rate |',
    '|---|---:|---:|---:|',
    ...rows.map((r) => `| ${r.source} | ${fmtInt(r.n)} | ${fmtInt(r.n_exact)} | ${fmtPct(r.exact_rate)} |`),
  ];
}

function funnelTable(f: Funnel | null): string[] {
  const share = (n: number, of: number) => (of === 0 ? fmtInt(n) : `${fmtInt(n)} (${fmtPct(n / of)})`);
  const everyone = (key: 'observed' | 'came_back') => (f === null ? NO_DATA : share(f.all[key], f.all.joined));
  const recent = (key: 'observed' | 'came_back') => {
    if (f === null) return NO_DATA;
    if (f.recent.joined === 0) return '–';
    return f.recent.joined < FUNNEL_MIN_COHORT ? 'too few to show' : share(f.recent[key], f.recent.joined);
  };
  return [
    '| Metric | Everyone so far | Joined in the last 4 weeks |',
    '|---|---:|---:|',
    `| Created an account | ${fmtInt(f?.all.joined)} | ${fmtInt(f?.recent.joined)} |`,
    `| Recorded a first observation | ${everyone('observed')} | ${recent('observed')} |`,
    `| Came back and recorded another (a day or more later) | ${everyone('came_back')} | ${recent('came_back')} |`,
    '',
    'Visits are not here: analytics run only for visitors who accept them, so any count is partial.',
  ];
}

function reportLines(r: ReportsSummary | null): string[] {
  if (r === null) return [`- User reports: ${NO_DATA}`];
  if (r.waiting === 0) return ['- User reports: none waiting'];
  return [
    `- User reports waiting: ${fmtInt(r.waiting)}, oldest ${fmtInt(r.oldest_waiting_days)} d. Review them in the console: ${REPORTS_CONSOLE_URL}`,
  ];
}

function prLines(label: string, prs: PrRef[] | null): string[] {
  if (prs === null) return [`- ${label}: ${NO_DATA}`];
  if (prs.length === 0) return [`- ${label}: none`];
  return [`- ${label} (${prs.length}):`, ...prs.map((p) => `  - #${p.number}${p.title ? ` ${p.title}` : ''} (${p.age_days} d)`)];
}

export function renderDigest(input: DigestInput): { title: string; body: string } {
  const start = new Date(`${input.week_start}T00:00:00Z`);
  const end = new Date(start.getTime() + 6 * DAY_MS);
  const title = digestTitle(start);
  const gc = input.gc;
  const gcLine = gc === null
    ? `- gc-orphan-media, last report: ${NO_DATA}`
    : gc.mode === 'dry_run'
      // A dry run changes nothing: its counts are what a delete run would do.
      ? `- gc-orphan-media, last report (${gc.run_date}, dry run): would move ${fmtInt(gc.moved)} to trash, would purge ${fmtInt(gc.purged)}, ${fmtInt(gc.errors)} errors`
      : `- gc-orphan-media, last report (${gc.run_date}, ${gc.mode}): ${fmtInt(gc.moved)} moved to trash, ${fmtInt(gc.purged)} purged, ${fmtInt(gc.errors)} errors`;
  const failed = input.failed_runs === null
    ? [`- Failed workflow runs on main: ${NO_DATA}`]
    : input.failed_runs.length === 0
      ? ['- Failed workflow runs on main: none']
      : ['- Failed workflow runs on main:', ...input.failed_runs.map((f) => `  - ${f.workflow}: ${fmtInt(f.n)}`)];
  const alerts = input.ops_alerts;

  const lines = [
    `Week ${isoWeekLabel(start)}, ${input.week_start} to ${end.toISOString().slice(0, 10)} (UTC). Aggregates only; "${NO_DATA}" means the number could not be read, not zero.`,
    '',
    '## Activity',
    '',
    ...activityTable(input.weeks),
    '',
    '## From sign-up to coming back',
    '',
    ...funnelTable(input.funnel),
    '',
    '## AI',
    '',
    ...idsTable(input.ids_by_source_kingdom),
    '',
    ...accuracyLines(input.ai_accuracy_week, input.ai_accuracy),
    plantnetLine(input.plantnet),
    '',
    '## Health',
    '',
    alerts === null
      ? `- ops-alert issues: ${NO_DATA}`
      : `- ops-alert issues: ${fmtInt(alerts.opened)} opened, ${fmtInt(alerts.closed)} closed this week; ${fmtInt(alerts.open_now)} open now`,
    ...failed,
    `- Ops heartbeat runs: ${fmtRuns(input.heartbeat)}`,
    input.schema_drift === null
      ? `- Schema drift: ${NO_DATA}`
      : input.schema_drift === 'none'
        ? '- Schema drift: no report yet'
        : `- Schema drift: last report ${input.schema_drift.conclusion}, ${input.schema_drift.date}`,
    input.backup === null
      ? `- Backup: ${NO_DATA}`
      : input.backup === 'none'
        ? '- Backup: none stored in the last runs (docs/runbooks/backups.md)'
        : `- Backup: last stored ${input.backup}`,
    gcLine,
    '',
    '## Reach',
    '',
    `- GitHub Pages deploys: ${fmtRuns(input.pages_deploys)}`,
    '',
    '## Needs you',
    '',
    ...reportLines(input.reports),
    ...prLines("Owner's open PRs", input.owner_prs),
    ...prLines('Claude PRs awaiting review', input.claude_prs),
    ...prLines(`Dependabot PRs older than ${DEPENDABOT_STALE_DAYS} days`, input.stale_dependabot),
    '',
    '---',
    '_Opened by maintainer-digest.yml. Next week\'s digest closes this one._',
  ];
  return { title, body: lines.join('\n') };
}

// ── Issue planning ───────────────────────────────────────────────────────

export interface OpenIssue { number: number; title: string }

export type IssuePlan = { update: number | null; create: boolean; close: number[] };

/**
 * Given the open weekly-digest issues: update this week's (the lowest
 * number if there are duplicates), else create it; close every other
 * digest-titled issue. Issues with other titles are left alone.
 */
export function planIssues(open: OpenIssue[], title: string): IssuePlan {
  const digests = open.filter((i) => TITLE_RE.test(i.title)).sort((a, b) => a.number - b.number);
  const current = digests.find((i) => i.title === title) ?? null;
  return {
    update: current?.number ?? null,
    create: current === null,
    close: digests.filter((i) => i !== current).map((i) => i.number),
  };
}
