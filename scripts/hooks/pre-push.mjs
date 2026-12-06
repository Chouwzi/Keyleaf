#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function main() {
  const allowDirectPush = process.env.ALLOW_DIRECT_PUSH === '1';
  const stdin = readStdin().trim();

  if (stdin && !allowDirectPush) {
    for (const line of stdin.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [, , remoteRef] = parts;
      if (remoteRef === 'refs/heads/main' || remoteRef === 'refs/heads/develop') {
        console.error(`[pre-push] BLOCKED: Direct push to '${remoteRef}' violates Gitflow.`);
        console.error('Push your feature/fix/release/hotfix branch and open a Pull Request instead.');
        console.error('(Repo admins performing an intentional sync may set ALLOW_DIRECT_PUSH=1.)');
        process.exit(1);
      }
    }
  }

  if (process.env.SKIP_PREPUSH_TESTS === '1') {
    process.exit(0);
  }

  const verifyArgs =
    process.env.PREPUSH_FULL === '1'
      ? [path.join(REPO_ROOT, 'scripts', 'verify.mjs')]
      : [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--harness'];

  const verify = spawnSync(process.execPath, verifyArgs, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (verify.status !== 0) {
    console.error('[pre-push] BLOCKED: Pre-push verification failed.');
    process.exit(verify.status ?? 1);
  }
}

main();
