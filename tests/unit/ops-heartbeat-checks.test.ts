/**
 * The secret-free ops-heartbeat checks, each proven to fail on a bad
 * input: scripts/check-ef-serving.sh (S12, every Edge Function answers
 * OPTIONS) and scripts/check-plantnet-route.sh (PlantNet's quota route
 * exists) against a fake `curl`, and scripts/check-domain-expiry.sh (S15,
 * rastrum.org not expiring within 60 days) against an RDAP fixture.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const EF = join(ROOT, 'scripts/check-ef-serving.sh');
const DOMAIN = join(ROOT, 'scripts/check-domain-expiry.sh');
const PLANTNET = join(ROOT, 'scripts/check-plantnet-route.sh');
const RDAP = join(ROOT, 'tests/fixtures/rdap/rastrum.org.json');

const hasJq = (() => {
  try {
    execFileSync('bash', ['-c', 'command -v jq >/dev/null']);
    return true;
  } catch {
    return false;
  }
})();

// Answers OPTIONS with FAKE_CODES[<last path segment>] (default 204) and logs
// the function names it was asked for.
const FAKE_CURL = `#!/usr/bin/env bash
url="\${!#}"
name="\${url##*/}"
echo "$name" >> "$FAKE/calls.log"
code=$(jq -r --arg n "$name" '.[$n] // "204"' "$FAKE/codes.json")
printf '%s' "$code"
`;

let fake: string;
beforeEach(() => {
  fake = mkdtempSync(join(tmpdir(), 'heartbeat-'));
  writeFileSync(join(fake, 'curl'), FAKE_CURL, { mode: 0o755 });
});
afterEach(() => rmSync(fake, { recursive: true, force: true }));

function runEf(codes: Record<string, string>, names: string[] = [], extraEnv: Record<string, string> = {}) {
  writeFileSync(join(fake, 'codes.json'), JSON.stringify(codes));
  const res = spawnSync('bash', [EF, 'https://example.test/functions/v1', ...names], {
    encoding: 'utf8',
    env: { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, GITHUB_STEP_SUMMARY: '/dev/null', ...extraEnv },
  });
  let calls: string[] = [];
  try {
    calls = readFileSync(join(fake, 'calls.log'), 'utf8').trim().split('\n');
  } catch {
    /* none */
  }
  return { status: res.status, out: res.stdout + res.stderr, calls };
}

const onDisk = readdirSync(join(ROOT, 'supabase/functions'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
  .map((d) => d.name)
  .sort();

describe.skipIf(!hasJq)('check-ef-serving.sh', () => {
  it('checks every function directory on disk, skipping _shared', () => {
    const r = runEf({});
    expect(r.status).toBe(0);
    expect(r.calls.sort()).toEqual(onDisk);
    expect(r.calls).not.toContain('_shared');
  });

  it('passes on 2xx and on 4xx other than 404 (served, just not happy with a bare preflight)', () => {
    expect(runEf({}, ['a', 'b', 'c']).status).toBe(0);
    expect(runEf({ a: '200', b: '403', c: '405' }, ['a', 'b', 'c']).status).toBe(0);
  });

  it('fails on a bogus function name (404) and names it', () => {
    const r = runEf({ 'bogus-fn': '404' }, ['identify', 'bogus-fn']);
    expect(r.status).toBe(1);
    expect(r.out).toContain('bogus-fn 404');
    expect(r.out).toMatch(/1 of 2 Edge Functions not served/);
  });

  it('fails (not times out) once the overall deadline passes', () => {
    const r = runEf({}, ['a', 'b'], { DEADLINE_S: '0' });
    expect(r.status).toBe(1);
    expect(r.calls).toEqual([]);
    expect(r.out).toMatch(/2 of 2 Edge Functions not served: a deadline b deadline/);
  });

  it('fails on a 5xx and on no answer at all', () => {
    expect(runEf({ a: '503' }, ['a']).status).toBe(1);
    expect(runEf({ a: '000' }, ['a']).status).toBe(1);
  });
});

describe.skipIf(!hasJq)('check-domain-expiry.sh', () => {
  const run = (now: string, file = RDAP, min?: string) =>
    spawnSync('bash', [DOMAIN, 'rastrum.org', ...(min ? [min] : [])], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, RDAP_FILE: file, NOW: now, GITHUB_STEP_SUMMARY: '/dev/null' },
    });

  it('passes with more than 60 days left', () => {
    const r = run('2026-12-20T00:00:00Z');
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('expires 2027-04-26');
  });

  it('fails inside the 60-day window', () => {
    const r = run('2027-03-10T00:00:00Z');
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/expires 2027-04-26 \(47 days; limit 60\)/);
  });

  it('fails after expiry and honours a custom limit', () => {
    expect(run('2027-05-01T00:00:00Z').status).toBe(1);
    expect(run('2027-03-10T00:00:00Z', RDAP, '30').status).toBe(0);
  });

  it('fails when RDAP has no expiration event', () => {
    const empty = join(fake, 'rdap.json');
    writeFileSync(empty, JSON.stringify({ events: [{ eventAction: 'registration', eventDate: '2026-04-26T00:00:00Z' }] }));
    const r = run('2026-12-20T00:00:00Z', empty);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('no expiration event');
  });
});

// Answers every request with $FAKE/code (an empty file = no answer, "000")
// and logs the URL it was asked for.
const FAKE_CURL_FIXED = `#!/usr/bin/env bash
url="\${!#}"
echo "$url" >> "$FAKE/calls.log"
echo "$*" >> "$FAKE/args.log"
printf '%s' "$(cat "$FAKE/code")"
`;

describe('check-plantnet-route.sh', () => {
  function runPn(code: string) {
    writeFileSync(join(fake, 'curl'), FAKE_CURL_FIXED, { mode: 0o755 });
    writeFileSync(join(fake, 'code'), code);
    const res = spawnSync('bash', [PLANTNET], {
      encoding: 'utf8',
      env: { PATH: `${fake}:${process.env.PATH}`, FAKE: fake, GITHUB_STEP_SUMMARY: '/dev/null' },
    });
    const calls = readFileSync(join(fake, 'calls.log'), 'utf8').trim().split('\n');
    return { status: res.status, out: res.stdout + res.stderr, calls };
  }

  it('asks the route plantnet-monitor reads, with a dummy key', () => {
    const r = runPn('401');
    expect(r.calls).toHaveLength(1);
    const u = new URL(r.calls[0]);
    expect(u.hostname).toBe('my-api.plantnet.org');
    expect(u.pathname).toBe('/v2/quota/daily');
    expect(u.searchParams.get('api-key')).toMatch(/dummy/);
  });

  it('retries a blip (3 times, 5 s apart, bounded) before deciding', () => {
    runPn('401');
    const args = readFileSync(join(fake, 'args.log'), 'utf8');
    expect(args).toMatch(/--retry 3 /);
    expect(args).toMatch(/--retry-delay 5 /);
    expect(args).toMatch(/--retry-all-errors /);
    expect(args).toMatch(/--connect-timeout 10 /);
    expect(args).toMatch(/--max-time 20 /);
    expect(args).toMatch(/--retry-max-time 60 /); // a long Retry-After cannot stall the job
  });

  it('passes when the route rejects the dummy key', () => {
    for (const code of ['401', '403', '429']) expect(runPn(code).status).toBe(0);
  });

  it('fails on 404 (route gone or renamed) and says so', () => {
    const r = runPn('404');
    expect(r.status).toBe(1);
    expect(r.out).toContain('answered 404');
  });

  it('fails on a 5xx and on a 2xx for a key that cannot be valid', () => {
    for (const code of ['500', '503', '200']) expect(runPn(code).status).toBe(1);
  });

  it('warns, and says the route was not checked, when the runner gets no answer', () => {
    for (const code of ['000', '']) {
      const r = runPn(code);
      expect(r.status).toBe(0);
      expect(r.out).toContain('::warning::');
      expect(r.out).toContain('was not checked');
    }
  });

  it('leaves an outage to what watches it from Supabase: a failed or old reading alerts', () => {
    const monitor = readFileSync(join(ROOT, 'supabase/functions/plantnet-monitor/index.ts'), 'utf8');
    expect(monitor).toMatch(/recordFailureOncePerDay\(db, 'plantnet_usage_failed'/);
    expect(readFileSync(join(ROOT, 'scripts/sql/heartbeat-fn-errors-single.sql'), 'utf8')).toContain("'plantnet_usage_failed'");
    expect(readFileSync(join(ROOT, 'scripts/sql/heartbeat-stale-artefacts.sql'), 'utf8')).toContain("'plantnet-quota-daily'");
  });

  it('prints the status only, never the URL or the key', () => {
    for (const code of ['401', '404', '500']) {
      const out = runPn(code).out;
      expect(out).not.toMatch(/api-key|rastrum-heartbeat-dummy-key|https?:/);
    }
  });
});

describe('ops-heartbeat.yml wiring', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/ops-heartbeat.yml'), 'utf8');
  it('runs both checks, the EF check without a hardcoded list', () => {
    expect(wf).toMatch(/scripts\/check-ef-serving\.sh "\$FUNCTIONS_URL"\s*$/m);
    expect(wf).toMatch(/scripts\/check-domain-expiry\.sh rastrum\.org 60/);
    expect(wf).toMatch(/run: scripts\/check-plantnet-route\.sh\s*$/m);
  });
});
