/* Keyleaf Static-Shell Service Worker
 * Security invariant: caches ONLY same-origin static shell assets within scope.
 * NEVER caches /v1/*, /auth/*, /__ai_proxy, Authorization-bearing requests, Range/audio requests,
 * query-string responses, non-GET requests, cross-origin requests, or private/no-store responses.
 */
'use strict';

const CACHE_NAME = 'keyleaf-shell-v2';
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
const SAFE_SHORTCUT_QUERIES = new Set(['?action=new-lecture', '?action=library']);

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
      path.includes('/v1/') ||
      path.endsWith('/v1') ||
      path === '/auth' ||
      path.startsWith('/auth/') ||
      path.includes('/auth/') ||
      path.endsWith('/auth') ||
      path === '/__ai_proxy' ||
      path.startsWith('/__ai_proxy/') ||
      path.includes('/__ai_proxy') ||
      path.endsWith('.ogg') ||
      path.includes('..') ||
      path.includes('\\') ||
      path.includes('\0') ||
      path.includes('//')
    ) {
      return true;
    }
  }
  return false;
}

function resolveBasePath() {
  const fallbackUrl = new URL('./', self.location.href);
  let fallbackPath = fallbackUrl.pathname || '/';
  if (!fallbackPath.endsWith('/')) {
    fallbackPath += '/';
  }

  const rawScope =
    self.registration && typeof self.registration.scope === 'string'
      ? self.registration.scope
      : fallbackUrl.href;
  let scopeUrl;
  try {
    scopeUrl = new URL(rawScope, fallbackUrl.href);
  } catch {
    return fallbackPath;
  }

  if (
    scopeUrl.origin !== self.location.origin ||
    scopeUrl.username !== '' ||
    scopeUrl.password !== '' ||
    isSensitiveApiPath(scopeUrl.pathname)
  ) {
    return fallbackPath;
  }

  let pathname = scopeUrl.pathname || '/';
  if (!pathname.endsWith('/')) {
    pathname += '/';
  }
  if (!pathname.startsWith(fallbackPath)) {
    return fallbackPath;
  }
  return pathname;
}

const BASE_PATH = resolveBasePath();
const INDEX_URL = `${BASE_PATH}index.html`;
const ASSETS_PREFIX = `${BASE_PATH}assets/`;
const ICONS_PREFIX = `${BASE_PATH}icons/`;
const SHELL_ASSETS = [
  BASE_PATH,
  INDEX_URL,
  `${BASE_PATH}manifest.webmanifest`,
  `${BASE_PATH}favicon.svg`,
  `${BASE_PATH}icons/icon-192.png`,
  `${BASE_PATH}icons/apple-touch-icon-180.png`,
];

function isShellEntryPath(pathname) {
  return pathname === BASE_PATH || pathname === INDEX_URL;
}

function isSafeShortcutNavigation(url) {
  return isShellEntryPath(url.pathname) && SAFE_SHORTCUT_QUERIES.has(url.search);
}

function isCacheableStaticUrl(url) {
  if (url.search !== '') {
    return false;
  }
  if (!url.pathname.startsWith(BASE_PATH)) {
    return false;
  }
  if (SHELL_ASSETS.includes(url.pathname)) {
    return true;
  }
  if (!url.pathname.startsWith(ASSETS_PREFIX) && !url.pathname.startsWith(ICONS_PREFIX)) {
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
  if (!url.pathname.startsWith(BASE_PATH)) {
    return true;
  }

  if (request.mode === 'navigate') {
    return url.search !== '' && !isSafeShortcutNavigation(url);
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

function isTrustedWindowClient(client) {
  if (!client || typeof client !== 'object') {
    return false;
  }
  if (client.type !== 'window') {
    return false;
  }
  if (
    typeof client.frameType === 'string' &&
    client.frameType !== 'top-level' &&
    client.frameType !== 'auxiliary'
  ) {
    return false;
  }
  if (typeof client.url !== 'string' || client.url === '') {
    return false;
  }
  let clientUrl;
  try {
    clientUrl = new URL(client.url);
  } catch {
    return false;
  }
  if (clientUrl.origin !== self.location.origin) {
    return false;
  }
  if (isSensitiveApiPath(clientUrl.pathname)) {
    return false;
  }
  return clientUrl.pathname.startsWith(BASE_PATH);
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
      ),
  );
});

self.addEventListener('message', (event) => {
  if (!event || !event.data || typeof event.data !== 'object' || event.data.type !== 'SKIP_WAITING') {
    return;
  }
  if (typeof event.origin === 'string' && event.origin !== '' && event.origin !== self.location.origin) {
    return;
  }
  if (!isTrustedWindowClient(event.source)) {
    return;
  }
  if (
    self.clients &&
    typeof self.clients.get === 'function' &&
    typeof event.source.id === 'string' &&
    event.source.id !== ''
  ) {
    const verification = self.clients
      .get(event.source.id)
      .then((verifiedClient) => (isTrustedWindowClient(verifiedClient) ? self.skipWaiting() : undefined))
      .catch(() => undefined);
    if (typeof event.waitUntil === 'function') {
      event.waitUntil(verification);
    }
    return;
  }
  const skipPromise = Promise.resolve(self.skipWaiting()).catch(() => undefined);
  if (typeof event.waitUntil === 'function') {
    event.waitUntil(skipPromise);
  }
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
    const isCleanShellEntry = isShellEntryPath(navUrl.pathname) && navUrl.search === '';
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (isCleanShellEntry && isResponseSafeToCache(response)) {
            const copy = response.clone();
            event.waitUntil(
              caches
                .open(CACHE_NAME)
                .then((cache) => cache.put(INDEX_URL, copy))
                .catch(() => undefined),
            );
          }
          return response;
        })
        .catch(() =>
          caches
            .match(INDEX_URL)
            .then((cached) => cached || caches.match(BASE_PATH))
            .then(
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
