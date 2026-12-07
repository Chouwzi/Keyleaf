#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runAppleChecks, runCloudChecks, runDesktopChecks } from './verify.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeMemoryReporter() {
  const checks = [];
  const logs = [];
  const warnings = [];
  const errors = [];
  return {
    json: true,
    checks,
    logs,
    warnings,
    errors,
    log(msg) {
      logs.push(msg);
    },
    warn(msg) {
      warnings.push(msg);
    },
    error(msg) {
      errors.push(msg);
    },
    record(entry) {
      checks.push(entry);
    },
  };
}

test('runDesktopChecks enforces 3-state presence guard (dir absent -> warn/pass; dir present without manifest -> fail)', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-desktop-guard-'));
  try {
    // 1. desktop-app/ absent -> clean warn & pass
    const absentRep = makeMemoryReporter();
    assert.equal(runDesktopChecks(absentRep, tmpRepo), true);
    assert.equal(absentRep.checks[0]?.status, 'warn');

    // 2. desktop-app/ present without Cargo.toml -> hard fail (no silent green)
    fs.mkdirSync(path.join(tmpRepo, 'desktop-app'), { recursive: true });
    const missingCargoRep = makeMemoryReporter();
    assert.equal(runDesktopChecks(missingCargoRep, tmpRepo), false);
    assert.equal(missingCargoRep.checks[0]?.status, 'fail');
    assert.ok(missingCargoRep.checks[0]?.message.includes('desktop-app/Cargo.toml is missing'));

    // 3. desktop-app/Cargo.toml present + macos-audio-tap/ without Package.swift -> hard fail
    fs.writeFileSync(path.join(tmpRepo, 'desktop-app', 'Cargo.toml'), '[workspace]\n', 'utf8');
    fs.mkdirSync(path.join(tmpRepo, 'desktop-app', 'macos-audio-tap'), { recursive: true });
    const missingTapRep = makeMemoryReporter();
    assert.equal(runDesktopChecks(missingTapRep, tmpRepo), false);
    assert.equal(missingTapRep.checks[0]?.status, 'fail');
    assert.ok(missingTapRep.checks[0]?.message.includes('Package.swift is missing'));

    // 4. desktop-app/crates/desktop-shell/ without Cargo.toml -> hard fail
    fs.rmSync(path.join(tmpRepo, 'desktop-app', 'macos-audio-tap'), { recursive: true, force: true });
    fs.mkdirSync(path.join(tmpRepo, 'desktop-app', 'crates', 'desktop-shell'), { recursive: true });
    const missingShellRep = makeMemoryReporter();
    assert.equal(runDesktopChecks(missingShellRep, tmpRepo), false);
    assert.equal(missingShellRep.checks[0]?.status, 'fail');
    assert.ok(missingShellRep.checks[0]?.message.includes('desktop-shell/Cargo.toml is missing'));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('runAppleChecks enforces 3-state presence guard (dir absent -> warn/pass; missing Package.swift or project.yml -> fail; non-macOS -> warn/pass)', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-apple-guard-'));
  try {
    // 1. apple-app/ absent -> clean warn & pass
    const absentRep = makeMemoryReporter();
    assert.equal(runAppleChecks(absentRep, tmpRepo, 'win32'), true);
    assert.equal(absentRep.checks[0]?.status, 'warn');

    // 2. apple-app/ present (even with project.yml) without KeyleafCore/Package.swift -> hard fail
    fs.mkdirSync(path.join(tmpRepo, 'apple-app'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'apple-app', 'project.yml'), 'name: KeyleafIOS\n', 'utf8');
    const missingCoreRep = makeMemoryReporter();
    assert.equal(runAppleChecks(missingCoreRep, tmpRepo, 'win32'), false);
    assert.equal(missingCoreRep.checks[0]?.status, 'fail');
    assert.ok(missingCoreRep.checks[0]?.message.includes('KeyleafCore/Package.swift is missing'));

    // 3. KeyleafCore/Package.swift present + KeyleafIOS/ without project.yml -> hard fail
    fs.rmSync(path.join(tmpRepo, 'apple-app', 'project.yml'), { force: true });
    fs.mkdirSync(path.join(tmpRepo, 'apple-app', 'KeyleafCore'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'apple-app', 'KeyleafCore', 'Package.swift'), '// swift-tools-version: 6.0\n', 'utf8');
    fs.mkdirSync(path.join(tmpRepo, 'apple-app', 'KeyleafIOS'), { recursive: true });
    const missingProjRep = makeMemoryReporter();
    assert.equal(runAppleChecks(missingProjRep, tmpRepo, 'win32'), false);
    assert.equal(missingProjRep.checks[0]?.status, 'fail');
    assert.ok(missingProjRep.checks[0]?.message.includes('apple-app/project.yml is missing'));

    // 4. KeyleafCore/Package.swift + project.yml present on non-macOS -> clean warn & pass
    fs.writeFileSync(path.join(tmpRepo, 'apple-app', 'project.yml'), 'name: KeyleafIOS\n', 'utf8');
    const nonMacRep = makeMemoryReporter();
    assert.equal(runAppleChecks(nonMacRep, tmpRepo, 'win32'), true);
    assert.equal(nonMacRep.checks[0]?.status, 'warn');
    assert.ok(nonMacRep.checks[0]?.message.includes('require macOS'));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('runCloudChecks enforces 3-state fail-closed guard (absent -> warn/pass; missing package.json, tsconfig.json, or supabase/migrations -> fail)', () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'keyleaf-cloud-guard-'));
  try {
    // 1. cloud-backbone/ absent -> clean warn & pass
    const absentRep = makeMemoryReporter();
    assert.equal(runCloudChecks(absentRep, tmpRepo), true);
    assert.equal(absentRep.checks[0]?.status, 'warn');

    // 2. cloud-backbone/ present without package.json -> hard fail (no silent green)
    fs.mkdirSync(path.join(tmpRepo, 'cloud-backbone'), { recursive: true });
    const missingPkgRep = makeMemoryReporter();
    assert.equal(runCloudChecks(missingPkgRep, tmpRepo), false);
    assert.equal(missingPkgRep.checks[0]?.status, 'fail');
    assert.ok(missingPkgRep.checks[0]?.message.includes('cloud-backbone/package.json is missing'));

    // 3. cloud-backbone/ present with package.json but without tsconfig.json -> hard fail
    fs.writeFileSync(
      path.join(tmpRepo, 'cloud-backbone', 'package.json'),
      JSON.stringify({ name: '@keyleaf/cloud-backbone', version: '1.5.0' }),
      'utf8',
    );
    const missingTsconfigRep = makeMemoryReporter();
    assert.equal(runCloudChecks(missingTsconfigRep, tmpRepo), false);
    assert.equal(missingTsconfigRep.checks[0]?.status, 'fail');
    assert.ok(missingTsconfigRep.checks[0]?.message.includes('cloud-backbone/tsconfig.json is missing'));

    // 4. cloud-backbone/ present with package.json & tsconfig.json but without supabase/migrations -> hard fail
    fs.writeFileSync(
      path.join(tmpRepo, 'cloud-backbone', 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { noEmit: true } }),
      'utf8',
    );
    const missingMigrationsRep = makeMemoryReporter();
    assert.equal(runCloudChecks(missingMigrationsRep, tmpRepo), false);
    assert.equal(missingMigrationsRep.checks[0]?.status, 'fail');
    assert.ok(missingMigrationsRep.checks[0]?.message.includes('cloud-backbone/supabase/migrations/ is missing'));
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('CI workflow wires cloud-backbone into changes, fail-closed presence check, and required CI Gate without renaming it', () => {
  const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ciYml.includes('name: CI Gate'), 'CI Gate required ruleset check name must never be renamed');
  assert.ok(ciYml.includes('cloud: ${{ steps.detect.outputs.cloud }}'));
  assert.ok(ciYml.includes('^(cloud-backbone/|contracts/)'));
  assert.ok(ciYml.includes('name: Cloud Backbone (Supabase SQL & CF Workers)'));
  assert.ok(ciYml.includes('RES_CLOUD: ${{ needs.cloud-backbone.result }}'));
  assert.ok(ciYml.includes('"cloud-backbone:$RES_CLOUD"'));
  assert.ok(ciYml.includes('node web-canvas/node_modules/typescript/bin/tsc -p cloud-backbone/tsconfig.json --noEmit'));
});
