import { expect, test, type Page } from '@playwright/test';
import {
  makeCaptionTelemetry,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
  type CalloutKind,
  type NoteBlock,
} from '../fixtures/bridge/sample-envelopes';
import {
  APPROVED_CONTROL_TEXT,
  TABLET_VIEWPORTS,
} from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertViewportLayout,
  assertZeroLayoutAnimations,
  assertZeroScrollJump,
} from '../helpers/ui-audit';

async function resolveScrollSelector(page: Page): Promise<string> {
  return await page.evaluate(() => {
    const candidates = [
      '.vn-canvas-scroll',
      '[data-testid="canvas-scroll"]',
      '[data-scroll-container]',
      'main',
      '.ProseMirror',
    ];
    for (const sel of candidates) {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (el && el.scrollHeight - el.clientHeight >= 40) {
        return sel;
      }
    }
    return '.vn-canvas-scroll';
  });
}

function makeScrollableBlocks(lectureId: string, count: number): NoteBlock[] {
  return Array.from({ length: count }, (_, idx) => {
    const id = `blk_scroll_${String(idx + 1).padStart(2, '0')}`;
    const sortKey = `a${String(idx).padStart(3, '0')}`;
    return makeNoteBlock({
      id,
      lectureId,
      sortKey,
      type: idx % 7 === 0 ? 'h2' : 'paragraph',
      contentMd:
        idx % 7 === 0
          ? `Section ${idx + 1}: Balanced Trees`
          : `Paragraph ${idx + 1}: Red-black trees maintain logarithmic height across arbitrary insertion sequences in large datasets.`,
      audioStartMs: (idx + 1) * 5_000,
      audioEndMs: (idx + 1) * 5_000 + 4_000,
      status: 'stable',
      revision: 1,
    });
  });
}

