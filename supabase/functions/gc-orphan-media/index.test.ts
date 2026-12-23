import { assert, assertEquals, assertRejects } from '@std/assert';
import {
  eligibleSoftDeleted,
  fetchAllPages,
  handler,
  keysFromUrl,
  orphanCandidates,
  ownedKey,
  resolveMaxDeletes,
  resolveOrphanMinDays,
  resolveMode,
  runGc,
  type GcStorage,
  type GcStore,
  type R2Object,
  type SoftDeletedRow,
} from './index.ts';

const NOW = new Date('2026-12-20T12:00:00Z');
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
/** A folder that is an observation with media rows (the fake store says every uuid is). */
const OF = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const URL_OF = (key: string) => `https://media.rastrum.org/${key}`;

/** A soft-deleted row whose observation_id is the key's own folder. */
function row(id: string, key: string, deletedDaysAgo: number, thumbKey?: string, over: Partial<SoftDeletedRow> = {}): SoftDeletedRow {
  return {
    id,
    url: URL_OF(key),
    thumbnail_url: thumbKey ? URL_OF(thumbKey) : null,
    file_size_bytes: 1000,
    deleted_at: daysAgo(deletedDaysAgo).toISOString(),
    observation_id: key.split('/')[1] ?? null,
    observer_id: 'user-1',
    ...over,
  };
}

function obj(key: string, ageDays: number, size = 10): R2Object {
  return { key, lastModified: daysAgo(ageDays), size };
}

interface World {
  soft?: SoftDeletedRow[];
  referenced?: string[];
  /** keys a re-check finds in some other row (any state). */
  other?: string[];
  /** soft-deleted rows restored since the read. */
  restored?: string[];
  /** ids that are users.id values. */
  userIds?: string[];
  /** keys other media rows reference, by the observer of their observation. */
  otherBy?: Record<string, string>;
  /** kept (former-member) folders. */
  keptFolders?: string[];
  objects?: Record<string, R2Object[]>;
  failRefs?: boolean;
  failRemove?: string[];
  /** keys whose R2 object is already gone (quarantine answers 'gone'). */
  gone?: string[];
  /** observation ids with at least one media_files row; undefined = every uuid folder. */
  observationIds?: string[];
}

function setup(w: World) {
  const removed: string[] = [];
  const purged: string[] = [];
  const hardDeleted: string[][] = [];
  const rechecks: Array<{ key: string; excludeMediaId?: string; owner?: string | null }> = [];
  const store: GcStore = {
    softDeletedRows: () => Promise.resolve(w.soft ?? []),
    allReferencedKeys: () => w.failRefs ? Promise.reject(new Error('db')) : Promise.resolve(new Set(w.referenced ?? [])),
    isReferenced: (key, { excludeMediaId, owner }) => {
      rechecks.push({ key, excludeMediaId, ...(owner !== undefined ? { owner } : {}) });
      const by = w.otherBy?.[key];
      const counted = by !== undefined && (!owner || by === owner || by === 'former-member');
      return Promise.resolve((w.other ?? []).includes(key) || counted);
    },
    stillSoftDeleted: (id) => Promise.resolve(!(w.restored ?? []).includes(id)),
    isUserId: (id) => Promise.resolve((w.userIds ?? []).includes(id)),
    folderKept: (folder) => Promise.resolve((w.keptFolders ?? []).includes(folder)),
    hardDeleteRows: (ids) => { hardDeleted.push(ids); return Promise.resolve(ids.length); },
    observationHasMedia: (id) => Promise.resolve(w.observationIds ? w.observationIds.includes(id) : true),
  };
  const storage: GcStorage = {
    list: (prefix) => Promise.resolve(w.objects?.[prefix] ?? []),
    quarantine: (key) => {
      if ((w.failRemove ?? []).includes(key)) return Promise.reject(new Error(`R2 delete failed for ${key}`));
      if ((w.gone ?? []).includes(key)) return Promise.resolve('gone' as const);
      removed.push(key);
      return Promise.resolve('moved' as const);
    },
    purge: (key) => {
      if ((w.failRemove ?? []).includes(key)) return Promise.reject(new Error(`R2 purge failed for ${key}`));
      purged.push(key);
      return Promise.resolve();
    },
  };
  return { store, storage, removed, purged, hardDeleted, rechecks };
}

// ── mode: dry run unless explicitly asked ───────────────────────────

Deno.test('resolveMode: dry run unless the body says {"mode":"delete"}; env switches win', () => {
  assertEquals(resolveMode({}, null), 'dry_run');
  assertEquals(resolveMode({}, {}), 'dry_run');
  assertEquals(resolveMode({}, { mode: 'DELETE' }), 'dry_run');
  assertEquals(resolveMode({}, { mode: true }), 'dry_run');
  assertEquals(resolveMode({}, { mode: 'delete' }), 'delete');
  assertEquals(resolveMode({ dryRun: 'true' }, { mode: 'delete' }), 'dry_run');
  assertEquals(resolveMode({ disabled: 'true' }, { mode: 'delete' }), 'disabled');
});

Deno.test('resolveMaxDeletes: default 500, never above 500', () => {
  assertEquals(resolveMaxDeletes(undefined), 500);
  assertEquals(resolveMaxDeletes('100'), 100);
  assertEquals(resolveMaxDeletes('5000'), 500);
  assertEquals(resolveMaxDeletes('0'), 500);
});

