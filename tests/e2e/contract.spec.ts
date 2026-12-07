import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { expect, test } from '@playwright/test';
import {
  parseHostLinkFrame,
  parseHostToWebFrame,
} from '../../web-canvas/src/bridge-client/hostLink';
import {
  makeAbnormalTermination,
  makeCaptionTelemetry,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeEndpointConfig,
  makeEndpointHealthResult,
  makeExportResultData,
  makeIntentReplyError,
  makeIntentReplyOk,
  makeIntentRequest,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makePlaybackDelta,
  makePlaybackReset,
  makePlaybackTelemetry,
  makeStudioPreferences,
  makeVaultDelta,
  makeVaultReset,
  type HostLinkFrame,
} from './fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from './fixtures/lexicon/ux-rules';
import {
  AiHttpError,
  AiTestClient,
  repairTrailingCommas,
  stripMarkdownFences,
  validateG4Payload,
} from './helpers/ai-client';
import {
  inspectApkArtifacts,
  resolveGradleCommand,
  runGradleTask,
  scanAndroidStringsForUx,
  validateHostLinkFrame,
  verifyBridgeSchemaParity,
} from './helpers/android-runner';
import { BridgeDriver } from './helpers/bridge-driver';
import { E2E_ROOT, readE2eConfig } from './helpers/env';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
  assertZeroLayoutAnimations,
  findEmojiMatches,
  findJargonViolations,
  scanWebSourceForUx,
} from './helpers/ui-audit';

const execFileAsync = promisify(execFile);
const AUDIO_FIXTURES_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');

interface FfprobeOutput {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
  };
  streams?: Array<{
    codec_name?: string;
    sample_rate?: string;
    channels?: number;
  }>;
}

async function runFfprobe(filePath: string): Promise<FfprobeOutput> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'error',
    '-show_entries',
    'format=format_name,duration,size',
    '-show_entries',
    'stream=codec_name,sample_rate,channels',
    '-of',
    'json',
    filePath,
  ]);
  return JSON.parse(stdout) as FfprobeOutput;
}

function buildUtf8AxmlStringPool(strings: string[]): Buffer {
  const encodedStrings = strings.map((s) => {
    const utf8 = Buffer.from(s, 'utf8');
    const lenPrefix = Buffer.from([s.length & 0x7f, utf8.length & 0x7f]);
    return Buffer.concat([lenPrefix, utf8, Buffer.from([0])]);
  });

  const offsets: number[] = [];
  let cursor = 0;
  for (const buf of encodedStrings) {
    offsets.push(cursor);
    cursor += buf.length;
  }

  const rawPool = Buffer.concat(encodedStrings);
  const padLen = (4 - (rawPool.length % 4)) % 4;
  const paddedPool = Buffer.concat([rawPool, Buffer.alloc(padLen)]);

  const stringCount = strings.length;
  const headerSize = 28;
  const stringsStart = headerSize + stringCount * 4;
  const spChunkSize = stringsStart + paddedPool.length;

  const sp = Buffer.alloc(spChunkSize);
  sp.writeUInt16LE(0x0001, 0); // RES_STRING_POOL_TYPE
  sp.writeUInt16LE(headerSize, 2);
  sp.writeUInt32LE(spChunkSize, 4);
  sp.writeUInt32LE(stringCount, 8);
  sp.writeUInt32LE(0, 12); // styleCount
  sp.writeUInt32LE(1 << 8, 16); // UTF8_FLAG
  sp.writeUInt32LE(stringsStart, 20);
  sp.writeUInt32LE(0, 24); // stylesStart
  offsets.forEach((off, idx) => {
    sp.writeUInt32LE(off, headerSize + idx * 4);
  });
  paddedPool.copy(sp, stringsStart);

  const xmlHeader = Buffer.alloc(8);
  xmlHeader.writeUInt16LE(0x0003, 0); // RES_XML_TYPE
  xmlHeader.writeUInt16LE(8, 2);
  xmlHeader.writeUInt32LE(8 + sp.length, 4);

  return Buffer.concat([xmlHeader, sp]);
}

