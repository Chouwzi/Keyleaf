#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function run(cmd, args) {
  const res = spawnSync(cmd, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error || res.status !== 0) {
    return null;
  }
  return (res.stdout || res.stderr || '').trim();
}

function main() {
  console.log('=== VoiceNote Developer & Agent-First Bootstrap ===\n');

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

  // 2. Toolchain check (cross-platform, zero hardcoded workstation paths)
  const checks = [
    { name: 'git', cmd: 'git', args: ['--version'], required: true },
    { name: 'node', cmd: 'node', args: ['--version'], required: true },
    { name: 'bun', cmd: 'bun', args: ['--version'], required: true },
    { name: 'gh', cmd: 'gh', args: ['--version'], required: false },
    { name: 'java', cmd: 'java', args: ['-version'], required: false },
    { name: 'ffmpeg', cmd: 'ffmpeg', args: ['-version'], required: false },
  ];

  console.log('\n=== Toolchain Readiness ===');
  for (const c of checks) {
    const out = run(c.cmd, c.args);
    const firstLine = out ? out.split(/\r?\n/)[0] : null;
    if (firstLine) {
      console.log(`[OK]   ${c.name.padEnd(6)} ${firstLine}`);
    } else if (c.required) {
      console.error(`[MISS] ${c.name.padEnd(6)} REQUIRED for VoiceNote development`);
    } else {
      console.log(`[OPT]  ${c.name.padEnd(6)} not detected (only needed for PR CLI / Android builds)`);
    }
  }

  const opusDir = process.env.OPUS_SOURCE_DIR || '';
  if (opusDir && fs.existsSync(path.join(opusDir, 'CMakeLists.txt'))) {
    console.log(`[OK]   OPUS_SOURCE_DIR=${opusDir}`);
  } else {
    console.log('[OPT]  OPUS_SOURCE_DIR not set (needed only when compiling Android :audio-capture native APK)');
  }

  // 3. Branch reminder
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD']);
  console.log(`\nCurrent branch: ${branch ?? 'unknown'}`);
  if (branch === 'main' || branch === 'develop') {
    console.log('Tip: Before starting work, branch off origin/develop:');
    console.log('  git fetch origin && git checkout -b feature/<task-slug> origin/develop');
  }
  console.log('\nRun `node scripts/verify.mjs --harness` anytime to validate the repo harness.');
}

main();
