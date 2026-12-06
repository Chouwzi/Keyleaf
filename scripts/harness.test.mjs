#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

let passed = 0;

function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    throw err;
  }
}

function runGuard(commandLine, branch = 'feature/test-branch') {
  const script = path.join(REPO_ROOT, '.agents', 'hooks', 'gitflow-guard.mjs');
  const payload = JSON.stringify({
    hookEventName: 'PreToolUse',
    cwd: REPO_ROOT,
    toolCall: {
      id: 'test-call',
      name: 'run_command',
      args: { CommandLine: commandLine },
    },
  });
  const res = spawnSync(process.execPath, [script], {
    cwd: path.join(REPO_ROOT, '.agents'),
    input: payload,
    encoding: 'utf8',
    env: { ...process.env, VOICENOTE_GUARD_BRANCH: branch },
  });
  assert.equal(res.status, 0, `gitflow-guard exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function runCommitMsg(message) {
  const tmpFile = path.join(os.tmpdir(), `voicenote-commit-msg-${process.pid}-${Date.now()}.txt`);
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

console.log('Running VoiceNote Agent-First Harness & Hooks Test Suite...');

test('Antigravity SessionStart hook returns valid protojson injectSteps', () => {
  const script = path.join(REPO_ROOT, '.agents', 'hooks', 'session-context.mjs');
  const res = spawnSync(process.execPath, [script], {
    cwd: path.join(REPO_ROOT, '.agents'),
    input: JSON.stringify({ hookEventName: 'SessionStart', cwd: REPO_ROOT }),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.ok(Array.isArray(parsed.injectSteps) && parsed.injectSteps.length === 1);
  assert.ok(parsed.injectSteps[0].systemMessage.systemMessage.includes('[VoiceNote Harness]'));
});

test('gitflow-guard denies force push to main and develop', () => {
  assert.equal(runGuard('git push --force origin main').decision, 'deny');
  assert.equal(runGuard('git push -f origin develop').decision, 'deny');
  assert.equal(runGuard('git push --force-with-lease origin main').decision, 'deny');
});

test('gitflow-guard denies direct push to main and develop', () => {
  assert.equal(runGuard('git push origin main').decision, 'deny');
  assert.equal(runGuard('git push origin develop').decision, 'deny');
  assert.equal(runGuard('git push origin HEAD:main').decision, 'deny');
});

test('gitflow-guard denies --no-verify hook bypasses and secret staging', () => {
  assert.equal(runGuard('git commit --no-verify -m "feat: bypass"').decision, 'deny');
  assert.equal(runGuard('git push --no-verify origin feature/test').decision, 'deny');
  assert.equal(runGuard('git add .env').decision, 'deny');
  assert.equal(runGuard('git add android-app/local.properties').decision, 'deny');
  assert.equal(runGuard('rm -rf .git').decision, 'deny');
});

test('gitflow-guard denies direct commit on main and develop', () => {
  assert.equal(runGuard('git commit -m "feat: direct commit"', 'main').decision, 'deny');
  assert.equal(runGuard('git commit -m "feat: direct commit"', 'develop').decision, 'deny');
});

test('gitflow-guard allows normal feature workflow and quoted mentions', () => {
  assert.equal(runGuard('git push -u origin feature/my-ui-widget', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(runGuard('git add .env.example', 'feature/my-ui-widget').decision, 'allow');
  assert.equal(
    runGuard('git commit -m "docs: explain why git push --force origin main is blocked"', 'feature/my-ui-widget').decision,
    'allow',
  );
  assert.equal(runGuard('echo "never run git push origin main"', 'develop').decision, 'allow');
});

test('commit-msg hook accepts Conventional Commits and Merge commits, rejects vague subjects', () => {
  assert.equal(runCommitMsg('feat(editor): add keyboard table copy\n'), 0);
  assert.equal(runCommitMsg('fix!: repair bridge payload schema\n'), 0);
  assert.equal(runCommitMsg("Merge branch 'release/v1.6.0' into main\n"), 0);
  assert.notEqual(runCommitMsg('updated stuff\n'), 0);
  assert.notEqual(runCommitMsg('WIP\n'), 0);
});

test('bump-version.mjs --dry-run validates 4 files without mutating disk', () => {
  const out = execFileSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'bump-version.mjs'), '1.6.0', '--dry-run'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  );
  assert.ok(out.includes('web-canvas/package.json'));
  assert.ok(out.includes('tests/e2e/package.json'));
  assert.ok(out.includes('chrome-extension/manifest.json'));
  assert.ok(out.includes('android-app/app/build.gradle.kts'));
});

console.log(`\nAll ${passed} harness & hooks self-tests passed.`);
