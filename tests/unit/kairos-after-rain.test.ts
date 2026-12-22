/**
 * The after-rain kairos prompt, through kairos-fire's own decision
 * (supabase/functions/kairos-fire/picks.ts): rain of at least 5 mm in the
 * person's coarse cell, at most one prompt a day in their timezone, nothing
 * without an observed location, and "unknown" (not "dry") when the cell's
 * rain could not be read.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  AFTER_RAIN_THRESHOLD_MM,
  pickAfterRain,
  sentToday,
} from '../../supabase/functions/kairos-fire/picks';

const now = new Date('2026-05-09T20:00:00Z');
const tz = 'America/Mexico_City';
const CELL = '19.4:-99.1';
const rainOf = (mm: number | null) => ({
  mm: new Map(mm === null ? [] : [[CELL, mm]]), cached: 0, fetched: 0, failed: 0, capped: 0,
}) as unknown as Parameters<typeof pickAfterRain>[0]['rain'];
const pick = (mm: number | null, lastSentAt: string | null = null, at = now, zone = tz) =>
  pickAfterRain({ cell: CELL, rain: rainOf(mm), tz: zone, lastSentAt, now: at });

describe('after_rain: the rain', () => {
  it('fires from the 5 mm threshold up, not below', () => {
    expect(AFTER_RAIN_THRESHOLD_MM).toBe(5);
    expect(pick(4)).toBe(false);
    expect(pick(4.9)).toBe(false);
    expect(pick(5)).toBe(true);
    expect(pick(6)).toBe(true);
  });

  it('a cell with no reading this run is unknown, not dry', () => {
    expect(pick(null)).toBe('unknown');
    expect(pickAfterRain({ cell: CELL, rain: null, tz, lastSentAt: null, now })).toBe('unknown');
  });

  it('without an observed location there is no prompt, whatever the weather', () => {
    expect(pickAfterRain({ cell: null, rain: rainOf(50), tz, lastSentAt: null, now })).toBe(false);
  });
});

describe('after_rain: one prompt a day, in the person\'s timezone', () => {
  it('already prompted today → no prompt, even in heavy rain', () => {
    expect(pick(10, '2026-05-09T15:00:00Z')).toBe(false);
  });

  it('prompted yesterday → prompts again', () => {
    expect(pick(10, '2026-05-08T20:00:00Z')).toBe(true);
  });

  it('"today" is the local day: 23:30 UTC is still the 9th in New York', () => {
    expect(pick(10, '2026-05-09T18:00:00Z', new Date('2026-05-09T23:30:00Z'), 'America/New_York')).toBe(false);
  });

  it('and the next local day starts at local midnight, not UTC midnight', () => {
    // 05:30 UTC on the 10th is still the 9th in Mexico City (UTC-6).
    expect(sentToday(tz, '2026-05-09T15:00:00Z', new Date('2026-05-10T05:30:00Z'))).toBe(true);
    expect(sentToday(tz, '2026-05-09T15:00:00Z', new Date('2026-05-10T06:30:00Z'))).toBe(false);
    expect(sentToday(tz, null, now)).toBe(false);
  });
});

describe('wiring', () => {
  it('kairos-fire decides with this module and keeps no copy of it', () => {
    const src = readFileSync('supabase/functions/kairos-fire/index.ts', 'utf-8');
    expect(src).toContain("from './picks.ts';");
    expect(src).toMatch(/pickAfterRain\(\{ cell: cellOf\(userId\), rain, tz, lastSentAt, now \}\) === true/);
    expect(src).not.toMatch(/function (pickAfterRain|sentToday|buildDay3Nudge)\b/);
    expect(src).not.toContain('AFTER_RAIN_THRESHOLD_MM =');
  });
});
