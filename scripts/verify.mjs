#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_GITFLOW_BRANCH_REGEX,
  CONFLICT_MARKER_REGEX,
  FORBIDDEN_COMMITTED_FILE_PATTERNS,
  MAX_ROOT_AGENTS_BYTES,
  MAX_ROOT_AGENTS_LINES,
  PROTECTED_BRANCHES,
  SECRET_PATTERNS,
  SEMVER_REGEX,
  VERSION_FILES,
  readVersionFromContent,
} from './hooks/gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const REQUIRED_AGENT_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.github/copilot-instructions.md',
  '.cursor/rules/00-keyleaf-agents.mdc',
  'web-canvas/AGENTS.md',
  'android-app/AGENTS.md',
  'chrome-extension/AGENTS.md',
  'tests/e2e/AGENTS.md',
  'desktop-app/AGENTS.md',
  'apple-app/AGENTS.md',
  'cloud-backbone/AGENTS.md',
  '.agents/hooks.json',
];

// Living operational documentation ONLY (never historical docs/research/* or docs/superpowers/*)
const AGENT_DOCS_TO_LINT = [
  'AGENTS.md',
  'CLAUDE.md',
  'README.md',
  'GLOSSARY.md',
  'web-canvas/AGENTS.md',
  'android-app/AGENTS.md',
  'chrome-extension/AGENTS.md',
  'tests/e2e/AGENTS.md',
  'desktop-app/AGENTS.md',
  'apple-app/AGENTS.md',
  'cloud-backbone/AGENTS.md',
  '.cursor/rules/00-keyleaf-agents.mdc',
  '.github/copilot-instructions.md',
  '.github/PULL_REQUEST_TEMPLATE.md',
  '.agents/skills/gitflow-team-workflow/SKILL.md',
  '.agents/skills/vibe-safe-collaboration/SKILL.md',
  '.agents/skills/keyleaf-verify-harness/SKILL.md',
  'docs/architecture/repo-map.md',
  'docs/architecture/gitflow-and-team-protocol.md',
  'docs/adr/ADR-001-replace-line-ceilings-with-seam-gates.md',
  'docs/adr/ADR-002-hybrid-cb-host-seam-and-meet-captions.md',
  'docs/adr/ADR-003-hosted-note-synthesis-and-server-rebalance.md',
  'docs/design/DESIGN.md',
];

