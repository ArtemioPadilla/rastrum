import { assertEquals } from '@std/assert';
import {
  drainQueue, drainRow, MAX_ATTEMPTS, objectName, parseMoveValue, storageCopyOutcome, validQueueValue, type DrainOps, type QueueRow,
} from './account-deletion.ts';
import type { SupabaseClient } from '@supabase/supabase-js';

const U = '11111111-1111-4111-8111-111111111111';
const B1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

Deno.test('validQueueValue: only keys in a user or observation folder, share cards, and a user id', () => {
  assertEquals(validQueueValue('r2_object', `avatars/${U}/me.jpg`), true);
  assertEquals(validQueueValue('r2_object', `observations/${U}/a/b.jpg`), true);
  assertEquals(validQueueValue('r2_object', `og/${U}.png`), true);
  assertEquals(validQueueValue('r2_object', `observations/${U}/../other/x.jpg`), false);
  assertEquals(validQueueValue('r2_object', `trash/${U}/x.jpg`), false);
  assertEquals(validQueueValue('r2_object', `observations/${U}/`), false);
  assertEquals(validQueueValue('r2_object', `avatars/not-a-uuid/x.jpg`), false);
  assertEquals(validQueueValue('r2_object', `og/${U}.png/extra`), false);
  assertEquals(validQueueValue('auth_user', U), true);
  assertEquals(validQueueValue('auth_user', `${U} OR 1=1`), false);
  assertEquals(validQueueValue('r2_prefix', `avatars/${U}/`), false);
});

function fakeOps(fail: { keys?: boolean; auth?: boolean; forget?: boolean } = {}) {
  const done: string[] = [];
  const forgot: string[] = [];
  const ops: DrainOps = {
    deleteKeys: (keys) => fail.keys ? Promise.reject(new Error('x')) : (done.push(...keys), Promise.resolve()),
    deleteStorageKeys: (keys) => (done.push(...keys.map((k) => `storage:${k}`)), Promise.resolve()),
    deleteAuthUser: (id) => fail.auth ? Promise.reject(new Error('x')) : (done.push(`auth:${id}`), Promise.resolve()),
    forgetActor: (id) => fail.forget ? Promise.reject(new Error('x')) : (forgot.push(id), Promise.resolve()),
    copyObject: () => Promise.resolve('copied' as const),
    pointMediaAt: () => Promise.resolve('moved' as const),
    stillReferenced: () => Promise.resolve(false),
    enqueue: () => Promise.resolve(),
  };
  return { ops, done, forgot };
}

Deno.test('drainRow: a value of the wrong shape is never acted on', async () => {
  const { ops, done } = fakeOps();
  let code = '';
  try { await drainRow({ id: 1, batch: B1, kind: 'r2_object', value: 'trash/x', attempts: 0 }, ops); } catch (e) { code = (e as Error).message; }
  assertEquals(code, 'bad_value');
  assertEquals(done, []);
});

function fakeDb(rows: QueueRow[], opts: { readFails?: boolean } = {}) {
  const store = [...rows];
  const deleted: number[] = [];
  const notes: Array<{ id: number; patch: Record<string, unknown> }> = [];
  const db = {
    from: () => {
      let head = false;
      let batch: string | null = null;
      let below = Infinity;
      let orAuth = '';
      const chain = {
        select: (_cols: string, o?: { head?: boolean }) => { head = Boolean(o?.head); return chain; },
        order: () => chain,
        limit: () => chain,
        eq: (c: string, v: unknown) => { if (c === 'batch') batch = String(v); return chain; },
        neq: () => chain,
        lt: (c: string, v: number) => { if (c === 'attempts') below = v; return chain; },
        or: (f: string) => { orAuth = f; return chain; },
        delete: () => ({ eq: (_c: string, id: number) => {
          deleted.push(id);
          store.splice(store.findIndex((r) => r.id === id), 1);
          return Promise.resolve({ error: null });
        } }),
        update: (patch: Record<string, unknown>) => ({ eq: (_c: string, id: number) => { notes.push({ id, patch }); return Promise.resolve({ error: null }); } }),
        then: (r: (v: unknown) => unknown) => {
          if (head) {
            const count = store.filter((x) => x.batch === batch && x.kind !== 'auth_user' && x.attempts < below).length;
            return Promise.resolve({ count, error: null }).then(r);
          }
          return Promise.resolve(opts.readFails ? { data: null, error: { message: 'down' } }
            : { data: store.filter((x) => {
              const m = /^kind\.eq\.auth_user,attempts\.lt\.(\d+)$/.exec(orAuth);
              return x.attempts < below && (!m || x.kind === 'auth_user' || x.attempts < Number(m[1]));
            }), error: null }).then(r);
        },
      };
      return chain;
    },
  } as unknown as SupabaseClient;
  return { db, deleted, notes };
}

