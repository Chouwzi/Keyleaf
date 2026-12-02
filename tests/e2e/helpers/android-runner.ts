import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { readE2eConfig } from './env';
import { findEmojiMatches, findJargonViolations } from './ui-audit';

export interface GradleRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  daemonStopped: boolean;
}

export interface BridgeParityReport {
  ok: boolean;
  mismatches: string[];
  checkedCounts: {
    kotlinToWeb: number;
    webToKotlin: number;
    blockTypes: number;
    blockStatuses: number;
    calloutKinds: number;
    blockDeltaVariants: number;
    sanitizedMutations: number;
    modelsChecked: number;
  };
}

export interface AndroidUxScanReport {
  ok: boolean;
  scannedFiles: string[];
  violations: Array<{
    file: string;
    line: number;
    rule: 'UX-1' | 'UX-2';
    token: string;
    snippet: string;
  }>;
}

export interface ApkInspectionResult {
  apkPath: string;
  exists: boolean;
  totalEntries: number;
  hasWebAssetsIndex: boolean;
  webAssetEntries: number;
  hasSileroVad: boolean;
  sileroVadSize: number;
  arm64NativeLibs: string[];
  manifestStrings: string[];
  missingManifestPermissions: string[];
}

const GLOBAL_GRADLE_LOCK_PATH = path.join(os.tmpdir(), 'voicenote-e2e-gradle-global.lock');
const GLOBAL_GRADLE_RECLAIM_PATH = path.join(
  os.tmpdir(),
  'voicenote-e2e-gradle-global.reclaim',
);
const GLOBAL_LOCK_STALE_MS = 6 * 60_000;
const GLOBAL_LOCK_WAIT_MS = 10 * 60_000;
const GLOBAL_LOCK_POLL_MS = 150;

let gradleQueue: Promise<unknown> = Promise.resolve();
const gradleLockContext = new AsyncLocalStorage<boolean>();

