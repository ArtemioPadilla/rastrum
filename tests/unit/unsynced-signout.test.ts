import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

vi.mock('../../src/lib/supabase', () => ({ getCachedSession: async () => ({ user: { id: 'u-me' } }) }));
vi.mock('../../src/lib/db', () => ({
  getDB: () => { throw new DOMException('Internal error opening backing store', 'UnknownError'); },
}));

describe('signing out is never blocked by the unsynced check', () => {
  it('goes ahead when this device\'s storage cannot be read', async () => {
    const { confirmSignOutWithUnsynced } = await import('../../src/lib/unsynced');
    await expect(confirmSignOutWithUnsynced('en')).resolves.toBe(true);
  });

  it.each([
    'src/components/Header.astro',
    'src/components/MobileDrawer.astro',
    'src/components/ProfileEditForm.astro',
    'src/components/ProfileSecurityForm.astro',
  ])('%s goes ahead when the check itself fails to load', (file) => {
    const src = readFileSync(file, 'utf8');
    expect(src).toMatch(/const goAhead = await import\('\.\.\/lib\/unsynced'\)\s*\.then\(\(m\) => m\.confirmSignOutWithUnsynced\(.*\)\)\s*\.catch\(\(\) => true\);\s*if \(!goAhead\) return;/);
  });
});
