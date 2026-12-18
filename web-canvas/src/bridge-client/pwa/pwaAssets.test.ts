import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import uxRules from '../../../../contracts/lexicon/ux-rules.json';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_CANVAS_DIR = path.resolve(HERE, '../../..');
const PUBLIC_DIR = path.join(WEB_CANVAS_DIR, 'public');
const INDEX_HTML_PATH = path.join(WEB_CANVAS_DIR, 'index.html');
const MANIFEST_PATH = path.join(PUBLIC_DIR, 'manifest.webmanifest');
const SW_PATH = path.join(PUBLIC_DIR, 'sw.js');

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function resolvePublicRelativePath(relativeSrc: string): string {
  const cleaned = relativeSrc.replace(/^\.\//, '').replace(/^\/+/, '');
  return path.join(PUBLIC_DIR, cleaned);
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

interface InspectedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  hasTransparencyChunk: boolean;
  rgbPixels: Uint8Array | null;
}

function inspectPng(filePath: string): InspectedPng {
  const buf = fs.readFileSync(filePath);
  expect(buf.length, `PNG file too small: ${filePath}`).toBeGreaterThan(33);
  expect(buf.subarray(0, 8).equals(PNG_MAGIC), `Invalid PNG magic header: ${filePath}`).toBe(true);

  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let hasTransparencyChunk = false;
  const idatChunks: Buffer[] = [];

  let offset = 8;
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;

    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8] ?? 0;
      colorType = buf[dataStart + 9] ?? -1;
    } else if (type === 'tRNS') {
      hasTransparencyChunk = true;
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  let rgbPixels: Uint8Array | null = null;
  if (colorType === 2 && bitDepth === 8 && width > 0 && height > 0 && idatChunks.length > 0) {
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
    const bpp = 3;
    const stride = width * bpp;
    const out = new Uint8Array(height * stride);
    for (let y = 0; y < height; y += 1) {
      const filterType = inflated[y * (stride + 1)] ?? 0;
      const rowInStart = y * (stride + 1) + 1;
      const rowOutStart = y * stride;
      for (let x = 0; x < stride; x += 1) {
        const raw = inflated[rowInStart + x] ?? 0;
        const a = x >= bpp ? out[rowOutStart + x - bpp]! : 0;
        const b = y > 0 ? out[rowOutStart - stride + x]! : 0;
        const c = x >= bpp && y > 0 ? out[rowOutStart - stride + x - bpp]! : 0;
        let recon = raw;
        if (filterType === 1) recon = (raw + a) & 0xff;
        else if (filterType === 2) recon = (raw + b) & 0xff;
        else if (filterType === 3) recon = (raw + Math.floor((a + b) / 2)) & 0xff;
        else if (filterType === 4) recon = (raw + paethPredictor(a, b, c)) & 0xff;
        out[rowOutStart + x] = recon;
      }
    }
    rgbPixels = out;
  }

  return { width, height, bitDepth, colorType, hasTransparencyChunk, rgbPixels };
}

function getRgbPixel(
  png: InspectedPng,
  x: number,
  y: number,
): [number, number, number] {
  if (!png.rgbPixels) {
    throw new Error('PNG was not decoded as 8-bit RGB');
  }
  const idx = (y * png.width + x) * 3;
  return [png.rgbPixels[idx]!, png.rgbPixels[idx + 1]!, png.rgbPixels[idx + 2]!];
}

