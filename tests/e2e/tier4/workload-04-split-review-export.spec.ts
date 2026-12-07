import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeExportResultData,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookReset,
  makePlaybackDelta,
  makePlaybackReset,
  makePlaybackTelemetry,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertTouchTargets,
  assertViewportLayout,
} from '../helpers/ui-audit';
import { runGradleSerialized } from './workload-helpers';

test.describe('Tier 4 Workload 4: Split-Screen Review, Playback & Export', () => {
  test('Tier 4 Workload 4: 120Hz tablet 600x780 split-screen review seeks audio at [mm:ss] with 80ms pre-roll, changes speed to 1.5x, and exports Copy Notes & Save Note File', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    await page.setViewportSize({ width: 600, height: 780 });
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_w4', title: 'Algorithms' });
    const lecture = makeLecture({
      id: 'lec_w4',
      courseId: course.id,
      title: 'Lecture 4 — Divide and Conquer',
      status: 'COMPLETED',
      durationMs: 300_000,
    });

    const blocks = [
      makeNoteBlock({
        id: 'blk_w4_h1',
        lectureId: lecture.id,
        sortKey: 'a0000',
        type: 'h1',
        contentMd: 'Merge Sort Analysis',
        audioStartMs: 5_000,
        audioEndMs: 25_000,
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_w4_p1',
        lectureId: lecture.id,
        sortKey: 'a0001',
        type: 'paragraph',
        contentMd: 'Splitting the array takes constant time while merging takes linear time.',
        audioStartMs: 45_000,
        audioEndMs: 75_000,
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_w4_code',
        lectureId: lecture.id,
        sortKey: 'a0002',
        type: 'code',
        codeLang: 'cpp',
        contentMd: 'void mergeSort(int l, int r) {\n  if (l >= r) return;\n}',
        audioStartMs: 135_000,
        audioEndMs: 165_000,
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_w4_math',
        lectureId: lecture.id,
        sortKey: 'a0003',
        type: 'math',
        contentMd: 'T(n) = 2T(n/2) + O(n) = O(n \\log n)',
        audioStartMs: 170_000,
        audioEndMs: 210_000,
        status: 'stable',
      }),
    ];

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: null,
        captureState: 'IDLE',
      }),
      makeCaptureTelemetry({
        lectureId: null,
        captureState: 'IDLE',
        elapsedMs: 0,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
        revision: 1,
      }),
    ]);

    await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
    await assertViewportLayout(page, [{ name: 'splitScreen', width: 600, height: 780 }]);

    // Tap [02:15] = 135_000ms (expects 80ms pre-roll -> 134_920ms)
    await driver.tapTimestampUi('02:15');
    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lecture.id);
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(134_900);
    expect(seekMsg.payload.positionMs).toBeLessThanOrEqual(135_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 300_000,
        isPlaying: true,
        speed: 1.0,
        available: true,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 134_920,
        durationMs: 300_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    await expect(page.getByRole('slider', { name: /Audio position/i })).toBeVisible();
    const playerRegion = page.getByRole('region', { name: 'Audio player' });
    await expect(playerRegion.getByText(/02:14|02:15/)).toBeVisible();
    await expect(playerRegion.getByText(/05:00/)).toBeVisible();

    const speedControl = page
      .getByRole('combobox', { name: /Playback speed|1\.0x/i })
      .or(page.getByRole('button', { name: /Playback speed|1\.0x/i }))
      .first();
    await expect(speedControl).toBeVisible();
    await speedControl.click();

    const speedOption = page.getByRole('option', { name: '1.5x' });
    await speedOption.waitFor({ state: 'visible', timeout: 1_500 }).catch(() => {});
    const hasSpeedListbox = await speedOption.isVisible().catch(() => false);
    if (hasSpeedListbox) {
      await speedOption.click();
      const speedMsg = await driver.waitForIntent('playback.setSpeed');
      expect(speedMsg.payload.speed).toBe(1.5);
    } else {
      // Cycle speed button if implemented as cyclic toggle (1.0 -> 1.25 -> 1.5)
      let seen15 = false;
      for (let i = 0; i < 4; i++) {
        const msg = await driver.waitForIntent('playback.setSpeed', 1_500);
        if (Math.abs(msg.payload.speed - 1.5) < 0.01) {
          seen15 = true;
          break;
        }
        await speedControl.click();
      }
      expect(seen15).toBe(true);
    }

    await driver.injectFrames([
      makePlaybackDelta({ speed: 1.5 }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 135_000,
        durationMs: 300_000,
        isPlaying: true,
        speed: 1.5,
      }),
    ]);
    await expect(page.getByText('1.5x')).toBeVisible();

    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);

    // Export Copy Notes + Save Note File
    await driver.exportNotesUi('Copy Notes');
    const copyExp = await driver.waitForIntent('notebook.exportMarkdown');
    expect(copyExp.payload.lectureId).toBe(lecture.id);
    expect(copyExp.payload.mode).toBe('clipboard');
    await driver.injectFrame(
      makeIntentReplyOk(
        copyExp.intentId,
        makeExportResultData({ ok: true, mode: 'clipboard', message: 'Copied' }),
      ),
    );
    await expect(page.getByText('Copied').first()).toBeVisible();

    await driver.exportNotesUi('Save Note File');
    const fileExp = await driver.waitForIntent('notebook.exportMarkdown');
    expect(fileExp.payload.lectureId).toBe(lecture.id);
    expect(fileExp.payload.mode).toBe('file');
    await driver.injectFrame(
      makeIntentReplyOk(
        fileExp.intentId,
        makeExportResultData({ ok: true, mode: 'file', message: 'Saved' }),
      ),
    );
    await expect(page.getByText('Saved').first()).toBeVisible();

    const gradleRes = await runGradleSerialized([
      ':audio-playback:test',
      ':notebook-store:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
