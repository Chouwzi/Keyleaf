import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { handleDebugLogRequest, serverLog } from './vite-debug-log';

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
  // Node >= 16 emits req 'close' once the body is fully read, so only treat it as a
  // client disconnect while the body is incomplete; afterwards watch the response.
  req.on('close', () => {
    if (!req.complete && !res.writableEnded) abortController.abort();
  });
  res.on?.('close', () => {
    if (!res.writableEnded) abortController.abort();
  });

  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk));
  req.on('end', () => {
    void (async () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(raw) as {
          targetUrl?: string;
          headers?: Record<string, string>;
          body?: string;
          bodyBase64?: string;
        };
        if (!parsed.targetUrl || !/^https?:\/\//i.test(parsed.targetUrl)) {
          res.statusCode = 400;
          res.setHeader('x-voicenote-proxy', '1');
          res.end(JSON.stringify({ error: 'Invalid target URL' }));
          return;
        }
        const upstream = await fetchImpl(parsed.targetUrl, {
          method: 'POST',
          headers: parsed.headers ?? { 'Content-Type': 'application/json' },
          body: parsed.bodyBase64 ? Buffer.from(parsed.bodyBase64, 'base64') : (parsed.body ?? '{}'),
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
        serverLog('ai_proxy.error', err);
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

function pcAiProxyPlugin(): Plugin {
  return {
    name: 'voicenote-pc-ai-proxy',
    configureServer(server) {
      server.middlewares.use(handleDebugLogRequest);
      server.middlewares.use((req, res, next) => handleAiProxyRequest(req, res, next));
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleDebugLogRequest);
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
