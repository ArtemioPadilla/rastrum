/**
 * Gateway JWT settings agree between deploy-functions.yml and config.toml.
 *
 * Production deploys pass --no-verify-jwt for every function in CRON_ONLY
 * and OTHER_NO_JWT. supabase/config.toml carries the same setting for local
 * serve and config-driven deploys. When the two disagree, one of them
 * silently turns gateway JWT back on: a cron call or a sendBeacon then gets
 * a 401 before the function runs (sync-error, silent-failure row 7).
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');

function deployNoJwt(): string[] {
  const yml = readFileSync(join(ROOT, '.github/workflows/deploy-functions.yml'), 'utf8');
  const cron = yml.match(/CRON_ONLY="([^"$]+)"/);
  const other = yml.match(/OTHER_NO_JWT="([^"]+)"/);
  if (!cron || !other) throw new Error('CRON_ONLY / OTHER_NO_JWT not found in deploy-functions.yml');
  return [...cron[1].trim().split(/\s+/), ...other[1].trim().split(/\s+/)];
}

/** [functions.<name>] → verify_jwt value (undefined when not set). */
function configVerifyJwt(): Map<string, boolean | undefined> {
  const toml = readFileSync(join(ROOT, 'supabase/config.toml'), 'utf8');
  const out = new Map<string, boolean | undefined>();
  let current: string | null = null;
  for (const raw of toml.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const section = line.match(/^\[(.+)\]$/);
    if (section) {
      const fn = section[1].match(/^functions\.([a-z0-9-]+)$/);
      current = fn ? fn[1] : null;
      if (current) out.set(current, undefined);
      continue;
    }
    const kv = line.match(/^verify_jwt\s*=\s*(true|false)$/);
    if (current && kv) out.set(current, kv[1] === 'true');
  }
  return out;
}

describe('gateway JWT parity: deploy-functions.yml ↔ supabase/config.toml', () => {
  const deploy = deployNoJwt();
  const config = configVerifyJwt();

  it('parses both files (sanity)', () => {
    expect(deploy).toContain('sync-error');
    expect(deploy).toContain('recompute-streaks');
    expect(config.get('get-upload-url')).toBe(true);
  });

  it.each(deploy)('%s (deployed --no-verify-jwt) has verify_jwt = false in config.toml', (fn) => {
    expect(config.get(fn)).toBe(false);
  });

  it('every verify_jwt = false function in config.toml is deployed --no-verify-jwt', () => {
    const extra = [...config].filter(([, v]) => v === false).map(([k]) => k).filter((k) => !deploy.includes(k));
    expect(extra).toEqual([]);
  });
});
