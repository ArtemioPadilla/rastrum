import { describe, expect, it } from 'vitest';
import { ilikeAny } from '../../src/lib/postgrest-search';

describe('ilikeAny', () => {
  it('searches each column for the term', () => {
    expect(ilikeAny(['username', 'display_name'], 'ana')).toBe('username.ilike.%ana%,display_name.ilike.%ana%');
  });
  it.each([
    ['a,id.not.is.null', 'username.ilike.%a id.not.is.null%'],
    ['x)or(id.eq.1', 'username.ilike.%x or id.eq.1%'],
    ['"quoted"\\', 'username.ilike.%quoted%'],
    ['100%*', 'username.ilike.%100%'],
  ])('what is typed can only be text to match: %s', (term, expected) => {
    const f = ilikeAny(['username'], term)!;
    expect(f).toBe(expected);
    expect(f.split(',')).toHaveLength(1);
  });
  it('is null when nothing is left to search for', () => {
    expect(ilikeAny(['username'], ' ,() ')).toBeNull();
  });
});
