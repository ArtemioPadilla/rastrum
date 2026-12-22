/**
 * Pure logic of the weekly PlantNet benchmark (scripts/plantnet-benchmark.ts,
 * .github/workflows/plantnet-benchmark.yml, docs/runbooks/plantnet-benchmark.md).
 *
 * The labelled set is the plants of src/data/species-mx.json: one
 * research-grade iNaturalist photo per species, checked by hand. Names are
 * compared through GBIF accepted keys, so a synonym PlantNet answers with
 * still counts as right. Nothing here touches the network: the CLI passes
 * a fetch function in.
 */
import { createHash } from 'node:crypto';

/** The plants are split into this many fixed chunks; one is measured per ISO week. */
export const CHUNKS = 4;
/** Identification confidence below which the app does not trust an answer. */
export const CONFIDENCE_FLOOR = 0.4;
/** More unavailable photos than this means the set needs new photos. */
export const MAX_UNAVAILABLE = 5;
/** More failed lookups (network, GBIF) than this makes the run unusable. */
export const MAX_ERRORS = 3;
/** One-sided bound, in standard deviations, for the top-1 species drop. */
export const DROP_SIGMA = 2;
/** A drop smaller than this many photos never fails a run. */
export const MIN_DROP = 3;
/** Skip when fewer identify requests than max(chunk + this, share of total) are left. */
export const QUOTA_MARGIN = 50;
export const QUOTA_MIN_SHARE = 0.2;

export interface Plant {
  key: number;
  name: string;
  photo: { id: number; ext: string };
}

/** The plants of the species file that have a photo, ordered by GBIF key. */
export function plantsWithPhotos(raw: unknown): Plant[] {
  const list = (raw as { species?: unknown })?.species;
  if (!Array.isArray(list)) throw new Error('species file has no species list');
  const out: Plant[] = [];
  for (const s of list as Array<Record<string, unknown>>) {
    const photo = s.photo as { id?: unknown; ext?: unknown } | undefined;
    if (s.kingdom !== 'Plantae' || s.rank !== 'species') continue;
    if (typeof s.key !== 'number' || typeof s.scientificName !== 'string') continue;
    if (!photo || typeof photo.id !== 'number' || typeof photo.ext !== 'string' || !/^[A-Za-z]{3,4}$/.test(photo.ext)) continue;
    out.push({ key: s.key, name: s.scientificName, photo: { id: photo.id, ext: photo.ext } });
  }
  return out.sort((a, b) => a.key - b.key);
}

/** ISO-8601 week number (UTC). */
export function isoWeek(d: Date): number {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  return Math.ceil(((t.getTime() - yearStart) / 86_400_000 + 1) / 7);
}

/** Chunk c of the plants: every CHUNKS-th plant from position c, so chunks differ by at most one. */
export function chunkOf(plants: Plant[], c: number): Plant[] {
  return plants.filter((_, i) => i % CHUNKS === c);
}

