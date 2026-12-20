import { describe, expect, it } from 'vitest';
import { lookupObservation, OBSERVATION_SELECT, observationUrl } from '../src/observation';
import { jsonResponse, mockFetch, OBS_ID, supabaseRow } from './helpers';

const URL_ = 'https://example.supabase.co';
const KEY = 'sb_publishable_test';

describe('observation lookup', () => {
  it('never selects a coordinate column', () => {
    expect(OBSERVATION_SELECT).not.toMatch(/location|lat|lng|lon|geom|coord/i);
    const u = new URL(observationUrl(URL_ + '/', OBS_ID));
    expect(u.pathname).toBe('/rest/v1/observations');
    expect(u.searchParams.get('id')).toBe(`eq.${OBS_ID}`);
  });

  it('sends only the publishable key, as apikey', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    await lookupObservation(URL_, KEY, OBS_ID, f);
    const init = f.mock.calls[0][1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get('apikey')).toBe(KEY);
    expect(headers.get('authorization')).toBeNull();
    expect(init.method ?? 'GET').toBe('GET');
  });

  it('maps the primary identification and a public observer', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    const r = await lookupObservation(URL_, KEY, OBS_ID, f);
    expect(r).toEqual({
      kind: 'found',
      data: {
        id: OBS_ID,
        scientificName: 'Ambystoma mexicanum',
        observedAt: '2026-03-14T17:30:00Z',
        region: 'Oaxaca',
        observer: 'Ana Pérez',
        sensitive: false,
      },
    });
  });

  it('hides private observers and flags sensitive species', async () => {
    const f = mockFetch(() =>
      jsonResponse([
        supabaseRow({
          obscure_level: '5km',
          users: { display_name: 'Ana', username: 'ana', profile_public: false },
        }),
      ]),
    );
    const r = await lookupObservation(URL_, KEY, OBS_ID, f);
    expect(r.kind).toBe('found');
    if (r.kind === 'found') {
      expect(r.data.observer).toBeNull();
      expect(r.data.sensitive).toBe(true);
    }
  });

  it("treats obscure_level 'full' and RLS-hidden rows as missing", async () => {
    expect((await lookupObservation(URL_, KEY, OBS_ID, mockFetch(() => jsonResponse([supabaseRow({ obscure_level: 'full' })])))).kind).toBe('missing');
    expect((await lookupObservation(URL_, KEY, OBS_ID, mockFetch(() => jsonResponse([])))).kind).toBe('missing');
  });

  it('reports errors without throwing', async () => {
    expect((await lookupObservation(undefined, KEY, OBS_ID, mockFetch(() => jsonResponse([])))).kind).toBe('error');
    expect((await lookupObservation(URL_, KEY, OBS_ID, mockFetch(() => jsonResponse({ message: 'x' }, 500)))).kind).toBe('error');
    expect((await lookupObservation(URL_, KEY, OBS_ID, mockFetch(() => { throw new Error('net'); }))).kind).toBe('error');
    expect((await lookupObservation(URL_, KEY, OBS_ID, mockFetch(() => new Response('not json')))).kind).toBe('error');
  });
});
