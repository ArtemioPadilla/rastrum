import { describe, expect, it } from 'vitest';
import { handleFetch, type Env } from '../src/index';
import { isCrawler, matchShareRoute } from '../src/share';
import { inflate, jsonResponse, mockFetch, OBS_ID, readChunks, supabaseRow } from './helpers';

const env: Env = {
  SUPABASE_URL: 'https://example.supabase.co',
  SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_test',
  SITE_URL: 'https://rastrum.org',
};

const WHATSAPP = 'WhatsApp/2.23.20.0 A';
const FACEBOOK = 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)';
const CHROME = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

function req(path: string, ua: string, init: RequestInit = {}) {
  return new Request(`https://og.rastrum.org${path}`, {
    ...init,
    headers: { 'user-agent': ua, ...(init.headers as Record<string, string> | undefined) },
  });
}

describe('routing', () => {
  it('accepts only UUID observation ids', () => {
    expect(matchShareRoute(`/o/${OBS_ID}`)).toEqual({ id: OBS_ID, png: false });
    expect(matchShareRoute(`/o/${OBS_ID.toUpperCase()}.png`)).toEqual({ id: OBS_ID, png: true });
    expect(matchShareRoute('/o/not-a-uuid')).toBeNull();
    expect(matchShareRoute(`/o/${OBS_ID}/extra`)).toBeNull();
  });

  it('recognises link-preview crawlers but not browsers', () => {
    for (const ua of [WHATSAPP, FACEBOOK, 'Twitterbot/1.0', 'TelegramBot (like TwitterBot)', 'Mozilla/5.0 (compatible; Discordbot/2.0)', 'LinkedInBot/1.0', 'Slackbot-LinkExpanding 1.0']) {
      expect(isCrawler(ua), ua).toBe(true);
    }
    expect(isCrawler(CHROME)).toBe(false);
    expect(isCrawler(null)).toBe(false);
  });

  it('404s unknown paths and invalid ids without touching Supabase', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    expect((await handleFetch(req('/o/abc', FACEBOOK), env, f)).status).toBe(404);
    expect((await handleFetch(req('/nope', FACEBOOK), env, f)).status).toBe(404);
    expect(f).not.toHaveBeenCalled();
  });
});

describe('GET /o/<id>', () => {
  it('redirects people to the share page without a lookup', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    const res = await handleFetch(req(`/o/${OBS_ID}`, CHROME), env, f);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`https://rastrum.org/share/obs/?id=${OBS_ID}`);
    expect(f).not.toHaveBeenCalled();
  });

  it('serves crawlers HTML with OG + Twitter meta and a PNG image', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    const res = await handleFetch(req(`/o/${OBS_ID}?lang=en`, WHATSAPP), env, f);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const html = await res.text();
    expect(html).toContain('<meta property="og:title" content="Ambystoma mexicanum — Rastrum">');
    expect(html).toContain(`<meta property="og:image" content="https://og.rastrum.org/o/${OBS_ID}.png?lang=en">`);
    expect(html).toContain('<meta property="og:image:type" content="image/png">');
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(html).toContain(`<meta property="og:url" content="https://og.rastrum.org/o/${OBS_ID}?lang=en">`);
    expect(html).toContain('Observed Mar 14, 2026 in Oaxaca');
    expect(html).not.toMatch(/\.svg/);
  });

  it('never leaks coordinates, even if the API returned some', async () => {
    const f = mockFetch(() =>
      jsonResponse([
        supabaseRow({
          obscure_level: '5km',
          location: 'POINT(-96.7234567 17.0654321)',
          location_public: { type: 'Point', coordinates: [-96.72, 17.07] },
          lat: 17.0654321,
          lng: -96.7234567,
        }),
      ]),
    );
    const html = await (await handleFetch(req(`/o/${OBS_ID}`, FACEBOOK), env, f)).text();
    expect(html).not.toMatch(/-?96\.7|17\.0/);
  });

  it('escapes user-controlled text', async () => {
    const f = mockFetch(() =>
      jsonResponse([supabaseRow({ state_province: '"><script>alert(1)</script>' })]),
    );
    const html = await (await handleFetch(req(`/o/${OBS_ID}`, FACEBOOK), env, f)).text();
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('serves a generic card for hidden observations and no-store on errors', async () => {
    const missing = await handleFetch(req(`/o/${OBS_ID}`, FACEBOOK), env, mockFetch(() => jsonResponse([])));
    expect(missing.status).toBe(404);
    expect(missing.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(await missing.text()).toContain('og:image');

    const broken = await handleFetch(req(`/o/${OBS_ID}`, FACEBOOK), env, mockFetch(() => jsonResponse({}, 500)));
    expect(broken.status).toBe(503);
    expect(broken.headers.get('cache-control')).toBe('no-store');
  });

  it('defaults to Spanish copy', async () => {
    const f = mockFetch(() => jsonResponse([supabaseRow()]));
    const html = await (await handleFetch(req(`/o/${OBS_ID}`, FACEBOOK), env, f)).text();
    expect(html).toContain('<html lang="es">');
    expect(html).toContain('Observado el 14 mar 2026 en Oaxaca');
  });
});

describe('GET /o/<id>.png', () => {
  it('returns a 1200x630 PNG for everyone', async () => {
    for (const ua of [FACEBOOK, CHROME]) {
      const f = mockFetch(() => jsonResponse([supabaseRow({ obscure_level: '5km' })]));
      const res = await handleFetch(req(`/o/${OBS_ID}.png`, ua), env, f);
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toBe('image/png');
      const png = new Uint8Array(await res.arrayBuffer());
      const [ihdr, , idat] = readChunks(png);
      const dv = new DataView(ihdr.data.buffer, ihdr.data.byteOffset);
      expect([dv.getUint32(0), dv.getUint32(4)]).toEqual([1200, 630]);
      expect((await inflate(idat.data)).length).toBe(630 * 1201);
    }
  });

  it('still returns a PNG (generic card) when the lookup fails', async () => {
    const res = await handleFetch(req(`/o/${OBS_ID}.png`, FACEBOOK), env, mockFetch(() => jsonResponse({}, 500)));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('cache-control')).toBe('public, max-age=60');
  });
});
