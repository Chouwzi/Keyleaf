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

function splitShellSegments(cmd) {
  const segments = [];
  let cur = '';
  let quote = null;
  let escape = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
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

function stripQuotedArgs(segment) {
  return segment.replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/'[^']*'/g, "''");
}

function currentGitBranch(cwd) {
  if (process.env.VOICENOTE_GUARD_BRANCH) {
    return process.env.VOICENOTE_GUARD_BRANCH.trim();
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

function evaluateCommand(commandLine, cwd) {
  if (!commandLine || typeof commandLine !== 'string') {
    return { decision: 'allow' };
  }

  const allowDirectPush = /\bALLOW_DIRECT_PUSH=1\b/.test(commandLine);
  const allowDirectCommit = /\bALLOW_DIRECT_COMMIT=1\b/.test(commandLine);
  const segments = splitShellSegments(commandLine);

  for (const rawSeg of segments) {
    const seg = stripQuotedArgs(rawSeg).trim();
    const cleaned = seg.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+|&\s+)+/, '');

    // 1. Catastrophic git directory wipe
    if (/^(?:rm|Remove-Item)\b.*(?:\s|\/|\\)\.git(?:\s|\/|\\|$)/i.test(cleaned)) {
      return {
        decision: 'deny',
        reason: 'Blocked destructive removal of .git repository metadata.',
      };
    }

    // 2. Hard reset directly to protected remote branches
    if (/^git\s+reset\s+--hard\s+origin\/(main|develop)\b/.test(cleaned)) {
      return {
        decision: 'deny',
        reason: 'Blocked destructive git reset --hard against origin/main or origin/develop.',
      };
    }

    // 3. Bypassing local git hooks with --no-verify
    if (/^git\s+(?:commit|push)\b.*\s--no-verify\b/.test(cleaned) || /^git\s+commit\b.*\s-n\b/.test(cleaned)) {
      return {
        decision: 'deny',
        reason: 'Blocked --no-verify: Gitflow and hygiene hooks must not be bypassed by agents.',
      };
    }

    // 4. Direct or force push to main / develop
    if (/^git\s+push\b/.test(cleaned)) {
      const isForce = /\s(-f|--force|--force-with-lease)\b/.test(cleaned);
      const targetsProtected =
        /\s(?:refs\/heads\/)?(?:main|develop)(?:\s|$)/.test(cleaned) ||
        /:(?:refs\/heads\/)?(?:main|develop)(?:\s|$)/.test(cleaned);
      const branch = currentGitBranch(cwd);
      const implicitProtected =
        (branch === 'main' || branch === 'develop') &&
        !/\s--tags\b/.test(cleaned) &&
        !/\s(?:feature|fix|bugfix|chore|docs|refactor|test|release|hotfix|backmerge)\//.test(cleaned);

      if (isForce && (targetsProtected || implicitProtected)) {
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
    }

    // 5. Direct git commit while checked out on main or develop
    if (/^git\s+commit\b/.test(cleaned) && !allowDirectCommit) {
      const branch = currentGitBranch(cwd);
      if ((branch === 'main' || branch === 'develop') && !isMergeInProgress(cwd)) {
        return {
          decision: 'deny',
          reason: `Blocked direct git commit on protected branch '${branch}'. Create a branch first: git checkout -b feature/<slug> origin/develop`,
        };
      }
    }

    // 6. Explicitly staging secret / keystore files
    if (/^git\s+add\b/.test(cleaned)) {
      if (/(?:[\s/\\])(?:\.env(?!\.example)(?:\.\S+)?|local\.properties|[^\s/\\]+\.(?:keystore|jks|p12))(?:\s|$)/i.test(cleaned)) {
        return {
          decision: 'deny',
          reason: 'Blocked staging secret/keystore file (.env, local.properties, *.keystore, *.jks).',
        };
      }
    }
  }

  return { decision: 'allow' };
}

function main() {
  const payload = readPayload();
  const cwd =
    (typeof payload.cwd === 'string' && fs.existsSync(payload.cwd) && payload.cwd) ||
    (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
    FALLBACK_ROOT;

  const args = payload.toolCall?.args ?? {};
  const commandLine = args.CommandLine ?? args.command ?? '';
  const verdict = evaluateCommand(commandLine, cwd);
  process.stdout.write(JSON.stringify(verdict));
}

main();
