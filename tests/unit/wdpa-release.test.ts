import { describe, expect, it } from 'vitest';
import fixture from '../fixtures/wdpa/cloudfront-2026-12-20.json';
import {
  WDPA_BASE_URL,
  WdpaReleaseNotFoundError,
  candidateReleaseNames,
  resolveWdpaUrl,
  type StatusProbe,
} from '../../scripts/lib/wdpa-release';

const statuses = fixture as unknown as Record<string, number>;
const noSleep = async () => {};

function fixtureProbe(table: Record<string, number>, seen: string[] = []): StatusProbe {
  return async (url) => {
    const name = url.slice(WDPA_BASE_URL.length);
    seen.push(name);
    return table[name] ?? 404;
  };
}

describe('candidateReleaseNames', () => {
  it('lists this month first, then previous months (UTC)', () => {
    expect(candidateReleaseNames(new Date('2026-12-20T00:00:00Z'), 2)).toEqual([
      'WDPA_Dec2026_Public_shp.zip',
      'WDPA_Nov2026_Public_shp.zip',
      'WDPA_Oct2026_Public_shp.zip',
    ]);
  });

  it('crosses the year boundary', () => {
    expect(candidateReleaseNames(new Date('2027-01-01T06:00:00Z'), 1)).toEqual([
      'WDPA_Jan2027_Public_shp.zip',
      'WDPA_Dec2026_Public_shp.zip',
    ]);
  });
});

describe('resolveWdpaUrl', () => {
  it('finds the current release from the observed CloudFront listing', async () => {
    const url = await resolveWdpaUrl({ now: new Date('2026-12-20T12:00:00Z'), probe: fixtureProbe(statuses) });
    expect(url).toBe(`${WDPA_BASE_URL}WDPA_Dec2026_Public_shp.zip`);
  });

  it('falls back to last month when the scheduled Jan 1 run lands before the January release', async () => {
    const seen: string[] = [];
    const url = await resolveWdpaUrl({ now: new Date('2027-01-01T06:00:00Z'), probe: fixtureProbe(statuses, seen) });
    expect(url).toBe(`${WDPA_BASE_URL}WDPA_Dec2026_Public_shp.zip`);
    expect(seen).toEqual(['WDPA_Jan2027_Public_shp.zip', 'WDPA_Dec2026_Public_shp.zip']);
  });

  it('retries a transient network error on the newest name instead of falling through to 404s', async () => {
    let failures = 1;
    const probe: StatusProbe = async (url) => {
      if (url.endsWith('WDPA_Dec2026_Public_shp.zip') && failures-- > 0) throw new Error('ECONNRESET');
      return fixtureProbe(statuses)(url);
    };
    const url = await resolveWdpaUrl({ now: new Date('2026-12-20T00:00:00Z'), probe, sleep: noSleep });
    expect(url).toBe(`${WDPA_BASE_URL}WDPA_Dec2026_Public_shp.zip`);
  });

  it('moves to the previous month when a name keeps failing, and reports the network error', async () => {
    const probe: StatusProbe = async (url) => {
      if (url.endsWith('WDPA_Jan2027_Public_shp.zip')) throw new Error('ECONNRESET');
      return fixtureProbe(statuses)(url);
    };
    const url = await resolveWdpaUrl({ now: new Date('2027-01-01T06:00:00Z'), probe, sleep: noSleep });
    expect(url).toBe(`${WDPA_BASE_URL}WDPA_Dec2026_Public_shp.zip`);

    const err = await resolveWdpaUrl({
      now: new Date('2027-01-01T06:00:00Z'),
      probe: async () => {
        throw new Error('ETIMEDOUT');
      },
      monthsBack: 0,
      sleep: noSleep,
    }).catch((e: unknown) => e);
    expect((err as Error).message).toContain('WDPA_Jan2027_Public_shp.zip (network error: ETIMEDOUT)');
  });

  it('throws a clear error naming every candidate when none exist', async () => {
    const err = await resolveWdpaUrl({
      now: new Date('2026-12-20T00:00:00Z'),
      probe: fixtureProbe({}),
      monthsBack: 2,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WdpaReleaseNotFoundError);
    const msg = (err as Error).message;
    expect(msg).toContain('WDPA_Dec2026_Public_shp.zip (HTTP 404)');
    expect(msg).toContain('WDPA_Oct2026_Public_shp.zip (HTTP 404)');
    expect(msg).toContain('protectedplanet.net');
    expect(msg).toContain('WDPA_RELEASE=');
  });

  it('the old hardcoded May 2026 name no longer resolves', async () => {
    await expect(
      resolveWdpaUrl({ now: new Date(), probe: fixtureProbe(statuses), override: 'WDPA_May2026_Public_shp.zip' }),
    ).rejects.toThrow(/HTTP 404/);
  });

  it('uses a valid WDPA_RELEASE override without searching', async () => {
    const seen: string[] = [];
    const url = await resolveWdpaUrl({
      now: new Date('2030-06-01T00:00:00Z'),
      probe: fixtureProbe(statuses, seen),
      override: ' WDPA_Dec2026_Public_shp.zip ',
    });
    expect(url).toBe(`${WDPA_BASE_URL}WDPA_Dec2026_Public_shp.zip`);
    expect(seen).toEqual(['WDPA_Dec2026_Public_shp.zip']);
  });

  it('rejects a malformed override before any request', async () => {
    const seen: string[] = [];
    await expect(
      resolveWdpaUrl({ now: new Date(), probe: fixtureProbe(statuses, seen), override: '../../etc/passwd' }),
    ).rejects.toBeInstanceOf(WdpaReleaseNotFoundError);
    expect(seen).toEqual([]);
  });
});
