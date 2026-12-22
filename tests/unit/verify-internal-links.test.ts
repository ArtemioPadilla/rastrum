import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditInternalLinks } from '../../scripts/verify-internal-links.mjs';

let dist: string;
const page = (path: string, body = '') => {
  mkdirSync(join(dist, path), { recursive: true });
  writeFileSync(join(dist, path, 'index.html'), `<!doctype html><html><body>${body}</body></html>`);
};

beforeEach(() => { dist = mkdtempSync(join(tmpdir(), 'rastrum-links-')); });
afterEach(() => { rmSync(dist, { recursive: true, force: true }); });

describe('auditInternalLinks', () => {
  it('accepts pages, files, queries and anchors, and ignores other sites', () => {
    writeFileSync(join(dist, 'feed.xml'), '<feed/>');
    page('es/observar');
    page('es', '<a href="/es/observar/?x=1">a</a><a class="b" href="/es/observar#c">b</a><a href="/feed.xml">c</a><a href="https://example.org/nope">d</a><a href="//cdn.example.org/x">e</a>');
    expect(auditInternalLinks(dist)).toEqual([]);
  });

  it('reports doubled, missing and unbuilt locales once each', () => {
    page('es/observar', '<a href="/observar/">x</a>');
    page('es', '<a href="/es/es/perfil/">y</a><a href="/es/es/perfil/">y</a><a href="/es/observar/">ok</a>');
    expect(auditInternalLinks(dist)).toEqual([
      '/es/es/perfil/ (linked from es/index.html)',
      '/observar/ (linked from es/observar/index.html)',
    ]);
  });

  it('fails when dist has no links at all', () => {
    page('es');
    expect(auditInternalLinks(dist)).toEqual(['no internal links found in dist']);
  });
});