// Paths that are gitignored build artifacts referenced in docs
const KNOWN_GENERATED_PATHS = new Set([
  'web-canvas/dist/',
  'web-canvas/dist',
  'android-app/app/src/main/assets/web/',
  'android-app/app/src/main/assets/web',
  'android-app/audio-capture/src/main/cpp/third_party/opus',
  'android-app/local.properties',
  'apple-app/KeyleafIOS.xcodeproj',
  'apple-app/KeyleafIOS.xcodeproj/',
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

const VALID_HOOK_EVENTS = new Set([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);

const EXPECTED_HOST_LINK_FRAMES = ['intent_req', 'intent_res', 'state_patch', 'telemetry'];
const EXPECTED_HOST_LINK_DOMAINS = ['notebook', 'capture', 'playback', 'vault'];
const KOTLIN_WIRE_MODELS_PREFIX = 'android-app/core-model/src/main/kotlin/com/keyleaf/core/model/';

let cachedBunCommand = null;

function resolveBunCommand() {
  if (cachedBunCommand) return cachedBunCommand;
  if (process.platform !== 'win32') {
    cachedBunCommand = 'bun';
    return cachedBunCommand;
  }

  const candidates = [
    'bun',
    'bun.cmd',
    path.join(os.homedir(), '.bun', 'bin', 'bun.exe'),
  ];
  for (const candidate of candidates) {
    const isWinBatch = /\.(bat|cmd)$/i.test(candidate);
    const probe = spawnSync(
      isWinBatch ? 'cmd.exe' : candidate,
      isWinBatch ? ['/c', candidate, '--version'] : ['--version'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    if (!probe.error && probe.status === 0) {
      cachedBunCommand = candidate;
      return cachedBunCommand;
    }
  }
  cachedBunCommand = 'bun';
  return cachedBunCommand;
}

function createReporter(jsonMode) {
  const startedAt = Date.now();
  const checks = [];

  return {
    json: jsonMode,
    checks,
    log(msg) {
      if (!jsonMode) console.log(msg);
    },
    warn(msg) {
      if (!jsonMode) console.warn(msg);
    },
    error(msg) {
      if (!jsonMode) console.error(msg);
    },
    record(entry) {
      checks.push(entry);
    },
    finish(ok, exitCode = ok ? 0 : 1) {
      const durationMs = Date.now() - startedAt;
      if (jsonMode) {
        process.stdout.write(
          `${JSON.stringify({ ok, exitCode, durationMs, checks }, null, 2)}\n`,
        );
      }
      process.exit(exitCode);
    },
  };
}

function parseArgs(argv) {
  const opts = {
    harness: false,
    contracts: false,
    all: false,
    web: false,
    ext: false,
    e2e: false,
    android: false,
    desktop: false,
    apple: false,
    cloud: false,
    ux: false,
    seam: false,
    json: false,
    allowProtected: false,
    checkGitflow: false,
    releaseTag: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--harness') opts.harness = true;
    else if (arg === '--contracts') opts.contracts = true;
    else if (arg === '--all') opts.all = true;
    else if (arg === '--web') opts.web = true;
    else if (arg === '--ext' || arg === '--extension') opts.ext = true;
    else if (arg === '--e2e') opts.e2e = true;
    else if (arg === '--android') opts.android = true;
    else if (arg === '--desktop') opts.desktop = true;
    else if (arg === '--apple') opts.apple = true;
    else if (arg === '--cloud') opts.cloud = true;
    else if (arg === '--ux') opts.ux = true;
    else if (arg === '--seam') opts.seam = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--allow-protected') opts.allowProtected = true;
    else if (arg === '--check-gitflow') opts.checkGitflow = true;
    else if (arg === '--release') {
      opts.releaseTag = argv[i + 1] ?? '';
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Keyleaf Unified Verification Harness

Usage:
  node scripts/verify.mjs                           Diff-aware checks + harness & contracts lint
  node scripts/verify.mjs --harness                 Fast architectural, contracts, Unicode, doc & extension lint
  node scripts/verify.mjs --contracts               Validate contracts/** JSON, manifest, schemas & wire parity
  node scripts/verify.mjs --ux                      Run Web Canvas UX audit + Chrome Extension MV3 tests
  node scripts/verify.mjs --seam                    Run ADR-001 Seam Gates (liveStreamCoverage.test.ts)
  node scripts/verify.mjs --all                     Harness + Contracts + Web + Extension + E2E typecheck + Cloud
  node scripts/verify.mjs --all --android           Include Android Gradle unit tests (with OPUS preflight)
  node scripts/verify.mjs --desktop                 Run Desktop Rust cargo test + clippy (when desktop-app/Cargo.toml exists)
  node scripts/verify.mjs --apple                   Run Apple Swift package tests (on macOS with swift installed)
  node scripts/verify.mjs --cloud                   Run Cloud Backbone bun test + pinned tsc typecheck
  node scripts/verify.mjs --release vX.Y.Z          Validate SemVer tag & ${VERSION_FILES.length}-file version lockstep
  node scripts/verify.mjs --check-gitflow           Validate active branch (rejects main/develop unless --allow-protected)
  node scripts/verify.mjs --json                    Emit machine-readable JSON summary on stdout
  node scripts/verify.mjs --web --ext --e2e --android --desktop --apple --cloud`);
      process.exit(0);
    } else {
      const wantJson = argv.includes('--json');
      if (wantJson) {
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: false,
              exitCode: 2,
              durationMs: 0,
              checks: [{ name: 'cli', status: 'fail', durationMs: 0, message: `Unknown option: ${arg}` }],
            },
            null,
            2,
          )}\n`,
        );
      } else {
        console.error(`[FAIL] Unknown option: ${arg}`);
      }
      process.exit(2);
    }
  }
  return opts;
}

function runGit(args, repoRoot = REPO_ROOT) {
  try {
    return execFileSync('git', args, {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function tailText(text, maxChars = 6000) {
  if (!text) return '';
  const trimmed = text.trim();
  return trimmed.length <= maxChars ? trimmed : `...[truncated]\n${trimmed.slice(-maxChars)}`;
}

function runStep(label, checkName, command, args, cwd = REPO_ROOT, reporter) {
  reporter.log(`\n=== ${label} ===`);
  const resolvedCommand = command === 'bun' ? resolveBunCommand() : command;
  const isWinBatch = process.platform === 'win32' && /\.(bat|cmd)$/i.test(resolvedCommand);
  const execCmd = isWinBatch ? 'cmd.exe' : resolvedCommand;
  const execArgs = isWinBatch ? ['/c', resolvedCommand, ...args] : args;
  const t0 = Date.now();
  const result = spawnSync(execCmd, execArgs, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
    stdio: reporter.json ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  const durationMs = Date.now() - t0;

  if (result.error) {
    reporter.error(`[FAIL] ${label}: ${result.error.message}`);
    reporter.record({
      name: checkName,
      status: 'fail',
      durationMs,
      exitCode: 1,
      message: `${label}: ${result.error.message}`,
    });
    return false;
  }
  if (result.status !== 0) {
    reporter.error(`[FAIL] ${label} exited with code ${result.status}`);
    const entry = {
      name: checkName,
      status: 'fail',
      durationMs,
      exitCode: result.status ?? 1,
      message: `${label} exited with code ${result.status}`,
    };
    if (reporter.json) {
      const combined = [result.stdout, result.stderr].filter(Boolean).join('\n');
      if (combined.trim()) entry.outputTail = tailText(combined);
    }
    reporter.record(entry);
    return false;
  }
  reporter.log(`[PASS] ${label}`);
  reporter.record({
    name: checkName,
    status: 'pass',
    durationMs,
    exitCode: 0,
    message: label,
  });
  return true;
}

export function readVersions(repoRoot = REPO_ROOT, versionFiles = VERSION_FILES) {
  const results = [];
  for (const spec of versionFiles) {
    const abs = path.join(repoRoot, spec.path);
    if (!fs.existsSync(abs)) {
      results.push({ ...spec, version: null, error: 'File missing' });
      continue;
    }
    const content = fs.readFileSync(abs, 'utf8');
    const parsed = readVersionFromContent(content, spec);
    results.push({ ...spec, version: parsed.version, error: parsed.error });
  }
  return results;
}

export { readVersionFromContent };

function expandBraceGlobs(input, limit = 32) {
  const m = input.match(/\{([^{}]+)\}/);
  if (!m) return [input];
  const parts = m[1]
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length < 2) return [input];

  const prefix = input.slice(0, m.index);
  const suffix = input.slice(m.index + m[0].length);
  const results = [];
  for (const part of parts) {
    for (const expanded of expandBraceGlobs(`${prefix}${part}${suffix}`, limit)) {
      results.push(expanded);
      if (results.length >= limit) return results;
    }
  }
  return results;
}

export function extractBacktickedRepoPaths(markdownContent) {
  const found = new Set();
  const matches = markdownContent.matchAll(/`([^`\r\n]+)`/g);
  const repoRoots = [
    'AGENTS.md',
    'CLAUDE.md',
    'README.md',
    'GLOSSARY.md',
    'contracts/',
    'web-canvas/',
    'android-app/',
    'chrome-extension/',
    'desktop-app/',
    'apple-app/',
    'cloud-backbone/',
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
    const stripped = raw
      .replace(/#.*$/, '')
      .replace(/:L?\d+(?:-L?\d+)?$/, '');

    const candidates = stripped.includes('{') && stripped.includes('}')
      ? expandBraceGlobs(stripped)
      : [stripped];

    for (const candidate of candidates) {
      if (!candidate || candidate.includes('{') || candidate.includes('}')) continue;
      if (repoRoots.some((prefix) => candidate === prefix || candidate.startsWith(prefix))) {
        found.add(candidate);
      }
    }
  }
  return [...found];
}

export function validateHooksJson(hooksObj, agentsDir) {
  const failures = [];
  if (!hooksObj || typeof hooksObj !== 'object' || Array.isArray(hooksObj)) {
    failures.push('.agents/hooks.json root must be a JSON object mapping hook group names to configs');
    return failures;
  }

  const entries = Object.entries(hooksObj);
  if (entries.length === 0) {
    failures.push('.agents/hooks.json must define at least one hook group');
    return failures;
  }

  const validateHandler = (handler, context) => {
    if (!handler || typeof handler !== 'object' || Array.isArray(handler)) {
      failures.push(`${context}: handler entry must be an object`);
      return;
    }
    if (handler.type !== 'command') {
      failures.push(`${context}: handler.type must be "command", got ${JSON.stringify(handler.type)}`);
    }
    if (typeof handler.command !== 'string' || !handler.command.trim()) {
      failures.push(`${context}: handler.command must be a non-empty string`);
    } else {
      const m = handler.command.match(/(\.\/[^\s"']+)/);
      if (m) {
        const scriptAbs = path.resolve(agentsDir, m[1]);
        if (!fs.existsSync(scriptAbs)) {
          failures.push(`.agents/hooks.json references missing script: ${m[1]}`);
        }
      }
    }
    if (
      handler.timeout !== undefined &&
      (typeof handler.timeout !== 'number' || !Number.isFinite(handler.timeout) || handler.timeout <= 0)
    ) {
      failures.push(`${context}: handler.timeout must be a positive number`);
    }
  };

  for (const [groupName, cfg] of entries) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      failures.push(`.agents/hooks.json group "${groupName}" must be an object`);
      continue;
    }
    if (typeof cfg.enabled !== 'boolean') {
      failures.push(`.agents/hooks.json group "${groupName}" must declare boolean "enabled"`);
    }

    let eventCount = 0;
    for (const [key, val] of Object.entries(cfg)) {
      if (key === 'enabled') continue;
      if (!VALID_HOOK_EVENTS.has(key)) {
        failures.push(`.agents/hooks.json group "${groupName}" has unknown hook event "${key}"`);
        continue;
      }
      eventCount += 1;
      if (!Array.isArray(val) || val.length === 0) {
        failures.push(`.agents/hooks.json group "${groupName}.${key}" must be a non-empty array`);
        continue;
      }
      for (let i = 0; i < val.length; i += 1) {
        const item = val[i];
        const ctx = `.agents/hooks.json ${groupName}.${key}[${i}]`;
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          failures.push(`${ctx}: entry must be an object`);
          continue;
        }
        if ('hooks' in item || 'matcher' in item) {
          if (item.matcher !== undefined) {
            if (typeof item.matcher !== 'string' || !item.matcher.trim()) {
              failures.push(`${ctx}: matcher must be a non-empty regex string`);
            } else {
              try {
                // eslint-disable-next-line no-new
                new RegExp(item.matcher);
              } catch (err) {
                failures.push(`${ctx}: invalid matcher regex "${item.matcher}": ${err.message}`);
              }
            }
          }
          if (!Array.isArray(item.hooks) || item.hooks.length === 0) {
            failures.push(`${ctx}: matcher group must define a non-empty "hooks" array`);
          } else {
            for (let j = 0; j < item.hooks.length; j += 1) {
              validateHandler(item.hooks[j], `${ctx}.hooks[${j}]`);
            }
          }
        } else {
          validateHandler(item, ctx);
        }
      }
    }

    if (eventCount === 0) {
      failures.push(`.agents/hooks.json group "${groupName}" defines no hook events`);
    }
  }

  return failures;
}

const ALLOWED_ENV_JSON_KEYS = new Set(['install', 'terminals']);
const ALLOWED_ENV_SCRIPT_RUNNERS = new Set(['bash', 'sh', 'node']);
const SHELL_ARG_FLAGS = new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']);
const NODE_INLINE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const NODE_INLINE_PREFIXES = ['-e=', '--eval=', '-p=', '--print='];
const NODE_ARG_FLAGS = new Set([
  '-r',
  '--require',
  '--import',
  '--loader',
  '-C',
  '--conditions',
  '--env-file',
  '--env-file-if-exists',
  '--input-type',
]);

function isLexicallyInsideDir(targetPath, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isSameOrInsideDir(targetPath, baseDir) {
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function findNearestExistingPath(candidatePath) {
  let current = path.resolve(candidatePath);
  for (;;) {
    try {
      fs.lstatSync(current);
      return current;
    } catch (err) {
      if (err?.code !== 'ENOENT') return null;
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

function isContainedInDir(targetPath, baseDir) {
  if (!isLexicallyInsideDir(targetPath, baseDir)) {
    return false;
  }
  const resolvedBase = fs.existsSync(baseDir) ? fs.realpathSync(baseDir) : path.resolve(baseDir);
  const nearest = findNearestExistingPath(targetPath);
  if (!nearest) return false;
  try {
    const resolvedNearest = fs.realpathSync(nearest);
    if (path.resolve(nearest) === path.resolve(targetPath)) {
      return isLexicallyInsideDir(resolvedNearest, resolvedBase);
    }
    return isSameOrInsideDir(resolvedNearest, resolvedBase);
  } catch {
    return false;
  }
}

function flushToken(tokens, state) {
  if (!state.hasToken) return;
  tokens.push(state.current);
  state.current = '';
  state.hasToken = false;
}

function consumeQuotedChar(state, ch) {
  if (state.quote === '\'') {
    if (ch === '\'') state.quote = '';
    else state.current += ch;
    return;
  }
  if (state.escaped) {
    state.current += ch === '"' || ch === '\\' ? ch : `\\${ch}`;
    state.escaped = false;
    return;
  }
  if (ch === '\\') {
    state.escaped = true;
    return;
  }
  if (ch === '"') {
    state.quote = '';
    return;
  }
  state.current += ch;
}

function consumeCommandChar(tokens, state, ch) {
  if (state.quote) {
    consumeQuotedChar(state, ch);
    return;
  }
  if (state.escaped) {
    state.current += ch;
    state.hasToken = true;
    state.escaped = false;
    return;
  }
  if (ch === '\\') {
    state.escaped = true;
    state.hasToken = true;
    return;
  }
  if (ch === '\'' || ch === '"') {
    state.quote = ch;
    state.hasToken = true;
    return;
  }
  if (/\s/.test(ch)) {
    flushToken(tokens, state);
    return;
  }
  state.current += ch;
  state.hasToken = true;
}

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  const state = { current: '', quote: '', hasToken: false, escaped: false };
  for (const ch of cmd) {
    consumeCommandChar(tokens, state, ch);
  }
  if (state.quote) return null;
  if (state.escaped) state.current += '\\';
  flushToken(tokens, state);
  return tokens;
}

function isShellInlineFlag(token) {
  return /^-[a-zA-Z]+$/.test(token) && (token.includes('c') || token.includes('s'));
}

function countShellFlagArgs(token) {
  if (SHELL_ARG_FLAGS.has(token)) return 1;
  if (token.length < 2 || (token[0] !== '-' && token[0] !== '+')) return 0;
  const body = token.slice(1);
  if (!/^[a-zA-Z]+$/.test(body)) return 0;
  let count = 0;
  for (const ch of body) {
    if (ch === 'o' || ch === 'O') count += 1;
  }
  return count;
}

function isNodeInlineFlag(token) {
  if (NODE_INLINE_FLAGS.has(token)) return true;
  if (NODE_INLINE_PREFIXES.some((prefix) => token.startsWith(prefix))) return true;
  return /^-[a-zA-Z]+$/.test(token) && (token.includes('e') || token.includes('p'));
}

function classifyRunnerToken(isShell, token) {
  if (token === '--') return { kind: 'end', skip: 0 };
  if (isShell) {
    if (isShellInlineFlag(token)) return { kind: 'inline', skip: 0 };
    const argCount = countShellFlagArgs(token);
    if (argCount > 0) return { kind: 'skip', skip: argCount };
    return { kind: token.startsWith('-') || token.startsWith('+') ? 'skip' : 'script', skip: 0 };
  }
  if (isNodeInlineFlag(token)) return { kind: 'inline', skip: 0 };
  if (NODE_ARG_FLAGS.has(token)) return { kind: 'skip', skip: 1 };
  return { kind: token.startsWith('-') ? 'skip' : 'script', skip: 0 };
}

export function extractEnvironmentScriptRef(installCmd) {
  if (typeof installCmd !== 'string') return null;
  const parts = tokenizeSimpleCommand(installCmd.trim());
  if (!parts || parts.length < 2 || !ALLOWED_ENV_SCRIPT_RUNNERS.has(parts[0])) {
    return null;
  }
  const runner = parts[0];
  const isShell = runner === 'bash' || runner === 'sh';
  for (let i = 1; i < parts.length; i += 1) {
    const step = classifyRunnerToken(isShell, parts[i]);
    switch (step.kind) {
      case 'end':
        return i + 1 < parts.length ? { runner, scriptRel: parts[i + 1] } : null;
      case 'inline':
        return null;
      case 'script':
        return { runner, scriptRel: parts[i] };
      default:
        i += step.skip;
        break;
    }
  }
  return null;
}

export function resolveEnvInstallScriptRel(repoRoot) {
  const envJsonPath = path.join(repoRoot, '.agents', 'environment.json');
  if (!fs.existsSync(envJsonPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(envJsonPath, 'utf8'));
    const ref = extractEnvironmentScriptRef(parsed?.install);
    if (!ref) return null;
    const absRef = path.resolve(repoRoot, ref.scriptRel);
    if (!isContainedInDir(absRef, repoRoot)) return null;
    if (!fs.existsSync(absRef) || !fs.statSync(absRef).isFile()) return null;
    return path.relative(repoRoot, absRef).replaceAll('\\', '/');
  } catch {
    return null;
  }
}

function validateEnvironmentTerminals(terminals) {
  if (!Array.isArray(terminals)) {
    return ['.agents/environment.json "terminals" must be an array when present'];
  }
  const failures = [];
  for (let i = 0; i < terminals.length; i += 1) {
    const entry = terminals[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      failures.push(`.agents/environment.json terminals[${i}] must be an object`);
      continue;
    }
    if (typeof entry.name !== 'string' || entry.name.trim().length === 0) {
      failures.push(`.agents/environment.json terminals[${i}].name must be a non-empty string`);
    }
    if (typeof entry.command !== 'string' || entry.command.trim().length === 0) {
      failures.push(`.agents/environment.json terminals[${i}].command must be a non-empty string`);
    } else if (/[\r\n]/.test(entry.command)) {
      failures.push(`.agents/environment.json terminals[${i}].command must be a single line`);
    }
  }
  return failures;
}

function checkBashFileSyntax(scriptAbs, scriptRel) {
  let bashBin = '';
  if (fs.existsSync('/bin/bash')) {
    bashBin = '/bin/bash';
  } else if (fs.existsSync('/usr/bin/bash')) {
    bashBin = '/usr/bin/bash';
  } else {
    return [];
  }
  const res = spawnSync(bashBin, ['-n', '--', scriptAbs], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin' },
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') return [];
    return [`.agents/environment.json bash -n failed to execute on ${scriptRel}: ${res.error.message}`];
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    return [`.agents/environment.json bash syntax error in ${scriptRel}: ${detail}`];
  }
  return [];
}

function validateEnvironmentScript(installCmd, repoRoot, checkBashSyntax) {
  if (tokenizeSimpleCommand(installCmd.trim()) === null) {
    return ['.agents/environment.json "install" command has unbalanced quotes'];
  }
  const ref = extractEnvironmentScriptRef(installCmd);
  if (!ref) return [];
  const { runner, scriptRel } = ref;
  const scriptAbs = path.resolve(repoRoot, scriptRel);
  if (!isContainedInDir(scriptAbs, repoRoot)) {
    return [`.agents/environment.json install script escapes repository root: ${scriptRel}`];
  }
  if (!fs.existsSync(scriptAbs) || !fs.statSync(scriptAbs).isFile()) {
    return [`.agents/environment.json references missing install script: ${scriptRel}`];
  }
  if (!checkBashSyntax || runner !== 'bash') return [];
  return checkBashFileSyntax(scriptAbs, scriptRel);
}

export function validateEnvironmentJson(envObj, repoRoot, options = {}) {
  const checkBashSyntax = options.checkBashSyntax ?? process.platform !== 'win32';
  const failures = [];
  if (!envObj || typeof envObj !== 'object' || Array.isArray(envObj)) {
    return ['.agents/environment.json root must be a JSON object'];
  }
  for (const key of Object.keys(envObj)) {
    if (!ALLOWED_ENV_JSON_KEYS.has(key)) {
      failures.push(`.agents/environment.json contains unknown top-level key "${key}"`);
    }
  }
  if (typeof envObj.install !== 'string' || envObj.install.trim().length === 0) {
    failures.push('.agents/environment.json must declare a non-empty string "install" command');
  } else if (/[\r\n]/.test(envObj.install)) {
    failures.push('.agents/environment.json "install" command must be a single line');
  } else {
    failures.push(...validateEnvironmentScript(envObj.install, repoRoot, checkBashSyntax));
  }
  if (envObj.terminals !== undefined) {
    failures.push(...validateEnvironmentTerminals(envObj.terminals));
  }
  return failures;
}

function runEnvironmentJsonAudit(reporter) {
  const t0 = Date.now();
  const failures = [];
  const envJsonPath = path.join(REPO_ROOT, '.agents', 'environment.json');
  const exists = fs.existsSync(envJsonPath);
  if (exists) {
    try {
      const envObj = JSON.parse(fs.readFileSync(envJsonPath, 'utf8'));
      failures.push(...validateEnvironmentJson(envObj, REPO_ROOT));
    } catch (err) {
      failures.push(`Invalid JSON in .agents/environment.json: ${err.message}`);
    }
  }
  const durationMs = Date.now() - t0;
  if (failures.length === 0) {
    const msg = exists
      ? '.agents/environment.json schema and install script verified'
      : '.agents/environment.json absent (optional)';
    reporter.log(`[PASS] ${msg}`);
    reporter.record({ name: 'harness:environment-json', status: 'pass', durationMs, message: msg });
    return true;
  }
  for (const f of failures) reporter.error(`[FAIL] ${f}`);
  reporter.record({ name: 'harness:environment-json', status: 'fail', durationMs, details: failures });
  return false;
}

export function isAgentInstructionFile(rel) {
  const norm = rel.replaceAll('\\', '/');
  if (
    norm === 'AGENTS.md' ||
    norm.endsWith('/AGENTS.md') ||
    norm === 'CLAUDE.md' ||
    norm.endsWith('/CLAUDE.md') ||
    norm === 'GEMINI.md' ||
    norm.endsWith('/GEMINI.md') ||
    norm === 'README.md' ||
    norm === 'GLOSSARY.md' ||
    norm === 'scripts/setup-cloud-env.sh'
  ) {
    return true;
  }
  return (
    norm.startsWith('.agents/') ||
    norm.startsWith('.cursor/') ||
    norm.startsWith('.claude/') ||
    norm.startsWith('.github/') ||
    norm.startsWith('.githooks/') ||
    norm.startsWith('scripts/hooks/') ||
    norm.startsWith('docs/architecture/') ||
    norm.startsWith('docs/adr/') ||
    norm.startsWith('docs/design/')
  );
}

export function scanHiddenUnicode(content) {
  const hits = [];
  if (typeof content !== 'string' || content.length === 0) return hits;

  const lines = content.split(/\r?\n/);
  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    let col = 0;
    for (const ch of line) {
      col += 1;
      const cp = ch.codePointAt(0);
      // Allow UTF-8 BOM only at byte 0 (line 1, col 1)
      if (lineIdx === 0 && col === 1 && cp === 0xfeff) continue;

      const isSuspicious =
        (cp >= 0x200b && cp <= 0x200f) ||
        (cp >= 0x202a && cp <= 0x202e) ||
        (cp >= 0x2060 && cp <= 0x206f) ||
        cp === 0xfeff ||
        (cp >= 0xe0000 && cp <= 0xe007f);

      if (isSuspicious) {
        const hex = cp.toString(16).toUpperCase().padStart(4, '0');
        hits.push({ line: lineIdx + 1, col, codePoint: `U+${hex}` });
      }
    }
  }

  return hits;
}

function collectJsonFilesRecursive(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectJsonFilesRecursive(full));
    } else if (entry.isFile() && entry.name.endsWith('.json')) {
      out.push(full);
    }
  }
  return out;
}

function stripKotlinPackageAndImports(source) {
  return source
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*(?:package|import)\s+[\w.`*]+/.test(line))
    .join('\n')
    .trim();
}

function resolveWireSyncBaseRef(repoRoot, env = process.env) {
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
  let targetRef = '';
  if (branch === 'HEAD') {
    const baseRef = (env.GITHUB_BASE_REF ?? '').trim();
    if (baseRef) {
      const originBase = `origin/${baseRef}`;
      if (runGit(['rev-parse', '--verify', originBase], repoRoot)) targetRef = originBase;
    }
    if (!targetRef && runGit(['rev-parse', '--verify', 'HEAD^1'], repoRoot)) {
      return 'HEAD^1';
    }
  } else if (branch && branch !== 'main' && branch !== 'develop') {
    if (runGit(['rev-parse', '--verify', 'origin/develop'], repoRoot)) {
      targetRef = 'origin/develop';
    }
  }
  if (targetRef) {
    const mergeBase = runGit(['merge-base', targetRef, 'HEAD'], repoRoot);
    if (mergeBase) return mergeBase;
    return targetRef;
  }
  return runGit(['rev-parse', '--verify', 'HEAD'], repoRoot) ? 'HEAD' : '';
}

function isPureKotlinPackageRelocation(relPath, repoRoot, baseRef, baseKotlinFiles) {
  const newAbs = path.join(repoRoot, relPath);
  if (!fs.existsSync(newAbs)) return false;
  const baseName = path.posix.basename(relPath);
  const candidates = baseKotlinFiles.filter(
    (oldRel) =>
      oldRel !== relPath &&
      path.posix.basename(oldRel) === baseName &&
      !fs.existsSync(path.join(repoRoot, oldRel)),
  );
  if (candidates.length !== 1) return false;

  const oldContent = runGit(['show', `${baseRef}:${candidates[0]}`], repoRoot);
  if (!oldContent) return false;
  const newContent = fs.readFileSync(newAbs, 'utf8');
  return stripKotlinPackageAndImports(oldContent) === stripKotlinPackageAndImports(newContent);
}

export function checkWireContractSyncDetailed(changedFiles, { repoRoot = null, env = process.env } = {}) {
  const failures = [];
  const warnings = [];
  const touchedWebTypes = changedFiles.includes('web-canvas/src/bridge-client/types.ts');
  const changedKotlinWireFiles = changedFiles.filter((f) => f.startsWith(KOTLIN_WIRE_MODELS_PREFIX));
  const touchedSeamSchemas = changedFiles.some((f) => f.startsWith('contracts/seam/'));

  let touchedKotlinWireModels = changedKotlinWireFiles.length > 0;
  if (touchedKotlinWireModels && !touchedWebTypes && repoRoot) {
    const baseRef = resolveWireSyncBaseRef(repoRoot, env);
    if (baseRef) {
      const treeRaw = runGit(
        ['ls-tree', '-r', '--name-only', baseRef, '--', 'android-app/core-model/src/main/kotlin/'],
        repoRoot,
      );
      const baseKotlinFiles = treeRaw ? treeRaw.split(/\r?\n/).filter(Boolean) : [];
      if (
        baseKotlinFiles.length > 0 &&
        changedKotlinWireFiles.every((f) => isPureKotlinPackageRelocation(f, repoRoot, baseRef, baseKotlinFiles))
      ) {
        touchedKotlinWireModels = false;
      }
    }
  }

  if (touchedWebTypes && !touchedKotlinWireModels) {
    failures.push(
      `Wire-contract drift: web-canvas/src/bridge-client/types.ts changed without paired ${KOTLIN_WIRE_MODELS_PREFIX} updates.`,
    );
  } else if (touchedKotlinWireModels && !touchedWebTypes) {
    failures.push(
      `Wire-contract drift: ${KOTLIN_WIRE_MODELS_PREFIX} changed without paired web-canvas/src/bridge-client/types.ts updates.`,
    );
  }

  if (touchedSeamSchemas && (!touchedWebTypes || !touchedKotlinWireModels)) {
    warnings.push(
      `Seam contract files under contracts/seam/ changed without paired web-canvas/src/bridge-client/types.ts + ${KOTLIN_WIRE_MODELS_PREFIX} updates. If this is not a pure $id/title/description metadata edit, update TS + Kotlin wire models and parity tests together.`,
    );
  }

  return { failures, warnings };
}

export function checkWireContractSync(changedFiles, opts) {
  return checkWireContractSyncDetailed(changedFiles, opts).failures;
}

export function runContractsAudit(repoRoot = REPO_ROOT, changedFiles = null) {
  const failures = [];
  const warnings = [];
  const contractsDir = path.join(repoRoot, 'contracts');

  if (!fs.existsSync(contractsDir)) {
    failures.push('contracts/ directory is missing.');
    return { ok: false, failures, warnings, jsonFilesChecked: 0 };
  }

  // 1. Strict JSON syntax validation for every contracts/**/*.json file
  const jsonFiles = collectJsonFilesRecursive(contractsDir);
  if (jsonFiles.length === 0) {
    failures.push('No JSON files found under contracts/.');
  }
  const parsedByRel = new Map();
  for (const abs of jsonFiles) {
    const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
    try {
      parsedByRel.set(rel, JSON.parse(fs.readFileSync(abs, 'utf8')));
    } catch (err) {
      failures.push(`Invalid JSON syntax in ${rel}: ${err.message}`);
    }
  }

  // 2. Validate contracts/manifest.json structure and references
  const manifest = parsedByRel.get('contracts/manifest.json');
  if (!manifest || typeof manifest !== 'object') {
    failures.push('contracts/manifest.json is missing or invalid.');
  } else {
    if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
      failures.push(`contracts/manifest.json has invalid SemVer version: "${manifest.version}"`);
    }
    if (manifest.protocolVersion !== 2) {
      failures.push(`contracts/manifest.json protocolVersion must be 2, got ${manifest.protocolVersion}`);
    }
    if (
      !Array.isArray(manifest.frames) ||
      manifest.frames.length !== EXPECTED_HOST_LINK_FRAMES.length ||
      EXPECTED_HOST_LINK_FRAMES.some((f) => !manifest.frames.includes(f))
    ) {
      failures.push(
        `contracts/manifest.json frames must equal [${EXPECTED_HOST_LINK_FRAMES.join(', ')}]`,
      );
    }
    if (
      !Array.isArray(manifest.domains) ||
      manifest.domains.length !== EXPECTED_HOST_LINK_DOMAINS.length ||
      EXPECTED_HOST_LINK_DOMAINS.some((d) => !manifest.domains.includes(d))
    ) {
      failures.push(
        `contracts/manifest.json domains must equal [${EXPECTED_HOST_LINK_DOMAINS.join(', ')}]`,
      );
    }

    const referenced = [];
    if (typeof manifest.lexicon !== 'string' || !manifest.lexicon.trim()) {
      failures.push('contracts/manifest.json lexicon must be a non-empty string path');
    } else {
      referenced.push(manifest.lexicon);
    }

    for (const [sectionName, sectionVal] of [
      ['schemas', manifest.schemas],
      ['goldenVectors', manifest.goldenVectors],
    ]) {
      if (!sectionVal || typeof sectionVal !== 'object' || Array.isArray(sectionVal)) {
        failures.push(`contracts/manifest.json ${sectionName} must be an object mapping names to paths`);
      } else {
        for (const [entryKey, entryVal] of Object.entries(sectionVal)) {
          if (typeof entryVal !== 'string' || !entryVal.trim()) {
            failures.push(
              `contracts/manifest.json ${sectionName}.${entryKey} must be a non-empty string path`,
            );
          } else {
            referenced.push(entryVal);
          }
        }
      }
    }
    const contractsPrefix = contractsDir.endsWith(path.sep) ? contractsDir : `${contractsDir}${path.sep}`;
    for (const relToContracts of referenced) {
      const target = path.resolve(contractsDir, relToContracts);
      if (!target.startsWith(contractsPrefix)) {
        failures.push(`contracts/manifest.json path escapes contracts/ directory: ${relToContracts}`);
      } else if (!fs.existsSync(target)) {
        failures.push(`contracts/manifest.json references missing file: contracts/${relToContracts}`);
      }
    }
  }

  // 3. Validate canonical UX lexicon
  const uxRules = parsedByRel.get('contracts/lexicon/ux-rules.json');
  if (!uxRules || typeof uxRules !== 'object') {
    failures.push('contracts/lexicon/ux-rules.json is missing or invalid.');
  } else {
    if (!Array.isArray(uxRules.bannedJargon) || uxRules.bannedJargon.length < 90) {
      failures.push(
        `contracts/lexicon/ux-rules.json must contain >= 90 bannedJargon rules, got ${uxRules.bannedJargon?.length ?? 0}`,
      );
    } else {
      for (const entry of uxRules.bannedJargon) {
        if (!entry || typeof entry.term !== 'string' || typeof entry.source !== 'string' || typeof entry.flags !== 'string') {
          failures.push('contracts/lexicon/ux-rules.json contains malformed bannedJargon rule');
          break;
        }
        try {
          // eslint-disable-next-line no-new
          new RegExp(entry.source, entry.flags);
        } catch (err) {
          failures.push(`Invalid regex for UX rule "${entry.term}": ${err.message}`);
        }
      }
    }
    if (!uxRules.bannedEmoji || typeof uxRules.bannedEmoji.source !== 'string' || typeof uxRules.bannedEmoji.flags !== 'string') {
      failures.push('contracts/lexicon/ux-rules.json missing valid bannedEmoji definition');
    } else {
      try {
        // eslint-disable-next-line no-new
        new RegExp(uxRules.bannedEmoji.source, uxRules.bannedEmoji.flags);
      } catch (err) {
        failures.push(`Invalid bannedEmoji regex in contracts/lexicon/ux-rules.json: ${err.message}`);
      }
    }
  }

  // 4. Validate domain-split schemas exist & preserve security/seam invariants
  const requiredSchemas = [
    'contracts/seam/host-link.schema.json',
    'contracts/seam/notebook.schema.json',
    'contracts/seam/capture.schema.json',
    'contracts/seam/playback.schema.json',
    'contracts/seam/vault.schema.json',
  ];
  for (const rel of requiredSchemas) {
    const schema = parsedByRel.get(rel);
    if (!schema || typeof schema !== 'object' || !schema.$schema || !schema.$defs) {
      failures.push(`Contract schema missing required $schema/$defs: ${rel}`);
    }
  }
  const vaultSchema = parsedByRel.get('contracts/seam/vault.schema.json');
  for (const defName of ['VaultProjection', 'VaultDeltaPatch', 'EndpointConfig', 'EndpointConfigPatch']) {
    const props = vaultSchema?.$defs?.[defName]?.properties ?? {};
    if ('apiKey' in props || 'cfAccessClientSecret' in props) {
      failures.push(`contracts/seam/vault.schema.json ${defName} must not expose raw secret fields`);
    }
  }
  const capProps = vaultSchema?.$defs?.HostCapabilities?.properties ?? {};
  if ('nativePlayback' in capProps || 'backgroundCapture' in capProps) {
    failures.push('contracts/seam/vault.schema.json HostCapabilities must not expose nativePlayback/backgroundCapture');
  }

  // 5. Validate golden vectors presence & basic completeness
  const bridgeVectors = parsedByRel.get('contracts/golden-vectors/bridge-roundtrip.json');
  if (!bridgeVectors || !Array.isArray(bridgeVectors.kotlinToWeb) || bridgeVectors.kotlinToWeb.length < 8) {
    failures.push('contracts/golden-vectors/bridge-roundtrip.json must contain >= 8 kotlinToWeb vectors');
  }
  const hostLinkVectors = parsedByRel.get('contracts/golden-vectors/host-link-v2.json');
  if (!hostLinkVectors || !Array.isArray(hostLinkVectors.validFrames) || hostLinkVectors.validFrames.length < 12) {
    failures.push('contracts/golden-vectors/host-link-v2.json must contain >= 12 validFrames vectors');
  }

  // 6. Hard-fail TS <-> Kotlin wire-contract drift + advisory warning for contracts/seam/ changes
  const activeChanged = changedFiles ?? getChangedFiles(repoRoot);
  const wireSync = checkWireContractSyncDetailed(activeChanged, {
    repoRoot: changedFiles === null ? repoRoot : null,
  });
  failures.push(...wireSync.failures);
  warnings.push(...wireSync.warnings);

  return {
    ok: failures.length === 0,
    failures,
    warnings,
    jsonFilesChecked: jsonFiles.length,
  };
}

function runHarnessAudit(releaseTag, reporter) {
  reporter.log('\n=== Keyleaf Architectural, Contracts & Agent-First Harness Audit ===');
  let allOk = true;

  // 1. Version parity check across all lockstep files
  {
    const t0 = Date.now();
    const failures = [];
    const versions = readVersions();
    for (const item of versions) {
      if (item.error || !item.version) {
        failures.push(`Version read failed for ${item.path}: ${item.error ?? 'missing version'}`);
      } else if (!SEMVER_REGEX.test(item.version)) {
        failures.push(`Invalid SemVer "${item.version}" in ${item.path}`);
      }
    }
    const uniqueVersions = [...new Set(versions.map((v) => v.version).filter(Boolean))];
    let passMsg = '';
    if (uniqueVersions.length > 1) {
      const detail = versions.map((v) => `${v.path}=${v.version}`).join(', ');
      failures.push(
        `${VERSION_FILES.length}-file version lockstep drift detected (${detail}). Run: node scripts/bump-version.mjs <X.Y.Z>`,
      );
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
          passMsg = `Release tag "${releaseTag}" matches all ${VERSION_FILES.length} version files (${currentVersion})`;
        }
      } else {
        passMsg = `${VERSION_FILES.length}-file SemVer lockstep verified (${currentVersion})`;
      }
    }

    const durationMs = Date.now() - t0;
    if (failures.length === 0) {
      reporter.log(`[PASS] ${passMsg}`);
      reporter.record({ name: 'harness:version-lockstep', status: 'pass', durationMs, message: passMsg });
    } else {
      allOk = false;
      for (const f of failures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:version-lockstep', status: 'fail', durationMs, details: failures });
    }
  }

  // 2. Required multi-agent files & root AGENTS.md token budget
  {
    const t0 = Date.now();
    const failures = [];
    for (const rel of REQUIRED_AGENT_FILES) {
      if (!fs.existsSync(path.join(REPO_ROOT, rel))) {
        failures.push(`Required agent-first file missing: ${rel}`);
      }
    }
    let budgetMsg = 'Required agent files present';
    const rootAgentsPath = path.join(REPO_ROOT, 'AGENTS.md');
    if (fs.existsSync(rootAgentsPath)) {
      const raw = fs.readFileSync(rootAgentsPath, 'utf8');
      const lines = raw.split(/\r?\n/).length;
      const bytes = Buffer.byteLength(raw, 'utf8');
      if (lines > MAX_ROOT_AGENTS_LINES) {
        failures.push(
          `AGENTS.md exceeds line ceiling (${lines} > ${MAX_ROOT_AGENTS_LINES} lines). Move details into scoped docs/skills.`,
        );
      }
      if (bytes > MAX_ROOT_AGENTS_BYTES) {
        failures.push(`AGENTS.md exceeds byte ceiling (${bytes} > ${MAX_ROOT_AGENTS_BYTES} bytes).`);
      }
      if (lines <= MAX_ROOT_AGENTS_LINES && bytes <= MAX_ROOT_AGENTS_BYTES) {
        budgetMsg = `AGENTS.md budget healthy (${lines}/${MAX_ROOT_AGENTS_LINES} lines, ${bytes}/${MAX_ROOT_AGENTS_BYTES} bytes)`;
      }
    }

    const durationMs = Date.now() - t0;
    if (failures.length === 0) {
      reporter.log(`[PASS] ${budgetMsg}`);
      reporter.record({ name: 'harness:agent-files-budget', status: 'pass', durationMs, message: budgetMsg });
    } else {
      allOk = false;
      for (const f of failures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:agent-files-budget', status: 'fail', durationMs, details: failures });
    }
  }

  // 3. Living operational doc path freshness check
  {
    const t0 = Date.now();
    const failures = [];
    let checkedPaths = 0;
    for (const docRel of AGENT_DOCS_TO_LINT) {
      const docAbs = path.join(REPO_ROOT, docRel);
      if (!fs.existsSync(docAbs)) {
        failures.push(`Expected living doc missing: ${docRel}`);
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

    const durationMs = Date.now() - t0;
    if (failures.length === 0) {
      const msg = `Agent doc path freshness verified (${checkedPaths} references across ${AGENT_DOCS_TO_LINT.length} living docs)`;
      reporter.log(`[PASS] ${msg}`);
      reporter.record({ name: 'harness:doc-path-freshness', status: 'pass', durationMs, message: msg });
    } else {
      allOk = false;
      for (const f of failures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:doc-path-freshness', status: 'fail', durationMs, details: failures });
    }
  }

  // 4. Antigravity .agents/hooks.json strict validation
  {
    const t0 = Date.now();
    const failures = [];
    const hooksJsonPath = path.join(REPO_ROOT, '.agents', 'hooks.json');
    if (!fs.existsSync(hooksJsonPath)) {
      failures.push('Missing .agents/hooks.json');
    } else {
      try {
        const hooksObj = JSON.parse(fs.readFileSync(hooksJsonPath, 'utf8'));
        failures.push(...validateHooksJson(hooksObj, path.join(REPO_ROOT, '.agents')));
      } catch (err) {
        failures.push(`Invalid JSON in .agents/hooks.json: ${err.message}`);
      }
    }

    const durationMs = Date.now() - t0;
    if (failures.length === 0) {
      const msg = '.agents/hooks.json schema and script references verified';
      reporter.log(`[PASS] ${msg}`);
      reporter.record({ name: 'harness:hooks-json', status: 'pass', durationMs, message: msg });
    } else {
      allOk = false;
      for (const f of failures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:hooks-json', status: 'fail', durationMs, details: failures });
    }
  }

  // 4b. Cloud agent .agents/environment.json schema and install script syntax validation
  if (!runEnvironmentJsonAudit(reporter)) {
    allOk = false;
  }

  // 5. Tracked files hygiene (secrets, forbidden files, conflict markers) + hidden-Unicode/Bidi prompt-injection scan
  {
    const t0 = Date.now();
    const securityFailures = [];
    const unicodeFailures = [];
    const trackedRaw = runGit(['ls-files']);
    const trackedFiles = trackedRaw ? trackedRaw.split(/\r?\n/).filter(Boolean) : [];
    const unicodeTargets = new Set(trackedFiles.filter(isAgentInstructionFile));
    // Also include living docs and any .agents/environment.json install script on disk
    for (const docRel of AGENT_DOCS_TO_LINT) {
      if (fs.existsSync(path.join(REPO_ROOT, docRel))) {
        unicodeTargets.add(docRel);
      }
    }
    const envScriptRel = resolveEnvInstallScriptRel(REPO_ROOT);
    if (envScriptRel) {
      unicodeTargets.add(envScriptRel);
    }

    let scannedTextFiles = 0;
    let scannedUnicodeFiles = 0;

    for (const rel of trackedFiles) {
      for (const pat of FORBIDDEN_COMMITTED_FILE_PATTERNS) {
        if (pat.test(rel)) {
          securityFailures.push(`Forbidden sensitive file tracked in git: ${rel}`);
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
        securityFailures.push(`Unresolved git merge conflict markers found in: ${rel}`);
      }
      if (!SKIP_SECRET_SCAN_PREFIXES.some((p) => rel.startsWith(p))) {
        for (const secret of SECRET_PATTERNS) {
          if (secret.regex.test(content)) {
            securityFailures.push(`Potential secret (${secret.name}) detected in tracked file: ${rel}`);
          }
        }
      }
    }

    for (const rel of unicodeTargets) {
      const ext = path.extname(rel).toLowerCase();
      if (BINARY_EXTENSIONS.has(ext)) continue;
      const abs = path.join(REPO_ROOT, rel);
      if (!fs.existsSync(abs)) continue;
      const stat = fs.statSync(abs);
      if (!stat.isFile() || stat.size > 1024 * 1024) continue;
      const content = fs.readFileSync(abs, 'utf8');
      scannedUnicodeFiles += 1;
      const hits = scanHiddenUnicode(content);
      if (hits.length > 0) {
        const summary = hits
          .slice(0, 5)
          .map((h) => `${h.codePoint}@L${h.line}:${h.col}`)
          .join(', ');
        unicodeFailures.push(
          `Hidden Unicode / Bidi character(s) detected in ${rel} (${hits.length} hit(s): ${summary})`,
        );
      }
    }

    const durationMs = Date.now() - t0;
    if (securityFailures.length === 0) {
      const msg = `Security & conflict hygiene clean (${scannedTextFiles} tracked text files scanned)`;
      reporter.log(`[PASS] ${msg}`);
      reporter.record({ name: 'harness:security-hygiene', status: 'pass', durationMs, message: msg });
    } else {
      allOk = false;
      for (const f of securityFailures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:security-hygiene', status: 'fail', durationMs, details: securityFailures });
    }

    if (unicodeFailures.length === 0) {
      const msg = `Hidden-Unicode / Bidi prompt-injection scan clean (${scannedUnicodeFiles} agent/rule/skill/hook/doc files scanned)`;
      reporter.log(`[PASS] ${msg}`);
      reporter.record({ name: 'harness:hidden-unicode', status: 'pass', durationMs, message: msg });
    } else {
      allOk = false;
      for (const f of unicodeFailures) reporter.error(`[FAIL] ${f}`);
      reporter.record({ name: 'harness:hidden-unicode', status: 'fail', durationMs, details: unicodeFailures });
    }
  }

  // 6. Contracts manifest, JSON syntax, lexicon/schema invariants & wire-contract parity
  {
    const t0 = Date.now();
    const contractsReport = runContractsAudit(REPO_ROOT);
    const durationMs = Date.now() - t0;
    for (const w of contractsReport.warnings) {
      reporter.warn(`[WARN] ${w}`);
    }
    if (contractsReport.ok) {
      const msg = `Contracts manifest, schemas, lexicon & wire-contract parity verified (${contractsReport.jsonFilesChecked} JSON files)`;
      reporter.log(`[PASS] ${msg}`);
      reporter.record({
        name: 'harness:contracts',
        status: 'pass',
        durationMs,
        message: msg,
        ...(contractsReport.warnings.length > 0 ? { warnings: contractsReport.warnings } : {}),
      });
    } else {
      allOk = false;
      for (const f of contractsReport.failures) reporter.error(`[FAIL] ${f}`);
      reporter.record({
        name: 'harness:contracts',
        status: 'fail',
        durationMs,
        details: contractsReport.failures,
        ...(contractsReport.warnings.length > 0 ? { warnings: contractsReport.warnings } : {}),
      });
    }
  }

  // 7. Chrome Extension MV3 verification suite (fast, zero-dependency, runs inside --harness)
  const extOk = runStep(
    'Chrome Extension: MV3 Verification Suite',
    'harness:extension-tests',
    process.execPath,
    ['chrome-extension/extension.test.mjs'],
    REPO_ROOT,
    reporter,
  );
  allOk = extOk && allOk;

  return allOk;
}

export function getChangedFiles(repoRoot = REPO_ROOT, env = process.env) {
  const files = new Set();
  const queries = [
    ['diff', '--name-only', '--cached'],
    ['diff', '--name-only'],
    ['ls-files', '--others', '--exclude-standard'],
  ];
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
  if (branch === 'HEAD') {
    const baseRef = (env.GITHUB_BASE_REF ?? '').trim();
    if (baseRef) {
      const originBase = `origin/${baseRef}`;
      if (runGit(['rev-parse', '--verify', originBase], repoRoot)) {
        queries.push(['diff', '--name-only', `${originBase}...HEAD`]);
      } else if (runGit(['rev-parse', '--verify', 'HEAD^1'], repoRoot)) {
        queries.push(['diff', '--name-only', 'HEAD^1...HEAD']);
      }
    }
  } else if (branch && branch !== 'main' && branch !== 'develop') {
    const baseExists = runGit(['rev-parse', '--verify', 'origin/develop'], repoRoot);
    if (baseExists) {
      queries.push(['diff', '--name-only', 'origin/develop...HEAD']);
    }
  }
  for (const args of queries) {
    const out = runGit(args, repoRoot);
    if (!out) continue;
    for (const line of out.split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  return [...files];
}

export function checkGitflowBranch({
  branch = null,
  allowProtected = false,
  repoRoot = REPO_ROOT,
  env = process.env,
} = {}) {
  const activeBranch =
    branch ??
    ((env.KEYLEAF_GUARD_BRANCH || env.VOICENOTE_GUARD_BRANCH || '').trim() ||
      runGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot));

  if (!activeBranch || activeBranch === 'HEAD') {
    return {
      ok: true,
      branch: activeBranch || 'HEAD',
      message: 'Gitflow branch check skipped (detached HEAD)',
    };
  }
  if (PROTECTED_BRANCHES.has(activeBranch) && !allowProtected) {
    return {
      ok: false,
      branch: activeBranch,
      message: `Branch "${activeBranch}" is a protected Gitflow branch. Create a feature/fix/chore branch first (or pass --allow-protected for release/main CI pushes).`,
    };
  }
  if (!ALLOWED_GITFLOW_BRANCH_REGEX.test(activeBranch)) {
    return {
      ok: false,
      branch: activeBranch,
      message: `Branch "${activeBranch}" violates Gitflow naming. Expected feature/*, fix/*, bugfix/*, chore/*, docs/*, refactor/*, test/*, release/*, hotfix/*, or backmerge/*.`,
    };
  }
  return {
    ok: true,
    branch: activeBranch,
    message: `Gitflow branch name valid: ${activeBranch}`,
  };
}

function runAndroidPreflight(reporter) {
  const t0 = Date.now();
  const opusDir = (process.env.OPUS_SOURCE_DIR ?? '').trim();
  const vendoredOpus = path.join(
    REPO_ROOT,
    'android-app',
    'audio-capture',
    'src',
    'main',
    'cpp',
    'third_party',
    'opus',
    'CMakeLists.txt',
  );
  const warnings = [];

  const javaHome = (process.env.JAVA_HOME ?? '').trim();
  if (/libericanik|graalvm/i.test(javaHome)) {
    warnings.push(
      `JAVA_HOME="${javaHome}" looks GraalVM-based and breaks AGP JdkImageTransform. Source scripts/env-setup.ps1 or select HotSpot Temurin JDK 21/23.`,
    );
  }

  if (opusDir) {
    const cmakeFile = path.join(opusDir, 'CMakeLists.txt');
    if (!fs.existsSync(cmakeFile)) {
      const msg = `OPUS_SOURCE_DIR="${opusDir}" does not contain CMakeLists.txt`;
      reporter.error(`[FAIL] Android preflight: ${msg}`);
      reporter.record({
        name: 'android:opus-preflight',
        status: 'fail',
        durationMs: Date.now() - t0,
        message: msg,
      });
      return false;
    }
    const msg = `OPUS_SOURCE_DIR verified (${opusDir})`;
    reporter.log(`[PASS] Android preflight: ${msg}`);
    for (const w of warnings) reporter.warn(`[WARN] ${w}`);
    reporter.record({
      name: 'android:opus-preflight',
      status: 'pass',
      durationMs: Date.now() - t0,
      message: msg,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  if (fs.existsSync(vendoredOpus)) {
    const msg = 'Vendored third_party/opus/CMakeLists.txt detected';
    reporter.log(`[PASS] Android preflight: ${msg}`);
    for (const w of warnings) reporter.warn(`[WARN] ${w}`);
    reporter.record({
      name: 'android:opus-preflight',
      status: 'pass',
      durationMs: Date.now() - t0,
      message: msg,
      ...(warnings.length > 0 ? { warnings } : {}),
    });
    return true;
  }

  warnings.push(
    'OPUS_SOURCE_DIR is unset and third_party/opus is absent. Native CMake builds will attempt FetchContent download; set OPUS_SOURCE_DIR or source scripts/env-setup.ps1 for offline builds.',
  );
  for (const w of warnings) reporter.warn(`[WARN] ${w}`);
  reporter.record({
    name: 'android:opus-preflight',
    status: 'warn',
    durationMs: Date.now() - t0,
    message: warnings[0],
    warnings,
  });
  return true;
}

function recordSurfaceStatus(reporter, name, status, message) {
  if (status === 'fail') {
    reporter.error(`[FAIL] ${message}`);
    reporter.record({ name, status: 'fail', durationMs: 0, exitCode: 1, message });
    return false;
  }
  reporter.warn(`[WARN] ${message}`);
  reporter.record({ name, status: 'warn', durationMs: 0, message });
  return true;
}

function resolveCargoCommand() {
  const cargoExe = process.platform === 'win32' ? 'cargo.exe' : 'cargo';
  const homeCargo = path.join(os.homedir(), '.cargo', 'bin', cargoExe);
  if (fs.existsSync(homeCargo)) return homeCargo;
  return 'cargo';
}

export function runDesktopChecks(reporter, repoRoot = REPO_ROOT) {
  const desktopDir = path.join(repoRoot, 'desktop-app');
  if (!fs.existsSync(desktopDir)) {
    return recordSurfaceStatus(
      reporter,
      'desktop:rust',
      'warn',
      'desktop-app/ directory not present yet; skipping Desktop Rust checks.',
    );
  }

  if (!fs.existsSync(path.join(desktopDir, 'Cargo.toml'))) {
    return recordSurfaceStatus(
      reporter,
      'desktop:rust',
      'fail',
      'desktop-app/ exists but desktop-app/Cargo.toml is missing.',
    );
  }

  const desktopShellDir = path.join(desktopDir, 'crates', 'desktop-shell');
  if (fs.existsSync(desktopShellDir) && !fs.existsSync(path.join(desktopShellDir, 'Cargo.toml'))) {
    return recordSurfaceStatus(
      reporter,
      'desktop:rust',
      'fail',
      'desktop-app/crates/desktop-shell/ exists but desktop-app/crates/desktop-shell/Cargo.toml is missing.',
    );
  }

  const macosTapDir = path.join(desktopDir, 'macos-audio-tap');
  if (fs.existsSync(macosTapDir) && !fs.existsSync(path.join(macosTapDir, 'Package.swift'))) {
    return recordSurfaceStatus(
      reporter,
      'desktop:macos-tap',
      'fail',
      'desktop-app/macos-audio-tap/ exists but desktop-app/macos-audio-tap/Package.swift is missing.',
    );
  }

  const cargoCmd = resolveCargoCommand();
  let ok = true;
  ok =
    runStep(
      'Desktop Rust: Cargo Test',
      'desktop:cargo-test',
      cargoCmd,
      ['test', '--manifest-path', 'desktop-app/Cargo.toml', '--workspace'],
      repoRoot,
      reporter,
    ) && ok;
  ok =
    runStep(
      'Desktop Rust: Cargo Clippy',
      'desktop:cargo-clippy',
      cargoCmd,
      ['clippy', '--manifest-path', 'desktop-app/Cargo.toml', '--all-targets', '--', '-D', 'warnings'],
      repoRoot,
      reporter,
    ) && ok;
  return ok;
}

export function runAppleChecks(reporter, repoRoot = REPO_ROOT, platform = process.platform) {
  const appleDir = path.join(repoRoot, 'apple-app');
  if (!fs.existsSync(appleDir)) {
    return recordSurfaceStatus(
      reporter,
      'apple:swift-test',
      'warn',
      'apple-app/ directory not present yet; skipping Apple Swift checks.',
    );
  }

  if (!fs.existsSync(path.join(appleDir, 'KeyleafCore', 'Package.swift'))) {
    return recordSurfaceStatus(
      reporter,
      'apple:swift-test',
      'fail',
      'apple-app/ exists but apple-app/KeyleafCore/Package.swift is missing.',
    );
  }

  if (fs.existsSync(path.join(appleDir, 'KeyleafIOS')) && !fs.existsSync(path.join(appleDir, 'project.yml'))) {
    return recordSurfaceStatus(
      reporter,
      'apple:project-spec',
      'fail',
      'apple-app/KeyleafIOS/ exists but apple-app/project.yml is missing.',
    );
  }

  if (platform !== 'darwin') {
    return recordSurfaceStatus(
      reporter,
      'apple:swift-test',
      'warn',
      `Apple Swift checks require macOS (current host: ${platform}); skipping local swift test (verified on macos-15 CI).`,
    );
  }

  if (!fs.existsSync('/usr/bin/swift')) {
    return recordSurfaceStatus(
      reporter,
      'apple:swift-test',
      'warn',
      'Swift toolchain is not installed on this host; skipping local swift test.',
    );
  }

  const probe = spawnSync('/usr/bin/swift', ['--version'], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (probe.error || probe.status !== 0) {
    return recordSurfaceStatus(
      reporter,
      'apple:swift-test',
      'warn',
      'Swift toolchain is not installed on this host; skipping local swift test.',
    );
  }

  return runStep(
    'Apple iOS Core: Swift Test',
    'apple:swift-test',
    '/usr/bin/swift',
    ['test', '--package-path', 'apple-app/KeyleafCore'],
    repoRoot,
    reporter,
  );
}

export function runCloudChecks(reporter, repoRoot = REPO_ROOT) {
  const cloudDir = path.join(repoRoot, 'cloud-backbone');
  if (!fs.existsSync(cloudDir)) {
    return recordSurfaceStatus(
      reporter,
      'cloud:backbone',
      'warn',
      'cloud-backbone/ directory not present yet; skipping Cloud Backbone checks.',
    );
  }

  const pkgPath = path.join(cloudDir, 'package.json');
  if (!fs.existsSync(pkgPath) || !fs.statSync(pkgPath).isFile()) {
    return recordSurfaceStatus(
      reporter,
      'cloud:backbone',
      'fail',
      'cloud-backbone/ exists but cloud-backbone/package.json is missing.',
    );
  }

  const tsconfigPath = path.join(cloudDir, 'tsconfig.json');
  if (!fs.existsSync(tsconfigPath) || !fs.statSync(tsconfigPath).isFile()) {
    return recordSurfaceStatus(
      reporter,
      'cloud:backbone',
      'fail',
      'cloud-backbone/ exists but cloud-backbone/tsconfig.json is missing.',
    );
  }

  const migrationsDir = path.join(cloudDir, 'supabase', 'migrations');
  if (!fs.existsSync(migrationsDir) || !fs.statSync(migrationsDir).isDirectory()) {
    return recordSurfaceStatus(
      reporter,
      'cloud:backbone',
      'fail',
      'cloud-backbone/ exists but cloud-backbone/supabase/migrations/ is missing.',
    );
  }

  const hasSqlMigration = fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .some((entry) => entry.isFile() && entry.name.endsWith('.sql'));
  if (!hasSqlMigration) {
    return recordSurfaceStatus(
      reporter,
      'cloud:backbone',
      'fail',
      'cloud-backbone/ exists but cloud-backbone/supabase/migrations/ has no .sql migration files.',
    );
  }

  let ok = runStep(
    'Cloud Backbone: Bun Test',
    'cloud:test',
    'bun',
    ['test'],
    cloudDir,
    reporter,
  );

  const tscBin = path.join(repoRoot, 'web-canvas', 'node_modules', 'typescript', 'bin', 'tsc');
  if (fs.existsSync(tscBin)) {
    ok =
      runStep(
        'Cloud Backbone: TypeScript Typecheck',
        'cloud:typecheck',
        process.execPath,
        [tscBin, '-p', 'cloud-backbone/tsconfig.json', '--noEmit'],
        repoRoot,
        reporter,
      ) && ok;
  } else {
    recordSurfaceStatus(
      reporter,
      'cloud:typecheck',
      'warn',
      'web-canvas/node_modules/typescript/bin/tsc not found; skipping Cloud Backbone tsc typecheck (run `bun install` in web-canvas/).',
    );
  }

  return ok;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const reporter = createReporter(opts.json);
  let ok = true;

  if (opts.checkGitflow) {
    const t0 = Date.now();
    const res = checkGitflowBranch({ allowProtected: opts.allowProtected });
    const durationMs = Date.now() - t0;
    if (res.ok) {
      reporter.log(`[PASS] ${res.message}`);
      reporter.record({ name: 'gitflow:branch', status: 'pass', durationMs, message: res.message });
    } else {
      reporter.error(`[FAIL] ${res.message}`);
      reporter.record({ name: 'gitflow:branch', status: 'fail', durationMs, message: res.message });
      ok = false;
    }

    const onlyGitflow =
      !opts.harness &&
      !opts.contracts &&
      !opts.all &&
      !opts.web &&
      !opts.ext &&
      !opts.e2e &&
      !opts.android &&
      !opts.desktop &&
      !opts.apple &&
      !opts.cloud &&
      !opts.ux &&
      !opts.seam &&
      opts.releaseTag === null;
    if (onlyGitflow) {
      reporter.finish(ok);
    }
  }

  const onlyContracts =
    opts.contracts &&
    !opts.harness &&
    !opts.all &&
    !opts.web &&
    !opts.ext &&
    !opts.e2e &&
    !opts.android &&
    !opts.desktop &&
    !opts.apple &&
    !opts.cloud &&
    !opts.ux &&
    !opts.seam &&
    opts.releaseTag === null;
  if (onlyContracts) {
    reporter.log('\n=== Contracts Manifest, JSON Syntax & Wire-Contract Parity ===');
    const t0 = Date.now();
    const report = runContractsAudit(REPO_ROOT);
    const durationMs = Date.now() - t0;
    for (const w of report.warnings) reporter.warn(`[WARN] ${w}`);
    if (report.ok) {
      const msg = `Contracts audit passed (${report.jsonFilesChecked} JSON files verified)`;
      reporter.log(`[PASS] ${msg}`);
      reporter.record({
        name: 'contracts:audit',
        status: 'pass',
        durationMs,
        message: msg,
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
      });
    } else {
      for (const fail of report.failures) reporter.error(`[FAIL] ${fail}`);
      reporter.record({
        name: 'contracts:audit',
        status: 'fail',
        durationMs,
        details: report.failures,
        ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
      });
      ok = false;
    }
    reporter.finish(ok);
  }

  // Targeted --ux and/or --seam modes (when not requesting full harness/all/surfaces)
  const targetedUxOrSeamOnly =
    (opts.ux || opts.seam) &&
    !opts.harness &&
    !opts.contracts &&
    !opts.all &&
    !opts.web &&
    !opts.ext &&
    !opts.e2e &&
    !opts.android &&
    !opts.desktop &&
    !opts.apple &&
    !opts.cloud &&
    opts.releaseTag === null;

  if (targetedUxOrSeamOnly) {
    const webDir = path.join(REPO_ROOT, 'web-canvas');
    if (opts.ux) {
      ok =
        runStep(
          'Web Canvas: UX Compliance Audit',
          'ux:web-audit',
          'bun',
          ['run', 'test', 'src/workspace-views/uxAudit.test.ts'],
          webDir,
          reporter,
        ) && ok;
      ok =
        runStep(
          'Chrome Extension: MV3 Verification Suite',
          'ux:extension-tests',
          process.execPath,
          ['chrome-extension/extension.test.mjs'],
          REPO_ROOT,
          reporter,
        ) && ok;
    }
    if (opts.seam) {
      ok =
        runStep(
          'Web Canvas: ADR-001 Seam Gates',
          'seam:live-stream-coverage',
          'bun',
          ['run', 'test', 'src/bridge-client/live-browser/liveStreamCoverage.test.ts'],
          webDir,
          reporter,
        ) && ok;
    }
    reporter.log(
      `\n${ok ? '[PASS] All selected Keyleaf verification checks passed.' : '[FAIL] Keyleaf verification failed.'}`,
    );
    reporter.finish(ok);
  }

  // Run fast harness audit (includes contracts + extension.test.mjs + Unicode scan)
  ok = runHarnessAudit(opts.releaseTag, reporter) && ok;
  const harnessRanExt = true;

  const explicitSurface =
    opts.web ||
    opts.ext ||
    opts.e2e ||
    opts.android ||
    opts.desktop ||
    opts.apple ||
    opts.cloud ||
    opts.ux ||
    opts.seam;

  if ((opts.harness || opts.releaseTag !== null) && !opts.all && !explicitSurface) {
    reporter.finish(ok);
  }

  let runWeb = opts.all || opts.web;
  let runExt = opts.all || opts.ext;
  let runE2e = opts.all || opts.e2e;
  const runAndroid = opts.android;
  const runDesktop = opts.desktop;
  const runApple = opts.apple;
  let runCloud = opts.all || opts.cloud;

  if (!opts.all && !explicitSurface) {
    const changed = getChangedFiles();
    reporter.log(`\nChanged files detected: ${changed.length}`);
    const contractsTouched = changed.some((f) => f.startsWith('contracts/'));
    runWeb = contractsTouched || changed.some((f) => f.startsWith('web-canvas/'));
    runExt =
      contractsTouched ||
      changed.some(
        (f) => f.startsWith('chrome-extension/') || f === 'tests/e2e/fixtures/lexicon/ux-rules.ts',
      );
    runE2e = contractsTouched || changed.some((f) => f.startsWith('tests/e2e/'));
    runCloud = contractsTouched || changed.some((f) => f.startsWith('cloud-backbone/'));
    const androidTouched = changed.some((f) => f.startsWith('android-app/'));
    if (androidTouched && !runAndroid) {
      reporter.warn(
        '[WARN] android-app/ changes detected. Run `node scripts/verify.mjs --android` to execute Gradle unit tests.',
      );
    }
    const desktopTouched = changed.some((f) => f.startsWith('desktop-app/'));
    if (desktopTouched && !runDesktop) {
      reporter.warn(
        '[WARN] desktop-app/ changes detected. Run `node scripts/verify.mjs --desktop` to execute Rust tests and clippy.',
      );
    }
    const appleTouched = changed.some((f) => f.startsWith('apple-app/'));
    if (appleTouched && !runApple) {
      reporter.warn(
        '[WARN] apple-app/ changes detected. Run `node scripts/verify.mjs --apple` on macOS to execute Swift tests.',
      );
    }
  }

  if (runWeb) {
    const webDir = path.join(REPO_ROOT, 'web-canvas');
    ok = runStep('Web Canvas: Typecheck', 'web:typecheck', 'bun', ['run', 'typecheck'], webDir, reporter) && ok;
    ok =
      runStep(
        'Web Canvas: Unit, UX Audit & ADR-001 Seam Gates',
        'web:test',
        'bun',
        ['run', 'test'],
        webDir,
        reporter,
      ) && ok;
    ok = runStep('Web Canvas: Production Build', 'web:build', 'bun', ['run', 'build'], webDir, reporter) && ok;
  } else {
    const webDir = path.join(REPO_ROOT, 'web-canvas');
    if (opts.ux) {
      ok =
        runStep(
          'Web Canvas: UX Compliance Audit',
          'ux:web-audit',
          'bun',
          ['run', 'test', 'src/workspace-views/uxAudit.test.ts'],
          webDir,
          reporter,
        ) && ok;
    }
    if (opts.seam) {
      ok =
        runStep(
          'Web Canvas: ADR-001 Seam Gates',
          'seam:live-stream-coverage',
          'bun',
          ['run', 'test', 'src/bridge-client/live-browser/liveStreamCoverage.test.ts'],
          webDir,
          reporter,
        ) && ok;
    }
  }

  if (runExt && !harnessRanExt) {
    ok =
      runStep(
        'Chrome Extension: MV3 Verification Suite',
        'ext:test',
        process.execPath,
        ['chrome-extension/extension.test.mjs'],
        REPO_ROOT,
        reporter,
      ) && ok;
  }

  if (runE2e) {
    const e2eDir = path.join(REPO_ROOT, 'tests', 'e2e');
    ok = runStep('E2E Suite: Typecheck', 'e2e:typecheck', 'bun', ['run', 'typecheck'], e2eDir, reporter) && ok;
  }

  if (runAndroid) {
    ok = runAndroidPreflight(reporter) && ok;
    const androidDir = path.join(REPO_ROOT, 'android-app');
    const gradlew = process.platform === 'win32' ? '.\\gradlew.bat' : './gradlew';
    ok =
      runStep(
        'Android: Gradle Unit Tests',
        'android:unit-tests',
        gradlew,
        [
          ':core-model:test',
          ':notebook-store:testDebugUnitTest',
          ':ai-pipeline:testDebugUnitTest',
          ':audio-playback:testDebugUnitTest',
          ':audio-capture:testDebugUnitTest',
          ':app:testDebugUnitTest',
          '--no-daemon',
          '--console=plain',
        ],
        androidDir,
        reporter,
      ) && ok;
  }

  if (runDesktop) {
    ok = runDesktopChecks(reporter) && ok;
  }

  if (runApple) {
    ok = runAppleChecks(reporter) && ok;
  }

  if (runCloud) {
    ok = runCloudChecks(reporter) && ok;
  }

  reporter.log(
    `\n${ok ? '[PASS] All selected Keyleaf verification checks passed.' : '[FAIL] Keyleaf verification failed.'}`,
  );
  reporter.finish(ok);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
