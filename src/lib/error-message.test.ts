import { describe, it, expect } from 'vitest';
import { errorMessage } from './error-message';

describe('errorMessage', () => {
  it('reads Error, string and PostgREST/Auth error objects', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage({ code: '42501', message: 'permission denied for table x', details: null, hint: null })).toBe('permission denied for table x');
    expect(errorMessage({ error: 'invalid_grant', error_description: 'Token expired' })).toBe('Token expired');
    expect(errorMessage({ details: 'only details' })).toBe('only details');
    expect(errorMessage({ code: 'PGRST116' })).toBe('PGRST116');
    expect(errorMessage({ error: { message: 'nested' } })).toBe('nested');
  });

  it('never returns "[object Object]"', () => {
    for (const v of [{}, { message: '' }, { foo: 1 }, Object.create(null), [], new Error('')]) {
      expect(errorMessage(v)).toBe('Unknown error');
    }
    expect(errorMessage(null, 'x')).toBe('x');
    expect(errorMessage(undefined)).toBe('Unknown error');
    expect(errorMessage(42)).toBe('42');
  });
});
