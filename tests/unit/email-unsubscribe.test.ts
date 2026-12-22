/**
 * Email unsubscribe, end to end without sign-in: the digest footer links to
 * the locale's page with uid + an HMAC token; the page POSTs to the
 * email-unsubscribe function (no JWT at the gateway), which verifies the
 * token and fails closed without UNSUBSCRIBE_SECRET.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  signUnsubscribeToken,
  UNSUBSCRIBE_PATHS,
  withDigestOff,
  unsubscribeUrl,
  verifyUnsubscribeToken,
} from '../../supabase/functions/_shared/unsubscribe-token';
import { parseUnsubscribeParams } from '../../src/lib/unsubscribe';
import { routes } from '../../src/i18n/utils';

const ROOT = join(__dirname, '../..');
const UID = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';

describe('unsubscribe token', () => {
  it('verifies only its own uid and secret', async () => {
    const tok = await signUnsubscribeToken(UID, 's3cret');
    expect(tok).toMatch(/^[0-9a-f]{64}$/);
    expect(await verifyUnsubscribeToken(UID, tok, 's3cret')).toBe(true);
    expect(await verifyUnsubscribeToken(OTHER, tok, 's3cret')).toBe(false);
    expect(await verifyUnsubscribeToken(UID, tok, 'other')).toBe(false);
    expect(await verifyUnsubscribeToken(UID, tok.replace(/.$/, (c) => (c === '0' ? '1' : '0')), 's3cret')).toBe(false);
  });

  it('fails closed without a secret, and on malformed input', async () => {
    await expect(signUnsubscribeToken(UID, '')).rejects.toThrow();
    const tok = await signUnsubscribeToken(UID, 'x');
    expect(await verifyUnsubscribeToken(UID, tok, '')).toBe(false);
    for (const [uid, t] of [['not-a-uuid', tok], [UID, 'PLACEHOLDER'], [UID, tok.slice(2)], [UID, '']]) {
      expect(await verifyUnsubscribeToken(uid, t, 'x')).toBe(false);
    }
  });

  it('builds the footer link to the locale page, matching the site routes', () => {
    expect(UNSUBSCRIBE_PATHS.en).toBe(`/en${routes.unsubscribe.en}/`);
    expect(UNSUBSCRIBE_PATHS.es).toBe(`/es${routes.unsubscribe.es}/`);
    expect(existsSync(join(ROOT, `src/pages/en${routes.unsubscribe.en}.astro`))).toBe(true);
    expect(existsSync(join(ROOT, `src/pages/es${routes.unsubscribe.es}.astro`))).toBe(true);
    expect(unsubscribeUrl('es', UID, 'abc')).toBe(`https://rastrum.org/es/cancelar-suscripcion/?uid=${UID}&token=abc`);
  });

  it('turns off only the weekly-digest toggle, keeping other preferences', () => {
    expect(withDigestOff({ push: { a: true }, email: { badge_unlock: true, weekly_digest: true } }))
      .toEqual({ push: { a: true }, email: { badge_unlock: true, weekly_digest: false } });
    expect(withDigestOff(null)).toEqual({ email: { weekly_digest: false } });
    expect(withDigestOff({ email: 'x' })).toEqual({ email: { weekly_digest: false } });
  });

  it('the page accepts only a well-formed uid + token', async () => {
    const tok = await signUnsubscribeToken(UID, 'x');
    expect(parseUnsubscribeParams(`?uid=${UID}&token=${tok}`)).toEqual({ uid: UID, token: tok });
    expect(parseUnsubscribeParams(`?uid=${UID}&token=PLACEHOLDER`)).toBeNull();
    expect(parseUnsubscribeParams(`?token=${tok}`)).toBeNull();
    expect(parseUnsubscribeParams('')).toBeNull();
  });
});

describe('wiring', () => {
  const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');
  it('email-unsubscribe is reachable without a JWT and only POST changes anything', () => {
    expect(read('.github/workflows/deploy-functions.yml')).toMatch(/OTHER_NO_JWT="[^"]*\bemail-unsubscribe\b/);
    expect(read('supabase/config.toml')).toMatch(/\[functions\.email-unsubscribe\]\nenabled = true\nverify_jwt = false/);
    const fn = read('supabase/functions/email-unsubscribe/index.ts');
    const get = fn.indexOf("if (req.method === 'GET')");
    const post = fn.indexOf("if (req.method !== 'POST')");
    const update = fn.indexOf(".update({ notification_prefs: prefs })");
    expect(get).toBeGreaterThan(-1);
    expect(post).toBeGreaterThan(get);
    expect(update).toBeGreaterThan(post);
    expect(fn.slice(get, post)).not.toContain('.update(');
    expect(fn.indexOf('verifyUnsubscribeToken(')).toBeLessThan(update);
  });

  it('weekly-digest sends nothing without the secret and signs with the shared helper', () => {
    const fn = read('supabase/functions/weekly-digest/index.ts');
    const guard = fn.indexOf('if (!unsubscribeSecret) {');
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(fn.indexOf('sendEmail('));
    expect(guard).toBeLessThan(fn.indexOf('createClient('));
    // 200 with sent: 0, so the hourly cron does not raise an alert every hour.
    expect(fn).toContain("JSON.stringify({ sent: 0, disabled: 'unsubscribe_secret_missing' })");
    expect(fn).toContain('await signUnsubscribeToken(u.id, unsubscribeSecret)');
    expect(fn).not.toContain("let unsubToken = 'PLACEHOLDER'");
  });

  it('the page does not unsubscribe on load (mail scanners open links)', () => {
    const view = read('src/components/UnsubscribeView.astro');
    expect(view).toContain("button?.addEventListener('click'");
    const invoke = view.indexOf("functions.invoke('email-unsubscribe'");
    expect(invoke).toBeGreaterThan(view.indexOf("button?.addEventListener('click'"));
  });
});
