import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, type Page } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeEndpointConfig,
  makeLecture,
  makeNotebookReset,
  makePermissionStatus,
  makeVaultReset,
  type AppTheme,
  type CaptureProjection,
  type CaptureTelemetryPayload,
  type Course,
  type EndpointConfig,
  type HostCaptureState,
  type Lecture,
  type NoteBlock,
  type PermissionStatus,
  type VaultStatus,
} from '../fixtures/bridge/sample-envelopes';
import { runGradleTask } from '../helpers/android-runner';
import type { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT, readE2eConfig } from '../helpers/env';

const execFileAsync = promisify(execFile);

export const AUDIO_FIXTURES_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');

const GRADLE_LOCK_DIR = path.join(E2E_ROOT, '.tmp-tier2-gradle.lock');
const GRADLE_LOCK_STALE_MS = 360_000;
const GRADLE_LOCK_WAIT_MS = 420_000;

export interface ModuleGradleSummary {
  task: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  daemonStopped: boolean;
  xmlFiles: string[];
  totalTests: number;
  failures: number;
  errors: number;
  skipped: number;
  testCaseNames: string[];
}

const moduleGradleMemo = new Map<string, Promise<ModuleGradleSummary>>();

export async function acquireGradleLock(): Promise<string> {
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const ownerFile = path.join(GRADLE_LOCK_DIR, 'owner.txt');
  const deadline = Date.now() + GRADLE_LOCK_WAIT_MS;
  while (true) {
    try {
      fs.mkdirSync(GRADLE_LOCK_DIR);
      fs.writeFileSync(ownerFile, token, 'utf8');
      return token;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }
      try {
        const stat = fs.statSync(GRADLE_LOCK_DIR);
        if (Date.now() - stat.mtimeMs > GRADLE_LOCK_STALE_MS) {
          fs.rmSync(GRADLE_LOCK_DIR, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Lock was released concurrently; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting ${GRADLE_LOCK_WAIT_MS}ms for cross-process Gradle lock at ${GRADLE_LOCK_DIR}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export function releaseGradleLock(token: string): void {
  const ownerFile = path.join(GRADLE_LOCK_DIR, 'owner.txt');
  try {
    const currentOwner = fs.readFileSync(ownerFile, 'utf8').trim();
    if (currentOwner === token) {
      fs.rmSync(GRADLE_LOCK_DIR, { recursive: true, force: true });
    }
  } catch {
    // Lock directory or owner.txt already reclaimed or removed by another process.
  }
}

function walkJunitXmlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkJunitXmlFiles(full));
    } else if (
      entry.isFile() &&
      entry.name.startsWith('TEST-') &&
      entry.name.endsWith('.xml')
    ) {
      results.push(full);
    }
  }
  return results;
}

function parseXmlAttrInt(tagAttrs: string, attrName: string): number {
  const re = new RegExp(`\\b${attrName}\\s*=\\s*"(\\d+)"`);
  const m = tagAttrs.match(re);
  return m?.[1] ? Number.parseInt(m[1], 10) : 0;
}

export function parseJunitResults(resultsDir: string): {
  xmlFiles: string[];
  totalTests: number;
  failures: number;
  errors: number;
  skipped: number;
  testCaseNames: string[];
} {
  const xmlFiles = walkJunitXmlFiles(resultsDir);
  let totalTests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;
  const testCaseNames: string[] = [];

  for (const xmlPath of xmlFiles) {
    const xml = fs.readFileSync(xmlPath, 'utf8');
    for (const suiteMatch of xml.matchAll(/<testsuite\b([^>]*)>/g)) {
      if (suiteMatch[1]) {
        totalTests += parseXmlAttrInt(suiteMatch[1], 'tests');
        failures += parseXmlAttrInt(suiteMatch[1], 'failures');
        errors += parseXmlAttrInt(suiteMatch[1], 'errors');
        skipped += parseXmlAttrInt(suiteMatch[1], 'skipped');
      }
    }
    for (const tc of xml.matchAll(/<testcase\b[^>]*\bname\s*=\s*"([^"]*)"/g)) {
      testCaseNames.push((tc[1] ?? '').trim());
    }
  }

  return { xmlFiles, totalTests, failures, errors, skipped, testCaseNames };
}

