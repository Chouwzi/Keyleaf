import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import { createFileSummaryMiddleware } from './server/fileSummary.ts';
import { AI_PROXY_PATH, isLocalAiRequest, PROXY_HOP_HEADER } from './server/localAiRequest.ts';
import { FILE_SUMMARY_PATH } from './src/shared/fileSummary.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const androidWebAssetsDir = path.resolve(
  __dirname,
  '../android-app/app/src/main/assets/web',
);
const distDir = path.resolve(__dirname, 'dist');

function mirrorDistBundle(): Plugin {
  return {
    name: 'mirror-dist-bundle',
    closeBundle() {
      if (!fs.existsSync(androidWebAssetsDir)) {
        return;
      }
      fs.rmSync(distDir, { recursive: true, force: true });
      fs.cpSync(androidWebAssetsDir, distDir, { recursive: true });
    },
  };
}

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  '192.0.0.192',
  'fd00:ec2::254',
]);

const BLOCKED_METADATA_SUFFIXES = [
  '.metadata.google.internal',
  '.metadata.goog',
  '.ec2.internal',
  '.metadata.internal',
];

function parseIpv4TailToGroups(ipv4: string): [number, number] | null {
  const parts = ipv4.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [((octets[0]! << 8) | octets[1]!) >>> 0, ((octets[2]! << 8) | octets[3]!) >>> 0];
}

function expandIpv6Groups(rawHost: string): number[] | null {
  if (!rawHost.includes(':')) return null;
  const doubleColonParts = rawHost.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (segment: string): number[] | null => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const ipv4Groups = parseIpv4TailToGroups(token);
        if (!ipv4Groups) return null;
        out.push(ipv4Groups[0], ipv4Groups[1]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  const left = parseSegmentList(doubleColonParts[0] ?? '');
  if (!left) return null;
  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }
  const right = parseSegmentList(doubleColonParts[1] ?? '');
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function groupsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4FromIpv6(groups: readonly number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // IPv4-mapped ::ffff:0:0/96
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return groupsToIpv4(g6, g7);
  }
  // IPv4-translated ::ffff:0:0:0/96 (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return groupsToIpv4(g6, g7);
  }
  // IPv4-compatible ::/96 (excluding ::1 loopback and :: unspecified)
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    g4 === 0 &&
    g5 === 0 &&
    (g6 !== 0 || g7 > 1)
  ) {
    return groupsToIpv4(g6, g7);
  }
  // NAT64 well-known prefix 64:ff9b::/96 (RFC 6052)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return groupsToIpv4(g6, g7);
  }
  // NAT64 local-use prefix 64:ff9b:1::/48 (RFC 8215)
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) {
    return groupsToIpv4(g6, g7);
  }
  // 6to4 prefix 2002::/16 (embeds IPv4 in groups 1..2)
  if (g0 === 0x2002) {
    return groupsToIpv4(g1, g2);
  }
  return null;
}

function isBlockedIpv4Host(ipv4: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(ipv4)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  return false;
}

function isBlockedMetadataOrLinkLocalHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (BLOCKED_METADATA_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpv4Host(host);
  }
  const ipv6Groups = expandIpv6Groups(host);
  if (ipv6Groups) {
    const allZero = ipv6Groups.every((g) => g === 0);
    if (allZero) return true;
    const g0 = ipv6Groups[0]!;
    // Link-local fe80::/10 and deprecated site-local fec0::/10
    if ((g0 & 0xffc0) === 0xfe80 || (g0 & 0xffc0) === 0xfec0) return true;
    // AWS IPv6 IMDS fd00:ec2::254
    if (
      g0 === 0xfd00 &&
      ipv6Groups[1] === 0x0ec2 &&
      ipv6Groups[2] === 0 &&
      ipv6Groups[3] === 0 &&
      ipv6Groups[4] === 0 &&
      ipv6Groups[5] === 0 &&
      ipv6Groups[6] === 0 &&
      ipv6Groups[7] === 0x0254
    ) {
      return true;
    }
    const embeddedIpv4 = extractEmbeddedIpv4FromIpv6(ipv6Groups);
    if (embeddedIpv4 && isBlockedIpv4Host(embeddedIpv4)) {
      return true;
    }
  }
  return false;
}

export type ProxyUrlValidationResult =
  | { ok: true; url: string }
  | { ok: false; status: 400 | 403; error: string };

