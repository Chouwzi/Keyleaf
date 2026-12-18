#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_GITFLOW_BRANCH_REGEX,
  CONFLICT_MARKER_REGEX,
  FORBIDDEN_COMMITTED_FILE_PATTERNS,
  MAX_STAGED_FILE_BYTES,
  PROTECTED_BRANCHES,
  SECRET_PATTERNS,
} from './gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

const SKIP_SECRET_PREFIXES = ['scripts/hooks/', 'scripts/verify.mjs', '.agents/hooks/', 'tests/e2e/fixtures/'];

function runGit(args, repoRoot = REPO_ROOT) {
  return execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function isMergeInProgress(repoRoot = REPO_ROOT) {
  try {
    const gitDir = runGit(['rev-parse', '--git-dir'], repoRoot);
    return fs.existsSync(path.resolve(repoRoot, gitDir, 'MERGE_HEAD'));
  } catch {
    return false;
  }
}

export function getStagedBlobSize(rel, repoRoot = REPO_ROOT) {
  try {
    const raw = execFileSync('git', ['cat-file', '-s', `:${rel}`], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const size = Number.parseInt(raw, 10);
    return Number.isFinite(size) ? size : null;
  } catch {
    return null;
  }
}

export function inspectStagedEntry({ rel, sizeBytes, content = null }) {
  const errors = [];

  for (const pat of FORBIDDEN_COMMITTED_FILE_PATTERNS) {
    if (pat.test(rel)) {
      errors.push(`Forbidden sensitive file staged: ${rel}`);
    }
  }

  if (typeof sizeBytes === 'number' && sizeBytes > MAX_STAGED_FILE_BYTES) {
    errors.push(
      `Oversized staged blob (${(sizeBytes / (1024 * 1024)).toFixed(2)} MB > 5 MB): ${rel}`,
    );
    return errors;
  }

  if (typeof content !== 'string' || content.includes('\u0000')) {
    return errors;
  }

  if (CONFLICT_MARKER_REGEX.test(content)) {
    errors.push(`Unresolved merge conflict marker in staged file: ${rel}`);
  }

  if (!SKIP_SECRET_PREFIXES.some((prefix) => rel.startsWith(prefix))) {
    for (const secret of SECRET_PATTERNS) {
      if (secret.regex.test(content)) {
        errors.push(`Potential secret (${secret.name}) found in staged file: ${rel}`);
      }
    }
  }

  return errors;
}

function main() {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const allowDirect = process.env.ALLOW_DIRECT_COMMIT === '1' || isMergeInProgress();

  // 1. Block direct commits on protected Gitflow branches
  if (PROTECTED_BRANCHES.has(branch) && !allowDirect) {
    console.error(`[pre-commit] BLOCKED: Direct commits to '${branch}' violate Gitflow.`);
    console.error('Create a feature/fix branch from origin/develop first:');
    console.error('  git checkout -b feature/<task-slug> origin/develop');
    process.exit(1);
  }

  // 2. Enforce Gitflow branch naming
  if (branch && branch !== 'HEAD' && !ALLOWED_GITFLOW_BRANCH_REGEX.test(branch)) {
    console.error(`[pre-commit] BLOCKED: Branch name '${branch}' does not match Gitflow conventions.`);
    console.error(
      'Use one of: feature/<slug>, fix/<slug>, bugfix/<slug>, chore/<slug>, docs/<slug>, refactor/<slug>, test/<slug>, release/vX.Y.Z, hotfix/<slug>.',
    );
    process.exit(1);
  }

  // 3. Inspect staged files for forbidden artifacts, staged blob size, conflict markers, and secrets
  const stagedRaw = runGit(['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
  const stagedFiles = stagedRaw ? stagedRaw.split(/\r?\n/).filter(Boolean) : [];
  const errors = [];

  for (const rel of stagedFiles) {
    const sizeBytes = getStagedBlobSize(rel, REPO_ROOT);
    let content = null;

    if (sizeBytes === null || sizeBytes <= MAX_STAGED_FILE_BYTES) {
      try {
        content = execFileSync('git', ['show', `:${rel}`], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
          maxBuffer: 10 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch {
        content = null;
      }
    }

    errors.push(...inspectStagedEntry({ rel, sizeBytes, content }));
  }

  if (errors.length > 0) {
    console.error('[pre-commit] BLOCKED due to hygiene/security failures:');
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  // 4. Fast architectural & agent-doc harness check (<1s)
  const verify = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--harness'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (verify.status !== 0) {
    console.error('[pre-commit] BLOCKED: Harness audit failed. Fix issues above before committing.');
    process.exit(verify.status ?? 1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
