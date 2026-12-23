import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CHUNKS, MAX_UNAVAILABLE, chunkOf, dropCheck, enoughQuota, isDrop, isoWeek, metrics,
  parseCandidates, plantsWithPhotos, sampleHash, type Plant,
} from '../../scripts/lib/plantnet-benchmark';
import { runBenchmark } from '../../scripts/plantnet-benchmark';

const ROOT = join(__dirname, '../..');
const species = JSON.parse(readFileSync(join(ROOT, 'src/data/species-mx.json'), 'utf8'));

// GBIF stand-in: 100 is accepted species A (genus 10); 101 is a synonym of
// 100; 200 is species B in genus 10; 300 is species C in genus 30.
const GBIF: Record<number, Record<string, unknown>> = {
  100: { key: 100, speciesKey: 100, genusKey: 10 },
  101: { key: 101, acceptedKey: 100, speciesKey: 101, genusKey: 11 },
  200: { key: 200, speciesKey: 200, genusKey: 10 },
  300: { key: 300, speciesKey: 300, genusKey: 30 },
};

type Answer = number | 'none' | 'gone' | Array<[number, number]>;

/** A fake network: photo id → PlantNet answer ([gbifId, score][] or a single top-1 id). */
function fakeNet(answers: Record<number, Answer>, opts: { quota?: [number, number]; quotaStatus?: number; identifyStatus?: number } = {}) {
  const calls = { identify: 0, quota: 0 };
  const photoOf = new Map<string, number>();
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });
    if (url.hostname === 'inaturalist-open-data.s3.amazonaws.com') {
      const id = Number(url.pathname.split('/')[2]);
      if (answers[id] === 'gone') return new Response('', { status: 403 });
      return new Response(new Uint8Array([id % 256, 1, 2]));
    }
    if (url.hostname === 'my-api.plantnet.org') {
      expect(url.searchParams.get('api-key')).toBe('k');
      if (url.pathname === '/v2/quota/daily') {
        calls.quota++;
        if (opts.quotaStatus) return json({}, opts.quotaStatus);
        const [remaining, total] = opts.quota ?? [450, 500];
        return json({ day: '2026-12-22', quota: { identify: { count: total - remaining, total, remaining } } });
      }
      calls.identify++;
      if (opts.identifyStatus) return json({}, opts.identifyStatus);
      const form = init?.body as FormData;
      const bytes = new Uint8Array(await (form.get('images') as Blob).arrayBuffer());
      const id = [...photoOf.values()].find((v) => v % 256 === bytes[0]) as number;
      const a = answers[id];
      if (a === 'none') return json({ message: 'Species not found' }, 404);
      const list = typeof a === 'number' ? [[a, 0.9]] : (a as Array<[number, number]>);
      return json({ results: list.map(([g, score]) => ({ score, gbif: { id: String(g) }, species: { scientificNameWithoutAuthor: `S${g}` } })) });
    }
    if (url.hostname === 'api.gbif.org') {
      const k = Number(url.pathname.split('/').pop());
      return GBIF[k] ? json(GBIF[k]) : new Response('', { status: 404 });
    }
    throw new Error(`unexpected host ${url.hostname}`);
  }) as typeof fetch;
  return { f, calls, register: (plants: Plant[]) => plants.forEach((p) => photoOf.set(String(p.photo.id), p.photo.id)) };
}

/** Plants all expecting species 100, one per photo id; chunk 0 holds every CHUNKS-th. */
function plantsFor(ids: number[]): Plant[] {
  return ids.flatMap((id) => Array.from({ length: CHUNKS }, (_, c) => ({ key: 100, name: 'A', photo: { id: id + 1000 * c, ext: 'jpg' } })));
}

async function run(answers: Record<number, Answer>, ids: number[], opts = {}, history = []) {
  const plants = plantsFor(ids);
  const net = fakeNet(answers, opts);
  net.register(plants);
  const r = await runBenchmark({ key: 'k', plants, history, chunk: 0, fetch: net.f });
  return { ...r, calls: net.calls, sample: chunkOf(plants, 0) };
}