Deno.test('resolveMaxDeletes: delete mode defaults to 50; the env can still set 1..500', () => {
  assertEquals(resolveMaxDeletes(undefined, 'delete'), 50);
  assertEquals(resolveMaxDeletes('', 'delete'), 50);
  assertEquals(resolveMaxDeletes('5000', 'delete'), 50);
  assertEquals(resolveMaxDeletes('200', 'delete'), 200);
  assertEquals(resolveMaxDeletes(undefined, 'dry_run'), 500);
});

Deno.test('dry run: nothing is removed from R2 and no row is hard-deleted, counts are reported', async () => {
  const w = setup({
    soft: [row('r1', 'observations/o1/a.jpg', 10)],
    objects: { 'observations/': [obj('observations/o9/z.jpg', 30, 500)] },
  });
  const report = await runGc({ mode: 'dry_run', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(w.hardDeleted, []);
  assertEquals(report.soft_deleted.deleted, 1);
  assertEquals(report.soft_deleted.rows_hard_deleted, 1);
  assertEquals(report.orphans['observations/'].candidates, 1);
  assertEquals(report.orphans['observations/'].bytes, 500);
});

// ── phase 1: soft-deleted ≥ 7 days ──────────────────────────────────

Deno.test('soft-deleted rows are eligible only at 7 days or more', () => {
  const rows = [row('new', 'observations/a/1.jpg', 6.9), row('edge', 'observations/a/2.jpg', 7), row('old', 'observations/a/3.jpg', 30)];
  assertEquals(eligibleSoftDeleted(rows, NOW).map((e) => e.row.id), ['edge', 'old']);
});

Deno.test('phase 1 deletes url + thumbnail, then hard-deletes the row', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 8, 'observations/o1/a-thumb.jpg')] });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed.sort(), ['observations/o1/a-thumb.jpg', 'observations/o1/a.jpg']);
  assertEquals(w.hardDeleted, [['r1']]);
  assertEquals(report.soft_deleted.rows_hard_deleted, 1);
});

Deno.test('phase 1 keeps an object another counted row references (any state); this row still goes', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 8)], other: ['observations/o1/a.jpg'] });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(w.hardDeleted, [['r1']]);
  assertEquals(report.soft_deleted.kept_other_reference, 1);
  // Asked about the row's own observer: other people's rows do not count.
  assertEquals(w.rechecks, [{ key: 'observations/o1/a.jpg', excludeMediaId: 'r1', owner: 'user-1' }]);
});

Deno.test('phase 1: a row restored since the read is left alone (objects and row)', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 8)], restored: ['r1'] });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(w.hardDeleted, []);
  assertEquals(report.soft_deleted.restored, 1);
});

Deno.test('phase 1: a restore between the re-check and the delete stops the row', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 8, 'observations/o1/t.jpg')] });
  let calls = 0;
  // still soft-deleted at the first check, restored by the second
  w.store.stillSoftDeleted = () => Promise.resolve(++calls === 1);
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(w.hardDeleted, []);
  assertEquals(report.soft_deleted.restored, 1);
});

Deno.test('phase 1: an observation folder named after another user is foreign (spoofed id)', async () => {
  const victim = 'victim-user';
  const w = setup({
    soft: [row('r1', `observations/${victim}/blob.jpg`, 400, undefined, { observation_id: victim, observer_id: 'attacker' })],
    userIds: [victim, 'attacker'],
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(report.soft_deleted.foreign_url, 1);
  // The observer's own folder is still theirs.
  const own = setup({
    soft: [row('r2', 'observations/attacker/mine.jpg', 9, undefined, { observation_id: 'obs-9', observer_id: 'attacker' })],
    userIds: ['attacker'],
  });
  await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, own.store, own.storage);
  assertEquals(own.removed, ['observations/attacker/mine.jpg']);
});

Deno.test('phase 1: another person\'s row at a removed photo does not keep it; the owner\'s or a kept row does', async () => {
  const key = 'observations/o1/a.jpg';
  const planted = setup({ soft: [row('r1', key, 8)], otherBy: { [key]: 'user-2' } });
  await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, planted.store, planted.storage);
  assertEquals(planted.removed, [key]);
  for (const by of ['user-1', 'former-member']) {
    const kept = setup({ soft: [row('r1', key, 8)], otherBy: { [key]: by } });
    await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, kept.store, kept.storage);
    assertEquals(kept.removed, [], by);
  }
});