export function runModuleGradleOnce(
  task: string,
  moduleBuildResultsSubdir: string,
): Promise<ModuleGradleSummary> {
  const key = `${task}::${moduleBuildResultsSubdir}`;
  const cached = moduleGradleMemo.get(key);
  if (cached) {
    return cached;
  }

  const promise = (async (): Promise<ModuleGradleSummary> => {
    const cfg = readE2eConfig();
    const resultsDir = path.join(cfg.androidRoot, moduleBuildResultsSubdir);

    const lockToken = await acquireGradleLock();
    try {
      const gradleRes = await runGradleTask(task, {
        androidRoot: cfg.androidRoot,
        timeoutMs: 240_000,
      });
      const junit = parseJunitResults(resultsDir);
      return {
        task,
        exitCode: gradleRes.exitCode,
        stdout: gradleRes.stdout,
        stderr: gradleRes.stderr,
        durationMs: gradleRes.durationMs,
        daemonStopped: gradleRes.daemonStopped,
        ...junit,
      };
    } finally {
      releaseGradleLock(lockToken);
    }
  })();

  moduleGradleMemo.set(key, promise);
  return promise;
}

export function assertModuleGradlePassed(
  summary: ModuleGradleSummary,
  minTests = 1,
): void {
  expect(summary.daemonStopped, `Gradle daemon was not stopped after ${summary.task}`).toBe(
    true,
  );
  expect(
    summary.exitCode,
    `Gradle task ${summary.task} failed (exit ${summary.exitCode}):\n${summary.stdout}\n${summary.stderr}`,
  ).toBe(0);
  expect(
    summary.xmlFiles.length,
    `Expected JUnit XML reports for ${summary.task}, found 0 (NO-SOURCE guard)`,
  ).toBeGreaterThanOrEqual(1);
  expect(
    summary.totalTests,
    `Expected >= ${minTests} executed JUnit tests for ${summary.task}, got ${summary.totalTests}`,
  ).toBeGreaterThanOrEqual(minTests);
  expect(
    summary.testCaseNames.length,
    `Expected >= ${minTests} <testcase> entries for ${summary.task}, got ${summary.testCaseNames.length}`,
  ).toBeGreaterThanOrEqual(minTests);
  expect(
    summary.testCaseNames.every((name) => name.trim().length > 0),
    `Expected non-empty <testcase> names for ${summary.task}, got ${JSON.stringify(summary.testCaseNames)}`,
  ).toBe(true);
  expect(summary.failures, `JUnit failures in ${summary.task}`).toBe(0);
  expect(summary.errors, `JUnit errors in ${summary.task}`).toBe(0);
  expect(summary.skipped, `JUnit skipped tests in ${summary.task}`).toBe(0);
}

