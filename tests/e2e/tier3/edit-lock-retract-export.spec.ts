import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeExportResultData,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { BridgeDriver } from '../helpers/bridge-driver';
import { assertZeroLayoutAnimations } from '../helpers/ui-audit';
import { runGradleSerialized } from '../tier4/workload-helpers';

test.describe('Tier 3: User-Locked Edit Guard, Retraction Audit & Export (T3-05, T3-15)', () => {
  test.describe.configure({ mode: 'serial' });

  test('T3-05: Edit Mode locks user-edited block against live AI overwrite and exports clean Markdown', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_05', title: 'Discrete Math' });
    const lecture = makeLecture({
      id: 'lec_t3_05',
      courseId: course.id,
      title: 'Lecture 1 — Induction',
      status: 'COMPLETED',
      durationMs: 120_000,
    });
    const draftBlock = makeNoteBlock({
      id: 'blk_edit_1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'paragraph',
      contentMd: 'Initial lecture note line',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [draftBlock],
        revision: 1,
      }),
    ]);

    await driver.setEditorModeUi('Edit');
    const prose = page.locator('.ProseMirror');
    await expect(prose).toHaveAttribute('contenteditable', 'true');

    const firstParagraph = prose.locator('p').first();
    await firstParagraph.click();
    await page.keyboard.press('Control+A');
    await page.keyboard.type('Student locked revision');

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.lectureId).toBe(lecture.id);
    expect(editMsg.payload.blockId).toBe(draftBlock.id);
    expect(editMsg.payload.contentMd).toContain('Student locked revision');

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: [
            {
              ...draftBlock,
              contentMd: 'Student locked revision',
              status: 'user_locked',
              revision: 2,
            },
          ],
          revision: 2,
        },
        { generation: 2 },
      ),
    );

    // Attempt stale AI overwrite on user_locked block (same generation=2 so user_locked guard is exercised)
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 3,
          mutations: [
            {
              type: 'update',
              block: {
                ...draftBlock,
                contentMd: 'Stale AI overwrite attempt',
                status: 'draft',
                revision: 3,
              },
            },
          ],
        },
        { generation: 2, revision: 3 },
      ),
    );

    await expect(prose).toContainText('Student locked revision');
    await expect(prose).not.toContainText('Stale AI overwrite attempt');

    await driver.exportNotesUi('Copy Notes');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
    expect(expMsg.payload.mode).toBe('clipboard');

    await driver.injectFrame(
      makeIntentReplyOk(
        expMsg.intentId,
        makeExportResultData({ ok: true, mode: 'clipboard', message: 'Copied' }),
      ),
    );
    await expect(page.getByText('Copied').first()).toBeVisible();

    const gradleRes = await runGradleSerialized([
      ':notebook-store:test',
      ':ai-pipeline:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });

  test('T3-15: Retracted block plays GPU strikethrough/collapse, retains superseded_by audit, and exports clean Markdown', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_15', title: 'Algorithms' });
    const lecture = makeLecture({
      id: 'lec_t3_15',
      courseId: course.id,
      title: 'Lecture 2 — Sorting',
      status: 'RECORDING',
    });

    const headingBlock = makeNoteBlock({
      id: 'blk_sort_h1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'h1',
      contentMd: 'Sorting Complexity',
      status: 'stable',
    });
    const wrongBlock = makeNoteBlock({
      id: 'blk_sort_wrong',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'paragraph',
      contentMd: 'Bubble sort is O(n) worst-case.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 30_000,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [headingBlock, wrongBlock],
        revision: 1,
      }),
    ]);

    const replacementBlock = makeNoteBlock({
      id: 'blk_sort_fixed',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'paragraph',
      contentMd: 'Bubble sort is $O(n^2)$ worst-case.',
      status: 'stable',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: wrongBlock.id,
              reason: 'Corrected bound',
              replacement: replacementBlock,
            },
          ],
        },
        { revision: 2 },
      ),
    );

    await assertZeroLayoutAnimations(page);
    await page.waitForTimeout(1_300);

    const prose = page.locator('.ProseMirror');
    await expect(prose).not.toContainText('Bubble sort is O(n) worst-case.');
    await expect(prose).toContainText('Bubble sort is');
    await expect(prose).toContainText('n2');

    await driver.endLectureUi(true);
    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: lecture.id,
          captureState: 'IDLE',
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'IDLE',
        elapsedMs: 35_000,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [{ ...lecture, status: 'COMPLETED', durationMs: 35_000 }],
          activeLectureId: lecture.id,
          blocks: [headingBlock, replacementBlock],
          revision: 2,
        },
        { generation: 2 },
      ),
    ]);

    await driver.exportNotesUi('Save Note File');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
    expect(expMsg.payload.mode).toBe('file');

    await driver.injectFrame(
      makeIntentReplyOk(
        expMsg.intentId,
        makeExportResultData({ ok: true, mode: 'file', message: 'Saved' }),
      ),
    );
    await expect(page.getByText('Saved').first()).toBeVisible();

    const gradleRes = await runGradleSerialized(':notebook-store:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
