import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseIucnCategory, fetchIucnCategory } from '../../supabase/functions/_shared/iucn';

/**
 * Conservation status ETL (#550): the IUCN Red List category of a taxon,
 * read from GBIF's /v1/species/{key}/iucnRedListCategory. NOM-059 status
 * is not part of this job: it comes from the official list in
 * public.nom059_species (docs/runbooks/sensitive-species.md).
 */

function reply(status: number, body?: unknown): typeof fetch {
  return (async () => new Response(body === undefined ? null : JSON.stringify(body), { status })) as typeof fetch;
}

describe('parseIucnCategory', () => {
  it.each([
    ['LEAST_CONCERN', 'LC'], ['NEAR_THREATENED', 'NT'], ['VULNERABLE', 'VU'],
    ['ENDANGERED', 'EN'], ['CRITICALLY_ENDANGERED', 'CR'], ['EXTINCT_IN_THE_WILD', 'EW'],
    ['EXTINCT', 'EX'], ['DATA_DEFICIENT', 'DD'], ['NOT_EVALUATED', 'NE'],
  ])('%s → %s', (gbif, code) => {
    expect(parseIucnCategory({ category: gbif, code })).toBe(code);
  });

  it('is null for an unknown or missing category', () => {
    expect(parseIucnCategory({ category: 'SOMETHING_ELSE' })).toBeNull();
    expect(parseIucnCategory({})).toBeNull();
    expect(parseIucnCategory(null)).toBeNull();
  });
});

describe('fetchIucnCategory', () => {
  it('asks the iucnRedListCategory endpoint of the usage', async () => {
    let asked = '';
    const f = (async (url: string) => { asked = url; return new Response('{"category":"ENDANGERED"}', { status: 200 }); }) as unknown as typeof fetch;
    await expect(fetchIucnCategory(2431950, f)).resolves.toBe('EN');
    expect(asked).toBe('https://api.gbif.org/v1/species/2431950/iucnRedListCategory');
  });

  it('204 means the usage has no category', async () => {
    await expect(fetchIucnCategory(1, reply(204))).resolves.toBeNull();
  });

  it('throws on any other status, so a stored category is not erased', async () => {
    await expect(fetchIucnCategory(1, reply(503, {}))).rejects.toThrow('GBIF HTTP 503');
    await expect(fetchIucnCategory(1, reply(404, {}))).rejects.toThrow('GBIF HTTP 404');
  });
});

describe('refresh-conservation-status', () => {
  const ef = readFileSync('supabase/functions/refresh-conservation-status/index.ts', 'utf8');
  it('uses the shared fetch and no hand-written NOM-059 lookup', () => {
    expect(ef).toContain("from '../_shared/iucn.ts'");
    expect(ef).not.toMatch(/NOM059_LOOKUP|nom059_status:/);
  });
  it('the backfill script carries no hand-written NOM-059 lookup either', () => {
    expect(readFileSync('scripts/backfill-conservation-status.mjs', 'utf8')).not.toMatch(/NOM059_LOOKUP|nom059_status:/);
  });
});
