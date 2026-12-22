/**
 * Weekly PlantNet benchmark over the labelled plant photos of
 * src/data/species-mx.json (docs/runbooks/plantnet-benchmark.md).
 *
 *   tsx scripts/plantnet-benchmark.ts --history <json> --out <json> [--chunk N]
 *
 * --history: earlier rows of public.plantnet_benchmark_runs (a JSON array).
 * --out: this run's row, which the workflow inserts. The job summary goes
 * to $GITHUB_STEP_SUMMARY. Reads the key from PLANTNET_API_KEY only.
 *
 * Exit 0: measured and passed, or skipped for lack of quota or of a key
 * (said in the summary). Exit 1: failed (key rejected, quota unreadable, too
 * many photos gone or lookups failed) or top-1 dropped beyond noise.
 *
 * Prints counts and reason codes only: never a URL (the PlantNet URL holds
 * the key) or a response body.
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import {
  type Accepted, type Candidate, type HistoryRow, type Outcome, type Plant, type RunRow,
  chunkOf, dropCheck, enoughQuota, failureReason, isoWeek, judge, metrics, parseCandidates,
  parseQuota, photoUrl, plantsWithPhotos, sampleHash, summary, CHUNKS,
} from './lib/plantnet-benchmark';

const PLANTNET = 'https://my-api.plantnet.org/v2';
const GBIF = 'https://api.gbif.org/v1';
const UA = { 'user-agent': 'rastrum-plantnet-benchmark' };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

let http: typeof fetch = fetch;

async function get(url: string, init: RequestInit = {}, ms = 30_000): Promise<Response> {
  return http(url, { ...init, headers: { ...UA, ...(init.headers ?? {}) }, signal: AbortSignal.timeout(ms) });
}

class Abort extends Error {
  constructor(readonly reason: string) { super(reason); }
}

// ── GBIF names ───────────────────────────────────────────────────────────

const cache = new Map<string, Promise<Accepted>>();

/** Caches a lookup, but not its failure: the next photo asks GBIF again. */
function cached(k: string, load: () => Promise<Accepted>): Promise<Accepted> {
  let p = cache.get(k);
  if (!p) {
    p = load();
    cache.set(k, p);
    p.catch(() => cache.delete(k));
  }
  return p;
}

