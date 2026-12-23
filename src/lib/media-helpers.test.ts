import { describe, it, expect } from 'vitest';
import {
  MEXICO_DEFAULT_CENTER,
  isValidLatLng,
} from './media-helpers';

describe('media-helpers · constants', () => {
  it('MEXICO_DEFAULT_CENTER points roughly at central Mexico', () => {
    expect(MEXICO_DEFAULT_CENTER.lat).toBeCloseTo(19.4, 1);
    expect(MEXICO_DEFAULT_CENTER.lng).toBeCloseTo(-99.1, 1);
  });
});

describe('media-helpers · isValidLatLng', () => {
  it('accepts ordinary coords', () => {
    expect(isValidLatLng(19.4, -99.1)).toBe(true);
    expect(isValidLatLng(0, 0)).toBe(true);
    expect(isValidLatLng(-90, 180)).toBe(true);
  });

  it('rejects non-finite values', () => {
    expect(isValidLatLng(NaN, 0)).toBe(false);
    expect(isValidLatLng(0, NaN)).toBe(false);
    expect(isValidLatLng(Infinity, 0)).toBe(false);
  });

  it('rejects out-of-range coords', () => {
    expect(isValidLatLng(91, 0)).toBe(false);
    expect(isValidLatLng(-91, 0)).toBe(false);
    expect(isValidLatLng(0, 181)).toBe(false);
    expect(isValidLatLng(0, -181)).toBe(false);
  });
});