Deno.test('phase 1: a kept folder is foreign, though no user has that id', async () => {
  // A deleted account's kept photos stay under its old id; an observation
  // can be given that id.
  const kept = 'old-account-id';
  const w = setup({
    soft: [row('r1', `observations/${kept}/other.jpg`, 9, undefined, { observation_id: kept, observer_id: 'attacker' })],
    userIds: ['attacker'],
    keptFolders: [kept],
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(report.soft_deleted.foreign_url, 1);
});

Deno.test('phase 1 never touches a URL the row does not own (other host, other folder)', async () => {
  const w = setup({
    soft: [
      row('host', 'observations/o1/a.jpg', 9, undefined, { url: 'https://evil.example/observations/o1/a.jpg' }),
      row('map', 'observations/o2/b.jpg', 9, undefined, { url: URL_OF('maps/mx.pmtiles') }),
      row('other', 'observations/o3/c.jpg', 9, undefined, { url: URL_OF('observations/someone-else/c.jpg') }),
    ],
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assertEquals(report.soft_deleted.foreign_url, 3);
  assertEquals(w.hardDeleted, [['host', 'map', 'other']]);
});

Deno.test('ownedKey: own observation or observer folder on the R2 host, nothing else', () => {
  const owner = { observation_id: 'obs-1', observer_id: 'user-1' };
  assertEquals(ownedKey(URL_OF('observations/obs-1/a.jpg'), owner), { key: 'observations/obs-1/a.jpg', via: 'observation', folderId: 'obs-1' });
  assertEquals(ownedKey(URL_OF('observations/user-1/a.jpg'), owner), { key: 'observations/user-1/a.jpg', via: 'observer', folderId: 'user-1' });
  assertEquals(ownedKey('observations/obs-1/a.jpg', owner)?.key, 'observations/obs-1/a.jpg');
  assertEquals(ownedKey(URL_OF('observations/obs-2/a.jpg'), owner), null);
  assertEquals(ownedKey(URL_OF('avatars/user-1/me.png'), owner), null);
  assertEquals(ownedKey(URL_OF('observations/obs-1/../obs-2/a.jpg'), owner), null);
  assertEquals(ownedKey('observations/obs-1/../obs-2/a.jpg', owner), null);
  assertEquals(ownedKey('https://media.rastrum.org.evil.example/observations/obs-1/a.jpg', owner), null);
  assertEquals(ownedKey(URL_OF('observations/obs-1/a.jpg'), { observation_id: null, observer_id: null }), null);
});

Deno.test('phase 1: an R2 failure keeps the row for the next run', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 8)], failRemove: ['observations/o1/a.jpg'] });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.hardDeleted, []);
  assertEquals(report.soft_deleted.errors, 1);
});

// ── phase 2: no row at all and ≥ 7 days old ─────────────────────────

Deno.test('orphanCandidates: referenced and too-new (< 30 days) objects are never candidates', () => {
  const plan = orphanCandidates(
    [obj('observations/a/ref.jpg', 90), obj('observations/a/new.jpg', 29), obj('observations/a/old.jpg', 30)],
    new Set(['observations/a/ref.jpg']),
    NOW,
  );
  assertEquals(plan.candidates.map((o) => o.key), ['observations/a/old.jpg']);
  assertEquals(plan.referenced, 1);
  assertEquals(plan.tooNew, 1);
});

Deno.test('resolveOrphanMinDays: default 30, never below 7', () => {
  assertEquals(resolveOrphanMinDays(undefined), 30);
  assertEquals(resolveOrphanMinDays('14'), 14);
  assertEquals(resolveOrphanMinDays('3'), 30);
  assertEquals(resolveOrphanMinDays('x'), 30);
});

Deno.test('phase 2 deletes old unreferenced objects and keeps one a re-check finds', async () => {
  const w = setup({
    referenced: ['avatars/u1/me.jpg'],
    other: [`observations/${OF}/raced.jpg`],
    objects: {
      'observations/': [obj(`observations/${OF}/orphan.jpg`, 30), obj(`observations/${OF}/raced.jpg`, 30), obj('observations/o3/fresh.jpg', 1)],
      'avatars/': [obj('avatars/u1/me.jpg', 300), obj('avatars/u2/old.jpg', 300)],
    },
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed.sort(), ['avatars/u2/old.jpg', `observations/${OF}/orphan.jpg`]);
  assertEquals(report.orphans['observations/'].kept_on_recheck, 1);
  assertEquals(report.orphans['observations/'].too_new, 1);
  assertEquals(report.orphans['avatars/'].referenced, 1);
});

Deno.test('phase 2 fails closed: no reference set, nothing in phase 2 is deleted', async () => {
  const w = setup({ failRefs: true, objects: { 'observations/': [obj('observations/o1/x.jpg', 99)] } });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, []);
  assert(report.aborted.includes('orphans'));
});

// ── cap per run ─────────────────────────────────────────────────────

Deno.test('at most maxDeletes objects per run, phase 1 first, capped is reported', async () => {
  const w = setup({
    soft: [row('r1', 'observations/s/1.jpg', 9), row('r2', 'observations/s/2.jpg', 9)],
    objects: { 'observations/': ['a', 'b', 'c', 'd'].map((k) => obj(`observations/${OF}/${k}.jpg`, 30)) },
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 3 }, w.store, w.storage);
  assertEquals(w.removed.length, 3);
  assert(w.removed.includes('observations/s/1.jpg') && w.removed.includes('observations/s/2.jpg'));
  assertEquals(report.capped, true);
});

// ── reference reading ───────────────────────────────────────────────

Deno.test('fetchAllPages reads past PostgREST\'s page limit and throws on an error', async () => {
  const all = Array.from({ length: 2500 }, (_, i) => i);
  const pages: Array<[number, number]> = [];
  const rows = await fetchAllPages<number>((from, to) => {
    pages.push([from, to]);
    return Promise.resolve({ data: all.slice(from, to + 1), error: null });
  }, 1000);
  assertEquals(rows.length, 2500);
  assertEquals(pages, [[0, 999], [1000, 1999], [2000, 2999]]);
  await assertRejects(() => fetchAllPages(() => Promise.resolve({ data: null, error: { message: 'x' } })));
});

Deno.test('keysFromUrl finds the key behind any host, path prefix or query string', () => {
  assertEquals(keysFromUrl('https://media.rastrum.org/observations/o/a.jpg'), ['observations/o/a.jpg']);
  assert(keysFromUrl('https://x.supabase.co/storage/v1/object/public/avatars/u/me.png?v=3').includes('avatars/u/me.png'));
  assertEquals(keysFromUrl('observations/o/b.jpg'), ['observations/o/b.jpg']);
});