export function validateAiProxyTargetUrl(rawUrl: unknown): ProxyUrlValidationResult {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  let parsed: URL;
  let pathname: string;
  try {
    parsed = new URL(rawUrl);
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (pathname === AI_PROXY_PATH || pathname === FILE_SUMMARY_PATH) {
    return { ok: false, status: 403, error: 'Target path is not allowed' };
  }
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    return { ok: false, status: 403, error: 'Target host is not allowed' };
  }
  return { ok: true, url: parsed.toString() };
}

export interface AiProxyTimeouts {
  headersTimeoutMs?: number;
  streamIdleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

const DEFAULT_AI_PROXY_TIMEOUTS = {
  headersTimeoutMs: 65_000,
  streamIdleTimeoutMs: 45_000,
  totalTimeoutMs: 180_000,
} as const;

class ProxyTimeoutError extends Error {
  constructor(message = 'Upstream request timed out') {
    super(message);
    this.name = 'ProxyTimeoutError';
  }
}

function raceProxyTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  if (timeoutMs <= 0) {
    onTimeout();
    void promise.catch(() => {});
    return Promise.reject(new ProxyTimeoutError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      void promise.catch(() => {});
      reject(new ProxyTimeoutError());
    }, timeoutMs);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function handleAiProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
  fetchImpl: typeof fetch = fetch,
  timeouts?: AiProxyTimeouts,
): void {
  if (req.url !== AI_PROXY_PATH || req.method !== 'POST') {
    next();
    return;
  }
  if (!isLocalAiRequest(req)) {
    res.statusCode = 403;
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('x-keyleaf-proxy', '1');
    res.end(JSON.stringify({ error: 'Cross-site proxy requests are not allowed' }));
    return;
  }
  const headersTimeoutMs = timeouts?.headersTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.headersTimeoutMs;
  const streamIdleTimeoutMs =
    timeouts?.streamIdleTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.streamIdleTimeoutMs;
  const totalTimeoutMs = timeouts?.totalTimeoutMs ?? DEFAULT_AI_PROXY_TIMEOUTS.totalTimeoutMs;

  const abortController = new AbortController();
  let requestEnded = false;
  let totalTimer: ReturnType<typeof setTimeout> | null = null;
  const clearTotalTimer = () => {
    if (totalTimer !== null) {
      clearTimeout(totalTimer);
      totalTimer = null;
    }
  };
  res.on?.('close', () => {
    clearTotalTimer();
    if (!res.writableEnded) abortController.abort();
  });
  req.on('close', () => {
    if (!res.writableEnded && (!requestEnded || !req.socket || req.socket.destroyed)) {
      clearTotalTimer();
      abortController.abort();
    }
  });

  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    requestEnded = true;
    void (async () => {
      const deadlineAt = Date.now() + totalTimeoutMs;
      let timedOut = false;
      totalTimer = setTimeout(() => {
        timedOut = true;
        abortController.abort();
      }, totalTimeoutMs);
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(raw) as {
          targetUrl?: string;
          headers?: Record<string, string>;
          body?: string;
        };
        const validation = validateAiProxyTargetUrl(parsed.targetUrl);
        if (!validation.ok) {
          res.statusCode = validation.status;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('x-keyleaf-proxy', '1');
          res.end(JSON.stringify({ error: validation.error }));
          return;
        }
        const upstreamHeaders = new Headers(parsed.headers ?? { 'Content-Type': 'application/json' });
        upstreamHeaders.set(PROXY_HOP_HEADER, '1');
        const upstream = await raceProxyTimeout(
          fetchImpl(validation.url, {
            method: 'POST',
            headers: upstreamHeaders,
            body: parsed.body ?? '{}',
            redirect: 'manual',
            signal: abortController.signal,
          }),
          Math.min(headersTimeoutMs, deadlineAt - Date.now()),
          () => {
            timedOut = true;
            abortController.abort();
          },
        );
        const contentType = upstream.headers.get('content-type') ?? 'application/json';
        const retryAfter = upstream.headers.get('retry-after');
        if (
          upstream.status >= 200 &&
          upstream.status < 300 &&
          /text\/event-stream/i.test(contentType) &&
          upstream.body
        ) {
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          if (retryAfter) {
            res.setHeader('Retry-After', retryAfter);
          }
          res.setHeader('x-keyleaf-proxy', '1');
          res.flushHeaders?.();

          if (typeof upstream.body.getReader === 'function') {
            const reader = upstream.body.getReader();
            let streamDone = false;
            try {
              while (!res.writableEnded) {
                const waitMs = Math.min(streamIdleTimeoutMs, deadlineAt - Date.now());
                const { value, done } = await raceProxyTimeout(reader.read(), waitMs, () => {
                  timedOut = true;
                  abortController.abort();
                });
                if (done) {
                  streamDone = true;
                  break;
                }
                if (value && !res.writableEnded) {
                  res.write(value);
                }
              }
            } catch {
              // Client disconnected, upstream SSE terminated mid-flight, or idle/total timeout fired
            } finally {
              if (!streamDone) {
                void reader.cancel().catch(() => {});
              }
              if (!res.writableEnded) res.end();
            }
            return;
          }

          let idleTimer: ReturnType<typeof setTimeout> | null = null;
          const armIdleTimer = () => {
            if (idleTimer !== null) clearTimeout(idleTimer);
            const waitMs = Math.max(1, Math.min(streamIdleTimeoutMs, deadlineAt - Date.now()));
            idleTimer = setTimeout(() => {
              timedOut = true;
              abortController.abort();
            }, waitMs);
          };
          try {
            armIdleTimer();
            for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
              if (res.writableEnded) break;
              armIdleTimer();
              res.write(chunk);
            }
          } catch {
            // Client disconnected or upstream SSE terminated mid-flight
          } finally {
            if (idleTimer !== null) clearTimeout(idleTimer);
            if (!res.writableEnded) res.end();
          }
          return;
        }
        const text = await raceProxyTimeout(
          upstream.text(),
          deadlineAt - Date.now(),
          () => {
            timedOut = true;
            abortController.abort();
          },
        );
        res.statusCode = upstream.status;
        res.setHeader('Content-Type', contentType);
        if (retryAfter) {
          res.setHeader('Retry-After', retryAfter);
        }
        res.setHeader('x-keyleaf-proxy', '1');
        res.end(text);
      } catch (err) {
        if (res.headersSent || res.writableEnded) {
          if (!res.writableEnded) res.end();
          return;
        }
        if (timedOut || err instanceof ProxyTimeoutError) {
          res.statusCode = 504;
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('x-keyleaf-proxy', '1');
          res.end(JSON.stringify({ error: 'Upstream request timed out' }));
          return;
        }
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('x-keyleaf-proxy', '1');
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Upstream unreachable',
          }),
        );
      } finally {
        clearTotalTimer();
      }
    })();
  });
}

