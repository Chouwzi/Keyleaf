#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bumpVersionContent } from './bump-version.mjs';
import {
  checkWireContractSync,
  readVersionFromContent,
  runContractsAudit,
} from './verify.mjs';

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

test('bump-version.mjs --dry-run validates all 5 lockstep files including contracts/manifest.json', () => {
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
});

test('verify.mjs and bump-version.mjs parse and update Cargo.toml (toml) without corrupting [dependencies]', () => {
  const cargoToml = [
    '# VoiceNote Desktop Workspace',
    '[dependencies]',
    'serde = { version = "1.0.219", features = ["derive"] }',
    '',
    '[package]',
    'name = "voicenote-desktop"',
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
    '// VoiceNote iOS Release Config',
    '// MARKETING_VERSION = 0.0.0',
    'PRODUCT_BUNDLE_IDENTIFIER = com.voicenote.ios',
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

  // Re-bumping to same version preserves CURRENT_PROJECT_VERSION
  const same = bumpVersionContent(updated, spec, '1.6.0');
  assert.ok(same.updated.includes('CURRENT_PROJECT_VERSION = 1501'));
});

test('verify.mjs --contracts passes on repository and hard-fails on wire-contract drift or malformed contracts JSON', () => {
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'verify.mjs'), '--contracts'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cli.status, 0, `verify.mjs --contracts failed:\n${cli.stdout}\n${cli.stderr}`);
  assert.ok(cli.stdout.includes('[PASS] Contracts audit passed'));

  // Hard-fail checks for unpaired wire-contract edits
  assert.equal(checkWireContractSync(['web-canvas/src/bridge-client/types.ts']).length, 1);
  assert.equal(
    checkWireContractSync(['android-app/core-model/src/main/kotlin/com/voicenote/core/model/BridgeModels.kt']).length,
    1,
  );
  // Paired wire-contract edits pass
  assert.equal(
    checkWireContractSync([
      'web-canvas/src/bridge-client/types.ts',
      'android-app/core-model/src/main/kotlin/com/voicenote/core/model/BridgeModels.kt',
    ]).length,
    0,
  );
  // Test-only or port-only core-model edits do not false-positive
  assert.equal(
    checkWireContractSync([
      'android-app/core-model/src/test/kotlin/com/voicenote/core/model/SerializationContractTest.kt',
      'android-app/core-model/src/main/kotlin/com/voicenote/core/port/LecturePlayer.kt',
    ]).length,
    0,
  );

  // Malformed JSON and manifest path traversal inside contracts/ fail audit cleanly
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'voicenote-contracts-audit-'));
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

    // VaultDeltaPatch exposing raw secret fails audit cleanly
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

console.log(`\nAll ${passed} harness & hooks self-tests passed.`);