function buildSyntheticZip(
  entries: Array<{ name: string; data: Buffer; deflate?: boolean }>,
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const method = entry.deflate ? 8 : 0;
    const compressed = entry.deflate ? zlib.deflateRawSync(entry.data) : entry.data;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const localRecord = Buffer.concat([lfh, nameBuf, compressed]);
    localParts.push(localRecord);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(Buffer.concat([cdh, nameBuf]));
    offset += localRecord.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test.describe('@contract M1 Baseline & Infrastructure', () => {
  test('@contract M1 landing meets UX-1..UX-6 & UX-8 baselines in Light and Dark modes across 3 tablet viewports', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    await expect(page).toHaveTitle(APPROVED_CONTROL_TEXT.appTitle);
    await expect(page.locator('aside').getByText(APPROVED_CONTROL_TEXT.appTitle)).toBeVisible();
    await expect(page.locator('header').getByText(APPROVED_CONTROL_TEXT.appTitle)).toBeVisible();
    await expect(
      page.getByRole('heading', { name: APPROVED_CONTROL_TEXT.emptyHeadline }),
    ).toBeVisible();
    await expect(
      page.getByText(APPROVED_CONTROL_TEXT.emptySubtitle),
    ).toBeVisible();
    await expect(
      page.locator('main').getByRole('button', { name: APPROVED_CONTROL_TEXT.newCourse, exact: true }),
    ).toBeVisible();

    expect(await driver.getTheme()).toBe('light');

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertLightDarkContrast(page, { toggleThemes: true });
    await assertViewportLayout(page);
    await assertTouchTargets(page);
    await assertZeroLayoutAnimations(page);

    // Toggle theme via BridgeDriver (setTheme + toggleThemeUi) and verify 4-frame vault.setTheme intent + dark mode DOM hygiene
    await driver.drainIntents();
    await driver.setTheme('dark');
    expect(await driver.getTheme()).toBe('dark');
    const darkIntent = await driver.waitForIntent('vault.setTheme');
    expect(darkIntent.frame).toBe('intent_req');
    expect(darkIntent.domain).toBe('vault');
    expect(darkIntent.payload.theme).toBe('dark');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertTouchTargets(page);
    expect(await driver.toggleThemeUi()).toBe('light');
    const lightIntent = await driver.waitForIntent('vault.setTheme');
    expect(lightIntent.payload.theme).toBe('light');
  });

  test('@contract static source scan enforces UX-1 zero-jargon, UX-2 zero-emoji, UX-3 zero-native-controls across web-canvas and android-app', async () => {
    const cfg = readE2eConfig();
    const webReport = scanWebSourceForUx(cfg.appRoot);
    expect(webReport.scannedFiles.length).toBeGreaterThan(0);
    expect(webReport.violations, JSON.stringify(webReport.violations, null, 2)).toEqual([]);
    expect(webReport.ok).toBe(true);

    const androidReport = await scanAndroidStringsForUx({
      androidRoot: cfg.androidRoot,
    });
    expect(androidReport.scannedFiles.length).toBeGreaterThan(0);
    expect(
      androidReport.violations,
      JSON.stringify(androidReport.violations, null, 2),
    ).toEqual([]);
    expect(androidReport.ok).toBe(true);
  });

  test('@contract helpers: UX lexicon & G4 validator catch violations and strip fences accurately', () => {
    expect(findJargonViolations('Configure VAD chunk outbox and SQLite FTS5')).toEqual(
      expect.arrayContaining(['VAD', 'FTS5', 'SQLite', 'Chunk', 'Outbox']),
    );
    expect(findJargonViolations('Classroom notes saved locally')).toEqual([]);
    expect(findEmojiMatches('Recording lecture 🎙️ 🔴')).toEqual(['🎙️', '🔴']);
    expect(findEmojiMatches('Listening quietly...')).toEqual([]);

    const fenced = '```json\n{"verbatim_heard":"hello","no_lecture_content":false,"ops":[{"op":"append_block","type":"h1","content_md":"# Title"}]}\n```';
    const stripped = JSON.parse(stripMarkdownFences(fenced)) as unknown;
    expect(validateG4Payload(stripped).valid).toBe(true);

    const invalid = validateG4Payload({
      verbatim_heard: 'hi',
      no_lecture_content: 'not-bool',
      ops: [{ op: 'bogus_op' }],
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.errors.length).toBeGreaterThanOrEqual(2);

    // String-safe repairTrailingCommas & fenced-first stripMarkdownFences
    const codeJsonWithCommas =
      '{"verbatim_heard":"int a[] = {1, 2, };","no_lecture_content":false,"ops":[{"op":"append_block","type":"code","content_md":"int b[] = {3, };",},]}';
    const repaired = JSON.parse(repairTrailingCommas(codeJsonWithCommas)) as {
      verbatim_heard: string;
      ops: Array<{ content_md: string }>;
    };
    expect(repaired.verbatim_heard).toBe('int a[] = {1, 2, };');
    expect(repaired.ops[0]?.content_md).toBe('int b[] = {3, };');

    const fencedWithTrailingProse =
      'Draft 1: {"a":1}\nFinal:\n```json\n{"verbatim_heard":"ok","no_lecture_content":false,"ops":[]}\n```\nNote: {see above}';
    const strippedProse = JSON.parse(stripMarkdownFences(fencedWithTrailingProse)) as {
      verbatim_heard: string;
    };
    expect(strippedProse.verbatim_heard).toBe('ok');

    // Emoji regex covers U+2300-23FF, U+2B00-2BFF, U+2139 with & without U+FE0F
    expect(findEmojiMatches('Controls: ⏸ ⏹ ⏸️ ⏹️ ⬆️ ℹ️')).toEqual([
      '⏸',
      '⏹',
      '⏸️',
      '⏹️',
      '⬆️',
      'ℹ️',
    ]);

    // Strict E2E_PORT validation rejects "4175abc"
    const prevPort = process.env.E2E_PORT;
    try {
      process.env.E2E_PORT = '4175abc';
      expect(() => readE2eConfig()).toThrow(/Invalid E2E_PORT="4175abc"/);
    } finally {
      if (prevPort === undefined) {
        delete process.env.E2E_PORT;
      } else {
        process.env.E2E_PORT = prevPort;
      }
    }
  });

  test('@contract negative-scanners: scanWebSourceForUx & scanAndroidStringsForUx catch interpolated, variable, multiline, and nested-paren violations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(E2E_ROOT, '.tmp-ux-scan-'));
    try {
      const webSrc = path.join(tmpDir, 'web', 'src');
      fs.mkdirSync(webSrc, { recursive: true });
      fs.writeFileSync(
        path.join(webSrc, 'Violations.tsx'),
        `
export function Violations({ count, label = 'Save md', size = 'md' }: { count: number; label?: string; size?: 'sm' | 'md' }) {
  const ERR = "HTTP 500 JSON parse error";
  const objItem = { subtitle: 'SQLite FTS5' };
  const dynamicType = 'range';
  const show = false;
  const apiKey = 'secret';
  const status = 'retracted';
  if (status === 'retracted') {
    console.log('VAD initialized', apiKey);
  }
  const fail = () => { throw new Error('Missing API Key'); };
  return (
    <div data-size={size}>
      <span>{label}</span>
      <span>Export MD</span>
      <span>{ERR}</span>
      <span>{objItem.subtitle}</span>
      <p>{\`Syncing \${count} chunks\`}</p>
      <input type={dynamicType} />
      <input type={show ? 'text' : 'password'} />
      <button onClick={() => { globalThis.alert('Hi'); if (count < 0) fail(); }}>Go</button>
    </div>
  );
}
`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(webSrc, 'CleanPropDefaults.tsx'),
        `
import { forwardRef } from 'react';
export const CleanPropDefaults = forwardRef<HTMLButtonElement, { size?: 'sm' | 'md' }>(
  ({ size = 'md' }, ref) => <button ref={ref} data-size={size}>Save</button>,
);
`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(webSrc, 'styles.css'),
        '.trans { transition: all 0.2s ease; }\n',
        'utf8',
      );

      const webReport = scanWebSourceForUx(path.join(tmpDir, 'web'));
      expect(webReport.ok).toBe(false);
      expect(webReport.violations.map((v) => v.token)).toEqual(
        expect.arrayContaining([
          'HTTP 500',
          'JSON',
          'SQLite',
          'FTS5',
          'Chunk',
          'MD',
          '<input type={dynamicType}>',
          'globalThis.alert()',
          'transition: all',
        ]),
      );
      // Clean constructs must not false-positive
      expect(webReport.violations.some((v) => v.file.endsWith('CleanPropDefaults.tsx'))).toBe(false);
      expect(webReport.violations.filter((v) => v.token === 'MD')).toHaveLength(2);
      expect(webReport.violations.some((v) => v.token === 'VAD')).toBe(false);
      expect(webReport.violations.some((v) => v.token === 'API Key')).toBe(false);
      expect(webReport.violations.some((v) => v.token === 'Retracted')).toBe(false);
      expect(webReport.violations.some((v) => v.snippet.includes("show ? 'text' : 'password'"))).toBe(false);

      const androidRoot = path.join(tmpDir, 'android');
      const resValues = path.join(androidRoot, 'app/src/main/res/values');
      const ktDir = path.join(androidRoot, 'app/src/main/kotlin/com/keyleaf/app');
      fs.mkdirSync(resValues, { recursive: true });
      fs.mkdirSync(ktDir, { recursive: true });

      fs.writeFileSync(
        path.join(resValues, 'strings.xml'),
        `<?xml version="1.0" encoding="utf-8"?>
<resources>
  <string name="app_name">Keyleaf</string>
  <string name="multiline">
    <b>FTS5</b> chunk pending
  </string>
</resources>
`,
        'utf8',
      );
      fs.writeFileSync(
        path.join(ktDir, 'FakeSvc.kt'),
        `package com.keyleaf.app

class FakeSvc {
    fun notify(b: Any) {
        val msg = "Audio outbox paused"
        b.setContentTitle(
            "VAD Multiline"
        )
        b.setContentText(getString(1, "Opus Codec"))
    }
}
`,
        'utf8',
      );

      const androidReport = await scanAndroidStringsForUx({ androidRoot });
      expect(androidReport.ok).toBe(false);
      expect(androidReport.violations.map((v) => v.token)).toEqual(
        expect.arrayContaining(['FTS5', 'Chunk', 'Outbox', 'VAD', 'Opus', 'Codec']),
      );
      const multilineViolation = androidReport.violations.find((v) => v.token === 'FTS5');
      expect(multilineViolation?.line).toBe(4);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('@contract negative-dom: assertPageZeroJargon catches <main> banner with .ProseMirror, assertZeroLayoutAnimations catches transition: all, and setTheme supports SegmentedControl', async ({
    page,
  }) => {
    await page.setContent(`
      <html data-theme="light">
        <head>
          <style>
            .anim { transition: all 200ms ease; }
            [data-theme="light"] body { background: #ffffff; color: #111827; }
            [data-theme="dark"] body { background: #090a0d; color: #f3f4f6; }
          </style>
        </head>
        <body>
          <div role="radiogroup" aria-label="Appearance">
            <button role="radio" aria-checked="true" onclick="document.documentElement.setAttribute('data-theme','light')">Light</button>
            <button role="radio" aria-checked="false" onclick="document.documentElement.setAttribute('data-theme','dark')">Dark</button>
          </div>
          <main>
            <div class="unwrapped-banner">VAD Outbox Error</div>
            <div class="ProseMirror">
              <p>Normal lecture text about Room acoustics</p>
              <span class="anim" style="display:inline-block;width:12px;height:12px;"></span>
            </div>
          </main>
        </body>
      </html>
    `);

    await expect(assertPageZeroJargon(page)).rejects.toThrow(/UX-1 Zero-Jargon/);
    await expect(assertZeroLayoutAnimations(page)).rejects.toThrow(/UX-8 layout-property/);
    await assertLightDarkContrast(page, { toggleThemes: true });

    const driver = new BridgeDriver(page);
    await driver.setTheme('dark');
    expect(await driver.getTheme()).toBe('dark');
    await driver.setTheme('light');
    expect(await driver.getTheme()).toBe('light');
  });

  test('@contract apk-inspector: inspectApkArtifacts parses synthetic Deflate ZIP + UTF-8 AXML StringPool', async () => {
    const tmpDir = fs.mkdtempSync(path.join(E2E_ROOT, '.tmp-apk-'));
    try {
      const apkPath = path.join(tmpDir, 'app-debug.apk');
      const axml = buildUtf8AxmlStringPool([
        'manifest',
        'android.permission.INTERNET',
        'android.permission.RECORD_AUDIO',
        'android.permission.FOREGROUND_SERVICE',
        'android.permission.FOREGROUND_SERVICE_MICROPHONE',
        'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
        'android.permission.POST_NOTIFICATIONS',
      ]);

      const zipBuf = buildSyntheticZip([
        { name: 'AndroidManifest.xml', data: axml, deflate: true },
        { name: 'assets/web/index.html', data: Buffer.from('<html></html>'), deflate: true },
        { name: 'assets/web/assets/app.js', data: Buffer.from('console.log(1);'), deflate: true },
        { name: 'assets/silero_vad.onnx', data: Buffer.alloc(120_000, 7), deflate: true },
        { name: 'lib/arm64-v8a/libopus.so', data: Buffer.from('ELF'), deflate: false },
      ]);
      fs.writeFileSync(apkPath, zipBuf);

      const res = await inspectApkArtifacts({ apkPath });
      expect(res.exists).toBe(true);
      expect(res.totalEntries).toBe(5);
      expect(res.hasWebAssetsIndex).toBe(true);
      expect(res.webAssetEntries).toBe(1);
      expect(res.hasSileroVad).toBe(true);
      expect(res.sileroVadSize).toBe(120_000);
      expect(res.arm64NativeLibs).toEqual(['lib/arm64-v8a/libopus.so']);
      expect(res.missingManifestPermissions).toEqual([]);

      const missing = await inspectApkArtifacts({
        apkPath: path.join(tmpDir, 'does-not-exist.apk'),
      });
      expect(missing.exists).toBe(false);
      expect(missing.missingManifestPermissions).toHaveLength(6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('@contract wire-schema: 4-frame HostLink v2 schemas, golden vectors, Kotlin :core-model parity, and sample frame builders match contracts/seam', async () => {
    const cfg = readE2eConfig();
    const report = await verifyBridgeSchemaParity({
      androidRoot: cfg.androidRoot,
      webCanvasRoot: cfg.appRoot,
    });

    expect(report.mismatches, JSON.stringify(report.mismatches, null, 2)).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checkedCounts.kotlinToWeb).toBe(8);
    expect(report.checkedCounts.webToKotlin).toBe(23);
    expect(report.checkedCounts.blockTypes).toBe(11);
    expect(report.checkedCounts.blockStatuses).toBe(4);
    expect(report.checkedCounts.calloutKinds).toBe(4);
    expect(report.checkedCounts.blockDeltaVariants).toBe(4);
    expect(report.checkedCounts.sanitizedMutations).toBe(5);
    expect(report.checkedCounts.modelsChecked).toBe(14);
    expect(report.checkedCounts.hostLinkValidFrames).toBeGreaterThanOrEqual(12);
    expect(report.checkedCounts.hostLinkInvalidFrames).toBeGreaterThanOrEqual(6);

    // Cross-platform GradleRunner invocation checks (POSIX ./gradlew vs Windows gradlew.bat)
    const linuxSpec = resolveGradleCommand({
      androidRoot: '/workspace/android-app',
      tasks: [':core-model:test', '--no-daemon'],
      platform: 'linux',
    });
    expect(linuxSpec.command).toBe('/workspace/android-app/gradlew');
    expect(linuxSpec.args).toEqual([':core-model:test', '--no-daemon']);
    expect(linuxSpec.usesShellWrapper).toBe(false);

    const darwinSpec = resolveGradleCommand({
      androidRoot: '/Users/dev/Keyleaf/android-app',
      tasks: ['--stop'],
      platform: 'darwin',
    });
    expect(darwinSpec.command).toBe('/Users/dev/Keyleaf/android-app/gradlew');
    expect(darwinSpec.usesShellWrapper).toBe(false);

    const winDirectSpec = resolveGradleCommand({
      androidRoot: 'C:\\my repo\\android-app',
      tasks: [':core-model:test', '--no-daemon'],
      platform: 'win32',
      envSetupPath: null,
    });
    expect(winDirectSpec.command).toBe('cmd.exe');
    expect(winDirectSpec.windowsVerbatimArguments).toBe(true);
    expect(winDirectSpec.args).toEqual([
      '/d',
      '/s',
      '/c',
      '""C:\\my repo\\android-app\\gradlew.bat" ":core-model:test" "--no-daemon""',
    ]);

    // Reject BatBadBut cmd.exe metacharacters, newlines, and PowerShell Unicode smart quotes
    expect(() =>
      resolveGradleCommand({
        androidRoot: 'C:\\repo\\android-app',
        tasks: [':core-model:test&echo INJECTED'],
        platform: 'win32',
        envSetupPath: null,
      }),
    ).toThrow(/Unsafe shell or control character/);
    expect(() =>
      resolveGradleCommand({
        androidRoot: 'C:\\repo\\android-app',
        tasks: ['x\u2019; Write-Output INJECTED; \u2019'],
        platform: 'win32',
        envSetupPath: 'C:\\repo\\scripts\\env-setup.ps1',
      }),
    ).toThrow(/Unsafe shell or control character/);
    expect(() =>
      resolveGradleCommand({
        androidRoot: '/workspace/android-app',
        tasks: [':core-model:test\nrm -rf /'],
        platform: 'linux',
      }),
    ).toThrow(/Unsafe shell or control character/);

    // Live Windows space-in-path execution verification when running on win32
    if (process.platform === 'win32') {
      const spaceTmp = fs.mkdtempSync(path.join(E2E_ROOT, '.tmp-gradle space-'));
      try {
        fs.writeFileSync(
          path.join(spaceTmp, 'gradlew.bat'),
          '@echo off\r\necho GRADLE_OK %*\r\n',
          'utf8',
        );
        const spaceSpec = resolveGradleCommand({
          androidRoot: spaceTmp,
          tasks: [':core-model:test', '--no-daemon'],
          platform: 'win32',
          envSetupPath: null,
        });
        const execOut = await execFileAsync(spaceSpec.command, spaceSpec.args, {
          cwd: spaceTmp,
          windowsVerbatimArguments: Boolean(spaceSpec.windowsVerbatimArguments),
        });
        expect(execOut.stdout).toContain('GRADLE_OK');
        expect(execOut.stdout).toContain(':core-model:test');
      } finally {
        fs.rmSync(spaceTmp, { recursive: true, force: true });
      }
    }

    // Validate canonical 4-frame HostLink v2 golden vectors against both JSON Schema and TS runtime parser
    const hostLinkVectorsPath = path.resolve(
      cfg.appRoot,
      '../contracts/golden-vectors/host-link-v2.json',
    );
    const hostLinkVectors = JSON.parse(fs.readFileSync(hostLinkVectorsPath, 'utf8')) as {
      schemaVersion: number;
      validFrames: Array<{ id: string; frameType: string; domain: string; frame: unknown }>;
      invalidFrames: Array<{ id: string; reason: string; frame: unknown }>;
    };
    expect(hostLinkVectors.schemaVersion).toBe(2);

    const seenFrameTypes = new Set<string>();
    const seenDomains = new Set<string>();
    for (const entry of hostLinkVectors.validFrames) {
      seenFrameTypes.add(entry.frameType);
      seenDomains.add(entry.domain);

      const schemaCheck = validateHostLinkFrame(entry.frame);
      expect(
        schemaCheck.ok,
        `Valid HostLink v2 vector "${entry.id}" failed schema: ${schemaCheck.errors.join('; ')}`,
      ).toBe(true);

      const serialized = JSON.stringify(entry.frame);
      const parsed = parseHostLinkFrame(serialized);
      expect(parsed, `parseHostLinkFrame rejected valid vector "${entry.id}"`).not.toBeNull();
      expect(parsed).toEqual(entry.frame);

      if (entry.frameType === 'intent_req') {
        expect(parseHostToWebFrame(serialized)).toBeNull();
      } else {
        expect(parseHostToWebFrame(serialized)).toEqual(entry.frame);
      }
    }
    expect([...seenFrameTypes].sort()).toEqual([
      'intent_req',
      'intent_res',
      'state_patch',
      'telemetry',
    ]);
    expect([...seenDomains].sort()).toEqual(['capture', 'notebook', 'playback', 'vault']);

    for (const entry of hostLinkVectors.invalidFrames) {
      const schemaCheck = validateHostLinkFrame(entry.frame);
      expect(
        schemaCheck.ok,
        `Invalid HostLink v2 vector "${entry.id}" (${entry.reason}) unexpectedly passed schema`,
      ).toBe(false);
      expect(
        parseHostLinkFrame(entry.frame),
        `parseHostLinkFrame failed to reject invalid vector "${entry.id}" (${entry.reason})`,
      ).toBeNull();
    }

    // Direct HostLink v2 JSON schema & runtime validator reject raw secret leaks
    const leakedSecretFrame = {
      frame: 'state_patch',
      kind: 'delta',
      generation: 1,
      domain: 'vault',
      patch: { apiKey: 'raw-secret-must-fail', hasApiKey: true },
    };
    expect(validateHostLinkFrame(leakedSecretFrame).ok).toBe(false);
    expect(parseHostLinkFrame(leakedSecretFrame)).toBeNull();

    // Verify all canonical 4-frame sample-envelopes builders produce strictly valid HostLink v2 frames
    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id });
    const block = makeNoteBlock({ lectureId: lecture.id });
    const sampleFrames: HostLinkFrame[] = [
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [block],
        revision: 1,
      }),
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [{ type: 'insert', block }],
        searchQuery: 'binary',
        searchHits: [],
      }),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        lastAbnormalTermination: makeAbnormalTermination({ lectureId: lecture.id }),
      }),
      makeCaptureDelta({ captureState: 'PAUSED', pendingChunks: 2, isSilenced: false }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING', elapsedMs: 12_000 }),
      makeCaptionTelemetry(lecture.id, 'Binary search runs in O(log n)', { timestampMs: 12_000 }),
      makeCaptionTelemetry(lecture.id, 'Eigenvalues satisfy Av = lambda v.', {
        source: 'meet_caption',
        speaker: 'Prof. Tran',
        lineId: 'turn-1',
        timestampMs: 12_500,
      }),
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
        available: true,
      }),
      makePlaybackDelta({ speed: 1.5, isPlaying: false }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 15_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.5,
      }),
      makeVaultReset({
        theme: 'dark',
        endpoint: makeEndpointConfig(),
        preferences: makeStudioPreferences(),
      }),
      makeVaultDelta({ theme: 'light', hasApiKey: false, vaultStatus: 'corrupted' }),
      makeIntentReplyOk('op_test_1', makeEndpointHealthResult()),
      makeIntentReplyOk('op_export_1', makeExportResultData({ mode: 'clipboard', message: 'Copied' })),
      makeIntentReplyError('op_fail_1', 'NETWORK_ERROR', 'Could not reach server.'),
      makeIntentRequest('notebook.ready', { anchorBlockId: null }),
      makeIntentRequest('capture.start', { courseId: course.id, sourceId: 'mic_default' }),
      makeIntentRequest('playback.seek', { lectureId: lecture.id, positionMs: 12_000 }),
      makeIntentRequest('vault.setTheme', { theme: 'dark' }),
    ];

    for (const frame of sampleFrames) {
      const schemaCheck = validateHostLinkFrame(frame);
      expect(
        schemaCheck.ok,
        `Sample builder frame failed schema (${JSON.stringify(frame)}): ${schemaCheck.errors.join('; ')}`,
      ).toBe(true);
      const parsed = parseHostLinkFrame(JSON.stringify(frame));
      expect(parsed, `parseHostLinkFrame rejected sample frame: ${JSON.stringify(frame)}`).not.toBeNull();
    }
  });

  test('@contract android-core: :core-model JVM unit tests pass via Gradle --no-daemon and stop daemons', async () => {
    const cfg = readE2eConfig();
    const result = await runGradleTask(':core-model:test', {
      androidRoot: cfg.androidRoot,
    });
    expect(result.daemonStopped).toBe(true);
    expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  test('@contract android-manifest: AndroidManifest.xml declares all required permissions', () => {
    const cfg = readE2eConfig();
    const manifestPath = path.join(
      cfg.androidRoot,
      'app/src/main/AndroidManifest.xml',
    );
    const xml = fs.readFileSync(manifestPath, 'utf8');
    for (const perm of [
      'android.permission.INTERNET',
      'android.permission.RECORD_AUDIO',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_MICROPHONE',
      'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
      'android.permission.POST_NOTIFICATIONS',
    ]) {
      expect(xml, `Missing ${perm} in AndroidManifest.xml`).toContain(perm);
    }
    for (const forbiddenPerm of [
      'android.permission.WAKE_LOCK',
      'android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS',
    ]) {
      expect(
        xml,
        `Play Vitals compliance forbids ${forbiddenPerm} in AndroidManifest.xml`,
      ).not.toContain(forbiddenPerm);
    }
  });

  test('@contract audio-fixtures: all 6 deterministic Ogg Opus & 16kHz PCM WAV fixtures pass ffprobe & OpusHead validation', async () => {
    const oggFixtures = [
      'binary_search_clean.ogg',
      'silence_room.ogg',
      'backtrack_correction.ogg',
      'vi_en_lecture.ogg',
    ];

    for (const filename of oggFixtures) {
      const fullPath = path.join(AUDIO_FIXTURES_DIR, filename);
      expect(fs.existsSync(fullPath), `Missing audio fixture: ${fullPath}`).toBe(true);
      const probe = await runFfprobe(fullPath);
      expect(probe.format?.format_name).toBe('ogg');
      expect(probe.streams?.[0]?.codec_name).toBe('opus');
      expect(probe.streams?.[0]?.channels).toBe(1);
      expect(probe.streams?.[0]?.sample_rate).toBe('48000');

      const buf = fs.readFileSync(fullPath);
      expect(buf.subarray(28, 36).toString('ascii')).toBe('OpusHead');
      expect(buf.readUInt8(37)).toBe(1);
      expect(buf.readUInt32LE(40)).toBe(16000);
    }

    const wavExpectations: Array<{ file: string; minDuration: number }> = [
      { file: 'cs_lecture_noisy_80hz.wav', minDuration: 3.0 },
      { file: 'long_continuous_25s.wav', minDuration: 24.5 },
    ];

    for (const item of wavExpectations) {
      const fullPath = path.join(AUDIO_FIXTURES_DIR, item.file);
      expect(fs.existsSync(fullPath), `Missing audio fixture: ${fullPath}`).toBe(true);
      const probe = await runFfprobe(fullPath);
      expect(probe.format?.format_name).toBe('wav');
      expect(probe.streams?.[0]?.codec_name).toBe('pcm_s16le');
      expect(probe.streams?.[0]?.sample_rate).toBe('16000');
      expect(probe.streams?.[0]?.channels).toBe(1);
      expect(Number(probe.format?.duration ?? 0)).toBeGreaterThanOrEqual(
        item.minDuration,
      );
    }
  });

  test('@contract ai-client: handles HTTP 401/500, unreachable endpoint, string-safe comma repair, and transient timeout retry', async () => {
    let mode: '401' | '500' | 'timeout-then-ok' | 'always-timeout' | 'fenced-code-comma' = '401';
    let attemptCount = 0;

    const server = http.createServer((_req, res) => {
      attemptCount++;
      if (mode === '401' || mode === '500') {
        const status = mode === '401' ? 401 : 500;
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: `Simulated ${status}` } }));
        return;
      }

      if (mode === 'timeout-then-ok' && attemptCount === 1) {
        // Hang longer than timeoutMs on attempt 1, then succeed on retry
        setTimeout(() => {
          if (!res.writableEnded) res.destroy();
        }, 600);
        return;
      }

      if (mode === 'always-timeout') {
        setTimeout(() => {
          if (!res.writableEnded) res.destroy();
        }, 600);
        return;
      }

      const content =
        mode === 'fenced-code-comma'
          ? 'Sure:\n```json\n{"verbatim_heard":"int a[] = {1, 2, };","no_lecture_content":false,"ops":[{"op":"append_block","type":"code","content_md":"int x[] = {4, 5, };",},]}\n```\nNote: {see above}'
          : '{"verbatim_heard":"recovered","no_lecture_content":false,"ops":[]}';

      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'mock-model',
          choices: [{ message: { content } }],
        }),
      );
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral HTTP test server');
    }

    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const client = new AiTestClient({ baseUrl, timeoutMs: 250, timeoutRetries: 1 });
    const oggPath = path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg');

    try {
      attemptCount = 0;
      mode = '401';
      await expect(client.sendAudioChunk(oggPath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 401,
      } satisfies Partial<AiHttpError>);
      expect(attemptCount).toBe(1); // Never retries HTTP 401

      attemptCount = 0;
      mode = '500';
      await expect(client.sendAudioChunk(oggPath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 500,
      } satisfies Partial<AiHttpError>);
      expect(attemptCount).toBe(1); // Never retries HTTP 500

      attemptCount = 0;
      mode = 'timeout-then-ok';
      const retried = await client.sendAudioChunk(oggPath);
      expect(retried.parsed.verbatim_heard).toBe('recovered');
      expect(attemptCount).toBe(2);

      attemptCount = 0;
      mode = 'always-timeout';
      await expect(
        client.sendAudioChunk(oggPath, { timeoutRetries: 0 }),
      ).rejects.toThrow();
      expect(attemptCount).toBe(1);

      mode = 'fenced-code-comma';
      const fencedRes = await client.sendAudioChunk(oggPath);
      expect(fencedRes.parsed.verbatim_heard).toBe('int a[] = {1, 2, };');
      expect(fencedRes.parsed.ops[0]?.content_md).toBe('int x[] = {4, 5, };');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Closed port -> network connection error (no timeout retry)
    await expect(client.checkModels()).rejects.toThrow();
  });

  test.describe('@contract live-ai :8045/v1', () => {
    test.describe.configure({ retries: 1 });
    test.beforeEach(() => {
      test.setTimeout(210_000);
      const cfg = readE2eConfig();
      test.skip(
        cfg.liveAiMode === '0',
        'E2E_LIVE_AI=0 explicitly disabled live AI checks',
      );
    });

    test('@contract live-ai: /v1/models exposes gemini-4-hydrogen-low and -medium with audio/ogg support', async () => {
      const cfg = readE2eConfig();
      const client = new AiTestClient();
      const models = await client.checkModels();

      const live = models.find((m) => m.id === cfg.liveModel);
      const consolidator = models.find((m) => m.id === cfg.consolidatorModel);

      expect(live, `Missing model ${cfg.liveModel}`).toBeDefined();
      expect(live?.supportsAudioOgg).toBe(true);
      expect(consolidator, `Missing model ${cfg.consolidatorModel}`).toBeDefined();
      expect(consolidator?.supportsAudioOgg).toBe(true);
    });

    test('@contract live-ai: binary_search_clean.ogg -> gemini-4-hydrogen-low returns valid G4 JSON with verbatim_heard and lecture ops', async () => {
      const client = new AiTestClient();
      const res = await client.sendAudioChunk(
        path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
        { glossaryHint: 'binary search, Big-O, sorted array', startMs: 0, endMs: 7040 },
      );

      expect(res.status).toBe(200);
      expect(res.parsed.no_lecture_content).toBe(false);
      const transcript = (res.parsed.verbatim_heard ?? res.parsed.raw_transcript ?? '').toLowerCase();
      expect(transcript).toContain('binary search');
      expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    });

    test('@contract live-ai: silence_room.ogg -> gemini-4-hydrogen-low returns no_lecture_content: true and empty ops', async () => {
      const client = new AiTestClient();
      const res = await client.sendAudioChunk(
        path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg'),
        { startMs: 0, endMs: 5010 },
      );

      expect(res.status).toBe(200);
      expect(res.parsed.no_lecture_content).toBe(true);
      expect(res.parsed.ops).toEqual([]);
    });

    test('@contract live-ai: backtrack_correction.ogg with prior draft block emits update_block or retract_block', async () => {
      const client = new AiTestClient();
      const res = await client.sendAudioChunk(
        path.join(AUDIO_FIXTURES_DIR, 'backtrack_correction.ogg'),
        {
          startMs: 7040,
          endMs: 13590,
          priorContext: JSON.stringify([
            {
              id: 'blk_101',
              type: 'bullet',
              content_md: 'Time complexity is $O(n^2)$.',
            },
          ]),
        },
      );

      expect(res.status).toBe(200);
      expect(res.parsed.no_lecture_content).toBe(false);
      const hasCorrection = res.parsed.ops.some(
        (op) =>
          (op.op === 'update_block' || op.op === 'retract_block') &&
          op.target_id === 'blk_101',
      );
      expect(
        hasCorrection,
        `Expected update_block or retract_block for blk_101, got: ${JSON.stringify(res.parsed.ops)}`,
      ).toBe(true);
    });

    test('@contract live-ai: consolidateDrafts on gemini-4-hydrogen-medium returns valid G4 JSON within budget', async () => {
      const client = new AiTestClient();
      const res = await client.consolidateDrafts(
        [
          { id: 'd1', type: 'paragraph', content_md: 'Binary search works on sorted arrays.' },
          { id: 'd2', type: 'paragraph', content_md: 'At each step it checks the middle element.' },
          { id: 'd3', type: 'paragraph', content_md: 'Time complexity is O(log n).' },
        ],
        { glossaryHint: 'binary search, Big-O' },
      );

      expect(res.status).toBe(200);
      expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    });
  });
});