export function isPreviewAiProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.E2E_ALLOW_LOCAL_AI_PROXY === '1';
}

export function pcAiProxyPlugin(env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'keyleaf-ai-proxy',
    configureServer(server) {
      server.middlewares.use((req, res, next) => handleAiProxyRequest(req, res, next));
    },
    configurePreviewServer(server) {
      if (!isPreviewAiProxyEnabled(env)) {
        return;
      }
      server.middlewares.use((req, res, next) => handleAiProxyRequest(req, res, next));
    },
  };
}

function fileSummaryPlugin(env: NodeJS.ProcessEnv): Plugin {
  const summarize = createFileSummaryMiddleware(env.GEMINI_API_KEY, fetch, {
    ffmpeg: env.KEYLEAF_FFMPEG_PATH,
    ffprobe: env.KEYLEAF_FFPROBE_PATH,
  });
  return {
    name: 'keyleaf-file-summary',
    configureServer(server) {
      server.middlewares.use(summarize);
    },
    configurePreviewServer(server) {
      if (!isPreviewAiProxyEnabled()) return;
      server.middlewares.use(summarize);
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, path.resolve(__dirname, '..'), ['GEMINI_', 'KEYLEAF_FF']);
  return {
    base: './',
    plugins: [
      react(),
      tailwindcss(),
      pcAiProxyPlugin(),
      fileSummaryPlugin(env),
      mirrorDistBundle(),
    ],
    server: {
      host: '127.0.0.1',
      port: 5173,
      strictPort: true,
    },
    preview: {
      host: '127.0.0.1',
      port: 4173,
      strictPort: true,
    },
    build: {
      outDir: androidWebAssetsDir,
      emptyOutDir: true,
      assetsDir: 'assets',
      target: 'es2022',
      sourcemap: false,
    },
  };
});