function inspectWebp(filePath: string): { width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  expect(buf.length, `WebP file too small: ${filePath}`).toBeGreaterThan(30);
  expect(buf.subarray(0, 4).toString('ascii'), `Invalid RIFF header: ${filePath}`).toBe('RIFF');
  expect(buf.subarray(8, 12).toString('ascii'), `Invalid WEBP signature: ${filePath}`).toBe('WEBP');

  const chunkType = buf.subarray(12, 16).toString('ascii');
  if (chunkType === 'VP8X') {
    const width = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
    const height = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
    return { width, height };
  }
  if (chunkType === 'VP8 ') {
    // Lossy bitstream frame tag + start code 9d 01 2a at offset 23..25
    expect(buf[23]).toBe(0x9d);
    expect(buf[24]).toBe(0x01);
    expect(buf[25]).toBe(0x2a);
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunkType === 'VP8L') {
    expect(buf[20]).toBe(0x2f);
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk type ${chunkType} in ${filePath}`);
}

interface MockWindowClient {
  id: string;
  type: string;
  url: string;
  frameType?: string;
}

interface HarnessOptions {
  origin?: string;
  basePath?: string;
  registrationScope?: string;
  activeWorker?: boolean;
  knownClients?: MockWindowClient[];
}

function loadServiceWorkerHarness(optionsOrOrigin: string | HarnessOptions = {}) {
  const opts: HarnessOptions =
    typeof optionsOrOrigin === 'string' ? { origin: optionsOrOrigin } : optionsOrOrigin;
  const origin = opts.origin ?? 'https://app.keyleaf.example';
  const basePath = opts.basePath ?? '/';
  const normalizedBasePath = basePath.endsWith('/') ? basePath : `${basePath}/`;
  const scopeHref = opts.registrationScope ?? `${origin}${normalizedBasePath}`;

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
          store.set(key, res.clone());
        },
        async match(reqOrUrl: Request | string) {
          return store.get(toKey(reqOrUrl))?.clone();
        },
      };
    },
    async match(reqOrUrl: Request | string) {
      const key = toKey(reqOrUrl);
      for (const store of cacheStores.values()) {
        const hit = store.get(key);
        if (hit) return hit.clone();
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
  const clientRegistry = new Map<string, MockWindowClient>();
  for (const client of opts.knownClients ?? []) {
    clientRegistry.set(client.id, client);
  }
  const clientsGet = vi.fn(async (id: string) => clientRegistry.get(id));

  const selfObj = {
    location: new URL(`${origin}${normalizedBasePath}sw.js`),
    registration: {
      scope: scopeHref,
      active: opts.activeWorker ? { state: 'activated' } : null,
    },
    addEventListener(type: string, handler: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type)!.push(handler);
    },
    skipWaiting,
    clients: {
      claim,
      get: clientsGet,
    },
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

  const dispatchMessage = async (payload: {
    data: unknown;
    origin?: string;
    source?: Partial<MockWindowClient> | null;
  }) => {
    const waitPromises: Array<Promise<unknown>> = [];
    const event = {
      data: payload.data,
      origin: payload.origin,
      source: payload.source ?? null,
      waitUntil(promise: Promise<unknown>) {
        waitPromises.push(promise);
      },
    };
    for (const handler of listeners.get('message') ?? []) {
      handler(event);
    }
    await Promise.all(waitPromises);
  };

  return {
    origin,
    basePath: normalizedBasePath,
    cachesMock,
    cacheStores,
    putCalls,
    fetchMock,
    skipWaiting,
    claim,
    clientsGet,
    clientRegistry,
    dispatchFetch,
    dispatchLifecycle,
    dispatchMessage,
  };
}

describe('PWA Manifest, Icons, Screenshots, HTML Meta & Safe Service Worker invariants', () => {
  it('ships a cross-platform 2026 manifest.webmanifest with verified PNG icons, opaque iOS/maskable assets, WebP screenshots, shortcuts, zero emojis, and zero banned jargon', () => {
    expect(fs.existsSync(MANIFEST_PATH)).toBe(true);
    const raw = fs.readFileSync(MANIFEST_PATH, 'utf8');
    expect(EMOJI_REGEX.test(raw), 'Emoji found in manifest.webmanifest').toBe(false);
    expect(raw, 'Em-dash found in manifest.webmanifest').not.toContain('—');

    const manifest = JSON.parse(raw) as {
      id: string;
      name: string;
      short_name: string;
      description: string;
      start_url: string;
      scope: string;
      display: string;
      display_override: string[];
      orientation: string;
      background_color: string;
      theme_color: string;
      categories: string[];
      launch_handler: { client_mode: string };
      icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
      screenshots: Array<{
        src: string;
        sizes: string;
        type: string;
        form_factor: string;
        label: string;
      }>;
      shortcuts: Array<{
        name: string;
        short_name?: string;
        description?: string;
        url: string;
        icons: Array<{ src: string; sizes: string; type: string }>;
      }>;
    };

    expect(manifest.id).toBe('./');
    expect(manifest.start_url).toBe('./');
    expect(manifest.scope).toBe('./');
    expect(manifest.name).toBe('Keyleaf');
    expect(manifest.short_name).toBe('Keyleaf');
    expect(manifest.description).toBe('Live lecture notes and study workspace.');
    expect(manifest.display).toBe('standalone');
    expect(manifest.display_override).toEqual(['standalone']);
    expect(manifest.orientation).toBe('any');
    expect(manifest.background_color.toLowerCase()).toBe('#ffffff');
    expect(manifest.theme_color.toLowerCase()).toBe('#2563eb');
    expect(manifest.categories).toEqual(['education', 'productivity']);
    expect(manifest.launch_handler).toEqual({ client_mode: 'focus-existing' });

    // Separate `any` PNG (192, 512), `maskable` PNG (192, 512), and SVG fallback
    const requiredIcons = [
      { src: './icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
      { src: './icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
      {
        src: './icons/icon-maskable-192.png',
        sizes: '192x192',
        type: 'image/png',
        purpose: 'maskable',
      },
      {
        src: './icons/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
      { src: './favicon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
    ];
    for (const expectedIcon of requiredIcons) {
      expect(manifest.icons).toContainEqual(expectedIcon);
    }
    // Never combine `any maskable` in a single icon entry
    for (const icon of manifest.icons) {
      expect(icon.purpose).not.toMatch(/\bany\s+maskable\b|\bmaskable\s+any\b/);
      const iconPath = resolvePublicRelativePath(icon.src);
      expect(fs.existsSync(iconPath), `Manifest icon missing: ${icon.src}`).toBe(true);
      if (icon.type === 'image/png') {
        const [expectedW, expectedH] = icon.sizes.split('x').map(Number);
        const png = inspectPng(iconPath);
        expect(png.width, `Width mismatch for ${icon.src}`).toBe(expectedW);
        expect(png.height, `Height mismatch for ${icon.src}`).toBe(expectedH);
        if (icon.purpose === 'maskable') {
          expect(png.colorType, `Maskable icon ${icon.src} must be opaque RGB (colorType=2)`).toBe(2);
          expect(png.hasTransparencyChunk, `Maskable icon ${icon.src} must not have tRNS chunk`).toBe(false);
          // All 4 corners must be opaque #ffffff
          for (const [cx, cy] of [
            [0, 0],
            [png.width - 1, 0],
            [0, png.height - 1],
            [png.width - 1, png.height - 1],
          ] as const) {
            expect(getRgbPixel(png, cx, cy)).toEqual([255, 255, 255]);
          }
          // Every non-white pixel must stay strictly inside the inner 74% safe circle of the 80% adaptive zone
          const centerX = (png.width - 1) / 2;
          const centerY = (png.height - 1) / 2;
          let maxRadialDist = 0;
          for (let y = 0; y < png.height; y += 1) {
            for (let x = 0; x < png.width; x += 1) {
              const [r, g, b] = getRgbPixel(png, x, y);
              if (r < 250 || g < 250 || b < 250) {
                const dist = Math.hypot(x - centerX, y - centerY);
                if (dist > maxRadialDist) maxRadialDist = dist;
              }
            }
          }
          const maxDiameterRatio = (2 * maxRadialDist) / png.width;
          expect(maxDiameterRatio).toBeGreaterThan(0.4);
          expect(maxDiameterRatio).toBeLessThanOrEqual(0.74);
        }
      }
    }

    // Apple touch icon: 180x180, 100% opaque RGB (no alpha channel, no tRNS, white corners)
    const appleTouchPath = path.join(PUBLIC_DIR, 'icons', 'apple-touch-icon-180.png');
    expect(fs.existsSync(appleTouchPath)).toBe(true);
    const applePng = inspectPng(appleTouchPath);
    expect(applePng.width).toBe(180);
    expect(applePng.height).toBe(180);
    expect(applePng.colorType).toBe(2);
    expect(applePng.hasTransparencyChunk).toBe(false);
    for (const [cx, cy] of [
      [0, 0],
      [179, 0],
      [0, 179],
      [179, 179],
    ] as const) {
      expect(getRgbPixel(applePng, cx, cy)).toEqual([255, 255, 255]);
    }

    // Screenshots: wide + narrow with exact WebP dimensions matching manifest `sizes`
    const formFactors = new Set(manifest.screenshots.map((shot) => shot.form_factor));
    expect(formFactors.has('wide')).toBe(true);
    expect(formFactors.has('narrow')).toBe(true);
    for (const shot of manifest.screenshots) {
      expect(shot.src.startsWith('./screenshots/')).toBe(true);
      expect(shot.label.trim().length).toBeGreaterThan(0);
      const shotPath = resolvePublicRelativePath(shot.src);
      expect(fs.existsSync(shotPath), `Screenshot missing: ${shot.src}`).toBe(true);
      const [expectedW, expectedH] = shot.sizes.split('x').map(Number);
      const dims =
        shot.type === 'image/webp' ? inspectWebp(shotPath) : inspectPng(shotPath);
      expect(dims.width, `Screenshot width mismatch for ${shot.src}`).toBe(expectedW);
      expect(dims.height, `Screenshot height mismatch for ${shot.src}`).toBe(expectedH);
      const aspectRatio = Math.max(dims.width, dims.height) / Math.min(dims.width, dims.height);
      expect(aspectRatio).toBeLessThanOrEqual(2.3);
    }

    // Shortcuts: New Lecture & Library with 96x96 PNG icons
    expect(manifest.shortcuts.map((s) => s.url)).toEqual([
      './?action=new-lecture',
      './?action=library',
    ]);
    for (const shortcut of manifest.shortcuts) {
      expect(shortcut.icons.length).toBeGreaterThanOrEqual(1);
      for (const icon of shortcut.icons) {
        const iconPath = resolvePublicRelativePath(icon.src);
        expect(fs.existsSync(iconPath), `Shortcut icon missing: ${icon.src}`).toBe(true);
        const png = inspectPng(iconPath);
        expect(`${png.width}x${png.height}`).toBe(icon.sizes);
        expect(png.width).toBe(96);
        expect(png.height).toBe(96);
      }
    }

    // Lexicon audit across every manifest string
    const allStrings = collectStrings(manifest);
    for (const value of allStrings) {
      expect(value).not.toMatch(/\bVoiceNote\b/i);
      expect(value).not.toContain('—');
      expect(EMOJI_REGEX.test(value), `Emoji in manifest string: "${value}"`).toBe(false);
      for (const rule of BANNED_JARGON_RULES) {
        expect(
          rule.pattern.test(value),
          `Banned jargon "${rule.term}" in manifest string: "${value}"`,
        ).toBe(false);
      }
    }
  });

  it('wires cross-platform PWA and iOS standalone metadata in web-canvas/index.html safely', () => {
    const html = fs.readFileSync(INDEX_HTML_PATH, 'utf8');
    expect(html).toContain('<title>Keyleaf</title>');
    expect(html).not.toMatch(/\bVoiceNote\b/i);
    expect(EMOJI_REGEX.test(html)).toBe(false);

    // Single theme-color meta tag (dynamically updated by WorkspaceShell)
    const themeColorTags = html.match(/<meta\s+name="theme-color"[^>]*>/gi) ?? [];
    expect(themeColorTags).toHaveLength(1);
    expect(themeColorTags[0]).toContain('content="#ffffff"');

    // Viewport preserves viewport-fit=cover and never blocks pinch-zoom
    const viewportMatch = html.match(/<meta[^>]*name="viewport"[^>]*content="([^"]+)"/i);
    expect(viewportMatch).not.toBeNull();
    const viewportContent = viewportMatch?.[1] ?? '';
    expect(viewportContent).toContain('viewport-fit=cover');
    expect(viewportContent).not.toMatch(/user-scalable\s*=\s*no/i);
    expect(viewportContent).not.toMatch(/maximum-scale\s*=\s*1(?:\.0)?(?:\b|,)/i);

    // Required cross-platform + iOS standalone link & meta tags
    expect(html).toContain('<link rel="manifest" href="./manifest.webmanifest" />');
    expect(html).toContain(
      '<link rel="apple-touch-icon" sizes="180x180" href="./icons/apple-touch-icon-180.png" />',
    );
    expect(html).toContain('<meta name="mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Keyleaf" />');
    expect(html).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="default" />');
    expect(html).toContain('<meta name="application-name" content="Keyleaf" />');

    // Every relative ./ href in index.html must exist in public/
    const hrefMatches = [...html.matchAll(/href="(\.\/[^"]+)"/g)];
    expect(hrefMatches.length).toBeGreaterThanOrEqual(4);
    for (const match of hrefMatches) {
      const targetPath = resolvePublicRelativePath(match[1]!);
      expect(fs.existsSync(targetPath), `Missing public asset referenced in index.html: ${match[1]}`).toBe(
        true,
      );
    }
  });

  it.each([
    { label: 'root scope (/)', basePath: '/' },
    { label: 'subpath scope (/app/)', basePath: '/app/' },
  ])(
    'bypasses ALL sensitive, cross-origin, out-of-scope, query-smuggled, and sw.js requests at $label',
    async ({ basePath }) => {
      const swSource = fs.readFileSync(SW_PATH, 'utf8');
      expect(swSource).not.toMatch(/\blocalStorage\b/);
      expect(swSource).not.toMatch(/\bsessionStorage\b/);
      expect(EMOJI_REGEX.test(swSource)).toBe(false);

      const origin = 'https://app.keyleaf.example';
      const sw = loadServiceWorkerHarness({ origin, basePath });
      const base = `${origin}${basePath}`;

      const bypassRequests: Request[] = [
        new Request(`${origin}/v1/sync/ops`, { method: 'GET' }),
        new Request(`${base}v1/sync/ops`, { method: 'GET' }),
        new Request(`${origin}/v1/sync/ops`, { method: 'POST', body: '{}' }),
        new Request(`${origin}/v1/audio/lec_1`, {
          method: 'PUT',
          body: new Uint8Array(32),
        }),
        new Request(`${origin}/v1/audio/lec_1`, {
          method: 'GET',
          headers: { Range: 'bytes=0-63' },
        }),
        new Request(`${origin}/%761/sync/ops`, { method: 'GET' }),
        new Request(`${base}assets/%252e%252e/v1/sync/ops.js`, { method: 'GET' }),
        new Request(`${base}assets/%252fsecret.js`, { method: 'GET' }),
        new Request(`${base}V1/synthesis/ask`, { method: 'GET' }),
        new Request(`${origin}/__ai_proxy`, { method: 'POST', body: '{}' }),
        new Request(`${base}__ai_proxy`, { method: 'GET' }),
        new Request(`${base}assets/app.js`, {
          method: 'GET',
          headers: { Authorization: 'Bearer secret-jwt-token' },
        }),
        new Request(`${base}assets/audio.ogg`, { method: 'GET' }),
        new Request(`${base}assets/audio%2eogg`, { method: 'GET' }),
        new Request(`${base}assets/app.js`, {
          method: 'GET',
          headers: { Range: 'bytes=0-10' },
        }),
        new Request(`${base}assets/app.js?token=secret`, { method: 'GET' }),
        new Request(`${base}icons/icon-192.png?v=leak`, { method: 'GET' }),
        new Request(`${base}auth/callback?code=oauth-secret`, { method: 'GET' }),
        new Request(`${origin}/auth/callback?code=oauth-secret`, { method: 'GET' }),
        new Request('https://other-origin.example/assets/app.js', { method: 'GET' }),
        new Request(`${base}assets/app.js`, { method: 'DELETE' }),
        new Request(`${base}sw.js`, { method: 'GET' }),
        // Non-navigate fetch to shortcut URL must still be bypassed
        new Request(`${base}?action=new-lecture`, { method: 'GET' }),
      ];

      // Out-of-scope paths must be bypassed when running at /app/
      if (basePath === '/app/') {
        bypassRequests.push(
          new Request(`${origin}/index.html`, { method: 'GET' }),
          new Request(`${origin}/assets/landing.js`, { method: 'GET' }),
          new Request(`${origin}/admin/index.html`, { method: 'GET' }),
          {
            url: `${origin}/admin/users`,
            method: 'GET',
            mode: 'navigate',
            destination: 'document',
            cache: 'default',
            headers: new Headers(),
          } as unknown as Request,
        );
      }

      // Unsafe query-string navigations (OAuth codes, extra params, non-shell path) must be bypassed
      const unsafeNavUrls = [
        `${base}?oauth_code=secret-code`,
        `${base}?action=new-lecture&oauth_code=secret-code`,
        `${base}?action=unknown`,
        `${base}lecture/123?action=new-lecture`,
        `${base}lecture/123?token=secret`,
      ];
      for (const navUrl of unsafeNavUrls) {
        bypassRequests.push({
          url: navUrl,
          method: 'GET',
          mode: 'navigate',
          destination: 'document',
          cache: 'default',
          headers: new Headers(),
        } as unknown as Request);
      }

      for (const req of bypassRequests) {
        const res = await sw.dispatchFetch(req);
        expect(res.intercepted, `Expected sw.js to bypass ${req.method} ${req.url}`).toBe(false);
      }

      expect(sw.putCalls).toHaveLength(0);
      expect(sw.fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: 'root scope (/)', basePath: '/' },
    { label: 'subpath scope (/app/)', basePath: '/app/' },
  ])(
    'precaches scoped shell assets, caches static assets/icons, skips unsafe responses, purges old caches, and supports offline shortcut fallbacks at $label',
    async ({ basePath }) => {
      const origin = 'https://app.keyleaf.example';
      const sw = loadServiceWorkerHarness({ origin, basePath, activeWorker: true });
      const base = `${origin}${basePath}`;

      // Seed obsolete caches (including v1) and verify activate purges them
      await sw.cachesMock.open('keyleaf-shell-v0-old');
      await sw.cachesMock.open('keyleaf-shell-v1');
      await sw.dispatchLifecycle('install');

      // Controlled update: install MUST NOT call skipWaiting automatically
      expect(sw.skipWaiting).not.toHaveBeenCalled();
      expect(sw.putCalls.map((c) => c.key)).toEqual([
        base,
        `${base}index.html`,
        `${base}manifest.webmanifest`,
        `${base}favicon.svg`,
        `${base}icons/icon-192.png`,
        `${base}icons/apple-touch-icon-180.png`,
      ]);

      await sw.dispatchLifecycle('activate');
      expect(sw.claim).toHaveBeenCalledTimes(1);
      expect(await sw.cachesMock.keys()).toEqual(['keyleaf-shell-v2']);

      // Same-origin static assets under assets/ and icons/ -> fetched once, cached, then cache hit
      for (const relPath of ['assets/index-abc123.js', 'icons/icon-512.png']) {
        const req = new Request(`${base}${relPath}`, { method: 'GET' });
        sw.fetchMock.mockClear();
        const first = await sw.dispatchFetch(req);
        expect(first.intercepted).toBe(true);
        expect(sw.fetchMock).toHaveBeenCalledTimes(1);
        expect(await first.response?.text()).toContain(relPath);

        const second = await sw.dispatchFetch(req);
        expect(second.intercepted).toBe(true);
        expect(sw.fetchMock).toHaveBeenCalledTimes(1);
      }

      // Responses with private/no-store, Set-Cookie, or Vary: Cookie / Authorization / * MUST NOT be cached
      for (const [label, resHeaders] of [
        ['private-check.js', { 'Cache-Control': 'private, no-store' }],
        ['set-cookie.js', { 'Set-Cookie': 'sid=secret; HttpOnly' }],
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
        const res = await sw.dispatchFetch(new Request(`${base}assets/${label}`, { method: 'GET' }));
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
        new Request(`${base}assets/quota-resilient.js`, { method: 'GET' }),
      );
      expect(quotaRes.intercepted).toBe(true);
      expect(await quotaRes.response?.text()).toContain('quota-resilient.js');
      sw.cachesMock.open = origOpen;

      // Offline navigation to SPA sub-route falls back to cached `${basePath}index.html`
      sw.fetchMock.mockRejectedValueOnce(new Error('Offline'));
      const navReq = {
        url: `${base}lecture/123`,
        method: 'GET',
        mode: 'navigate',
        destination: 'document',
        cache: 'default',
        headers: new Headers(),
      } as unknown as Request;
      const offlineNav = await sw.dispatchFetch(navReq);
      expect(offlineNav.intercepted).toBe(true);
      expect(await offlineNav.response?.text()).toContain(`${basePath}index.html`);

      // Safe shortcut navigations (`?action=new-lecture`, `?action=library`):
      // 1) Online: returns network response WITHOUT caching any query-string URL
      // 2) Offline: falls back to cached `${basePath}index.html`
      for (const query of ['?action=new-lecture', '?action=library']) {
        const putCountBefore = sw.putCalls.length;
        sw.fetchMock.mockResolvedValueOnce(
          new Response(`online-shortcut:${query}`, {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
        );
        const onlineShortcut = await sw.dispatchFetch({
          url: `${base}${query}`,
          method: 'GET',
          mode: 'navigate',
          destination: 'document',
          cache: 'default',
          headers: new Headers(),
        } as unknown as Request);
        expect(onlineShortcut.intercepted).toBe(true);
        expect(await onlineShortcut.response?.text()).toBe(`online-shortcut:${query}`);
        expect(sw.putCalls.length, `Query-string shortcut ${query} must NEVER be cached`).toBe(
          putCountBefore,
        );

        sw.fetchMock.mockRejectedValueOnce(new Error('Offline'));
        const offlineShortcut = await sw.dispatchFetch({
          url: `${base}${query}`,
          method: 'GET',
          mode: 'navigate',
          destination: 'document',
          cache: 'default',
          headers: new Headers(),
        } as unknown as Request);
        expect(offlineShortcut.intercepted).toBe(true);
        expect(await offlineShortcut.response?.text()).toContain(`${basePath}index.html`);
      }
    },
  );

  it('falls back to cached basePath shell offline when index.html redirected during install (Cloudflare Static Assets canonicalization)', async () => {
    const origin = 'https://keyleaf.app';
    const sw = loadServiceWorkerHarness({ origin, basePath: '/app/' });

    sw.fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/app/index.html')) {
        // Simulate 308 -> /app/ redirected response rejected by isResponseSafeToCache
        const redirectedRes = new Response('<html>redirected</html>', { status: 200 });
        Object.defineProperty(redirectedRes, 'redirected', { value: true });
        return redirectedRes;
      }
      return new Response(`clean-shell:${url}`, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });
    });

    await sw.dispatchLifecycle('install');
    expect(sw.putCalls.some((c) => c.key === 'https://keyleaf.app/app/index.html')).toBe(false);
    expect(sw.putCalls.some((c) => c.key === 'https://keyleaf.app/app/')).toBe(true);

    sw.fetchMock.mockRejectedValueOnce(new Error('Offline'));
    const offlineNav = await sw.dispatchFetch({
      url: 'https://keyleaf.app/app/?action=new-lecture',
      method: 'GET',
      mode: 'navigate',
      destination: 'document',
      cache: 'default',
      headers: new Headers(),
    } as unknown as Request);
    expect(offlineNav.intercepted).toBe(true);
    expect(await offlineNav.response?.text()).toBe('clean-shell:/app/');
  });

  it('enforces trusted same-origin WindowClient verification on SKIP_WAITING messages and hardens scope resolution', async () => {
    const origin = 'https://keyleaf.app';
    const trustedClient: MockWindowClient = {
      id: 'client-app-1',
      type: 'window',
      frameType: 'top-level',
      url: 'https://keyleaf.app/app/?action=library',
    };
    const adminClient: MockWindowClient = {
      id: 'client-admin-1',
      type: 'window',
      frameType: 'top-level',
      url: 'https://keyleaf.app/admin/',
    };
    const nestedIframeClient: MockWindowClient = {
      id: 'client-nested-1',
      type: 'window',
      frameType: 'nested',
      url: 'https://keyleaf.app/app/',
    };
    const workerClient: MockWindowClient = {
      id: 'client-worker-1',
      type: 'worker',
      frameType: 'none',
      url: 'https://keyleaf.app/app/worker.js',
    };

    const sw = loadServiceWorkerHarness({
      origin,
      basePath: '/app/',
      knownClients: [trustedClient, adminClient, nestedIframeClient, workerClient],
    });

    // Reject untrusted / malformed / cross-origin / out-of-scope / framed / unknown-id messages
    await sw.dispatchMessage({ data: { type: 'OTHER' }, origin, source: trustedClient });
    await sw.dispatchMessage({ data: null, origin, source: trustedClient });
    await sw.dispatchMessage({
      data: { type: 'SKIP_WAITING' },
      origin: 'https://evil.example',
      source: trustedClient,
    });
    await sw.dispatchMessage({ data: { type: 'SKIP_WAITING' }, origin, source: null });
    await sw.dispatchMessage({ data: { type: 'SKIP_WAITING' }, origin, source: adminClient });
    await sw.dispatchMessage({ data: { type: 'SKIP_WAITING' }, origin, source: nestedIframeClient });
    await sw.dispatchMessage({ data: { type: 'SKIP_WAITING' }, origin, source: workerClient });
    await sw.dispatchMessage({
      data: { type: 'SKIP_WAITING' },
      origin,
      source: { ...trustedClient, id: 'spoofed-unregistered-id' },
    });
    expect(sw.skipWaiting).not.toHaveBeenCalled();

    // Accept verified same-origin top-level WindowClient within /app/ scope
    await sw.dispatchMessage({
      data: { type: 'SKIP_WAITING' },
      origin,
      source: trustedClient,
    });
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);

    // Scope traversal / widening / cross-origin scope safely falls back to script directory `/app/`
    for (const badScope of [
      'https://evil.example/',
      'https://keyleaf.app/',
      'https://keyleaf.app/app/../v1/',
      'https://keyleaf.app/admin/',
    ]) {
      const hardenedSw = loadServiceWorkerHarness({
        origin,
        basePath: '/app/',
        registrationScope: badScope,
      });
      await hardenedSw.dispatchLifecycle('install');
      expect(
        hardenedSw.putCalls.every((c) => c.key.startsWith('https://keyleaf.app/app/')),
        `Scope ${badScope} must fall back safely to /app/`,
      ).toBe(true);
    }
  });
});
