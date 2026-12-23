// Rastrum service worker — app-shell cache.
// See docs/specs/modules/03-offline.md.
//
// Cache strategy:
//   - HTML pages: network-first (so users always get the latest JS hashes
//     when they're online; falls back to cached HTML when offline, or when
//     the network takes longer than NAV_TIMEOUT_MS and there is a copy;
//     with no copy, the offline page for that language, as a 503).
//   - Astro-hashed JS/CSS/assets (paths under /_astro/ or with a hash in
//     the filename): cache-first (these are immutable per their URL), in
//     a cache that survives updates.
//   - Manifest, favicon, sw.js itself: network-first so updates land fast.
//
// VERSION is generated at deploy time by scripts/inject-version.js from the
// PUBLIC_VERSION env var (CalVer). The placeholder below is substituted in
// place during `npm run build`; the source must NOT be edited to bump the
// cache. See docs/runbooks/sw-cache.md for how to force a flush.
const VERSION = '__BUILD_VERSION__';

// Page-managed cache (written by src/lib/offline-map.ts) holding the
// full pmtiles archive as a single 200 Response. The fetch handler
// below serves Range requests from this entry by slicing the body.
const PMTILES_CACHE_NAME = 'rastrum/pmtiles';
const SHARE_TARGET_CACHE = 'rastrum-share-target-v1';
const SHARE_TARGET_PATH  = '/share-target';

// Hashed files. Kept across versions: a page that is still open, or a phone
// that updated on weak signal, can keep loading the files it was built with.
const ASSET_CACHE = 'rastrum-assets-v1';
const MAX_OLD_ASSETS = 300;
const NAV_TIMEOUT_MS = 4000;

const SHELL = ['/favicon.svg', '/rastrum-logo.svg', '/manifest.webmanifest'];

// Pages that must open with no connection, and every file they load.
// scripts/sw-precache.mjs fills this in dist/sw.js after the build.
const PRECACHE = { pages: [], assets: [] };

/** Store every hashed file not stored yet. A failed install keeps what it got. */
async function precacheAssets() {
  const cache = await caches.open(ASSET_CACHE);
  const queue = [...PRECACHE.assets];
  async function worker() {
    for (let url = queue.shift(); url; url = queue.shift()) {
      if (await cache.match(url)) continue;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`precache ${url}: ${res.status}`);
      await cache.put(url, res);
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker));
}

async function precacheShell() {
  const cache = await caches.open(VERSION);
  // 'reload' skips the HTTP cache: the HTML must match this version's files.
  await cache.addAll([...SHELL, ...PRECACHE.pages].map((u) => new Request(u, { cache: 'reload' })));
}

self.addEventListener('install', (event) => {
  event.waitUntil(precacheAssets().then(precacheShell).then(() => self.skipWaiting()));
});

/** Drop the oldest hashed files that this version does not need. */
async function trimAssets() {
  const cache = await caches.open(ASSET_CACHE);
  const needed = new Set(PRECACHE.assets);
  const old = (await cache.keys()).filter((r) => !needed.has(new URL(r.url).pathname));
  await Promise.all(old.slice(0, Math.max(0, old.length - MAX_OLD_ASSETS)).map((r) => cache.delete(r)));
}

// Caches that persist across SW upgrades: the page's own (deleting them
// would wipe a user's downloaded offline map or in-flight share-target
// stash) and the hashed files, which trimAssets() bounds.
const PERSISTENT_CACHES = new Set([PMTILES_CACHE_NAME, SHARE_TARGET_CACHE, ASSET_CACHE]);

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter(k => k !== VERSION && !PERSISTENT_CACHES.has(k))
          .map(k => caches.delete(k))
      )
    ).then(trimAssets).then(() => self.clients.claim())
  );
});

// Allow the page to ping us if it ever wants to force-update.
// Also handles PMTILES_CACHE_UPDATED: clears the buffer memo so the next
// range request re-decodes the freshly-written archive (#817).
self.addEventListener('message', (event) => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
  if (event.data?.type === 'PMTILES_CACHE_UPDATED') {
    // Clear the whole memo — the archive may have new content even when the
    // ETag is identical (same-ETag re-upload edge case described in #817).
    pmtilesBufferMemo = null;
  }
});

