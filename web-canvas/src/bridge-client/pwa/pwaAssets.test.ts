import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import uxRules from '../../../../contracts/lexicon/ux-rules.json';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(HERE, '../../../public');
const MANIFEST_PATH = path.join(PUBLIC_DIR, 'manifest.webmanifest');
const SW_PATH = path.join(PUBLIC_DIR, 'sw.js');

const BANNED_JARGON_RULES = uxRules.bannedJargon.map((entry) => ({
  term: entry.term,
  pattern: new RegExp(entry.source, entry.flags.replace(/g/g, '')),
}));

const EMOJI_REGEX = new RegExp(
  uxRules.bannedEmoji.source,
  uxRules.bannedEmoji.flags.replace(/g/g, ''),
);

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectStrings(nested, out);
    }
  }
  return out;
}

function loadServiceWorkerHarness(origin = 'https://app.keyleaf.example') {
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const cacheStores = new Map<string, Map<string, Response>>();
  const putCalls: Array<{ cacheName: string; key: string }> = [];

  const getStore = (name: string) => {
    let store = cacheStores.get(name);
    if (!store) {
      store = new Map<string, Response>();
      cacheStores.set(name, store);
    }
    return store;
  };

  const toKey = (reqOrUrl: Request | string) =>
    typeof reqOrUrl === 'string' ? new URL(reqOrUrl, origin).href : reqOrUrl.url;

  const cachesMock = {
    async open(name: string) {
      const store = getStore(name);
      return {
        async put(reqOrUrl: Request | string, res: Response) {
          const key = toKey(reqOrUrl);
          putCalls.push({ cacheName: name, key });
          store.set(key, res);
        },
        async match(reqOrUrl: Request | string) {
          return store.get(toKey(reqOrUrl));
        },
      };
    },
    async match(reqOrUrl: Request | string) {
      const key = toKey(reqOrUrl);
      for (const store of cacheStores.values()) {
        const hit = store.get(key);
        if (hit) return hit;
      }
      return undefined;
    },
    async keys() {
      return [...cacheStores.keys()];
    },
    async delete(name: string) {
      return cacheStores.delete(name);
    },
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new Response(`asset:${url}`, {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  });

  const skipWaiting = vi.fn(async () => undefined);
  const claim = vi.fn(async () => undefined);

  const selfObj = {
    location: new URL(`${origin}/sw.js`),
    addEventListener(type: string, handler: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(handler);
    },
    skipWaiting,
    clients: { claim },
  };

  const swSource = fs.readFileSync(SW_PATH, 'utf8');
  vm.runInNewContext(swSource, {
    self: selfObj,
    caches: cachesMock,
    fetch: fetchMock,
    URL,
    Request,
    Response,
    Headers,
  });

  const dispatchFetch = async (
    request: Request,
  ): Promise<{ intercepted: boolean; response: Response | undefined }> => {
    let respondedWith: Promise<Response | undefined> | undefined;
    const waitPromises: Array<Promise<unknown>> = [];
    const event = {
      request,
      respondWith(promise: Promise<Response | undefined>) {
        respondedWith = promise;
      },
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(promise);
      },
    };
    for (const handler of listeners.get('fetch') ?? []) {
      handler(event);
    }
    const response = respondedWith ? await respondedWith : undefined;
    await Promise.all(waitPromises);
    return { intercepted: respondedWith !== undefined, response };
  };

  const dispatchLifecycle = async (type: 'install' | 'activate') => {
    const waitPromises: Array<Promise<unknown>> = [];
    const event = {
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(promise);
      },
    };
    for (const handler of listeners.get(type) ?? []) {
      handler(event);
    }
    await Promise.all(waitPromises);
  };

  return {
    origin,
    cachesMock,
    cacheStores,
    putCalls,
    fetchMock,
    skipWaiting,
    claim,
    dispatchFetch,
    dispatchLifecycle,
  };
}

