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

function handleAiProxyRequest(req: IncomingMessage, res: ServerResponse, next: () => void): void {
  if (req.url !== '/__ai_proxy' || req.method !== 'POST') {
    next();
    return;
  }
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
        };
        if (!parsed.targetUrl || !/^https?:\/\//i.test(parsed.targetUrl)) {
          res.statusCode = 400;
          res.setHeader('x-voicenote-proxy', '1');
          res.end(JSON.stringify({ error: 'Invalid target URL' }));
          return;
        }
        const upstream = await fetch(parsed.targetUrl, {
          method: 'POST',
          headers: parsed.headers ?? { 'Content-Type': 'application/json' },
          body: parsed.body ?? '{}',
        });
        const text = await upstream.text();
        res.statusCode = upstream.status;
        res.setHeader('Content-Type', upstream.headers.get('content-type') ?? 'application/json');
        res.setHeader('x-voicenote-proxy', '1');
        res.end(text);
      } catch (err) {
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
      server.middlewares.use(handleAiProxyRequest);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handleAiProxyRequest);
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
