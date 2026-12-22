// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { asPrecision, readPrecision, setPrecision, DEFAULT_PRECISION } from '../../src/lib/location-precision';
import { buildObservation } from '../../src/lib/observe';

describe('location precision', () => {
  beforeEach(() => {
    document.body.innerHTML = `
      <fieldset id="p"><input type="radio" name="p-value" value="approx" checked><input type="radio" name="p-value" value="exact"></fieldset>`;
  });

  it('anything but exact is approximate, the default', () => {
    expect(DEFAULT_PRECISION).toBe('approx');
    expect(asPrecision('exact')).toBe('exact');
    for (const v of ['approx', '', null, undefined, 'EXACT', 1]) expect(asPrecision(v)).toBe('approx');
  });

  it('reads the field only once it holds a choice or the saved default', () => {
    // The placeholder alone is not sent: the server applies the profile default.
    expect(readPrecision('p')).toBeUndefined();
    const field = document.getElementById('p')!;
    field.dataset.default = 'exact';
    setPrecision('p', 'exact');
    expect(readPrecision('p')).toBe('exact');
    delete field.dataset.default;
    field.dataset.touched = '1';
    setPrecision('p', 'approx');
    expect(readPrecision('p')).toBe('approx');
    expect(readPrecision('missing')).toBeUndefined();
  });

  it('an observation carries the choice only when one was made', () => {
    const base = { observerRef: { kind: 'user' as const, id: 'u' }, media: [], location: { lat: 1, lng: 2, accuracyM: 5, altitudeM: null, capturedFrom: 'gps' as const } };
    expect(buildObservation({ ...base, locationPrecision: 'exact' }).locationPrecision).toBe('exact');
    expect('locationPrecision' in buildObservation(base)).toBe(false);
  });
});
