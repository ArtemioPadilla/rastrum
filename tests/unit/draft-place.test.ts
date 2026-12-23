import { describe, expect, it } from 'vitest';
import { addPlaceHref, draftNeed, hasPlace, parseTypedPlace, placeMissingReason, splitNotUploaded, withPlace } from '../../src/lib/draft-place';
import { signOutWarning } from '../../src/lib/unsynced';
import en from '../../src/i18n/en.json';
import es from '../../src/i18n/es.json';
import type { ObservationRecord } from '../../src/lib/db';
import type { Observation } from '../../src/lib/types';

const NO_PLACE = { lat: 0, lng: 0, accuracyM: 0, altitudeM: null, capturedFrom: 'gps' as const };
const HERE = { lat: 17.06, lng: -96.72, accuracyM: 10, altitudeM: null, capturedFrom: 'gps' as const };

function row(sync_status: ObservationRecord['sync_status'], data: Partial<Observation> = {}): ObservationRecord {
  return {
    id: 'o1', observer_kind: 'user', sync_status, sync_attempts: 0,
    created_at: '2026-12-22T10:00:00.000Z', updated_at: '2026-12-22T10:00:00.000Z',
    data: { id: 'o1', location: NO_PLACE, syncStatus: sync_status, ...data } as Observation,
  };
}

describe('hasPlace', () => {
  it('(0,0), missing and impossible points are no place', () => {
    expect(hasPlace(NO_PLACE)).toBe(false);
    expect(hasPlace(null)).toBe(false);
    expect(hasPlace({ ...HERE, lat: Number.NaN })).toBe(false);
    expect(hasPlace({ ...HERE, lat: 91 })).toBe(false);
    expect(hasPlace({ ...HERE, lng: -181 })).toBe(false);
  });
  it('a real point is a place, the equator and the meridian included', () => {
    expect(hasPlace(HERE)).toBe(true);
    expect(hasPlace({ ...HERE, lat: 0 })).toBe(true);
    expect(hasPlace({ ...HERE, lng: 0 })).toBe(true);
  });
});

describe('draftNeed', () => {
  it('a draft with no place needs the person', () => {
    expect(draftNeed(row('draft'))).toBe('place');
  });
  it('a draft with a place that waits for its photos needs nobody yet', () => {
    expect(draftNeed(row('draft', { observedAtPending: true, location: HERE }))).toBe('photos');
  });
  it('a draft with no place whose photos are not read yet is not asked for one yet (they may carry it)', () => {
    expect(draftNeed(row('draft', { observedAtPending: true }))).toBe('photos');
  });
  it('a draft that has a place, and any other row, needs nothing', () => {
    expect(draftNeed(row('draft', { location: HERE }))).toBeNull();
    for (const s of ['pending', 'error', 'synced'] as const) expect(draftNeed(row(s))).toBeNull();
  });
});

describe('placeMissingReason', () => {
  it('tells an old photo without a place from a save without a location', () => {
    expect(placeMissingReason(row('draft', { placeMissing: 'photo_elsewhere' }))).toBe('photo_elsewhere');
    expect(placeMissingReason(row('draft'))).toBe('no_fix');
  });
});

describe('parseTypedPlace', () => {
  it.each([
    ['17.0650, -96.7236', { lat: 17.065, lng: -96.7236 }],
    ['17.0650 -96.7236', { lat: 17.065, lng: -96.7236 }],
    [' 17.065;-96.7236 ', { lat: 17.065, lng: -96.7236 }],
    ['17,065 -96,7236', { lat: 17.065, lng: -96.7236 }],
    ['17,065; -96,7236', { lat: 17.065, lng: -96.7236 }],
    ['-33.45, -70.66', { lat: -33.45, lng: -70.66 }],
  ])('reads %s', (text, point) => {
    expect(parseTypedPlace(text)).toEqual(point);
  });
  it.each(['', '17.06', '0, 0', '0 0', '95, 10', '17,06, -96,72', '17,0,6 -96', 'Oaxaca', '17.06, -96.72, 5', '1e1, 2'])('refuses %j', (text) => {
    expect(parseTypedPlace(text)).toBeNull();
  });
});

