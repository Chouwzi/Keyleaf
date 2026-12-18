#!/usr/bin/env node
/**
 * Assembles Keyleaf's unified single-Worker Cloudflare Static Assets directory (`dist-site/`):
 *   - `/`       <- `landing-page/` (static HTML/CSS/JS, 404.html, SEO assets, path-scoped `_headers`)
 *   - `/app/`   <- `web-canvas/dist/` (Web Canvas PWA built with `base: './'`)
 *   - `/admin/` <- `admin-portal/dist/` (Admin Portal built with `base: '/admin/'`)
 *
 * Zero external dependencies — pure Node/Bun ESM.
 * Usage:
 *   node scripts/assemble-site.mjs
 *   node scripts/assemble-site.mjs --allow-missing-landing   # optional fallback during partial builds
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const LANDING_DIR = path.join(REPO_ROOT, 'landing-page');
const WEB_CANVAS_DIST = path.join(REPO_ROOT, 'web-canvas', 'dist');
const ADMIN_PORTAL_DIST = path.join(REPO_ROOT, 'admin-portal', 'dist');
const OUT_DIR = path.join(REPO_ROOT, 'dist-site');

const DEFAULT_HEADERS = `/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self' https:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'

/app/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(self), display-capture=(self), geolocation=(), payment=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob: data:; worker-src 'self' blob:; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'

/app/sw.js
  Cache-Control: no-cache, no-store, must-revalidate

/app/manifest.webmanifest
  Content-Type: application/manifest+json; charset=utf-8
  Cache-Control: public, max-age=3600

/app/assets/*
  Cache-Control: public, max-age=31536000, immutable

/app/icons/*
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/app/screenshots/*
  Cache-Control: public, max-age=86400, stale-while-revalidate=604800

/admin/*
  Strict-Transport-Security: max-age=31536000; includeSubDomains
  X-Frame-Options: DENY
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self' https: http://127.0.0.1:* http://localhost:*; frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'
`;

function assertDirExists(dirPath, label, hint) {
  if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
    throw new Error(`Missing ${label} directory at ${dirPath}. ${hint}`);
  }
}

function copyDirClean(srcDir, destDir, options = {}) {
  const exclude = new Set(options.exclude ?? []);
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (exclude.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirClean(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function countFiles(dirPath) {
  let count = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) count += countFiles(full);
    else if (entry.isFile()) count += 1;
  }
  return count;
}

function main() {
  const args = new Set(process.argv.slice(2));
  const allowMissingLanding = args.has('--allow-missing-landing');

  if (!allowMissingLanding) {
    assertDirExists(LANDING_DIR, 'landing-page', 'Ensure landing-page/ exists before assembling.');
  }
  assertDirExists(
    WEB_CANVAS_DIST,
    'web-canvas/dist',
    'Build it first with: cd web-canvas && bun run build',
  );
  assertDirExists(
    ADMIN_PORTAL_DIST,
    'admin-portal/dist',
    'Build it first with: cd admin-portal && bun run build',
  );

  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 1. Root landing page (`/`)
  if (fs.existsSync(LANDING_DIR)) {
    copyDirClean(LANDING_DIR, OUT_DIR);
  }

  // 2. Web Canvas PWA (`/app/`) — skip nested `_headers` so root path-scoped `_headers` is authoritative.
  copyDirClean(WEB_CANVAS_DIST, path.join(OUT_DIR, 'app'), { exclude: ['_headers'] });

  // 3. Admin Portal (`/admin/`) — skip nested `_headers` so root path-scoped `_headers` is authoritative.
  copyDirClean(ADMIN_PORTAL_DIST, path.join(OUT_DIR, 'admin'), { exclude: ['_headers'] });

  // 4. Ensure root path-scoped `_headers` exists and covers `/app/*`, `/admin/*`, and `/*`.
  const headersPath = path.join(OUT_DIR, '_headers');
  if (!fs.existsSync(headersPath)) {
    fs.writeFileSync(headersPath, DEFAULT_HEADERS, 'utf8');
  }

  const totalFiles = countFiles(OUT_DIR);
  console.log(
    `[assemble-site] Assembled dist-site/ (${totalFiles} files): / (landing), /app/ (web-canvas), /admin/ (admin-portal).`,
  );
}

main();
