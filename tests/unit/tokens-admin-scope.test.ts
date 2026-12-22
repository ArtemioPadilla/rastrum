/**
 * The admin scope is offered to admins only. The tokens function refuses it
 * on create unless has_role says the caller is an admin (Deno tests in
 * supabase/functions/tokens/index.test.ts); the tokens page, in both
 * languages, renders that checkbox hidden and shows it only to an admin.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '../..');
const PAGES = ['src/pages/en/profile/tokens.astro', 'src/pages/es/perfil/tokens.astro'];

describe.each(PAGES)('%s', (page) => {
  const src = readFileSync(join(ROOT, page), 'utf8');

  it('renders the admin scope hidden', () => {
    expect(src).toContain("scope === 'admin' && 'hidden'");
    expect(src).toContain("data-admin-scope={scope === 'admin' ? '' : undefined}");
  });

  it('shows it only when the user holds the admin role', () => {
    expect(src).toMatch(/getUserRoles\(u\?\.id\)\)\.then\(\(roles\) => \{\s*if \(roles\.has\('admin'\)\) document\.querySelector\('\[data-admin-scope\]'\)\?\.classList\.remove\('hidden'\);/);
  });
});

it('the function refuses the admin scope without the role', () => {
  const fn = readFileSync(join(ROOT, 'supabase/functions/tokens/index.ts'), 'utf8');
  expect(fn).toMatch(/scopes\.includes\('admin'\)[\s\S]{0,200}rpc\('has_role', \{ uid: user\.id, r: 'admin' \}\)/);
});
