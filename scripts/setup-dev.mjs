#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function run(cmd, args) {
  const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(cmd);
  const execCmd = isWinBatch ? 'cmd.exe' : cmd;
  const execArgs = isWinBatch ? ['/c', cmd, ...args] : args;
  const res = spawnSync(execCmd, execArgs, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return null;
  }
  return (res.stdout || res.stderr || '').trim();
}

function runBunVersion() {
  const candidates =
    process.platform === 'win32'
      ? ['bun', 'bun.cmd', path.join(os.homedir(), '.bun', 'bin', 'bun.exe')]
      : ['bun'];
  for (const cmd of candidates) {
    const out = run(cmd, ['--version']);
    if (out) return out;
  }
  return null;
}

function defaultPlaywrightCacheDir() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
    return process.env.PLAYWRIGHT_BROWSERS_PATH;
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'ms-playwright');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  }
  return path.join(os.homedir(), '.cache', 'ms-playwright');
}

function inspectPlaywrightCache() {
  const cacheDir = defaultPlaywrightCacheDir();
  if (!cacheDir || !fs.existsSync(cacheDir)) {
    return { exists: false, cacheDir, browsers: [] };
  }
  try {
    const entries = fs.readdirSync(cacheDir);
    const browsers = [];
    if (entries.some((e) => /^chromium/i.test(e))) browsers.push('chromium');
    if (entries.some((e) => /^webkit/i.test(e))) browsers.push('webkit');
    if (entries.some((e) => /^firefox/i.test(e))) browsers.push('firefox');
    return { exists: true, cacheDir, browsers };
  } catch {
    return { exists: false, cacheDir, browsers: [] };
  }
}

function inspectJavaReadiness() {
  const javaHome = (process.env.JAVA_HOME || '').trim();
  const out = run('java', ['-version']);
  if (!out) {
    return { status: 'OPT', detail: 'not detected (only needed for Android Gradle builds)' };
  }
  const firstLine = out.split(/\r?\n/)[0];
  const isGraal = /libericanik|graalvm/i.test(`${javaHome}\n${out}`);
  const verMatch = out.match(/version "(\d+)/);
  const major = verMatch ? Number.parseInt(verMatch[1], 10) : null;

  if (isGraal) {
    return {
      status: 'WARN',
      detail: `${firstLine} — GraalVM/LibericaNIK breaks AGP JdkImageTransform; use HotSpot Temurin JDK 21/23 (or source scripts/env-setup.ps1)`,
    };
  }
  if (major !== null && major < 21) {
    return {
      status: 'WARN',
      detail: `${firstLine} — Android requires non-GraalVM HotSpot JDK >= 21`,
    };
  }
  return {
    status: 'OK',
    detail: `${firstLine}${major ? ` (HotSpot JDK ${major})` : ''}${javaHome ? ` [JAVA_HOME=${javaHome}]` : ''}`,
  };
}

function inspectAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.platform === 'win32' ? 'D:\\Dev\\Android\\Sdk' : null,
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk')
      : null,
    process.platform !== 'win32' ? path.join(os.homedir(), 'Android', 'Sdk') : null,
  ].filter(Boolean);

  const sdkRoot = candidates.find((p) => fs.existsSync(p)) || null;
  if (!sdkRoot) {
    return { found: false, sdkRoot: null, hasNdk: false, hasCmake: false };
  }
  const hasNdk = fs.existsSync(path.join(sdkRoot, 'ndk', '27.0.12077973'));
  const hasCmake = fs.existsSync(path.join(sdkRoot, 'cmake', '3.22.1'));
  return { found: true, sdkRoot, hasNdk, hasCmake };
}