// ── Web Push ── (ux-streak-push + #724 kairos)
//
// kairos-fire now sends RFC 8291 encrypted payloads containing
// { title, body, url } (#801). We try to parse event.data?.json() first.
// When present, use those fields directly.
// When absent (payload-less push from streak-push or older clients),
// fall back to the time-of-day heuristic below.
//
// Both copies are bilingual; we pick ES vs EN by the language of the
// most recently focused/visible client, falling back to ES.
// Tapping the notification opens /profile/notifications/.
self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let lang = 'es';
    try {
      const clients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
      const last = clients[0];
      if (last) {
        const url = new URL(last.url);
        if (url.pathname.startsWith('/en/')) lang = 'en';
      }
    } catch { /* fall through to default */ }

    // Try to read encrypted payload from event (#801).
    let payloadTitle = null;
    let payloadBody = null;
    let payloadUrl = null;
    try {
      if (event.data) {
        const data = event.data.json();
        if (data && data.title) {
          payloadTitle = data.title;
          payloadBody = data.body || '';
          payloadUrl = data.url || null;
        }
      }
    } catch { /* encrypted payload not available — use fallback */ }

    const localHour = new Date().getHours();
    const isKairosWindow = localHour >= 16 && localHour < 21;

    const COPY = isKairosWindow
      ? {
          en: { title: 'Sunset in ~30 min', body: 'Good time for birds and pollinators. 20-min walk?' },
          es: { title: 'Atardecer en ~30 min', body: 'Buena hora para aves y polinizadores. ¿20 min de caminata?' },
        }
      : {
          en: { title: 'Your streak is 1 day from breaking', body: 'Log one observation today (with confidence ≥ 40%) to keep it alive.' },
          es: { title: 'Tu racha está a 1 día de romperse',  body: 'Registra una observación hoy (con confianza ≥ 40 %) para mantenerla viva.' },
        };

    const tag = isKairosWindow ? 'rastrum-kairos-golden-hour' : 'rastrum-streak-reminder';
    const fallbackTarget = isKairosWindow
      ? (lang === 'en' ? '/en/observe/' : '/es/observar/')
      : (lang === 'en' ? '/en/profile/notifications/' : '/es/perfil/notificaciones/');
    const target = payloadUrl || fallbackTarget;

    const title = payloadTitle || COPY[lang].title;
    const body  = payloadBody  || COPY[lang].body;

    await self.registration.showNotification(title, {
      body,
      tag,
      icon: '/rastrum-logo.svg',
      badge: '/favicon.svg',
      renotify: false,
      data: { lang, target },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const target = event.notification.data?.target || '/';
  event.waitUntil((async () => {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) {
      if (c.url.includes(target) && 'focus' in c) return c.focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  })());
});

function isImmutableAsset(url) {
  // Astro emits hashed filenames under /_astro/ — those are content-addressed
  // and safe to cache forever. Same for files matching .[8+hex].js/.css.
  return url.pathname.startsWith('/_astro/')
    || /\.[A-Za-z0-9]{8,}\.(js|css|woff2?|png|jpg|svg|webp|avif)$/.test(url.pathname);
}

// Every page is a static file, so its query never changes the HTML. Leaving
// it out of the key keeps sign-in codes and observation ids out of the cache.
function pageKey(url) {
  return url.origin + url.pathname;
}

async function cachedPage(url) {
  const cache = await caches.open(VERSION);
  return (await cache.match(pageKey(url)))
    || (url.pathname.endsWith('/') ? undefined : await cache.match(pageKey(url) + '/'));
}

// The language for an address: its prefix (/share/obs/en/ is English);
// with none (/share/obs/, /), the request's Accept-Language when the browser
// passes it to the worker, else the browser's own language. As elsewhere on
// the site, Spanish unless that says English (a saved choice lives in the
// page's storage, which the worker cannot read).
function requestLang(req, url) {
  if (url.pathname.startsWith('/es/')) return 'es';
  if (url.pathname.startsWith('/en/') || url.pathname.startsWith('/share/obs/en/')) return 'en';
  const accept = req.headers.get('accept-language') || (self.navigator && self.navigator.language) || '';
  return /^en\b/i.test(accept) ? 'en' : 'es';
}

// Offline, a page with no copy here gets this one (precached, noindex),
// under the address the person asked for: it says the page needs a
// connection, what works now, and reloads when the connection returns.
const OFFLINE_PAGES = { en: '/en/offline/', es: '/es/sin-conexion/' };

async function offlinePage(req, url) {
  const res = await caches.match(OFFLINE_PAGES[requestLang(req, url)]);
  if (!res) return undefined;
  return new Response(await res.blob(), {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': res.headers.get('Content-Type') || 'text/html; charset=utf-8' },
  });
}