describe('plantnet benchmark: one run', () => {
  it('counts a synonym as the right species, a sibling as right genus only, and the top 5', async () => {
    const { row, code } = await run({
      1: 101,                      // synonym of 100: right species and genus
      2: 200,                      // same genus, other species
      3: [[300, 0.5], [100, 0.2]], // wrong top-1, right in top 5
      4: 'none',                   // PlantNet has no candidate
    }, [1, 2, 3, 4]);
    expect(code).toBe(0);
    expect(row).toMatchObject({
      status: 'measured', reason: null, n: 4, top1_species: 1, top1_genus: 2, top5_species: 2, no_answer: 1,
      unavailable: 0, errors: 0, wrong_at_or_above_floor: 2, right_below_floor: 0,
      median_conf_right: 0.9, median_conf_wrong: 0.7,
    });
  });

  it('leaves unavailable photos out of n, and fails with too many of them', async () => {
    const ok = await run({ 1: 100, 2: 'gone' }, [1, 2]);
    expect(ok.row).toMatchObject({ n: 1, unavailable: 1, status: 'measured', reason: null });
    expect(ok.calls.identify).toBe(1);
    const ids = Array.from({ length: MAX_UNAVAILABLE + 2 }, (_, i) => i + 1);
    const gone = await run(Object.fromEntries(ids.map((i) => [i, i <= MAX_UNAVAILABLE + 1 ? 'gone' : 100])), ids);
    expect(gone.row).toMatchObject({ unavailable: MAX_UNAVAILABLE + 1, reason: 'photos_unavailable' });
    expect(gone.code).toBe(1);
  });

  it('skips, without identifying anything, when little quota is left', async () => {
    const r = await run({ 1: 100 }, [1], { quota: [90, 500] });
    expect(r.row).toMatchObject({ status: 'skipped', reason: 'quota_low', quota_remaining: 90 });
    expect(r.code).toBe(0);
    expect(r.calls.identify).toBe(0);
  });

  it('fails, not "no answer", when PlantNet rejects the key', async () => {
    expect((await run({ 1: 100 }, [1], { quotaStatus: 401 })).row).toMatchObject({ status: 'failed', reason: 'plantnet_key_rejected' });
    const r = await run({ 1: 100 }, [1], { identifyStatus: 403 });
    expect(r.row).toMatchObject({ status: 'failed', reason: 'plantnet_key_rejected' });
    expect(r.code).toBe(1);
  });

  it('skips, and asks nothing of PlantNet, without a key', async () => {
    const net = fakeNet({});
    const r = await runBenchmark({ key: '', plants: plantsFor([1]), history: [], chunk: 0, fetch: net.f });
    expect(r).toMatchObject({ code: 0, row: { status: 'skipped', reason: 'no_key' } });
    expect(net.calls).toEqual({ identify: 0, quota: 0 });
    expect(r.text).toContain('skipped (no_key)');
  });

  it('fails on a drop against earlier runs of the same photos only', async () => {
    const ids = Array.from({ length: 10 }, (_, i) => i + 1);
    const answers = Object.fromEntries(ids.map((i) => [i, i <= 4 ? 100 : 300]));
    const hash = sampleHash(chunkOf(plantsFor(ids), 0));
    const earlier = [{ status: 'measured', sample_hash: hash, n: 10, top1_species: 10 }];
    const r = await run(answers, ids, {}, earlier as never);
    expect(r.row).toMatchObject({ top1_species: 4, reason: 'top1_drop' });
    expect(r.code).toBe(1);
    expect(r.text).toContain('Baseline over 1 earlier run(s)');
    const other = await run(answers, ids, {}, [{ ...earlier[0], sample_hash: 'other' }] as never);
    expect(other.row.reason).toBeNull();
  });

  it('asks GBIF again after a failed lookup instead of failing every later photo', async () => {
    let fails = 1;
    const plants = plantsFor([1, 2, 3, 4, 5]);
    const net = fakeNet({ 1: 100, 2: 100, 3: 100, 4: 100, 5: 100 });
    net.register(plants);
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input)).hostname === 'api.gbif.org' && fails-- > 0) return new Response('', { status: 503 });
      return net.f(input, init);
    }) as typeof fetch;
    const r = await runBenchmark({ key: 'k', plants, history: [], chunk: 0, fetch: flaky });
    expect(r.row).toMatchObject({ errors: 1, n: 4, top1_species: 4, reason: null });
  });

  it('prints counts only: no URL and no key in the row or summary', async () => {
    const r = await run({ 1: 100 }, [1]);
    const all = JSON.stringify(r.row) + r.text;
    expect(all).not.toMatch(/https?:|api-key|\bk\b=/);
  });
});

