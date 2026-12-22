/**
 * PostgREST and Auth errors are plain objects, so `String(err)` shows
 * "[object Object]" to the user. src/ uses errorMessage() from
 * src/lib/error-message.ts instead of the `x instanceof Error ? x.message :
 * String(x)` idiom.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '../..');

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return e.isFile() && /\.(astro|ts)$/.test(e.name) && !/\.test\.ts$/.test(e.name) ? [p] : [];
  });
}

describe('error messages in src', () => {
  it('nothing turns an unknown error into text with String()', () => {
    const bad = files(join(ROOT, 'src')).flatMap((f) => {
      const s = readFileSync(f, 'utf8');
      return [...s.matchAll(/instanceof (?:Error|AdminClientError)\s*\?[^:;\n]*:\s*String\(|String\(\s*\w+ instanceof Error/g)]
        .map((m) => `${relative(ROOT, f)}: ${m[0]}`);
    });
    expect(bad, 'use errorMessage(err) from src/lib/error-message.ts').toEqual([]);
  });

  it('every .astro script block that calls errorMessage() imports it', () => {
    const bad: string[] = [];
    for (const f of files(join(ROOT, 'src')).filter((x) => x.endsWith('.astro'))) {
      const s = readFileSync(f, 'utf8');
      // Real script blocks only: a self-closing <script … /> has no body.
      for (const m of s.matchAll(/<script(\s[^>]*?)?(\/?)>/g)) {
        if (m[2] === '/') continue;
        const end = s.indexOf('</script>', m.index! + m[0].length);
        const body = s.slice(m.index! + m[0].length, end);
        if (/\berrorMessage\(/.test(body) && !/import \{[^}]*\berrorMessage\b[^}]*\} from/.test(body)) {
          bad.push(`${relative(ROOT, f)}:${s.slice(0, m.index).split('\n').length}`);
        }
      }
      const fm = s.match(/^---\n([\s\S]*?)\n---/);
      const template = s.replace(/<script[\s\S]*?<\/script>/g, '').replace(fm?.[0] ?? '', '');
      if (/\berrorMessage\(/.test(template)) bad.push(`${relative(ROOT, f)}: used outside a script block`);
    }
    expect(bad).toEqual([]);
  });
});