// ── output never carries keys or URLs ───────────────────────────────

Deno.test('the report holds counts only, never an object key', async () => {
  const keys = ['observations/o1/secret-a.jpg', 'avatars/u9/secret-b.jpg'];
  const w = setup({
    soft: [row('r1', keys[0], 9)],
    objects: { 'avatars/': [obj(keys[1], 99)] },
    failRemove: [keys[1]],
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  const text = JSON.stringify(report);
  for (const k of keys) assert(!text.includes(k), `report leaks ${k}`);
  assert(!/rastrum|https?:\/\//i.test(text), 'report contains a URL or a domain');
});

// ── handler gate ────────────────────────────────────────────────────

Deno.test('handler: no X-Cron-Secret → 403; kill switch → skipped; missing env → 500', async () => {
  const saved = ['CRON_SECRET', 'GC_ORPHAN_MEDIA_DISABLED', 'R2_BUCKET_NAME'].map((k) => [k, Deno.env.get(k)] as const);
  try {
    Deno.env.set('CRON_SECRET', 'expected');
    const denied = await handler(new Request('http://localhost/', { method: 'POST' }));
    assertEquals(denied.status, 403);
    await denied.body?.cancel();

    Deno.env.set('GC_ORPHAN_MEDIA_DISABLED', 'true');
    const off = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'expected' }, body: '{"mode":"delete"}' }));
    assertEquals((await off.json()).reason, 'kill_switch');

    Deno.env.delete('GC_ORPHAN_MEDIA_DISABLED');
    Deno.env.delete('R2_BUCKET_NAME');
    const unconfigured = await handler(new Request('http://localhost/', { method: 'POST', headers: { 'x-cron-secret': 'expected' } }));
    assertEquals(unconfigured.status, 500);
    await unconfigured.body?.cancel();
  } finally {
    for (const [k, v] of saved) if (v === undefined) Deno.env.delete(k); else Deno.env.set(k, v);
  }
});

// ── Supabase-backed store against a fake PostgREST ──────────────────

import { createClient } from '@supabase/supabase-js';
import { supabaseStore } from './index.ts';

async function withPostgrest<T>(
  respond: (u: URL, req: Request) => Response,
  fn: (store: GcStore, seen: URL[]) => Promise<T>,
): Promise<T> {
  const seen: URL[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const u = new URL(req.url);
    seen.push(u);
    return Promise.resolve(respond(u, req));
  };
  try {
    const db = createClient('http://pg.test', 'k', { auth: { persistSession: false, autoRefreshToken: false } });
    return await fn(supabaseStore(db), seen);
  } finally {
    globalThis.fetch = original;
  }
}

const countResponse = (n: number) => new Response(null, { status: 200, headers: { 'content-range': `*/${n}` } });

Deno.test('store.isReferenced: every row in any state counts, except the excluded media row', async () => {
  const key = 'observations/o1/a_b.jpg';
  await withPostgrest(
    (u) => countResponse(u.pathname === '/rest/v1/users' ? 1 : 0),
    async (store, seen) => {
      assertEquals(await store.isReferenced(key, { excludeMediaId: 'r1' }), true);
      const media = seen.filter((u) => u.pathname === '/rest/v1/media_files');
      assertEquals(media.length, 2);
      for (const u of media) {
        assertEquals(u.searchParams.get('id'), 'neq.r1');
        assert(!u.searchParams.has('deleted_at'), 'soft-deleted rows must count too');
      }
      const users = seen.find((u) => u.pathname === '/rest/v1/users')!;
      assertEquals(users.searchParams.get('avatar_url'), 'like.%observations/o1/a\\_b.jpg%');
    },
  );
  await withPostgrest(() => countResponse(0), async (store, seen) => {
    assertEquals(await store.isReferenced(key, {}), false);
    assert(seen.every((u) => !u.searchParams.has('id')));
  });
});

Deno.test('store: restore check and hard delete both require deleted_at at or before the cutoff', async () => {
  const cutoff = new Date('2026-12-13T12:00:00Z');
  await withPostgrest(() => countResponse(1), async (store, seen) => {
    assertEquals(await store.stillSoftDeleted('r1', cutoff), true);
    await store.hardDeleteRows(['r1', 'r2'], cutoff);
    for (const u of seen) {
      const filters = u.searchParams.getAll('deleted_at');
      assert(filters.includes('not.is.null'), u.search);
      assert(filters.some((f) => f.startsWith('lte.2026-12-13')), u.search);
    }
    assertEquals(seen.length, 2);
  });
  await withPostgrest(() => countResponse(0), async (store) => {
    assertEquals(await store.stillSoftDeleted('r1', cutoff), false);
  });
});

Deno.test('store.isReferenced with an owner counts only that observer\'s and kept media rows', async () => {
  const seen: string[] = [];
  await withPostgrest((u) => {
    if (u.pathname === '/rest/v1/media_files') seen.push(u.search);
    return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
  }, async (store) => {
    assertEquals(await store.isReferenced('observations/a/b.jpg', { excludeMediaId: 'r1', owner: 'user-1' }), false);
    await store.isReferenced('observations/a/b.jpg', {});
  });
  const withOwner = seen.slice(0, 2).map(decodeURIComponent);
  for (const q of withOwner) {
    assert(q.includes('observations!inner(observer_id)'), q);
    assert(q.includes('observations.observer_id=in.(user-1,f0000000-0000-4000-8000-000000000001)'), q);
  }
  // Without an owner (the orphan re-check) every row counts.
  for (const q of seen.slice(2).map(decodeURIComponent)) assert(!q.includes('observer_id'), q);
});