function handleNavigation(event, url) {
  const network = fetch(event.request);
  event.waitUntil(network.then((res) => {
    if (!res.ok || res.redirected) return undefined;
    const copy = res.clone();
    return caches.open(VERSION).then((c) => c.put(pageKey(url), copy));
  }).catch(() => {}));
  event.respondWith((async () => {
    const cached = await cachedPage(url);
    if (cached) {
      const timeout = new Promise((r) => setTimeout(() => r(cached), NAV_TIMEOUT_MS));
      return Promise.race([network.catch(() => cached), timeout]);
    }
    try {
      return await network;
    } catch (err) {
      const fallback = await offlinePage(event.request, url);
      if (fallback) return fallback;
      // No offline page here (a cache from before it existed): the home page.
      const home = await caches.match(requestLang(event.request, url) === 'es' ? '/es/' : '/en/');
      if (home) return home;
      throw err;
    }
  })());
}

function isHtmlNavigation(req, url) {
  if (req.mode === 'navigate') return true;
  if (req.headers.get('accept')?.includes('text/html')) return true;
  return url.pathname.endsWith('/') || url.pathname.endsWith('.html');
}

// Serve pmtiles range requests from the offline-map cache. The cache
// holds a single 200 Response with the full archive body; pmtiles
// makes byte-range fetches, so we slice the cached body and return a
// 206 Partial Content. On cache miss we fall through to network.
//
// MapLibre fires several byte-range fetches in parallel at first paint
// (header + root directory + visible tiles). Reading the cached 50 MB
// archive once per fetch via cached.arrayBuffer() multiplies disk I/O
// and memory pressure by N, slowing the SW response enough that
// MapLibre's tile-priority logic cancels the slower ones — surfacing
// as "ERR signal is aborted without reason" in the network panel.
// The module-level memo keeps a single decoded ArrayBuffer per archive
// keyed by URL + ETag; the SW process being torn down (or a fresh
// download bumping the ETag) flushes it.
//
// Spec: tests/unit/sw-pmtiles-range.test.ts pins the slicing algorithm.
let pmtilesBufferMemo = null; // { key: string, buf: ArrayBuffer }

async function servePmtilesRange(req, url) {
  const _start = performance.now();
  /** Broadcast latency to all active clients (#818). */
  function _reportLatency(source) {
    const latencyMs = Math.round(performance.now() - _start);
    self.clients.matchAll().then(clients =>
      clients.forEach(c => c.postMessage({ type: 'pmtiles_latency', latencyMs, source }))
    );
  }
  try {
    const cache = await caches.open(PMTILES_CACHE_NAME);
    const cached = await cache.match(url.href);
    if (!cached) { _reportLatency('network-fallback'); return fetch(req); }

    const range = req.headers.get('range');
    if (!range) { _reportLatency('cache-no-range'); return cached; }

    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) { _reportLatency('cache-bad-range'); return cached; }

    const start = parseInt(m[1], 10);
    const end   = parseInt(m[2], 10);
    const etag  = cached.headers.get('etag') || '';
    const memoKey = `${url.href}|${etag}`;
    let buf;
    let memoHit = false;
    if (pmtilesBufferMemo && pmtilesBufferMemo.key === memoKey) {
      buf = pmtilesBufferMemo.buf;
      memoHit = true;
    } else {
      buf = await cached.arrayBuffer();
      pmtilesBufferMemo = { key: memoKey, buf };
    }
    const total = buf.byteLength;
    if (start >= total) {
      _reportLatency('cache-416');
      return new Response(null, {
        status: 416,
        statusText: 'Range Not Satisfiable',
        headers: { 'Content-Range': `bytes */${total}` },
      });
    }
    const sliceEnd = Math.min(end + 1, total);
    const slice = buf.slice(start, sliceEnd);

    const headers = new Headers();
    const contentType = cached.headers.get('content-type');
    if (contentType) headers.set('Content-Type', contentType);
    if (etag) headers.set('ETag', etag);
    headers.set('Content-Range', `bytes ${start}-${sliceEnd - 1}/${total}`);
    headers.set('Content-Length', String(slice.byteLength));
    headers.set('Accept-Ranges', 'bytes');

    _reportLatency(memoHit ? 'cache-memo' : 'cache-decode');
    return new Response(slice, {
      status: 206,
      statusText: 'Partial Content',
      headers,
    });
  } catch {
    _reportLatency('error-fallback');
    return fetch(req);
  }
}

