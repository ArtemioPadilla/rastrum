import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (p: string) => readFileSync(resolve(__dirname, '../..', p), 'utf8');

function listAfter(src: string, marker: RegExp): string[] {
  const m = src.match(marker);
  if (!m) throw new Error(`not found: ${marker}`);
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
}

// The tokens pages offer the scopes in _shared/token-scopes.ts, no more.
describe('tokens pages scope picker', () => {
  const choosable = listAfter(read('supabase/functions/_shared/token-scopes.ts'), /TOKEN_SCOPES = \[([^\]]*)\]/);
  const retired = listAfter(read('supabase/functions/_shared/token-scopes.ts'), /RETIRED_SCOPES = \[([^\]]*)\]/);

  it('knows the retired scope', () => {
    expect(retired).toContain('read_all');
    expect(choosable).not.toContain('read_all');
  });

  for (const page of ['src/pages/en/profile/tokens.astro', 'src/pages/es/perfil/tokens.astro']) {
    it(`${page} offers exactly the choosable scopes`, () => {
      const offered = listAfter(read(page), /\{\[([^\]]*)\]\.map\(scope =>/);
      expect([...offered].sort()).toEqual([...choosable].sort());
    });
  }
});
