/**
 * Audit 2026-12-19 R7: /openapi.json and /llms.txt are generated at build
 * from the api and mcp Edge Function sources. Pins that they describe
 * exactly the routes and tools that exist, and that every rastrum.org page
 * llms.txt links to is a real page.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildLlmsTxt, buildOpenApi, extractApiRoutes, extractMcpTools,
} from '../../scripts/lib/agent-discovery';

const ROOT = resolve(__dirname, '../..');
const apiSrc = readFileSync(resolve(ROOT, 'supabase/functions/api/index.ts'), 'utf8');
const mcpSrc = readFileSync(resolve(ROOT, 'supabase/functions/mcp/index.ts'), 'utf8');

describe('extractApiRoutes', () => {
  it('finds every method/path/scope handled by the api function', () => {
    const handled = [...apiSrc.matchAll(/req\.method === '(GET|POST)' && path === '([a-z0-9-]+)'/g)].length;
    const routes = extractApiRoutes(apiSrc);
    expect(routes).toHaveLength(handled);
    expect(routes).toContainEqual({ method: 'POST', path: 'observe', scope: 'observe' });
    expect(routes).toContainEqual({ method: 'GET', path: 'export', scope: 'export' });
  });
});

describe('buildOpenApi', () => {
  const spec = buildOpenApi(apiSrc, '1.0.0') as { paths: Record<string, Record<string, { 'x-required-scope': string }>> };

  it('has one operation per route with its scope', () => {
    for (const r of extractApiRoutes(apiSrc)) {
      expect(spec.paths[`/${r.path}`][r.method.toLowerCase()]['x-required-scope']).toBe(r.scope);
    }
  });

  it('fails the build when a route is added without docs', () => {
    const extra = apiSrc.replace(
      "if (req.method === 'GET' && path === 'export') {",
      "if (req.method === 'GET' && path === 'secret') { const a = await verifyToken(token, 'export', supabase); }\n  if (req.method === 'GET' && path === 'export') {",
    );
    expect(() => buildOpenApi(extra, '1')).toThrow(/undocumented: GET secret/);
  });

  it('fails the build when a documented route is removed', () => {
    const removed = apiSrc.replace("req.method === 'GET' && path === 'export'", "req.method === 'GET' && path === 'nope'");
    expect(() => buildOpenApi(removed, '1')).toThrow(/not in code: GET export/);
  });
});

describe('extractMcpTools', () => {
  it('reads every tool, including descriptions with escaped quotes', () => {
    const tools = extractMcpTools(mcpSrc);
    const declared = [...mcpSrc.matchAll(/\n {4}name: '([a-z_]+)',/g)].map((m) => m[1]);
    expect(declared.length).toBeGreaterThan(5);
    expect(tools.map((t) => t.name)).toEqual(declared);
    const list = tools.find((t) => t.name === 'list_observations');
    expect(list?.description).toContain("user's observations");
  });
});

describe('buildLlmsTxt', () => {
  const txt = buildLlmsTxt(apiSrc, mcpSrc, 996);

  it('follows the llms.txt shape', () => {
    expect(txt.startsWith('# Rastrum\n\n> ')).toBe(true);
    expect(txt).toContain('/openapi.json');
  });

  it('does not claim automatic GBIF publishing', () => {
    expect(txt).toMatch(/does not publish to GBIF automatically/);
  });

  it('links only to pages that exist', () => {
    const paths = [...txt.matchAll(/https:\/\/rastrum\.org(\/[^\s)`]*)/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(5);
    for (const p of paths) {
      if (p === '/openapi.json' || p === '/llms.txt') continue;
      const base = resolve(ROOT, 'src/pages', p.replace(/^\/|\/$/g, ''));
      const ok = [`${base}.astro`, `${base}/index.astro`, `${base}.ts`].some((f) => existsSync(f));
      expect(ok, `${p} has no page source`).toBe(true);
    }
  });
});
