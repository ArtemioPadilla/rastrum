// External clock (audit W1). GitHub runs `schedule:` crons best-effort and
// sometimes drops most slots of a day; this Worker's cron trigger fires every
// 15 minutes and dispatches a FIXED allowlist of workflows through the GitHub
// API, each at its own cadence.
//
// Safety properties (tested in test/clock.test.ts):
// - Only `scheduled()` calls dispatchDue(); no HTTP route can dispatch.
// - The allowlist below is the only thing ever dispatched, always on `main`.
// - Without GITHUB_DISPATCH_TOKEN it logs a warning and does nothing.
// - Without the CLOCK KV binding it does nothing (no cadence memory would
//   mean a dispatch every 15 minutes).
// - /health exposes timestamps and HTTP status codes only, never the token
//   or a response body.

export const REPO = 'ArtemioPadilla/rastrum';
export const REF = 'main';

export interface ClockJob {
  readonly workflow: string;
  readonly everyMinutes: number;
  readonly why: string;
}

export const CLOCK_JOBS: readonly ClockJob[] = Object.freeze([
  Object.freeze({ workflow: 'ops-heartbeat.yml', everyMinutes: 6 * 60, why: 'pg_net / cron delivery heartbeat' }),
  // workflow_dispatch on ops-alert.yml runs only its `reconcile` job.
  Object.freeze({ workflow: 'ops-alert.yml', everyMinutes: 6 * 60, why: 'ops-alert reconcile' }),
  Object.freeze({ workflow: 'keepalive.yml', everyMinutes: 7 * 24 * 60, why: 're-enable scheduled workflows' }),
]);

// A cron tick lands up to a few minutes late; without this tolerance a 6 h
// cadence would drift to 6 h 15 min.
const TICK_TOLERANCE_MS = 5 * 60_000;
// After a failed dispatch, wait this long before trying the same workflow
// again (a revoked token must not turn into 96 failing calls a day each).
const FAILURE_BACKOFF_MS = 60 * 60_000;
// /health calls a workflow stale after two missed cadences plus slack.
const STALE_SLACK_MS = 30 * 60_000;

export interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

export interface ClockEnv {
  GITHUB_DISPATCH_TOKEN?: string;
  CLOCK?: KVLike;
}

export interface JobState {
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastStatus: number | null; // HTTP status of the last attempt; 0 = network error
}

const EMPTY: JobState = { lastSuccessAt: null, lastAttemptAt: null, lastStatus: null };

export function stateKey(workflow: string): string {
  return `clock:${workflow}`;
}

export async function readState(kv: KVLike, workflow: string): Promise<JobState> {
  const raw = await kv.get(stateKey(workflow));
  if (!raw) return { ...EMPTY };
  try {
    const v = JSON.parse(raw) as Partial<JobState>;
    return {
      lastSuccessAt: typeof v.lastSuccessAt === 'string' ? v.lastSuccessAt : null,
      lastAttemptAt: typeof v.lastAttemptAt === 'string' ? v.lastAttemptAt : null,
      lastStatus: typeof v.lastStatus === 'number' ? v.lastStatus : null,
    };
  } catch {
    return { ...EMPTY };
  }
}

export function isDue(job: ClockJob, state: JobState, now: number): boolean {
  const lastAttempt = state.lastAttemptAt ? Date.parse(state.lastAttemptAt) : NaN;
  const lastFailed = state.lastStatus !== null && !isSuccess(state.lastStatus);
  if (lastFailed && Number.isFinite(lastAttempt) && now - lastAttempt < FAILURE_BACKOFF_MS) {
    return false;
  }
  if (!state.lastSuccessAt) return true;
  const last = Date.parse(state.lastSuccessAt);
  if (!Number.isFinite(last)) return true;
  return now - last >= job.everyMinutes * 60_000 - TICK_TOLERANCE_MS;
}

function isSuccess(status: number): boolean {
  return status >= 200 && status < 300;
}

export async function dispatchWorkflow(
  token: string,
  workflow: string,
  fetchImpl: typeof fetch,
): Promise<number> {
  try {
    const res = await fetchImpl(
      `https://api.github.com/repos/${REPO}/actions/workflows/${encodeURIComponent(workflow)}/dispatches`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
          'user-agent': 'rastrum-og-card-clock',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ref: REF }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    // Body is never read or logged: it could echo request details.
    await res.body?.cancel();
    return res.status;
  } catch {
    return 0;
  }
}

export interface TickResult {
  workflow: string;
  status: number;
}

export async function dispatchDue(
  env: ClockEnv,
  now: number,
  fetchImpl: typeof fetch = fetch,
): Promise<TickResult[]> {
  if (!env.GITHUB_DISPATCH_TOKEN) {
    console.warn('[clock] GITHUB_DISPATCH_TOKEN is not set; external clock idle');
    return [];
  }
  if (!env.CLOCK) {
    console.warn('[clock] CLOCK KV binding missing; external clock idle');
    return [];
  }
  const results: TickResult[] = [];
  for (const job of CLOCK_JOBS) {
    const state = await readState(env.CLOCK, job.workflow);
    if (!isDue(job, state, now)) continue;
    const status = await dispatchWorkflow(env.GITHUB_DISPATCH_TOKEN, job.workflow, fetchImpl);
    const at = new Date(now).toISOString();
    const next: JobState = {
      lastSuccessAt: isSuccess(status) ? at : state.lastSuccessAt,
      lastAttemptAt: at,
      lastStatus: status,
    };
    await env.CLOCK.put(stateKey(job.workflow), JSON.stringify(next));
    if (!isSuccess(status)) {
      console.warn(`[clock] dispatch ${job.workflow} failed with status ${status}`);
    }
    results.push({ workflow: job.workflow, status });
  }
  return results;
}

export interface HealthReport {
  ok: boolean;
  configured: boolean;
  storage: boolean;
  workflows: Array<{
    workflow: string;
    every_minutes: number;
    last_success_at: string | null;
    last_attempt_at: string | null;
    last_status: number | null;
    stale: boolean;
  }>;
}

export async function clockHealth(env: ClockEnv, now: number): Promise<HealthReport> {
  const configured = !!env.GITHUB_DISPATCH_TOKEN;
  const storage = !!env.CLOCK;
  const workflows: HealthReport['workflows'] = [];
  for (const job of CLOCK_JOBS) {
    const s = env.CLOCK ? await readState(env.CLOCK, job.workflow) : { ...EMPTY };
    const last = s.lastSuccessAt ? Date.parse(s.lastSuccessAt) : NaN;
    const stale =
      !Number.isFinite(last) || now - last > 2 * job.everyMinutes * 60_000 + STALE_SLACK_MS;
    workflows.push({
      workflow: job.workflow,
      every_minutes: job.everyMinutes,
      last_success_at: s.lastSuccessAt,
      last_attempt_at: s.lastAttemptAt,
      last_status: s.lastStatus,
      stale,
    });
  }
  return {
    ok: configured && storage && workflows.every((w) => !w.stale),
    configured,
    storage,
    workflows,
  };
}