Deno.test('store.isReferenced: a failed re-check throws instead of saying "unreferenced"', async () => {
  await withPostgrest(
    () => new Response('{"message":"x"}', { status: 500, headers: { 'content-type': 'application/json' } }),
    async (store) => {
      await assertRejects(() => store.isReferenced('observations/a/b.jpg', {}));
    },
  );
});

Deno.test('store: a response without a count fails closed (no "unreferenced", no "not a user")', async () => {
  await withPostgrest(() => new Response(null, { status: 200 }), async (store) => {
    await assertRejects(() => store.isReferenced('observations/a/b.jpg', {}));
    await assertRejects(() => store.isUserId('u'));
    await assertRejects(() => store.stillSoftDeleted('r1', new Date()));
  });
});

Deno.test('store.allReferencedKeys pages through every table and throws on an error', async () => {
  const media = Array.from({ length: 1500 }, (_, i) => ({ url: `https://media.rastrum.org/observations/o/${i}.jpg`, thumbnail_url: null }));
  await withPostgrest((u, req) => {
    if (u.pathname === '/rest/v1/media_files') {
      const [from, to] = (req.headers.get('range') ?? u.searchParams.get('offset') ?? '0-999').split('-').map(Number);
      const offset = Number(u.searchParams.get('offset') ?? from);
      const limit = Number(u.searchParams.get('limit') ?? (to - from + 1));
      return new Response(JSON.stringify(media.slice(offset, offset + limit)), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/rest/v1/users') {
      return new Response(JSON.stringify([{ avatar_url: 'https://media.rastrum.org/avatars/u/me.png?v=2' }]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
  }, async (store) => {
    const keys = await store.allReferencedKeys();
    assert(keys.has('observations/o/0.jpg'));
    assert(keys.has('observations/o/1499.jpg'), 'second page read');
    assert(keys.has('avatars/u/me.png'));
  });
  await withPostgrest(
    (u) => u.pathname === '/rest/v1/badges'
      ? new Response('{"message":"x"}', { status: 500, headers: { 'content-type': 'application/json' } })
      : new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } }),
    async (store) => { await assertRejects(() => store.allReferencedKeys()); },
  );
});

// ── R2 signing, endpoint and listing (why every list aborted) ───────

import { errorClass, listR2Objects, parseListPage, R2Error, resolveR2Endpoint, rfc3986, s3ErrorCode, signR2, type R2Config } from './index.ts';

const CFG: R2Config = {
  endpoint: 'https://acct123.r2.cloudflarestorage.com',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  bucketName: 'rastrum-media',
};
const SIGNED_AT = new Date('2026-12-20T19:53:30Z');
const sigOf = (h: Record<string, string>) => h.Authorization.split('Signature=')[1];

// Reference signatures computed with botocore (S3SigV4Auth, region auto,
// payload hash of the empty body) for the same requests. The first run in
// production aborted on both list calls: the old signer sent the query in
// insertion order (list-type, prefix, max-keys) while SigV4 signs it sorted.
Deno.test('signR2 matches botocore for ListObjectsV2 (sorted query)', async () => {
  const { url, headers } = await signR2(CFG, 'GET', '', { 'list-type': '2', prefix: 'observations/', 'max-keys': '1000' }, SIGNED_AT);
  assertEquals(url, 'https://acct123.r2.cloudflarestorage.com/rastrum-media?list-type=2&max-keys=1000&prefix=observations%2F');
  assertEquals(headers['x-amz-date'], '20261220T195330Z');
  assertEquals(sigOf(headers), 'b5fc592fc234439a9f01d6c6a77b0f094ca17f2aa7e2375e3f6e545c969ac02c');
});

Deno.test('signR2 matches botocore with a continuation token', async () => {
  const { headers } = await signR2(CFG, 'GET', '', { 'list-type': '2', prefix: 'avatars/', 'max-keys': '1000', 'continuation-token': 'abc+def=' }, SIGNED_AT);
  assertEquals(sigOf(headers), '493c411012378d918239f5eda69bd71daf0579c833785e5be8bb2fa7c4351cee');
});

Deno.test("signR2 matches botocore for DELETE with !'() in the key", async () => {
  const { url, headers } = await signR2(CFG, 'DELETE', 'observations/o1/a b(c)!.jpg', {}, SIGNED_AT);
  assertEquals(url, 'https://acct123.r2.cloudflarestorage.com/rastrum-media/observations/o1/a%20b%28c%29%21.jpg');
  assertEquals(sigOf(headers), '4a3081e29cf760a928f6235be3a1a8470cafa703aaf4c9f9590ba1db6f99edb3');
});

Deno.test('rfc3986 encodes what encodeURIComponent leaves', () => {
  assertEquals(rfc3986("a!b'c(d)e*"), 'a%21b%27c%28d%29e%2A');
});

Deno.test('resolveR2Endpoint: R2_ENDPOINT_URL wins (same as get-upload-url), else the account endpoint', () => {
  const env = (o: Record<string, string>) => (k: string) => o[k];
  assertEquals(resolveR2Endpoint(env({ R2_ENDPOINT_URL: 'https://acct.eu.r2.cloudflarestorage.com/', CF_ACCOUNT_ID: 'x' })), 'https://acct.eu.r2.cloudflarestorage.com');
  assertEquals(resolveR2Endpoint(env({ CF_ACCOUNT_ID: 'acct' })), 'https://acct.r2.cloudflarestorage.com');
  assertEquals(resolveR2Endpoint(env({ R2_ACCOUNT_ID: 'a1', CF_ACCOUNT_ID: 'a2' })), 'https://a1.r2.cloudflarestorage.com');
  assertEquals(resolveR2Endpoint(env({ R2_ENDPOINT_URL: 'http://insecure.example' })), null);
  assertEquals(resolveR2Endpoint(env({})), null);
});

Deno.test('parseListPage: per-object parsing, XML entities, truncation', () => {
  const xml = `<ListBucketResult><IsTruncated>true</IsTruncated>
    <Contents><Key>observations/o1/a&amp;b.jpg</Key><LastModified>2026-11-01T00:00:00.000Z</LastModified><Size>12</Size></Contents>
    <Contents><Key>observations/o2/c.jpg</Key><Size>5</Size><LastModified>2026-10-01T00:00:00.000Z</LastModified></Contents>
    <NextContinuationToken>tok&amp;1</NextContinuationToken></ListBucketResult>`;
  const page = parseListPage(xml);
  assertEquals(page.objects.map((o) => [o.key, o.size]), [['observations/o1/a&b.jpg', 12], ['observations/o2/c.jpg', 5]]);
  assertEquals(page.objects[1].lastModified?.toISOString(), '2026-10-01T00:00:00.000Z');
  assertEquals(page.nextToken, 'tok&1');
  assertEquals(parseListPage('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>').nextToken, null);
});

Deno.test('listR2Objects: a 403 becomes R2Error(status, S3 code), with no key or URL in it', async () => {
  const fake = () => Promise.resolve(new Response(
    '<Error><Code>SignatureDoesNotMatch</Code><Message>for observations/secret.jpg at https://acct/x</Message></Error>',
    { status: 403 },
  ));
  let caught: unknown;
  try { await listR2Objects(CFG, 'observations/', fake as typeof fetch); } catch (e) { caught = e; }
  assert(caught instanceof R2Error);
  assertEquals([caught.status, caught.code], [403, 'SignatureDoesNotMatch']);
  assert(!/secret|https?:/.test(caught.message), caught.message);
  assertEquals(s3ErrorCode('<Error><Code>Access Denied</Code></Error>'), 'unknown');
});

Deno.test('listR2Objects follows continuation tokens', async () => {
  const pages = [
    '<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>observations/a.jpg</Key><Size>1</Size></Contents><NextContinuationToken>t2</NextContinuationToken></ListBucketResult>',
    '<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>observations/b.jpg</Key><Size>1</Size></Contents></ListBucketResult>',
  ];
  const urls: string[] = [];
  const fake = (u: string) => { urls.push(u); return Promise.resolve(new Response(pages[urls.length - 1])); };
  const objs = await listR2Objects(CFG, 'observations/', fake as unknown as typeof fetch);
  assertEquals(objs.map((o) => o.key), ['observations/a.jpg', 'observations/b.jpg']);
  assert(urls[1].includes('continuation-token=t2'));
});

Deno.test('runGc records why a phase aborted: fixed label, status, code', async () => {
  const w = setup({ objects: {} });
  w.storage.list = (prefix) => Promise.reject(prefix === 'avatars/' ? new R2Error(404, 'NoSuchBucket') : new R2Error(403, 'AccessDenied'));
  const report = await runGc({ mode: 'dry_run', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(report.abort_details, [
    { phase: 'list:observations/', status: 403, code: 'AccessDenied' },
    { phase: 'list:avatars/', status: 404, code: 'NoSuchBucket' },
    { phase: 'list:trash/', status: 403, code: 'AccessDenied' },
  ]);
  assertEquals(errorClass(new Error('reference read failed')), { status: 0, code: 'db_read' });
  assertEquals(errorClass('weird'), { status: 0, code: 'unknown' });
});

// ── step 2: quarantine to trash/, purge after 30 days ───────────────

import { copyR2Object, expiredTrash, purgeR2Object, quarantineR2Object, trashKeyFor } from './index.ts';

Deno.test('an object with no LastModified or Size is kept, never treated as 1970', () => {
  const objects: R2Object[] = [
    { key: 'observations/a/no-date.jpg', lastModified: null, size: 10 },
    { key: 'observations/a/bad-date.jpg', lastModified: new Date('nope'), size: 10 },
    { key: 'observations/a/no-size.jpg', lastModified: daysAgo(90), size: null },
    obj('observations/a/old.jpg', 90, 7),
  ];
  const plan = orphanCandidates(objects, new Set(), NOW);
  assertEquals(plan.candidates.map((o) => o.key), ['observations/a/old.jpg']);
  assertEquals([plan.unknownAge, plan.unknownSize], [2, 1]);
  const trash = expiredTrash([{ key: 'trash/2026-01-01/x/observations/a.jpg', lastModified: null, size: 1 }], NOW);
  assertEquals([trash.expired.length, trash.unknownAge], [0, 1]);
});

Deno.test('parseListPage: a missing or invalid date or size is null', () => {
  const xml = '<ListBucketResult><IsTruncated>false</IsTruncated>'
    + '<Contents><Key>observations/a.jpg</Key></Contents>'
    + '<Contents><Key>observations/b.jpg</Key><LastModified>garbage</LastModified><Size>x</Size></Contents>'
    + '</ListBucketResult>';
  const { objects } = parseListPage(xml);
  assertEquals(objects.map((o) => [o.lastModified, o.size]), [[null, null], [null, null]]);
});

Deno.test('trash/ objects are purged at 30 days or more, only under trash/', () => {
  const objects = [
    obj('trash/2026-11-01/aa/observations/o/old.jpg', 30),
    obj('trash/2026-11-01/bb/observations/o/new.jpg', 29),
    obj('observations/o/not-trash.jpg', 400),
  ];
  assertEquals(expiredTrash(objects, NOW).expired.map((o) => o.key), ['trash/2026-11-01/aa/observations/o/old.jpg']);
});

Deno.test('trash age is the later of the move date in the key and LastModified', () => {
  // Moved today but the copy kept the source's old LastModified: not expired.
  const keptOldDate = obj('trash/2026-12-20/aa/observations/o/a.jpg', 90);
  // Old move date, fresh LastModified: not expired either.
  const freshCopy = obj('trash/2026-10-01/bb/observations/o/b.jpg', 1);
  const both = obj('trash/2026-10-01/cc/observations/o/c.jpg', 90);
  const noDate = obj('trash/zzz/dd/observations/o/d.jpg', 90);
  const plan = expiredTrash([keptOldDate, freshCopy, both, noDate], NOW);
  assertEquals(plan.expired.map((o) => o.key), [both.key]);
  assertEquals(plan.unknownAge, 1);
});

Deno.test('runGc purges expired trash in delete mode under its own cap, counts only in a dry run', async () => {
  const objects = {
    'observations/': [obj(`observations/${OF}/orphan.jpg`, 40, 5)],
    'trash/': [obj('trash/2026-10-01/aa/observations/o/x.jpg', 60, 3), obj('trash/2026-12-19/bb/observations/o/y.jpg', 1, 3)],
  };
  const live = setup({ objects });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, live.store, live.storage);
  assertEquals(live.removed, [`observations/${OF}/orphan.jpg`]);
  assertEquals(live.purged, ['trash/2026-10-01/aa/observations/o/x.jpg']);
  assertEquals(report.trash, { scanned: 2, unknown_age: 0, expired: 1, bytes: 3, purged: 1, errors: 0, capped: false });

  const dry = setup({ objects });
  const dr = await runGc({ mode: 'dry_run', now: NOW, maxDeletes: 500 }, dry.store, dry.storage);
  assertEquals([dry.removed, dry.purged], [[], []]);
  assertEquals(dr.trash.purged, 1);

  // The purge has its own budget: a full run of moves does not starve it.
  const busy = setup({ objects: { ...objects, 'observations/': [obj(`observations/${OF}/a.jpg`, 40), obj(`observations/${OF}/b.jpg`, 40)] } });
  const br = await runGc({ mode: 'delete', now: NOW, maxDeletes: 1 }, busy.store, busy.storage);
  assertEquals([busy.removed.length, busy.purged.length, br.capped, br.trash.capped], [1, 1, true, false]);

  const many = setup({ objects: { 'trash/': [obj('trash/2026-11-01/a/observations/x/1.jpg', 40), obj('trash/2026-11-01/b/observations/x/2.jpg', 40)] } });
  const mr = await runGc({ mode: 'delete', now: NOW, maxDeletes: 1 }, many.store, many.storage);
  assertEquals([many.purged.length, mr.trash.capped, mr.capped], [1, true, true]);
});

const OBS = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const USER = '77777777-2222-4333-8444-555555555555';

import { MAX_ORPHAN_CHECKS } from './index.ts';

Deno.test('an orphan whose folder is not an observation with media rows is kept for 180 days: it may be waiting to sync', async () => {
  const w = setup({
    observationIds: [OBS],
    userIds: [USER],
    objects: {
      'observations/': [
        obj(`observations/${OBS}/synced.jpg`, 40),
        obj(`observations/${OTHER}/pending.jpg`, 40),
        obj('observations/not-a-uuid/pending.jpg', 40),
        obj(`observations/${OTHER}/abandoned.jpg`, 180),
        obj(`observations/${USER}/cli.jpg`, 40),
      ],
    },
  });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed.sort(), [`observations/${OBS}/synced.jpg`, `observations/${OTHER}/abandoned.jpg`, `observations/${USER}/cli.jpg`].sort());
  assertEquals(report.orphans['observations/'].pending_sync, 2);
});

Deno.test('phase 2 examines at most MAX_ORPHAN_CHECKS candidates per run, kept ones included', async () => {
  const kept = Array.from({ length: MAX_ORPHAN_CHECKS + 5 }, (_, i) => obj(`observations/${OTHER}/${i}.jpg`, 40));
  const w = setup({ observationIds: [], objects: { 'observations/': kept, 'avatars/': [obj('avatars/u/x.png', 40)] } });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(report.orphans['observations/'].pending_sync, MAX_ORPHAN_CHECKS);
  assertEquals([w.removed, report.capped], [[], true]);
});

Deno.test('avatars/ orphans do not wait for a sync', async () => {
  const w = setup({ observationIds: [], objects: { 'avatars/': [obj('avatars/u1/old.png', 40)] } });
  await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.removed, ['avatars/u1/old.png']);
});

