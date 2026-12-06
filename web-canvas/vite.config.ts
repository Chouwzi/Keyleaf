import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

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

function extractMappedIpv4FromIpv6(host: string): string | null {
  if (!host.startsWith('::ffff:')) return null;
  const tail = host.slice(7);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) {
    return tail;
  }
  const hexMatch = tail.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (!hexMatch) return null;
  const hi = Number.parseInt(hexMatch[1]!, 16);
  const lo = Number.parseInt(hexMatch[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isBlockedIpv4Host(ipv4: string): boolean {
  if (BLOCKED_METADATA_HOSTS.has(ipv4)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  if (/^0\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(ipv4)) return true;
  return false;
}

function isBlockedMetadataOrLinkLocalHost(rawHostname: string): boolean {
  const host = rawHostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (host === '::' || /^0(?::0){1,7}$/.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return isBlockedIpv4Host(host);
  }
  const mappedIpv4 = extractMappedIpv4FromIpv6(host);
  if (mappedIpv4) {
    return isBlockedIpv4Host(mappedIpv4);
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
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, error: 'Invalid target URL' };
  }
  if (isBlockedMetadataOrLinkLocalHost(parsed.hostname)) {
    return { ok: false, status: 403, error: 'Target host is not allowed' };
  }
  return { ok: true, url: parsed.toString() };
}

export function handleAiProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  next: () => void,
  fetchImpl: typeof fetch = fetch,
): void {
  if (req.url !== '/__ai_proxy' || req.method !== 'POST') {
    next();
    return;
  }
  const abortController = new AbortController();
  let requestEnded = false;
  res.on?.('close', () => {
    if (!res.writableEnded) abortController.abort();
  });
  req.on('close', () => {
    if (!res.writableEnded && (!requestEnded || !req.socket || req.socket.destroyed)) {
      abortController.abort();
    }
  });

  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    requestEnded = true;
    void (async () => {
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
          res.setHeader('x-voicenote-proxy', '1');
          res.end(JSON.stringify({ error: validation.error }));
          return;
        }
        const upstream = await fetchImpl(validation.url, {
          method: 'POST',
          headers: parsed.headers ?? { 'Content-Type': 'application/json' },
          body: parsed.body ?? '{}',
          redirect: 'manual',
          signal: abortController.signal,
        });
        const contentType = upstream.headers.get('content-type') ?? 'application/json';
        if (/text\/event-stream/i.test(contentType) && upstream.body) {
          res.statusCode = upstream.status;
          res.setHeader('Content-Type', contentType);
          res.setHeader('Cache-Control', 'no-cache, no-transform');
          res.setHeader('Connection', 'keep-alive');
          res.setHeader('X-Accel-Buffering', 'no');
          res.setHeader('x-voicenote-proxy', '1');
          res.flushHeaders?.();
          try {
            for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
              if (res.writableEnded) break;
              res.write(chunk);
            }
          } catch {
            // Client disconnected or upstream SSE terminated mid-flight
          } finally {
            if (!res.writableEnded) res.end();
          }
          return;
        }
        const text = await upstream.text();
        res.statusCode = upstream.status;
        res.setHeader('Content-Type', contentType);
        res.setHeader('x-voicenote-proxy', '1');
        res.end(text);
      } catch (err) {
        if (res.headersSent || res.writableEnded) {
          if (!res.writableEnded) res.end();
          return;
        }
        res.statusCode = 502;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('x-voicenote-proxy', '1');
        res.end(
          JSON.stringify({
            error: err instanceof Error ? err.message : 'Upstream unreachable',
          }),
        );
      }
    })();
  });
}

export function isPreviewAiProxyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.E2E_ALLOW_LOCAL_AI_PROXY === '1';
}

export function pcAiProxyPlugin(env: NodeJS.ProcessEnv = process.env): Plugin {
  return {
    name: 'voicenote-pc-ai-proxy',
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

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), pcAiProxyPlugin(), mirrorDistBundle()],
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
});
