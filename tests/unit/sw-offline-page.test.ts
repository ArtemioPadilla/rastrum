/**
 * Offline, a navigation to a page with no copy here gets the offline page for
 * its language as a 503, under the address asked for: not the home page,
 * which made a person think the app had sent them back. Drives the shipped
 * public/sw.js (tests/helpers/sw-harness.ts).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { loadServiceWorker, type SwHarness } from '../helpers/sw-harness';

let sw: SwHarness;

beforeEach(async () => {
  sw = loadServiceWorker();
  sw.network = async () => { throw new TypeError('Failed to fetch'); };
  const shell = await sw.caches.open(sw.read<string>('VERSION'));
  for (const [path, body] of [['/es/sin-conexion/', '<h1>Esta página necesita conexión</h1>'], ['/en/offline/', '<h1>This page needs a connection</h1>'], ['/es/', '<h1>Inicio</h1>']]) {
    await shell.put(`https://rastrum.org${path}`, new Response(body, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  }
});

async function navigate(path: string, lang?: string): Promise<Response> {
  const headers: Record<string, string> = { accept: 'text/html' };
  if (lang) headers['accept-language'] = lang;
  const res = await sw.fetch(new Request(`https://rastrum.org${path}`, { headers }));
  if (!res) throw new Error('the worker did not answer');
  return res;
}

describe('offline, a page with no copy here', () => {
  it('gets the offline page of its language as a 503, not the home page', async () => {
    const es = await navigate('/es/explorar/mapa/');
    expect(es.status).toBe(503);
    expect(await es.text()).toContain('Esta página necesita conexión');
    expect(es.headers.get('content-type')).toContain('text/html');

    const en = await navigate('/en/explore/species/');
    expect(en.status).toBe(503);
    expect(await en.text()).toContain('This page needs a connection');
  });

  it('an address with no language follows the request\'s language', async () => {
    expect(await (await navigate('/share/obs/?id=x', 'es-MX,es;q=0.9')).text()).toContain('Esta página necesita conexión');
    expect(await (await navigate('/share/obs/?id=x', 'en-GB')).text()).toContain('This page needs a connection');
    // As on the site: Spanish unless the browser says English.
    expect(await (await navigate('/share/obs/?id=x', 'pt-BR')).text()).toContain('Esta página necesita conexión');
    expect(await (await navigate('/share/obs/?id=x')).text()).toContain('Esta página necesita conexión');
    expect(await (await navigate('/share/obs/en/?id=x', 'es-MX')).text()).toContain('This page needs a connection');
  });

  it('a page with a copy here is still served from it', async () => {
    const res = await navigate('/es/');
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Inicio');
  });

  it('with no offline page here (a cache from before it existed), the home page as before', async () => {
    const shell = await sw.caches.open(sw.read<string>('VERSION'));
    await shell.delete('https://rastrum.org/es/sin-conexion/');
    const res = await navigate('/es/explorar/mapa/');
    expect(await res.text()).toContain('Inicio');
  });
});
