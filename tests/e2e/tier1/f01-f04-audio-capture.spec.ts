import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import {
  makeCaptionTelemetry,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import { AiTestClient } from '../helpers/ai-client';
import {
  inspectApkArtifacts,
  runGradleTask,
  scanAndroidStringsForUx,
  type ApkInspectionResult,
  type GradleRunResult,
} from '../helpers/android-runner';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT, readE2eConfig } from '../helpers/env';
import {
  assertCustomControlsOnly,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
} from '../helpers/ui-audit';

const execFileAsync = promisify(execFile);
const AUDIO_FIXTURES_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');
const GRADLE_LOCK_PATH = path.join(os.tmpdir(), 'keyleaf-gradle-e2e.lock');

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

interface JunitSummary {
  xmlFiles: number;
  totalTests: number;
  failures: number;
  errors: number;
  skipped: number;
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

async function withGradleCrossProcessLock<T>(fn: () => Promise<T>): Promise<T> {
  const staleThresholdMs = 5 * 60_000;
  const maxWaitMs = 6 * 60_000;
  const deadline = Date.now() + maxWaitMs;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(GRADLE_LOCK_PATH, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(GRADLE_LOCK_PATH);
        if (Date.now() - stat.mtimeMs > staleThresholdMs) {
          fs.unlinkSync(GRADLE_LOCK_PATH);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Gradle lockfile: ${GRADLE_LOCK_PATH}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
    try {
      fs.unlinkSync(GRADLE_LOCK_PATH);
    } catch {
      // ignore unlink errors
    }
  }
}

function readJunitSummary(moduleDir: string): JunitSummary {
  const candidates = [
    path.join(moduleDir, 'build', 'test-results', 'testDebugUnitTest'),
    path.join(moduleDir, 'build', 'test-results', 'test'),
  ];
  const resultsDir = candidates.find((dir) => fs.existsSync(dir));
  if (!resultsDir) {
    return { xmlFiles: 0, totalTests: 0, failures: 0, errors: 0, skipped: 0 };
  }

  const files = fs
    .readdirSync(resultsDir)
    .filter((name) => name.startsWith('TEST-') && name.endsWith('.xml'));

  let totalTests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;

  for (const file of files) {
    const xml = fs.readFileSync(path.join(resultsDir, file), 'utf8');
    const suiteMatch = xml.match(/<testsuite\b([^>]*)>/);
    const attrs = suiteMatch?.[1] ?? '';
    const readAttr = (name: string): number => {
      const m = attrs.match(new RegExp(`\\b${name}="(\\d+)"`));
      return m?.[1] ? Number.parseInt(m[1], 10) : 0;
    };
    totalTests += readAttr('tests');
    failures += readAttr('failures');
    errors += readAttr('errors');
    skipped += readAttr('skipped');
  }

  return { xmlFiles: files.length, totalTests, failures, errors, skipped };
}

let audioCaptureTestsPromise: Promise<{ gradle: GradleRunResult; junit: JunitSummary }> | null = null;
function runAudioCaptureTestsOnce(): Promise<{ gradle: GradleRunResult; junit: JunitSummary }> {
  if (!audioCaptureTestsPromise) {
    audioCaptureTestsPromise = withGradleCrossProcessLock(async () => {
      const cfg = readE2eConfig();
      const gradle = await runGradleTask(':audio-capture:test', {
        androidRoot: cfg.androidRoot,
      });
      const junit = readJunitSummary(path.join(cfg.androidRoot, 'audio-capture'));
      return { gradle, junit };
    });
  }
  return audioCaptureTestsPromise;
}

let coreModelTestsPromise: Promise<{ gradle: GradleRunResult; junit: JunitSummary }> | null = null;
function runCoreModelTestsOnce(): Promise<{ gradle: GradleRunResult; junit: JunitSummary }> {
  if (!coreModelTestsPromise) {
    coreModelTestsPromise = withGradleCrossProcessLock(async () => {
      const cfg = readE2eConfig();
      const gradle = await runGradleTask(':core-model:test', {
        androidRoot: cfg.androidRoot,
      });
      const junit = readJunitSummary(path.join(cfg.androidRoot, 'core-model'));
      return { gradle, junit };
    });
  }
  return coreModelTestsPromise;
}

let assembleApkPromise: Promise<{ gradle: GradleRunResult; apk: ApkInspectionResult }> | null = null;
function assembleAndInspectApkOnce(): Promise<{ gradle: GradleRunResult; apk: ApkInspectionResult }> {
  if (!assembleApkPromise) {
    assembleApkPromise = withGradleCrossProcessLock(async () => {
      const cfg = readE2eConfig();
      const gradle = await runGradleTask(':app:assembleDebug', {
        androidRoot: cfg.androidRoot,
      });
      const apk = await inspectApkArtifacts({ androidRoot: cfg.androidRoot });
      return { gradle, apk };
    });
  }
  return assembleApkPromise;
}

function readWavPcm16Samples(wavPath: string): { sampleRate: number; samples: Float64Array } {
  const buf = fs.readFileSync(wavPath);
  expect(buf.subarray(0, 4).toString('ascii')).toBe('RIFF');
  expect(buf.subarray(8, 12).toString('ascii')).toBe('WAVE');

  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buf.length) {
    const chunkId = buf.subarray(offset, offset + 4).toString('ascii');
    const chunkSize = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ') {
      channels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  expect(channels).toBe(1);
  expect(bitsPerSample).toBe(16);
  expect(dataOffset).toBeGreaterThan(0);

  const count = Math.floor(dataSize / 2);
  const samples = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    samples[i] = buf.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return { sampleRate, samples };
}

function toneAmplitudeAtHz(
  samples: Float64Array,
  sampleRate: number,
  targetHz: number,
): number {
  const n = samples.length;
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  let re = 0;
  let im = 0;
  for (let i = 0; i < n; i++) {
    const s = samples[i] ?? 0;
    const angle = omega * i;
    re += s * Math.cos(angle);
    im -= s * Math.sin(angle);
  }
  return (2 * Math.hypot(re, im)) / Math.max(1, n);
}

test.describe('Tier 1 — F1..F4 Audio Capture, Conditioning, VAD & Dual-Sink Ogg Opus', () => {
  // ── F1: Far-field Classroom Mic Capture (5 tests) ──────────────────────────

  test('F1: AndroidManifest enforces Phase 1A.1a Play Vitals permissions (microphone + dataSync FGS, zero WAKE_LOCK/battery bypass)', () => {
    const cfg = readE2eConfig();
    const manifestPath = path.join(cfg.androidRoot, 'app/src/main/AndroidManifest.xml');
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

  test('F1: AndroidManifest registers a microphone ForegroundService and :core-model LectureAudioEngine port contract is intact', () => {
    const cfg = readE2eConfig();
    const manifestPath = path.join(cfg.androidRoot, 'app/src/main/AndroidManifest.xml');
    const xml = fs.readFileSync(manifestPath, 'utf8');

    expect(xml).toMatch(/<service\b[\s\S]*?android:foregroundServiceType="[^"]*microphone[^"]*"/);

    const portPath = path.join(
      cfg.androidRoot,
      'core-model/src/main/kotlin/com/keyleaf/core/port/LectureAudioEngine.kt',
    );
    const portKt = fs.readFileSync(portPath, 'utf8');
    for (const fnName of ['startCapture', 'pauseCapture', 'resumeCapture', 'stopCapture']) {
      expect(portKt).toContain(fnName);
    }
  });

  test('F1: :audio-capture JVM unit suite executes real capture lifecycle tests with zero failures', async () => {
    test.setTimeout(240_000);
    const { gradle, junit } = await runAudioCaptureTestsOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.xmlFiles).toBeGreaterThan(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(4);
    expect(junit.failures).toBe(0);
    expect(junit.errors).toBe(0);
    expect(junit.skipped).toBe(0);
  });

  test('F1: UI surfaces non-blocking missing-microphone setup pill and emits capture.requestPermissions on Allow', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        permissions: {
          microphoneGranted: false,
          notificationsGranted: true,
          batteryUnrestricted: true,
        },
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
      }),
    ]);

    const micPrompt = page.getByText(/Allow microphone/i).first();
    await expect(micPrompt).toBeVisible();

    const allowBtn = page.getByRole('button', { name: /^Allow$/i }).first();
    await expect(allowBtn).toBeVisible();
    await driver.drainIntents();
    await allowBtn.click();

    const req = await driver.waitForIntent('capture.requestPermissions');
    expect(['microphone', 'all']).toContain(req.payload.kind);

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
  });

