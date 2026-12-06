#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SEMVER_REGEX, VERSION_FILES } from './hooks/gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const rawVersion = args.find((a) => !a.startsWith('--'));

  if (!rawVersion) {
    console.error('Usage: node scripts/bump-version.mjs <X.Y.Z> [--dry-run]');
    process.exit(2);
  }

  const nextVersion = rawVersion.replace(/^v/, '').trim();
  if (!SEMVER_REGEX.test(nextVersion)) {
    console.error(`[FAIL] Invalid SemVer "${rawVersion}". Expected format: X.Y.Z (e.g. 1.6.0).`);
    process.exit(2);
  }

  for (const spec of VERSION_FILES) {
    const abs = path.join(REPO_ROOT, spec.path);
    if (!fs.existsSync(abs)) {
      console.error(`[FAIL] Missing version file: ${spec.path}`);
      process.exit(1);
    }

    const original = fs.readFileSync(abs, 'utf8');
    let updated = original;
    let summary = '';

    if (spec.type === 'json') {
      const parsed = JSON.parse(original);
      const prev = parsed[spec.field];
      const eol = original.includes('\r\n') ? '\r\n' : '\n';
      const replaced = original.replace(
        new RegExp(`("${spec.field}"\\s*:\\s*")([^"]+)(")`),
        `$1${nextVersion}$3`,
      );
      if (replaced === original && prev !== nextVersion) {
        console.error(`[FAIL] Could not update ${spec.field} in ${spec.path}`);
        process.exit(1);
      }
      updated = replaced.endsWith(eol) ? replaced : replaced + eol;
      summary = `${spec.path}: ${prev} -> ${nextVersion}`;
    } else {
      const nameMatch = original.match(/versionName\s*=\s*"([^"]+)"/);
      const codeMatch = original.match(/versionCode\s*=\s*(\d+)/);
      if (!nameMatch || !codeMatch) {
        console.error(`[FAIL] Could not find versionName/versionCode in ${spec.path}`);
        process.exit(1);
      }
      const prevName = nameMatch[1];
      const prevCode = Number.parseInt(codeMatch[1], 10);
      const nextCode = prevName === nextVersion ? prevCode : prevCode + 1;
      updated = original
        .replace(/versionName\s*=\s*"[^"]+"/, `versionName = "${nextVersion}"`)
        .replace(/versionCode\s*=\s*\d+/, `versionCode = ${nextCode}`);
      summary = `${spec.path}: ${prevName} (code ${prevCode}) -> ${nextVersion} (code ${nextCode})`;
    }

    if (!dryRun) {
      fs.writeFileSync(abs, updated, 'utf8');
    }
    console.log(`${dryRun ? '[DRY-RUN]' : '[UPDATED]'} ${summary}`);
  }

  console.log(`\nNext step: node scripts/verify.mjs --release v${nextVersion}`);
}

main();