export async function withTempDir<T>(fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = fs.mkdtempSync(path.join(E2E_ROOT, '.tmp-tier2-'));
  try {
    return await fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export interface HydrateActiveLectureOptions {
  urlPath?: string;
  courses?: Course[];
  activeCourseId?: string | null;
  lectures?: Lecture[];
  activeLectureId?: string | null;
  blocks?: NoteBlock[];
  revision?: number;
  generation?: number;
  theme?: AppTheme;
  endpoint?: Partial<EndpointConfig>;
  hasApiKey?: boolean;
  hasCfAccess?: boolean;
  vaultStatus?: VaultStatus;
  capture?: Partial<CaptureProjection>;
  captureTelemetry?: Partial<CaptureTelemetryPayload>;
  permissions?: PermissionStatus;
}

export async function hydrateActiveLecture(
  driver: BridgeDriver,
  overrides: HydrateActiveLectureOptions = {},
): Promise<{
  course: Course;
  lecture: Lecture;
}> {
  const {
    urlPath,
    courses: coursesOverride,
    activeCourseId: activeCourseIdOverride,
    lectures: lecturesOverride,
    activeLectureId: activeLectureIdOverride,
    blocks = [],
    revision = 1,
    generation = 1,
    theme = 'light',
    endpoint,
    hasApiKey = true,
    hasCfAccess = false,
    vaultStatus = 'ok',
    capture,
    captureTelemetry,
    permissions,
  } = overrides;

  await driver.open(urlPath ?? '/');
  await driver.waitForIntent('notebook.ready', 1_500).catch(() => null);

  const course = coursesOverride?.[0] ?? makeCourse();
  const lecture = lecturesOverride?.[0] ?? makeLecture({ courseId: course.id });

  const defaultCaptureState: HostCaptureState =
    lecture.status === 'RECORDING'
      ? 'RECORDING'
      : lecture.status === 'PAUSED'
        ? 'PAUSED'
        : 'IDLE';
  const captureState = capture?.captureState ?? defaultCaptureState;
  const captureLectureId =
    capture?.lectureId !== undefined
      ? capture.lectureId
      : captureState === 'IDLE'
        ? null
        : lecture.id;

  await driver.injectFrames([
    makeVaultReset(
      {
        theme,
        endpoint: makeEndpointConfig(endpoint),
        hasApiKey,
        hasCfAccess,
        vaultStatus,
      },
      { generation },
    ),
    makeCaptureReset(
      {
        lectureId: captureLectureId,
        captureState,
        pendingChunks: 0,
        isSilenced: false,
        permissions: permissions ?? makePermissionStatus(),
        ...capture,
      },
      { generation },
    ),
    makeCaptureTelemetry({
      lectureId: captureLectureId,
      captureState,
      elapsedMs: captureState === 'IDLE' ? 0 : 15_000,
      rmsDb: captureState === 'RECORDING' ? -18.5 : -60,
      pendingChunks: capture?.pendingChunks ?? 0,
      isSilenced: capture?.isSilenced ?? false,
      ...captureTelemetry,
    }),
    makeNotebookReset(
      {
        courses: coursesOverride ?? [course],
        activeCourseId: activeCourseIdOverride !== undefined ? activeCourseIdOverride : course.id,
        lectures: lecturesOverride ?? [lecture],
        activeLectureId:
          activeLectureIdOverride !== undefined ? activeLectureIdOverride : lecture.id,
        blocks,
        revision,
      },
      { generation },
    ),
  ]);

  return { course, lecture };
}

export async function findScrollableSelector(page: Page): Promise<string> {
  const found = await page.evaluate(() => {
    const pm = document.querySelector('.ProseMirror');
    if (!pm) {
      return { ok: false as const, reason: 'Missing .ProseMirror canvas root' };
    }

    const candidates: HTMLElement[] = [];
    let curr: HTMLElement | null = pm as HTMLElement;
    while (curr && curr !== document.documentElement) {
      candidates.push(curr);
      curr = curr.parentElement;
    }
    const mainEl = document.querySelector('main');
    if (mainEl instanceof HTMLElement && !candidates.includes(mainEl)) {
      candidates.push(mainEl);
    }

    const scrollableOverflow = (el: HTMLElement) => {
      const ov = getComputedStyle(el).overflowY;
      return ov === 'auto' || ov === 'scroll' || ov === 'overlay';
    };

    const target =
      candidates.find(
        (el) => scrollableOverflow(el) && el.scrollHeight - el.clientHeight >= 40,
      ) ?? candidates.find((el) => el.scrollHeight - el.clientHeight >= 40);

    if (!target) {
      return {
        ok: false as const,
        reason: 'No scrollable ancestor of .ProseMirror with maxScroll >= 40px',
      };
    }

    for (const prev of document.querySelectorAll('[data-e2e-scroll-target]')) {
      prev.removeAttribute('data-e2e-scroll-target');
    }
    target.setAttribute('data-e2e-scroll-target', '1');
    return { ok: true as const, selector: '[data-e2e-scroll-target="1"]' };
  });

  if (!found.ok) {
    throw new Error(found.reason);
  }
  return found.selector;
}

export interface OggOpusPage {
  offset: number;
  version: number;
  headerType: number;
  isContinuation: boolean;
  isBos: boolean;
  isEos: boolean;
  granulePos: bigint;
  serial: number;
  pageSeq: number;
  crc32: number;
  numSegments: number;
  payloadLength: number;
  payload: Buffer;
}

export interface OpusHeadInfo {
  version: number;
  channels: number;
  preSkip: number;
  inputSampleRate: number;
  outputGain: number;
  channelMappingFamily: number;
}

export interface OggOpusInspection {
  fileSize: number;
  pages: OggOpusPage[];
  opusHeadCount: number;
  opusTagsCount: number;
  opusHead: OpusHeadInfo | null;
  bosCount: number;
  eosCount: number;
  serials: number[];
  hasSingleBitstreamSerial: boolean;
  hasSingleBosAtSeqZero: boolean;
  hasSequentialPageNumbers: boolean;
  hasMonotonicGranulePos: boolean;
  hasValidCrc32: boolean;
}

const OGG_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      if ((r & 0x80000000) !== 0) {
        r = ((r << 1) ^ 0x04c11db7) >>> 0;
      } else {
        r = (r << 1) >>> 0;
      }
    }
    table[i] = r >>> 0;
  }
  return table;
})();