describe('withPlace', () => {
  const now = new Date('2026-12-23T08:00:00.000Z');
  it('a draft with the person\'s place goes to the outbox', () => {
    const out = withPlace({ ...row('draft', { placeMissing: 'photo_elsewhere' }), sync_error: 'old' }, { lat: 17.1, lng: -96.6, source: 'map' }, now);
    expect(out.sync_status).toBe('pending');
    expect(out.data.syncStatus).toBe('pending');
    expect(out.data.location).toEqual({ lat: 17.1, lng: -96.6, accuracyM: 50, altitudeM: null, capturedFrom: 'manual' });
    expect(out.data.placeMissing).toBeUndefined();
    expect(out.sync_error).toBeUndefined();
    expect(out.updated_at).toBe(now.toISOString());
  });
  it('a device fix keeps its accuracy and counts as GPS', () => {
    const out = withPlace(row('draft'), { lat: 17.1, lng: -96.6, accuracyM: 12.4, source: 'gps' }, now);
    expect(out.data.location).toMatchObject({ accuracyM: 12, capturedFrom: 'gps' });
  });
  it('the place is marked as the person\'s, and a device fix stays a GPS fix', () => {
    const out = withPlace(row('draft', { observedAtPending: true }), { lat: 17.1, lng: -96.6, accuracyM: 5, source: 'gps' }, now);
    expect(out.data.observedAtPending).toBe(true);
    expect(out.data.placeFromPerson).toBe(true);
    expect(out.data.location.capturedFrom).toBe('gps');
    expect(out.sync_status).toBe('pending');
  });
  it('never takes (0,0) or an impossible point', () => {
    expect(() => withPlace(row('draft'), { lat: 0, lng: 0, source: 'typed' }, now)).toThrow(RangeError);
    expect(() => withPlace(row('draft'), { lat: 120, lng: 0, source: 'typed' }, now)).toThrow(RangeError);
  });
  it('does not change the row it was given', () => {
    const before = row('draft');
    withPlace(before, { lat: 17.1, lng: -96.6, source: 'map' }, now);
    expect(before.sync_status).toBe('draft');
    expect(before.data.location).toEqual(NO_PLACE);
  });
});

describe('sign-out warning', () => {
  const o = (l: typeof en) => l.observe as unknown as Record<string, string>;
  it('counts what needs a place apart from what only waits to upload', () => {
    expect(splitNotUploaded([row('draft'), row('pending'), row('error'), row('draft', { observedAtPending: true, location: HERE }), row('draft', { location: HERE })]))
      .toEqual({ needsPlace: 1, waiting: 4 });
  });
  it('says each in its own sentence, in each language', () => {
    for (const l of [en, es]) {
      expect(signOutWarning(o(l), { needsPlace: 0, waiting: 2 })).toBe(o(l).signout_unsynced_body_other.replace('{n}', '2'));
      expect(signOutWarning(o(l), { needsPlace: 1, waiting: 0 })).toBe(o(l).signout_unsynced_place_one);
      expect(signOutWarning(o(l), { needsPlace: 3, waiting: 1 })).toBe(`${o(l).signout_unsynced_body_one} ${o(l).signout_unsynced_place_other.replace('{n}', '3')}`);
    }
  });
  it('the "needs a place" sentence never promises it uploads on its own', () => {
    for (const l of [en, es]) expect(o(l).signout_unsynced_place_one).not.toMatch(/hasta que se haya subido|until it has uploaded/);
  });
});

describe('addPlaceHref', () => {
  it('opens the local page on its place step, in the page language', () => {
    expect(addPlaceHref('a b', 'es')).toBe('/es/perfil/observaciones/local/?id=a%20b&place=1');
    expect(addPlaceHref('x', 'en')).toBe('/en/profile/observations/local/?id=x&place=1');
  });
});
