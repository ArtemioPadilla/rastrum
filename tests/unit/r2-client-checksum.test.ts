import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// @aws-sdk/client-s3 3.729+ puts a CRC32 checksum into presigned PUT URLs
// unless the client sets requestChecksumCalculation: 'WHEN_REQUIRED', and
// browser uploads to R2 then fail. Every S3 client is built by
// supabase/functions/_shared/r2-client.ts, which sets it.

const ROOT = join(__dirname, '..', '..');
const HELPER = 'supabase/functions/_shared/r2-client.ts';
const SKIP = new Set(['node_modules', '.git', 'dist', '.worktrees', '.astro', 'playwright-report', 'test-results']);

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(ts|mts|js|mjs|astro)$/.test(name)) out.push(relative(ROOT, path));
  }
  return out;
}

const scanned = ['supabase/functions', 'src', 'scripts', 'cli/src'].flatMap((d) => sources(join(ROOT, d)));
// The vendored SDK build defines S3Client; vendor.test.ts builds a bare
// client on purpose, to show what the default would do.
const ALLOWED = new Set([HELPER, 'supabase/functions/_vendor/aws-s3.js', 'supabase/functions/_vendor/vendor.test.ts']);

describe('every S3 client turns off the default checksum', () => {
  it('only the shared helper constructs an S3Client', () => {
    const offenders = scanned.filter((f) => !ALLOWED.has(f) && /new\s+S3Client\s*\(/.test(readFileSync(join(ROOT, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('the helper sets both checksum options to WHEN_REQUIRED', () => {
    const src = readFileSync(join(ROOT, HELPER), 'utf8');
    const call = src.slice(src.indexOf('new S3Client('), src.indexOf('});', src.indexOf('new S3Client(')));
    expect(call).toMatch(/requestChecksumCalculation:\s*'WHEN_REQUIRED'/);
    expect(call).toMatch(/responseChecksumValidation:\s*'WHEN_REQUIRED'/);
    expect(src.match(/new\s+S3Client\s*\(/g)?.length).toBe(1);
  });

  it('the functions that talk to R2 use the helper', () => {
    for (const fn of ['api', 'get-upload-url', 'delete-observation']) {
      const src = readFileSync(join(ROOT, 'supabase/functions', fn, 'index.ts'), 'utf8');
      expect(src, fn).toContain("from '../_shared/r2-client.ts'");
      expect(src, fn).toMatch(/r2Client\(/);
    }
  });

  it('vendor.test.ts pins the presign and DeleteObjects through the helper', () => {
    const src = readFileSync(join(ROOT, 'supabase/functions/_vendor/vendor.test.ts'), 'utf8');
    expect(src).toContain("from '../_shared/r2-client.ts'");
    expect(src).toMatch(/client = \(\) => r2Client\(endpoint, creds\)/);
  });
});