export function computeOggCrc32(pageBuf: Buffer): number {
  let crc = 0;
  for (let i = 0; i < pageBuf.length; i++) {
    // RFC 3533: bytes 22..25 are the CRC field itself, zeroed during calculation.
    const byte = i >= 22 && i <= 25 ? 0 : pageBuf[i]!;
    const idx = ((crc >>> 24) ^ byte) & 0xff;
    crc = ((crc << 8) ^ OGG_CRC32_TABLE[idx]!) >>> 0;
  }
  return crc >>> 0;
}

export function inspectOggOpusPages(filePath: string): OggOpusInspection {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 27) {
    throw new Error(`Invalid Ogg file "${filePath}": length ${buf.length} < 27 bytes`);
  }

  const pages: OggOpusPage[] = [];
  let offset = 0;

  while (offset < buf.length) {
    if (offset + 27 > buf.length) {
      throw new Error(`Truncated Ogg page header at offset ${offset}`);
    }
    const capture = buf.subarray(offset, offset + 4).toString('ascii');
    if (capture !== 'OggS') {
      throw new Error(`Missing OggS capture pattern at offset ${offset} (got "${capture}")`);
    }

    const version = buf.readUInt8(offset + 4);
    if (version !== 0) {
      throw new Error(`Unsupported Ogg stream structure version ${version} at offset ${offset}`);
    }

    const headerType = buf.readUInt8(offset + 5);
    const granulePos = buf.readBigInt64LE(offset + 6);
    const serial = buf.readUInt32LE(offset + 14);
    const pageSeq = buf.readUInt32LE(offset + 18);
    const crc32 = buf.readUInt32LE(offset + 22);
    const numSegments = buf.readUInt8(offset + 26);

    const segTableStart = offset + 27;
    const payloadStart = segTableStart + numSegments;
    if (payloadStart > buf.length) {
      throw new Error(`Truncated Ogg segment table at offset ${offset}`);
    }

    let payloadLength = 0;
    for (let i = 0; i < numSegments; i++) {
      payloadLength += buf.readUInt8(segTableStart + i);
    }

    const pageEnd = payloadStart + payloadLength;
    if (pageEnd > buf.length) {
      throw new Error(`Truncated Ogg page payload at offset ${offset}`);
    }

    const pageBuf = buf.subarray(offset, pageEnd);
    const computedCrc = computeOggCrc32(pageBuf);
    if (computedCrc !== crc32) {
      throw new Error(
        `Ogg CRC32 mismatch in "${filePath}" at offset ${offset} (pageSeq=${pageSeq}): expected 0x${computedCrc.toString(16).padStart(8, '0')}, got 0x${crc32.toString(16).padStart(8, '0')}`,
      );
    }

    const payload = buf.subarray(payloadStart, pageEnd);
    pages.push({
      offset,
      version,
      headerType,
      isContinuation: (headerType & 0x01) !== 0,
      isBos: (headerType & 0x02) !== 0,
      isEos: (headerType & 0x04) !== 0,
      granulePos,
      serial,
      pageSeq,
      crc32,
      numSegments,
      payloadLength,
      payload,
    });

    offset = pageEnd;
  }

  let opusHeadCount = 0;
  let opusTagsCount = 0;
  let opusHead: OpusHeadInfo | null = null;
  let bosCount = 0;
  let eosCount = 0;
  const serialSet = new Set<number>();
  let hasSequentialPageNumbers = pages.length > 0;
  let hasMonotonicGranulePos = pages.length > 0;
  let lastNonNegGranule = 0n;

  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!;
    serialSet.add(p.serial);
    if (p.isBos) bosCount++;
    if (p.isEos) eosCount++;
    if (p.pageSeq !== i) {
      hasSequentialPageNumbers = false;
    }
    if (p.granulePos === -1n) {
      // RFC 3533 §6: -1n (0xFFFFFFFFFFFFFFFF) means no packet finishes on this page.
    } else if (p.granulePos < 0n || p.granulePos < lastNonNegGranule) {
      hasMonotonicGranulePos = false;
    } else {
      lastNonNegGranule = p.granulePos;
    }

    if (p.payload.length >= 19 && p.payload.subarray(0, 8).toString('ascii') === 'OpusHead') {
      opusHeadCount++;
      if (!opusHead) {
        opusHead = {
          version: p.payload.readUInt8(8),
          channels: p.payload.readUInt8(9),
          preSkip: p.payload.readUInt16LE(10),
          inputSampleRate: p.payload.readUInt32LE(12),
          outputGain: p.payload.readInt16LE(16),
          channelMappingFamily: p.payload.readUInt8(18),
        };
      }
    }
    if (p.payload.length >= 8 && p.payload.subarray(0, 8).toString('ascii') === 'OpusTags') {
      opusTagsCount++;
    }
  }

  const serials = [...serialSet];
  const hasSingleBitstreamSerial = serials.length === 1;
  const hasSingleBosAtSeqZero =
    bosCount === 1 && pages.length > 0 && pages[0]!.isBos && pages[0]!.pageSeq === 0;

  return {
    fileSize: buf.length,
    pages,
    opusHeadCount,
    opusTagsCount,
    opusHead,
    bosCount,
    eosCount,
    serials,
    hasSingleBitstreamSerial,
    hasSingleBosAtSeqZero,
    hasSequentialPageNumbers,
    hasMonotonicGranulePos,
    hasValidCrc32: true,
  };
}

