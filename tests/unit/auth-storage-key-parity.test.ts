/**
 * The e2e auth fixture, the Supabase client and observe.ts's fast path must
 * all use the same localStorage key. The fixture wrote
 * `sb-<ref>-auth-token` while the client reads 'rastrum-auth-v1', so every
 * authedPage / expertPage / adminPage / modPage e2e test ran signed out
 * while claiming to test the signed-in state.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SUPABASE_AUTH_STORAGE_KEY } from '../../src/lib/auth-storage-key';

const ROOT = join(__dirname, '../..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('auth storage key: one source', () => {
  it('the Supabase client persists the session under the shared constant', () => {
    expect(read('src/lib/supabase.ts')).toMatch(/storageKey:\s*SUPABASE_AUTH_STORAGE_KEY\b/);
  });

  it('the e2e fixture writes the session under the shared constant, never a literal key', () => {
    const fixture = read('tests/e2e/fixtures/auth.ts');
    expect(fixture).toMatch(/from '\.\.\/\.\.\/\.\.\/src\/lib\/auth-storage-key'/);
    expect(fixture).toMatch(/localStorage\.setItem\(storageKey,/);
    expect(fixture).toMatch(/storageKey:\s*SUPABASE_AUTH_STORAGE_KEY\b/);
    expect(fixture).not.toMatch(/auth-token|rastrum-auth-v\d/);
  });

  it("observe.ts's fast path reads the same key, not the supabase-js default", () => {
    const observe = read('src/lib/observe.ts');
    expect(observe).toMatch(/localStorage\.getItem\(SUPABASE_AUTH_STORAGE_KEY\)/);
    expect(observe).not.toMatch(/startsWith\('sb-'\)/);
  });

  it('no other source hard-codes the key', () => {
    for (const f of ['src/lib/supabase.ts', 'src/lib/auth.ts', 'src/lib/observe.ts']) {
      expect(read(f).replace(/\/\/.*|\/\*[\s\S]*?\*\//g, '')).not.toContain(`'${SUPABASE_AUTH_STORAGE_KEY}'`);
    }
  });
});
