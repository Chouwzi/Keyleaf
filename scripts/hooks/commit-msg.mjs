#!/usr/bin/env node
import fs from 'node:fs';
import { ALLOWED_AUTO_COMMIT_REGEX, CONVENTIONAL_COMMIT_REGEX } from './gitflow-rules.mjs';

function main() {
  const msgPath = process.argv[2];
  if (!msgPath || !fs.existsSync(msgPath)) {
    process.exit(0);
  }

  const raw = fs.readFileSync(msgPath, 'utf8');
  const firstLine = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0 && !l.startsWith('#'));

  if (!firstLine) {
    console.error('[commit-msg] BLOCKED: Empty commit message.');
    process.exit(1);
  }

  if (ALLOWED_AUTO_COMMIT_REGEX.test(firstLine) || CONVENTIONAL_COMMIT_REGEX.test(firstLine)) {
    process.exit(0);
  }

  console.error(`[commit-msg] BLOCKED: Commit subject does not follow Conventional Commits:`);
  console.error(`  "${firstLine}"`);
  console.error('Expected: <type>(<optional-scope>): <summary>');
  console.error('Types:    feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert');
  console.error('Example:  feat(editor): add table export action');
  process.exit(1);
}

main();
