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

  it('reads what the field shows; approximate when nothing else was set', () => {
    // The default could not be read: the field shows Approximate, and that is sent.
    expect(readPrecision('p')).toBe('approx');
    setPrecision('p', 'exact');
    expect(readPrecision('p')).toBe('exact');
    for (const input of document.querySelectorAll<HTMLInputElement>('#p input')) input.checked = false;
    expect(readPrecision('p')).toBe('approx');
    expect(readPrecision('missing')).toBeUndefined();
  });

  it('an observation carries the choice only when one was made', () => {
    const base = { observerRef: { kind: 'user' as const, id: 'u' }, media: [], location: { lat: 1, lng: 2, accuracyM: 5, altitudeM: null, capturedFrom: 'gps' as const } };
    expect(buildObservation({ ...base, locationPrecision: 'exact' }).locationPrecision).toBe('exact');
    expect('locationPrecision' in buildObservation(base)).toBe(false);
  });
});
