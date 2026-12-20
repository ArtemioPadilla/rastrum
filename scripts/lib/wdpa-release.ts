/**
 * Resolves the URL of the current WDPA shapefile release.
 *
 * Protected Planet publishes one archive a month under a dated name
 * (`WDPA_<Mon><YYYY>_Public_shp.zip`) and keeps only the latest one under
 * `/current/`, so a hardcoded name 404s within a month. The download page
 * builds its links client-side and does not expose the name in HTML, so we
 * probe the dated names from this month backwards and take the newest that
 * answers 200.
 */

export const WDPA_BASE_URL = 'https://d1gam3xoknrgr2.cloudfront.net/current/';
export const WDPA_RESOURCES_PAGE = 'https://www.protectedplanet.net/en/thematic-areas/wdpa?tab=WDPA';
export const DEFAULT_MONTHS_BACK = 6;

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const RELEASE_NAME_RE = /^WDPA_[A-Z][a-z]{2}\d{4}_Public_shp\.zip$/;

export function releaseFileName(year: number, monthIndex: number): string {
  return `WDPA_${MONTHS[monthIndex]}${year}_Public_shp.zip`;
}

/** Newest first: this month (UTC), then each previous month. */
export function candidateReleaseNames(now: Date, monthsBack = DEFAULT_MONTHS_BACK): string[] {
  const names: string[] = [];
  let year = now.getUTCFullYear();
  let month = now.getUTCMonth();
  for (let i = 0; i <= monthsBack; i++) {
    names.push(releaseFileName(year, month));
    month -= 1;
    if (month < 0) {
      month = 11;
      year -= 1;
    }
  }
  return names;
}

/** Returns the HTTP status for a HEAD request, or throws on a network error. */
export type StatusProbe = (url: string) => Promise<number>;

export interface ResolveOptions {
  now: Date;
  probe: StatusProbe;
  /** Explicit file name (e.g. from WDPA_RELEASE); skips the month search. */
  override?: string;
  monthsBack?: number;
  /** Attempts per name when the probe throws (default 3). */
  attempts?: number;
  /** Pause between attempts; injectable so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Only the latest release lives under /current/, so a network error on the
 * newest name must not be read as "absent": every older name would 404 and
 * the run would fail although the release is live. Retry before moving on.
 */
async function probeWithRetry(url: string, opts: ResolveOptions): Promise<number> {
  const attempts = Math.max(1, opts.attempts ?? 3);
  const sleep = opts.sleep ?? defaultSleep;
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await opts.probe(url);
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(2_000 * (i + 1));
    }
  }
  throw lastErr;
}

export class WdpaReleaseNotFoundError extends Error {}

export async function resolveWdpaUrl(opts: ResolveOptions): Promise<string> {
  const override = opts.override?.trim();
  if (override) {
    if (!RELEASE_NAME_RE.test(override)) {
      throw new WdpaReleaseNotFoundError(
        `WDPA_RELEASE="${override}" does not look like WDPA_<Mon><YYYY>_Public_shp.zip`,
      );
    }
    const url = WDPA_BASE_URL + override;
    const status = await probeWithRetry(url, opts);
    if (status !== 200) {
      throw new WdpaReleaseNotFoundError(`WDPA_RELEASE=${override} returned HTTP ${status} from ${url}`);
    }
    return url;
  }

  const tried: string[] = [];
  for (const name of candidateReleaseNames(opts.now, opts.monthsBack)) {
    const url = WDPA_BASE_URL + name;
    let status: number;
    try {
      status = await probeWithRetry(url, opts);
    } catch (err) {
      tried.push(`${name} (network error: ${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (status === 200) return url;
    tried.push(`${name} (HTTP ${status})`);
  }

  throw new WdpaReleaseNotFoundError(
    `Could not find a current WDPA release under ${WDPA_BASE_URL}. Tried: ${tried.join(', ')}. ` +
      `Check ${WDPA_RESOURCES_PAGE} for the current file name (the naming scheme may have changed) ` +
      `and re-run with WDPA_RELEASE=<file name>.`,
  );
}

export const headStatusProbe: StatusProbe = async (url) => {
  const res = await fetch(url, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  return res.status;
};
