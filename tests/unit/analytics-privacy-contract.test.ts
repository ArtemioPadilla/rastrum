/**
 * What the privacy page promises about analytics, pinned in the code:
 * no session replay, anonymous events (nothing tying them to an account),
 * no cookies, consent can be withdrawn, and no server-side capture.
 * tests/e2e/analytics-no-replay.spec.ts checks the same in a browser.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const snippet = readFileSync(join(ROOT, 'src/components/posthog.astro'), 'utf8');

function files(dir: string, re: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : files(p, re);
    return e.isFile() && re.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

describe('posthog.astro', () => {
  it('turns session recording off and masks inputs and text as a second layer', () => {
    expect(snippet).toMatch(/disable_session_recording:\s*true/);
    expect(snippet).toMatch(/maskAllInputs:\s*true/);
    expect(snippet).toMatch(/maskTextSelector:\s*'\*'/);
  });

  it('keeps events anonymous and out of cookies', () => {
    expect(snippet).toMatch(/person_profiles:\s*'never'/);
    expect(snippet).toMatch(/persistence:\s*'localStorage'/);
    // URL queries/fragments can name an observation or a user.
    expect(snippet).toMatch(/before_send:\s*beforeSend/);
    // The flags request sends the entry URL outside before_send.
    expect(snippet).toMatch(/advanced_disable_flags:\s*true/);
  });

  it('withdrawal leaves no PostHog storage and keeps the SDK opted out', () => {
    const stop = snippet.slice(snippet.indexOf('function stop()'));
    expect(stop).toContain('clearPosthogStorage()');
    expect(stop).toMatch(/opt_out_capturing_by_default:\s*true/);
  });

  it('opts out and resets (in that order: reset, then opt out) when consent is withdrawn', () => {
    const stop = snippet.slice(snippet.indexOf('function stop()'));
    expect(stop.indexOf('reset()')).toBeGreaterThan(0);
    expect(stop.indexOf('reset()')).toBeLessThan(stop.indexOf('opt_out_capturing()'));
    expect(snippet).toContain("addEventListener('rastrum:consent-updated'");
  });
});

describe('src never ties analytics to a person', () => {
  const src = files(join(ROOT, 'src'), /\.(astro|ts)$/);

  it('no identify / alias / person properties', () => {
    const bad = src.flatMap((f) => {
      const s = readFileSync(f, 'utf8');
      return [...s.matchAll(/posthog\??\.(identify|alias|setPersonProperties|people)\b|\$set(_once)?\s*:/g)]
        .map((m) => `${relative(ROOT, f)}: ${m[0]}`);
    });
    expect(bad).toEqual([]);
  });

  it('no ids of people or of their content in event properties', () => {
    const bad = src.flatMap((f) => {
      const s = readFileSync(f, 'utf8');
      return [...s.matchAll(/posthog\??\.capture\(([\s\S]*?)\);/g)]
        .filter((m) => /\b(user_id|target_user_id|userId|email|username|observation_id|obs_id|target_id|slug|institution|validator_institution)\b/.test(m[1]))
        .map((m) => `${relative(ROOT, f)}: ${m[0].slice(0, 80)}`);
    });
    expect(bad).toEqual([]);
  });

  it('the withdrawal control is mounted on the privacy page and in settings', () => {
    expect(readFileSync(join(ROOT, 'src/components/PrivacyView.astro'), 'utf8')).toContain('<AnalyticsConsentSettings');
    for (const p of ['src/pages/en/profile/settings/[tab].astro', 'src/pages/es/perfil/ajustes/[tab].astro']) {
      expect(readFileSync(join(ROOT, p), 'utf8'), p).toContain('<AnalyticsConsentSettings');
    }
  });
});

describe('Edge Functions', () => {
  it('send nothing to PostHog', () => {
    const fns = files(join(ROOT, 'supabase/functions'), /\.ts$/);
    const bad = fns.filter((f) => /posthog|captureServerEvent/i.test(readFileSync(f, 'utf8'))).map((f) => relative(ROOT, f));
    expect(bad).toEqual([]);
  });
});
