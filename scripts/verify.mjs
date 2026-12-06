#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_GITFLOW_BRANCH_REGEX,
  CONFLICT_MARKER_REGEX,
  FORBIDDEN_COMMITTED_FILE_PATTERNS,
  MAX_ROOT_AGENTS_BYTES,
  MAX_ROOT_AGENTS_LINES,
  SECRET_PATTERNS,
  SEMVER_REGEX,
  VERSION_FILES,
} from './hooks/gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const REQUIRED_AGENT_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md',
  '.cursor/rules/00-voicenote-agents.mdc',
  'web-canvas/AGENTS.md',
  'android-app/AGENTS.md',
  'chrome-extension/AGENTS.md',
  'tests/e2e/AGENTS.md',
  '.agents/hooks.json',
];

const AGENT_DOCS_TO_LINT = [
  'AGENTS.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md',
  '.cursor/rules/00-voicenote-agents.mdc',
  'web-canvas/AGENTS.md',
  'android-app/AGENTS.md',
  'chrome-extension/AGENTS.md',
  'tests/e2e/AGENTS.md',
  '.agents/skills/gitflow-team-workflow/SKILL.md',
  '.agents/skills/voicenote-verify-harness/SKILL.md',
  '.agents/skills/vibe-safe-collaboration/SKILL.md',
];

// Paths that are gitignored build artifacts referenced in docs
const KNOWN_GENERATED_PATHS = new Set([
  'web-canvas/dist/',
  'web-canvas/dist',
  'android-app/app/src/main/assets/web/',
  'android-app/app/src/main/assets/web',
  'android-app/audio-capture/src/main/cpp/third_party/opus',
]);

const SKIP_SECRET_SCAN_PREFIXES = [
  'scripts/hooks/',
  'scripts/verify.mjs',
  '.agents/hooks/',
  'tests/e2e/fixtures/',
];

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.jar',
  '.wav', '.ogg', '.opus', '.mp3', '.mp4', '.woff', '.woff2', '.ttf', '.onnx',
  '.so', '.dll', '.dylib', '.apk', '.aab', '.lock',
]);

