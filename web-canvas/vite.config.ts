import fs from 'node:fs';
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

export default defineConfig({
  base: './',
  plugins: [react(), tailwindcss(), mirrorDistBundle()],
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
