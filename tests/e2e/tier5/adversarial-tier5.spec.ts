import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCourse,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
  type SearchHit,
} from '../fixtures/bridge/sample-envelopes';
import { BridgeDriver } from '../helpers/bridge-driver';

test.describe('Tier 5: Adversarial Concurrency, Scroll, Composition & Convergence', () => {
  test('T5-01: Cross-lecture FTS5 SearchHit click scrolls offscreen target block into scroll container viewport and highlights it', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'c_t5_01',
      title: 'Algorithms',
      glossaryHint: 'Dijkstra, shortest path',
    });
    const lec1 = makeLecture({
      id: 'lec_t5_01_1',
      courseId: course.id,
      title: 'Lecture 1 — Sorting',
      status: 'COMPLETED',
      durationMs: 60_000,
    });
    const lec2 = makeLecture({
      id: 'lec_t5_01_2',
      courseId: course.id,
      title: 'Lecture 2 — Graph Shortest Paths',
      status: 'COMPLETED',
      durationMs: 180_000,
    });

    const lec1Block = makeNoteBlock({
      id: 'blk_l1_0',
      lectureId: lec1.id,
      sortKey: '0000',
      contentMd: 'Quicksort partitions around a pivot element.',
      status: 'stable',
    });

    const lec2Blocks = Array.from({ length: 35 }, (_, idx) =>
      makeNoteBlock({
        id: `blk_${idx}`,
        lectureId: lec2.id,
        sortKey: String(idx).padStart(4, '0'),
        contentMd:
          idx === 30
            ? 'Dijkstra shortest path algorithm maintains a min-priority queue over graph vertices.'
            : `Lecture 2 section paragraph number ${idx}: relaxing edges and checking invariants across the graph.`,
        status: 'stable',
        audioStartMs: idx * 4_000,
        audioEndMs: (idx + 1) * 4_000,
      }),
    );

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lec1, lec2],
        activeLectureId: lec1.id,
        blocks: [lec1Block],
        revision: 1,
      }),
    ]);

    await driver.searchNotesUi('Dijkstra');
    const searchMsg = await driver.waitForIntent('notebook.search');
    expect(searchMsg.payload.query).toBe('Dijkstra');

    const hit: SearchHit = {
      blockId: 'blk_30',
      lectureId: lec2.id,
      courseId: course.id,
      lectureTitle: lec2.title,
      courseTitle: course.title,
      blockType: 'paragraph',
      snippet: lec2Blocks[30]!.contentMd,
      audioStartMs: lec2Blocks[30]!.audioStartMs,
      rank: 1,
    };
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'Dijkstra', searchHits: [hit] }),
      makeIntentReplyOk(searchMsg.intentId, { query: 'Dijkstra', hits: [hit] }),
    ]);

    const hitBtn = page.locator('aside button').filter({ hasText: 'Dijkstra' }).first();
    await expect(hitBtn).toBeVisible();
    await hitBtn.click();

    const selectMsg = await driver.waitForIntent('notebook.selectLecture');
    expect(selectMsg.payload.lectureId).toBe(lec2.id);

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lec1, lec2],
          activeLectureId: lec2.id,
          blocks: lec2Blocks,
          revision: 2,
        },
        { generation: 2 },
      ),
    );

    const targetBlock = page.locator('[data-block-id="blk_30"]');
    await expect(targetBlock).toBeVisible();
    await expect(targetBlock).toHaveAttribute('data-search-highlight', 'true');

    // Wait for smooth scroll to settle and verify targetBlock intersects visible scroll container
    await page.waitForFunction(() => {
      const container = document.querySelector('.vn-canvas-scroll');
      const target = document.querySelector('[data-block-id="blk_30"]');
      if (!container || !target) return false;
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      return tRect.bottom > cRect.top && tRect.top < cRect.bottom && container.scrollTop > 200;
    });

    const visibility = await page.evaluate(() => {
      const container = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      const target = document.querySelector('[data-block-id="blk_30"]') as HTMLElement;
      const cRect = container.getBoundingClientRect();
      const tRect = target.getBoundingClientRect();
      return {
        scrollTop: container.scrollTop,
        intersects: tRect.bottom > cRect.top && tRect.top < cRect.bottom,
      };
    });
    expect(visibility.scrollTop).toBeGreaterThan(200);
    expect(visibility.intersects).toBe(true);
  });

  test('T5-02: Out-of-order notebook deltas (rev=7 then rev=6) and edit-mode notebook reset converge without dropping blocks', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'c_t5_02', title: 'Systems' });
    const lecture = makeLecture({
      id: 'lec_t5_02',
      courseId: course.id,
      title: 'Concurrency',
      status: 'COMPLETED',
    });
    const b1 = makeNoteBlock({
      id: 'b1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Initial block 1',
      status: 'draft',
      revision: 5,
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [b1],
        revision: 5,
      }),
    ]);

    // Out-of-order rev=7 (user edit on b1) followed by rev=6 (disjoint AI insert b2)
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 7,
          mutations: [
            {
              type: 'update',
              block: makeNoteBlock({
                id: 'b1',
                lectureId: lecture.id,
                sortKey: 'a0',
                contentMd: 'Updated rev 7',
                status: 'user_locked',
                revision: 7,
              }),
            },
          ],
        },
        { generation: 1, revision: 7 },
      ),
    );
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 6,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'b1',
              block: makeNoteBlock({
                id: 'b2',
                lectureId: lecture.id,
                sortKey: 'a1',
                contentMd: 'Disjoint AI block rev 6',
                status: 'draft',
                revision: 6,
              }),
            },
          ],
        },
        { generation: 1, revision: 6 },
      ),
    );

    await expect(page.locator('.ProseMirror')).toContainText('Updated rev 7');
    await expect(page.locator('.ProseMirror')).toContainText('Disjoint AI block rev 6');

    // Switch to Edit mode and receive a same-lecture notebook reset (consolidating b2 and adding b3)
    await driver.setEditorModeUi('Edit');
    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: [
            makeNoteBlock({
              id: 'b1',
              lectureId: lecture.id,
              sortKey: 'a0',
              contentMd: 'Updated rev 7',
              status: 'user_locked',
              revision: 7,
            }),
            makeNoteBlock({
              id: 'b2',
              lectureId: lecture.id,
              sortKey: 'a1',
              contentMd: 'Consolidated b2 rev 8',
              status: 'stable',
              revision: 8,
            }),
            makeNoteBlock({
              id: 'b3',
              lectureId: lecture.id,
              sortKey: 'a2',
              contentMd: 'New consolidated b3',
              status: 'stable',
              revision: 8,
            }),
          ],
          revision: 8,
        },
        { generation: 2 },
      ),
    );

    // Switch back to Read (live) mode -> consolidated b2 and new b3 must appear in DOM
    await driver.setEditorModeUi('Read');
    await expect(page.locator('.ProseMirror')).toContainText('Updated rev 7');
    await expect(page.locator('.ProseMirror')).toContainText('Consolidated b2 rev 8');
    await expect(page.locator('.ProseMirror')).toContainText('New consolidated b3');
  });

  test('T5-03: Multi-block Vietnamese Telex composition flushes all edited blocks and KaTeX renders repaired LaTeX cleanly', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'c_t5_03', title: 'Toán rời rạc' });
    const lecture = makeLecture({
      id: 'lec_t5_03',
      courseId: course.id,
      title: 'Bài 1 — Tổ hợp',
      status: 'COMPLETED',
    });
    const b1 = makeNoteBlock({
      id: 'blk_vi_1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Dòng đầu tiên',
      status: 'draft',
    });
    const b2 = makeNoteBlock({
      id: 'blk_vi_2',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Dòng thứ hai',
      status: 'draft',
    });
    const bMath = makeNoteBlock({
      id: 'blk_math_t5',
      lectureId: lecture.id,
      sortKey: 'a2',
      type: 'math',
      contentMd: '\\sum_{i=1}^n \\alpha_i + \\frac{1}{2} + \\text{ok} + \\nabla f',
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
        blocks: [b1, b2, bMath],
        revision: 1,
      }),
    ]);

    // Verify KaTeX rendered cleanly without .katex-error
    const mathEl = page.locator('[data-block-id="blk_math_t5"]');
    await expect(mathEl.locator('.katex')).toBeVisible();
    await expect(mathEl.locator('.katex-error')).toHaveCount(0);

    // Switch to Edit mode and simulate multi-block selection replacement during active IME composition
    await driver.setEditorModeUi('Edit');
    await driver.drainIntents();

    const prose = page.locator('.ProseMirror');
    await prose.click();
    await page.evaluate(() => {
      const pm = document.querySelector('.ProseMirror') as HTMLElement;
      pm.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' }));
      const p1 = pm.querySelector('[data-block-id="blk_vi_1"] p');
      const p2 = pm.querySelector('[data-block-id="blk_vi_2"] p');
      if (p1?.firstChild) p1.firstChild.textContent = 'Đường đi ngắn nhất';
      if (p2?.firstChild) p2.firstChild.textContent = 'Cây khung nhỏ nhất';
      pm.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '' }));
    });

    // Wait past 280ms edit debounce
    await page.waitForTimeout(450);

    const outbound = await driver.drainIntents();
    const editedIds = outbound
      .filter((m) => m.op === 'notebook.editBlock')
      .map((m) => m.payload.blockId)
      .sort();
    expect(editedIds).toEqual(['blk_vi_1', 'blk_vi_2']);
  });

  test('T5-04: Concurrent user edit vs native retraction resync converges cleanly to SQLite truth without phantom user_locked block', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'c_t5_04', title: 'Data Structures' });
    const lecture = makeLecture({
      id: 'lec_t5_04',
      courseId: course.id,
      title: 'Heaps',
      status: 'COMPLETED',
    });
    const bKeep = makeNoteBlock({
      id: 'blk_keep',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Min-heap root is the minimum element.',
      status: 'stable',
      revision: 1,
    });
    const bRetractTarget = makeNoteBlock({
      id: 'blk_retract_race',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Heapify runs in O(n^2) time.',
      status: 'draft',
      revision: 1,
    });
    const bReplacement = makeNoteBlock({
      id: 'blk_replaced_truth',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Build-heap runs in O(n) time.',
      status: 'stable',
      revision: 2,
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [bKeep, bRetractTarget],
        revision: 1,
      }),
    ]);

    // User enters Edit mode and edits blk_retract_race (optimistically locking it locally)
    await driver.setEditorModeUi('Edit');
    await driver.drainIntents();

    const targetP = page.locator('[data-block-id="blk_retract_race"] p');
    await targetP.click();
    await page.keyboard.type(' (local edit)');
    await page.waitForTimeout(400);

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.blockId).toBe('blk_retract_race');

    // Native host detects blk_retract_race was already retracted in SQLite and emits a notebook reset resync
    await driver.setEditorModeUi('Read');
    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: [bKeep, bReplacement],
          revision: 2,
        },
        { generation: 2 },
      ),
    );

    await expect(page.locator('[data-block-id="blk_retract_race"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="blk_replaced_truth"]')).toBeVisible();
    await expect(page.locator('.ProseMirror')).toContainText('Build-heap runs in O(n) time.');
    await expect(page.locator('.ProseMirror')).not.toContainText('(local edit)');
  });
});
