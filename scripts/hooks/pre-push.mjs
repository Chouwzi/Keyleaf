#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED_GITFLOW_BRANCH_REGEX, PROTECTED_BRANCHES } from './gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const ZERO_OID_REGEX = /^0{40,64}$/;

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

export function validatePushRefs(stdinText, { allowDirectPush = false } = {}) {
  const errors = [];
  const trimmed = (stdinText ?? '').trim();
  if (!trimmed) return errors;

  for (const line of trimmed.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const [localRef, localOid, remoteRef] = parts;
    if (!remoteRef.startsWith('refs/heads/')) continue;

    const branchName = remoteRef.slice('refs/heads/'.length);
    const isDelete = localRef === '(delete)' || ZERO_OID_REGEX.test(localOid);

    if (PROTECTED_BRANCHES.has(branchName)) {
      if (isDelete) {
        errors.push(`Deleting protected remote branch '${remoteRef}' is forbidden.`);
        continue;
      }
      if (!allowDirectPush) {
        errors.push(
          `Direct push to '${remoteRef}' violates Gitflow. Push a feature/fix/release/hotfix branch and open a Pull Request instead. (Repo admins performing an intentional sync may set ALLOW_DIRECT_PUSH=1.)`,
        );
        continue;
      }
    }

    if (!isDelete && !ALLOWED_GITFLOW_BRANCH_REGEX.test(branchName)) {
      errors.push(
        `Remote branch '${branchName}' violates Gitflow naming. Expected feature/*, fix/*, bugfix/*, chore/*, docs/*, refactor/*, test/*, release/*, hotfix/*, or backmerge/*.`,
      );
    }
  }

  return errors;
}

function main() {
  const allowDirectPush = process.env.ALLOW_DIRECT_PUSH === '1';
  const stdin = readStdin();
  const errors = validatePushRefs(stdin, { allowDirectPush });

  if (errors.length > 0) {
    for (const err of errors) {
      console.error(`[pre-push] BLOCKED: ${err}`);
    }
    process.exit(1);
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

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