Deno.test('drainQueue: the auth account goes last, and only once its batch\'s objects are gone', async () => {
  const rows: QueueRow[] = [
    { id: 1, batch: B1, kind: 'auth_user', value: U, attempts: 0 },
    { id: 2, batch: B1, kind: 'r2_object', value: `avatars/${U}/a.jpg`, attempts: 0 },
    { id: 3, batch: B2, kind: 'auth_user', value: U.replace(/1/g, '2'), attempts: 0 },
  ];
  const { db, deleted } = fakeDb(rows);
  const { ops, done } = fakeOps();
  const r = await drainQueue(db, ops);
  assertEquals(done, [`avatars/${U}/a.jpg`, `auth:${U}`, `auth:${U.replace(/1/g, '2')}`]);
  assertEquals(deleted, [2, 1, 3]);
  assertEquals([r.done, r.failed, r.objects_deleted], [3, 0, 1]);
});

Deno.test('drainQueue: an object that fails keeps its row (attempts, code) and holds back that account', async () => {
  const rows: QueueRow[] = [
    { id: 1, batch: B1, kind: 'r2_object', value: `avatars/${U}/a.jpg`, attempts: 2 },
    { id: 2, batch: B1, kind: 'auth_user', value: U, attempts: 0 },
  ];
  const { db, deleted, notes } = fakeDb(rows);
  const { ops, done } = fakeOps({ keys: true });
  const r = await drainQueue(db, ops);
  assertEquals(done, []);
  assertEquals(deleted, []);
  assertEquals(notes, [{ id: 1, patch: { attempts: 3, last_error: 'r2_delete_failed' } }]);
  assertEquals([r.done, r.failed, r.waiting], [0, 1, 1]);
});

Deno.test('drainQueue: an unreadable queue is reported, not taken for empty', async () => {
  const { db } = fakeDb([], { readFails: true });
  const r = await drainQueue(db, fakeOps().ops);
  assertEquals(r.read_failed, true);
});

Deno.test('drainQueue: an auth account whose batch has objects beyond this read waits', async () => {
  const rows: QueueRow[] = [
    { id: 2, batch: B1, kind: 'auth_user', value: U, attempts: 0 },
    { id: 9, batch: B1, kind: 'r2_object', value: `avatars/${U}/late.jpg`, attempts: 0 },
  ];
  const { db } = fakeDb(rows);
  const { ops, done } = fakeOps({ keys: true });
  const r = await drainQueue(db, ops, { limit: 2 });
  assertEquals(done, []);
  assertEquals([r.waiting, r.more], [1, true]);
});

Deno.test('drainQueue: past its deadline it stops and says there is more', async () => {
  const rows: QueueRow[] = [{ id: 1, batch: B1, kind: 'r2_object', value: `avatars/${U}/a.jpg`, attempts: 0 }];
  const { db } = fakeDb(rows);
  const { ops, done } = fakeOps();
  const r = await drainQueue(db, ops, { deadline: Date.now() - 1 });
  assertEquals(done, []);
  assertEquals(r.more, true);
});