// ── Web Share Target ──
// When the OS share sheet POSTs to /share-target, keep every shared file in
// Cache Storage and send the person to Observe, which takes the files in and
// clears the stash once they are in its form (src/lib/observe-handoff.ts reads
// this layout: SHARE_STASH + '/meta', then SHARE_STASH + '/<i>'). Observe is
// precached, so this works offline too.
const SHARE_STASH = SHARE_TARGET_PATH + '-stash';

async function stashSharedFiles(req) {
  const formData = await req.formData();
  const files = ['image', 'video', 'audio']
    .flatMap((k) => formData.getAll(k))
    .filter((f) => f instanceof File && f.size > 0);
  // Observe takes up to 50 at a time (MAX_FILES in observe-handoff.ts) and
  // says how many more were shared.
  const kept = files.slice(0, 50);
  // Nothing to keep (a link or text only): a share still waiting stays.
  if (!kept.length) return;
  const cache = await caches.open(SHARE_TARGET_CACHE);
  for (const r of await cache.keys()) await cache.delete(r);
  try {
    for (let i = 0; i < kept.length; i++) {
      await cache.put(`${SHARE_STASH}/${i}`, new Response(kept[i], {
        headers: {
          'Content-Type': kept[i].type || 'application/octet-stream',
          'X-Rastrum-File-Name': encodeURIComponent(kept[i].name || `shared-${i + 1}`),
        },
      }));
    }
    await cache.put(`${SHARE_STASH}/meta`, new Response(JSON.stringify({
      v: 1,
      at: Date.now(),
      n: kept.length,
      more: files.length - kept.length,
      title: String(formData.get('title') ?? ''),
      text: String(formData.get('text') ?? ''),
    }), { headers: { 'Content-Type': 'application/json' } }));
  } catch (err) {
    // Storage full or the share cut off: leave no half share behind.
    for (const r of await cache.keys()) await cache.delete(r);
    throw err;
  }
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // ── Share Target: intercept POST /share-target ──
  if (req.method === 'POST' && url.pathname === SHARE_TARGET_PATH) {
    event.respondWith((async () => {
      try {
        await stashSharedFiles(req);
      } catch (swErr) {
        console.warn('[rastrum-sw] share-target stash error:', swErr);
      }
      const es = requestLang(req, url) === 'es';
      return Response.redirect(new URL(es ? '/es/observar/' : '/en/observe/', self.location.href).href, 303);
    })());
    return;
  }

  if (req.method !== 'GET') return;
  if (url.hostname.includes('supabase.co')
   || url.hostname.includes('anthropic.com')
   || url.hostname.includes('plantnet.org')
   || url.hostname.includes('openfreemap.org')
   || url.hostname.includes('unpkg.com')) {
    return;
  }

  // R2 user-media (observation photos/audio) — skip caching, let network handle.
  const isUserMedia = url.hostname === 'media.rastrum.org'
    && url.pathname.startsWith('/observations/');
  if (isUserMedia) return;

  // Offline-map (pmtiles) — serve range requests from the page-managed
  // cache so MapLibre doesn't hit the network on every map load when
  // the archive has been downloaded via Profile → Edit → Offline maps.
  // Falls through to network on cache miss.
  const isPmtiles = url.hostname === 'media.rastrum.org'
    && /^\/maps\/.+\.pmtiles$/.test(url.pathname);
  if (isPmtiles) {
    event.respondWith(servePmtilesRange(req, url));
    return;
  }

  // Only intercept same-origin from here. Other media.rastrum.org paths
  // pass through (matches the runbook contract for third-party hosts).
  if (url.origin !== location.origin) return;

  // HTML navigations: network-first — always pull the latest so new JS
  // hashes land. Falls back to the cached page (or the offline page) offline.
  if (isHtmlNavigation(req, url)) {
    handleNavigation(event, url);
    return;
  }

  // Hashed assets: cache-first (URLs are content-addressed).
  if (isImmutableAsset(url)) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((res) => {
          if (res.ok) {
            const clone = res.clone();
            caches.open(ASSET_CACHE).then((c) => c.put(req, clone));
          }
          return res;
        });
      })
    );
    return;
  }

  // Everything else (manifest, favicon, sw.js, root paths without a hash):
  // stale-while-revalidate so users get fresh content fast but offline still works.
  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((res) => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(VERSION).then((c) => c.put(req, clone));
        }
        return res;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
