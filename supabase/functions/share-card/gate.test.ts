import { assertEquals } from '@std/assert';
import { cardShown } from './gate.ts';

const ok = { obscure_level: '1km', sync_status: 'synced', hidden: false, observer_profile: 'public' };

Deno.test('share-card gate: a public synced row has a card', () => {
  assertEquals(cardShown(ok), true);
  assertEquals(cardShown({ ...ok, observer_profile: 'signed_in' }), true);
  assertEquals(cardShown({ ...ok, observer_profile: null }), true);
});

Deno.test('share-card gate: a private profile has no card', () => {
  assertEquals(cardShown({ ...ok, observer_profile: 'private' }), false);
});

Deno.test('share-card gate: withheld, unsynced or hidden rows have no card', () => {
  assertEquals(cardShown({ ...ok, obscure_level: 'full' }), false);
  assertEquals(cardShown({ ...ok, sync_status: 'pending' }), false);
  assertEquals(cardShown({ ...ok, sync_status: null }), false);
  assertEquals(cardShown({ ...ok, hidden: true }), false);
});