describe('plantnet benchmark: rules', () => {
  it('the drop bound: at n = 35 and p = 0.8, 23 fails and 24 passes', () => {
    expect(isDrop(23, 35, 0.8)).toBe(true);
    expect(isDrop(24, 35, 0.8)).toBe(false);
    // A small sample never fails on fewer than 3 photos.
    expect(isDrop(8, 10, 1)).toBe(false);
    expect(isDrop(7, 10, 1)).toBe(true);
    const m = { ...metrics([]), n: 35, top1_species: 24 };
    expect(dropCheck(m, 'h', [{ status: 'measured', sample_hash: 'h', n: 35, top1_species: 28 }])).toMatchObject({ limit: 24, dropped: false });
  });

  it('quota: skips below max(sample + 50, 20% of the daily total)', () => {
    expect(enoughQuota({ remaining: 100, total: 500 }, 35)).toBe(true);
    expect(enoughQuota({ remaining: 99, total: 500 }, 35)).toBe(false);
    expect(enoughQuota({ remaining: 85, total: 200 }, 35)).toBe(true);
    expect(enoughQuota({ remaining: 84, total: 200 }, 35)).toBe(false);
    expect(enoughQuota({ remaining: 999, total: 5000 }, 35)).toBe(false);
    expect(enoughQuota({ remaining: 1000, total: 5000 }, 35)).toBe(true);
  });

  it('reads PlantNet candidates best first, with or without a GBIF id', () => {
    expect(parseCandidates({ results: [
      { score: 0.1, species: { scientificNameWithoutAuthor: 'B' } },
      { score: 0.7, gbif: { id: '42' }, species: { scientificNameWithoutAuthor: 'A' } },
      { score: 'x' },
    ] })).toEqual([{ score: 0.7, gbifId: 42, name: 'A' }, { score: 0.1, gbifId: null, name: 'B' }]);
  });

  it('isoWeek follows ISO 8601', () => {
    expect(isoWeek(new Date('2026-12-21T00:00:00Z'))).toBe(52);
    expect(isoWeek(new Date('2027-01-04T00:00:00Z'))).toBe(1);
    expect(isoWeek(new Date('2026-01-01T00:00:00Z'))).toBe(1);
  });
});

describe('plantnet benchmark: the labelled set', () => {
  const plants = plantsWithPhotos(species);
  it('uses every plant with a photo, each in exactly one chunk of at most 35', () => {
    const withPhoto = species.species.filter((s: { kingdom: string; photo?: unknown }) => s.kingdom === 'Plantae' && s.photo);
    expect(plants.length).toBe(withPhoto.length);
    expect(plants.length).toBeGreaterThan(100);
    const chunks = Array.from({ length: CHUNKS }, (_, c) => chunkOf(plants, c));
    expect(chunks.flat().map((p) => p.key).sort()).toEqual(plants.map((p) => p.key).sort());
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(35);
    expect(new Set(chunks.map(sampleHash)).size).toBe(CHUNKS);
  });
});

describe('plantnet benchmark: workflow', () => {
  const wf = readFileSync(join(ROOT, '.github/workflows/plantnet-benchmark.yml'), 'utf8');
  const step = (name: string) => {
    const at = wf.indexOf(`- name: ${name}`);
    expect(at, name).toBeGreaterThan(-1);
    return { at, body: wf.slice(at, wf.indexOf('- name:', at + 10) > 0 ? wf.indexOf('- name:', at + 10) : undefined) };
  };

  it('is watched by ops-alert under its exact name', () => {
    expect(wf).toMatch(/^name: PlantNet benchmark$/m);
    expect(readFileSync(join(ROOT, '.github/workflows/ops-alert.yml'), 'utf8')).toMatch(/^ {6}- PlantNet benchmark$/m);
  });

  it('runs weekly before the Monday digest, and produces no required check', () => {
    expect(wf).toContain("- cron: '41 8 * * 1'");
    const digest = readFileSync(join(ROOT, '.github/workflows/maintainer-digest.yml'), 'utf8');
    expect(digest).toContain("- cron: '17 10 * * 1'");
    expect(wf).not.toMatch(/^ {2}(audit|test|validate|verify|CodeQL|Analyze[^:]*):/m);
  });

  it('reads the key only from PLANTNET_API_KEY, and only in the step that measures', () => {
    expect(wf.match(/secrets\.PLANTNET_API_KEY/g)).toHaveLength(1);
    expect(step('Measure').body).toContain('PLANTNET_API_KEY: ${{ secrets.PLANTNET_API_KEY }}');
    expect(wf).not.toMatch(/secrets\.(ANTHROPIC|OPENAI|GEMINI|AZURE|VERTEX|AWS)/);
  });

  it('reads earlier runs before measuring, stores every run, and fails on a failed run', () => {
    expect(step('Read earlier runs (counts only, never printed)').at).toBeLessThan(step('Measure').at);
    expect(step('Store the run').body).toContain('if: always()');
    // hashFiles() only sees the workspace: on $RUNNER_TEMP it is always empty.
    expect(wf).not.toContain('hashFiles(');
    expect(step('Store the run').body).toContain('[ ! -s "$RUNNER_TEMP/row.json" ]');
    expect(step('Store the run').at).toBeLessThan(step('Result').at);
    expect(step('Result').body).toContain('exit 1');
    expect(step('Measure').body).toContain('--history "$RUNNER_TEMP/history.json" --out "$RUNNER_TEMP/row.json"');
  });
});
