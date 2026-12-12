#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { isPathInsideDir } from '../.agents/hooks/gitflow-guard.mjs';
import { bumpVersionContent } from './bump-version.mjs';
import { getStagedBlobSize, inspectStagedEntry } from './hooks/pre-commit.mjs';
import { validatePushRefs } from './hooks/pre-push.mjs';
import {
  checkGitflowBranch,
  checkWireContractSync,
  checkWireContractSyncDetailed,
  extractBacktickedRepoPaths,
  extractEnvironmentScriptRef,
  getChangedFiles,
  isAgentInstructionFile,
  readVersionFromContent,
  resolveEnvInstallScriptRel,
  runContractsAudit,
  scanHiddenUnicode,
  validateEnvironmentJson,
  validateHooksJson,
} from './verify.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const GUARD_SCRIPT = path.join(REPO_ROOT, '.agents', 'hooks', 'gitflow-guard.mjs');

function runGuardPayload(payload, envOverrides = {}) {
  const env = { ...process.env };
  delete env.KEYLEAF_GUARD_BRANCH;
  delete env.VOICENOTE_GUARD_BRANCH;
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync(process.execPath, [GUARD_SCRIPT], {
    cwd: path.join(REPO_ROOT, '.agents'),
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env,
  });
  assert.equal(res.status, 0, `gitflow-guard exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function runGuard(commandLine, branch = 'feature/test-branch', envKey = 'KEYLEAF_GUARD_BRANCH') {
  return runGuardPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: REPO_ROOT,
      toolCall: {
        id: 'test-call',
        name: 'run_command',
        args: { CommandLine: commandLine },
      },
    },
    { [envKey]: branch },
  );
}

function runFileGuard(toolName, args, extraPayload = {}, envOverrides = { KEYLEAF_GUARD_BRANCH: 'feature/test-branch' }) {
  return runGuardPayload(
    {
      hookEventName: 'PreToolUse',
      cwd: REPO_ROOT,
      ...extraPayload,
      toolCall: {
        id: 'test-file-call',
        name: toolName,
        args,
      },
    },
    envOverrides,
  );
}

function runCommitMsg(message) {
  const tmpFile = path.join(os.tmpdir(), `keyleaf-commit-msg-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  fs.writeFileSync(tmpFile, message, 'utf8');
  try {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'hooks', 'commit-msg.mjs'), tmpFile], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    return res.status;
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function gitIn(dir, args) {
  return execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(branch = 'develop') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-git-test-'));
  gitIn(dir, ['init', '-b', branch]);
  gitIn(dir, ['config', 'user.email', 'test@keyleaf.local']);
  gitIn(dir, ['config', 'user.name', 'Keyleaf Test']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# Temp Repo\n', 'utf8');
  gitIn(dir, ['add', 'README.md']);
  gitIn(dir, ['commit', '-m', 'chore: init temp repo']);
  return dir;
}

test('Antigravity SessionStart hook returns valid protojson injectSteps with Keyleaf banner', () => {
  const script = path.join(REPO_ROOT, '.agents', 'hooks', 'session-context.mjs');
  const res = spawnSync(process.execPath, [script], {
    cwd: path.join(REPO_ROOT, '.agents'),
    input: JSON.stringify({ hookEventName: 'SessionStart', cwd: REPO_ROOT }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
  assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes('[Keyleaf Harness]'));
});

test('gitflow-guard denies force push, direct push, +refspec, and remote deletion of main/develop', () => {
  assert.equal(runGuard('git push --force origin main').decision, 'deny');
  assert.equal(runGuard('git push -f origin develop').decision, 'deny');
  assert.equal(runGuard('git push -uf origin main').decision, 'deny');
  assert.equal(runGuard('git push --force-with-lease origin main').decision, 'deny');
  assert.equal(runGuard('git push --force-with-lease=main origin main').decision, 'deny');
  assert.equal(runGuard('git push --force-if-includes origin develop').decision, 'deny');

  assert.equal(runGuard('git push origin main').decision, 'deny');
  assert.equal(runGuard('git push origin develop').decision, 'deny');
  assert.equal(runGuard('git push origin HEAD:main').decision, 'deny');
  assert.equal(runGuard('git push origin HEAD:refs/heads/develop').decision, 'deny');

  // Refspec + force push and :branch delete bypasses (including with ALLOW_DIRECT_PUSH=1)
  assert.equal(runGuard('git push origin +main').decision, 'deny');
  assert.equal(runGuard('git push origin +HEAD:main').decision, 'deny');
  assert.equal(runGuard('git push origin +HEAD:refs/heads/develop').decision, 'deny');
  assert.equal(runGuard('git push origin :main').decision, 'deny');
  assert.equal(runGuard('git push origin :develop').decision, 'deny');
  assert.equal(runGuard('git push --delete origin main').decision, 'deny');
  assert.equal(runGuard('git push --all origin').decision, 'deny');
  assert.equal(runGuard('ALLOW_DIRECT_PUSH=1 git push origin +main').decision, 'deny');
  assert.equal(runGuard('ALLOW_DIRECT_PUSH=1 git push --force origin develop').decision, 'deny');

  // Implicit push while checked out on develop
  assert.equal(runGuard('git push', 'develop').decision, 'deny');
  assert.equal(runGuard('git push origin', 'develop').decision, 'deny');
  assert.equal(runGuard('git push origin HEAD', 'develop').decision, 'deny');
});

test('gitflow-guard denies --no-verify, combined short flags (-anm), -c core.hooksPath, binary & global flag bypasses', () => {
  assert.equal(runGuard('git commit --no-verify -m "feat: bypass"').decision, 'deny');
  assert.equal(runGuard('git commit -n -m "feat: bypass"').decision, 'deny');
  assert.equal(runGuard('git commit -anm "feat: combined short flag bypass"').decision, 'deny');
  assert.equal(runGuard('git push --no-verify origin feature/test').decision, 'deny');

  // -c core.hooksPath bypasses on commit/push
  assert.equal(runGuard('git -c core.hooksPath=/dev/null commit -m "feat: bypass"').decision, 'deny');
  assert.equal(runGuard('git -c core.hookspath="" push origin feature/test').decision, 'deny');
  assert.equal(runGuard('git -c "core.hooksPath=/tmp/empty" commit -m "feat: bypass"').decision, 'deny');
  assert.equal(runGuard('git --config-env=core.hooksPath=EMPTY commit -m "feat: bypass"').decision, 'deny');

  // Normalized git.exe / full path + global flags
  assert.equal(runGuard('git.exe --no-pager push -f origin main').decision, 'deny');
  assert.equal(runGuard('"C:\\Program Files\\Git\\cmd\\git.exe" -C . commit -anm "bypass"').decision, 'deny');
  assert.equal(runGuard('& git.exe --no-pager reset --hard origin/main').decision, 'deny');
  assert.equal(runGuard('git reset --hard origin/develop').decision, 'deny');
});

test('gitflow-guard recursively unwraps nested pwsh, powershell, cmd, bash, and sh invocations', () => {
  assert.equal(runGuard('pwsh -NoProfile -Command "git push --force origin main"').decision, 'deny');
  assert.equal(runGuard('powershell -c \'git -c core.hooksPath=/tmp commit -m "bypass"\'').decision, 'deny');
  assert.equal(runGuard('cmd /c "git add .env.local"').decision, 'deny');
  assert.equal(runGuard('cmd.exe /c git push -f origin develop').decision, 'deny');
  assert.equal(runGuard('bash -c "git push origin +HEAD:main"').decision, 'deny');
  assert.equal(runGuard('/bin/sh -lc "git commit -anm bypass"').decision, 'deny');

  const encoded = Buffer.from('git push --force origin main', 'utf16le').toString('base64');
  assert.equal(runGuard(`pwsh -EncodedCommand ${encoded}`).decision, 'deny');

  // Safe wrapped command remains allowed
  assert.equal(runGuard('pwsh -NoProfile -c "git status -sb"').decision, 'allow');
});

test('gitflow-guard scopes ALLOW_DIRECT_*=1 strictly to leading env vars on the target segment', () => {
  assert.equal(runGuard('git commit -m "feat: direct commit"', 'main').decision, 'deny');
  assert.equal(runGuard('git commit -m "feat: direct commit"', 'develop', 'VOICENOTE_GUARD_BRANCH').decision, 'deny');

  // Non-leading ALLOW_DIRECT_*=1 must NOT unlock subsequent commands
  assert.equal(runGuard('echo ALLOW_DIRECT_COMMIT=1 && git commit -m "feat: sneak"', 'develop').decision, 'deny');
  assert.equal(runGuard('git commit -m "ALLOW_DIRECT_COMMIT=1"', 'develop').decision, 'deny');
  assert.equal(runGuard('echo ALLOW_DIRECT_PUSH=1 && git push origin main').decision, 'deny');

  // Leading env assignment on that exact segment is allowed for intentional admin sync (still never force)
  assert.equal(runGuard('ALLOW_DIRECT_COMMIT=1 git commit -m "chore: sync"', 'develop').decision, 'allow');
  assert.equal(runGuard('ALLOW_DIRECT_PUSH=1 git push origin develop', 'develop').decision, 'allow');
});

test('gitflow-guard denies staging secrets via FORBIDDEN_COMMITTED_FILE_PATTERNS and destructive .git removal', () => {
  assert.equal(runGuard('git add .env').decision, 'deny');
  assert.equal(runGuard('git add ".env.production"').decision, 'deny');
  assert.equal(runGuard('git add android-app/local.properties').decision, 'deny');
  assert.equal(runGuard('git add certs/release.keystore').decision, 'deny');
  assert.equal(runGuard('git add certs/signing.pfx').decision, 'deny');
  assert.equal(runGuard('git add certs/cert.p12').decision, 'deny');
  assert.equal(runGuard('git add .ssh/id_rsa').decision, 'deny');
  assert.equal(runGuard('git add .ssh/id_rsa.pub').decision, 'deny');

  assert.equal(runGuard('rm -rf .git').decision, 'deny');
  assert.equal(runGuard('Remove-Item -Recurse -Force .\\.git').decision, 'deny');
});

test('gitflow-guard allows normal feature workflow and quoted mentions', () => {
  assert.equal(runGuard('git push -u origin feature/my-ui-widget', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(runGuard('git push origin HEAD:feature/my-ui-widget', 'develop').decision, 'allow');
  assert.equal(runGuard('git push --tags origin', 'main').decision, 'allow');
  assert.equal(runGuard('git add .env.example', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(
    runGuard('git commit -m "docs: explain why git push --force origin main is blocked"', 'feature/my-ui-widget')
      .decision,
    'allow',
  );
  assert.equal(runGuard('git commit -m "-n"', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(runGuard('git commit -mnotes', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(runGuard('echo "never run git push origin main"', 'develop').decision, 'allow');
});

test('gitflow-guard file-write gating allows artifacts/transcript/out-of-repo writes and checks target worktree branch', () => {
  const fakeArtifactDir = path.join(os.tmpdir(), 'keyleaf-brain-artifacts', 'conv-123');
  const fakeTranscriptDir = path.join(os.tmpdir(), 'keyleaf-transcripts', 'conv-123');

  // Boundary check helper prevents prefix-collision bypasses
  assert.equal(isPathInsideDir(path.join(fakeArtifactDir, 'plan.md'), fakeArtifactDir), true);
  assert.equal(isPathInsideDir(`${fakeArtifactDir}-other${path.sep}plan.md`, fakeArtifactDir), false);

  // Writes inside artifactDirectoryPath or transcriptPath dir are allowed even on main
  assert.equal(
    runFileGuard(
      'write_file',
      { Path: path.join(fakeArtifactDir, 'implementation_plan.md') },
      { artifactDirectoryPath: fakeArtifactDir },
      { KEYLEAF_GUARD_BRANCH: 'main' },
    ).decision,
    'allow',
  );
  assert.equal(
    runFileGuard(
      'edit_file',
      { Path: path.join(fakeTranscriptDir, 'notes.md') },
      { transcriptPath: path.join(fakeTranscriptDir, 'transcript.jsonl') },
      { KEYLEAF_GUARD_BRANCH: 'develop' },
    ).decision,
    'allow',
  );

  // Empty path is allowed
  assert.equal(
    runFileGuard('write_file', {}, {}, { KEYLEAF_GUARD_BRANCH: 'main' }).decision,
    'allow',
  );

  // Out-of-repo temp dir is allowed even when branch override is develop
  const nonRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-non-repo-'));
  try {
    assert.equal(
      runFileGuard(
        'write_file',
        { Path: path.join(nonRepoDir, 'scratch.txt') },
        {},
        { KEYLEAF_GUARD_BRANCH: 'develop' },
      ).decision,
      'allow',
    );
  } finally {
    fs.rmSync(nonRepoDir, { recursive: true, force: true });
  }

  // Secret filenames denied across all tool arg path keys; .env.example allowed on feature branch
  assert.equal(
    runFileGuard('write_file', { Path: path.join(REPO_ROOT, '.env.local') }).decision,
    'deny',
  );
  assert.equal(
    runFileGuard('write_to_file', { TargetFile: path.join(REPO_ROOT, 'android-app', 'local.properties') }).decision,
    'deny',
  );
  assert.equal(
    runFileGuard('replace_file_content', { file_path: path.join(REPO_ROOT, 'cert.pfx') }).decision,
    'deny',
  );
  assert.equal(
    runFileGuard('multi_replace_file_content', { path: path.join(REPO_ROOT, 'id_rsa') }).decision,
    'deny',
  );
  assert.equal(
    runFileGuard('write_file', { Path: path.join(REPO_ROOT, '.env.example') }).decision,
    'allow',
  );

  // Real worktree branch isolation: cwd on develop, target file in feature/* worktree -> ALLOW; target in develop -> DENY
  const developRepo = initTempGitRepo('develop');
  const featureWorktree = path.join(os.tmpdir(), `keyleaf-wt-feature-${process.pid}-${Date.now()}`);
  try {
    gitIn(developRepo, ['worktree', 'add', '-b', 'feature/wt-isolation', featureWorktree]);

    // Target inside feature worktree (even under a not-yet-created nested dir) succeeds while cwd is developRepo
    assert.equal(
      runFileGuard(
        'write_file',
        { Path: path.join(featureWorktree, 'new-subdir', 'component.ts') },
        { cwd: developRepo },
        {},
      ).decision,
      'allow',
    );

    // Target inside develop repo is denied
    assert.equal(
      runFileGuard(
        'edit_file',
        { Path: path.join(developRepo, 'README.md') },
        { cwd: developRepo },
        {},
      ).decision,
      'deny',
    );

    // During an active merge (MERGE_HEAD present), conflict resolution edits on develop are allowed
    const gitDir = gitIn(developRepo, ['rev-parse', '--git-dir']);
    fs.writeFileSync(path.resolve(developRepo, gitDir, 'MERGE_HEAD'), 'deadbeef\n', 'utf8');
    assert.equal(
      runFileGuard(
        'edit_file',
        { Path: path.join(developRepo, 'README.md') },
        { cwd: developRepo },
        {},
      ).decision,
      'allow',
    );
  } finally {
    try {
      gitIn(developRepo, ['worktree', 'remove', '--force', featureWorktree]);
    } catch {
      // ignore cleanup error
    }
    fs.rmSync(featureWorktree, { recursive: true, force: true });
    fs.rmSync(developRepo, { recursive: true, force: true });
  }
});

test('commit-msg hook accepts Conventional Commits and Merge commits, rejects vague subjects', () => {
  assert.equal(runCommitMsg('feat(editor): add keyboard table copy\n'), 0);
  assert.equal(runCommitMsg('fix!: repair bridge payload schema\n'), 0);
  assert.equal(runCommitMsg("Merge branch 'release/v1.6.0' into main\n"), 0);
  assert.notEqual(runCommitMsg('updated stuff\n'), 0);
  assert.notEqual(runCommitMsg('WIP\n'), 0);
});

test('pre-commit helpers inspect staged blob size from git index and catch hygiene/secret violations', () => {
  const oversizedErrors = inspectStagedEntry({ rel: 'assets/huge.bin', sizeBytes: 6 * 1024 * 1024 });
  assert.ok(oversizedErrors.some((e) => e.includes('Oversized staged blob')));

  const forbiddenErrors = inspectStagedEntry({ rel: 'keys/signing.pfx', sizeBytes: 128, content: '' });
  assert.ok(forbiddenErrors.some((e) => e.includes('Forbidden sensitive file')));

  const conflictErrors = inspectStagedEntry({
    rel: 'docs/notes.md',
    sizeBytes: 64,
    content: '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> other\n',
  });
  assert.ok(conflictErrors.some((e) => e.includes('conflict marker')));

  const secretErrors = inspectStagedEntry({
    rel: 'web-canvas/src/config.ts',
    sizeBytes: 64,
    content: `const k = "${'AKIA'}1234567890ABCDEF";\n`,
  });
  assert.ok(secretErrors.some((e) => e.includes('AWS Access Key')));

  assert.deepEqual(inspectStagedEntry({ rel: '.env.example', sizeBytes: 32, content: 'API_URL=\n' }), []);

  // Verify getStagedBlobSize reads index blob size even when working-tree file is truncated or deleted
  const tmpRepo = initTempGitRepo('feature/staged-size');
  try {
    const target = path.join(tmpRepo, 'blob.txt');
    const stagedPayload = 'x'.repeat(2048);
    fs.writeFileSync(target, stagedPayload, 'utf8');
    gitIn(tmpRepo, ['add', 'blob.txt']);
    fs.writeFileSync(target, 'tiny', 'utf8');
    assert.equal(getStagedBlobSize('blob.txt', tmpRepo), 2048);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('pre-push validatePushRefs blocks protected pushes/deletes and enforces Gitflow branch naming', () => {
  const sha = 'a'.repeat(40);
  const zero = '0'.repeat(40);

  assert.equal(validatePushRefs(`refs/heads/main ${sha} refs/heads/main ${zero}`).length, 1);
  assert.equal(validatePushRefs(`refs/heads/develop ${sha} refs/heads/develop ${zero}`).length, 1);
  assert.equal(validatePushRefs(`refs/heads/develop ${sha} refs/heads/develop ${zero}`, { allowDirectPush: true }).length, 0);

  // Deleting protected remote branch is ALWAYS blocked
  assert.equal(validatePushRefs(`(delete) ${zero} refs/heads/main ${sha}`, { allowDirectPush: true }).length, 1);

  // Non-Gitflow branch names rejected on push
  assert.equal(validatePushRefs(`refs/heads/wip-stuff ${sha} refs/heads/wip-stuff ${zero}`).length, 1);
  assert.equal(validatePushRefs(`refs/heads/mybranch ${sha} refs/heads/mybranch ${zero}`).length, 1);

  // Valid Gitflow branches, tag pushes, and deleting stale non-protected remote branches are allowed
  assert.equal(validatePushRefs(`refs/heads/feature/keyleaf-ui ${sha} refs/heads/feature/keyleaf-ui ${zero}`).length, 0);
  assert.equal(validatePushRefs(`refs/heads/chore/keyleaf-rebrand ${sha} refs/heads/chore/keyleaf-rebrand ${zero}`).length, 0);
  assert.equal(validatePushRefs(`refs/tags/v1.5.0 ${sha} refs/tags/v1.5.0 ${zero}`).length, 0);
  assert.equal(validatePushRefs(`(delete) ${zero} refs/heads/old-bad-name ${sha}`).length, 0);
});

test('extractBacktickedRepoPaths strips :line suffixes and expands {a,b} brace globs', () => {
  const sample = [
    'See `scripts/verify.mjs:71` and `web-canvas/src/styles/tokens.css:6-113` and `AGENTS.md#L10-L20`.',
    'Schemas: `contracts/seam/{notebook,capture,playback,vault}.schema.json`.',
    'Multi-root: `{web-canvas,android-app}/AGENTS.md` and `GLOSSARY.md`.',
    'Ignore `https://keyleaf.local/docs`, `feature/<slug>`, `docs/research/*`, and `feature/{slug}`.',
  ].join('\n');

  const extracted = new Set(extractBacktickedRepoPaths(sample));
  assert.ok(extracted.has('scripts/verify.mjs'));
  assert.ok(extracted.has('web-canvas/src/styles/tokens.css'));
  assert.ok(extracted.has('AGENTS.md'));
  assert.ok(extracted.has('GLOSSARY.md'));
  assert.ok(extracted.has('contracts/seam/notebook.schema.json'));
  assert.ok(extracted.has('contracts/seam/capture.schema.json'));
  assert.ok(extracted.has('contracts/seam/playback.schema.json'));
  assert.ok(extracted.has('contracts/seam/vault.schema.json'));
  assert.ok(extracted.has('web-canvas/AGENTS.md'));
  assert.ok(extracted.has('android-app/AGENTS.md'));
  assert.equal(extracted.size, 10);
});

test('validateHooksJson passes on repo .agents/hooks.json and fails loudly on malformed configs', () => {
  const agentsDir = path.join(REPO_ROOT, '.agents');
  const realHooks = JSON.parse(fs.readFileSync(path.join(agentsDir, 'hooks.json'), 'utf8'));
  assert.deepEqual(validateHooksJson(realHooks, agentsDir), []);

  const malformed = {
    'broken-group': {
      UnknownEvent: [],
      PreToolUse: [
        {
          matcher: '[invalid-regex',
          hooks: [],
        },
        {
          type: 'http',
          command: 'node ./hooks/does-not-exist.mjs',
          timeout: -1,
        },
      ],
    },
  };
  const failures = validateHooksJson(malformed, agentsDir);
  assert.ok(failures.some((f) => f.includes('boolean "enabled"')));
  assert.ok(failures.some((f) => f.includes('unknown hook event')));
  assert.ok(failures.some((f) => f.includes('invalid matcher regex')));
  assert.ok(failures.some((f) => f.includes('non-empty "hooks" array')));
  assert.ok(failures.some((f) => f.includes('handler.type must be "command"')));
  assert.ok(failures.some((f) => f.includes('missing script')));
  assert.ok(failures.some((f) => f.includes('positive number')));
});

test('scanHiddenUnicode catches zero-width, Bidi override, mid-file BOM, and Unicode Tag characters', () => {
  assert.deepEqual(scanHiddenUnicode('\uFEFFClean UTF-8 file with leading BOM\nLine 2'), []);

  const poisoned = [
    'ok line',
    `zwsp:\u200B bidi:\u202E isolate:\u2066 bom:\uFEFF tag:${String.fromCodePoint(0xe0041)}`,
  ].join('\n');
  const hits = scanHiddenUnicode(poisoned);
  assert.deepEqual(
    hits.map((h) => h.codePoint),
    ['U+200B', 'U+202E', 'U+2066', 'U+FEFF', 'U+E0041'],
  );
  assert.ok(hits.every((h) => h.line === 2));

  assert.equal(isAgentInstructionFile('AGENTS.md'), true);
  assert.equal(isAgentInstructionFile('web-canvas/AGENTS.md'), true);
  assert.equal(isAgentInstructionFile('.agents/hooks/gitflow-guard.mjs'), true);
  assert.equal(isAgentInstructionFile('.cursor/rules/00-keyleaf-agents.mdc'), true);
  assert.equal(isAgentInstructionFile('.github/workflows/ci.yml'), true);
  assert.equal(isAgentInstructionFile('docs/design/DESIGN.md'), true);
  assert.equal(isAgentInstructionFile('web-canvas/src/App.tsx'), false);
});

test('verify.mjs --check-gitflow rejects protected branches unless --allow-protected is passed', () => {
  assert.equal(checkGitflowBranch({ branch: 'main' }).ok, false);
  assert.equal(checkGitflowBranch({ branch: 'develop' }).ok, false);
  assert.equal(checkGitflowBranch({ branch: 'main', allowProtected: true }).ok, true);
  assert.equal(checkGitflowBranch({ branch: 'develop', allowProtected: true }).ok, true);
  assert.equal(checkGitflowBranch({ branch: 'chore/keyleaf-rebrand-agent-harness' }).ok, true);
  assert.equal(checkGitflowBranch({ branch: 'not-a-gitflow-branch' }).ok, false);

  const deniedCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--check-gitflow', '--json'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, KEYLEAF_GUARD_BRANCH: 'develop' },
    },
  );
  assert.notEqual(deniedCli.status, 0);
  const deniedJson = JSON.parse(deniedCli.stdout);
  assert.equal(deniedJson.ok, false);

  const allowedCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--check-gitflow', '--allow-protected', '--json'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, KEYLEAF_GUARD_BRANCH: 'develop' },
    },
  );
  assert.equal(allowedCli.status, 0);
  assert.equal(JSON.parse(allowedCli.stdout).ok, true);
});

test('getChangedFiles detects three-dot diff on detached HEAD with GITHUB_BASE_REF and HEAD^1 fallback', () => {
  const tmpRepo = initTempGitRepo('develop');
  try {
    // Simulate origin/develop pointing to initial commit
    gitIn(tmpRepo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
    gitIn(tmpRepo, ['checkout', '--detach', 'HEAD']);
    fs.writeFileSync(path.join(tmpRepo, 'changed-in-pr.txt'), 'hello\n', 'utf8');
    gitIn(tmpRepo, ['add', 'changed-in-pr.txt']);
    gitIn(tmpRepo, ['commit', '-m', 'feat: detached head pr change']);

    const detected = getChangedFiles(tmpRepo, { GITHUB_BASE_REF: 'develop' });
    assert.ok(detected.includes('changed-in-pr.txt'), `Expected changed-in-pr.txt in ${JSON.stringify(detected)}`);

    // Fallback to HEAD^1...HEAD when origin/<base> is unavailable
    const fallbackDetected = getChangedFiles(tmpRepo, { GITHUB_BASE_REF: 'nonexistent-base' });
    assert.ok(
      fallbackDetected.includes('changed-in-pr.txt'),
      `Expected HEAD^1 fallback to include changed-in-pr.txt in ${JSON.stringify(fallbackDetected)}`,
    );
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('bump-version.mjs --dry-run validates all 8 lockstep files including desktop-app, apple-app, and cloud-backbone', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'bump-version.mjs'), '1.6.0', '--dry-run'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.ok(out.includes('contracts/manifest.json'));
  assert.ok(out.includes('web-canvas/package.json'));
  assert.ok(out.includes('tests/e2e/package.json'));
  assert.ok(out.includes('chrome-extension/manifest.json'));
  assert.ok(out.includes('android-app/app/build.gradle.kts'));
  assert.ok(out.includes('desktop-app/Cargo.toml'));
  assert.ok(out.includes('apple-app/Config/Version.xcconfig'));
  assert.ok(out.includes('cloud-backbone/package.json'));
});

test('verify.mjs and bump-version.mjs parse and update Cargo.toml (toml) without corrupting [dependencies]', () => {
  const cargoToml = [
    '# Keyleaf Desktop Workspace',
    '[dependencies]',
    'serde = { version = "1.0.219", features = ["derive"] }',
    '',
    '[package]',
    'name = "keyleaf-desktop"',
    'version = "1.5.0" # lockstep',
    'edition = "2024"',
    '',
  ].join('\n');

  const spec = { path: 'desktop-app/Cargo.toml', type: 'toml', field: 'version' };
  assert.deepEqual(readVersionFromContent(cargoToml, spec), { version: '1.5.0', error: null });

  const { updated, summary } = bumpVersionContent(cargoToml, spec, '1.6.0');
  assert.ok(summary.includes('1.5.0 -> 1.6.0'));
  assert.ok(updated.includes('serde = { version = "1.0.219", features = ["derive"] }'));
  assert.ok(updated.includes('version = "1.6.0" # lockstep'));
  assert.deepEqual(readVersionFromContent(updated, spec), { version: '1.6.0', error: null });

  const workspaceToml = '[workspace.package]\nversion = "1.5.0"\n';
  assert.deepEqual(readVersionFromContent(workspaceToml, spec), { version: '1.5.0', error: null });
  const wsBumped = bumpVersionContent(workspaceToml, spec, '2.0.0');
  assert.deepEqual(readVersionFromContent(wsBumped.updated, spec), { version: '2.0.0', error: null });
});

test('verify.mjs and bump-version.mjs parse and update Apple .xcconfig MARKETING_VERSION + CURRENT_PROJECT_VERSION', () => {
  const xcconfig = [
    '// Keyleaf Apple Release Config',
    '// MARKETING_VERSION = 0.0.0',
    'PRODUCT_BUNDLE_IDENTIFIER = com.keyleaf.apple',
    'MARKETING_VERSION = 1.5.0 // synced',
    'CURRENT_PROJECT_VERSION = 1500',
    '',
  ].join('\n');

  const spec = { path: 'apple-app/Config/Version.xcconfig', type: 'xcconfig', field: 'MARKETING_VERSION' };
  assert.deepEqual(readVersionFromContent(xcconfig, spec), { version: '1.5.0', error: null });

  const { updated, summary } = bumpVersionContent(xcconfig, spec, '1.6.0');
  assert.ok(summary.includes('1.5.0 -> 1.6.0'));
  assert.ok(summary.includes('build 1500 -> 1501'));
  assert.ok(updated.includes('// MARKETING_VERSION = 0.0.0'));
  assert.ok(updated.includes('MARKETING_VERSION = 1.6.0 // synced'));
  assert.ok(updated.includes('CURRENT_PROJECT_VERSION = 1501'));
  assert.deepEqual(readVersionFromContent(updated, spec), { version: '1.6.0', error: null });

  const same = bumpVersionContent(updated, spec, '1.6.0');
  assert.ok(same.updated.includes('CURRENT_PROJECT_VERSION = 1501'));
});

test('verify.mjs --contracts enforces wire-contract parity, seam warning, and schema invariants', () => {
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--contracts'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, `verify.mjs --contracts failed:\n${cli.stdout}\n${cli.stderr}`);
  assert.ok(cli.stdout.includes('[PASS] Contracts audit passed'));

  // Hard-fail checks for unpaired wire-contract edits
  assert.equal(checkWireContractSync(['web-canvas/src/bridge-client/types.ts']).length, 1);
  assert.equal(
    checkWireContractSync(['android-app/core-model/src/main/kotlin/com/keyleaf/core/model/BridgeModels.kt']).length,
    1,
  );
  // Paired wire-contract edits pass cleanly
  assert.equal(
    checkWireContractSync([
      'web-canvas/src/bridge-client/types.ts',
      'android-app/core-model/src/main/kotlin/com/keyleaf/core/model/BridgeModels.kt',
    ]).length,
    0,
  );
  // Seam schema edit without TS+Kotlin emits actionable warning (not hard-fail)
  const seamOnly = checkWireContractSyncDetailed(['contracts/seam/vault.schema.json']);
  assert.equal(seamOnly.failures.length, 0);
  assert.equal(seamOnly.warnings.length, 1);

  // Test-only or port-only core-model edits do not false-positive
  assert.equal(
    checkWireContractSync([
      'android-app/core-model/src/test/kotlin/com/keyleaf/core/model/SerializationContractTest.kt',
      'android-app/core-model/src/main/kotlin/com/keyleaf/core/port/LecturePlayer.kt',
    ]).length,
    0,
  );

  // Pure Kotlin package-relocation (package/import line only) passes without false drift, while any DTO body change still hard-fails
  const relocRepo = initTempGitRepo('develop');
  try {
    const oldModelRel = 'android-app/core-model/src/main/kotlin/com/voicenote/core/model/BridgeModels.kt';
    const newModelRel = 'android-app/core-model/src/main/kotlin/com/keyleaf/core/model/BridgeModels.kt';
    fs.mkdirSync(path.dirname(path.join(relocRepo, oldModelRel)), { recursive: true });
    fs.writeFileSync(
      path.join(relocRepo, oldModelRel),
      'package com.voicenote.core.model\n\ndata class PingPayload(val ok: Boolean)\n',
      'utf8',
    );
    gitIn(relocRepo, ['add', oldModelRel]);
    gitIn(relocRepo, ['commit', '-m', 'chore: seed voicenote model']);
    gitIn(relocRepo, ['update-ref', 'refs/remotes/origin/develop', 'HEAD']);
    gitIn(relocRepo, ['checkout', '-b', 'refactor/keyleaf-pkg']);

    fs.rmSync(path.join(relocRepo, oldModelRel));
    fs.mkdirSync(path.dirname(path.join(relocRepo, newModelRel)), { recursive: true });
    fs.writeFileSync(
      path.join(relocRepo, newModelRel),
      'package com.keyleaf.core.model\n\ndata class PingPayload(val ok: Boolean)\n',
      'utf8',
    );
    assert.equal(checkWireContractSync([oldModelRel, newModelRel], { repoRoot: relocRepo }).length, 0);

    // Changing any DTO field during package relocation still triggers wire-contract drift failure
    fs.writeFileSync(
      path.join(relocRepo, newModelRel),
      'package com.keyleaf.core.model\n\ndata class PingPayload(val ok: Boolean, val extra: Int)\n',
      'utf8',
    );
    assert.equal(checkWireContractSync([oldModelRel, newModelRel], { repoRoot: relocRepo }).length, 1);
  } finally {
    fs.rmSync(relocRepo, { recursive: true, force: true });
  }

  // Malformed JSON and manifest path traversal inside contracts/ fail audit cleanly
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-contracts-audit-'));
  try {
    fs.mkdirSync(path.join(tmpRepo, 'contracts'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'contracts', 'manifest.json'), '{invalid-json', 'utf8');
    const badReport = runContractsAudit(tmpRepo, []);
    assert.equal(badReport.ok, false);
    assert.ok(badReport.failures.some((f) => f.includes('Invalid JSON syntax')));

    fs.writeFileSync(
      path.join(tmpRepo, 'contracts', 'manifest.json'),
      JSON.stringify({
        version: '1.5.0',
        protocolVersion: 2,
        frames: ['intent_req', 'intent_res', 'state_patch', 'telemetry'],
        domains: ['notebook', 'capture', 'playback', 'vault'],
        lexicon: '../package.json',
        schemas: { badEntry: 42 },
        goldenVectors: { badVector: null },
      }),
      'utf8',
    );
    const traversalReport = runContractsAudit(tmpRepo, []);
    assert.equal(traversalReport.ok, false);
    assert.ok(traversalReport.failures.some((f) => f.includes('escapes contracts/')));
    assert.ok(traversalReport.failures.some((f) => f.includes('schemas.badEntry must be a non-empty string')));
    assert.ok(traversalReport.failures.some((f) => f.includes('goldenVectors.badVector must be a non-empty string')));

    fs.mkdirSync(path.join(tmpRepo, 'contracts', 'seam'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpRepo, 'contracts', 'seam', 'vault.schema.json'),
      JSON.stringify({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $defs: {
          VaultProjection: { properties: { hasApiKey: { type: 'boolean' } } },
          VaultDeltaPatch: { properties: { apiKey: { type: 'string' } } },
        },
      }),
      'utf8',
    );
    const secretLeakReport = runContractsAudit(tmpRepo, []);
    assert.equal(secretLeakReport.ok, false);
    assert.ok(secretLeakReport.failures.some((f) => f.includes('VaultDeltaPatch must not expose raw secret fields')));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('verify.mjs --harness --json emits valid machine-readable JSON with all harness checks passing', () => {
  const cli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--harness', '--json'],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    },
  );
  assert.equal(cli.status, 0, `verify.mjs --harness --json failed:\n${cli.stdout}\n${cli.stderr}`);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.exitCode, 0);
  assert.equal(typeof parsed.durationMs, 'number');
  assert.ok(Array.isArray(parsed.checks) && parsed.checks.length >= 7);

  const byName = new Map(parsed.checks.map((c) => [c.name, c]));
  for (const required of [
    'harness:version-lockstep',
    'harness:agent-files-budget',
    'harness:doc-path-freshness',
    'harness:hooks-json',
    'harness:environment-json',
    'harness:security-hygiene',
    'harness:hidden-unicode',
    'harness:contracts',
    'harness:extension-tests',
  ]) {
    assert.equal(byName.get(required)?.status, 'pass', `Expected ${required} to pass`);
  }
});

test('validateEnvironmentJson validates schema, script containment, flags, symlinks, bash syntax, and repo pins', () => {
  const realEnv = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, '.agents', 'environment.json'), 'utf8'));
  assert.deepEqual(validateEnvironmentJson(realEnv, REPO_ROOT), []);
  assert.equal(isAgentInstructionFile('scripts/setup-cloud-env.sh'), true);

  const setupScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'setup-cloud-env.sh'), 'utf8');
  const ciWorkflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  const opusCmake = fs.readFileSync(
    path.join(REPO_ROOT, 'android-app', 'audio-capture', 'src', 'main', 'cpp', 'CMakeLists.txt'),
    'utf8',
  );

  const ciBunMatch = ciWorkflow.match(/BUN_VERSION:\s*'([^']+)'/);
  const scriptBunMatch = setupScript.match(/DEFAULT_BUN_VERSION="([^"]+)"/);
  assert.ok(ciBunMatch && scriptBunMatch, 'Expected BUN_VERSION in ci.yml and DEFAULT_BUN_VERSION in setup-cloud-env.sh');
  assert.equal(scriptBunMatch[1], ciBunMatch[1]);

  const ciOpusMatch = ciWorkflow.match(/OPUS_TAG:\s*'v([^']+)'/);
  const scriptOpusMatch = setupScript.match(/DEFAULT_OPUS_VERSION="([^"]+)"/);
  assert.ok(ciOpusMatch && scriptOpusMatch, 'Expected OPUS_TAG in ci.yml and DEFAULT_OPUS_VERSION in setup-cloud-env.sh');
  assert.equal(scriptOpusMatch[1], ciOpusMatch[1]);

  const cmakeHashMatch = opusCmake.match(/URL_HASH\s+SHA256=([0-9a-f]{64})/);
  const scriptHashMatch = setupScript.match(/DEFAULT_OPUS_SHA256="([0-9a-f]{64})"/);
  assert.ok(cmakeHashMatch && scriptHashMatch, 'Expected SHA256 hash in CMakeLists.txt and setup-cloud-env.sh');
  assert.equal(scriptHashMatch[1], cmakeHashMatch[1]);

  const androidPinChecks = [
    ['ANDROID_PLATFORM_VERSION', /"platforms;(android-\d+)"/, /ANDROID_PLATFORM_VERSION="([^"]+)"/],
    ['ANDROID_BUILD_TOOLS_VERSION', /"build-tools;([^"]+)"/, /ANDROID_BUILD_TOOLS_VERSION="([^"]+)"/],
    ['ANDROID_NDK_VERSION', /"ndk;([^"]+)"/, /ANDROID_NDK_VERSION="([^"]+)"/],
    ['ANDROID_CMAKE_VERSION', /"cmake;([^"]+)"/, /ANDROID_CMAKE_VERSION="([^"]+)"/],
  ];
  for (const [varName, ciRegex, scriptRegex] of androidPinChecks) {
    const ciMatch = ciWorkflow.match(ciRegex);
    const scriptMatch = setupScript.match(scriptRegex);
    assert.ok(ciMatch && scriptMatch, `Expected ${varName} parity with ci.yml`);
    assert.equal(scriptMatch[1], ciMatch[1], `${varName} drifted from ci.yml`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-env-json-'));
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-env-outside-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'scripts', 'ok.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'scripts', '..env.sh'), '#!/usr/bin/env bash\necho ok\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'evil.sh'), '#!/usr/bin/env bash\necho evil\n', 'utf8');

    assert.ok(validateEnvironmentJson(null, tmpDir).some((f) => f.includes('JSON object')));
    assert.ok(validateEnvironmentJson({ install: '' }, tmpDir).some((f) => f.includes('"install"')));
    assert.ok(validateEnvironmentJson({ install: 'echo a\necho b' }, tmpDir).some((f) => f.includes('single line')));
    assert.ok(validateEnvironmentJson({ install: 'echo ok', extra: true }, tmpDir).some((f) => f.includes('unknown top-level key')));
    assert.ok(validateEnvironmentJson({ install: 'bash ../outside.sh' }, tmpDir).some((f) => f.includes('escapes repository root')));
    assert.ok(validateEnvironmentJson({ install: 'bash -- ../outside.sh' }, tmpDir).some((f) => f.includes('escapes repository root')));
    assert.ok(validateEnvironmentJson({ install: 'bash "../outside.sh"' }, tmpDir).some((f) => f.includes('escapes repository root')));
    assert.ok(
      validateEnvironmentJson({ install: 'bash --rcfile scripts/ok.sh ../outside.sh' }, tmpDir).some((f) =>
        f.includes('escapes repository root'),
      ),
    );
    assert.ok(
      validateEnvironmentJson({ install: 'bash --init-file scripts/ok.sh ../outside.sh' }, tmpDir).some((f) =>
        f.includes('escapes repository root'),
      ),
    );
    assert.ok(validateEnvironmentJson({ install: 'bash "scripts/ok.sh' }, tmpDir).some((f) => f.includes('unbalanced quotes')));
    assert.ok(validateEnvironmentJson({ install: 'bash -e scripts/missing.sh' }, tmpDir).some((f) => f.includes('missing install script')));
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -e scripts/ok.sh --verbose' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -euo pipefail scripts/ok.sh' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -oe pipefail scripts/ok.sh' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -O extglob +O nullglob scripts/ok.sh' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash "scripts/ok.sh"' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -ec "echo inline"' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: "echo don\\'t" }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: "bash -c 'echo don'\\''t'" }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -c "echo \\"it\'s ok\\""' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'node -e "console.log(\\"can\'t\\")"' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash -s arg1' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'node --eval="console.log(1)" arg' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'node -pe "1+1" arg' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'bash scripts/..env.sh' }, tmpDir), []);
    assert.deepEqual(validateEnvironmentJson({ install: 'echo ok', terminals: [{ name: 'web', command: 'bun run dev' }] }, tmpDir), []);

    assert.deepEqual(extractEnvironmentScriptRef('bash scripts/my\\ setup.sh'), {
      runner: 'bash',
      scriptRel: 'scripts/my setup.sh',
    });
    assert.deepEqual(extractEnvironmentScriptRef('bash -euo pipefail "scripts/ok.sh" --flag'), {
      runner: 'bash',
      scriptRel: 'scripts/ok.sh',
    });
    assert.deepEqual(extractEnvironmentScriptRef('bash -oO pipefail extglob scripts/ok.sh'), {
      runner: 'bash',
      scriptRel: 'scripts/ok.sh',
    });
    assert.deepEqual(extractEnvironmentScriptRef('node --env-file .env scripts/setup-dev.mjs'), {
      runner: 'node',
      scriptRel: 'scripts/setup-dev.mjs',
    });
    assert.equal(extractEnvironmentScriptRef(`bash -${'c'.repeat(10000)}! scripts/ok.sh`)?.scriptRel, 'scripts/ok.sh');

    fs.mkdirSync(path.join(tmpDir, '.agents'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, '.agents', 'environment.json'),
      JSON.stringify({ install: 'bash -euo pipefail scripts/ok.sh' }),
      'utf8',
    );
    assert.equal(resolveEnvInstallScriptRel(tmpDir), 'scripts/ok.sh');

    assert.ok(
      validateEnvironmentJson({ install: 'echo ok', terminals: 'not-an-array' }, tmpDir).some((f) =>
        f.includes('"terminals" must be an array'),
      ),
    );
    assert.ok(
      validateEnvironmentJson({ install: 'echo ok', terminals: ['bad-item'] }, tmpDir).some((f) =>
        f.includes('terminals[0] must be an object'),
      ),
    );
    assert.ok(
      validateEnvironmentJson({ install: 'echo ok', terminals: [{ name: '', command: 'bun run dev' }] }, tmpDir).some((f) =>
        f.includes('terminals[0].name'),
      ),
    );
    assert.ok(
      validateEnvironmentJson({ install: 'echo ok', terminals: [{ name: 'web', command: '   ' }] }, tmpDir).some((f) =>
        f.includes('terminals[0].command'),
      ),
    );
    assert.ok(
      validateEnvironmentJson({ install: 'echo ok', terminals: [{ name: 'web', command: 'echo a\necho b' }] }, tmpDir).some((f) =>
        f.includes('single line'),
      ),
    );

    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(outsideDir, 'evil.sh'), path.join(tmpDir, 'scripts', 'escape.sh'));
      assert.ok(
        validateEnvironmentJson({ install: 'bash scripts/escape.sh' }, tmpDir).some((f) =>
          f.includes('escapes repository root'),
        ),
      );

      fs.symlinkSync(outsideDir, path.join(tmpDir, 'scripts', 'linkdir'));
      assert.ok(
        validateEnvironmentJson({ install: 'bash scripts/linkdir/nonexistent.sh' }, tmpDir).some((f) =>
          f.includes('escapes repository root'),
        ),
      );

      if (fs.existsSync('/bin/bash') || fs.existsSync('/usr/bin/bash')) {
        fs.writeFileSync(path.join(tmpDir, 'scripts', 'bad.sh'), '#!/usr/bin/env bash\nif [[ 1 -eq 1 ]]; then\n', 'utf8');
        assert.ok(
          validateEnvironmentJson({ install: 'bash -e scripts/bad.sh' }, tmpDir, { checkBashSyntax: true }).some((f) =>
            f.includes('bash syntax error'),
          ),
        );
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});