Deno.test('a soft-deleted row whose object is already gone is still hard-deleted', async () => {
  const w = setup({ soft: [row('r1', 'observations/o1/a.jpg', 10)], gone: ['observations/o1/a.jpg'] });
  const report = await runGc({ mode: 'delete', now: NOW, maxDeletes: 500 }, w.store, w.storage);
  assertEquals(w.hardDeleted, [['r1']]);
  assertEquals([report.soft_deleted.already_gone, report.soft_deleted.deleted, report.soft_deleted.errors], [1, 0, 0]);
});

Deno.test('trashKeyFor: trash/<date>/<random>/<original key>; the random part is 16 hex', () => {
  assertEquals(trashKeyFor('observations/o1/a.jpg', NOW, () => 'r'), 'trash/2026-12-20/r/observations/o1/a.jpg');
  assert(/^trash\/2026-12-20\/[0-9a-f]{16}\/avatars\/u\/x\.png$/.test(trashKeyFor('avatars/u/x.png', NOW)));
});

// botocore reference for CopyObject: PUT to the trash key with the source
// header signed (SignedHeaders includes x-amz-copy-source).
Deno.test('copyR2Object signs x-amz-copy-source exactly like botocore', async () => {
  let seen: { url: string; headers: Record<string, string> } | null = null;
  const fake = (url: string, init: RequestInit) => {
    seen = { url, headers: init.headers as Record<string, string> };
    return Promise.resolve(new Response('<CopyObjectResult><ETag>"e"</ETag></CopyObjectResult>'));
  };
  await copyR2Object(CFG, 'observations/o1/a b.jpg', 'trash/2026-12-20/0123456789abcdef/observations/o1/a b.jpg',
    fake as unknown as typeof fetch, new Date('2026-12-20T20:12:00Z'));
  const s = seen as unknown as { url: string; headers: Record<string, string> };
  assertEquals(s.url, 'https://acct123.r2.cloudflarestorage.com/rastrum-media/trash/2026-12-20/0123456789abcdef/observations/o1/a%20b.jpg');
  assertEquals(s.headers['x-amz-copy-source'], '/rastrum-media/observations/o1/a%20b.jpg');
  assert(s.headers.Authorization.includes('SignedHeaders=host;x-amz-content-sha256;x-amz-copy-source;x-amz-date'));
  assertEquals(sigOf(s.headers), '6a6d856f6031453717988de8796a7e486cea459c4e5d434c890ab09ad082b715');
});

