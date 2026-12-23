import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { clearLocalData, outcomeFor, requestAccountDeletion } from './delete-account';

describe('outcomeFor', () => {
  it('is done only for a 200 that says deleted', () => {
    expect(outcomeFor(200, { status: 'deleted' })).toBe('done');
    expect(outcomeFor(200, {})).toBe('unknown');
    expect(outcomeFor(500, { error: 'delete_failed' })).toBe('failed');
    expect(outcomeFor(504, null)).toBe('unknown');
  });
  it('maps each refusal', () => {
    expect(outcomeFor(401, { error: 'reauth_required' })).toBe('reauth');
    expect(outcomeFor(400, { error: 'username_mismatch' })).toBe('mismatch');
    expect(outcomeFor(409, { error: 'username_missing' })).toBe('no_username');
    expect(outcomeFor(409, { error: 'last_admin' })).toBe('last_admin');
    expect(outcomeFor(429, { error: 'rate_limited' })).toBe('rate_limited');
    expect(outcomeFor(401, { error: 'unauthorized' })).toBe('failed');
    // Already finished: no profile, nothing left to remove.
    expect(outcomeFor(404, { error: 'nothing_to_delete' })).toBe('done');
    // A refused session right after a try with no readable answer: that try
    // most likely went through.
    expect(outcomeFor(401, { error: 'unauthorized' }, true)).toBe('probably_done');
    expect(outcomeFor(500, { error: 'delete_failed' }, true)).toBe('failed');
    // Refused before anything changed: not "it may have gone through".
    expect(outcomeFor(503, { error: 'rate_limit_unavailable' })).toBe('failed');
    expect(outcomeFor(500, { error: 'not_configured' })).toBe('failed');
    // The gateway refusing an expired session: sign in again.
    expect(outcomeFor(401, { message: 'Invalid JWT' } as { error?: string })).toBe('reauth');
    expect(outcomeFor(500, { error: 'queue_read_failed' })).toBe('unknown');
  });
});

describe('requestAccountDeletion', () => {
  it('sends the session and the choice, never a user id', async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return new Response(JSON.stringify({ status: 'deleted' }), { status: 200 });
    }) as unknown as typeof fetch;
    expect(await requestAccountDeletion('https://x.supabase.co', 'jwt', 'anonymous', 'me', doFetch)).toBe('done');
    expect(sent[0].url).toBe('https://x.supabase.co/functions/v1/delete-account');
    expect((sent[0].init.headers as Record<string, string>).authorization).toBe('Bearer jwt');
    expect(JSON.parse(String(sent[0].init.body))).toEqual({ mode: 'anonymous', username: 'me' });
  });
  it('no answer is "could not confirm", not done and not "nothing changed"', async () => {
    const doFetch = (() => Promise.reject(new Error('offline'))) as unknown as typeof fetch;
    expect(await requestAccountDeletion('https://x', 'jwt', 'delete', 'me', doFetch)).toBe('unknown');
  });
});

describe('clearLocalData', () => {
  it('removes rastrum.* and the Supabase session, nothing else', () => {
    const m = new Map<string, string>([['rastrum.byoKeys', '{}'], ['sb-abc-auth-token', 't'], ['other.app', 'x']]);
    const storage = {
      get length() { return m.size; },
      key: (i: number) => [...m.keys()][i] ?? null,
      removeItem: (k: string) => { m.delete(k); },
    } as unknown as Storage;
    clearLocalData(storage);
    expect([...m.keys()]).toEqual(['other.app']);
  });
});

describe('signing in again comes back here', () => {
  it('signs out first and passes ?next=', () => {
    const c = readFileSync(resolve(__dirname, '../components/DeleteAccountSection.astro'), 'utf8');
    expect(c).toMatch(/auth\.signOut\(\{ scope: 'local' \}\);[\s\S]{0,120}\?next=\$\{encodeURIComponent\(window\.location\.pathname\)\}/);
  });
});

describe('the choice of mode', () => {
  const c = readFileSync(resolve(__dirname, '../components/DeleteAccountSection.astro'), 'utf8');
  it('has nothing preselected, is required, and is checked before sending', () => {
    const radios = c.match(/<input type="radio" name="delete-mode"[^>]*>/g) ?? [];
    expect(radios).toHaveLength(2);
    expect(radios.some((r) => /\bchecked\b/.test(r))).toBe(false);
    expect(radios.some((r) => /\brequired\b/.test(r))).toBe(true);
    expect(c).not.toMatch(/\?\? 'anonymous'/);
    expect(c).toMatch(/msg\.textContent = root\.dataset\.msgChoose/);
  });
});

describe('Settings → Data offers it in both languages, after the export', () => {
  for (const page of ['src/pages/en/profile/settings/[tab].astro', 'src/pages/es/perfil/ajustes/[tab].astro']) {
    it(page, () => {
      const src = readFileSync(resolve(__dirname, '../..', page), 'utf8');
      const exportAt = src.indexOf('{settings.data.export_link}');
      const deleteAt = src.indexOf('<DeleteAccountSection lang={lang} exportHref={exportPath} signInHref={signInPath} />');
      expect(exportAt).toBeGreaterThan(0);
      expect(deleteAt).toBeGreaterThan(exportAt);
    });
  }
});

describe('the former-member account', () => {
  it('is the one the schema defines, and the console does not count it as a person', async () => {
    const { FORMER_MEMBER_ID } = await import('./former-member');
    const schema = readFileSync(resolve(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');
    expect(schema).toContain(`AS $$ SELECT '${FORMER_MEMBER_ID}'::uuid $$;`);
    const shared = readFileSync(resolve(__dirname, '../../supabase/functions/_shared/former-member.ts'), 'utf8');
    expect(shared).toContain(`'${FORMER_MEMBER_ID}'`);
    const overview = readFileSync(resolve(__dirname, '../components/ConsoleOverviewView.astro'), 'utf8');
    const userCounts = overview.match(/from\('users'\)\.select\('id', \{ count: 'exact', head: true \}\)[^\n]*/g) ?? [];
    expect(userCounts.length).toBeGreaterThan(0);
    for (const q of userCounts) expect(q).toContain(".neq('id', FORMER_MEMBER_ID)");
  });
});
