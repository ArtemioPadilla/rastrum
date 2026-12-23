/**
 * Nothing writes a copy of a person's name or email into a notification:
 * the inbox shows the actor's current name through member_names(), as their
 * setting allows. Old copies were removed by remove_copied_names()
 * (docs/specs/infra/supabase-schema.sql, tests/sql/copied-names.sql).
 *
 * Every writer is found and its payload keys read: SQL inserts into
 * public.notifications (functions and triggers in the schema files) and
 * supabase-js inserts in the Edge Functions and the app. The audit side
 * (user_pii_read keeps field names only) is covered by
 * supabase/functions/admin/handlers/user-detail.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const SQL_FILES = ['docs/specs/infra/supabase-schema.sql', 'docs/specs/infra/cron-schedules.sql'];
// A key that holds a person's name or email, under any prefix.
const NAME_KEY = /(^|_)(display_name|username|user_name|handle|email|full_name|real_name|name)$/;
// Keys that look like names but name a thing, not a person.
const NOT_A_PERSON = new Set(['scientific_name', 'common_name', 'common_name_en', 'common_name_es', 'taxon_name']);

function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e === '_vendor' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|astro|mjs|js)$/.test(e) && !/\.test\.ts$/.test(e)) out.push(p);
  }
  return out;
}

/** Each SQL insert into public.notifications, up to its semicolon. */
function sqlWriters(): Array<{ where: string; text: string }> {
  const found: Array<{ where: string; text: string }> = [];
  for (const f of SQL_FILES) {
    const src = readFileSync(join(ROOT, f), 'utf8');
    for (const m of src.matchAll(/INSERT\s+INTO\s+(?:public\.)?notifications\b[\s\S]*?;/gi)) {
      found.push({ where: `${f}:${src.slice(0, m.index).split('\n').length}`, text: m[0] });
    }
  }
  return found;
}

/** Each supabase-js insert/upsert into notifications, up to the closing `})`. */
function jsWriters(): Array<{ where: string; text: string }> {
  const found: Array<{ where: string; text: string }> = [];
  const files = [...walk(join(ROOT, 'supabase', 'functions')), ...walk(join(ROOT, 'src'))];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\.from\(\s*['"`]notifications['"`]\s*\)\s*\.(?:insert|upsert)\(/g)) {
      let depth = 0;
      let end = m.index! + m[0].length - 1;
      for (; end < src.length; end++) {
        if (src[end] === '(') depth++;
        else if (src[end] === ')' && --depth === 0) break;
      }
      found.push({ where: `${relative(ROOT, f)}:${src.slice(0, m.index).split('\n').length}`, text: src.slice(m.index, end + 1) });
    }
  }
  return found;
}

const sqlKeys = (text: string) => [...text.matchAll(/'([a-z_]+)'\s*,/g)].map((m) => m[1]);
const jsKeys = (text: string) => [...text.matchAll(/\b([a-z_]+)\s*:/g)].map((m) => m[1]);
const personKeys = (keys: string[]) => keys.filter((k) => NAME_KEY.test(k) && !NOT_A_PERSON.has(k));

describe('no copy of a name or email in notifications', () => {
  it('finds the writers it guards', () => {
    expect(sqlWriters().length).toBeGreaterThanOrEqual(8);
    expect(jsWriters().length).toBeGreaterThanOrEqual(5);
  });

  it('no SQL writer (function or trigger) puts a person\'s name or email in the payload', () => {
    const bad = sqlWriters().flatMap((w) => personKeys(sqlKeys(w.text)).map((k) => `${w.where} ${k}`));
    expect(bad).toEqual([]);
  });

  it('no Edge Function or page writes a person\'s name or email into a notification', () => {
    const bad = jsWriters().flatMap((w) => personKeys(jsKeys(w.text)).map((k) => `${w.where} ${k}`));
    expect(bad).toEqual([]);
  });

  it('the old copied keys appear only in the code that removes them', () => {
    const hits: string[] = [];
    const files = [...SQL_FILES.map((f) => join(ROOT, f)), ...walk(join(ROOT, 'supabase', 'functions')), ...walk(join(ROOT, 'src'))];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const cleanup = src.indexOf('CREATE OR REPLACE FUNCTION public.remove_copied_names()');
      const cleanupEnd = cleanup < 0 ? -1 : src.indexOf('$$;', cleanup);
      for (const m of src.matchAll(/actor_display_name|actor_handle/g)) {
        const inCleanup = cleanup >= 0 && m.index! > src.lastIndexOf('-- Names and emails copied into old rows', cleanup) && m.index! < cleanupEnd;
        if (!inCleanup) hits.push(`${relative(ROOT, f)}:${src.slice(0, m.index).split('\n').length}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it('the guard catches a copy', () => {
    expect(personKeys(sqlKeys("jsonb_build_object('actor_id', NEW.user_id, 'actor_display_name', u.display_name)"))).toEqual(['actor_display_name']);
    expect(personKeys(jsKeys("{ user_id: x, kind: 'follow', payload: { actor_id: a, actor_email: e } }"))).toEqual(['actor_email']);
    expect(personKeys(['scientific_name', 'slug', 'actor_id'])).toEqual([]);
  });
});