function r2Fake(copyReply: () => Response) {
  const calls: string[] = [];
  const fake = (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname}`);
    return Promise.resolve(init.method === 'PUT' ? copyReply() : new Response(null, { status: 204 }));
  };
  return { calls, fake: fake as unknown as typeof fetch };
}

Deno.test('quarantine copies to trash first, then deletes the original', async () => {
  const f = r2Fake(() => new Response('<CopyObjectResult></CopyObjectResult>'));
  assertEquals(await quarantineR2Object(CFG, 'observations/o1/a.jpg', NOW, f.fake, () => 'r'), 'moved');
  assertEquals(f.calls, ['PUT /rastrum-media/trash/2026-12-20/r/observations/o1/a.jpg', 'DELETE /rastrum-media/observations/o1/a.jpg']);
});

Deno.test('quarantine never deletes the original when the copy fails, even a 200 with <Error>', async () => {
  for (const reply of [
    () => new Response('<Error><Code>InternalError</Code></Error>', { status: 200 }),
    () => new Response('<Error><Code>AccessDenied</Code></Error>', { status: 403 }),
    () => new Response('', { status: 200 }),
  ]) {
    const f = r2Fake(reply);
    await assertRejects(() => quarantineR2Object(CFG, 'observations/o1/a.jpg', NOW, f.fake, () => 'r'), R2Error);
    assert(f.calls.length > 0 && f.calls.every((c) => c.startsWith('PUT ')), f.calls.join(','));
  }
});

Deno.test('quarantine: a copy whose source is missing (404 NoSuchKey) is "gone", without retries or a delete', async () => {
  const f = r2Fake(() => new Response('<Error><Code>NoSuchKey</Code></Error>', { status: 404 }));
  assertEquals(await quarantineR2Object(CFG, 'observations/o1/a.jpg', NOW, f.fake, () => 'r'), 'gone');
  assertEquals(f.calls, ['PUT /rastrum-media/trash/2026-12-20/r/observations/o1/a.jpg']);
  const b = r2Fake(() => new Response('<Error><Code>NoSuchBucket</Code></Error>', { status: 404 }));
  await assertRejects(() => quarantineR2Object(CFG, 'observations/o1/a.jpg', NOW, b.fake, () => 'r'), R2Error, 'NoSuchBucket');
});

Deno.test('quarantine and purge refuse keys outside their prefixes, without any request', async () => {
  const f = r2Fake(() => new Response('<CopyObjectResult/>'));
  for (const key of ['trash/2026-01-01/r/observations/a.jpg', 'exports/x.zip', 'observations/../exports/x.zip', '']) {
    await assertRejects(() => quarantineR2Object(CFG, key, NOW, f.fake), R2Error, 'forbidden_prefix');
  }
  for (const key of ['observations/o1/a.jpg', 'avatars/u/a.png', 'trash/../observations/a.jpg']) {
    await assertRejects(() => purgeR2Object(CFG, key, f.fake), R2Error, 'forbidden_prefix');
  }
  assertEquals(f.calls, []);
  await purgeR2Object(CFG, 'trash/2026-01-01/r/observations/a.jpg', f.fake);
  assertEquals(f.calls, ['DELETE /rastrum-media/trash/2026-01-01/r/observations/a.jpg']);
});
