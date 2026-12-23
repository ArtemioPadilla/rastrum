// Read-only: samples media files already served and prints how many still
// carry a camera position, by format. Counts only: no URL, id or position is
// printed, and nothing is written anywhere.
//
//   PUBLIC_SUPABASE_URL=… SUPABASE_KEY=… npx --yes tsx scripts/media-location-sample.ts [--limit 300] [--max-mb 60]
//
// SUPABASE_KEY may be the publishable key (rows any visitor can read) or the
// service role key (every row). The most recent rows are sampled.
import { add, findingOf, formatOf, render, type Tally } from './lib/media-location-sample';

const arg = (name: string, fallback: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? Number(process.argv[i + 1]) : fallback;
};
const LIMIT = arg('limit', 300);
const MAX_BYTES = arg('max-mb', 60) * 1024 * 1024;
const BASE = process.env.PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const KEY = process.env.SUPABASE_KEY ?? process.env.SUPABASE_SERVICE_ROLE_KEY ?? process.env.PUBLIC_SUPABASE_ANON_KEY;
if (!BASE || !KEY) {
  process.stderr.write('Set PUBLIC_SUPABASE_URL and SUPABASE_KEY.\n');
  process.exit(2);
}

const rowsRes = await fetch(
  `${BASE}/rest/v1/media_files?select=url&deleted_at=is.null&url=not.is.null&order=created_at.desc&limit=${LIMIT}`,
  { headers: { apikey: KEY, authorization: `Bearer ${KEY}` } },
);
if (!rowsRes.ok) {
  process.stderr.write(`media_files read failed: HTTP ${rowsRes.status}\n`);
  process.exit(1);
}
const urls = ((await rowsRes.json()) as Array<{ url: string }>).map((r) => r.url);

const tally: Tally = {};
const extra = { sampled: urls.length, fetch_failed: 0, skipped_too_large: 0 };
let next = 0;
async function worker(): Promise<void> {
  while (next < urls.length) {
    const url = urls[next++];
    try {
      const res = await fetch(url);
      if (!res.ok) { extra.fetch_failed++; await res.body?.cancel(); continue; }
      if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) { extra.skipped_too_large++; await res.body?.cancel(); continue; }
      const blob = new Blob([await res.arrayBuffer()], { type: res.headers.get('content-type') ?? '' });
      const format = formatOf(new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
      add(tally, format, await findingOf(blob));
    } catch {
      extra.fetch_failed++;
    }
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
process.stdout.write(render(tally, extra) + '\n');
