import { expect, test } from '@playwright/test';
import {
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makePlaybackReset,
  makePlaybackTelemetry,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
} from '../helpers/ui-audit';
import { runGradleSerialized } from './workload-helpers';

test.describe('Tier 4 Workload 7: Interrupted Capture & Dead-Letter Audio Recovery', () => {
  test('Tier 4 Workload 7: System mic silencing (isClientSilenced) shows non-blocking resume banner and 3-retry dead-letter fallback inserts tappable [mm:ss] audio card', async ({
    page,
  }) => {
    test.setTimeout(360_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_w7', title: 'Computer Networks' });
    const lecture = makeLecture({
      id: 'lec_w7',
      courseId: course.id,
      title: 'Lecture 7 — Congestion Control',
      status: 'RECORDING',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 80_000,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({
            id: 'blk_w7_intro',
            lectureId: lecture.id,
            sortKey: 'a0000',
            type: 'h1',
            contentMd: 'TCP Congestion Window',
            status: 'stable',
          }),
        ],
        revision: 1,
      }),
    ]);

    // Incoming call silences microphone
    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        isSilenced: true,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        elapsedMs: 85_000,
        rmsDb: -65,
        isSilenced: true,
      }),
    ]);

    const silencedBanner = page
      .locator('[role="status"], [role="alert"]')
      .filter({ hasText: /Microphone paused/i })
      .first();
    await expect(silencedBanner).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertTouchTargets(page);

    // Call ends -> student resumes recording
    await driver.resumeLectureUi();
    const resumeMsg = await driver.waitForIntent('capture.resume');
    expect(resumeMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 92_000,
        rmsDb: -18.0,
        isSilenced: false,
      }),
    ]);
    await expect(silencedBanner).toBeHidden();

    // 3-retry failure inserts dead-letter audio_bookmark fallback
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'blk_w7_intro',
              block: makeNoteBlock({
                id: 'blk_w7_bookmark',
                lectureId: lecture.id,
                sortKey: 'a0001',
                type: 'audio_bookmark',
                contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
                audioStartMs: 92_000,
                audioEndMs: 104_000,
                status: 'stable',
                revision: 2,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
    );

    const prose = page.locator('.ProseMirror');
    await expect(prose).toContainText(APPROVED_CONTROL_TEXT.missedAudioCard);
    await expect(prose).toContainText('01:32');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    // Tapping bookmark seeks ExoPlayer playback to 01:32 (with optional 80ms pre-roll)
    await driver.tapTimestampUi('01:32');
    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lecture.id);
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(91_920);
    expect(seekMsg.payload.positionMs).toBeLessThanOrEqual(92_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 180_000,
        isPlaying: true,
        speed: 1.0,
        available: true,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 91_920,
        durationMs: 180_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    await expect(page.getByRole('button', { name: /Pause audio/i })).toBeVisible();
    await expect(page.getByRole('slider', { name: /Audio position/i })).toBeVisible();
    await assertCustomControlsOnly(page);

    const gradleRes = await runGradleSerialized([
      ':ai-pipeline:test',
      ':audio-playback:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