/** Identifies the exact sample, so only runs over the same photos are compared. */
export function sampleHash(sample: Plant[]): string {
  const text = sample.map((p) => `${p.key}:${p.photo.id}`).join(',');
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** The 1024 px photo, as scripts/lib/species-snapshot.ts photoFile() builds it. */
export function photoUrl(p: Plant): string {
  return `https://inaturalist-open-data.s3.amazonaws.com/photos/${p.photo.id}/large.${p.photo.ext}`;
}

export interface Quota { remaining: number; total: number }

/** The identify quota from GET /v2/quota/daily, or null when the shape is not the documented one. */
export function parseQuota(raw: unknown): Quota | null {
  const id = (raw as { quota?: { identify?: { remaining?: unknown; total?: unknown } } })?.quota?.identify;
  const remaining = id?.remaining;
  const total = id?.total;
  if (typeof remaining !== 'number' || typeof total !== 'number' || remaining < 0 || total <= 0) return null;
  return { remaining, total };
}

/** Whether enough quota is left to measure `requests` photos without crowding the app out. */
export function enoughQuota(q: Quota, requests: number): boolean {
  return q.remaining >= Math.max(requests + QUOTA_MARGIN, Math.ceil(q.total * QUOTA_MIN_SHARE));
}

export interface Candidate { score: number; gbifId: number | null; name: string }

/** PlantNet's candidates, best first. */
export function parseCandidates(raw: unknown): Candidate[] {
  const results = (raw as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];
  const out: Candidate[] = [];
  for (const r of results as Array<Record<string, unknown>>) {
    const score = r.score;
    const name = (r.species as { scientificNameWithoutAuthor?: unknown } | undefined)?.scientificNameWithoutAuthor;
    if (typeof score !== 'number' || typeof name !== 'string') continue;
    const g = (r.gbif as { id?: unknown } | undefined)?.id;
    const gbifId = typeof g === 'number' ? g : typeof g === 'string' && /^\d+$/.test(g) ? Number(g) : null;
    out.push({ score, gbifId, name });
  }
  return out.sort((a, b) => b.score - a.score);
}

/** A name resolved to its accepted GBIF species and genus. */
export interface Accepted { species: number | null; genus: number | null }

export type Outcome =
  | { kind: 'unavailable' }
  | { kind: 'error'; reason: string }
  | { kind: 'no_answer' }
  | { kind: 'answer'; top1Species: boolean; top1Genus: boolean; top5Species: boolean; score: number };

/** Judges PlantNet's answer for one photo, given every name already resolved. */
export function judge(expected: Accepted, candidates: Array<{ score: number; accepted: Accepted }>): Outcome {
  if (candidates.length === 0) return { kind: 'no_answer' };
  const top = candidates[0];
  const same = (a: Accepted) => expected.species !== null && a.species === expected.species;
  return {
    kind: 'answer',
    top1Species: same(top.accepted),
    top1Genus: expected.genus !== null && top.accepted.genus === expected.genus,
    top5Species: candidates.slice(0, 5).some((c) => same(c.accepted)),
    score: top.score,
  };
}

export interface Metrics {
  n: number;
  unavailable: number;
  errors: number;
  top1_species: number;
  top1_genus: number;
  top5_species: number;
  no_answer: number;
  median_conf_right: number | null;
  median_conf_wrong: number | null;
  wrong_at_or_above_floor: number;
  right_below_floor: number;
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  const v = s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  return Math.round(v * 1000) / 1000;
}

/** n counts the photos PlantNet was asked about and answered or not; unavailable photos and errors are apart. */
export function metrics(outcomes: Outcome[]): Metrics {
  const m: Metrics = {
    n: 0, unavailable: 0, errors: 0, top1_species: 0, top1_genus: 0, top5_species: 0, no_answer: 0,
    median_conf_right: null, median_conf_wrong: null, wrong_at_or_above_floor: 0, right_below_floor: 0,
  };
  const right: number[] = [];
  const wrong: number[] = [];
  for (const o of outcomes) {
    if (o.kind === 'unavailable') { m.unavailable++; continue; }
    if (o.kind === 'error') { m.errors++; continue; }
    m.n++;
    if (o.kind === 'no_answer') { m.no_answer++; continue; }
    if (o.top1Species) { m.top1_species++; right.push(o.score); if (o.score < CONFIDENCE_FLOOR) m.right_below_floor++; }
    else { wrong.push(o.score); if (o.score >= CONFIDENCE_FLOOR) m.wrong_at_or_above_floor++; }
    if (o.top1Genus) m.top1_genus++;
    if (o.top5Species) m.top5_species++;
  }
  m.median_conf_right = median(right);
  m.median_conf_wrong = median(wrong);
  return m;
}

export interface HistoryRow { status: string; sample_hash: string; n: number | null; top1_species: number | null }

export interface DropCheck {
  /** Earlier measured runs over the same photos. */
  baseline_runs: number;
  baseline_rate: number | null;
  /** Fewest top-1 right answers that still pass, or null without a baseline. */
  limit: number | null;
  dropped: boolean;
}

/**
 * Fails when top-1 species right answers fall more than DROP_SIGMA binomial
 * standard deviations below what earlier runs over the same photos give, and
 * by at least MIN_DROP photos. At n = 35 and a baseline of 0.8 the expected
 * count is 28 and one sd is about 2.37, so 23 or fewer fails (24 passes).
 */
/** k right out of n is a drop against a baseline rate p. */
export function isDrop(k: number, n: number, p: number): boolean {
  const expected = n * p;
  const sd = Math.sqrt(n * p * (1 - p));
  return k < expected - DROP_SIGMA * sd && expected - k >= MIN_DROP;
}

export function dropCheck(m: Metrics, hash: string, history: HistoryRow[]): DropCheck {
  const same = history.filter((h) => h.status === 'measured' && h.sample_hash === hash && h.n !== null && h.n > 0 && h.top1_species !== null);
  if (same.length === 0 || m.n === 0) return { baseline_runs: same.length, baseline_rate: null, limit: null, dropped: false };
  const total = same.reduce((s, h) => s + (h.n as number), 0);
  const right = same.reduce((s, h) => s + (h.top1_species as number), 0);
  const p = right / total;
  const fails = (k: number) => isDrop(k, m.n, p);
  let limit = 0;
  while (limit <= m.n && fails(limit)) limit++;
  return { baseline_runs: same.length, baseline_rate: Math.round(p * 1000) / 1000, limit, dropped: fails(m.top1_species) };
}

export type Status = 'measured' | 'skipped' | 'failed';

export interface RunRow extends Partial<Metrics> {
  status: Status;
  reason: string | null;
  chunk: number;
  sample_hash: string;
  quota_remaining: number | null;
}

/** Why a measured run fails, or null when it passes. */
export function failureReason(m: Metrics, d: DropCheck): string | null {
  if (m.errors > MAX_ERRORS) return 'too_many_errors';
  if (m.unavailable > MAX_UNAVAILABLE) return 'photos_unavailable';
  if (d.dropped) return 'top1_drop';
  return null;
}

const pct = (k: number, n: number) => (n > 0 ? ` (${Math.round((100 * k) / n)}%)` : '');

/** Markdown for the job summary: counts only. */
export function summary(row: RunRow, d: DropCheck | null): string {
  const head = `### PlantNet benchmark: chunk ${row.chunk + 1}/${CHUNKS}, ${row.status}${row.reason ? ` (${row.reason})` : ''}`;
  if (row.status !== 'measured') {
    return [head, '', row.quota_remaining !== null ? `Identify requests left today: ${row.quota_remaining}.` : ''].join('\n').trim() + '\n';
  }
  const n = row.n ?? 0;
  const f = (v: number | null | undefined) => (v === null || v === undefined ? 'none' : v.toFixed(2));
  return [
    head,
    '',
    '| Measure | Count |',
    '|---|---|',
    `| Photos measured | ${n} |`,
    `| Top-1 species right | ${row.top1_species}${pct(row.top1_species ?? 0, n)} |`,
    `| Top-1 genus right | ${row.top1_genus}${pct(row.top1_genus ?? 0, n)} |`,
    `| Right species in top 5 | ${row.top5_species}${pct(row.top5_species ?? 0, n)} |`,
    `| No answer | ${row.no_answer} |`,
    `| Median confidence, right / wrong top-1 | ${f(row.median_conf_right)} / ${f(row.median_conf_wrong)} |`,
    `| Wrong top-1 at or above ${CONFIDENCE_FLOOR} | ${row.wrong_at_or_above_floor} |`,
    `| Right top-1 below ${CONFIDENCE_FLOOR} | ${row.right_below_floor} |`,
    `| Photos unavailable (left out) | ${row.unavailable} |`,
    `| Lookups failed (left out) | ${row.errors} |`,
    '',
    d && d.baseline_rate !== null
      ? `Baseline over ${d.baseline_runs} earlier run(s) of these photos: ${Math.round(d.baseline_rate * 100)}% top-1; fails below ${d.limit}.`
      : 'No earlier run of these photos: no drop check this time.',
  ].join('\n') + '\n';
}