Deno.test('validQueueValue: Storage keys have the same shapes', () => {
  assertEquals(validQueueValue('storage_object', `observations/${U}/s.jpg`), true);
  assertEquals(validQueueValue('storage_object', `../${U}/s.jpg`), false);
});

Deno.test('drainQueue: a row that keeps failing is given up on and stops holding back the account', async () => {
  const rows: QueueRow[] = [
    { id: 1, batch: B1, kind: 'r2_object', value: `avatars/${U}/stuck.jpg`, attempts: MAX_ATTEMPTS - 1 },
    { id: 2, batch: B1, kind: 'auth_user', value: U, attempts: 0 },
  ];
  const { db, notes } = fakeDb(rows);
  const { ops } = fakeOps({ keys: true });
  const first = await drainQueue(db, ops);
  assertEquals([first.failed, first.gave_up, first.waiting], [1, 1, 1]);
  assertEquals(notes[0].patch.attempts, MAX_ATTEMPTS);
  rows[0].attempts = MAX_ATTEMPTS; // what the update wrote
  const { db: db2 } = fakeDb(rows);
  const second = fakeOps({ keys: true });
  const r = await drainQueue(db2, second.ops);
  assertEquals(second.done, [`auth:${U}`]);
  assertEquals([r.done, r.failed, r.waiting], [1, 0, 0]);
});

Deno.test('validQueueValue: a key with a space is a key; control characters are not', () => {
  assertEquals(validQueueValue('r2_object', `observations/${U}/IMG 1.jpg`), true);
  assertEquals(validQueueValue('r2_object', `observations/${U}/a\nb.jpg`), false);
});

Deno.test('drainQueue: an auth account that keeps failing is never given up on', async () => {
  const rows: QueueRow[] = [{ id: 2, batch: B1, kind: 'auth_user', value: U, attempts: MAX_ATTEMPTS + 5 }];
  const { db, notes } = fakeDb(rows);
  const { ops } = fakeOps({ auth: true });
  const r = await drainQueue(db, ops);
  assertEquals([r.failed, r.gave_up], [1, 0]);
  assertEquals(notes[0].patch.attempts, MAX_ATTEMPTS + 6);
});

Deno.test('drainQueue: after the auth account, the rows that keep its id without a key go too', async () => {
  const { db, deleted } = fakeDb([{ id: 1, batch: B1, kind: 'auth_user', value: U, attempts: 0 }]);
  const { ops, forgot } = fakeOps();
  const r = await drainQueue(db, ops);
  assertEquals(forgot, [U]);
  assertEquals([r.done, deleted], [1, [1]]);
  // If that fails, the row stays and is tried again.
  const again = fakeDb([{ id: 1, batch: B1, kind: 'auth_user', value: U, attempts: 0 }]);
  const failing = fakeOps({ forget: true });
  const r2 = await drainQueue(again.db, failing.ops);
  assertEquals([r2.failed, again.deleted, again.notes[0].patch.last_error], [1, [], 'forget_failed']);
});

// ── Moving a kept photo out of the person's own folder ────────────────────
const MEDIA = '44444444-4444-4444-8444-444444444444';
const NEWF = '55555555-5555-4555-8555-555555555555';
const FROM = `observations/${U}/2.jpg`;
const TO = `observations/${NEWF}/2.jpg`;
const mv = (column = 'url', from = FROM, to = TO) => [MEDIA, column, from, to].join('\t');