export interface FfprobeOutput {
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

export async function runFfprobe(filePath: string): Promise<FfprobeOutput> {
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

export async function runFfmpeg(
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return await execFileAsync('ffmpeg', ['-hide_banner', '-y', ...args]);
}

export async function measureVolumeDb(
  filePath: string,
  audioFilter?: string,
): Promise<{ meanVolumeDb: number; maxVolumeDb: number }> {
  const filterChain = audioFilter ? `${audioFilter},volumedetect` : 'volumedetect';
  const { stderr } = await execFileAsync('ffmpeg', [
    '-hide_banner',
    '-i',
    filePath,
    '-af',
    filterChain,
    '-f',
    'null',
    '-',
  ]);
  const meanMatch = stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  const maxMatch = stderr.match(/max_volume:\s*(-?\d+(?:\.\d+)?)\s*dB/i);
  if (!meanMatch?.[1] || !maxMatch?.[1]) {
    throw new Error(`Failed to parse volumedetect output for ${filePath}:\n${stderr}`);
  }
  return {
    meanVolumeDb: Number.parseFloat(meanMatch[1]),
    maxVolumeDb: Number.parseFloat(maxMatch[1]),
  };
}

export async function detectSilences(
  filePath: string,
  noiseDb = '-40dB',
  minDurationSec = 0.18,
): Promise<Array<{ startSec: number; endSec?: number; durationSec?: number }>> {
  const { stderr } = await execFileAsync('ffmpeg', [
    '-hide_banner',
    '-i',
    filePath,
    '-af',
    `silencedetect=noise=${noiseDb}:d=${minDurationSec}`,
    '-f',
    'null',
    '-',
  ]);

  const events: Array<{ startSec: number; endSec?: number; durationSec?: number }> = [];
  for (const line of stderr.split(/\r?\n/)) {
    const startMatch = line.match(/silence_start:\s*(\d+(?:\.\d+)?)/);
    if (startMatch?.[1]) {
      events.push({ startSec: Number.parseFloat(startMatch[1]) });
      continue;
    }
    const endMatch = line.match(
      /silence_end:\s*(\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(\d+(?:\.\d+)?)/,
    );
    if (endMatch?.[1] && endMatch[2] && events.length > 0) {
      const last = events[events.length - 1]!;
      last.endSec = Number.parseFloat(endMatch[1]);
      last.durationSec = Number.parseFloat(endMatch[2]);
    }
  }
  return events;
}

export function computeWordJaccard(a: string, b: string): number {
  const tokenize = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_]+/gu, ' ')
        .trim()
        .split(/\s+/)
        .filter(Boolean),
    );
  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 && setB.size === 0) return 1.0;
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export const SILERO_VAD_ONSET_THRESHOLD = 0.45;
export const SILERO_VAD_RELEASE_THRESHOLD = 0.30;

export type VadHysteresisState = 'idle' | 'speaking';

export interface VadStepResult {
  state: VadHysteresisState;
  trailingSilenceMs: number;
  inPauseCountdown: boolean;
}

export function stepSileroVadHysteresis(
  prevState: VadHysteresisState,
  prevTrailingSilenceMs: number,
  speechProb: number,
  windowMs = 32,
): VadStepResult {
  if (prevState === 'idle') {
    if (speechProb >= SILERO_VAD_ONSET_THRESHOLD) {
      return { state: 'speaking', trailingSilenceMs: 0, inPauseCountdown: false };
    }
    return { state: 'idle', trailingSilenceMs: 0, inPauseCountdown: false };
  }

  if (speechProb >= SILERO_VAD_RELEASE_THRESHOLD) {
    return { state: 'speaking', trailingSilenceMs: 0, inPauseCountdown: false };
  }

  return {
    state: 'speaking',
    trailingSilenceMs: prevTrailingSilenceMs + windowMs,
    inPauseCountdown: true,
  };
}