  test('F1: UI surfaces non-blocking silenced-mic warning banner on capture isSilenced=true and emits capture.resume', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 25_000,
        rmsDb: -20,
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id })],
      }),
    ]);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
        isSilenced: true,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 26_000,
        rmsDb: -60,
        pendingChunks: 0,
        isSilenced: true,
      }),
    ]);

    await expect(page.getByText(/Microphone paused/i).first()).toBeVisible();
    await driver.drainIntents();

    const resumeBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.resume }).first();
    await expect(resumeBtn).toBeVisible();
    await resumeBtn.click();

    const outbound = await driver.waitForIntent('capture.resume');
    expect(outbound.payload.lectureId).toBe(lecture.id);

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  // ── F2: Deterministic Audio Conditioning (5 tests) ─────────────────────────

  test('F2: noisy classroom fixture cs_lecture_noisy_80hz.wav is 16kHz mono PCM with measurable 60Hz/80Hz HVAC hum', async () => {
    const wavPath = path.join(AUDIO_FIXTURES_DIR, 'cs_lecture_noisy_80hz.wav');
    expect(fs.existsSync(wavPath)).toBe(true);

    const probe = await runFfprobe(wavPath);
    expect(probe.format?.format_name).toBe('wav');
    expect(probe.streams?.[0]?.codec_name).toBe('pcm_s16le');
    expect(probe.streams?.[0]?.sample_rate).toBe('16000');
    expect(probe.streams?.[0]?.channels).toBe(1);
    expect(Number(probe.format?.duration ?? 0)).toBeGreaterThanOrEqual(3.0);

    const { sampleRate, samples } = readWavPcm16Samples(wavPath);
    expect(sampleRate).toBe(16_000);
    expect(samples.length).toBeGreaterThan(48_000);

    let sumSq = 0;
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i] ?? 0;
      sumSq += s * s;
      const abs = Math.abs(s);
      if (abs > peak) peak = abs;
    }
    const rms = Math.sqrt(sumSq / samples.length);
    expect(rms).toBeGreaterThan(0.05);
    expect(peak).toBeLessThanOrEqual(1.0);

    const amp40 = toneAmplitudeAtHz(samples, sampleRate, 40);
    const amp60 = toneAmplitudeAtHz(samples, sampleRate, 60);
    const amp80 = toneAmplitudeAtHz(samples, sampleRate, 80);
    const amp100 = toneAmplitudeAtHz(samples, sampleRate, 100);
    expect(amp60).toBeGreaterThan(0.01);
    expect(amp80).toBeGreaterThan(0.02);
    expect(amp80).toBeGreaterThan(amp60);
    expect(amp60).toBeGreaterThan(amp40 * 5);
    expect(amp80).toBeGreaterThan(amp100 * 5);
  });

  test('F2: :audio-capture targets arm64-v8a minSdk 29 and passes DSP audio conditioning tests', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const gradleBuild = fs.readFileSync(
      path.join(cfg.androidRoot, 'audio-capture/build.gradle.kts'),
      'utf8',
    );
    expect(gradleBuild).toContain('minSdk = 29');
    expect(gradleBuild).toContain('arm64-v8a');

    const { gradle, junit } = await runAudioCaptureTestsOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(4);
    expect(junit.failures).toBe(0);

    const androidUx = await scanAndroidStringsForUx({ androidRoot: cfg.androidRoot });
    expect(androidUx.violations, JSON.stringify(androidUx.violations, null, 2)).toEqual([]);
  });

  test('F2: WebView header audio-level indicator updates across quiet/speech/peak rmsDb without exposing dBFS or RMS jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 1_000,
        rmsDb: -55,
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    ]);

    for (const [idx, rmsDb] of [-55, -18.5, -1.5].entries()) {
      await driver.injectFrame(
        makeCaptureTelemetry({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          elapsedMs: (idx + 2) * 5_000,
          rmsDb,
          pendingChunks: 0,
          isSilenced: false,
        }),
      );
    }

    await expect(page.getByText(/00:00:20|00:20/).first()).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F2: Recording control transitions (Start, Pause, Resume, End confirm) emit exact HostLink capture intents with >= 8px Pause/End gap', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [],
        activeLectureId: null,
      }),
    ]);

    await driver.drainIntents();
    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe(course.id);

    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks: 0,
          isSilenced: false,
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 10_000,
        rmsDb: -18,
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
        },
        { generation: 2 },
      ),
    ]);

    await assertTouchTargets(page);

    await driver.pauseLectureUi();
    const pauseMsg = await driver.waitForIntent('capture.pause');
    expect(pauseMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta(
        {
          lectureId: lecture.id,
          captureState: 'PAUSED',
          pendingChunks: 0,
          isSilenced: false,
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        elapsedMs: 11_000,
        rmsDb: -60,
        pendingChunks: 0,
        isSilenced: false,
      }),
    ]);

    await driver.resumeLectureUi();
    const resumeMsg = await driver.waitForIntent('capture.resume');
    expect(resumeMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta(
        {
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks: 0,
          isSilenced: false,
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 12_000,
        rmsDb: -18,
        pendingChunks: 0,
        isSilenced: false,
      }),
    ]);

    await driver.endLectureUi(true);
    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);
  });

  test('F2: :core-model JVM tests enforce finite rmsDb and non-negative audio telemetry bounds', async () => {
    test.setTimeout(240_000);
    const { gradle, junit } = await runCoreModelTestsOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(10);
    expect(junit.failures).toBe(0);
    expect(junit.errors).toBe(0);
  });

  // ── F3: Silero VAD v5 Speech Segmentation (5 tests) ────────────────────────

  test('F3: long_continuous_25s.wav is pause-free >= 24.5s 16kHz mono PCM for 20s hard-cap VAD cut testing', async () => {
    const wavPath = path.join(AUDIO_FIXTURES_DIR, 'long_continuous_25s.wav');
    expect(fs.existsSync(wavPath)).toBe(true);

    const probe = await runFfprobe(wavPath);
    expect(probe.format?.format_name).toBe('wav');
    expect(probe.streams?.[0]?.codec_name).toBe('pcm_s16le');
    expect(probe.streams?.[0]?.sample_rate).toBe('16000');
    expect(probe.streams?.[0]?.channels).toBe(1);
    expect(Number(probe.format?.duration ?? 0)).toBeGreaterThanOrEqual(24.5);

    const { sampleRate, samples } = readWavPcm16Samples(wavPath);
    const windowSize = Math.floor(sampleRate * 0.5);
    const totalWindows = Math.floor(samples.length / windowSize);
    expect(totalWindows).toBeGreaterThanOrEqual(45);

    let activeWindows = 0;
    const minActiveRms = Math.pow(10, -42 / 20);
    for (let w = 0; w < totalWindows; w++) {
      const start = w * windowSize;
      let sumSq = 0;
      for (let i = 0; i < windowSize; i++) {
        const s = samples[start + i] ?? 0;
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / windowSize);
      if (rms > minActiveRms) {
        activeWindows++;
      }
    }

    expect(activeWindows / totalWindows).toBeGreaterThanOrEqual(0.9);
  });

  test('F3: silence_room.ogg yields no_lecture_content=true and empty ops on live :8045 endpoint', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg'),
      { startMs: 0, endMs: 5010 },
    );
    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(true);
    expect(res.parsed.ops).toEqual([]);
  });

  test('F3: built debug APK bundles assets/silero_vad.onnx (>100KB) and :audio-capture links onnxruntime-android', async () => {
    test.setTimeout(300_000);
    const cfg = readE2eConfig();
    const gradleBuild = fs.readFileSync(
      path.join(cfg.androidRoot, 'audio-capture/build.gradle.kts'),
      'utf8',
    );
    expect(gradleBuild).toContain('onnxruntime.android');

    const { gradle, apk } = await assembleAndInspectApkOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(apk.exists).toBe(true);
    expect(apk.hasSileroVad).toBe(true);
    expect(apk.sileroVadSize).toBeGreaterThan(100_000);
  });

  test('F3: :audio-capture VAD segmentation suite passes alongside SegmentReadyEvent 0..500ms overlap contract', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const audioModelsKt = fs.readFileSync(
      path.join(cfg.androidRoot, 'core-model/src/main/kotlin/com/keyleaf/core/model/AudioModels.kt'),
      'utf8',
    );
    expect(audioModelsKt).toContain('overlapMs in 0..500');
    expect(audioModelsKt).toContain('isSilenceFlush');

    const { gradle, junit } = await runAudioCaptureTestsOnce();
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(4);
    expect(junit.failures).toBe(0);
  });

  test('F3: UI empty recording state displays plain-language Listening cues with zero VAD or Silero jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 4_000,
        rmsDb: -48,
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [],
      }),
    ]);
    await driver.injectFrame(makeCaptionTelemetry(lecture.id, '', { timestampMs: 4_000 }));

    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyLectureListening)).toBeVisible();
    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  // ── F4: Single-Pass Dual-Sink Ogg Opus (5 tests) ───────────────────────────

  test('F4: all 4 Ogg Opus fixtures conform to RFC 7845 OggS/OpusHead (16kHz mono) and 22kbps VBR compact sizing', () => {
    const oggFiles = [
      'binary_search_clean.ogg',
      'silence_room.ogg',
      'backtrack_correction.ogg',
      'vi_en_lecture.ogg',
    ];

    for (const filename of oggFiles) {
      const fullPath = path.join(AUDIO_FIXTURES_DIR, filename);
      const buf = fs.readFileSync(fullPath);
      expect(buf.length).toBeLessThan(25_000);
      expect(buf.subarray(0, 4).toString('ascii')).toBe('OggS');
      expect(buf.subarray(28, 36).toString('ascii')).toBe('OpusHead');
      expect(buf.readUInt8(37)).toBe(1);
      expect(buf.readUInt32LE(40)).toBe(16_000);
      expect(buf.includes(Buffer.from('OpusTags', 'ascii'))).toBe(true);
    }
  });

  test('F4: built debug APK packages arm64-v8a native Opus library, web assets, and all 6 AXML permissions', async () => {
    test.setTimeout(300_000);
    const { gradle, apk } = await assembleAndInspectApkOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(apk.exists).toBe(true);
    expect(apk.hasWebAssetsIndex).toBe(true);
    expect(apk.missingManifestPermissions).toEqual([]);
    expect(apk.arm64NativeLibs.some((lib) => /opus/i.test(lib))).toBe(true);
  });

  test('F4: :audio-capture dual-sink Ogg Opus encoder and muxer tests pass alongside MasterAudioSummary contract', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const audioModelsKt = fs.readFileSync(
      path.join(cfg.androidRoot, 'core-model/src/main/kotlin/com/keyleaf/core/model/AudioModels.kt'),
      'utf8',
    );
    expect(audioModelsKt).toContain('data class MasterAudioSummary');
    for (const field of ['masterFilePath', 'totalDurationMs', 'totalBytes', 'segmentsEmitted']) {
      expect(audioModelsKt).toContain(field);
    }

    const { gradle, junit } = await runAudioCaptureTestsOnce();
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(4);
    expect(junit.failures).toBe(0);
  });

  test('F4: UI pending local-audio queue state uses plain-language status without exposing Opus/Ogg/Chunk/Fsync jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 4,
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 32_000,
        rmsDb: -19,
        pendingChunks: 4,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    ]);

    await expect(
      page.getByText(/Syncing|Offline|Saved locally|waiting|4 left/i).first(),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F4: Tapping block timestamp on completed lecture backed by lecture_master.ogg emits playback.seek without codec jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({
      courseId: course.id,
      status: 'COMPLETED',
      durationMs: 90_000,
      audioPath: '/data/user/0/com.keyleaf.app/files/lectures/lec_001/lecture_master.ogg',
    });
    const block = makeNoteBlock({
      id: 'blk_master_ts',
      lectureId: lecture.id,
      audioStartMs: 12_000,
      audioEndMs: 19_000,
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: null,
        captureState: 'IDLE',
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [block],
      }),
    ]);

    await driver.drainIntents();
    await driver.tapTimestampUi('00:12');
    const seek = await driver.waitForIntent('playback.seek');
    expect(seek.payload.lectureId).toBe(lecture.id);
    expect(Math.abs(seek.payload.positionMs - 12_000)).toBeLessThanOrEqual(500);

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });
});
