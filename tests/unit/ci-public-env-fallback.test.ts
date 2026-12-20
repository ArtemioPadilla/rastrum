/**
 * Dependabot-triggered workflow runs receive no Actions secrets. The PR
 * workflows build the site, and an empty PUBLIC_SUPABASE_URL fails the
 * build and e2e ("supabaseUrl is required"), so every Dependabot PR went
 * red and nothing auto-merged. These three values ship in every page's JS
 * bundle (the publishable key is public by design; RLS guards the data),
 * so each PR workflow falls back to them when the secret is empty.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '../../.github/workflows');
const PR_WORKFLOWS = ['ci.yml', 'e2e.yml', 'lhci.yml'];
const REQUIRED = ['PUBLIC_SUPABASE_URL', 'PUBLIC_SUPABASE_ANON_KEY', 'PUBLIC_R2_MEDIA_URL'];

function fallbacks(src: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of src.matchAll(/^\s+(PUBLIC_[A-Z0-9_]+):\s*\$\{\{\s*secrets\.\1\s*\|\|\s*'([^']+)'\s*\}\}\s*$/gm)) {
    out[m[1]] = m[2];
  }
  return out;
}

describe('PR workflows build without secrets', () => {
  const found = Object.fromEntries(
    PR_WORKFLOWS.map((f) => [f, fallbacks(readFileSync(join(WORKFLOWS, f), 'utf8'))]),
  );

  it.each(PR_WORKFLOWS)('%s falls back to a public value for each build variable', (f) => {
    for (const name of REQUIRED) expect(found[f][name], `${f} ${name}`).toBeTruthy();
  });

  it('all PR workflows use the same values', () => {
    const [first, ...rest] = PR_WORKFLOWS;
    for (const f of rest) {
      for (const name of REQUIRED) expect(found[f][name], `${f} ${name}`).toBe(found[first][name]);
    }
  });

  it('the fallbacks are public client values, never a privileged key', () => {
    const v = found['ci.yml'];
    expect(v.PUBLIC_SUPABASE_URL).toMatch(/^https:\/\/[a-z]{20}\.supabase\.co$/);
    expect(v.PUBLIC_R2_MEDIA_URL).toMatch(/^https:\/\/media\.rastrum\.org$/);
    // Publishable keys are designed to ship to browsers; secret/service keys
    // (sb_secret_…, or a JWT with role service_role) must never appear here.
    expect(v.PUBLIC_SUPABASE_ANON_KEY).toMatch(/^sb_publishable_[A-Za-z0-9_-]+$/);
    for (const f of PR_WORKFLOWS) {
      expect(readFileSync(join(WORKFLOWS, f), 'utf8')).not.toMatch(/sb_secret_|service_role/);
    }
  });
});