function main() {
  console.log('=== Keyleaf Developer & Agent-First Bootstrap ===\n');

  // 1. Activate shared .githooks/ and safe Gitflow defaults
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: REPO_ROOT, stdio: 'inherit' });
  execFileSync('git', ['config', 'fetch.prune', 'true'], { cwd: REPO_ROOT, stdio: 'inherit' });
  execFileSync('git', ['config', 'pull.rebase', 'true'], { cwd: REPO_ROOT, stdio: 'inherit' });

  if (process.platform !== 'win32') {
    const hooksDir = path.join(REPO_ROOT, '.githooks');
    if (fs.existsSync(hooksDir)) {
      for (const name of fs.readdirSync(hooksDir)) {
        fs.chmodSync(path.join(hooksDir, name), 0o755);
      }
    }
  }

  console.log('[OK] Configured git core.hooksPath=.githooks, fetch.prune=true, pull.rebase=true');

  // 2. Toolchain readiness (cross-platform, zero hardcoded failures)
  const checks = [
    { name: 'git', fn: () => run('git', ['--version']), required: true },
    { name: 'node', fn: () => run('node', ['--version']), required: true },
    { name: 'bun', fn: () => runBunVersion(), required: true },
    { name: 'gh', fn: () => run('gh', ['--version']), required: false },
    { name: 'ffmpeg', fn: () => run('ffmpeg', ['-version']), required: false },
  ];

  console.log('\n=== Toolchain Readiness ===');
  for (const c of checks) {
    const out = c.fn();
    const firstLine = out ? out.split(/\r?\n/)[0] : null;
    if (firstLine) {
      console.log(`[OK]   ${c.name.padEnd(10)} ${firstLine}`);
    } else if (c.required) {
      console.error(`[MISS] ${c.name.padEnd(10)} REQUIRED for Keyleaf development`);
    } else {
      console.log(`[OPT]  ${c.name.padEnd(10)} not detected (needed for PR CLI / E2E audio fixtures)`);
    }
  }

  const javaInfo = inspectJavaReadiness();
  console.log(`[${javaInfo.status.padEnd(4)}] ${'java'.padEnd(10)} ${javaInfo.detail}`);

  // 3. Workspace dependencies & Playwright browser cache
  console.log('\n=== Workspace Dependencies & Test Runtimes ===');
  for (const pkgDir of ['web-canvas', 'tests/e2e']) {
    const nmPath = path.join(REPO_ROOT, pkgDir, 'node_modules');
    if (fs.existsSync(nmPath)) {
      console.log(`[OK]   ${pkgDir}/node_modules present`);
    } else {
      console.log(`[WARN] ${pkgDir}/node_modules missing — run: bun install --cwd ${pkgDir}`);
    }
  }

  const pw = inspectPlaywrightCache();
  if (pw.exists && pw.browsers.length > 0) {
    console.log(`[OK]   Playwright cache (${pw.cacheDir}): ${pw.browsers.join(', ')}`);
  } else {
    console.log(
      `[OPT]  Playwright browsers not detected in ${pw.cacheDir} (run: bunx --cwd web-canvas playwright install chromium webkit)`,
    );
  }

  // 4. Android native SDK / NDK / CMake / Opus readiness
  console.log('\n=== Android & Native Build Readiness (Optional for Web-Only Work) ===');
  const sdk = inspectAndroidSdk();
  if (sdk.found) {
    const envNote = process.env.ANDROID_HOME ? '' : ' (set ANDROID_HOME or source scripts/env-setup.ps1)';
    console.log(`[OK]   ANDROID_HOME=${sdk.sdkRoot}${envNote}`);
    console.log(`[${sdk.hasNdk ? 'OK  ' : 'OPT '}] NDK 27.0.12077973 ${sdk.hasNdk ? 'installed' : 'missing'}`);
    console.log(`[${sdk.hasCmake ? 'OK  ' : 'OPT '}] CMake 3.22.1 ${sdk.hasCmake ? 'installed' : 'missing'}`);
  } else {
    console.log('[OPT]  ANDROID_HOME not detected (needed only for Android Gradle/APK builds)');
  }

  const opusDir = (process.env.OPUS_SOURCE_DIR || '').trim();
  const vendoredOpus = path.join(
    REPO_ROOT,
    'android-app',
    'audio-capture',
    'src',
    'main',
    'cpp',
    'third_party',
    'opus',
  );
  if (opusDir && fs.existsSync(path.join(opusDir, 'CMakeLists.txt'))) {
    console.log(`[OK]   OPUS_SOURCE_DIR=${opusDir}`);
  } else if (fs.existsSync(path.join(vendoredOpus, 'CMakeLists.txt'))) {
    console.log(`[OK]   Vendored Opus source detected at ${vendoredOpus}`);
  } else {
    console.log('[OPT]  OPUS_SOURCE_DIR not set (needed for offline Android :audio-capture native builds)');
  }

  // 5. Branch reminder
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  console.log(`\nCurrent branch: ${branch ?? 'unknown'}`);
  if (branch === 'main' || branch === 'develop') {
    console.log('Tip: Before starting work, branch off origin/develop:');
    console.log('  git fetch origin && git checkout -b feature/<task-slug> origin/develop');
  }
  console.log('\nRun `node scripts/verify.mjs --harness` anytime to validate the Keyleaf repo harness.');
}

main();
