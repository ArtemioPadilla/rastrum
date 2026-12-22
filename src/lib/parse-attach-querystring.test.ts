import { describe, it, expect } from 'vitest';
import { parseAttachQuerystring } from './parse-attach-querystring';
import { ENTITY_KINDS } from './chat-entities/types';

describe('parseAttachQuerystring', () => {
  const KINDS = ENTITY_KINDS;

  it('returns null for empty input', () => {
    expect(parseAttachQuerystring(null)).toBeNull();
    expect(parseAttachQuerystring('')).toBeNull();
  });

  it('parses kind:id form', () => {
    expect(parseAttachQuerystring('observation:abc-123')).toEqual({
      kind: 'observation',
      id: 'abc-123',
    });
  });

  it('rejects unknown kind', () => {
    expect(parseAttachQuerystring('foo:bar')).toBeNull();
  });

  it('rejects malformed input (missing colon)', () => {
    expect(parseAttachQuerystring('observation')).toBeNull();
  });

  it('rejects empty id segment', () => {
    expect(parseAttachQuerystring('observation:')).toBeNull();
  });

  it('accepts every supported kind', () => {
    for (const k of KINDS) {
      expect(parseAttachQuerystring(`${k}:x`)?.kind).toBe(k);
    }
  });

  it('accepts a location slug', () => {
    expect(parseAttachQuerystring('location:reserva-tehuacan')).toEqual({
      kind: 'location',
      id: 'reserva-tehuacan',
    });
  });
});