test.describe('Tier 1 — F8..F11 Living Canvas, 120Hz Diff Engine, Scroll/Edit & Transcript Strip', () => {
  // ── F8: TipTap / ProseMirror Block Schema (6 tests) ────────────────────────

  test('F8: renders h1-h3, paragraph, bullet, numbered, divider blocks with inline bold, italic, code, and link', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 60_000 });
    const blocks: NoteBlock[] = [
      makeNoteBlock({ id: 'blk_h1', lectureId: lecture.id, sortKey: 'a0', type: 'h1', contentMd: 'Standard Template Library', status: 'stable' }),
      makeNoteBlock({ id: 'blk_h2', lectureId: lecture.id, sortKey: 'a1', type: 'h2', contentMd: 'Sequence Containers', status: 'stable' }),
      makeNoteBlock({ id: 'blk_h3', lectureId: lecture.id, sortKey: 'a2', type: 'h3', contentMd: 'Dynamic Arrays', status: 'stable' }),
      makeNoteBlock({
        id: 'blk_p',
        lectureId: lecture.id,
        sortKey: 'a3',
        type: 'paragraph',
        contentMd: 'Use **contiguous** *memory* via `vec.push_back()` as documented in [STL Docs](https://en.cppreference.com).',
        status: 'stable',
      }),
      makeNoteBlock({ id: 'blk_b', lectureId: lecture.id, sortKey: 'a4', type: 'bullet', contentMd: 'Amortized constant append', status: 'stable' }),
      makeNoteBlock({ id: 'blk_n', lectureId: lecture.id, sortKey: 'a5', type: 'numbered', contentMd: 'Check capacity before reallocation', status: 'stable' }),
      makeNoteBlock({ id: 'blk_d', lectureId: lecture.id, sortKey: 'a6', type: 'divider', contentMd: '---', status: 'stable' }),
    ];

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
        revision: 1,
      }),
    ]);

    const expectedTagMap: Record<string, string> = {
      h1: 'h1',
      h2: 'h2',
      h3: 'h3',
      paragraph: 'p',
      bullet: 'ul',
      numbered: 'ol',
      divider: 'hr',
    };
    const editor = page.locator('.ProseMirror');
    for (const blk of blocks) {
      const loc = editor.locator(`[data-block-id="${blk.id}"]`);
      await expect(loc).toBeVisible();
      const semanticTag = expectedTagMap[blk.type];
      if (semanticTag) {
        await expect(loc.locator(semanticTag).first()).toBeVisible();
      }
    }

    const pBlock = editor.locator('[data-block-id="blk_p"]');
    await expect(pBlock.locator('strong')).toContainText('contiguous');
    await expect(pBlock.locator('em')).toContainText('memory');
    await expect(pBlock.locator('code')).toContainText('vec.push_back()');
    await expect(pBlock.locator('a[href="https://en.cppreference.com"]')).toContainText('STL Docs');

    await assertPageZeroEmojis(page);
  });

  test('F8: renders all 4 callout kinds with plain-language labels and zero jargon/emojis', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 40_000 });
    const callouts: Array<{ kind: CalloutKind; expectedLabel: string; text: string }> = [
      { kind: 'definition', expectedLabel: 'Definition', text: 'An invariant holds before and after every step.' },
      { kind: 'warning', expectedLabel: 'Important', text: 'Iterator invalidation occurs on reallocation.' },
      { kind: 'exam_tip', expectedLabel: 'Exam Tip', text: 'Expect a complexity proof on midterm.' },
      { kind: 'note', expectedLabel: 'Note', text: 'Review chapter 4 exercises.' },
    ];

    const blocks = callouts.map((c, idx) =>
      makeNoteBlock({
        id: `blk_call_${idx + 1}`,
        lectureId: lecture.id,
        sortKey: `a${idx}`,
        type: 'callout',
        calloutKind: c.kind,
        contentMd: c.text,
        status: 'stable',
      }),
    );

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
      }),
    ]);

    for (const [idx, c] of callouts.entries()) {
      const blk = page.locator(`.ProseMirror [data-block-id="blk_call_${idx + 1}"]`);
      await expect(blk).toBeVisible();
      await expect(blk.locator('[data-callout-label], .vn-callout > div:first-child').first()).toHaveText(c.expectedLabel);
      await expect(blk).toContainText(c.text);
    }

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F8: renders Shiki code blocks with language badge, persistent Copy button, and Light/Dark re-theming', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    const blocks = [
      makeNoteBlock({
        id: 'blk_cpp',
        lectureId: lecture.id,
        sortKey: 'a0',
        type: 'code',
        codeLang: 'cpp',
        contentMd: 'std::vector<int> nums = {1, 2, 3};\nnums.push_back(4);',
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_py',
        lectureId: lecture.id,
        sortKey: 'a1',
        type: 'code',
        codeLang: 'python',
        contentMd: 'def mid(lo: int, hi: int) -> int:\n    return lo + (hi - lo) // 2',
        status: 'stable',
      }),
    ];

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
      }),
    ]);

    const cppHeader = page.locator('.ProseMirror [data-block-id="blk_cpp"] .vn-code-header, .ProseMirror [data-block-id="blk_cpp"] [data-code-header]').first();
    await expect(cppHeader).toBeVisible();
    await expect(cppHeader).toContainText(/c\+\+|cpp/i);

    const copyBtn = page
      .locator('.ProseMirror [data-block-id="blk_cpp"]')
      .getByRole('button', { name: /Copy code/i });
    await expect(copyBtn).toBeVisible();

    const copyMetrics = await copyBtn.evaluate((el) => {
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        opacity: Number.parseFloat(style.opacity),
        width: rect.width,
        height: rect.height,
      };
    });
    expect(copyMetrics.opacity).toBeGreaterThan(0.5);
    expect(copyMetrics.width).toBeGreaterThanOrEqual(43.5);
    expect(copyMetrics.height).toBeGreaterThanOrEqual(43.5);

    await copyBtn.click();
    await expect(
      page.locator('.ProseMirror [data-block-id="blk_cpp"]').getByText(/Copied/i),
    ).toBeVisible();

    await driver.setTheme('dark');
    expect(await driver.getTheme()).toBe('dark');
    await assertLightDarkContrast(page, { toggleThemes: false });
  });

  test('F8: renders balanced KaTeX inline/display math and safely holds unbalanced draft math as monospace', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blocks = [
      makeNoteBlock({
        id: 'blk_math_display',
        lectureId: lecture.id,
        sortKey: 'a0',
        type: 'math',
        contentMd: '$$T(n) = 2T(n/2) + \\Theta(n)$$',
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_math_inline',
        lectureId: lecture.id,
        sortKey: 'a1',
        type: 'paragraph',
        contentMd: 'Search complexity stays $O(\\log n)$ in sorted arrays.',
        status: 'stable',
      }),
      makeNoteBlock({
        id: 'blk_math_unbalanced',
        lectureId: lecture.id,
        sortKey: 'a2',
        type: 'math',
        contentMd: '$O(n \\log',
        status: 'draft',
      }),
    ];

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
      }),
    ]);

    const katexCount = await page.locator('.ProseMirror .katex').count();
    expect(katexCount).toBeGreaterThanOrEqual(2);
    await expect(page.locator('.ProseMirror .katex-error')).toHaveCount(0);
    await expect(page.locator('.ProseMirror [data-block-id="blk_math_unbalanced"]')).toContainText(
      'O(n',
    );
  });

  test('F8: renders audio_bookmark fallback card with plain-language copy and tappable timestamp', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const bookmark = makeNoteBlock({
      id: 'blk_bookmark',
      lectureId: lecture.id,
      sortKey: 'a0',
      type: 'audio_bookmark',
      contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
      audioStartMs: 862_000,
      audioEndMs: 870_000,
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [bookmark],
      }),
    ]);

    const card = page.locator('.ProseMirror [data-block-id="blk_bookmark"]');
    await expect(card).toBeVisible();
    await expect(card).toContainText(APPROVED_CONTROL_TEXT.missedAudioCard);
    await expect(page.getByRole('button', { name: /14:22/ }).first()).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F8: applies insert afterBlockId and update notebook deltas in order without duplicating blocks', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blk1 = makeNoteBlock({
      id: 'blk_1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'First block initial text.',
      status: 'draft',
    });
    const blk3 = makeNoteBlock({
      id: 'blk_3',
      lectureId: lecture.id,
      sortKey: 'a2',
      contentMd: 'Third block text.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk1, blk3],
        revision: 1,
      }),
    ]);

    const blk2 = makeNoteBlock({
      id: 'blk_2',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Inserted middle block.',
      status: 'draft',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          { type: 'insert', block: blk2, afterBlockId: 'blk_1' },
          {
            type: 'update',
            block: { ...blk1, contentMd: 'First block updated text.', status: 'stable', revision: 2 },
          },
        ],
      }),
    );

    const ids = await page.locator('.ProseMirror [data-block-id]').evaluateAll((els) =>
      els.map((el) => el.getAttribute('data-block-id')),
    );
    expect(ids).toEqual(['blk_1', 'blk_2', 'blk_3']);
    await expect(page.locator('.ProseMirror [data-block-id="blk_1"]')).toContainText(
      'First block updated text.',
    );
  });

  // ── F9: 120Hz GPU Animated Diff Engine (5 tests) ───────────────────────────

  test('F9: insert patch animates new block onto canvas using GPU compositor properties only', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blk1 = makeNoteBlock({
      id: 'blk_base',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Base lecture paragraph.',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk1],
        revision: 1,
      }),
    ]);

    const blkNew = makeNoteBlock({
      id: 'blk_new',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Newly arrived GPU-animated insight.',
      status: 'draft',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [{ type: 'insert', block: blkNew, afterBlockId: 'blk_base' }],
      }),
    );

    await expect(page.locator('.ProseMirror [data-block-id="blk_new"]')).toBeVisible();
    await assertZeroLayoutAnimations(page);
    await page.waitForTimeout(350);
    await assertZeroLayoutAnimations(page);
  });

  test('F9: retract patch removes obsolete block from active ProseMirror DOM with zero layout animations', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blkOld = makeNoteBlock({
      id: 'blk_old',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Obsolete claim to strike out.',
      status: 'draft',
    });
    const blkKeep = makeNoteBlock({
      id: 'blk_keep',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Accurate follow-up claim.',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blkOld, blkKeep],
        revision: 1,
      }),
    ]);

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'blk_old' }],
      }),
    );

    await assertZeroLayoutAnimations(page);
    await expect(page.locator('.ProseMirror [data-block-id="blk_old"]')).toHaveCount(0, {
      timeout: 5_000,
    });
    await expect(page.locator('.ProseMirror [data-block-id="blk_keep"]')).toBeVisible();
  });

  test('F9: replace patch swaps retracted draft for replacement block cleanly without layout transitions', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blkDraft = makeNoteBlock({
      id: 'blk_draft',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Rough complexity equals n squared.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blkDraft],
        revision: 1,
      }),
    ]);

    const blkMath = makeNoteBlock({
      id: 'blk_math',
      lectureId: lecture.id,
      sortKey: 'a0',
      type: 'math',
      contentMd: '$$O(n \\log n)$$',
      status: 'stable',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [{ type: 'replace', retractedBlockId: 'blk_draft', replacement: blkMath }],
      }),
    );

    await assertZeroLayoutAnimations(page);
    await expect(page.locator('.ProseMirror [data-block-id="blk_math"]')).toBeVisible({
      timeout: 5_000,
    });
    await expect(page.locator('.ProseMirror [data-block-id="blk_draft"]')).toHaveCount(0, {
      timeout: 5_000,
    });
  });

  test('F9: multi-line retract block completes strikethrough-to-collapse removal cleanly', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blkLong = makeNoteBlock({
      id: 'blk_long',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd:
        'This intentionally multi-line lecture explanation wraps across several visual lines in the 70ch notebook measure so sequential line-by-line strikethrough sweeps cleanly across every client rect before collapsing out of the document.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blkLong],
        revision: 1,
      }),
    ]);

    await expect(page.locator('.ProseMirror [data-block-id="blk_long"]')).toBeVisible();

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [{ type: 'retract', blockId: 'blk_long' }],
      }),
    );

    await assertZeroLayoutAnimations(page);
    await expect(page.locator('.ProseMirror [data-block-id="blk_long"]')).toHaveCount(0, {
      timeout: 2_500,
    });
  });

  test('F9: respects prefers-reduced-motion: reduce for insert and retract transitions', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blkRetracted = makeNoteBlock({
      id: 'blk_retracted',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Draft block removed under reduced motion.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blkRetracted],
        revision: 1,
      }),
    ]);

    const blkInserted = makeNoteBlock({
      id: 'blk_inserted',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Inserted block under reduced motion.',
      status: 'stable',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          { type: 'insert', block: blkInserted, afterBlockId: 'blk_retracted' },
          { type: 'retract', blockId: 'blk_retracted' },
        ],
      }),
    );

    await expect(page.locator('.ProseMirror [data-block-id="blk_inserted"]')).toBeVisible();
    await expect(page.locator('.ProseMirror [data-block-id="blk_retracted"]')).toHaveCount(0, {
      timeout: 600,
    });
    await assertZeroLayoutAnimations(page);
  });

  // ── F10: Zero-Jump Scroll & Live/Edit Split (6 tests) ──────────────────────

  test('F10: keeps editor non-editable in Read mode during live capture', async ({ page }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blk = makeNoteBlock({
      id: 'blk_read',
      lectureId: lecture.id,
      contentMd: 'Read-only live lecture paragraph.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk],
      }),
    ]);

    const readSegment = page
      .getByRole('tab', { name: APPROVED_CONTROL_TEXT.readMode })
      .or(page.getByRole('radio', { name: APPROVED_CONTROL_TEXT.readMode }))
      .first();
    if (await readSegment.isVisible().catch(() => false)) {
      const isReadSelected = await readSegment.evaluate(
        (el) =>
          el.getAttribute('aria-selected') === 'true' ||
          el.getAttribute('aria-checked') === 'true',
      );
      expect(isReadSelected).toBe(true);
    } else {
      // During live RECORDING, Edit mode toggle is hidden so the student stays safely in Read mode
      await expect(
        page
          .getByRole('tab', { name: APPROVED_CONTROL_TEXT.editMode })
          .or(page.getByRole('radio', { name: APPROVED_CONTROL_TEXT.editMode })),
      ).toHaveCount(0);
    }

    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'false');
    await page.locator('.ProseMirror [data-block-id="blk_read"]').click();
    await expect(editor).toHaveAttribute('contenteditable', 'false');
  });

  test('F10: preserves 0.0px scroll jump when scrolled up during live inserts and retracts', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blocks = makeScrollableBlocks(lecture.id, 35);

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
        revision: 1,
      }),
    ]);

    const scrollSelector = await resolveScrollSelector(page);
    await assertZeroScrollJump(page, scrollSelector, async () => {
      const inserts = Array.from({ length: 5 }, (_, idx) => ({
        type: 'insert' as const,
        block: makeNoteBlock({
          id: `blk_live_${idx + 1}`,
          lectureId: lecture.id,
          sortKey: `z${idx}`,
          contentMd: `Live appended block #${idx + 1} while student is reading earlier notes.`,
          status: 'draft',
          revision: 2,
        }),
      }));
      await driver.injectFrame(
        makeNotebookDelta({
          lectureId: lecture.id,
          revision: 2,
          mutations: [...inserts, { type: 'retract', blockId: 'blk_scroll_35' }],
        }),
      );
    });

    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive }),
    ).toBeVisible();
  });

  test('F10: clicking Jump to live scrolls to bottom edge and hides floating pill', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blocks = makeScrollableBlocks(lecture.id, 35);

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
        revision: 1,
      }),
    ]);

    const scrollSelector = await resolveScrollSelector(page);
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error(`Missing scroll container ${sel}`);
      el.scrollTop = 60;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'insert',
            block: makeNoteBlock({
              id: 'blk_bottom_edge',
              lectureId: lecture.id,
              sortKey: 'zz',
              contentMd: 'Newest live edge block.',
              status: 'draft',
              revision: 2,
            }),
          },
        ],
      }),
    );

    const jumpBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive });
    await expect(jumpBtn).toBeVisible();
    await driver.clickJumpToLiveUi();

    await expect(jumpBtn).toBeHidden();
    await expect
      .poll(
        async () =>
          await page.evaluate((sel) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return Number.POSITIVE_INFINITY;
            return el.scrollHeight - el.scrollTop - el.clientHeight;
          }, scrollSelector),
        { timeout: 3_000 },
      )
      .toBeLessThanOrEqual(24);
  });

  test('F10: switching SegmentedControl to Edit enables ProseMirror editing and emits notebook.editBlock', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 40_000 });
    const blk = makeNoteBlock({
      id: 'blk_001',
      lectureId: lecture.id,
      contentMd: 'Original paragraph text.',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk],
      }),
    ]);

    await driver.setEditorModeUi('Edit');
    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true');

    await driver.drainIntents();
    const blockLoc = editor.locator('[data-block-id="blk_001"]').first();
    await blockLoc.click();
    await page.keyboard.type(' Revised.');
    await page.locator('header').first().click();

    const outbound = await driver.waitForIntent('notebook.editBlock');
    expect(outbound.payload.lectureId).toBe(lecture.id);
    expect(outbound.payload.blockId).toBe('blk_001');
  });

  test('F10: math and code atom blocks edit inside dedicated popovers with live preview and syntax guard', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 55_000 });
    const mathBlk = makeNoteBlock({
      id: 'blk_m',
      lectureId: lecture.id,
      sortKey: 'a0',
      type: 'math',
      contentMd: '$$O(n^2)$$',
      status: 'stable',
    });
    const codeBlk = makeNoteBlock({
      id: 'blk_c',
      lectureId: lecture.id,
      sortKey: 'a1',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'int x = 1;',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [mathBlk, codeBlk],
      }),
    ]);

    await driver.setEditorModeUi('Edit');

    const mathEl = page.locator('.ProseMirror [data-block-id="blk_m"]').first();
    await expect(mathEl).toBeVisible();
    const mathEditBtn = mathEl.getByRole('button', { name: /Edit/i });
    if (await mathEditBtn.isVisible().catch(() => false)) {
      await mathEditBtn.click();
    } else {
      await mathEl.click();
    }

    const mathContainer = page
      .getByRole('dialog')
      .or(page.locator('[role="region"], [data-popover]').filter({ hasText: /Edit Math Formula/i }))
      .first();
    await expect(page.getByText(/Edit Math Formula/i).first()).toBeVisible();
    await expect(mathContainer.locator('.katex')).toBeVisible();

    const formulaInput = mathContainer.getByLabel(/^Formula$/i).first();
    await formulaInput.fill('\\frac{1}{');
    await expect(page.getByText(/Check formula syntax/i).first()).toBeVisible();

    await driver.drainIntents();
    await formulaInput.fill('O(n \\log n)');
    await page.getByRole('button', { name: /^Done$/i }).first().click();
    const mathEdit = await driver.waitForIntent('notebook.editBlock');
    expect(mathEdit.payload.blockId).toBe('blk_m');

    const codeEl = page.locator('.ProseMirror [data-block-id="blk_c"]').first();
    const codeEditBtn = codeEl.getByRole('button', { name: /Edit/i });
    if (await codeEditBtn.isVisible().catch(() => false)) {
      await codeEditBtn.click();
    } else {
      await codeEl.click();
    }

    await expect(page.getByText(/Edit Code/i).first()).toBeVisible();
    const codeInput = page.getByLabel(/^Code$/i).first();
    await expect(codeInput).toHaveAttribute('spellcheck', 'false');
    await assertCustomControlsOnly(page);

    await driver.drainIntents();
    await codeInput.fill('int y = 2;');
    await page.getByRole('button', { name: /^Done$/i }).first().click();
    const codeEdit = await driver.waitForIntent('notebook.editBlock');
    expect(codeEdit.payload.blockId).toBe('blk_c');
  });

  test('F10: guards Vietnamese Telex IME composition without character duplication and emits notebook.saveAnchor on scroll', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 70_000 });
    const blocks = makeScrollableBlocks(lecture.id, 25);
    const adjacentBlock = blocks[2];
    if (!adjacentBlock) {
      throw new Error('Expected blk_scroll_03 in makeScrollableBlocks');
    }

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks,
        revision: 1,
      }),
    ]);

    await driver.setEditorModeUi('Edit');
    const editor = page.locator('.ProseMirror');
    await expect(editor).toHaveAttribute('contenteditable', 'true');

    const firstPara = page.locator('.ProseMirror [data-block-id="blk_scroll_02"]').first();
    await firstPara.click();
    await page.keyboard.press('End');
    await driver.drainIntents();

    const cdp = await page.context().newCDPSession(page);
    try {
      for (const partial of [' d', ' dd', ' đ', ' đư', ' đươ', ' đườ']) {
        await cdp.send('Input.imeSetComposition', {
          text: partial,
          selectionStart: partial.length,
          selectionEnd: partial.length,
        });
      }

      // Inject an adjacent-block patch while view.composing is active to stress IME protection
      await driver.injectFrame(
        makeNotebookDelta({
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'update',
              block: {
                ...adjacentBlock,
                contentMd: 'Adjacent block updated during active IME composition.',
                revision: 2,
              },
            },
          ],
        }),
      );

      await page.waitForTimeout(250);
      const midOutbound = await driver.drainIntents();
      expect(
        midOutbound.some((m) => m.op === 'notebook.editBlock'),
        'notebook.editBlock must be deferred while view.composing is true',
      ).toBe(false);

      await cdp.send('Input.insertText', { text: ' đường đi' });
    } finally {
      await cdp.detach().catch(() => null);
    }

    const text = (await firstPara.innerText()).trim();
    expect(text).toContain('Paragraph 2:');
    expect(text).toContain('đường đi');
    expect(text.indexOf('đường đi')).toBeGreaterThan(text.indexOf('Paragraph 2:'));
    expect(text).not.toMatch(/đưđư|đđường|đươơng/);

    await expect(
      page.locator('.ProseMirror [data-block-id="blk_scroll_03"]').first(),
    ).toContainText('Adjacent block updated during active IME composition.');

    await editor.evaluate((el) => (el as HTMLElement).blur());
    const telexEditMsg = await driver.waitForIntent('notebook.editBlock');
    expect(telexEditMsg.payload.lectureId).toBe(lecture.id);
    expect(telexEditMsg.payload.blockId).toBe('blk_scroll_02');
    expect(telexEditMsg.payload.contentMd).toContain('đường đi');
    expect(telexEditMsg.payload.contentMd).not.toMatch(/đưđư|đđường|đươơng/);

    await driver.setEditorModeUi('Read');
    await driver.drainIntents();

    const scrollSelector = await resolveScrollSelector(page);
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement | null;
      if (!el) throw new Error(`Missing scroll container ${sel}`);
      el.scrollTop = Math.min(300, Math.max(40, Math.floor(el.scrollHeight / 3)));
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    const anchor = await driver.waitForIntent('notebook.saveAnchor');
    expect(anchor.payload.lectureId).toBe(lecture.id);
    expect(anchor.payload.blockId).toBeTruthy();
  });

  // ── F11: Bottom Live Transcript Strip (5 tests) ───────────────────────────

  test('F11: displays calm single-line Listening quietly... strip with FluidSoundVisualizer canvas during silent recording', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    ]);

    const strip = page
      .locator('[aria-label="Live audio text"], [data-testid="live-transcript-text"]')
      .first();
    await expect(strip).toBeVisible();
    await expect(strip).toContainText(APPROVED_CONTROL_TEXT.liveHearingIdle);
    await expect(
      page
        .locator('[aria-label="Live audio text"] canvas[data-testid="fluid-sound-visualizer"]')
        .first(),
    ).toBeVisible();

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F11: caption telemetry frame updates bottom strip in place without changing strip height', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    ]);

    const stripText = page.locator('[aria-label="Live audio text"] > span:last-child, [data-testid="live-transcript-text"]').first();
    await expect(stripText).toBeVisible();
    const boxBefore = await stripText.boundingBox();
    expect(boxBefore).not.toBeNull();

    const phrase = 'AVL tree rotations keep height O(log n).';
    await driver.injectFrame(makeCaptionTelemetry(lecture.id, phrase, { timestampMs: 14_000 }));
    await expect(stripText).toContainText(phrase);

    const boxAfter = await stripText.boundingBox();
    expect(boxAfter).not.toBeNull();
    expect(Math.abs((boxAfter?.height ?? 0) - (boxBefore?.height ?? 0))).toBeLessThanOrEqual(1);
  });

  test('F11: long caption telemetry text truncates on one line with zero overflow across all 3 tablet viewports', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    ]);

    const longPhrase =
      'When analyzing recursive divide-and-conquer algorithms such as merge sort and binary search over contiguous arrays, the Master Theorem directly bounds asymptotic runtime across every level of the recursion tree without expanding every branch manually.';
    await driver.injectFrame(makeCaptionTelemetry(lecture.id, longPhrase, { timestampMs: 21_000 }));

    const stripText = page.locator('[aria-label="Live audio text"] > span:last-child, [data-testid="live-transcript-text"]').first();
    await expect(stripText).toBeVisible();
    const css = await stripText.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        whiteSpace: style.whiteSpace,
        textOverflow: style.textOverflow,
        overflowX: style.overflowX,
      };
    });
    expect(css.whiteSpace).toBe('nowrap');
    expect(css.textOverflow).toBe('ellipsis');

    await assertViewportLayout(page, TABLET_VIEWPORTS);
  });

  test('F11: hides live hearing strip when lecture is completed or idle', async ({ page }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 65_000 });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    ]);

    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toHaveCount(0);
    await expect(page.locator('[aria-label="Live audio text"], [data-testid="live-transcript-text"]')).toHaveCount(0);
  });

  test('F11: shows non-blocking plain-language Microphone paused banner when capture isSilenced is true', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const blk = makeNoteBlock({
      id: 'blk_visible_under_banner',
      lectureId: lecture.id,
      contentMd: 'Notes remain fully readable while microphone is paused.',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING', isSilenced: false }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING', isSilenced: false }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk],
      }),
    ]);

    await driver.injectFrames([
      makeCaptureDelta({ lectureId: lecture.id, captureState: 'RECORDING', isSilenced: true }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'RECORDING', isSilenced: true }),
    ]);

    const banner = page
      .locator('[role="status"], [role="alert"]')
      .filter({ hasText: /Microphone paused/i })
      .first();
    await expect(banner).toBeVisible();
    await expect(page.locator('.ProseMirror [data-block-id="blk_visible_under_banner"]')).toBeVisible();

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });
});