async function gbifJson(path: string): Promise<Record<string, unknown> | null> {
  const res = await get(`${GBIF}${path}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`gbif ${res.status}`);
  return await res.json() as Record<string, unknown>;
}

const num = (v: unknown) => (typeof v === 'number' ? v : null);

function byKey(key: number): Promise<Accepted> {
  return cached(`k${key}`, async () => {
    let rec = await gbifJson(`/species/${key}`);
    const acceptedKey = num(rec?.acceptedKey);
    if (rec && acceptedKey !== null && acceptedKey !== key) rec = await gbifJson(`/species/${acceptedKey}`);
    if (!rec) return { species: null, genus: null };
    return { species: num(rec.speciesKey) ?? num(rec.key), genus: num(rec.genusKey) };
  });
}

function byName(name: string): Promise<Accepted> {
  return cached(`n${name}`, async () => {
    const m = await gbifJson(`/species/match?kingdom=Plantae&name=${encodeURIComponent(name)}`);
    const key = num(m?.acceptedUsageKey) ?? num(m?.usageKey);
    return key === null || m?.matchType === 'NONE' ? { species: null, genus: null } : byKey(key);
  });
}

const resolve = (c: Candidate) => (c.gbifId !== null ? byKey(c.gbifId) : byName(c.name));

// ── PlantNet ─────────────────────────────────────────────────────────────

async function quota(key: string) {
  const res = await get(`${PLANTNET}/quota/daily?api-key=${encodeURIComponent(key)}`);
  if (res.status === 401 || res.status === 403) throw new Abort('plantnet_key_rejected');
  if (!res.ok) throw new Abort('quota_unreadable');
  const q = parseQuota(await res.json().catch(() => null));
  if (!q) throw new Abort('quota_unreadable');
  return q;
}

async function identify(key: string, bytes: Uint8Array<ArrayBuffer>): Promise<Candidate[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const form = new FormData();
    form.append('images', new Blob([bytes], { type: 'image/jpeg' }), 'photo.jpg');
    form.append('organs', 'auto');
    const res = await get(`${PLANTNET}/identify/all?api-key=${encodeURIComponent(key)}&lang=es&nb-results=5`, { method: 'POST', body: form }, 60_000);
    if (res.status === 401 || res.status === 403) throw new Abort('plantnet_key_rejected');
    if (res.status === 429) throw new Abort('plantnet_quota');
    // PlantNet answers 404 "Species not found" when it has no candidate.
    if (res.status === 404) return [];
    if (res.ok) return parseCandidates(await res.json());
    if (res.status < 500) throw new Error(`plantnet ${res.status}`);
  }
  throw new Error('plantnet 5xx');
}

async function measure(key: string, p: Plant): Promise<Outcome> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const res = await get(photoUrl(p));
    // The open-data bucket answers 403 or 404 once a photo is gone.
    if (res.status === 403 || res.status === 404) return { kind: 'unavailable' };
    if (!res.ok) return { kind: 'error', reason: 'photo' };
    bytes = new Uint8Array(await res.arrayBuffer());
  } catch {
    return { kind: 'error', reason: 'photo' };
  }
  try {
    const candidates = await identify(key, bytes);
    const expected = await byKey(p.key);
    const resolved = [];
    for (const c of candidates.slice(0, 5)) resolved.push({ score: c.score, accepted: await resolve(c) });
    return judge(expected, resolved);
  } catch (e) {
    if (e instanceof Abort) throw e;
    return { kind: 'error', reason: 'lookup' };
  }
}

// ── Main ─────────────────────────────────────────────────────────────────

export interface RunInput {
  key: string;
  plants: Plant[];
  history: HistoryRow[];
  chunk: number;
  fetch?: typeof fetch;
}

/** One benchmark run: the row to store, the summary text and the exit code. */
export async function runBenchmark(input: RunInput): Promise<{ row: RunRow; text: string; code: number }> {
  http = input.fetch ?? fetch;
  cache.clear();
  const { key, chunk } = input;
  const sample = chunkOf(input.plants, chunk);
  const base: RunRow = { status: 'failed', reason: null, chunk, sample_hash: sampleHash(sample), quota_remaining: null };
  const done = (row: RunRow, d: Parameters<typeof summary>[1], code: number) => ({ row, text: summary(row, d), code });

  // No key yet is a known state (the secret is set when the key is
  // rotated): skip and say so every week instead of failing. A key PlantNet
  // rejects is still a failure.
  if (!key) return done({ ...base, status: 'skipped', reason: 'no_key' }, null, 0);
  try {
    const q = await quota(key);
    base.quota_remaining = q.remaining;
    if (!enoughQuota(q, sample.length)) return done({ ...base, status: 'skipped', reason: 'quota_low' }, null, 0);
    const outcomes: Outcome[] = [];
    for (const p of sample) outcomes.push(await measure(key, p));
    const m = metrics(outcomes);
    const d = dropCheck(m, base.sample_hash, input.history);
    const reason = failureReason(m, d);
    // Too many failed lookups make the counts unusable, also as a later baseline.
    const row: RunRow = { ...base, ...m, status: reason === 'too_many_errors' ? 'failed' : 'measured', reason };
    return done(row, d, reason ? 1 : 0);
  } catch (e) {
    return done({ ...base, reason: e instanceof Abort ? e.reason : 'unexpected' }, null, 1);
  }
}

async function main(): Promise<number> {
  const out = arg('--out');
  const historyFile = arg('--history');
  if (!out || !historyFile) { console.error('usage: --history <json> --out <json> [--chunk N]'); return 2; }
  const plants = plantsWithPhotos(JSON.parse(readFileSync('src/data/species-mx.json', 'utf8')));
  const history = JSON.parse(readFileSync(historyFile, 'utf8')) as HistoryRow[];
  if (!Array.isArray(history)) { console.error('history is not a list'); return 2; }
  const chunk = arg('--chunk') !== undefined ? Number(arg('--chunk')) : isoWeek(new Date()) % CHUNKS;
  if (!Number.isInteger(chunk) || chunk < 0 || chunk >= CHUNKS) { console.error('chunk out of range'); return 2; }

  const { row, text, code } = await runBenchmark({ key: process.env.PLANTNET_API_KEY ?? '', plants, history, chunk });
  writeFileSync(out, JSON.stringify(row));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  if (row.reason === 'no_key') console.log('::warning::PlantNet benchmark skipped: PLANTNET_API_KEY is not set in Actions');
  else if (row.status === 'skipped') console.log('::notice::PlantNet benchmark skipped: little identify quota left today');
  else if (row.reason) console.log(`::error::PlantNet benchmark: ${row.reason}`);
  console.log(`plantnet-benchmark: chunk ${chunk + 1}/${CHUNKS}, ${row.status}${row.reason ? ` (${row.reason})` : ''}`);
  return code;
}

if (process.argv[1] && /scripts\/plantnet-benchmark\.ts$/.test(process.argv[1])) {
  main().then((c) => process.exit(c), () => { console.error('plantnet-benchmark: unexpected failure'); process.exit(1); });
}
