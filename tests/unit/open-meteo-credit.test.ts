/**
 * Open-Meteo data is CC BY 4.0: wherever weather values from it are shown,
 * the credit must be shown too. Today no page shows the observation weather
 * columns; this fails as soon as a component or page reads one of them (or
 * the home weather helper) without naming Open-Meteo.
 * Runbook: docs/runbooks/environment-enrichment.md.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');
const WEATHER = /\b(precipitation_24h_mm|precipitation_7d_mm|temp_celsius|post_rain_flag|days_since_rain)\b|home-weather/;

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(astro|ts|tsx)$/.test(name) ? [p] : [];
  });
}

describe('Open-Meteo credit', () => {
  it('every UI file that shows weather values names Open-Meteo', () => {
    const ui = [...files(join(ROOT, 'src/components')), ...files(join(ROOT, 'src/pages'))];
    const missing = ui
      .filter((f) => WEATHER.test(readFileSync(f, 'utf8')))
      .filter((f) => !/Open-Meteo/i.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    expect(missing).toEqual([]);
  });

  it('the pattern catches a weather column (sanity)', () => {
    expect(WEATHER.test('obs.temp_celsius')).toBe(true);
    expect(WEATHER.test('obs.moon_phase')).toBe(false);
  });
});
