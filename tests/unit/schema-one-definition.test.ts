/**
 * Each object in supabase-schema.sql is defined once.
 *
 * The file is applied top to bottom on every deploy. When a function,
 * policy, trigger, view or table is defined twice, only the last definition
 * counts, a maintainer editing the other copy changes nothing, and on an
 * existing database the earlier copy is live again between the two
 * statements of every apply. Change an object where it is defined.
 *
 * A second definition that the file needs (for example to exist before
 * something further down refers to it) goes in ALLOWED with the reason.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const schemaPath = join(__dirname, '../../docs/specs/infra/supabase-schema.sql');

const ALLOWED: Record<string, string> = {
  'function recompute_consensus(uuid)':
    'consensus-untouched.test.ts pins text that only the earlier definitions contain; ' +
    'that guard is part of the consensus firewall and is changed on its own.',
};

const TYPE_ALIASES: Record<string, string> = {
  int: 'integer',
  int4: 'integer',
  int8: 'bigint',
  float8: 'double precision',
  bool: 'boolean',
  timestamptz: 'timestamp with time zone',
  varchar: 'character varying',
};
const MODES = new Set(['in', 'out', 'inout', 'variadic']);
const MULTIWORD_TYPE_START = new Set(['double', 'character', 'timestamp', 'time', 'bit']);

function splitTopLevel(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** Identity of a function's argument list: input types only, names and defaults dropped. */
function argTypes(args: string): string {
  return splitTopLevel(args)
    .map((a) => a.replace(/\s+/g, ' ').trim().replace(/\s+(DEFAULT\b|=).*$/i, ''))
    .map((a) => {
      let tokens = a.split(' ');
      const mode = tokens[0].toLowerCase();
      if (MODES.has(mode)) {
        if (mode === 'out') return null;
        tokens = tokens.slice(1);
      }
      if (tokens.length > 1 && !MULTIWORD_TYPE_START.has(tokens[0].toLowerCase())) tokens = tokens.slice(1);
      const t = tokens.join(' ').toLowerCase().replace(/^public\./, '');
      return TYPE_ALIASES[t] ?? t;
    })
    .filter((t): t is string => t !== null)
    .join(',');
}

const bare = (name: string) => name.replace(/"/g, '').toLowerCase().replace(/^public\./, '');

/** Every definition in the file, keyed by what it defines, with its line numbers. */
function definitions(sql: string): Map<string, number[]> {
  const lines = sql.split('\n');
  const found = new Map<string, number[]>();
  const add = (key: string, line: number) => found.set(key, [...(found.get(key) ?? []), line]);
  const from = (i: number, n: number) => lines.slice(i, i + n).join('\n').replace(/--[^\n]*/g, '');

  lines.forEach((line, i) => {
    const code = line.replace(/--.*$/, '');
    let m = code.match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\s+([\w."]+)\s*\(/i);
    if (m) {
      const rest = from(i, 40);
      const open = rest.indexOf('(', rest.search(/(?:FUNCTION|PROCEDURE)/i));
      let depth = 0;
      let end = open;
      for (; end < rest.length; end++) {
        if (rest[end] === '(') depth++;
        if (rest[end] === ')' && --depth === 0) break;
      }
      add(`function ${bare(m[1])}(${argTypes(rest.slice(open + 1, end))})`, i + 1);
      return;
    }
    m = code.match(/^\s*CREATE\s+POLICY\s+("[^"]+"|\w+)/i);
    if (m) {
      const on = from(i, 4).match(/\bON\s+([\w."]+)/i);
      add(`policy ${bare(m[1])} on ${on ? bare(on[1]) : '?'}`, i + 1);
      return;
    }
    m = code.match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:CONSTRAINT\s+)?TRIGGER\s+("[^"]+"|\w+)/i);
    if (m) {
      const on = from(i, 6).match(/\bON\s+([\w."]+)/i);
      add(`trigger ${bare(m[1])} on ${on ? bare(on[1]) : '?'}`, i + 1);
      return;
    }
    m = code.match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/i);
    if (m) {
      add(`view ${bare(m[1])}`, i + 1);
      return;
    }
    m = code.match(/^\s*CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."]+)/i);
    if (m) add(`table ${bare(m[1])}`, i + 1);
  });
  return found;
}

const duplicated = (sql: string) =>
  [...definitions(sql)].filter(([, at]) => at.length > 1).map(([key, at]) => `${key} (lines ${at.join(', ')})`);

describe('supabase-schema.sql defines each object once', () => {
  const sql = readFileSync(schemaPath, 'utf8');
  const defs = definitions(sql);

  it('finds the definitions it checks', () => {
    const kinds = new Set([...defs.keys()].map((k) => k.split(' ')[0]));
    expect([...kinds].sort()).toEqual(['function', 'policy', 'table', 'trigger', 'view']);
    expect(defs.size).toBeGreaterThan(400);
  });

  it('no object is defined twice, except the allowed ones', () => {
    const extra = duplicated(sql).filter((d) => !(d.slice(0, d.indexOf(' (lines')) in ALLOWED));
    expect(extra).toEqual([]);
  });

  it('every allowed entry is still defined more than once', () => {
    const stale = Object.keys(ALLOWED).filter((k) => (defs.get(k) ?? []).length < 2);
    expect(stale).toEqual([]);
  });
});

describe('definitions()', () => {
  it('tells overloads apart and ignores argument names and defaults', () => {
    const sql = [
      'CREATE OR REPLACE FUNCTION public.f(p_a int, OUT x text)',
      'CREATE FUNCTION f(other integer)',
      'CREATE OR REPLACE FUNCTION public.f(p_scope text DEFAULT \'country\')',
      'CREATE OR REPLACE FUNCTION public.g(',
      '  p_at  timestamptz = now(),',
      '  p_lat double precision',
      ')',
    ].join('\n');
    const d = definitions(sql);
    expect(d.get('function f(integer)')).toEqual([1, 2]);
    expect(d.get('function f(text)')).toEqual([3]);
    expect(d.get('function g(timestamp with time zone,double precision)')).toEqual([4]);
  });

  it('keys policies and triggers by table, and skips comments', () => {
    const sql = [
      'CREATE POLICY "p" ON public.a FOR SELECT USING (true);',
      'CREATE POLICY p ON public.b FOR SELECT USING (true);',
      '-- CREATE POLICY p ON public.b FOR SELECT USING (true);',
      'CREATE TRIGGER t',
      '  BEFORE INSERT ON public.a FOR EACH ROW EXECUTE FUNCTION f();',
      'CREATE TRIGGER t BEFORE INSERT ON b FOR EACH ROW EXECUTE FUNCTION f();',
      'CREATE POLICY p ON b FOR SELECT USING (true);',
    ].join('\n');
    const d = definitions(sql);
    expect(d.get('policy p on a')).toEqual([1]);
    expect(d.get('policy p on b')).toEqual([2, 7]);
    expect(d.get('trigger t on a')).toEqual([4]);
    expect(d.get('trigger t on b')).toEqual([6]);
  });
});
