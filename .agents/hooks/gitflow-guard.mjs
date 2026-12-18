#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FORBIDDEN_COMMITTED_FILE_PATTERNS,
  PROTECTED_BRANCHES,
} from '../../scripts/hooks/gitflow-rules.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FALLBACK_ROOT = path.resolve(__dirname, '../..');

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);

const DESTRUCTIVE_RM_BINS = new Set(['rm', 'remove-item', 'ri', 'del', 'erase', 'rmdir', 'rd']);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--exec-path',
  '--list-cmds',
]);

const GIT_COMMIT_VALUE_FLAGS = new Set([
  '-m',
  '--message',
  '-F',
  '--file',
  '-C',
  '--reuse-message',
  '-c',
  '--reedit-message',
  '--fixup',
  '--squash',
  '-t',
  '--template',
  '--author',
  '--date',
  '--cleanup',
  '--trailer',
  '--pathspec-from-file',
]);

const GIT_PUSH_VALUE_FLAGS = new Set([
  '-o',
  '--push-option',
  '--repo',
  '--receive-pack',
  '--exec',
]);

const GIT_ADD_VALUE_FLAGS = new Set(['--pathspec-from-file']);

const MAX_UNWRAP_DEPTH = 8;

function readPayload() {
  try {
    const raw = fs.readFileSync(0, 'utf8').trim();
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

export function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];

    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }

    if (quote === '"') {
      if (ch === '\\' && i + 1 < cmd.length) {
        const next = cmd[i + 1];
        if (next === '"' || next === '\\') {
          cur += ch + next;
          i += 1;
          continue;
        }
      }
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }

    // Outside quotes
    if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1];
      if (next === '"' || next === "'" || next === ';' || next === '|' || next === '&') {
        cur += ch + next;
        i += 1;
        continue;
      }
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }

    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }

  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

export function tokenizeSegment(segment) {
  const tokens = [];
  let i = 0;
  const len = segment.length;

  while (i < len) {
    while (i < len && /\s/.test(segment[i])) i += 1;
    if (i >= len) break;

    const start = i;
    let value = '';
    let quoted = false;
    let quote = null;

    while (i < len) {
      const ch = segment[i];

      if (quote === "'") {
        if (ch === "'") {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }

      if (quote === '"') {
        if (ch === '\\' && i + 1 < len) {
          const next = segment[i + 1];
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            value += next;
            i += 2;
            continue;
          }
        }
        if (ch === '"') {
          quote = null;
          i += 1;
          continue;
        }
        value += ch;
        i += 1;
        continue;
      }

      // Unquoted
      if (/\s/.test(ch)) break;

      if (ch === '"' || ch === "'") {
        quote = ch;
        quoted = true;
        i += 1;
        continue;
      }

      if (ch === '\\' && i + 1 < len) {
        const next = segment[i + 1];
        if (next === '"' || next === "'" || next === ' ') {
          value += next;
          i += 2;
          continue;
        }
      }

      value += ch;
      i += 1;
    }

    tokens.push({
      value,
      raw: segment.slice(start, i),
      quoted,
    });
  }

  return tokens;
}

function normalizeBinaryName(tokenValue) {
  if (!tokenValue) return '';
  const base = path.win32.basename(tokenValue).toLowerCase();
  return base.endsWith('.exe') ? base.slice(0, -4) : base;
}

