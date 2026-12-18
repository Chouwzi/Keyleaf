#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEMVER_REGEX, VERSION_FILES, updateVersionInContent } from './hooks/gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

export function bumpVersionContent(content, spec, nextVersion) {
  return updateVersionInContent(content, spec, nextVersion);
}

export function bumpVersionFiles(rawVersion, options = {}) {
  const {
    dryRun = false,
    repoRoot = REPO_ROOT,
    versionFiles = VERSION_FILES,
    log = console.log,
  } = options;

  const nextVersion = rawVersion.replace(/^v/, '').trim();
  if (!SEMVER_REGEX.test(nextVersion)) {
    throw new Error(`Invalid SemVer "${rawVersion}". Expected format: X.Y.Z (e.g. 1.6.0).`);
  }

  const summaries = [];
  for (const spec of versionFiles) {
    const abs = path.join(repoRoot, spec.path);
    if (!fs.existsSync(abs)) {
      throw new Error(`Missing version file: ${spec.path}`);
    }

    const original = fs.readFileSync(abs, 'utf8');
    const { updated, summary } = bumpVersionContent(original, spec, nextVersion);

    if (!dryRun) {
      fs.writeFileSync(abs, updated, 'utf8');
    }
    summaries.push(summary);
    log(`${dryRun ? '[DRY-RUN]' : '[UPDATED]'} ${summary}`);
  }

  return { nextVersion, summaries };
}

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const rawVersion = args.find((a) => !a.startsWith('--'));

  if (!rawVersion) {
    console.error('Usage: node scripts/bump-version.mjs <X.Y.Z> [--dry-run]');
    process.exit(2);
  }

  try {
    const { nextVersion } = bumpVersionFiles(rawVersion, { dryRun });
    console.log(`\nNext step: node scripts/verify.mjs --release v${nextVersion}`);
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(err.message.startsWith('Invalid SemVer') ? 2 : 1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
