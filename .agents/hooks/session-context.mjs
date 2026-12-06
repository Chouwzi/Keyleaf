#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_ROOT = path.resolve(__dirname, '../..');

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function runGit(args, cwd) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function main() {
  const payload = readPayload();
  const cwd =
    (typeof payload.cwd === 'string' && fs.existsSync(payload.cwd) && payload.cwd) ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    FALLBACK_ROOT;

  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], cwd) || 'unknown';
  const porcelain = runGit(['status', '--porcelain'], cwd);
  const dirtyCount = porcelain ? porcelain.split(/\r?\n/).filter(Boolean).length : 0;

  let syncInfo = 'origin/develop unavailable';
  const lr = runGit(['rev-list', '--left-right', '--count', 'origin/develop...HEAD'], cwd);
  if (lr) {
    const [behind, ahead] = lr.split(/\s+/);
    syncInfo = `ahead ${ahead ?? 0}, behind ${behind ?? 0} vs origin/develop`;
  }

  const warning =
    branch === 'main' || branch === 'develop'
      ? `WARNING: You are on protected branch '${branch}'. Create a Gitflow branch (e.g. 'git checkout -b feature/<slug> origin/develop') BEFORE editing files or committing.`
      : `Branch '${branch}' active. Remember to read AGENTS.md + scoped surface AGENTS.md, keep PRs focused, and run 'node scripts/verify.mjs' before claiming completion.`;

  const message = `[VoiceNote Harness] branch=${branch} | dirtyFiles=${dirtyCount} | ${syncInfo}\n${warning}`;

  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    }),
  );
}

main();
