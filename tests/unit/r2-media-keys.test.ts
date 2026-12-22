/**
 * delete-observation removes only R2 keys the observation owns
 * (supabase/functions/_shared/r2-media-keys.ts, shared with gc-orphan-media).
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  KEY_CHECK_BATCH,
  KeyCheckError,
  keySpellings,
  withinTime,
  likeContains,
  mediaHosts,
  observationDeleteKeys,
  ownedKey,
  planObservationKeys,
  type DeleteKeyChecks,
} from '../../supabase/functions/_shared/r2-media-keys';

const OBS = '11111111-1111-4111-8111-111111111111';
const ME = '22222222-2222-4222-8222-222222222222';
const OTHER_OBS = '33333333-3333-4333-8333-333333333333';
const OTHER_USER = '44444444-4444-4444-8444-444444444444';
const owner = { observation_id: OBS, observer_id: ME };
const at = (key: string, host = 'media.rastrum.org') => `https://${host}/${key}`;
const hosts = mediaHosts('https://media.rastrum.org');
const checks = (over: Partial<DeleteKeyChecks> = {}): DeleteKeyChecks => ({
  isUserId: async () => false,
  isKeyUsedElsewhere: async () => false,
  ...over,
});
const noUser = checks();

describe('observationDeleteKeys', () => {
  it('keeps own keys: this observation folder and this observer folder', async () => {
    const out = await observationDeleteKeys([
      { url: at(`observations/${OBS}/a.jpg`), thumbnail_url: at(`observations/${OBS}/a.thumb.jpg`) },
      { url: at(`observations/${ME}/b.jpg`) },
      { url: `observations/${OBS}/c.jpg` },
    ], owner, hosts, noUser);
    expect(out.keys).toEqual([
      `observations/${OBS}/a.jpg`, `observations/${OBS}/a.thumb.jpg`,
      `observations/${ME}/b.jpg`, `observations/${OBS}/c.jpg`,
    ]);
    expect(out.skipped).toBe(0);
    expect(out.kept_shared).toBe(0);
  });

  it('skips a key on another host (and a lookalike host)', async () => {
    const out = await observationDeleteKeys([
      { url: at(`observations/${OBS}/a.jpg`, 'other.example') },
      { url: at(`observations/${OBS}/a.jpg`, 'media.rastrum.org.other.example') },
      { url: `https://stub.supabase.co/storage/v1/object/public/media/observations/${OBS}/a.jpg` },
    ], owner, hosts, noUser);
    expect(out.keys).toEqual([]);
    expect(out.skipped).toBe(3);
  });

  it("skips another observation's folder and other prefixes", async () => {
    const out = await observationDeleteKeys([
      { url: at(`observations/${OTHER_OBS}/a.jpg`) },
      { url: at(`avatars/${ME}/me.png`) },
      { url: at(`og/${OTHER_OBS}.png`) },
      { url: at(`observations/${OBS}/../${OTHER_OBS}/a.jpg`) },
      { url: `observations/${OBS}/../${OTHER_OBS}/a.jpg` },
    ], owner, hosts, noUser);
    expect(out.keys).toEqual([]);
    expect(out.skipped).toBe(5);
  });

  it("skips another user's folder, even when the observation id is that user's id", async () => {
    const clash = { observation_id: OTHER_USER, observer_id: ME };
    const plain = await observationDeleteKeys([{ url: at(`observations/${OTHER_USER}/a.jpg`) }], owner, hosts, noUser);
    expect(plain).toMatchObject({ keys: [], skipped: 1, kept_shared: 0 });
    const isUser = checks({ isUserId: async (id: string) => id === OTHER_USER });
    const out = await observationDeleteKeys([
      { url: at(`observations/${OTHER_USER}/a.jpg`) },
      { url: at(`observations/${ME}/mine.jpg`) },
    ], clash, hosts, isUser);
    expect(out).toEqual({ keys: [`observations/${ME}/mine.jpg`], skipped: 1, kept_shared: 0, deferred: 0, reference_check: 'done' });
  });

  it('keeps a key something else still points at, asking for every spelling of it', async () => {
    const asked: string[][] = [];
    const stored = `observations/${ME}/fotoñ.jpg`; // another row holds the raw form
    const out = await observationDeleteKeys([
      { url: at(stored) }, // the URL parser percent-encodes it
      { url: at(`observations/${ME}/only-here.jpg`) },
    ], owner, hosts, checks({
      isKeyUsedElsewhere: async (sp) => { asked.push(sp); return sp.includes(stored); },
    }));
    expect(out).toEqual({ keys: [`observations/${ME}/only-here.jpg`], skipped: 0, kept_shared: 1, deferred: 0, reference_check: 'done' });
    expect(asked[0]).toEqual(expect.arrayContaining([stored, `observations/${ME}/foto%C3%B1.jpg`]));
  });

  it('keySpellings / likeContains', () => {
    expect(keySpellings('observations/u/a.jpg')).toEqual(['observations/u/a.jpg']);
    expect(keySpellings('observations/u/a%20b.jpg')).toEqual(['observations/u/a%20b.jpg', 'observations/u/a b.jpg']);
    expect(keySpellings('observations/u/100%.jpg')).toContain('observations/u/100%.jpg');
    expect(likeContains('a_b%c\\d')).toBe('%a\\_b\\%c\\\\d%');
  });

  it('a failed or slow user-id check skips the observation-folder keys only', async () => {
    const media = [{ url: at(`observations/${OBS}/a.jpg`) }, { url: at(`observations/${ME}/b.jpg`) }];
    const want = { keys: [`observations/${ME}/b.jpg`], skipped: 0, deferred: 1, reference_check: 'skipped' };
    const failed = await observationDeleteKeys(media, owner, hosts, checks({ isUserId: async () => { throw new Error('down'); } }));
    expect(failed).toMatchObject(want);
    const slow = await observationDeleteKeys(media, owner, hosts,
      checks({ isUserId: () => new Promise((r) => setTimeout(() => r(false), 200)) }), 20);
    expect(slow).toMatchObject(want);
    // Only observation-folder keys: still reported as deferred, not done.
    const only = await observationDeleteKeys([media[0]], owner, hosts, checks({ isUserId: async () => { throw new Error('down'); } }));
    expect(only).toEqual({ keys: [], skipped: 0, kept_shared: 0, deferred: 1, reference_check: 'skipped' });
  });

  it('both checks share one time budget', async () => {
    vi.useFakeTimers();
    try {
      const media = [{ url: at(`observations/${OBS}/a.jpg`) }];
      let lookupRan = false;
      const pending = observationDeleteKeys(media, owner, hosts, checks({
        isUserId: () => new Promise((r) => setTimeout(() => r(false), 400)), // most of the budget
        isKeyUsedElsewhere: () => { lookupRan = true; return new Promise((r) => setTimeout(() => r(true), 400)); },
      }), 600);
      await vi.advanceTimersByTimeAsync(1000);
      // 400 ms + 400 ms > 600 ms: the lookup runs out, so it does not keep the key.
      expect(lookupRan).toBe(true);
      expect(await pending).toEqual({ keys: [`observations/${OBS}/a.jpg`], skipped: 0, kept_shared: 0, deferred: 0, reference_check: 'skipped' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed or slow reference check deletes this observation\'s folder and leaves the observer folder for gc', async () => {
    const media = [{ url: at(`observations/${OBS}/a.jpg`) }, { url: at(`observations/${ME}/b.jpg`) }];
    const want = { keys: [`observations/${OBS}/a.jpg`], skipped: 0, kept_shared: 0, deferred: 1, reference_check: 'skipped' };
    const failed = await observationDeleteKeys(media, owner, hosts, checks({ isKeyUsedElsewhere: async () => { throw new Error('down'); } }));
    expect(failed).toEqual(want);
    const slow = await observationDeleteKeys(media, owner, hosts,
      checks({ isKeyUsedElsewhere: () => new Promise((r) => setTimeout(() => r(true), 200)) }), 20);
    expect(slow).toEqual(want);
  });

  it('does not run the user-id check when only observer-folder keys are present', async () => {
    let called = false;
    await observationDeleteKeys([{ url: at(`observations/${ME}/a.jpg`) }], owner, hosts,
      checks({ isUserId: async () => { called = true; return true; } }));
    expect(called).toBe(false);
  });

  it('accepts the retired media host only when asked (delete-observation), never by default (gc)', () => {
    const u = at(`observations/${OBS}/a.jpg`, 'media.rastrum.app');
    expect(ownedKey(u, owner, mediaHosts(null, true))?.key).toBe(`observations/${OBS}/a.jpg`);
    expect(ownedKey(u, owner)).toBeNull();
    expect(ownedKey(u, owner, mediaHosts(null))).toBeNull();
  });

  it('checks keys a few at a time', async () => {
    let inFlight = 0;
    let peak = 0;
    const media = Array.from({ length: 10 }, (_, i) => ({ url: at(`observations/${ME}/${i}.jpg`) }));
    await observationDeleteKeys(media, owner, hosts, checks({
      isKeyUsedElsewhere: async () => {
        inFlight++; peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return false;
      },
    }));
    expect(peak).toBeLessThanOrEqual(KEY_CHECK_BATCH);
  });

  it('accepts the configured R2_PUBLIC_URL host as well', () => {
    const h = mediaHosts('https://cdn.example.org/');
    expect(ownedKey(at(`observations/${OBS}/a.jpg`, 'cdn.example.org'), owner, h)?.key).toBe(`observations/${OBS}/a.jpg`);
    expect(ownedKey(at(`observations/${OBS}/a.jpg`, 'cdn.example.org'), owner)).toBeNull();
    expect(mediaHosts('not a url').has('media.rastrum.org')).toBe(true);
  });

  it('deduplicates keys that appear twice', () => {
    const u = at(`observations/${OBS}/a.jpg`);
    expect(planObservationKeys([{ url: u, thumbnail_url: u }, { url: u }], owner).keys).toHaveLength(1);
  });
});

describe('withinTime', () => {
  it('passes a fast result through and rejects a slow one with KeyCheckError', async () => {
    await expect(withinTime(Promise.resolve(1), 50)).resolves.toBe(1);
    await expect(withinTime(new Promise((r) => setTimeout(r, 200)), 10)).rejects.toBeInstanceOf(KeyCheckError);
    await expect(withinTime(Promise.reject(new Error('x')), 50)).rejects.toThrow('x');
  });
});

describe('delete-observation wiring', () => {
  const src = readFileSync(join(__dirname, '../../supabase/functions/delete-observation/index.ts'), 'utf8');
  it('builds its R2 key list only from observationDeleteKeys() (plus its own og card)', () => {
    expect(src).toContain('observationDeleteKeys(');
    expect(src).toContain('const r2Keys = planned.keys;');
    expect(src).toContain("mediaHosts(env('R2_PUBLIC_URL'), true)");
    expect(src).toContain('REFERENCE_BUDGET_MS,\n  );');
    // References other users control are limited to the observer's own rows.
    expect(src).toContain(".eq('observations.observer_id', user.id)");
    expect(src).toContain("if (table === 'users') q = q.eq('id', user.id);");
    expect(src).toContain('for (const { table, column } of OTHER_REFERENCES) lookups.push(');
    expect(src).not.toMatch(/urlToKey|pathname/);
    expect([...src.matchAll(/r2Keys\.push\([^;]*;/g)].map((m) => m[0]))
      .toEqual(['r2Keys.push(`og/${obsId}.png`);']);
  });
});
