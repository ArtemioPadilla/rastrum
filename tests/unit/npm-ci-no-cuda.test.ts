/**
 * onnxruntime-node (a dependency of @huggingface/transformers that the site
 * never runs) downloads CUDA binaries from NuGet when it is installed. When
 * NuGet did not answer on 2026-12-22, `npm ci` failed and the deploy with it.
 * Every workflow that installs the site's packages skips that download.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const WORKFLOWS = join(__dirname, '../../.github/workflows');
/** Installs another package.json, without onnxruntime-node. */
const OTHER_PACKAGE = ['og-card-worker.yml'];

const installs = readdirSync(WORKFLOWS).filter((f) => {
  if (!f.endsWith('.yml') || OTHER_PACKAGE.includes(f)) return false;
  const lines = readFileSync(join(WORKFLOWS, f), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l));
  return lines.some((l) => /\bnpm (ci|install|i)\b/.test(l) && !l.includes('--ignore-scripts'));
});

describe('npm ci in workflows', () => {
  it('finds them (sanity)', () => {
    expect(installs).toEqual(expect.arrayContaining(['ci.yml', 'deploy.yml', 'e2e.yml']));
  });

  it.each(installs)('%s skips the CUDA download', (f) => {
    const src = readFileSync(join(WORKFLOWS, f), 'utf8');
    expect(src).toMatch(/^env:\n(?: {2}.*\n)* {2}ONNXRUNTIME_NODE_INSTALL: skip$/m);
  });
});
