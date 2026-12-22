/**
 * End-of-schema grant blocks must appear exactly once.
 *
 * These blocks run after the blanket table/function grants and narrow them
 * again. A duplicated block is idempotent on its own, but a table-level
 * REVOKE also drops the column grants issued before it, so with two copies
 * the second silently decides the result and a maintainer editing the other
 * copy's column list changes nothing. A merge produced exactly that for the
 * sponsorships block.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schema = readFileSync(join(__dirname, '../../docs/specs/infra/supabase-schema.sql'), 'utf8');

const SINGLETON_HEADERS = [
  '-- SPONSORSHIPS COLUMN-LEVEL SELECT',
  '-- OBSERVATIONS COLUMN-LEVEL SELECT',
  '-- SERVICE_ROLE-ONLY DEFINER FUNCTIONS',
  '-- ANON: USERS COLUMN-LEVEL SELECT + AUTHENTICATED-ONLY VIEWS',
  '-- AUTHENTICATED: USERS COLUMN-LEVEL SELECT',
  '-- USERS: NARROW SELECT RIGHT AFTER THE BLANKET GRANTS',
];

const SINGLETON_STATEMENTS = [
  'REVOKE SELECT ON public.sponsorships FROM anon, authenticated;',
  'REVOKE SELECT ON public.observations FROM anon, authenticated;',
  'REVOKE SELECT ON public.media_files FROM anon, authenticated;',
  'REVOKE INSERT, UPDATE, DELETE ON public.sponsor_pools FROM anon, authenticated;',
  'REVOKE SELECT ON public.users FROM anon;',
  'REVOKE SELECT ON public.users FROM authenticated;',
];

const count = (needle: string) => schema.split(needle).length - 1;

describe('end-of-schema grant blocks are not duplicated', () => {
  for (const h of SINGLETON_HEADERS) {
    it(`"${h}" appears exactly once`, () => {
      expect(schema.split('\n').filter((l) => l.startsWith(h)).length).toBe(1);
    });
  }
  for (const stmt of SINGLETON_STATEMENTS) {
    it(`"${stmt}" appears exactly once`, () => {
      expect(count(stmt)).toBe(1);
    });
  }
});
