import { describe, it, expect } from 'vitest';
import { nameLooksTakenFromEmail } from '../../src/lib/name-from-email';

describe('nameLooksTakenFromEmail', () => {
  it('is true when the name is exactly the part before the @ and no provider sent a name', () => {
    expect(nameLooksTakenFromEmail('maria.lopez', 'maria.lopez@example.org', {})).toBe(true);
    expect(nameLooksTakenFromEmail('maria.lopez', 'maria.lopez@example.org', null)).toBe(true);
    expect(nameLooksTakenFromEmail('maria.lopez', 'maria.lopez@example.org', { full_name: '' })).toBe(true);
  });

  it('is false when a provider sent a name', () => {
    for (const k of ['full_name', 'name', 'user_name']) {
      expect(nameLooksTakenFromEmail('maria.lopez', 'maria.lopez@example.org', { [k]: 'maria.lopez' })).toBe(false);
    }
  });

  it('is false for any other name, an exact match only', () => {
    expect(nameLooksTakenFromEmail('María López', 'maria.lopez@example.org', {})).toBe(false);
    expect(nameLooksTakenFromEmail('Maria.lopez', 'maria.lopez@example.org', {})).toBe(false);
    expect(nameLooksTakenFromEmail('maria.lopez ', 'maria.lopez@example.org', {})).toBe(false);
    expect(nameLooksTakenFromEmail('maria', 'maria.lopez@example.org', {})).toBe(false);
  });

  it('is false without a name or an email', () => {
    expect(nameLooksTakenFromEmail(null, 'maria@example.org', {})).toBe(false);
    expect(nameLooksTakenFromEmail('', 'maria@example.org', {})).toBe(false);
    expect(nameLooksTakenFromEmail('maria', null, {})).toBe(false);
    expect(nameLooksTakenFromEmail('maria', 'no-at-sign', {})).toBe(false);
    expect(nameLooksTakenFromEmail('no-at-sig', 'no-at-sign', {})).toBe(false);
    expect(nameLooksTakenFromEmail('', '@example.org', {})).toBe(false);
  });
});
