/**
 * Jobs that install Playwright browsers must pin their runner image.
 *
 * On 2026-12-20 `ubuntu-latest` became Ubuntu 26.04 and
 * `playwright install --with-deps` (1.59) refused to run there, so the
 * required `test` check failed on every PR without a line of app code
 * changing. A pinned image moves only when someone bumps it on purpose,
 * together with a Playwright version that supports it.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '../../.github/workflows');

// Workflow file → reason it may stay unpinned. Entries for files that no
// longer exist are ignored.
const ALLOWLIST: Record<string, string> = {
  'smoke-nightly.yml': 'Deleted by #1215 (consolidated into nightly-smoke.yml); editing it would conflict.',
};

function jobsInstallingPlaywright(src: string): Array<{ job: string; runsOn: string }> {
  const lines = src.split('\n').filter((l) => !/^\s*#/.test(l));
  const jobsAt = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsAt === -1) return [];
  const out: Array<{ job: string; runsOn: string }> = [];
  let current: { job: string; runsOn: string; installs: boolean } | null = null;
  for (const line of lines.slice(jobsAt + 1)) {
    if (/^\S/.test(line)) break;
    const header = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (header) {
      if (current?.installs) out.push({ job: current.job, runsOn: current.runsOn });
      current = { job: header[1], runsOn: '', installs: false };
      continue;
    }
    if (!current) continue;
    const runsOn = line.match(/^ {4}runs-on:\s*(\S+)/);
    if (runsOn) current.runsOn = runsOn[1];
    if (/playwright install/.test(line)) current.installs = true;
  }
  if (current?.installs) out.push({ job: current.job, runsOn: current.runsOn });
  return out;
}

describe('Playwright jobs pin their runner image', () => {
  const files = readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f));
  const found = files.flatMap((f) =>
    jobsInstallingPlaywright(readFileSync(join(WORKFLOWS, f), 'utf8')).map((j) => ({ file: f, ...j })),
  );

  it('finds the e2e and nightly smoke jobs', () => {
    expect(found.map((j) => `${j.file}:${j.job}`)).toEqual(
      expect.arrayContaining(['e2e.yml:test', 'nightly-smoke.yml:smoke']),
    );
  });

  it('never runs them on a floating -latest image', () => {
    const floating = found.filter((j) => !ALLOWLIST[j.file] && !/^ubuntu-\d{2}\.\d{2}$/.test(j.runsOn));
    expect(floating).toEqual([]);
  });

  it('keeps the allowlist honest', () => {
    for (const file of Object.keys(ALLOWLIST)) {
      if (!existsSync(join(WORKFLOWS, file))) continue;
      expect(found.some((j) => j.file === file && !/^ubuntu-\d{2}\.\d{2}$/.test(j.runsOn))).toBe(true);
    }
  });
});
