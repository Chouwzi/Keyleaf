import { expect, test } from '@playwright/test';
import {
  makeCaptionTelemetry,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertZeroLayoutAnimations,
} from '../helpers/ui-audit';
import { runGradleSerialized } from './workload-helpers';

test.describe('Tier 4 Workload 1: CS Lecture Lifecycle', () => {
  test('Tier 4 Workload 1: Live CS lecture renders C++ Shiki code, Big-O KaTeX math, 3-phase strikethrough retraction, whiteboard pause flush, and idle consolidation', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_w1',
      title: 'Data Structures',
      glossaryHint: 'std::vector, amortized, Big-O, reallocation',
    });
    const lecture = makeLecture({
      id: 'lec_w1',
      courseId: course.id,
      title: 'Lecture 1 — Dynamic Arrays',
      status: 'RECORDING',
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
        elapsedMs: 12_000,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [],
        revision: 0,
      }),
    ]);

    const blkH1 = makeNoteBlock({
      id: 'blk_w1_h1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'h1',
      contentMd: 'Dynamic Arrays & C++ STL',
      status: 'stable',
      audioStartMs: 2_000,
      audioEndMs: 6_000,
    });
    const blkCode = makeNoteBlock({
      id: 'blk_w1_code',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'std::vector<int> v = {1, 2, 3};\nv.push_back(4);',
      status: 'draft',
      audioStartMs: 7_000,
      audioEndMs: 15_000,
    });
    const blkMath = makeNoteBlock({
      id: 'blk_w1_math',
      lectureId: lecture.id,
      sortKey: 'a0002',
      type: 'math',
      contentMd: 'T_{\\text{amortized}}(n) = O(1)',
      status: 'draft',
      audioStartMs: 16_000,
      audioEndMs: 22_000,
    });
    const blkWrong = makeNoteBlock({
      id: 'blk_w1_wrong',
      lectureId: lecture.id,
      sortKey: 'a0003',
      type: 'paragraph',
      contentMd: 'Worst-case push_back takes O(log n) when resizing.',
      status: 'draft',
      audioStartMs: 23_000,
      audioEndMs: 29_000,
    });

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 1,
          mutations: [
            { type: 'insert', block: blkH1 },
            { type: 'insert', afterBlockId: blkH1.id, block: blkCode },
            { type: 'insert', afterBlockId: blkCode.id, block: blkMath },
            { type: 'insert', afterBlockId: blkMath.id, block: blkWrong },
          ],
        },
        { revision: 1 },
      ),
    );

    const prose = page.locator('.ProseMirror');
    await expect(prose.locator('h1')).toContainText('Dynamic Arrays & C++ STL');
    await expect(prose.locator('pre code')).toContainText('std::vector<int>');

    const codeHeader = page.locator('[data-code-header]').first();
    await expect(codeHeader).toContainText(/C\+\+|cpp/i);
    const copyBtn = codeHeader.getByRole('button', { name: /Copy/i });
    const copyBox = await copyBtn.boundingBox();
    expect(copyBox).not.toBeNull();
    expect(copyBox!.width).toBeGreaterThanOrEqual(43.5);
    expect(copyBox!.height).toBeGreaterThanOrEqual(43.5);

    await expect(prose.locator('.katex').first()).toBeVisible();
    await expect(prose.locator('.katex-error')).toHaveCount(0);

    // Lecturer backtracks and corrects worst-case bound
    await driver.injectFrames([
      makeCaptionTelemetry(
        lecture.id,
        '...wait, resizing copies all n elements so worst-case push_back is O(n)...',
        { timestampMs: 34_000, source: 'live_audio' },
      ),
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: blkWrong.id,
              reason: 'Lecturer corrected worst-case complexity',
              replacement: makeNoteBlock({
                id: 'blk_w1_fixed',
                lectureId: lecture.id,
                sortKey: 'a0003',
                type: 'paragraph',
                contentMd: 'Worst-case `push_back` is $O(n)$ due to array reallocation.',
                status: 'stable',
                revision: 2,
                audioStartMs: 30_000,
                audioEndMs: 36_000,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
    ]);

    await assertZeroLayoutAnimations(page);
    await page.waitForTimeout(1_300);

    await expect(prose).not.toContainText('Worst-case push_back takes O(log n)');
    await expect(prose).toContainText('array reallocation');

    // Simulate 2.5s whiteboard pause flush + >=5s idle consolidation into structured heading & Exam Tip callout
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 3,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'blk_w1_fixed',
              block: makeNoteBlock({
                id: 'blk_w1_h2',
                lectureId: lecture.id,
                sortKey: 'a0004',
                type: 'h2',
                contentMd: 'Capacity Growth Factor',
                status: 'stable',
                revision: 3,
              }),
            },
            {
              type: 'insert',
              afterBlockId: 'blk_w1_h2',
              block: makeNoteBlock({
                id: 'blk_w1_tip',
                lectureId: lecture.id,
                sortKey: 'a0005',
                type: 'callout',
                calloutKind: 'exam_tip',
                contentMd: 'Geometric capacity doubling keeps amortized insertion O(1).',
                status: 'stable',
                revision: 3,
              }),
            },
          ],
        },
        { revision: 3 },
      ),
    );

    await expect(page.locator('[data-callout-label]').first()).toContainText('Exam Tip');
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    const gradleRes = await runGradleSerialized([
      ':audio-capture:test',
      ':ai-pipeline:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