function parseArgs(argv) {
  const opts = {
    harness: false,
    all: false,
    web: false,
    ext: false,
    e2e: false,
    android: false,
    checkGitflow: false,
    releaseTag: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--harness') opts.harness = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--web') opts.web = true;
    else if (arg === '--ext' || arg === '--extension') opts.ext = true;
    else if (arg === '--e2e') opts.e2e = true;
    else if (arg === '--android') opts.android = true;
    else if (arg === '--check-gitflow') opts.checkGitflow = true;
    else if (arg === '--release') {
      opts.releaseTag = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`VoiceNote Unified Verification Harness

Usage:
  node scripts/verify.mjs                  Diff-aware checks + harness lint
  node scripts/verify.mjs --harness        Fast architectural & agent-doc lint (<1s)
  node scripts/verify.mjs --all            Harness + Web + Extension + E2E typecheck
  node scripts/verify.mjs --all --android  Include Android Gradle unit tests
  node scripts/verify.mjs --release vX.Y.Z Validate SemVer tag & 4-file version lockstep
  node scripts/verify.mjs --check-gitflow  Validate current Gitflow branch name
  node scripts/verify.mjs --web --ext --e2e --android`);
      process.exit(0);
    } else {
      console.error(`[FAIL] Unknown option: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function runStep(label, command, args, cwd = REPO_ROOT) {
  console.log(`\n=== ${label} ===`);
  const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(command);
  const execCmd = isWinBatch ? 'cmd.exe' : command;
  const execArgs = isWinBatch ? ['/c', command, ...args] : args;
  const result = spawnSync(execCmd, execArgs, {
    cwd,
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(`[FAIL] ${label}: ${result.error.message}`);
    return false;
  }
  if (result.status !== 0) {
    console.error(`[FAIL] ${label} exited with code ${result.status}`);
    return false;
  }
  console.log(`[PASS] ${label}`);
  return true;
}

function readVersions() {
  const results = [];
  for (const spec of VERSION_FILES) {
    const abs = path.join(REPO_ROOT, spec.path);
    if (!fs.existsSync(abs)) {
      results.push({ ...spec, version: null, error: 'File missing' });
      continue;
    }
    const content = fs.readFileSync(abs, 'utf8');
    if (spec.type === 'json') {
      try {
        const parsed = JSON.parse(content);
        results.push({ ...spec, version: parsed[spec.field] ?? null, error: null });
      } catch (err) {
        results.push({ ...spec, version: null, error: `Invalid JSON: ${err.message}` });
      }
    } else {
      const m = content.match(/versionName\s*=\s*"([^"]+)"/);
      results.push({ ...spec, version: m ? m[1] : null, error: m ? null : 'versionName not found' });
    }
  }
  return results;
}

function extractBacktickedRepoPaths(markdownContent) {
  const found = new Set();
  const matches = markdownContent.matchAll(/`([^`\r\n]+)`/g);
  const repoRoots = [
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    'web-canvas/',
    'android-app/',
    'chrome-extension/',
    'tests/',
    'scripts/',
    'docs/',
    '.agents/',
    '.github/',
    '.githooks/',
    '.cursor/',
  ];
  for (const match of matches) {
    const raw = match[1].trim();
    if (!raw || /\s/.test(raw) || raw.includes('*') || raw.includes('<') || raw.includes('>')) {
      continue;
    }
    if (raw.startsWith('http://') || raw.startsWith('https://') || raw.startsWith('refs/')) {
      continue;
    }
    const cleaned = raw.replace(/#.*$/, '');
    if (repoRoots.some((prefix) => cleaned === prefix || cleaned.startsWith(prefix))) {
      found.add(cleaned);
    }
  }
  return [...found];
}

function runHarnessAudit(releaseTag) {
  console.log('\n=== Architectural & Agent-First Harness Audit ===');
  const failures = [];
  const warnings = [];

  // 1. Version parity check across 4 files
  const versions = readVersions();
  for (const item of versions) {
    if (item.error || !item.version) {
      failures.push(`Version read failed for ${item.path}: ${item.error ?? 'missing version'}`);
    } else if (!SEMVER_REGEX.test(item.version)) {
      failures.push(`Invalid SemVer "${item.version}" in ${item.path}`);
    }
  }
  const uniqueVersions = [...new Set(versions.map((v) => v.version).filter(Boolean))];
  if (uniqueVersions.length > 1) {
    const detail = versions.map((v) => `${v.path}=${v.version}`).join(', ');
    failures.push(`4-file version lockstep drift detected (${detail}). Run: node scripts/bump-version.mjs <X.Y.Z>`);
  } else if (uniqueVersions.length === 1) {
    const currentVersion = uniqueVersions[0];
    if (releaseTag !== null) {
      const normalized = releaseTag.replace(/^v/, '');
      if (!SEMVER_REGEX.test(normalized)) {
        failures.push(`Invalid release tag "${releaseTag}". Expected vX.Y.Z.`);
      } else if (normalized !== currentVersion) {
        failures.push(
          `Release tag "${releaseTag}" does not match repo version "${currentVersion}". Run: node scripts/bump-version.mjs ${normalized}`,
        );
      } else {
        console.log(`[PASS] Release tag "${releaseTag}" matches all 4 version files (${currentVersion})`);
      }
    } else {
      console.log(`[PASS] 4-file SemVer lockstep verified (${currentVersion})`);
    }
  }

  // 2. Required multi-agent files & root AGENTS.md token budget
  for (const rel of REQUIRED_AGENT_FILES) {
    if (!fs.existsSync(path.join(REPO_ROOT, rel))) {
      failures.push(`Required agent-first file missing: ${rel}`);
    }
  }
  const rootAgentsPath = path.join(REPO_ROOT, 'AGENTS.md');
  if (fs.existsSync(rootAgentsPath)) {
    const raw = fs.readFileSync(rootAgentsPath, 'utf8');
    const lines = raw.split(/\r?\n/).length;
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (lines > MAX_ROOT_AGENTS_LINES) {
      failures.push(`AGENTS.md exceeds line ceiling (${lines} > ${MAX_ROOT_AGENTS_LINES} lines). Move details into scoped docs/skills.`);
    }
    if (bytes > MAX_ROOT_AGENTS_BYTES) {
      failures.push(`AGENTS.md exceeds byte ceiling (${bytes} > ${MAX_ROOT_AGENTS_BYTES} bytes).`);
    }
    if (lines <= MAX_ROOT_AGENTS_LINES && bytes <= MAX_ROOT_AGENTS_BYTES) {
      console.log(`[PASS] AGENTS.md budget healthy (${lines}/${MAX_ROOT_AGENTS_LINES} lines, ${bytes}/${MAX_ROOT_AGENTS_BYTES} bytes)`);
    }
  }

  // 3. Agent doc path freshness check
  let checkedPaths = 0;
  for (const docRel of AGENT_DOCS_TO_LINT) {
    const docAbs = path.join(REPO_ROOT, docRel);
    if (!fs.existsSync(docAbs)) {
      failures.push(`Expected agent doc missing: ${docRel}`);
      continue;
    }
    const content = fs.readFileSync(docAbs, 'utf8');
    const refs = extractBacktickedRepoPaths(content);
    for (const refPath of refs) {
      checkedPaths += 1;
      if (KNOWN_GENERATED_PATHS.has(refPath)) continue;
      if (!fs.existsSync(path.join(REPO_ROOT, refPath))) {
        failures.push(`Stale path reference in ${docRel}: \`${refPath}\` does not exist on disk`);
      }
    }
  }
  if (failures.every((f) => !f.startsWith('Stale path'))) {
    console.log(`[PASS] Agent doc path freshness verified (${checkedPaths} references checked)`);
  }

  // 4. Antigravity hooks.json validation
  const hooksJsonPath = path.join(REPO_ROOT, '.agents', 'hooks.json');
  if (fs.existsSync(hooksJsonPath)) {
    try {
      const hooksObj = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
      const agentsDir = path.join(REPO_ROOT, '.agents');
      const inspectHandlers = (list) => {
        if (!Array.isArray(list)) return;
        for (const item of list) {
          if (item && Array.isArray(item.hooks)) {
            inspectHandlers(item.hooks);
            continue;
          }
          if (item && typeof item.command === 'string') {
            const m = item.command.match(/(\.\/[^\s"']+)/);
            if (m) {
              const scriptAbs = path.resolve(agentsDir, m[1]);
              if (!fs.existsSync(scriptAbs)) {
                failures.push(`.agents/hooks.json references missing script: ${m[1]}`);
              }
            }
          }
        }
      };
      for (const cfg of Object.values(hooksObj)) {
        if (cfg && typeof cfg === 'object') {
          for (const ev of ['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop']) {
            inspectHandlers(cfg[ev]);
          }
        }
      }
      console.log('[PASS] .agents/hooks.json schema and script references verified');
    } catch (err) {
      failures.push(`Invalid JSON in .agents/hooks.json: ${err.message}`);
    }
  }

  // 5. Tracked files hygiene: forbidden artifacts, secret patterns, conflict markers
  const trackedRaw = runGit(['ls-files']);
  const trackedFiles = trackedRaw ? trackedRaw.split(/\r?\n/).filter(Boolean) : [];
  let scannedTextFiles = 0;
  for (const rel of trackedFiles) {
    for (const pat of FORBIDDEN_COMMITTED_FILE_PATTERNS) {
      if (pat.test(rel)) {
        failures.push(`Forbidden sensitive file tracked in git: ${rel}`);
      }
    }
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) continue;
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const stat = fs.statSync(abs);
    if (!stat.isFile() || stat.size > 1024 * 1024) continue;
    const content = fs.readFileSync(abs, 'utf8');
    scannedTextFiles += 1;

    if (CONFLICT_MARKER_REGEX.test(content)) {
      failures.push(`Unresolved git merge conflict markers found in: ${rel}`);
    }
    if (!SKIP_SECRET_SCAN_PREFIXES.some((p) => rel.startsWith(p))) {
      for (const secret of SECRET_PATTERNS) {
        if (secret.regex.test(content)) {
          failures.push(`Potential secret (${secret.name}) detected in tracked file: ${rel}`);
        }
      }
    }
  }
  if (failures.every((f) => !f.includes('secret') && !f.includes('conflict') && !f.includes('Forbidden'))) {
    console.log(`[PASS] Security & conflict hygiene clean (${scannedTextFiles} tracked text files scanned)`);
  }

  // 6. Wire-contract advisory warning on active diff
  const changed = getChangedFiles();
  const touchedWebTypes = changed.includes('web-canvas/src/bridge-client/types.ts');
  const touchedKotlinCore = changed.some((f) => f.startsWith('android-app/core-model/'));
  if (touchedWebTypes && !touchedKotlinCore) {
    warnings.push(
      'web-canvas/src/bridge-client/types.ts changed without android-app/core-model/ edits — verify Kotlin/TS wire-contract parity!',
    );
  } else if (touchedKotlinCore && !touchedWebTypes) {
    warnings.push(
      'android-app/core-model/ changed without web-canvas/src/bridge-client/types.ts edits — verify Kotlin/TS wire-contract parity!',
    );
  }

  for (const warn of warnings) {
    console.warn(`[WARN] ${warn}`);
  }
  for (const fail of failures) {
    console.error(`[FAIL] ${fail}`);
  }
  return failures.length === 0;
}

function getChangedFiles() {
  const files = new Set();
  const queries = [
    ['diff', '--name-only', '--cached'],
    ['diff', '--name-only'],
    ['ls-files', '--others', '--exclude-standard'],
  ];
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch && branch !== 'HEAD' && branch !== 'main' && branch !== 'develop') {
    const baseExists = runGit(['rev-parse', '--verify', 'origin/develop']);
    if (baseExists) {
      queries.push(['diff', '--name-only', 'origin/develop...HEAD']);
    }
  }
  for (const args of queries) {
    const out = runGit(args);
    if (!out) continue;
    for (const line of out.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  return [...files];
}

function checkGitflowBranch() {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch || branch === 'HEAD') {
    console.log('[PASS] Gitflow branch check skipped (detached HEAD)');
    return true;
  }
  if (!ALLOWED_GITFLOW_BRANCH_REGEX.test(branch)) {
    console.error(
      `[FAIL] Branch "${branch}" violates Gitflow naming. Expected feature/*, fix/*, bugfix/*, chore/*, docs/*, refactor/*, test/*, release/*, hotfix/*, or backmerge/*.`,
    );
    return false;
  }
  console.log(`[PASS] Gitflow branch name valid: ${branch}`);
  return true;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  let ok = true;

  if (opts.checkGitflow) {
    ok = checkGitflowBranch() && ok;
  }

  ok = runHarnessAudit(opts.releaseTag) && ok;

  if (opts.harness || opts.releaseTag !== null) {
    process.exit(ok ? 0 : 1);
  }

  const explicitSurface = opts.web || opts.ext || opts.e2e || opts.android;
  let runWeb = opts.all || opts.web;
  let runExt = opts.all || opts.ext;
  let runE2e = opts.all || opts.e2e;
  const runAndroid = opts.android;

  if (!opts.all && !explicitSurface) {
    const changed = getChangedFiles();
    console.log(`\nChanged files detected: ${changed.length}`);
    runWeb = changed.some((f) => f.startsWith('web-canvas/'));
    runExt = changed.some(
      (f) => f.startsWith('chrome-extension/') || f === 'tests/e2e/fixtures/lexicon/ux-rules.ts',
    );
    runE2e = changed.some((f) => f.startsWith('tests/e2e/'));
    const androidTouched = changed.some((f) => f.startsWith('android-app/'));
    if (androidTouched && !runAndroid) {
      console.warn(
        '[WARN] android-app/ changes detected. Run `node scripts/verify.mjs --android` to execute Gradle unit tests.',
      );
    }
  }

  if (runWeb) {
    const webDir = path.join(REPO_ROOT, 'web-canvas');
    ok = runStep('Web Canvas: Typecheck', 'bun', ['run', 'typecheck'], webDir) && ok;
    ok = runStep('Web Canvas: Unit, UX Audit & Line-Ceiling Tests', 'bun', ['run', 'test'], webDir) && ok;
    ok = runStep('Web Canvas: Production Build', 'bun', ['run', 'build'], webDir) && ok;
  }

  if (runExt) {
    ok = runStep('Chrome Extension: MV3 Verification Suite', 'node', ['chrome-extension/extension.test.mjs']) && ok;
  }

  if (runE2e) {
    const e2eDir = path.join(REPO_ROOT, 'tests', 'e2e');
    ok = runStep('E2E Suite: Typecheck', 'bun', ['run', 'typecheck'], e2eDir) && ok;
  }

  if (runAndroid) {
    const androidDir = path.join(REPO_ROOT, 'android-app');
    const gradlew = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
    ok =
      runStep(
        'Android: Gradle Unit Tests',
        gradlew,
        [
          ':core-model:test',
          ':notebook-store:testDebugUnitTest',
          ':ai-pipeline:testDebugUnitTest',
          ':audio-playback:testDebugUnitTest',
          ':audio-capture:testDebugUnitTest',
          ':app:testDebugUnitTest',
          '--no-daemon',
        ],
        androidDir,
      ) && ok;
  }

  console.log(`\n${ok ? '[PASS] All selected VoiceNote verification checks passed.' : '[FAIL] VoiceNote verification failed.'}`);
  process.exit(ok ? 0 : 1);
}

main();
