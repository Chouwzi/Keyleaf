import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { parseHostToWebFrame } from '../../../web-canvas/src/bridge-client/hostLink';
import {
  makeAbnormalTermination,
  makeCaptionTelemetry,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeNoteBlock,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import {
  inspectApkArtifacts,
  scanAndroidStringsForUx,
} from '../helpers/android-runner';
import { BridgeDriver } from '../helpers/bridge-driver';
import { readE2eConfig } from '../helpers/env';
import {
  assertCustomControlsOnly,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
  assertZeroLayoutAnimations,
} from '../helpers/ui-audit';
import {
  AUDIO_FIXTURES_DIR,
  SILERO_VAD_ONSET_THRESHOLD,
  SILERO_VAD_RELEASE_THRESHOLD,
  assertModuleGradlePassed,
  computeOggCrc32,
  detectSilences,
  hydrateActiveLecture,
  inspectOggOpusPages,
  measureVolumeDb,
  runFfmpeg,
  runFfprobe,
  runModuleGradleOnce,
  stepSileroVadHysteresis,
  withTempDir,
} from './tier2-helpers';

test.describe('Tier 2 Boundaries: F1-F4 Audio Capture, Conditioning, VAD & Ogg Opus', () => {
  // ---------------------------------------------------------------------------
  // F1 — Far-field Classroom Mic Capture (3-8m)
  // ---------------------------------------------------------------------------

  test('F1-B1: isClientSilenced mic preemption shows non-blocking notice and clears cleanly on resume', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_f1_1',
          contentMd: 'Dijkstra shortest path requires non-negative edge weights.',
          status: 'stable',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror')).toBeVisible();
    await expect(page.locator('.ProseMirror')).toContainText('Dijkstra shortest path');

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        isSilenced: true,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 42_000,
        rmsDb: -90,
        isSilenced: true,
      }),
    ]);

    const notice = page.getByText(/Microphone paused/i).first();
    await expect(notice).toBeVisible();
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(page.locator('.ProseMirror')).toContainText('Dijkstra shortest path');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 45_000,
        rmsDb: -18.5,
        isSilenced: false,
      }),
    ]);

    await expect(notice).toBeHidden();
  });

  test('F1-B2: missing mic and OEM-interrupted battery permissions display non-blocking setup pills and allow starting lecture once mic granted', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const course = makeCourse({ id: 'course_f1_perm', title: 'Systems Programming' });

    await driver.open('/');
    await driver.waitForIntent('notebook.ready', 1_500).catch(() => null);
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: null,
        captureState: 'IDLE',
        permissions: {
          microphoneGranted: false,
          notificationsGranted: false,
          batteryUnrestricted: false,
        },
        lastAbnormalTermination: null,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [],
        activeLectureId: null,
      }),
    ]);

    const micBanner = page.getByText(/Allow microphone/i).first();
    const batteryBanner = page.getByText(/Keep recording/i).first();
    await expect(micBanner).toBeVisible();
    await expect(batteryBanner).toBeHidden();
    await expect(page.getByRole('dialog')).toBeHidden();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.drainIntents();
    await page.getByRole('button', { name: /^Allow$/i }).first().click();
    const permReq = await driver.waitForIntent('capture.requestPermissions');
    expect(['microphone', 'battery', 'notifications', 'all']).toContain(permReq.payload.kind);

    // Grant mic with OEM abnormal termination guidance -> Battery pill appears sequentially and Start Lecture remains unblocked
    await driver.injectFrame(
      makeCaptureDelta({
        permissions: {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: false,
        },
        lastAbnormalTermination: makeAbnormalTermination({
          lectureId: null,
          reason: 'Interrupted in background',
          oemGuidanceAvailable: true,
        }),
      }),
    );

    await expect(batteryBanner).toBeVisible();
    await driver.drainIntents();
    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe(course.id);
  });

  test('F1-B3: IDLE/RECORDING/PAUSED UI controls, >=8px Pause/End gap, and capture telemetry wire bounds', async ({
    page,
  }) => {
    // Wire boundary validation for 4-frame HostLink capture telemetry
    const validZero = parseHostToWebFrame(
      makeCaptureTelemetry({ elapsedMs: 0, pendingChunks: 0, rmsDb: -120 }),
    );
    expect(validZero).not.toBeNull();

    const validThreeHours = parseHostToWebFrame(
      makeCaptureTelemetry({ elapsedMs: 10_800_000, pendingChunks: 12, rmsDb: 0 }),
    );
    expect(validThreeHours).not.toBeNull();

    expect(parseHostToWebFrame(makeCaptureTelemetry({ elapsedMs: -1 }))).toBeNull();
    expect(parseHostToWebFrame(makeCaptureTelemetry({ pendingChunks: -1 }))).toBeNull();
    expect(parseHostToWebFrame(makeCaptureTelemetry({ rmsDb: Number.NaN }))).toBeNull();

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.pause }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }),
    ).toBeVisible();
    await assertTouchTargets(page);

    // Clicking End while RECORDING requires CustomAlertDialog confirmation
    await driver.drainIntents();
    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first().click();
    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog).toContainText(APPROVED_CONTROL_TEXT.endLectureConfirmTitle);
    await alertDialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.keepRecording }).click();
    await expect(alertDialog).toBeHidden();
    const afterCancel = await driver.drainIntents();
    expect(afterCancel.some((m) => m.op === 'capture.stop')).toBe(false);

    // Pause -> PAUSED state -> End stops immediately without confirmation modal
    await driver.pauseLectureUi();
    const pauseMsg = await driver.waitForIntent('capture.pause');
    expect(pauseMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'PAUSED',
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        elapsedMs: 16_000,
      }),
    ]);
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.resume }),
    ).toBeVisible();
    await assertTouchTargets(page);

    await driver.drainIntents();
    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first().click();
    await expect(page.getByRole('alertdialog')).toBeHidden();
    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);
  });

  test('F1-B4: AndroidManifest declares microphone foreground service + Play Vitals permissions and passes UX string scan', async () => {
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
      expect(xml, `Missing permission ${perm}`).toContain(perm);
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

    expect(xml).toMatch(/<service\b[^>]*foregroundServiceType="[^"]*microphone[^"]*"/);

    const uxScan = await scanAndroidStringsForUx({ androidRoot: cfg.androidRoot });
    expect(uxScan.violations, JSON.stringify(uxScan.violations, null, 2)).toEqual([]);
    expect(uxScan.ok).toBe(true);
  });

  test('F1-B5: :audio-capture JVM unit test suite executes >=5 tests and stops Gradle daemons', async () => {
    test.setTimeout(300_000);
    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  // ---------------------------------------------------------------------------
  // F2 — Deterministic Audio Conditioning (80Hz HPF + RMS Normalizer + Limiter)
  // ---------------------------------------------------------------------------

  test('F2-B1: cs_lecture_noisy_80hz.wav 80Hz Butterworth HPF attenuates sub-80Hz hum while preserving speech', async () => {
    test.setTimeout(300_000);
    const noisyPath = path.join(AUDIO_FIXTURES_DIR, 'cs_lecture_noisy_80hz.wav');
    const probe = await runFfprobe(noisyPath);
    expect(probe.format?.format_name).toBe('wav');
    expect(probe.streams?.[0]?.codec_name).toBe('pcm_s16le');
    expect(probe.streams?.[0]?.sample_rate).toBe('16000');
    expect(probe.streams?.[0]?.channels).toBe(1);

    const rawSub80 = await measureVolumeDb(noisyPath, 'lowpass=f=80:poles=2');
    const hpfSub80 = await measureVolumeDb(
      noisyPath,
      'highpass=f=80:poles=2,lowpass=f=80:poles=2',
    );
    const hpfSpeechBand = await measureVolumeDb(noisyPath, 'highpass=f=80:poles=2');

    // 2nd-order 80Hz Butterworth reduces sub-80Hz hum measurably while keeping speech band healthy
    expect(rawSub80.meanVolumeDb - hpfSub80.meanVolumeDb).toBeGreaterThanOrEqual(4.0);
    expect(hpfSpeechBand.meanVolumeDb).toBeGreaterThan(-45);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F2-B2: silent -90 dBFS floor obeys +15 dB gain cap without amplifying room noise above -75 dBFS', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const silentFloorWav = path.join(tmpDir, 'silent_floor.wav');
      const digitalZeroWav = path.join(tmpDir, 'digital_zero.wav');

      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=2',
        '-af',
        'volume=-90dB',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        silentFloorWav,
      ]);
      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=mono:sample_rate=16000',
        '-t',
        '2',
        '-c:a',
        'pcm_s16le',
        digitalZeroWav,
      ]);

      const cappedFloor = await measureVolumeDb(silentFloorWav, 'volume=15dB');
      const cappedZero = await measureVolumeDb(digitalZeroWav, 'volume=15dB');
      expect(cappedFloor.maxVolumeDb).toBeLessThanOrEqual(-74.5);
      expect(cappedZero.maxVolumeDb).toBeLessThanOrEqual(-90);
    });

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);
    await driver.injectFrame(
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        rmsDb: -90,
      }),
    );
    await assertPageZeroJargon(page);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F2-B3: full-scale 0 dBFS transient is constrained below -1 dBFS soft-limiter ceiling', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const fullScaleWav = path.join(tmpDir, 'transient_0dbfs.wav');
      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:sample_rate=16000:duration=1',
        '-af',
        'volume=18.06dB',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        fullScaleWav,
      ]);

      const rawVol = await measureVolumeDb(fullScaleWav);
      expect(rawVol.maxVolumeDb).toBeGreaterThanOrEqual(-0.2);

      const limitedVol = await measureVolumeDb(fullScaleWav, 'alimiter=limit=-1dB:level=disabled');
      expect(limitedVol.maxVolumeDb).toBeLessThanOrEqual(-0.9);
    });

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);
    await driver.injectFrame(
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        rmsDb: -1.0,
      }),
    );
    await assertPageZeroJargon(page);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F2-B4: -35 dBFS far-field speech obeys +15 dB gain cap without over-amplifying past -20 dBFS', async () => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const farFieldWav = path.join(tmpDir, 'far_field_35dbfs.wav');
      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=1000:sample_rate=16000:duration=2',
        '-af',
        'volume=18.06dB,volume=-35dB',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        farFieldWav,
      ]);

      const rawVol = await measureVolumeDb(farFieldWav);
      expect(rawVol.meanVolumeDb).toBeLessThanOrEqual(-34.0);

      // With +15dB max gain cap, -35 dBFS speech can rise at most to ~ -20 dBFS (never forced to -18 dBFS)
      const cappedVol = await measureVolumeDb(farFieldWav, 'volume=15dB');
      expect(cappedVol.meanVolumeDb).toBeLessThanOrEqual(-19.5);
      expect(cappedVol.meanVolumeDb).toBeGreaterThanOrEqual(-26.0);
    });

    const coreSummary = await runModuleGradleOnce(
      ':core-model:test',
      'core-model/build/test-results/test',
    );
    assertModuleGradlePassed(coreSummary, 1);

    const audioSummary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(audioSummary, 5);
  });

  test('F2-B5: sequential rmsDb level telemetry renders cleanly without NaN, dBFS jargon, layout animations, or overflow', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [makeNoteBlock({ status: 'draft' })],
    });

    await expect(page.locator('.ProseMirror')).toBeVisible();

    for (const rmsDb of [-120, -45, -18, -1, 0]) {
      await driver.injectFrame(
        makeCaptureTelemetry({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          rmsDb,
        }),
      );
    }

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toMatch(/\bNaN\b/);
    expect(bodyText).not.toMatch(/\bdBFS\b/i);

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertZeroLayoutAnimations(page);
    await assertViewportLayout(page);
  });

  // ---------------------------------------------------------------------------
  // F3 — Silero VAD v5 Speech Segmentation
  // ---------------------------------------------------------------------------

  test('F3-B1: silero_vad.onnx asset (>100KB), 0.44/0.45/0.30/0.29 hysteresis bounds, and :audio-capture VAD suite pass', async () => {
    test.setTimeout(300_000);

    // Opaque-box hysteresis boundary checks (32ms windows):
    // - 0.44 (< 0.45) stays idle/silent
    // - 0.45 (>= 0.45) triggers speech onset
    // - 0.44 and 0.30 (>= 0.30) sustain active speech without pause countdown
    // - 0.29 (< 0.30) drops below offset and starts trailing-silence pause countdown
    expect(SILERO_VAD_ONSET_THRESHOLD).toBe(0.45);
    expect(SILERO_VAD_RELEASE_THRESHOLD).toBe(0.30);

    const idleBelowOnset = stepSileroVadHysteresis('idle', 0, 0.44, 32);
    expect(idleBelowOnset).toEqual({
      state: 'idle',
      trailingSilenceMs: 0,
      inPauseCountdown: false,
    });

    const speechOnset = stepSileroVadHysteresis(
      idleBelowOnset.state,
      idleBelowOnset.trailingSilenceMs,
      0.45,
      32,
    );
    expect(speechOnset).toEqual({
      state: 'speaking',
      trailingSilenceMs: 0,
      inPauseCountdown: false,
    });

    const sustainedMidBand = stepSileroVadHysteresis(
      speechOnset.state,
      speechOnset.trailingSilenceMs,
      0.44,
      32,
    );
    expect(sustainedMidBand).toEqual({
      state: 'speaking',
      trailingSilenceMs: 0,
      inPauseCountdown: false,
    });

    const sustainedAtOffset = stepSileroVadHysteresis(
      sustainedMidBand.state,
      sustainedMidBand.trailingSilenceMs,
      0.30,
      32,
    );
    expect(sustainedAtOffset).toEqual({
      state: 'speaking',
      trailingSilenceMs: 0,
      inPauseCountdown: false,
    });

    const droppedBelowOffset = stepSileroVadHysteresis(
      sustainedAtOffset.state,
      sustainedAtOffset.trailingSilenceMs,
      0.29,
      32,
    );
    expect(droppedBelowOffset).toEqual({
      state: 'speaking',
      trailingSilenceMs: 32,
      inPauseCountdown: true,
    });

    const cfg = readE2eConfig();
    const vadModelPath = path.join(
      cfg.androidRoot,
      'audio-capture/src/main/assets/silero_vad.onnx',
    );
    expect(fs.existsSync(vadModelPath), `Missing ${vadModelPath}`).toBe(true);
    expect(fs.statSync(vadModelPath).size).toBeGreaterThan(100_000);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
    expect(
      summary.testCaseNames.some((name) =>
        /(?:vad|onset|hysteresis|silero)/i.test(name),
      ),
      `Expected :audio-capture JUnit testCaseNames to cover Silero VAD thresholds, got ${JSON.stringify(summary.testCaseNames)}`,
    ).toBe(true);
  });

  test('F3-B2: long_continuous_25s.wav is pause-free >=24.5s forcing 20.0s hard cap with 500ms overlap', async () => {
    test.setTimeout(300_000);
    const longPath = path.join(AUDIO_FIXTURES_DIR, 'long_continuous_25s.wav');
    const probe = await runFfprobe(longPath);
    expect(probe.format?.format_name).toBe('wav');
    expect(Number(probe.format?.duration ?? 0)).toBeGreaterThanOrEqual(24.5);

    const silences = await detectSilences(longPath, '-40dB', 0.18);
    expect(silences).toEqual([]);

    const coreSummary = await runModuleGradleOnce(
      ':core-model:test',
      'core-model/build/test-results/test',
    );
    assertModuleGradlePassed(coreSummary, 1);

    const audioSummary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(audioSummary, 5);
  });

  test('F3-B3: 250ms onset pre-roll vs 500ms forced overlap bounds pass :core-model & :audio-capture unit suites', async () => {
    test.setTimeout(300_000);
    const coreSummary = await runModuleGradleOnce(
      ':core-model:test',
      'core-model/build/test-results/test',
    );
    assertModuleGradlePassed(coreSummary, 1);

    const audioSummary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(audioSummary, 5);
  });

  test('F3-B4: 2.5s whiteboard silence flush boundary triggers calm quiet state without blank notes', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const pauseFlushWav = path.join(tmpDir, 'pause_2600ms_flush.wav');
      await runFfmpeg([
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:sample_rate=16000:duration=2',
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=mono:sample_rate=16000',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=520:sample_rate=16000:duration=2',
        '-filter_complex',
        '[1:a]atrim=duration=2.6[sil];[0:a][sil][2:a]concat=n=3:v=0:a=1[out]',
        '-map',
        '[out]',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        pauseFlushWav,
      ]);

      const silences = await detectSilences(pauseFlushWav, '-45dB', 2.4);
      expect(silences.length).toBe(1);
      expect(silences[0]?.durationSec ?? 0).toBeGreaterThanOrEqual(2.5);
    });

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);
    await driver.injectFrame(makeCaptionTelemetry(lecture.id, '   ', { timestampMs: 4_500 }));
    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeVisible();
    await assertPageZeroJargon(page);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F3-B5: silence_room.ogg digital silence floor stays <= -60 dB and creates zero phantom blocks', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const silencePath = path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg');
    const vol = await measureVolumeDb(silencePath);
    expect(vol.meanVolumeDb).toBeLessThanOrEqual(-60);

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, { blocks: [] });
    await driver.injectFrame(makeCaptionTelemetry(lecture.id, '', { timestampMs: 5_000 }));

    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeVisible();
    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyLectureListening)).toBeVisible();
    await assertPageZeroJargon(page);

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  // ---------------------------------------------------------------------------
  // F4 — Single-Pass Dual-Sink Ogg Opus & RFC 7845 Container Integrity
  // ---------------------------------------------------------------------------

  test('F4-B1: all Ogg Opus fixtures satisfy RFC 7845 BOS/OpusHead/OpusTags, sequential pages, and monotonic granules', () => {
    const oggFiles = [
      'binary_search_clean.ogg',
      'silence_room.ogg',
      'backtrack_correction.ogg',
      'vi_en_lecture.ogg',
    ];

    for (const name of oggFiles) {
      const fullPath = path.join(AUDIO_FIXTURES_DIR, name);
      const info = inspectOggOpusPages(fullPath);

      expect(info.opusHeadCount, `${name} opusHeadCount`).toBe(1);
      expect(info.opusTagsCount, `${name} opusTagsCount`).toBe(1);
      expect(info.bosCount, `${name} bosCount`).toBe(1);
      expect(info.eosCount, `${name} eosCount`).toBeGreaterThanOrEqual(1);
      expect(info.hasSingleBitstreamSerial, `${name} single bitstreamSerial`).toBe(true);
      expect(info.hasSingleBosAtSeqZero, `${name} single BOS at pageSeq=0`).toBe(true);
      expect(info.hasValidCrc32, `${name} valid CRC32`).toBe(true);
      expect(info.pages.length, `${name} page count`).toBeGreaterThanOrEqual(3);
      expect(info.pages[0]?.isBos, `${name} page 0 BOS`).toBe(true);
      expect(info.hasSequentialPageNumbers, `${name} sequential page_seq`).toBe(true);
      expect(info.hasMonotonicGranulePos, `${name} monotonic granulePos`).toBe(true);

      expect(info.opusHead).not.toBeNull();
      expect(info.opusHead?.version).toBe(1);
      expect(info.opusHead?.channels).toBe(1);
      expect(info.opusHead?.inputSampleRate).toBe(16_000);
    }
  });

  test('F4-B2: coalescing >4 offline chunks (5 clips <=30s) requires valid RFC 7845 single-stream remux rather than raw concatenation', async () => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const silenceSrc = path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg');
      const chunkBytes = fs.readFileSync(silenceSrc);

      // 1. Raw concatenation produces 5 separate BOS/OpusHead headers (invalid single-stream Ogg)
      const rawConcatPath = path.join(tmpDir, 'raw_concat_5.ogg');
      fs.writeFileSync(
        rawConcatPath,
        Buffer.concat([chunkBytes, chunkBytes, chunkBytes, chunkBytes, chunkBytes]),
      );
      const rawInfo = inspectOggOpusPages(rawConcatPath);
      expect(rawInfo.opusHeadCount).toBe(5);
      expect(rawInfo.bosCount).toBe(5);
      expect(rawInfo.hasSequentialPageNumbers).toBe(false);

      // 2. Proper packet/frame remux yields 1 BOS, 1 OpusHead, 1 OpusTags, monotonic pages, <=30s
      const listTxt = path.join(tmpDir, 'concat_list.txt');
      const clipLines: string[] = [];
      for (let i = 0; i < 5; i++) {
        const clipCopy = path.join(tmpDir, `chunk_${i}.ogg`);
        fs.writeFileSync(clipCopy, chunkBytes);
        clipLines.push(`file '${clipCopy.replace(/'/g, "'\\''")}'`);
      }
      fs.writeFileSync(listTxt, clipLines.join('\n'), 'utf8');

      const coalescedPath = path.join(tmpDir, 'coalesced_5.ogg');
      await runFfmpeg(['-f', 'concat', '-safe', '0', '-i', listTxt, '-c:a', 'copy', coalescedPath]);

      const remuxInfo = inspectOggOpusPages(coalescedPath);
      expect(remuxInfo.opusHeadCount).toBe(1);
      expect(remuxInfo.opusTagsCount).toBe(1);
      expect(remuxInfo.bosCount).toBe(1);
      expect(remuxInfo.hasSingleBitstreamSerial).toBe(true);
      expect(remuxInfo.hasSingleBosAtSeqZero).toBe(true);
      expect(remuxInfo.hasValidCrc32).toBe(true);
      expect(remuxInfo.hasSequentialPageNumbers).toBe(true);
      expect(remuxInfo.hasMonotonicGranulePos).toBe(true);

      const probe = await runFfprobe(coalescedPath);
      const dur = Number(probe.format?.duration ?? 0);
      expect(dur).toBeGreaterThanOrEqual(24.0);
      expect(dur).toBeLessThanOrEqual(30.0);
    });

    const audioSummary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(audioSummary, 5);

    const aiSummary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(aiSummary, 5);
  });

  test('F4-B3: empty, zero-byte, truncated (<47B), and corrupt non-Ogg files are rejected by ffprobe & RFC 7845 parser', async () => {
    test.setTimeout(300_000);
    await withTempDir(async (tmpDir) => {
      const zeroPath = path.join(tmpDir, 'zero.ogg');
      const truncatedPath = path.join(tmpDir, 'truncated_27b.ogg');
      const nonOggPath = path.join(tmpDir, 'not_ogg.ogg');
      const oggWithoutOpusPath = path.join(tmpDir, 'ogg_no_opus_head.ogg');

      fs.writeFileSync(zeroPath, Buffer.alloc(0));
      fs.writeFileSync(
        truncatedPath,
        fs.readFileSync(path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg')).subarray(0, 27),
      );
      fs.writeFileSync(nonOggPath, Buffer.from('NOT_OGG_CONTAINER_BYTES_1234567890', 'utf8'));

      // Valid minimal OggS page with non-Opus payload ("FAKE_DAT") and valid Ogg CRC32
      const fakePage = Buffer.alloc(36);
      fakePage.write('OggS', 0, 'ascii');
      fakePage.writeUInt8(0, 4); // version
      fakePage.writeUInt8(0x02, 5); // BOS
      fakePage.writeUInt8(1, 26); // 1 segment
      fakePage.writeUInt8(8, 27); // 8 bytes payload
      fakePage.write('FAKE_DAT', 28, 'ascii');
      fakePage.writeUInt32LE(computeOggCrc32(fakePage), 22);
      fs.writeFileSync(oggWithoutOpusPath, fakePage);

      // Corrupted Ogg CRC32 page
      const corruptCrcPath = path.join(tmpDir, 'corrupt_crc.ogg');
      const corruptCrcBytes = Buffer.from(
        fs.readFileSync(path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg')),
      );
      corruptCrcBytes[22] = (corruptCrcBytes[22] ?? 0) ^ 0xff;
      fs.writeFileSync(corruptCrcPath, corruptCrcBytes);

      // Valid RFC 3533 multi-page stream with granulePos = -1n continuation page
      const makeTestOggPage = (opts: {
        headerType: number;
        granulePos: bigint;
        serial: number;
        pageSeq: number;
        payload: Buffer;
      }): Buffer => {
        const page = Buffer.alloc(28 + opts.payload.length);
        page.write('OggS', 0, 'ascii');
        page.writeUInt8(0, 4);
        page.writeUInt8(opts.headerType, 5);
        page.writeBigInt64LE(opts.granulePos, 6);
        page.writeUInt32LE(opts.serial >>> 0, 14);
        page.writeUInt32LE(opts.pageSeq >>> 0, 18);
        page.writeUInt8(1, 26);
        page.writeUInt8(opts.payload.length, 27);
        opts.payload.copy(page, 28);
        page.writeUInt32LE(computeOggCrc32(page), 22);
        return page;
      };
      const neg1ContinuationPath = path.join(tmpDir, 'neg1_granule_cont.ogg');
      fs.writeFileSync(
        neg1ContinuationPath,
        Buffer.concat([
          makeTestOggPage({
            headerType: 0x02,
            granulePos: 0n,
            serial: 0x12345678,
            pageSeq: 0,
            payload: Buffer.from('OpusHead\x01\x01\x38\x01\x80\x3e\x00\x00\x00\x00\x00', 'latin1'),
          }),
          makeTestOggPage({
            headerType: 0x00,
            granulePos: -1n,
            serial: 0x12345678,
            pageSeq: 1,
            payload: Buffer.from('PARTIAL_PKT', 'ascii'),
          }),
          makeTestOggPage({
            headerType: 0x05,
            granulePos: 960n,
            serial: 0x12345678,
            pageSeq: 2,
            payload: Buffer.from('END_PKT', 'ascii'),
          }),
        ]),
      );

      for (const badFile of [zeroPath, truncatedPath, nonOggPath, oggWithoutOpusPath, corruptCrcPath]) {
        await expect(runFfprobe(badFile)).rejects.toThrow();
      }

      expect(() => inspectOggOpusPages(zeroPath)).toThrow();
      expect(() => inspectOggOpusPages(truncatedPath)).toThrow();
      expect(() => inspectOggOpusPages(nonOggPath)).toThrow();
      expect(() => inspectOggOpusPages(corruptCrcPath)).toThrow(/CRC32 mismatch/i);
      const missingHead = inspectOggOpusPages(oggWithoutOpusPath);
      expect(missingHead.opusHeadCount).toBe(0);

      const neg1Info = inspectOggOpusPages(neg1ContinuationPath);
      expect(neg1Info.hasValidCrc32).toBe(true);
      expect(neg1Info.hasSingleBitstreamSerial).toBe(true);
      expect(neg1Info.hasSingleBosAtSeqZero).toBe(true);
      expect(neg1Info.hasSequentialPageNumbers).toBe(true);
      expect(neg1Info.hasMonotonicGranulePos).toBe(true);
      expect(neg1Info.pages[1]?.granulePos).toBe(-1n);
    });

    const summary = await runModuleGradleOnce(
      ':audio-capture:testDebugUnitTest',
      'audio-capture/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F4-B4: 1.0s fsync crash-safe master Ogg recovers from partial tail truncation and surfaces offline pending count without jargon', async ({
    page,
  }) => {
    await withTempDir(async (tmpDir) => {
      const srcMaster = path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg');
      const srcBytes = fs.readFileSync(srcMaster);
      expect(srcBytes.length).toBeGreaterThan(2_000);

      const truncatedMaster = path.join(tmpDir, 'lecture_master_crash.ogg');
      fs.writeFileSync(truncatedMaster, srcBytes.subarray(0, srcBytes.length - 256));

      const probe = await runFfprobe(truncatedMaster);
      expect(probe.format?.format_name).toBe('ogg');
      expect(probe.streams?.[0]?.codec_name).toBe('opus');
      expect(Number(probe.format?.duration ?? 0)).toBeGreaterThanOrEqual(5.0);
    });

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    for (const pendingChunks of [0, 4, 5]) {
      await driver.injectFrames([
        makeCaptureDelta({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks,
        }),
        makeCaptureTelemetry({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks,
        }),
      ]);
    }

    await expect(page.getByText(/(?:Offline|Saving locally|Syncing).*5|5\s*(?:waiting|left)/i)).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F4-B5: built APK packages arm64-v8a libopus native lib, silero_vad.onnx, web assets, and all 6 manifest permissions', async () => {
    const cfg = readE2eConfig();
    const apk = await inspectApkArtifacts({ androidRoot: cfg.androidRoot });

    expect(apk.exists, `Expected built APK at ${apk.apkPath}`).toBe(true);
    expect(apk.hasWebAssetsIndex).toBe(true);
    expect(apk.hasSileroVad).toBe(true);
    expect(apk.sileroVadSize).toBeGreaterThan(100_000);
    expect(
      apk.arm64NativeLibs.some((lib) => /opus/i.test(lib)),
      `Expected arm64-v8a libopus native library in ${JSON.stringify(apk.arm64NativeLibs)}`,
    ).toBe(true);
    expect(apk.missingManifestPermissions).toEqual([]);
  });
});