describe('PWA Manifest & Safe Service Worker invariants', () => {
  it('ships a valid Keyleaf manifest.webmanifest with zero emojis and zero banned jargon', () => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    expect(EMOJI_REGEX.test(raw), 'Emoji found in manifest.webmanifest').toBe(false);

    const manifest = JSON.parse(raw) as {
      name: string;
      short_name: string;
      description: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; type: string }>;
    };

    expect(manifest.name).toBe('Keyleaf');
    expect(manifest.short_name).toBe('Keyleaf');
    expect(manifest.display).toBe('standalone');
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(1);
    for (const icon of manifest.icons) {
      const iconPath = path.join(PUBLIC_DIR, icon.src.replace(/^\/+/, ''));
      expect(fs.existsSync(iconPath), `Manifest icon missing: ${icon.src}`).toBe(true);
    }

    const allStrings = collectStrings(manifest);
    for (const value of allStrings) {
      expect(value).not.toMatch(/\bVoiceNote\b/i);
      expect(EMOJI_REGEX.test(value), `Emoji in manifest string: "${value}"`).toBe(false);
      for (const rule of BANNED_JARGON_RULES) {
        expect(
          rule.pattern.test(value),
          `Banned jargon "${rule.term}" in manifest string: "${value}"`,
        ).toBe(false);
      }
    }
  });

  it('bypasses ALL /v1/, /__ai_proxy, Authorization, Range/audio, non-GET, and cross-origin requests in sw.js', async () => {
    const swSource = fs.readFileSync(SW_PATH, 'utf8');
    expect(swSource).not.toMatch(/\blocalStorage\b/);
    expect(swSource).not.toMatch(/\bsessionStorage\b/);
    expect(EMOJI_REGEX.test(swSource)).toBe(false);

    const sw = loadServiceWorkerHarness('https://app.keyleaf.example');

    const bypassRequests = [
      new Request('https://app.keyleaf.example/v1/sync/ops', { method: 'GET' }),
      new Request('https://app.keyleaf.example/v1/sync/ops', { method: 'POST', body: '{}' }),
      new Request('https://app.keyleaf.example/v1/audio/lec_1', {
        method: 'PUT',
        body: new Uint8Array(32),
      }),
      new Request('https://app.keyleaf.example/v1/audio/lec_1', {
        method: 'GET',
        headers: { Range: 'bytes=0-63' },
      }),
      new Request('https://app.keyleaf.example/%761/sync/ops', { method: 'GET' }),
      new Request('https://app.keyleaf.example/assets/%252e%252e/v1/sync/ops.js', { method: 'GET' }),
      new Request('https://app.keyleaf.example/assets/%252fsecret.js', { method: 'GET' }),
      new Request('https://app.keyleaf.example/V1/synthesis/ask', { method: 'GET' }),
      new Request('https://app.keyleaf.example/__ai_proxy', { method: 'POST', body: '{}' }),
      new Request('https://app.keyleaf.example/__ai_proxy', { method: 'GET' }),
      new Request('https://app.keyleaf.example/assets/app.js', {
        method: 'GET',
        headers: { Authorization: 'Bearer secret-jwt-token' },
      }),
      new Request('https://app.keyleaf.example/assets/audio.ogg', { method: 'GET' }),
      new Request('https://app.keyleaf.example/assets/app.js', {
        method: 'GET',
        headers: { Range: 'bytes=0-10' },
      }),
      new Request('https://app.keyleaf.example/assets/app.js?token=secret', { method: 'GET' }),
      new Request('https://app.keyleaf.example/auth/callback?code=oauth-secret', { method: 'GET' }),
      new Request('https://other-origin.example/assets/app.js', { method: 'GET' }),
      new Request('https://app.keyleaf.example/assets/app.js', { method: 'DELETE' }),
    ];

    for (const req of bypassRequests) {
      const res = await sw.dispatchFetch(req);
      expect(res.intercepted, `Expected sw.js to bypass ${req.method} ${req.url}`).toBe(false);
    }

    expect(sw.putCalls).toHaveLength(0);
    expect(sw.fetchMock).not.toHaveBeenCalled();
  });

  it('caches only clean same-origin static shell assets, skips private/no-store responses, and purges old caches on activate', async () => {
    const sw = loadServiceWorkerHarness('https://app.keyleaf.example');

    // Seed an obsolete cache version and verify activate removes it
    await sw.cachesMock.open('keyleaf-shell-v0-old');
    await sw.dispatchLifecycle('install');
    await sw.dispatchLifecycle('activate');

    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
    expect(sw.claim).toHaveBeenCalledTimes(1);
    expect(await sw.cachesMock.keys()).toEqual(['keyleaf-shell-v1']);

    // Same-origin static asset -> fetched once, cached, then served from cache
    const assetReq = new Request('https://app.keyleaf.example/assets/index-abc123.js', {
      method: 'GET',
    });
    sw.fetchMock.mockClear();
    const first = await sw.dispatchFetch(assetReq);
    expect(first.intercepted).toBe(true);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1);
    expect(await first.response?.text()).toContain('index-abc123.js');

    const second = await sw.dispatchFetch(assetReq);
    expect(second.intercepted).toBe(true);
    expect(sw.fetchMock).toHaveBeenCalledTimes(1); // Cache hit, no second network call

    // Response with Cache-Control: private, no-store OR Vary: Cookie / Authorization / * MUST NOT be cached
    for (const [label, resHeaders] of [
      ['private-check.js', { 'Cache-Control': 'private, no-store' }],
      ['vary-cookie.js', { Vary: 'Accept-Encoding, Cookie' }],
      ['vary-auth.js', { Vary: 'Authorization' }],
      ['vary-star.js', { Vary: '*' }],
    ] as const) {
      const putCountBefore = sw.putCalls.length;
      sw.fetchMock.mockResolvedValueOnce(
        new Response('sensitive-script', {
          status: 200,
          headers: resHeaders,
        }),
      );
      const res = await sw.dispatchFetch(
        new Request(`https://app.keyleaf.example/assets/${label}`, { method: 'GET' }),
      );
      expect(res.intercepted).toBe(true);
      expect(sw.putCalls.length, `Expected ${label} not to be cached`).toBe(putCountBefore);
    }

    // Runtime cache.put quota failure must not cause unhandled waitUntil rejection
    const origOpen = sw.cachesMock.open;
    sw.cachesMock.open = async () => ({
      async put() {
        throw new Error('QuotaExceededError');
      },
      async match() {
        return undefined;
      },
    });
    const quotaRes = await sw.dispatchFetch(
      new Request('https://app.keyleaf.example/assets/quota-resilient.js', { method: 'GET' }),
    );
    expect(quotaRes.intercepted).toBe(true);
    expect(await quotaRes.response?.text()).toContain('quota-resilient.js');
    sw.cachesMock.open = origOpen;

    // Offline navigation falls back to cached /index.html
    sw.fetchMock.mockRejectedValueOnce(new Error('Offline'));
    const navReq = {
      url: 'https://app.keyleaf.example/lecture/123',
      method: 'GET',
      mode: 'navigate',
      destination: 'document',
      cache: 'default',
      headers: new Headers(),
    } as unknown as Request;
    const offlineNav = await sw.dispatchFetch(navReq);
    expect(offlineNav.intercepted).toBe(true);
    expect(await offlineNav.response?.text()).toContain('/index.html');
  });
});
