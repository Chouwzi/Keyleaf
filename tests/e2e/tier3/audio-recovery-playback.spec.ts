import { expect, test } from '@playwright/test';
import {
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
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
} from '../helpers/ui-audit';
import { runGradleSerialized } from '../tier4/workload-helpers';

test.describe('Tier 3: Audio Recovery & Playback (T3-04, T3-06)', () => {
  test('T3-04: 3-retry dead-letter audio bookmark renders plain-language card and seeks ExoPlayer playback', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_04', title: 'Computer Architecture' });
    const lecture = makeLecture({
      id: 'lec_t3_04',
      courseId: course.id,
      title: 'Lecture 5 — Pipelining',
      status: 'COMPLETED',
      durationMs: 180_000,
    });
    const bookmarkBlock = makeNoteBlock({
      id: 'blk_bm_01',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'audio_bookmark',
      contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
      audioStartMs: 86_000,
      audioEndMs: 92_000,
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [bookmarkBlock],
        revision: 1,
      }),
    ]);

    const prose = page.locator('.ProseMirror');
    await expect(prose).toContainText(APPROVED_CONTROL_TEXT.missedAudioCard);
    await expect(prose).toContainText('01:26');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.tapTimestampUi('01:26');
    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lecture.id);
    expect(seekMsg.payload.positionMs).toBe(84_000);

    await page.getByRole('button', { name: /^Audio saved/ }).click();
    const bookmarkSeek = await driver.waitForIntent('playback.seek');
    expect(bookmarkSeek.payload.positionMs).toBe(86_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 180_000,
        isPlaying: true,
        speed: 1.0,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 85_920,
        durationMs: 180_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    await expect(page.getByRole('button', { name: /Pause audio/i })).toBeVisible();
    await expect(page.getByRole('slider', { name: /Audio position/i })).toBeVisible();
    await expect(page.getByText(/(?:01:25|01:26)\s*\/\s*03:00/)).toBeVisible();
    await expect(page.getByText('1.0x')).toBeVisible();
    await assertCustomControlsOnly(page);

    const gradleRes = await runGradleSerialized([
      ':ai-pipeline:test',
      ':audio-playback:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });

  test('T3-06: System mic silence shows non-blocking banner and Resume restores active capture', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_06', title: 'Software Engineering' });
    const lecture = makeLecture({
      id: 'lec_t3_06',
      courseId: course.id,
      title: 'Lecture 2 — Modularity',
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
        elapsedMs: 25_000,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({
            id: 'blk_t3_06_1',
            lectureId: lecture.id,
            contentMd: 'Deep modules hide complexity behind narrow interfaces.',
            status: 'stable',
          }),
        ],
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
        elapsedMs: 32_000,
        rmsDb: -60,
        pendingChunks: 0,
        isSilenced: true,
      }),
    ]);

    const silencedBanner = page
      .locator('[role="status"], [role="alert"]')
      .filter({ hasText: /Microphone paused/i })
      .first();
    await expect(silencedBanner).toBeVisible();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
    await expect(page.locator('.ProseMirror')).toContainText(
      'Deep modules hide complexity behind narrow interfaces.',
    );
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.resumeLectureUi();
    const resumeMsg = await driver.waitForIntent('capture.resume');
    expect(resumeMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
        isSilenced: false,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 36_000,
        rmsDb: -18.2,
        pendingChunks: 0,
        isSilenced: false,
      }),
    ]);

    await expect(silencedBanner).toBeHidden();
  });
});
