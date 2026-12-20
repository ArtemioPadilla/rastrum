import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';
import { decideIdentificationWrite, timingSafeEqual, type ObserverLookup, type WriteAuthInput } from './write-auth.ts';

const OBS = '11111111-1111-1111-1111-111111111111';

function input(over: Partial<WriteAuthInput>, row: ObserverLookup = { found: true, observerId: 'owner' }) {
  const lookups: string[] = [];
  const i: WriteAuthInput = {
    observationId: OBS,
    isServiceCaller: false,
    userId: null,
    actorUserId: null,
    lookupObserver: (id) => { lookups.push(id); return Promise.resolve(row); },
    ...over,
  };
  return { i, lookups };
}

Deno.test('write-auth: cascade-only never writes and never looks anything up', async () => {
  const { i, lookups } = input({ observationId: 'cascade-only' });
  assertEquals(await decideIdentificationWrite(i), { kind: 'no_write' });
  assertEquals(lookups.length, 0);
});

Deno.test('write-auth: anonymous caller is denied without a lookup', async () => {
  const { i, lookups } = input({});
  assertEquals(await decideIdentificationWrite(i), { kind: 'deny', reason: 'unauthenticated' });
  assertEquals(lookups.length, 0);
});

Deno.test('write-auth: owner JWT persists; another user is denied', async () => {
  assertEquals(await decideIdentificationWrite(input({ userId: 'owner' }).i), { kind: 'persist' });
  assertEquals(await decideIdentificationWrite(input({ userId: 'intruder' }).i), { kind: 'deny', reason: 'not_owner' });
});

Deno.test('write-auth: actor_user_id from a non-service caller is ignored', async () => {
  // A user cannot claim to act for the owner.
  assertEquals(
    await decideIdentificationWrite(input({ userId: 'intruder', actorUserId: 'owner' }).i),
    { kind: 'deny', reason: 'not_owner' },
  );
});

Deno.test('write-auth: service caller without actor (retry-unidentified) persists', async () => {
  assertEquals(await decideIdentificationWrite(input({ isServiceCaller: true }).i), { kind: 'persist' });
});

Deno.test('write-auth: service caller acting for a token user needs that user to own it', async () => {
  assertEquals(await decideIdentificationWrite(input({ isServiceCaller: true, actorUserId: 'owner' }).i), { kind: 'persist' });
  assertEquals(
    await decideIdentificationWrite(input({ isServiceCaller: true, actorUserId: 'intruder' }).i),
    { kind: 'deny', reason: 'not_owner' },
  );
});

Deno.test('write-auth: missing row or failed lookup skips the write (no 403)', async () => {
  assertEquals(
    await decideIdentificationWrite(input({ userId: 'owner' }, { found: false }).i),
    { kind: 'skip', reason: 'observation_not_found' },
  );
  assertEquals(
    await decideIdentificationWrite(input({ isServiceCaller: true }, { error: true }).i),
    { kind: 'skip', reason: 'owner_lookup_failed' },
  );
  const throwing = input({ userId: 'owner' }).i;
  throwing.lookupObserver = () => Promise.reject(new Error('db down'));
  assertEquals(await decideIdentificationWrite(throwing), { kind: 'skip', reason: 'owner_lookup_failed' });
});

Deno.test('write-auth: an observation with no observer is never written for a user', async () => {
  assertEquals(
    await decideIdentificationWrite(input({ userId: 'owner' }, { found: true, observerId: null }).i),
    { kind: 'deny', reason: 'not_owner' },
  );
});

Deno.test('timingSafeEqual', () => {
  assertEquals(timingSafeEqual('abc', 'abc'), true);
  assertEquals(timingSafeEqual('abc', 'abd'), false);
  assertEquals(timingSafeEqual('abc', 'abcd'), false);
  assertEquals(timingSafeEqual('', ''), true);
});
