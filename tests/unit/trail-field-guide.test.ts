/**
 * The trail field guide export-trail-pdf returns (issue #195), tested through
 * the function's own builder.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  buildFieldGuideHtml,
  escapeHtml,
  type FieldGuideTrail,
} from '../../supabase/functions/export-trail-pdf/field-guide-html';

const trail: FieldGuideTrail = {
  id: 'trail-uuid-fg-test',
  name: 'Sierra Chichinautzin Loop',
  name_es: 'Circuito Sierra Chichinautzin',
  total_species: 42,
  total_observations: 156,
  distance_km: 8.3,
  created_at: '2026-04-15T08:30:00Z',
};
const waypoints = [
  { lat: 18.9542, lng: -99.138, name: 'Entrada principal', obs_count: 15 },
  { lat: 18.9501, lng: -99.142, name: 'Mirador Oriente', obs_count: 28 },
  { lat: 18.946712, lng: -99.1455, obs_count: 41 },
];

const statValues = (html: string) => [...html.matchAll(/<div class="value">([^<]*)<\/div>/g)].map((m) => m[1]);
const rows = (html: string) => [...html.matchAll(/<tr>\s*<td>(\d+)<\/td>\s*<td>([^<]*)<\/td>\s*<td class="mono">([^<]*)<\/td>\s*<td class="mono">([^<]*)<\/td>\s*<td>([^<]*)<\/td>/g)].map((m) => m.slice(1));

describe('escapeHtml()', () => {
  it('escapes & < > " and \'', () => {
    expect(escapeHtml(`A & <b> "x" 'y'`)).toBe('A &amp; &lt;b&gt; &quot;x&quot; &#39;y&#39;');
  });

  it('leaves clean text alone', () => {
    expect(escapeHtml('Normal trail name')).toBe('Normal trail name');
  });
});

describe('buildFieldGuideHtml()', () => {
  it('uses the Spanish name and language on the Spanish guide', () => {
    const html = buildFieldGuideHtml(trail, waypoints, true);
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('<h1>Circuito Sierra Chichinautzin</h1>');
    expect(html).toContain('Guía de Campo');
  });

  it('uses the English name on the English guide, and falls back to it without a Spanish one', () => {
    expect(buildFieldGuideHtml(trail, waypoints, false)).toContain('<h1>Sierra Chichinautzin Loop</h1>');
    expect(buildFieldGuideHtml({ ...trail, name_es: undefined }, waypoints, true)).toContain('<h1>Sierra Chichinautzin Loop</h1>');
  });

  it('shows species, observations, waypoint count and distance', () => {
    expect(statValues(buildFieldGuideHtml(trail, waypoints, false))).toEqual(['42', '156', '3', '8.3']);
  });

  it('leaves the distance out when there is none', () => {
    const html = buildFieldGuideHtml({ ...trail, distance_km: null }, waypoints, false);
    expect(statValues(html)).toEqual(['42', '156', '3']);
    expect(html).not.toContain(' km');
  });

  it('lists each waypoint with five-decimal coordinates and a default name', () => {
    expect(rows(buildFieldGuideHtml(trail, waypoints, false))).toEqual([
      ['1', 'Entrada principal', '18.95420', '-99.13800', '15'],
      ['2', 'Mirador Oriente', '18.95010', '-99.14200', '28'],
      ['3', 'WP 3', '18.94671', '-99.14550', '41'],
    ]);
  });

  it('says so when the trail has no waypoints', () => {
    const html = buildFieldGuideHtml(trail, [], false);
    expect(html).toContain('No waypoints recorded.');
    expect(rows(html)).toEqual([]);
    expect(buildFieldGuideHtml(trail, [], true)).toContain('No se han registrado waypoints.');
  });

  it('escapes the trail and waypoint names everywhere they appear', () => {
    const evil = `<img src=x onerror='alert(1)'>`;
    const html = buildFieldGuideHtml({ ...trail, name: evil, name_es: undefined }, [{ lat: 0, lng: 0, name: evil }], false);
    expect(html).not.toContain('<img');
    expect(html).toContain('<h1>&lt;img src=x onerror=&#39;alert(1)&#39;&gt;</h1>');
    expect(html).toContain('<title>&lt;img');
  });

  it('the footer names rastrum.org', () => {
    const html = buildFieldGuideHtml(trail, waypoints, false);
    expect(html).toContain('rastrum.org');
    expect(html).not.toContain('rastrum.app');
  });

  it('the function returns this builder\'s page', () => {
    const src = readFileSync('supabase/functions/export-trail-pdf/index.ts', 'utf-8');
    expect(src).toContain("import { buildFieldGuideHtml } from './field-guide-html.ts';");
    expect(src).toContain('const html = buildFieldGuideHtml(trail, waypoints, isEs);');
    expect(src).not.toMatch(/function (escapeHtml|buildFieldGuideHtml)/);
  });
});