/** Objects and media rows in memory; every step is logged. */
function moveWorld(opts: { rows?: Record<string, { url: string | null; thumbnail_url: string | null }>; failCopy?: boolean } = {}) {
  const objects = new Set<string>([FROM]);
  const rows = opts.rows ?? { [MEDIA]: { url: `https://media.rastrum.org/${FROM}`, thumbnail_url: null } };
  const log: string[] = [];
  const queued: string[] = [];
  const ops: DrainOps = {
    deleteKeys: (keys) => { for (const k of keys) { objects.delete(k); log.push(`delete:${k}`); } return Promise.resolve(); },
    deleteStorageKeys: (keys) => { for (const k of keys) log.push(`sdelete:${k}`); return Promise.resolve(); },
    deleteAuthUser: () => Promise.resolve(),
    forgetActor: () => Promise.resolve(),
    copyObject: (store, from, to) => {
      if (opts.failCopy) return Promise.reject(new Error('x'));
      if (!objects.has(from)) { log.push(`missing:${from}`); return Promise.resolve('missing' as const); }
      objects.add(to); log.push(`copy:${store}:${from}>${to}`); return Promise.resolve('copied' as const);
    },
    pointMediaAt: (id, column, from, to) => {
      const r = rows[id];
      if (!r || !r[column]?.includes(from)) return Promise.resolve('gone' as const);
      r[column] = r[column]!.replace(from, to); log.push(`point:${column}`);
      return Promise.resolve('moved' as const);
    },
    // Exact key, as media_key_in_use compares.
    stillReferenced: (key) => Promise.resolve(Object.values(rows).some((r) =>
      [r.url, r.thumbnail_url].some((u) => u !== null && new URL(u).pathname.replace(/^\/(storage\/v1\/object\/public\/media\/)?/, '') === key))),
    enqueue: (_b, kind, value) => { queued.push(`${kind}:${value}`); log.push(`enqueue:${value}`); return Promise.resolve(); },
  };
  return { ops, objects, rows, log, queued };
}

Deno.test('parseMoveValue: only a media id, a column and keys of the allowed shapes', () => {
  assertEquals(parseMoveValue(mv())?.to, TO);
  assertEquals(parseMoveValue(mv('notes')), null);
  assertEquals(parseMoveValue(mv('url', `avatars/${U}/me.jpg`)), null);
  assertEquals(parseMoveValue(mv('url', FROM, `og/${NEWF}.png`)), null);
  assertEquals(parseMoveValue(mv('url', FROM, `observations/${NEWF}/../x.jpg`)), null);
  assertEquals(parseMoveValue(mv('url', FROM, FROM)), null);
  assertEquals(parseMoveValue([MEDIA, 'url', FROM].join('\t')), null);
  assertEquals(validQueueValue('r2_move', mv()), true);
});

Deno.test('move: copy first, then the row, and only then the old key is queued', async () => {
  const w = moveWorld();
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops);
  assertEquals(w.log, [`copy:r2:${FROM}>${TO}`, 'point:url', `enqueue:${FROM}`]);
  assertEquals(w.rows[MEDIA].url, `https://media.rastrum.org/${TO}`);
  assertEquals(w.queued, [`r2_object:${FROM}`]);
});

Deno.test('move: a failed copy changes nothing and keeps the row for a retry', async () => {
  const w = moveWorld({ failCopy: true });
  let code = '';
  try { await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops); } catch (e) { code = (e as Error).message; }
  assertEquals(code, 'copy_failed');
  assertEquals([w.log, w.queued, w.rows[MEDIA].url], [[], [], `https://media.rastrum.org/${FROM}`]);
});

Deno.test('move: url and thumbnail on one key: the old key is queued only after the second', async () => {
  const both = `https://media.rastrum.org/${FROM}`;
  const w = moveWorld({ rows: { [MEDIA]: { url: both, thumbnail_url: both } } });
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv('url'), attempts: 0 }, w.ops);
  assertEquals(w.queued, []);
  await drainRow({ id: 2, batch: B1, kind: 'r2_move', value: mv('thumbnail_url'), attempts: 0 }, w.ops);
  assertEquals(w.queued, [`r2_object:${FROM}`]);
});

Deno.test('move: a row gone or changed: the copy is removed, the old key left to what uses it', async () => {
  const w = moveWorld({ rows: { [MEDIA]: { url: 'https://elsewhere.example/x.jpg', thumbnail_url: null } } });
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops);
  assertEquals(w.objects.has(TO), false);
  // Nothing points at the old key either: it is queued.
  assertEquals(w.queued, [`r2_object:${FROM}`]);
  const kept = moveWorld({ rows: { [MEDIA]: { url: 'https://elsewhere.example/x.jpg', thumbnail_url: null },
                                   other: { url: `https://media.rastrum.org/${FROM}`, thumbnail_url: null } } });
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, kept.ops);
  assertEquals(kept.queued, []);
});