function normalizeForCompare(targetPath) {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isPathInsideDir(targetPath, dirPath) {
  if (!dirPath || typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const normTarget = normalizeForCompare(targetPath);
  const normDir = normalizeForCompare(dirPath.trim());
  if (normTarget === normDir) return true;
  const prefix = normDir.endsWith(path.sep) ? normDir : `${normDir}${path.sep}`;
  return normTarget.startsWith(prefix);
}

function findNearestExistingDir(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // Continue walking up if stat fails.
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function resolveGitToplevel(dir) {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function currentGitBranch(cwd) {
  const override = process.env.KEYLEAF_GUARD_BRANCH || process.env.VOICENOTE_GUARD_BRANCH;
  if (override && override.trim()) {
    return override.trim();
  }
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch {
    return '';
  }
}

function isMergeInProgress(cwd) {
  try {
    const gitDir = execFileSync('git', ['rev-parse', '--git-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return fs.existsSync(path.resolve(cwd, gitDir, 'MERGE_HEAD'));
  } catch {
    return false;
  }
}

function stripLeadingEnvAndCallOps(tokens) {
  let idx = 0;
  let allowDirectPush = false;
  let allowDirectCommit = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];

    // PowerShell call operator `&` or POSIX `command` / `exec`
    if (!tok.quoted && (tok.value === '&' || tok.value === 'command' || tok.value === 'exec')) {
      idx += 1;
      continue;
    }

    // POSIX `env` prefix
    if (!tok.quoted && normalizeBinaryName(tok.value) === 'env') {
      idx += 1;
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
        idx += 1;
      }
      continue;
    }

    // Leading KEY=VALUE assignment on this segment ONLY
    const envMatch = !tok.quoted && tok.value.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (envMatch) {
      const [, key, rawVal] = envMatch;
      const val = rawVal.replace(/^(['"])(.*)\1$/, '$2');
      if (key === 'ALLOW_DIRECT_PUSH' && val === '1') allowDirectPush = true;
      if (key === 'ALLOW_DIRECT_COMMIT' && val === '1') allowDirectCommit = true;
      idx += 1;
      continue;
    }

    break;
  }

  return {
    cmdTokens: tokens.slice(idx),
    allowDirectPush,
    allowDirectCommit,
  };
}

function unwrapNestedShellCommand(cmdTokens) {
  if (cmdTokens.length < 2) return null;
  const bin = normalizeBinaryName(cmdTokens[0].value);

  // PowerShell: pwsh / powershell
  if (bin === 'pwsh' || bin === 'powershell') {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const arg = cmdTokens[i].value;
      const lower = arg.toLowerCase();
      if (/^-(?:c|co|com|comm|comma|comman|command)$/.test(lower)) {
        const rest = cmdTokens.slice(i + 1);
        if (rest.length === 0) return null;
        if (rest.length === 1) return rest[0].value;
        return rest.map((t) => t.raw).join(' ');
      }
      if (/^-(?:e|ec|en|enc|enco|encod|encode|encoded|encodedc|encodedco|encodedcom|encodedcomm|encodedcomma|encodedcomman|encodedcommand)$/.test(lower)) {
        const encoded = cmdTokens[i + 1]?.value;
        if (!encoded) return null;
        try {
          return Buffer.from(encoded, 'base64').toString('utf16le');
        } catch {
          return null;
        }
      }
      // Flags that consume one value argument
      if (
        lower === '-executionpolicy' ||
        lower === '-ep' ||
        lower === '-windowstyle' ||
        lower === '-w' ||
        lower === '-workingdirectory' ||
        lower === '-wd' ||
        lower === '-inputformat' ||
        lower === '-outputformat' ||
        lower === '-settingsfile' ||
        lower === '-configurationname'
      ) {
        i += 1;
      }
    }
    return null;
  }

  // Windows cmd.exe: cmd /c ... or cmd /k ...
  if (bin === 'cmd') {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const lower = cmdTokens[i].value.toLowerCase();
      if (lower === '/c' || lower === '/k') {
        const rest = cmdTokens.slice(i + 1);
        if (rest.length === 0) return null;
        if (rest.length === 1) return rest[0].value;
        return rest.map((t) => t.raw).join(' ');
      }
    }
    return null;
  }

  // POSIX shells: bash / sh / zsh / dash / ash
  if (bin === 'bash' || bin === 'sh' || bin === 'zsh' || bin === 'dash' || bin === 'ash') {
    for (let i = 1; i < cmdTokens.length; i += 1) {
      const arg = cmdTokens[i].value;
      if (arg === '--') break;
      if (arg === '-o' || arg === '+o') {
        i += 1;
        continue;
      }
      if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)) {
        return cmdTokens[i + 1]?.value ?? null;
      }
    }
    return null;
  }

  return null;
}

function isGitMetadataPath(rawPath) {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return (
    normalized === '.git' ||
    normalized.startsWith('.git/') ||
    normalized.endsWith('/.git') ||
    normalized.includes('/.git/')
  );
}

function isHooksPathConfig(configSpec) {
  if (!configSpec || typeof configSpec !== 'string') return false;
  const key = configSpec.split('=')[0].trim().toLowerCase();
  return key === 'core.hookspath';
}

function parseGitInvocation(cmdTokens, baseCwd) {
  let idx = 1;
  let effectiveCwd = baseCwd;
  let setsHooksPath = false;

  while (idx < cmdTokens.length) {
    const val = cmdTokens[idx].value;
    if (val === '--') {
      idx += 1;
      break;
    }
    if (!val.startsWith('-')) break;

    if (val === '-C') {
      const dir = cmdTokens[idx + 1]?.value;
      if (dir) effectiveCwd = path.resolve(effectiveCwd, dir);
      idx += 2;
      continue;
    }
    if (val.startsWith('-C') && val.length > 2) {
      effectiveCwd = path.resolve(effectiveCwd, val.slice(2));
      idx += 1;
      continue;
    }

    if (val === '-c' || val === '--config-env') {
      const cfg = cmdTokens[idx + 1]?.value ?? '';
      if (isHooksPathConfig(cfg)) setsHooksPath = true;
      idx += 2;
      continue;
    }
    if (val.startsWith('-c') && val.length > 2) {
      if (isHooksPathConfig(val.slice(2))) setsHooksPath = true;
      idx += 1;
      continue;
    }
    if (val.startsWith('--config-env=')) {
      if (isHooksPathConfig(val.slice('--config-env='.length))) setsHooksPath = true;
      idx += 1;
      continue;
    }

    if (GIT_GLOBAL_VALUE_FLAGS.has(val)) {
      idx += 2;
      continue;
    }
    if (val.includes('=')) {
      idx += 1;
      continue;
    }

    // Boolean global flag (e.g. --no-pager, -p, --bare)
    idx += 1;
  }

  const subcommand = cmdTokens[idx]?.value ?? '';
  const subArgs = cmdTokens.slice(idx + 1);
  return { subcommand, subArgs, effectiveCwd, setsHooksPath };
}

function stripHeadsPrefix(ref) {
  return ref.replace(/^refs\/heads\//, '');
}

function evaluateGitCommit(subArgs, effectiveCwd, allowDirectCommit, setsHooksPath) {
  if (setsHooksPath) {
    return {
      decision: 'deny',
      reason: 'Blocked -c core.hooksPath override on git commit: Gitflow and hygiene hooks must not be bypassed.',
    };
  }

  let afterDoubleDash = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const val = subArgs[i].value;
    if (afterDoubleDash) continue;
    if (val === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (val === '--no-verify') {
      return {
        decision: 'deny',
        reason: 'Blocked --no-verify: Gitflow and hygiene hooks must not be bypassed by agents.',
      };
    }
    if (GIT_COMMIT_VALUE_FLAGS.has(val)) {
      i += 1;
      continue;
    }
    if (val.startsWith('--')) continue;

    // Inspect short flag cluster (e.g. -n, -anm, -am"msg")
    if (val.startsWith('-') && val.length > 1) {
      for (let c = 1; c < val.length; c += 1) {
        const ch = val[c];
        if (ch === 'n') {
          return {
            decision: 'deny',
            reason: 'Blocked -n (--no-verify): Gitflow and hygiene hooks must not be bypassed by agents.',
          };
        }
        // Short flags that consume the remainder of the token (or next token) as value
        if (ch === 'm' || ch === 'F' || ch === 'C' || ch === 'c' || ch === 't') {
          if (c === val.length - 1) {
            i += 1;
          }
          break;
        }
      }
    }
  }

  if (!allowDirectCommit) {
    const branch = currentGitBranch(effectiveCwd);
    if (PROTECTED_BRANCHES.has(branch) && !isMergeInProgress(effectiveCwd)) {
      return {
        decision: 'deny',
        reason: `Blocked direct git commit on protected branch '${branch}'. Create a branch first: git checkout -b feature/<slug> origin/develop`,
      };
    }
  }

  return { decision: 'allow' };
}

function evaluateGitPush(subArgs, effectiveCwd, allowDirectPush, setsHooksPath) {
  if (setsHooksPath) {
    return {
      decision: 'deny',
      reason: 'Blocked -c core.hooksPath override on git push: Gitflow and hygiene hooks must not be bypassed.',
    };
  }

  let isForceFlag = false;
  let isDeleteFlag = false;
  let isTagsFlag = false;
  let pushesAll = false;
  let hasRepoFlag = false;
  const positionals = [];

  let afterDoubleDash = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const val = subArgs[i].value;
    if (afterDoubleDash) {
      positionals.push(val);
      continue;
    }
    if (val === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (val === '--no-verify') {
      return {
        decision: 'deny',
        reason: 'Blocked --no-verify: Gitflow and hygiene hooks must not be bypassed by agents.',
      };
    }
    if (val === '--force' || val === '--force-with-lease' || val.startsWith('--force-with-lease=') || val === '--force-if-includes') {
      isForceFlag = true;
      continue;
    }
    if (val === '--delete') {
      isDeleteFlag = true;
      continue;
    }
    if (val === '--tags') {
      isTagsFlag = true;
      continue;
    }
    if (val === '--all' || val === '--mirror') {
      pushesAll = true;
      continue;
    }
    if (val === '--repo' || val.startsWith('--repo=')) {
      hasRepoFlag = true;
      if (val === '--repo') i += 1;
      continue;
    }
    if (GIT_PUSH_VALUE_FLAGS.has(val)) {
      i += 1;
      continue;
    }
    if (val.startsWith('--')) continue;

    if (val.startsWith('-') && val.length > 1) {
      for (let c = 1; c < val.length; c += 1) {
        const ch = val[c];
        if (ch === 'f') isForceFlag = true;
        if (ch === 'd') isDeleteFlag = true;
        if (ch === 'o') {
          if (c === val.length - 1) i += 1;
          break;
        }
      }
      continue;
    }

    positionals.push(val);
  }

  let refspecs = [];
  if (hasRepoFlag) {
    refspecs = positionals;
  } else if (positionals.length >= 2) {
    refspecs = positionals.slice(1);
  } else if (positionals.length === 1) {
    const only = positionals[0];
    if (only.includes(':') || only.startsWith('+')) {
      refspecs = [only];
    }
  }

  const branch = currentGitBranch(effectiveCwd);
  let targetsProtected = pushesAll;
  let hasForceRefspec = false;
  let deletesProtected = false;

  for (const rawRef of refspecs) {
    let ref = rawRef;
    let forcedThisRef = false;
    if (ref.startsWith('+')) {
      forcedThisRef = true;
      ref = ref.slice(1);
    }

    if (ref.includes(':')) {
      const colonIdx = ref.indexOf(':');
      const src = ref.slice(0, colonIdx);
      const dst = ref.slice(colonIdx + 1);
      const dstBranch = stripHeadsPrefix(dst);
      const srcBranch = stripHeadsPrefix(src);
      const hitsProtected =
        PROTECTED_BRANCHES.has(dstBranch) ||
        (dst === '' && PROTECTED_BRANCHES.has(srcBranch));
      if (hitsProtected) {
        targetsProtected = true;
        if (forcedThisRef) hasForceRefspec = true;
        if (src === '') deletesProtected = true;
      }
    } else {
      const refBranch = stripHeadsPrefix(ref);
      const hitsProtected =
        PROTECTED_BRANCHES.has(refBranch) ||
        ((ref === 'HEAD' || ref === '@') && PROTECTED_BRANCHES.has(branch));
      if (hitsProtected) {
        targetsProtected = true;
        if (forcedThisRef) hasForceRefspec = true;
        if (isDeleteFlag) deletesProtected = true;
      }
    }
  }

  const implicitProtected =
    PROTECTED_BRANCHES.has(branch) && !isTagsFlag && refspecs.length === 0;

  if (deletesProtected) {
    return {
      decision: 'deny',
      reason: 'Blocked deleting protected Gitflow branch (main/develop) on remote.',
    };
  }

  if ((isForceFlag || hasForceRefspec) && (targetsProtected || implicitProtected)) {
    return {
      decision: 'deny',
      reason: 'Blocked force-push to protected Gitflow branch (main/develop).',
    };
  }

  if (!allowDirectPush && (targetsProtected || implicitProtected)) {
    return {
      decision: 'deny',
      reason:
        'Blocked direct git push to main/develop. Push a Gitflow branch and open a Pull Request instead.',
    };
  }

  return { decision: 'allow' };
}

function evaluateGitReset(subArgs) {
  let isHard = false;
  let targetsOriginProtected = false;

  for (const tok of subArgs) {
    const val = tok.value;
    if (val === '--hard') {
      isHard = true;
    } else if (/^(?:refs\/remotes\/)?origin\/(main|develop)$/.test(val)) {
      targetsOriginProtected = true;
    }
  }

  if (isHard && targetsOriginProtected) {
    return {
      decision: 'deny',
      reason: 'Blocked destructive git reset --hard against origin/main or origin/develop.',
    };
  }

  return { decision: 'allow' };
}

function evaluateGitAdd(subArgs) {
  let afterDoubleDash = false;
  for (let i = 0; i < subArgs.length; i += 1) {
    const val = subArgs[i].value;
    if (!afterDoubleDash) {
      if (val === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (GIT_ADD_VALUE_FLAGS.has(val)) {
        i += 1;
        continue;
      }
      if (val.startsWith('-')) continue;
    }

    const normalized = val.replace(/\\/g, '/');
    for (const pat of FORBIDDEN_COMMITTED_FILE_PATTERNS) {
      if (pat.test(normalized)) {
        return {
          decision: 'deny',
          reason: `Blocked staging forbidden sensitive/secret file '${val}' (.env, local.properties, *.keystore|jks|p12|pfx, id_rsa).`,
        };
      }
    }
  }

  return { decision: 'allow' };
}

export function evaluateCommand(commandLine, cwd, depth = 0) {
  if (!commandLine || typeof commandLine !== 'string') {
    return { decision: 'allow' };
  }
  if (depth > MAX_UNWRAP_DEPTH) {
    return {
      decision: 'deny',
      reason: 'Blocked excessively nested shell invocation.',
    };
  }

  const segments = splitShellSegments(commandLine);

  for (const rawSeg of segments) {
    const tokens = tokenizeSegment(rawSeg);
    if (tokens.length === 0) continue;

    const { cmdTokens, allowDirectPush, allowDirectCommit } = stripLeadingEnvAndCallOps(tokens);
    if (cmdTokens.length === 0) continue;

    // Recursively unwrap nested shell invocations (pwsh/powershell/cmd/bash/sh)
    const nested = unwrapNestedShellCommand(cmdTokens);
    if (nested) {
      const nestedVerdict = evaluateCommand(nested, cwd, depth + 1);
      if (nestedVerdict.decision === 'deny') {
        return nestedVerdict;
      }
      continue;
    }

    const bin = normalizeBinaryName(cmdTokens[0].value);

    // 1. Catastrophic git directory wipe
    if (DESTRUCTIVE_RM_BINS.has(bin)) {
      for (let i = 1; i < cmdTokens.length; i += 1) {
        const val = cmdTokens[i].value;
        if (val.startsWith('-') || (bin === 'rmdir' && val.startsWith('/')) || (bin === 'rd' && val.startsWith('/'))) {
          continue;
        }
        if (isGitMetadataPath(val)) {
          return {
            decision: 'deny',
            reason: 'Blocked destructive removal of .git repository metadata.',
          };
        }
      }
      continue;
    }

    // 2. Git invocations (with full binary normalization + global flag walking)
    if (bin === 'git') {
      const { subcommand, subArgs, effectiveCwd, setsHooksPath } = parseGitInvocation(cmdTokens, cwd);

      if (subcommand === 'reset') {
        const v = evaluateGitReset(subArgs);
        if (v.decision === 'deny') return v;
      } else if (subcommand === 'commit') {
        const v = evaluateGitCommit(subArgs, effectiveCwd, allowDirectCommit, setsHooksPath);
        if (v.decision === 'deny') return v;
      } else if (subcommand === 'push') {
        const v = evaluateGitPush(subArgs, effectiveCwd, allowDirectPush, setsHooksPath);
        if (v.decision === 'deny') return v;
      } else if (subcommand === 'add') {
        const v = evaluateGitAdd(subArgs);
        if (v.decision === 'deny') return v;
      }
    }
  }

  return { decision: 'allow' };
}

export function evaluateFileWrite(payload, cwd) {
  const args = payload?.toolCall?.args ?? payload?.tool_input ?? {};
  const rawTarget = args.Path ?? args.TargetFile ?? args.file_path ?? args.path ?? '';
  if (!rawTarget || typeof rawTarget !== 'string' || !rawTarget.trim()) {
    return { decision: 'allow' };
  }

  const absTarget = path.resolve(cwd, rawTarget.trim());

  // Immediately allow Antigravity artifacts and transcript scratch areas
  if (isPathInsideDir(absTarget, payload?.artifactDirectoryPath)) {
    return { decision: 'allow' };
  }
  if (typeof payload?.transcriptPath === 'string' && payload.transcriptPath.trim()) {
    if (isPathInsideDir(absTarget, path.dirname(payload.transcriptPath.trim()))) {
      return { decision: 'allow' };
    }
  }

  // Walk up from target's parent dir to resolve git repo & branch in THAT worktree
  const existingDir = findNearestExistingDir(path.dirname(absTarget));
  if (!existingDir) {
    return { decision: 'allow' };
  }

  const toplevel = resolveGitToplevel(existingDir);
  if (!toplevel || !isPathInsideDir(absTarget, toplevel)) {
    return { decision: 'allow' };
  }

  const relPosix = path.relative(toplevel, absTarget).replace(/\\/g, '/');

  for (const pat of FORBIDDEN_COMMITTED_FILE_PATTERNS) {
    if (pat.test(relPosix)) {
      return {
        decision: 'deny',
        reason: `Blocked writing forbidden sensitive/secret file '${relPosix}' inside repository.`,
      };
    }
  }

  const branch = currentGitBranch(existingDir);
  if (PROTECTED_BRANCHES.has(branch) && !isMergeInProgress(existingDir)) {
    return {
      decision: 'deny',
      reason: `Blocked file write to '${relPosix}' on protected branch '${branch}'. Create a Gitflow branch first: git checkout -b feature/<slug> origin/develop`,
    };
  }

  return { decision: 'allow' };
}

export function evaluatePayload(payload) {
  const cwd =
    (typeof payload?.cwd === 'string' && fs.existsSync(payload.cwd) && payload.cwd) ||
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
    FALLBACK_ROOT;

  const toolName = payload?.toolCall?.name ?? payload?.tool_name ?? '';
  const args = payload?.toolCall?.args ?? payload?.tool_input ?? {};

  if (FILE_WRITE_TOOLS.has(toolName)) {
    return evaluateFileWrite(payload, cwd);
  }

  const commandLine = args.CommandLine ?? args.command ?? '';
  if (commandLine) {
    return evaluateCommand(commandLine, cwd);
  }

  return { decision: 'allow' };
}

function main() {
  try {
    const payload = readPayload();
    const verdict = evaluatePayload(payload);
    process.stdout.write(JSON.stringify(verdict));
  } catch {
    process.stdout.write(JSON.stringify({ decision: 'allow' }));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
