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
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertModalFocusTrap,
  assertPageZeroJargon,
  assertTouchTargets,
  assertZeroLayoutAnimations,
  assertZeroScrollJump,
} from '../helpers/ui-audit';
import {
  makeLectureOverflowBlocks,
  resolveScrollContainerSelector,
  runGradleSerialized,
} from '../tier4/workload-helpers';

test.describe('Tier 3: Live Scroll & Recording Lifecycle (T3-01, T3-11)', () => {
  test('T3-01: Live recording scroll-up locks at 0.0px during mid-doc retraction and Jump to live returns to bottom', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_t3_01',
      title: 'Algorithms',
      glossaryHint: 'binary search, Big-O, complexity',
    });
    const lecture = makeLecture({
      id: 'lec_t3_01',
      courseId: course.id,
      title: 'Lecture 1 — Asymptotic Bounds',
      status: 'RECORDING',
    });

    const initialBlocks = makeLectureOverflowBlocks(lecture.id, 18, 'blk');
    const targetRetract = initialBlocks[3];
    const afterAnchor = initialBlocks[1];
    const tailAnchor = initialBlocks[17];
    expect(targetRetract).toBeDefined();
    expect(afterAnchor).toBeDefined();
    expect(tailAnchor).toBeDefined();

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 185_000,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: initialBlocks,
        revision: 1,
      }),
    ]);

    const proseMirror = page.locator('.ProseMirror');
    await expect(proseMirror).toBeVisible();
    await expect(proseMirror).toHaveAttribute('contenteditable', 'false');

    const scrollSelector = await resolveScrollContainerSelector(page);
    const midInsertText = 'Inserted theorem: binary search requires monotonic predicates.';
    const tailInsertText = 'Appended summary: logarithmic height stays bounded.';

    await assertZeroScrollJump(page, scrollSelector, async () => {
      await driver.injectFrame(
        makeNotebookDelta(
          {
            lectureId: lecture.id,
            revision: 2,
            mutations: [
              {
                type: 'insert',
                afterBlockId: afterAnchor!.id,
                block: makeNoteBlock({
                  id: 'blk_mid_insert',
                  lectureId: lecture.id,
                  sortKey: 'a0001b',
                  type: 'paragraph',
                  contentMd: midInsertText,
                  status: 'draft',
                  revision: 2,
                }),
              },
              {
                type: 'retract',
                blockId: targetRetract!.id,
                reason: 'Misstated bound',
              },
              {
                type: 'insert',
                afterBlockId: tailAnchor!.id,
                block: makeNoteBlock({
                  id: 'blk_tail_insert',
                  lectureId: lecture.id,
                  sortKey: 'a0018',
                  type: 'paragraph',
                  contentMd: tailInsertText,
                  status: 'draft',
                  revision: 2,
                }),
              },
            ],
          },
          { revision: 2 },
        ),
      );
    });

    await assertZeroLayoutAnimations(page);

    const jumpBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive });
    await expect(jumpBtn).toBeVisible();

    // Wait for 3-phase strikethrough + collapse choreography (350ms + 400ms + 250ms)
    await page.waitForTimeout(1_250);
    await expect(proseMirror).not.toContainText(targetRetract!.contentMd);
    await expect(proseMirror).toContainText(midInsertText);
    await expect(proseMirror).toContainText(tailInsertText);

    await driver.clickJumpToLiveUi();

    await expect
      .poll(
        async () =>
          page.evaluate((sel) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return -1;
            return el.scrollHeight - el.clientHeight - el.scrollTop;
          }, scrollSelector),
        { timeout: 3_000 },
      )
      .toBeLessThanOrEqual(4);
    await expect(jumpBtn).toBeHidden();
  });

  test('T3-11: Pause, Resume, and End trigger AlertDialog focus trap and post-stop backlog shows plain-language finishing state', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_t3_11',
      title: 'Operating Systems',
      glossaryHint: 'scheduler, process, thread',
    });
    const lecture = makeLecture({
      id: 'lec_t3_11',
      courseId: course.id,
      title: 'Lecture 2 — Scheduling',
      status: 'RECORDING',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 2,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 42_000,
        pendingChunks: 2,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({
            id: 'blk_t3_11_1',
            lectureId: lecture.id,
            type: 'h1',
            contentMd: 'CPU Scheduling Basics',
            status: 'stable',
          }),
        ],
        revision: 1,
      }),
    ]);

    await assertTouchTargets(page);

    await driver.pauseLectureUi();
    const pauseMsg = await driver.waitForIntent('capture.pause');
    expect(pauseMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        pendingChunks: 2,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'PAUSED',
        elapsedMs: 43_000,
        pendingChunks: 2,
      }),
    ]);
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.resume }),
    ).toBeVisible();

    await driver.resumeLectureUi();
    const resumeMsg = await driver.waitForIntent('capture.resume');
    expect(resumeMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 2,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 45_000,
        pendingChunks: 2,
      }),
    ]);

    const endBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first();
    await expect(endBtn).toBeVisible();
    await endBtn.click();

    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog).toContainText(APPROVED_CONTROL_TEXT.endLectureConfirmTitle);

    const keepBtn = alertDialog.getByRole('button', {
      name: APPROVED_CONTROL_TEXT.keepRecording,
    });
    await expect(keepBtn).toBeFocused();

    await assertModalFocusTrap(page, alertDialog, endBtn);

    await endBtn.click();
    await expect(alertDialog).toBeVisible();
    await alertDialog
      .getByRole('button', { name: APPROVED_CONTROL_TEXT.endLectureConfirmAction })
      .click();
    await expect(alertDialog).toBeHidden();

    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: lecture.id,
          captureState: 'IDLE',
          pendingChunks: 2,
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'IDLE',
        elapsedMs: 46_000,
        pendingChunks: 2,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [{ ...lecture, status: 'COMPLETED', durationMs: 46_000 }],
          activeLectureId: lecture.id,
          blocks: [
            makeNoteBlock({
              id: 'blk_t3_11_1',
              lectureId: lecture.id,
              type: 'h1',
              contentMd: 'CPU Scheduling Basics',
              status: 'stable',
            }),
          ],
          revision: 2,
        },
        { generation: 2 },
      ),
    ]);

    await expect(
      page.locator('header, [role="status"]').filter({
        hasText: /Finishing notes|Syncing/i,
      }).first(),
    ).toBeVisible();
    await assertPageZeroJargon(page);

    const gradleRes = await runGradleSerialized(':app:testDebugUnitTest');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
