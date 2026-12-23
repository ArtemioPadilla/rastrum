import { assertEquals } from '@std/assert';
import { showsCoarsenedBadge } from './badge.ts';

Deno.test('share-card badge: coarser levels only, never the 1 km default', () => {
  for (const level of ['5km', '0.1deg', '0.2deg', 'full']) assertEquals(showsCoarsenedBadge(level), true, level);
  for (const level of ['none', '1km', null, undefined, '']) assertEquals(showsCoarsenedBadge(level), false, String(level));
});
