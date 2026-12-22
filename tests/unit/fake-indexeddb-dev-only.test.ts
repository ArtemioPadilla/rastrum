/**
 * fake-indexeddb runs Dexie under the outbox tests only: a pinned dev
 * dependency that no shipped file imports, so it never reaches the PWA bundle.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? files(p) : [p];
  });
}

describe('fake-indexeddb', () => {
  it('is a dev dependency pinned to one version', () => {
    expect(pkg.dependencies?.['fake-indexeddb']).toBeUndefined();
    expect(pkg.devDependencies['fake-indexeddb']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('no shipped source imports it', () => {
    const hits = [...files('src'), ...files('public')]
      .filter((f) => /\.(ts|astro|js|mjs)$/.test(f) && !/\.test\.ts$/.test(f))
      .filter((f) => readFileSync(f, 'utf8').includes('fake-indexeddb'));
    expect(hits).toEqual([]);
  });
});