Deno.test('move: a retry after the row moved keeps the copy and queues the old key', async () => {
  const w = moveWorld();
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops);
  // Again, the old object still there (the queue row was not removed) ...
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 1 }, w.ops);
  assertEquals([w.rows[MEDIA].url, w.objects.has(TO)], [`https://media.rastrum.org/${TO}`, true]);
  assertEquals(w.queued, [`r2_object:${FROM}`, `r2_object:${FROM}`]);
  // ... and once it has been deleted: nothing to copy, the move is done.
  w.objects.delete(FROM);
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 2 }, w.ops);
  assertEquals(w.rows[MEDIA].url, `https://media.rastrum.org/${TO}`);
});

Deno.test('move: no source object: the row still stops naming them, nothing is retried', async () => {
  const w = moveWorld();
  w.objects.delete(FROM);
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops);
  assertEquals(w.rows[MEDIA].url, `https://media.rastrum.org/${TO}`);
  assertEquals(w.queued, []);
});

Deno.test('move: a key that only starts like another is not taken for it', async () => {
  const w = moveWorld({ rows: { [MEDIA]: { url: `https://media.rastrum.org/${FROM}`, thumbnail_url: null },
                                other: { url: `https://media.rastrum.org/${FROM}.webp`, thumbnail_url: null } } });
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv(), attempts: 0 }, w.ops);
  assertEquals(w.queued, [`r2_object:${FROM}`]);
});

Deno.test('move: object names are decoded; addresses and queue values keep the stored form', async () => {
  const enc = `observations/${U}/my%20photo.jpg`;
  const toEnc = `observations/${NEWF}/my%20photo.jpg`;
  const w = moveWorld({ rows: { [MEDIA]: { url: `https://media.rastrum.org/${enc}`, thumbnail_url: null } } });
  w.objects.delete(FROM);
  w.objects.add(`observations/${U}/my photo.jpg`);
  await drainRow({ id: 1, batch: B1, kind: 'r2_move', value: mv('url', enc, toEnc), attempts: 0 }, w.ops);
  assertEquals(w.log[0], `copy:r2:observations/${U}/my photo.jpg>observations/${NEWF}/my photo.jpg`);
  assertEquals(w.rows[MEDIA].url, `https://media.rastrum.org/${toEnc}`);
  assertEquals(w.queued, [`r2_object:${enc}`]);
  assertEquals(objectName('a%2'), 'a%2');
});

Deno.test('storageCopyOutcome: already there is a copy, a missing source is missing, else an error', () => {
  assertEquals(storageCopyOutcome({ statusCode: '409', message: 'The resource already exists' }), 'copied');
  assertEquals(storageCopyOutcome({ statusCode: 404, message: 'Object not found' }), 'missing');
  // A missing bucket is a misconfiguration, never a missing photo: it must
  // not repoint rows to addresses that do not exist.
  for (const e of [{ statusCode: 500, message: 'boom' }, { statusCode: 404, message: 'Bucket not found' },
                   { statusCode: '404', message: 'not found' }]) {
    let threw = false;
    try { storageCopyOutcome(e); } catch { threw = true; }
    assertEquals(threw, true, e.message);
  }
});

Deno.test('move: Storage photos move within Storage and queue a Storage key', async () => {
  const w = moveWorld({ rows: { [MEDIA]: { url: `https://abc.supabase.co/storage/v1/object/public/media/${FROM}`, thumbnail_url: null } } });
  await drainRow({ id: 1, batch: B1, kind: 'storage_move', value: mv(), attempts: 0 }, w.ops);
  assertEquals(w.log[0], `copy:storage:${FROM}>${TO}`);
  assertEquals(w.queued, [`storage_object:${FROM}`]);
});