interface GlobalLockRecord {
  pid?: number;
  token?: string;
  createdAt?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isGlobalLockStale(lockPath: string): { stale: boolean; snapshotRaw?: string } {
  let stat: fs.Stats;
  let raw: string;
  try {
    stat = fs.statSync(lockPath);
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    return { stale: false };
  }

  const ageMs = Date.now() - stat.mtimeMs;
  if (!raw.trim()) {
    return { stale: ageMs > 5_000, snapshotRaw: raw };
  }

  try {
    const parsed = JSON.parse(raw) as GlobalLockRecord;
    const pidAlive = typeof parsed.pid === 'number' ? isPidAlive(parsed.pid) : true;
    const createdAgeMs =
      typeof parsed.createdAt === 'number' ? Date.now() - parsed.createdAt : ageMs;
    if (!pidAlive && ageMs > 1_000) {
      return { stale: true, snapshotRaw: raw };
    }
    if (ageMs > GLOBAL_LOCK_STALE_MS && createdAgeMs > GLOBAL_LOCK_STALE_MS) {
      return { stale: true, snapshotRaw: raw };
    }
    return { stale: false };
  } catch {
    return { stale: ageMs > 5_000, snapshotRaw: raw };
  }
}

async function acquireGlobalGradleLock(): Promise<string> {
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const deadline = Date.now() + GLOBAL_LOCK_WAIT_MS;

  while (true) {
    try {
      const fd = fs.openSync(GLOBAL_GRADLE_LOCK_PATH, 'wx');
      try {
        const record: GlobalLockRecord = {
          pid: process.pid,
          token,
          createdAt: Date.now(),
        };
        fs.writeFileSync(fd, JSON.stringify(record), 'utf8');
      } catch (writeErr) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
        try {
          fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
        } catch {
          // ignore cleanup error
        }
        throw writeErr;
      }
      fs.closeSync(fd);
      return token;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }

      const staleCheck = isGlobalLockStale(GLOBAL_GRADLE_LOCK_PATH);
      if (staleCheck.stale) {
        try {
          const reclaimFd = fs.openSync(GLOBAL_GRADLE_RECLAIM_PATH, 'wx');
          fs.closeSync(reclaimFd);
          try {
            const recheck = isGlobalLockStale(GLOBAL_GRADLE_LOCK_PATH);
            if (recheck.stale && recheck.snapshotRaw === staleCheck.snapshotRaw) {
              fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
            }
          } finally {
            fs.rmSync(GLOBAL_GRADLE_RECLAIM_PATH, { force: true });
          }
        } catch {
          try {
            const rStat = fs.statSync(GLOBAL_GRADLE_RECLAIM_PATH);
            if (Date.now() - rStat.mtimeMs > 5_000) {
              fs.rmSync(GLOBAL_GRADLE_RECLAIM_PATH, { force: true });
            }
          } catch {
            // Reclaim guard already released
          }
          await sleep(50);
        }
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting ${GLOBAL_LOCK_WAIT_MS}ms for cross-process Gradle lock at ${GLOBAL_GRADLE_LOCK_PATH}`,
        );
      }
      await sleep(GLOBAL_LOCK_POLL_MS);
    }
  }
}

function releaseGlobalGradleLock(token: string): void {
  try {
    const raw = fs.readFileSync(GLOBAL_GRADLE_LOCK_PATH, 'utf8');
    const parsed = JSON.parse(raw) as GlobalLockRecord;
    if (parsed.token === token) {
      fs.rmSync(GLOBAL_GRADLE_LOCK_PATH, { force: true });
    }
  } catch {
    // Lock file already reclaimed or deleted
  }
}

async function withGlobalGradleLock<T>(fn: () => Promise<T>): Promise<T> {
  if (gradleLockContext.getStore() === true) {
    return await fn();
  }

  const runWithLock = async (): Promise<T> => {
    const token = await acquireGlobalGradleLock();
    try {
      return await gradleLockContext.run(true, fn);
    } finally {
      releaseGlobalGradleLock(token);
    }
  };

  const next = gradleQueue.then(runWithLock, runWithLock);
  gradleQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function runPowershell(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      'pwsh',
      ['-NoProfile', '-NonInteractive', '-Command', command],
      {
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`PowerShell command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

export function runGradleTask(
  tasks: string | string[],
  opts: { androidRoot?: string; timeoutMs?: number } = {},
): Promise<GradleRunResult> {
  const taskList = Array.isArray(tasks) ? tasks : [tasks];
  for (const t of taskList) {
    if (/(emulator|avdmanager|adb\s+emu)/i.test(t)) {
      throw new Error(`Forbidden emulator command in Gradle tasks: "${t}"`);
    }
  }

  return withGlobalGradleLock(async (): Promise<GradleRunResult> => {
    const cfg = readE2eConfig();
    const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
    const timeoutMs = opts.timeoutMs ?? 240_000;
    const envSetupPath = path.resolve(androidRoot, '../scripts/env-setup.ps1');
    const envPrefix = fs.existsSync(envSetupPath)
      ? `. "${envSetupPath}" | Out-Null; `
      : '';
    const taskArgs = taskList.map((t) => `"${t}"`).join(' ');

    const started = Date.now();
    let exitCode = 1;
    let stdout = '';
    let stderr = '';
    let daemonStopped = false;

    try {
      const res = await runPowershell(
        `${envPrefix}& ".\\gradlew.bat" ${taskArgs} --no-daemon --console=plain`,
        androidRoot,
        timeoutMs,
      );
      exitCode = res.exitCode;
      stdout = res.stdout;
      stderr = res.stderr;
    } finally {
      try {
        const stopRes = await runPowershell(
          `${envPrefix}& ".\\gradlew.bat" --stop`,
          androidRoot,
          60_000,
        );
        daemonStopped = stopRes.exitCode === 0;
      } catch {
        daemonStopped = false;
      }
    }

    return {
      exitCode,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      daemonStopped,
    };
  });
}

function extractRegexGroups(text: string, regex: RegExp): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(regex)) {
    if (m[1] !== undefined) out.push(m[1]);
  }
  return out;
}

function extractEnumBlock(text: string, enumName: string): string {
  const idx = text.indexOf(`enum class ${enumName}`);
  if (idx === -1) return '';
  const openBrace = text.indexOf('{', idx);
  if (openBrace === -1) return '';
  let depth = 0;
  for (let i = openBrace; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) {
        return text.slice(openBrace + 1, i);
      }
    }
  }
  return '';
}

