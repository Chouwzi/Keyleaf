/* Keyleaf Static-Shell Service Worker
 * Security invariant: caches ONLY same-origin static shell assets.
 * NEVER caches /v1/*, /__ai_proxy, Authorization-bearing requests, Range/audio requests,
 * non-GET requests, cross-origin requests, or private/no-store responses.
 */
'use strict';

const CACHE_NAME = 'keyleaf-shell-v1';
const SHELL_ASSETS = ['/', '/index.html', '/manifest.webmanifest', '/favicon.svg'];
const STATIC_ASSET_EXTENSIONS = [
  '.js',
  '.mjs',
  '.css',
  '.svg',
  '.woff2',
  '.woff',
  '.png',
  '.webp',
  '.ico',
  '.wasm',
  '.webmanifest',
];

function decodePathnameSafely(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return null;
  }
}

function isSensitiveApiPath(pathname) {
  const lowerRaw = pathname.toLowerCase();
  const decoded = decodePathnameSafely(pathname);
  if (decoded === null) {
    // Fail-closed on malformed percent-encoding
    return true;
  }
  const lowerDecoded = decoded.toLowerCase();
  if (lowerDecoded.includes('%')) {
    // Reject double-percent-encoded path smuggling (e.g. /assets/%252e%252e/v1/...)
    return true;
  }
  const candidates = [lowerRaw, lowerDecoded];
  for (const path of candidates) {
    if (
      path === '/v1' ||
      path.startsWith('/v1/') ||
      path === '/auth' ||
      path.startsWith('/auth/') ||
      path === '/__ai_proxy' ||
      path.startsWith('/__ai_proxy/') ||
      path.includes('/v1/') ||
      path.includes('/__ai_proxy') ||
      path.includes('..') ||
      path.includes('\\') ||
      path.includes('\0')
    ) {
      return true;
    }
  }
  return false;
}

function isCacheableStaticUrl(url) {
  if (url.search !== '') {
    return false;
  }
  if (SHELL_ASSETS.includes(url.pathname)) {
    return true;
  }
  if (!url.pathname.startsWith('/assets/')) {
    return false;
  }
  const lower = url.pathname.toLowerCase();
  return STATIC_ASSET_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function shouldBypassCache(request, selfOrigin) {
  if (!request || request.method !== 'GET') {
    return true;
  }
  if (request.cache === 'no-store') {
    return true;
  }
  if (request.headers && (request.headers.has('authorization') || request.headers.has('range'))) {
    return true;
  }
  if (request.destination === 'audio' || request.destination === 'video') {
    return true;
  }

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return true;
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return true;
  }
  if (url.username !== '' || url.password !== '') {
    return true;
  }
  if (url.origin !== selfOrigin) {
    return true;
  }
  if (isSensitiveApiPath(url.pathname)) {
    return true;
  }
  if (url.pathname.toLowerCase().endsWith('.ogg')) {
    return true;
  }

  if (request.mode === 'navigate') {
    return url.search !== '';
  }

  return !isCacheableStaticUrl(url);
}

function isResponseSafeToCache(response) {
  if (!response || !response.ok || response.status !== 200 || response.redirected === true) {
    return false;
  }
  if (response.type && response.type !== 'basic' && response.type !== 'default') {
    return false;
  }
  if (response.headers) {
    if (response.headers.has('set-cookie')) {
      return false;
    }
    const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
    if (cacheControl.includes('no-store') || cacheControl.includes('private')) {
      return false;
    }
    const varyValues = (response.headers.get('vary') || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase());
    if (
      varyValues.includes('cookie') ||
      varyValues.includes('authorization') ||
      varyValues.includes('*')
    ) {
      return false;
    }
  }
  return true;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) =>
        Promise.all(
          SHELL_ASSETS.map((assetUrl) =>
            fetch(assetUrl, { credentials: 'omit' })
              .then((res) => (isResponseSafeToCache(res) ? cache.put(assetUrl, res) : undefined))
              .catch(() => undefined),
          ),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (shouldBypassCache(request, self.location.origin)) {
    return;
  }

  if (request.mode === 'navigate') {
    const navUrl = new URL(request.url);
    const isShellEntry = navUrl.pathname === '/' || navUrl.pathname === '/index.html';
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isShellEntry && isResponseSafeToCache(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put('/index.html', copy))
                .catch(() => undefined),
            );
          }
          return response;
        })
        .catch(() =>
          caches.match('/index.html').then(
            (cached) =>
              cached ||
              new Response('Offline', {
                status: 503,
                headers: { 'Content-Type': 'text/plain; charset=utf-8' },
              }),
          ),
        ),
    );
    return;
  }

  event.respondWith(
    caches.match(request).then((cached) => {
      if (cached) {
        return cached;
      }
      return fetch(request).then((response) => {
        if (isResponseSafeToCache(response)) {
          const copy = response.clone();
          event.waitUntil(
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put(request, copy))
              .catch(() => undefined),
          );
        }
        return response;
      });
    }),
  );
});
