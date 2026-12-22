import { assertEquals } from '@std/assert';
import { requestedLevelFor } from './location-precision.ts';

Deno.test('location_precision: approx, exact, unset and anything else', () => {
  assertEquals(requestedLevelFor('approx'), { level: '1km' });
  assertEquals(requestedLevelFor('exact'), { level: 'none' });
  assertEquals(requestedLevelFor(undefined), {});
  assertEquals(requestedLevelFor(null), {});
  assertEquals(typeof requestedLevelFor('precise').error, 'string');
  assertEquals(typeof requestedLevelFor(1).error, 'string');
});