function findBalancedParenEnd(text: string, openParenIdx: number): number {
  let depth = 0;
  let inString = false;
  let inTripleString = false;

  for (let i = openParenIdx; i < text.length; i++) {
    if (inTripleString) {
      if (text.startsWith('"""', i)) {
        inTripleString = false;
        i += 2;
      }
      continue;
    }

    const ch = text[i]!;
    if (inString) {
      if (ch === '\\') {
        i++;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (text.startsWith('"""', i)) {
      inTripleString = true;
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
      continue;
    }

    if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }

  return -1;
}

export function extractKotlinDataClassFields(text: string, className: string): string[] {
  const re = new RegExp(`\\bdata\\s+class\\s+${className}\\s*\\(`, 'm');
  const m = text.match(re);
  if (!m || m.index === undefined) return [];
  const openIdx = m.index + m[0].length - 1;
  const closeIdx = findBalancedParenEnd(text, openIdx);
  if (closeIdx === -1) return [];
  const params = text.slice(openIdx + 1, closeIdx);
  return extractRegexGroups(params, /\bval\s+([A-Za-z0-9_]+)\s*:/g);
}

function extractTsInterfaceFields(text: string, ifaceName: string): string[] {
  const re = new RegExp(`export interface ${ifaceName}\\s*\\{([\\s\\S]*?)\\n\\}`, 'm');
  const m = text.match(re);
  if (!m || m[1] === undefined) return [];
  return extractRegexGroups(m[1], /^\s*([A-Za-z0-9_]+)\??\s*:/gm);
}

function extractTsStringArray(text: string, constName: string): string[] {
  const re = new RegExp(`export const ${constName}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm');
  const m = text.match(re);
  if (!m || m[1] === undefined) return [];
  return extractRegexGroups(m[1], /'([^']+)'/g);
}

function extractTsStringSet(text: string, constName: string): string[] {
  const re = new RegExp(`const ${constName}[^=]*=\\s*new Set\\(\\[([\\s\\S]*?)\\]\\)`, 'm');
  const m = text.match(re);
  if (!m || m[1] === undefined) return [];
  return extractRegexGroups(m[1], /'([^']+)'/g);
}

function compareSets(label: string, kotlinVals: string[], tsVals: string[], mismatches: string[]): void {
  const kSet = new Set(kotlinVals);
  const tSet = new Set(tsVals);
  for (const v of kSet) {
    if (!tSet.has(v)) mismatches.push(`${label}: missing in TS -> "${v}"`);
  }
  for (const v of tSet) {
    if (!kSet.has(v)) mismatches.push(`${label}: missing in Kotlin -> "${v}"`);
  }
}

export async function verifyBridgeSchemaParity(
  opts: { androidRoot?: string; webCanvasRoot?: string } = {},
): Promise<BridgeParityReport> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const webCanvasRoot = path.resolve(opts.webCanvasRoot ?? cfg.appRoot);

  const coreDir = path.join(
    androidRoot,
    'core-model/src/main/kotlin/com/voicenote/core/model',
  );
  const bridgeKt = fs.readFileSync(path.join(coreDir, 'BridgeModels.kt'), 'utf8');
  const blockKt = fs.readFileSync(path.join(coreDir, 'BlockModels.kt'), 'utf8');
  const courseKt = fs.readFileSync(path.join(coreDir, 'CourseLectureModels.kt'), 'utf8');
  const audioKt = fs.readFileSync(path.join(coreDir, 'AudioModels.kt'), 'utf8');
  const settingsKt = fs.readFileSync(path.join(coreDir, 'SettingsAndAiModels.kt'), 'utf8');
  const outboxKt = fs.readFileSync(path.join(coreDir, 'OutboxPatchModels.kt'), 'utf8');
  const typesTs = fs.readFileSync(path.join(webCanvasRoot, 'src/bridge-client/types.ts'), 'utf8');

  const mismatches: string[] = [];

  // 1. BridgeMessageType (8 Kotlin->Web, 23 Web->Kotlin)
  const webSectionStart = bridgeKt.indexOf('// WebView -> Kotlin');
  const kotlinSection = webSectionStart !== -1 ? bridgeKt.slice(0, webSectionStart) : bridgeKt;
  const webSection = webSectionStart !== -1 ? bridgeKt.slice(webSectionStart) : '';

  const ktToWeb = extractRegexGroups(kotlinSection, /const val [A-Z0-9_]+\s*=\s*"([^"]+)"/g);
  const ktWebToKt = extractRegexGroups(webSection, /const val [A-Z0-9_]+\s*=\s*"([^"]+)"/g);
  const tsKtToWeb = extractTsStringArray(typesTs, 'KOTLIN_MESSAGE_TYPES');
  const tsWebToKt = extractTsStringArray(typesTs, 'WEB_MESSAGE_TYPES');

  compareSets('BridgeMessageType(Kotlin->Web)', ktToWeb, tsKtToWeb, mismatches);
  compareSets('BridgeMessageType(Web->Kotlin)', ktWebToKt, tsWebToKt, mismatches);

  // 2. Wire enums
  const ktBlockTypes = extractRegexGroups(extractEnumBlock(blockKt, 'BlockType'), /@SerialName\("([^"]+)"\)/g);
  const tsBlockTypes = extractTsStringSet(typesTs, 'BLOCK_TYPE_SET');
  compareSets('BlockType', ktBlockTypes, tsBlockTypes, mismatches);

  const ktBlockStatuses = extractRegexGroups(extractEnumBlock(blockKt, 'BlockStatus'), /@SerialName\("([^"]+)"\)/g);
  const tsBlockStatuses = extractTsStringSet(typesTs, 'BLOCK_STATUS_SET');
  compareSets('BlockStatus', ktBlockStatuses, tsBlockStatuses, mismatches);

  const ktCalloutKinds = extractRegexGroups(extractEnumBlock(blockKt, 'CalloutKind'), /@SerialName\("([^"]+)"\)/g);
  const tsCalloutKinds = extractTsStringSet(typesTs, 'CALLOUT_KIND_SET');
  compareSets('CalloutKind', ktCalloutKinds, tsCalloutKinds, mismatches);

  const ktThemes = extractRegexGroups(extractEnumBlock(settingsKt, 'AppTheme'), /@SerialName\("([^"]+)"\)/g);
  const tsThemes = extractTsStringSet(typesTs, 'APP_THEME_SET');
  compareSets('AppTheme', ktThemes, tsThemes, mismatches);

  const ktExportModes = extractRegexGroups(extractEnumBlock(bridgeKt, 'ExportMode'), /@SerialName\("([^"]+)"\)/g);
  const tsExportModes = extractTsStringSet(typesTs, 'EXPORT_MODE_SET');
  compareSets('ExportMode', ktExportModes, tsExportModes, mismatches);

  const ktCaptureStates = extractRegexGroups(extractEnumBlock(audioKt, 'CaptureState'), /^\s*([A-Z_]+),?\s*$/gm);
  const tsCaptureStates = extractTsStringSet(typesTs, 'CAPTURE_STATE_SET');
  compareSets('CaptureState', ktCaptureStates, tsCaptureStates, mismatches);

  const ktLectureStatuses = extractRegexGroups(extractEnumBlock(courseKt, 'LectureStatus'), /^\s*([A-Z_]+),?\s*$/gm);
  const tsLectureStatuses = extractTsStringSet(typesTs, 'LECTURE_STATUS_SET');
  compareSets('LectureStatus', ktLectureStatuses, tsLectureStatuses, mismatches);

  // 3. Sealed BlockDelta & SanitizedBlockMutation
  const blockDeltaStart = outboxKt.indexOf('sealed interface BlockDelta');
  const blockDeltaSection = blockDeltaStart !== -1 ? outboxKt.slice(blockDeltaStart) : '';
  const ktDeltaVariants = extractRegexGroups(blockDeltaSection, /@SerialName\("([^"]+)"\)/g);
  compareSets('BlockDelta', ktDeltaVariants, ['insert', 'update', 'retract', 'replace'], mismatches);

  const sanitizedStart = outboxKt.indexOf('sealed interface SanitizedBlockMutation');
  const sanitizedEnd = blockDeltaStart !== -1 ? blockDeltaStart : outboxKt.length;
  const sanitizedSection =
    sanitizedStart !== -1 ? outboxKt.slice(sanitizedStart, sanitizedEnd) : '';
  const ktSanitizedOps = extractRegexGroups(sanitizedSection, /@SerialName\("([^"]+)"\)/g);
  compareSets(
    'SanitizedBlockMutation',
    ktSanitizedOps,
    ['append_block', 'insert_after', 'append_lines', 'update_block', 'retract_block'],
    mismatches,
  );

  // 4. Data class <-> TS interface field parity
  const modelPairs: Array<{ ktSource: string; ktName: string; tsName: string }> = [
    { ktSource: courseKt, ktName: 'Course', tsName: 'Course' },
    { ktSource: courseKt, ktName: 'Lecture', tsName: 'Lecture' },
    { ktSource: blockKt, ktName: 'NoteBlock', tsName: 'NoteBlock' },
    { ktSource: blockKt, ktName: 'SearchHit', tsName: 'SearchHit' },
    { ktSource: settingsKt, ktName: 'AppSettings', tsName: 'AppSettings' },
    { ktSource: bridgeKt, ktName: 'PermissionStatus', tsName: 'PermissionStatus' },
    { ktSource: bridgeKt, ktName: 'AudioStatusPayload', tsName: 'AudioStatusPayload' },
    { ktSource: audioKt, ktName: 'PlaybackProgress', tsName: 'PlaybackProgress' },
    { ktSource: settingsKt, ktName: 'EndpointHealth', tsName: 'TestConnectionResultPayload' },
    { ktSource: bridgeKt, ktName: 'HydrateStatePayload', tsName: 'HydrateStatePayload' },
    { ktSource: bridgeKt, ktName: 'ApplyPatchOpsPayload', tsName: 'ApplyPatchOpsPayload' },
    { ktSource: bridgeKt, ktName: 'LiveTranscriptPayload', tsName: 'LiveTranscriptPayload' },
    { ktSource: bridgeKt, ktName: 'SearchResultsPayload', tsName: 'SearchResultsPayload' },
    { ktSource: bridgeKt, ktName: 'ExportResultPayload', tsName: 'ExportResultPayload' },
  ];

  for (const pair of modelPairs) {
    const ktFields = extractKotlinDataClassFields(pair.ktSource, pair.ktName);
    const tsFields = extractTsInterfaceFields(typesTs, pair.tsName);
    compareSets(`${pair.ktName}<->${pair.tsName}`, ktFields, tsFields, mismatches);
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    checkedCounts: {
      kotlinToWeb: ktToWeb.length,
      webToKotlin: ktWebToKt.length,
      blockTypes: ktBlockTypes.length,
      blockStatuses: ktBlockStatuses.length,
      calloutKinds: ktCalloutKinds.length,
      blockDeltaVariants: ktDeltaVariants.length,
      sanitizedMutations: ktSanitizedOps.length,
      modelsChecked: modelPairs.length,
    },
  };
}

function walkFilesByExt(dir: string, exts: ReadonlySet<string>): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFilesByExt(full, exts));
    } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function lineOfOffset(text: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, text.length);
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
    }
  }
  return line;
}

function maskXmlComments(xml: string): string {
  return xml.replace(/<!--[\s\S]*?-->/g, (comment) => comment.replace(/[^\n]/g, ' '));
}

function maskKotlinComments(src: string): string {
  let out = '';
  let inString = false;
  let inTripleString = false;
  let inLineComment = false;
  let blockCommentDepth = 0;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i]!;
    const next = i + 1 < src.length ? src[i + 1] : '';

    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        out += '\n';
      } else {
        out += ch === '\r' ? '\r' : ' ';
      }
      continue;
    }

    if (blockCommentDepth > 0) {
      if (ch === '/' && next === '*') {
        blockCommentDepth++;
        out += '  ';
        i++;
      } else if (ch === '*' && next === '/') {
        blockCommentDepth--;
        out += '  ';
        i++;
      } else {
        out += ch === '\n' || ch === '\r' ? ch : ' ';
      }
      continue;
    }

    if (inTripleString) {
      if (src.startsWith('"""', i)) {
        inTripleString = false;
        out += '"""';
        i += 2;
      } else {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) {
        out += src[++i]!;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      out += '  ';
      i++;
      continue;
    }

    if (ch === '/' && next === '*') {
      blockCommentDepth = 1;
      out += '  ';
      i++;
      continue;
    }

    if (src.startsWith('"""', i)) {
      inTripleString = true;
      out += '"""';
      i += 2;
      continue;
    }

    if (ch === '"') {
      inString = true;
    }
    out += ch;
  }

  return out;
}

export async function scanAndroidStringsForUx(
  opts: { androidRoot?: string } = {},
): Promise<AndroidUxScanReport> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const appMain = path.join(androidRoot, 'app/src/main');
  const scannedFiles: string[] = [];
  const violations: AndroidUxScanReport['violations'] = [];
  const seenViolations = new Set<string>();

  const checkString = (file: string, line: number, text: string) => {
    for (const emoji of findEmojiMatches(text)) {
      const key = `${file}:${line}:UX-2:${emoji}`;
      if (seenViolations.has(key)) continue;
      seenViolations.add(key);
      violations.push({
        file,
        line,
        rule: 'UX-2',
        token: emoji,
        snippet: text.slice(0, 120),
      });
    }
    for (const term of findJargonViolations(text)) {
      const key = `${file}:${line}:UX-1:${term}`;
      if (seenViolations.has(key)) continue;
      seenViolations.add(key);
      violations.push({
        file,
        line,
        rule: 'UX-1',
        token: term,
        snippet: text.slice(0, 120),
      });
    }
  };

  // 1. Scan res/values*/strings.xml across multiline XML & nested inline tags
  const resDir = path.join(appMain, 'res');
  if (fs.existsSync(resDir)) {
    for (const xmlPath of walkFilesByExt(resDir, new Set(['.xml']))) {
      if (path.basename(xmlPath) !== 'strings.xml') continue;
      const rel = path.relative(androidRoot, xmlPath).replace(/\\/g, '/');
      scannedFiles.push(rel);
      const rawXml = fs.readFileSync(xmlPath, 'utf8');
      const maskedXml = maskXmlComments(rawXml);
      for (const m of maskedXml.matchAll(/<string\b[^>]*>([\s\S]*?)<\/string>/g)) {
        if (m[1] === undefined) continue;
        const cleaned = m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
        if (cleaned) {
          checkString(rel, lineOfOffset(maskedXml, m.index ?? 0), cleaned);
        }
      }
    }
  }

  // 2. Scan Kotlin UI/notification strings in app/src/main/kotlin (full-file balanced parens)
  const ktDir = path.join(appMain, 'kotlin');
  const uiCallStartPattern =
    /\b(setContentTitle|setContentText|setSubText|setTicker|setTitle|setMessage|setPositiveButton|setNegativeButton|setNeutralButton|addAction|Toast\.makeText|NotificationChannel|getString)\s*\(/g;
  const ignoredLiteralPattern =
    /^(android\.permission\.|https?:|com\.voicenote\.|voicenote_|application\/|audio\/|text\/)/;
  const uiVarNamePattern =
    /(title|text|msg|message|label|body|subtitle|summary|description|prompt|banner|toast|status|error|warning|action|button|notification|dialog)/i;
  const nonUiConstPattern = /^(TAG|.*_(?:ID|KEY|ACTION|EXTRA|PREF|URL))$/;

  if (fs.existsSync(ktDir)) {
    for (const ktPath of walkFilesByExt(ktDir, new Set(['.kt']))) {
      const rel = path.relative(androidRoot, ktPath).replace(/\\/g, '/');
      scannedFiles.push(rel);
      const rawSrc = fs.readFileSync(ktPath, 'utf8');
      const src = maskKotlinComments(rawSrc);

      // Collect val/var string declarations in this file
      const varBindings = new Map<string, Array<{ value: string; line: number }>>();
      const varDeclPattern =
        /\b(?:val|var)\s+([A-Za-z0-9_]+)\s*(?::\s*String\??)?\s*=\s*(?:"""([\s\S]*?)"""|"([^"\\]*(?:\\.[^"\\]*)*)")/g;
      for (const vm of src.matchAll(varDeclPattern)) {
        const varName = vm[1] ?? '';
        const val = (vm[2] ?? vm[3] ?? '').trim();
        if (!varName || !val || ignoredLiteralPattern.test(val)) continue;
        const line = lineOfOffset(src, vm.index ?? 0);
        const list = varBindings.get(varName) ?? [];
        list.push({ value: val, line });
        varBindings.set(varName, list);

        if (uiVarNamePattern.test(varName) && !nonUiConstPattern.test(varName)) {
          checkString(rel, line, val);
        }
      }

      // Scan balanced-paren arguments of UI/notification/dialog/toast calls
      for (const callMatch of src.matchAll(uiCallStartPattern)) {
        const openParenIdx = (callMatch.index ?? 0) + callMatch[0].length - 1;
        const closeParenIdx = findBalancedParenEnd(src, openParenIdx);
        if (closeParenIdx === -1) continue;
        const args = src.slice(openParenIdx + 1, closeParenIdx);
        const argsStartOffset = openParenIdx + 1;

        for (const strMatch of args.matchAll(
          /"""([\s\S]*?)"""|"([^"\\]*(?:\\.[^"\\]*)*)"/g,
        )) {
          const val = (strMatch[1] ?? strMatch[2] ?? '').trim();
          if (val && !ignoredLiteralPattern.test(val)) {
            const absOffset = argsStartOffset + (strMatch.index ?? 0);
            checkString(rel, lineOfOffset(src, absOffset), val);
          }
        }

        // Also resolve any variable identifiers passed to UI calls
        for (const idMatch of args.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
          const idName = idMatch[1] ?? '';
          const bound = varBindings.get(idName);
          if (bound) {
            for (const entry of bound) {
              checkString(rel, entry.line, entry.value);
            }
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles,
    violations,
  };
}

interface ZipEntry {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  compressionMethod: number;
  localHeaderOffset: number;
}

function parseZipCentralDirectory(buf: Buffer): ZipEntry[] {
  // Find End of Central Directory (0x06054b50) scanning backwards from EOF
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid APK/ZIP archive: End of Central Directory not found');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  const entries: ZipEntry[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid Central Directory header at offset ${cursor}`);
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const name = buf
      .subarray(cursor + 46, cursor + 46 + fileNameLen)
      .toString('utf8');

    entries.push({
      name,
      compressedSize,
      uncompressedSize,
      compressionMethod,
      localHeaderOffset,
    });
    cursor += 46 + fileNameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBytes(buf: Buffer, entry: ZipEntry): Buffer {
  const lh = entry.localHeaderOffset;
  if (buf.readUInt32LE(lh) !== 0x04034b50) {
    throw new Error(`Invalid local file header for ${entry.name}`);
  }
  const fnLen = buf.readUInt16LE(lh + 26);
  const extraLen = buf.readUInt16LE(lh + 28);
  const dataStart = lh + 30 + fnLen + extraLen;
  const raw = buf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.compressionMethod === 0) return raw;
  if (entry.compressionMethod === 8) return zlib.inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}`);
}

function parseAxmlStringPool(axml: Buffer): string[] {
  // Android binary XML (AXML): chunk type 0x0003 (RES_XML_TYPE), followed by StringPool (0x0001)
  if (axml.length < 16 || axml.readUInt16LE(0) !== 0x0003) {
    return [];
  }
  const headerSize = axml.readUInt16LE(2);
  let offset = headerSize;
  while (offset + 8 <= axml.length) {
    const chunkType = axml.readUInt16LE(offset);
    const chunkSize = axml.readUInt32LE(offset + 4);
    if (chunkType === 0x0001 && offset + 28 <= axml.length) {
      const stringCount = axml.readUInt32LE(offset + 8);
      const flags = axml.readUInt32LE(offset + 16);
      const stringsStart = axml.readUInt32LE(offset + 20);
      const isUtf8 = (flags & (1 << 8)) !== 0;
      const offsetsBase = offset + 28;
      const poolBase = offset + stringsStart;
      const strings: string[] = [];

      for (let i = 0; i < stringCount; i++) {
        const strOff = axml.readUInt32LE(offsetsBase + i * 4);
        let p = poolBase + strOff;
        if (p >= axml.length) continue;

        if (isUtf8) {
          // UTF-16 length (1 or 2 bytes) + UTF-8 byte length (1 or 2 bytes)
          const u16Len = axml[p++] ?? 0;
          if ((u16Len & 0x80) !== 0) p++;
          let u8Len = axml[p++] ?? 0;
          if ((u8Len & 0x80) !== 0) {
            u8Len = ((u8Len & 0x7f) << 8) | (axml[p++] ?? 0);
          }
          strings.push(axml.subarray(p, p + u8Len).toString('utf8'));
        } else {
          let u16Len = axml.readUInt16LE(p);
          p += 2;
          if ((u16Len & 0x8000) !== 0) {
            u16Len = ((u16Len & 0x7fff) << 16) | axml.readUInt16LE(p);
            p += 2;
          }
          strings.push(axml.subarray(p, p + u16Len * 2).toString('utf16le'));
        }
      }
      return strings;
    }
    if (chunkSize <= 0) break;
    offset += chunkSize;
  }
  return [];
}

const REQUIRED_PERMISSIONS = [
  'android.permission.INTERNET',
  'android.permission.RECORD_AUDIO',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MICROPHONE',
  'android.permission.POST_NOTIFICATIONS',
  'android.permission.WAKE_LOCK',
] as const;

export async function inspectApkArtifacts(
  opts: { androidRoot?: string; apkPath?: string } = {},
): Promise<ApkInspectionResult> {
  const cfg = readE2eConfig();
  const androidRoot = path.resolve(opts.androidRoot ?? cfg.androidRoot);
  const apkPath = path.resolve(
    opts.apkPath ?? path.join(androidRoot, 'app/build/outputs/apk/debug/app-debug.apk'),
  );

  if (!fs.existsSync(apkPath)) {
    return {
      apkPath,
      exists: false,
      totalEntries: 0,
      hasWebAssetsIndex: false,
      webAssetEntries: 0,
      hasSileroVad: false,
      sileroVadSize: 0,
      arm64NativeLibs: [],
      manifestStrings: [],
      missingManifestPermissions: [...REQUIRED_PERMISSIONS],
    };
  }

  const buf = fs.readFileSync(apkPath);
  const entries = parseZipCentralDirectory(buf);
  const indexEntry = entries.find((e) => e.name === 'assets/web/index.html');
  const webAssetEntries = entries.filter((e) => e.name.startsWith('assets/web/assets/')).length;
  const vadEntry = entries.find((e) => e.name === 'assets/silero_vad.onnx');
  const arm64NativeLibs = entries
    .filter((e) => e.name.startsWith('lib/arm64-v8a/') && e.name.endsWith('.so'))
    .map((e) => e.name);

  const manifestEntry = entries.find((e) => e.name === 'AndroidManifest.xml');
  const manifestStrings = manifestEntry
    ? parseAxmlStringPool(readZipEntryBytes(buf, manifestEntry))
    : [];
  const manifestSet = new Set(manifestStrings);
  const missingManifestPermissions = REQUIRED_PERMISSIONS.filter(
    (perm) => !manifestSet.has(perm),
  );

  return {
    apkPath,
    exists: true,
    totalEntries: entries.length,
    hasWebAssetsIndex: Boolean(indexEntry && indexEntry.uncompressedSize > 0),
    webAssetEntries,
    hasSileroVad: Boolean(vadEntry && vadEntry.uncompressedSize > 100_000),
    sileroVadSize: vadEntry?.uncompressedSize ?? 0,
    arm64NativeLibs,
    manifestStrings,
    missingManifestPermissions,
  };
}
