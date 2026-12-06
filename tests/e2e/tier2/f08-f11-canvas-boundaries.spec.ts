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
  makePlaybackReset,
  makePlaybackTelemetry,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertViewportLayout,
  assertZeroLayoutAnimations,
  assertZeroScrollJump,
} from '../helpers/ui-audit';
import { findScrollableSelector, hydrateActiveLecture } from './tier2-helpers';

test.describe('Tier 2 Boundaries: F8-F11 Living Canvas, 120Hz Diffs, Scroll/IME & Hearing Strip', () => {
  // ---------------------------------------------------------------------------
  // F8 — TipTap / ProseMirror Block Schema (KaTeX + Shiki + Callouts)
  // ---------------------------------------------------------------------------

  test('F8-T2-01: unclosed inline $ and block $$ KaTeX mid-stream renders graceful monospace fallback without broken red error', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'insert',
              block: makeNoteBlock({
                id: 'blk_math_unclosed',
                lectureId: lecture.id,
                type: 'math',
                contentMd: '$$\\frac{a+b',
                sortKey: 'a0',
                status: 'draft',
                revision: 2,
              }),
            },
            {
              type: 'insert',
              block: makeNoteBlock({
                id: 'blk_inline_unclosed',
                lectureId: lecture.id,
                type: 'paragraph',
                contentMd: 'Complexity is $O(n \\log',
                sortKey: 'a1',
                status: 'draft',
                revision: 2,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
    );

    await expect(page.locator('.ProseMirror')).toContainText('\\frac{a+b');
    await expect(page.locator('.ProseMirror')).toContainText('O(n \\log');
    await expect(page.locator('.ProseMirror .katex-error')).toHaveCount(0);

    const hasRedErrorColor = await page.evaluate(() => {
      for (const el of document.querySelectorAll('.ProseMirror *')) {
        const color = getComputedStyle(el).color;
        if (color === 'rgb(204, 0, 0)' || color === 'rgb(255, 0, 0)') {
          return true;
        }
      }
      return false;
    });
    expect(hasRedErrorColor).toBe(false);

    // Complete the math block -> valid KaTeX renders cleanly
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 3,
          mutations: [
            {
              type: 'update',
              block: makeNoteBlock({
                id: 'blk_math_unclosed',
                lectureId: lecture.id,
                type: 'math',
                contentMd: '$$\\frac{a+b}{c}$$',
                sortKey: 'a0',
                status: 'stable',
                revision: 3,
              }),
            },
          ],
        },
        { revision: 3 },
      ),
    );

    await expect(page.locator('.ProseMirror .katex')).toHaveCount(1);
    await expect(page.locator('.ProseMirror .katex-error')).toHaveCount(0);
  });

  test('F8-T2-02: unknown Shiki code language and null codeLang fall back cleanly with Copy button intact', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_code_unknown',
          type: 'code',
          codeLang: 'brainfuck_v9',
          contentMd: 'int x = 1;',
          sortKey: 'a0',
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_code_null',
          type: 'code',
          codeLang: null,
          contentMd: 'echo ok',
          sortKey: 'a1',
          status: 'stable',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror pre code')).toHaveCount(2);
    await expect(page.locator('.ProseMirror')).toContainText('int x = 1;');
    await expect(page.locator('.ProseMirror')).toContainText('echo ok');
    await expect(page.locator('.vn-code-header, [data-code-header]')).toHaveCount(2);

    const copyBtn = page.getByRole('button', { name: /Copy code/i }).first();
    await expect(copyBtn).toBeVisible();
    const box = await copyBtn.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThanOrEqual(43.5);
    expect(box?.height ?? 0).toBeGreaterThanOrEqual(43.5);
    await copyBtn.click();

    expect(pageErrors).toEqual([]);
  });

  test('F8-T2-03: empty contentMd, divider, and audio_bookmark edge blocks render cleanly without editor crash', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_empty_p',
          type: 'paragraph',
          contentMd: '',
          sortKey: 'a0',
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_div',
          type: 'divider',
          contentMd: '',
          sortKey: 'a1',
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_bm',
          type: 'audio_bookmark',
          contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
          audioStartMs: 862_000,
          audioEndMs: 870_000,
          sortKey: 'a2',
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_h3',
          type: 'h3',
          contentMd: '### Edge Heading',
          sortKey: 'a3',
          status: 'stable',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror hr')).toHaveCount(1);
    await expect(page.getByText(APPROVED_CONTROL_TEXT.missedAudioCard)).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Play audio from 14:22/i }).first(),
    ).toBeVisible();
    await expect(page.locator('.ProseMirror')).toContainText('Edge Heading');
    expect(pageErrors).toEqual([]);
  });

  test('F8-T2-04: Math editor popover stays within viewport bounds and shows "Check formula syntax" on invalid TeX', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_math_edit',
          type: 'math',
          contentMd: '$$O(n \\log n)$$',
          status: 'stable',
        }),
      ],
    });

    await driver.setEditorModeUi('Edit');
    await expect(page.locator('.ProseMirror .katex')).toBeVisible();
    await page.locator('.ProseMirror .katex').first().click();

    const popover = page
      .getByRole('dialog')
      .filter({ hasText: /Edit Math Formula|Math Formula/i })
      .first();
    await expect(popover).toBeVisible();

    const box = await popover.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(1244);
    expect(box!.y + box!.height).toBeLessThanOrEqual(780);

    const formulaInput = popover.getByLabel(/Formula/i);
    await formulaInput.fill('\\frac{a');

    await expect(popover.getByText(/Check formula syntax/i)).toBeVisible();
    await assertPageZeroJargon(page);

    const doneBtn = popover.getByRole('button', { name: /^Done$/i });
    await driver.drainIntents();
    if (await doneBtn.isDisabled()) {
      await expect(doneBtn).toBeDisabled();
    } else {
      await doneBtn.click();
      await page.waitForTimeout(100);
      await expect(popover).toBeVisible();
      await expect(popover.getByText(/Check formula syntax/i)).toBeVisible();
    }
    const afterDone = await driver.drainIntents();
    expect(afterDone.some((m) => m.op === 'notebook.editBlock')).toBe(false);

    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();
    await expect(page.locator('.ProseMirror .katex')).toBeVisible();
    const preservedLatex = await page.evaluate(() => {
      const pm = document.querySelector('.ProseMirror');
      const mathEl = pm?.querySelector('[data-latex]');
      return `${mathEl?.getAttribute('data-latex') ?? ''}\n${pm?.textContent ?? ''}`;
    });
    expect(preservedLatex).toContain('O(n \\log n)');
    expect(preservedLatex).not.toContain('\\frac{a');
  });

  test('F8-T2-05: Code editor popover uses custom Language select, disables spellcheck/autocorrect, and emits UserEditBlock on Done', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_code_edit',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'int a = 0;',
          status: 'stable',
        }),
      ],
    });

    await driver.setEditorModeUi('Edit');
    const editCodeBtn = page.getByRole('button', { name: /^Edit(?:\s+code\s+block)?$/i }).last();
    if (await editCodeBtn.isVisible().catch(() => false)) {
      await editCodeBtn.click();
    } else {
      await page.locator('.ProseMirror pre code').first().click();
    }

    const popover = page
      .getByRole('dialog')
      .filter({ hasText: /Edit Code|Language/i })
      .first();
    await expect(popover).toBeVisible();
    await assertCustomControlsOnly(page);

    const codeArea = popover.getByLabel(/^Code$/i);
    await expect(codeArea).toHaveAttribute('spellcheck', 'false');
    await expect(codeArea).toHaveAttribute('autocorrect', 'off');

    const langTrigger = popover.getByRole('combobox', { name: /Language/i }).first();
    await langTrigger.click();
    const listbox = page.getByRole('listbox');
    await expect(listbox).toBeVisible();
    await listbox.getByRole('option', { name: /Python/i }).click();

    await codeArea.fill('x = 42');
    await driver.drainIntents();
    await popover.getByRole('button', { name: /^Done$/i }).click();

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.blockId).toBe('blk_code_edit');
    expect(editMsg.payload.codeLang).toBe('python');
    expect(editMsg.payload.contentMd).toBe('x = 42');
  });

  test('F8-T2-06: mixed Vietnamese diacritics, inline math/code/links, and all 4 callout kinds preserve integrity', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({ id: 'b1', type: 'h1', contentMd: '# Giải thuật Tìm kiếm', sortKey: 'a0' }),
        makeNoteBlock({ id: 'b2', type: 'h2', contentMd: '## Phân tích độ phức tạp', sortKey: 'a1' }),
        makeNoteBlock({ id: 'b3', type: 'bullet', contentMd: '- Mảng đã sắp xếp', sortKey: 'a2' }),
        makeNoteBlock({ id: 'b4', type: 'numbered', contentMd: '1. Kiểm tra phần tử giữa', sortKey: 'a3' }),
        makeNoteBlock({
          id: 'b5',
          type: 'paragraph',
          contentMd:
            '**Thuật toán** *đệ quy* `std::sort` [spec](https://example.com) $O(n \\log n)$',
          sortKey: 'a4',
        }),
        makeNoteBlock({
          id: 'b6',
          type: 'callout',
          calloutKind: 'definition',
          contentMd: 'Binary search requires monotonic order.',
          sortKey: 'a5',
        }),
        makeNoteBlock({
          id: 'b7',
          type: 'callout',
          calloutKind: 'warning',
          contentMd: 'Watch for mid = low + (high - low) / 2 overflow.',
          sortKey: 'a6',
        }),
        makeNoteBlock({
          id: 'b8',
          type: 'callout',
          calloutKind: 'exam_tip',
          contentMd: 'Remember loop invariant high >= low.',
          sortKey: 'a7',
        }),
        makeNoteBlock({
          id: 'b9',
          type: 'callout',
          calloutKind: 'note',
          contentMd: 'Iterative form uses O(1) extra space.',
          sortKey: 'a8',
        }),
      ],
    });

    const pm = page.locator('.ProseMirror');
    await expect(pm).toContainText('Thuật toán');
    await expect(pm).toContainText('đệ quy');
    await expect(pm.locator('strong')).toContainText('Thuật toán');
    await expect(pm.locator('em')).toContainText('đệ quy');
    await expect(pm.locator('code')).toContainText('std::sort');
    await expect(pm.locator('a[href="https://example.com"]')).toBeVisible();
    await expect(pm.locator('.katex')).toHaveCount(1);

    for (const label of ['Definition', 'Important', 'Exam Tip', 'Note']) {
      await expect(
        page.locator('[data-callout-label], .vn-callout > div:first-child').filter({ hasText: label }).first(),
      ).toBeVisible();
    }

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  // ---------------------------------------------------------------------------
  // F9 — 120Hz GPU Animated Diff Engine & Reduced Motion (UX-8)
  // ---------------------------------------------------------------------------

  test('F9-T2-07 [UX-8]: prefers-reduced-motion clamps transitions to <=100ms opacity-only with zero transform or sweep animations', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({ id: 'blk_rm_1', sortKey: 'a0', contentMd: 'Block one' }),
        makeNoteBlock({ id: 'blk_rm_2', sortKey: 'a1', contentMd: 'Block two retracted' }),
        makeNoteBlock({ id: 'blk_rm_3', sortKey: 'a2', contentMd: 'Block three' }),
      ],
    });

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            { type: 'retract', blockId: 'blk_rm_2', reason: 'correction' },
            {
              type: 'insert',
              afterBlockId: 'blk_rm_1',
              block: makeNoteBlock({
                id: 'blk_rm_new',
                lectureId: lecture.id,
                sortKey: 'a0V',
                contentMd: 'Reduced motion replacement',
                revision: 2,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
    );

    const motionAudit = await page.evaluate(() => {
      const violations: string[] = [];
      for (const anim of document.getAnimations()) {
        const effect = anim.effect as KeyframeEffect | null;
        const timing = effect?.getComputedTiming();
        const dur = typeof timing?.duration === 'number' ? timing.duration : 0;
        if (dur > 105) {
          violations.push(`Animation duration ${dur}ms > 100ms under reduced motion`);
        }
        if (effect && typeof effect.getKeyframes === 'function') {
          for (const kf of effect.getKeyframes()) {
            if ('transform' in kf && kf.transform !== undefined && kf.transform !== 'none') {
              violations.push(`Transform keyframe active under reduced motion: ${String(kf.transform)}`);
            }
          }
        }
      }
      for (const el of document.querySelectorAll('.ProseMirror *')) {
        const st = getComputedStyle(el);
        const transDur = Number.parseFloat(st.transitionDuration) || 0;
        const animDur = Number.parseFloat(st.animationDuration) || 0;
        if (transDur > 0.105) {
          violations.push(`transitionDuration ${transDur}s > 0.1s`);
        }
        if (animDur > 0.105) {
          violations.push(`animationDuration ${animDur}s > 0.1s`);
        }
      }
      return violations;
    });

    expect(motionAudit).toEqual([]);
    await page.waitForTimeout(200);
    await expect(page.locator('.ProseMirror')).not.toContainText('Block two retracted');
    await expect(page.locator('.ProseMirror')).toContainText('Reduced motion replacement');
  });

  test('F9-T2-08 [UX-8]: 120Hz insert, update, and retract animations use GPU compositor properties only (zero layout-property transitions)', async ({
    page,
  }) => {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: Array.from({ length: 6 }, (_, i) =>
        makeNoteBlock({
          id: `blk_gpu_${i + 1}`,
          sortKey: `a${i}`,
          contentMd: `GPU paragraph ${i + 1}`,
        }),
      ),
    });

    await expect(page.locator('.ProseMirror')).toContainText('GPU paragraph 4');

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'blk_gpu_2',
              block: makeNoteBlock({
                id: 'blk_gpu_new',
                lectureId: lecture.id,
                sortKey: 'a1V',
                contentMd: 'Inserted mid-lecture note',
                revision: 2,
              }),
            },
            {
              type: 'update',
              block: makeNoteBlock({
                id: 'blk_gpu_3',
                lectureId: lecture.id,
                sortKey: 'a2',
                contentMd: 'Updated GPU paragraph 3',
                revision: 2,
              }),
            },
            {
              type: 'retract',
              blockId: 'blk_gpu_4',
              reason: 'superseded',
            },
          ],
        },
        { revision: 2 },
      ),
    );

    await assertZeroLayoutAnimations(page);
    await page.waitForTimeout(150);
    await assertZeroLayoutAnimations(page);
    await page.waitForTimeout(300);
    await assertZeroLayoutAnimations(page);
  });

  test('F9-T2-09: retract delta executes strikethrough phase before removing retracted block from active ProseMirror DOM', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({ id: 'blk_ret_1', sortKey: 'a0', contentMd: 'Keep first block.' }),
        makeNoteBlock({
          id: 'blk_ret_2',
          sortKey: 'a1',
          contentMd: 'Time complexity is O(n^2).',
        }),
        makeNoteBlock({ id: 'blk_ret_3', sortKey: 'a2', contentMd: 'Keep third block.' }),
      ],
    });

    await expect(page.locator('.ProseMirror')).toContainText('Time complexity is O(n^2).');

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'retract',
              blockId: 'blk_ret_2',
              reason: 'correction',
            },
          ],
        },
        { revision: 2 },
      ),
    );

    // During strikethrough/hold window (~250ms), the block remains visible briefly before vanishing
    await page.waitForTimeout(250);
    await expect(page.locator('.ProseMirror')).toContainText('Time complexity is O(n^2).');

    // After full 3-phase choreography (350ms + 400ms + 250ms), retracted block is removed
    await page.waitForTimeout(1_200);
    await expect(page.locator('.ProseMirror')).not.toContainText('Time complexity is O(n^2).');
    await expect(page.locator('.ProseMirror')).toContainText('Keep first block.');
    await expect(page.locator('.ProseMirror')).toContainText('Keep third block.');
  });

  test('F9-T2-10: replace delta transitions retracted draft to structured replacement without duplicate blocks or stuck opacity', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_rep_1',
          sortKey: 'a0',
          contentMd: 'Sort runs in linear time',
          status: 'draft',
        }),
      ],
    });

    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'blk_rep_1',
              reason: 'clarified',
              replacement: makeNoteBlock({
                id: 'blk_rep_2',
                lectureId: lecture.id,
                sortKey: 'a0',
                type: 'callout',
                calloutKind: 'definition',
                contentMd: 'Comparison sort lower bound is $\\Omega(n \\log n)$.',
                status: 'stable',
                revision: 2,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
    );

    await page.waitForTimeout(1_400);
    const pm = page.locator('.ProseMirror');
    await expect(pm).not.toContainText('Sort runs in linear time');
    await expect(pm.getByText(/Comparison sort lower bound/)).toHaveCount(1);

    const settledOpacity = await pm
      .getByText(/Comparison sort lower bound/)
      .first()
      .evaluate((el) => {
        let curr: HTMLElement | null = el as HTMLElement;
        while (curr && !curr.classList.contains('ProseMirror')) {
          if (Number.parseFloat(getComputedStyle(curr).opacity) < 0.99) {
            return getComputedStyle(curr).opacity;
          }
          curr = curr.parentElement;
        }
        return '1';
      });
    expect(settledOpacity).toBe('1');
  });

  test('F9-T2-11: rapid back-to-back ApplyPatchOps revisions settle cleanly without stuck opacity or transform state', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [makeNoteBlock({ id: 'blk_burst_1', sortKey: 'a0', contentMd: 'Burst base block' })],
    });

    const patches = [
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'insert',
              block: makeNoteBlock({
                id: 'blk_burst_2',
                lectureId: lecture.id,
                sortKey: 'a1',
                contentMd: 'Burst transient draft',
                revision: 2,
              }),
            },
          ],
        },
        { revision: 2 },
      ),
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 3,
          mutations: [
            {
              type: 'update',
              block: makeNoteBlock({
                id: 'blk_burst_1',
                lectureId: lecture.id,
                sortKey: 'a0',
                contentMd: 'Burst base updated',
                revision: 3,
              }),
            },
          ],
        },
        { revision: 3 },
      ),
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 4,
          mutations: [{ type: 'retract', blockId: 'blk_burst_2' }],
        },
        { revision: 4 },
      ),
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 5,
          mutations: [
            {
              type: 'insert',
              block: makeNoteBlock({
                id: 'blk_burst_4',
                lectureId: lecture.id,
                sortKey: 'a2',
                contentMd: 'Burst settled block four',
                revision: 5,
              }),
            },
          ],
        },
        { revision: 5 },
      ),
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 6,
          mutations: [
            {
              type: 'insert',
              block: makeNoteBlock({
                id: 'blk_burst_5',
                lectureId: lecture.id,
                sortKey: 'a3',
                contentMd: 'Burst settled block five',
                revision: 6,
              }),
            },
          ],
        },
        { revision: 6 },
      ),
    ];

    for (const p of patches) {
      await driver.injectFrame(p);
      await page.waitForTimeout(40);
    }

    await page.waitForTimeout(1_600);

    const pm = page.locator('.ProseMirror');
    await expect(pm).toContainText('Burst settled block four');
    await expect(pm).toContainText('Burst settled block five');
    await expect(pm).not.toContainText('Burst transient draft');

    const settledStyle = await pm.getByText('Burst settled block five').evaluate((el) => {
      const target = (el.closest('.ProseMirror > *') ?? el) as HTMLElement;
      const st = getComputedStyle(target);
      return { opacity: st.opacity, transform: st.transform };
    });
    expect(settledStyle.opacity).toBe('1');
    expect(settledStyle.transform === 'none' || settledStyle.transform === 'matrix(1, 0, 0, 1, 0, 0)').toBe(
      true,
    );
    expect(pageErrors).toEqual([]);
  });

  // ---------------------------------------------------------------------------
  // F10 — Zero-Jump Scroll & Live/Edit Split (UX-7, UX-9)
  // ---------------------------------------------------------------------------

  test('F10-T2-12 [UX-7]: scrolled-up Read mode maintains 0.0px scrollTop delta during mid-document insert and retract mutations', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const blocks = Array.from({ length: 28 }, (_, i) =>
      makeNoteBlock({
        id: `blk_${String(i + 1).padStart(3, '0')}`,
        sortKey: `a${String(i).padStart(3, '0')}`,
        contentMd: `Scroll stability paragraph ${i + 1}: balanced trees maintain logarithmic height across insertions and deletions.`,
        status: 'stable',
      }),
    );

    const { lecture } = await hydrateActiveLecture(driver, { blocks });
    await expect(page.locator('.ProseMirror')).toContainText('Scroll stability paragraph 28');

    const scrollSelector = await findScrollableSelector(page);
    await assertZeroScrollJump(page, scrollSelector, async () => {
      await driver.injectFrame(
        makeNotebookDelta(
          {
            lectureId: lecture.id,
            revision: 2,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'blk_005',
                block: makeNoteBlock({
                  id: 'blk_mid_a',
                  lectureId: lecture.id,
                  sortKey: 'a004V',
                  contentMd: 'Mid-document insertion A above reading position.',
                  revision: 2,
                }),
              },
              {
                type: 'insert',
                afterBlockId: 'blk_005',
                block: makeNoteBlock({
                  id: 'blk_mid_b',
                  lectureId: lecture.id,
                  sortKey: 'a004W',
                  contentMd: 'Mid-document insertion B above reading position.',
                  revision: 2,
                }),
              },
              {
                type: 'insert',
                block: makeNoteBlock({
                  id: 'blk_tail_a',
                  lectureId: lecture.id,
                  sortKey: 'a029',
                  contentMd: 'Tail insertion A below viewport.',
                  revision: 2,
                }),
              },
              {
                type: 'insert',
                block: makeNoteBlock({
                  id: 'blk_tail_b',
                  lectureId: lecture.id,
                  sortKey: 'a030',
                  contentMd: 'Tail insertion B below viewport.',
                  revision: 2,
                }),
              },
              {
                type: 'retract',
                blockId: 'blk_025',
                reason: 'trimmed',
              },
            ],
          },
          { revision: 2 },
        ),
      );
    });
  });

  test('F10-T2-13 [UX-7]: Jump to live pill appears on scroll-up above bottom strip, scrolls to bottom on click, and hides at live edge', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const blocks = Array.from({ length: 28 }, (_, i) =>
      makeNoteBlock({
        id: `blk_j_${i + 1}`,
        sortKey: `a${String(i).padStart(3, '0')}`,
        contentMd: `Live scroll block ${i + 1}: amortized analysis of dynamic array doubling.`,
      }),
    );
    const { lecture } = await hydrateActiveLecture(driver, { blocks });
    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, 'Currently discussing amortized cost...', {
        timestampMs: 30_000,
      }),
    );

    const scrollSelector = await findScrollableSelector(page);

    // At bottom live edge: pill must be hidden
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      el.scrollTop = el.scrollHeight;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    const jumpBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.jumpToLive });
    await expect(jumpBtn).toBeHidden();

    // Scroll up: pill appears cleanly above bottom hearing strip and meets >=44x44px
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      el.scrollTop = 80;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    await expect(jumpBtn).toBeVisible();
    const jumpBox = await jumpBtn.boundingBox();
    expect(jumpBox?.width ?? 0).toBeGreaterThanOrEqual(43.5);
    expect(jumpBox?.height ?? 0).toBeGreaterThanOrEqual(43.5);

    const stripEl = page.getByText('Currently discussing amortized cost...').first();
    const stripBox = await stripEl.boundingBox();
    if (stripBox && jumpBox) {
      expect(jumpBox.y + jumpBox.height).toBeLessThanOrEqual(stripBox.y + 2);
    }

    await driver.clickJumpToLiveUi();
    await expect
      .poll(
        async () =>
          page.evaluate((sel) => {
            const el = document.querySelector(sel) as HTMLElement;
            return el.scrollHeight - el.clientHeight - el.scrollTop;
          }, scrollSelector),
        { timeout: 3_000 },
      )
      .toBeLessThanOrEqual(4);
    await expect(jumpBtn).toBeHidden();
  });

  test('F10-T2-14 [UX-9]: Read mode keeps canvas non-editable (contenteditable=false) against S Pen/palm taps while timestamps stay clickable', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_ro_1',
          contentMd: 'Read-only lecture theorem.',
          audioStartMs: 65_000,
          audioEndMs: 72_000,
          status: 'stable',
        }),
      ],
    });

    const pm = page.locator('.ProseMirror');
    await expect(pm).toHaveAttribute('contenteditable', 'false');

    await driver.drainIntents();
    await pm.getByText('Read-only lecture theorem.').click();
    await page.keyboard.type('abc');

    await expect(pm).toContainText('Read-only lecture theorem.');
    await expect(pm).not.toContainText('abc');
    const outbound = await driver.drainIntents();
    expect(outbound.some((m) => m.op === 'notebook.editBlock')).toBe(false);

    await driver.tapTimestampUi('01:05');
    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lecture.id);
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(64_000);
  });

  test('F10-T2-15 [UX-9]: Edit mode Vietnamese Telex composition (view.composing) prevents syllable duplication and premature edits', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_telex_1',
          contentMd: 'Ghi chú: ',
          status: 'stable',
        }),
      ],
    });

    await driver.setEditorModeUi('Edit');
    const pm = page.locator('.ProseMirror');
    await expect(pm).toHaveAttribute('contenteditable', 'true');
    await pm.getByText('Ghi chú:').first().click();
    await page.keyboard.press('End');
    await driver.drainIntents();

    const cdp = await page.context().newCDPSession(page);
    try {
      for (const partial of ['d', 'dd', 'đ', 'đư', 'đươ', 'đườ']) {
        await cdp.send('Input.imeSetComposition', {
          text: partial,
          selectionStart: partial.length,
          selectionEnd: partial.length,
        });
      }

      // No premature notebook.editBlock during active IME composition
      const midOutbound = await driver.drainIntents();
      expect(midOutbound.some((m) => m.op === 'notebook.editBlock')).toBe(false);

      await cdp.send('Input.insertText', { text: 'đường' });
    } finally {
      await cdp.detach().catch(() => null);
    }

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.contentMd).toContain('đường');
    expect(editMsg.payload.contentMd).not.toMatch(/đđường|đươơng/);

    const finalText = await pm.innerText();
    expect(finalText).toContain('đường');
    expect(finalText).not.toMatch(/đđường|đươơng/);
  });

  test('F10-T2-16: Read/Edit mode switching preserves scroll position and user-edited block persists across mode toggle', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const blocks = Array.from({ length: 25 }, (_, i) =>
      makeNoteBlock({
        id: `blk_mode_${i + 1}`,
        sortKey: `a${String(i).padStart(3, '0')}`,
        contentMd: `Mode toggle paragraph ${i + 1}: graph traversal preserves visited invariant.`,
        status: 'stable',
      }),
    );

    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 120_000 })],
      blocks,
    });

    const scrollSelector = await findScrollableSelector(page);
    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      el.scrollTop = 240;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    await driver.setEditorModeUi('Edit');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');

    const scrollAfterEditToggle = await page.evaluate(
      (sel) => (document.querySelector(sel) as HTMLElement).scrollTop,
      scrollSelector,
    );
    expect(Math.abs(scrollAfterEditToggle - 240)).toBeLessThanOrEqual(2);

    await page.locator('.ProseMirror').getByText('Mode toggle paragraph 4').first().click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Edited!');

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.contentMd).toContain('Edited!');

    await driver.setEditorModeUi('Read');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'false');
    await expect(page.locator('.ProseMirror')).toContainText('Edited!');
  });

  test('F10-T2-17: scrolling in Read mode debounces and emits SaveAnchor with visible blockId for renderer crash recovery', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const blocks = Array.from({ length: 28 }, (_, i) =>
      makeNoteBlock({
        id: `blk_${String(i + 1).padStart(3, '0')}`,
        sortKey: `a${String(i).padStart(3, '0')}`,
        contentMd: `Anchor block ${i + 1}: crash recovery restores reading anchor seamlessly.`,
        status: 'stable',
      }),
    );
    const { lecture } = await hydrateActiveLecture(driver, { blocks });
    await expect(page.locator('.ProseMirror')).toContainText('Anchor block 28');

    const scrollSelector = await findScrollableSelector(page);
    await driver.drainIntents();

    await page.evaluate((sel) => {
      const el = document.querySelector(sel) as HTMLElement;
      el.scrollTop = 300;
      el.dispatchEvent(new Event('scroll', { bubbles: true }));
    }, scrollSelector);

    const anchorMsg = await driver.waitForIntent('notebook.saveAnchor', 3_000);
    expect(anchorMsg.payload.lectureId).toBe(lecture.id);
    expect(anchorMsg.payload.blockId).toMatch(/^blk_\d{3}$/);
  });

  // ---------------------------------------------------------------------------
  // F11 — Bottom Live Hearing Strip Boundaries
  // ---------------------------------------------------------------------------

  test('F11-T2-18: Live Hearing Strip clamps ultra-long 250-char mixed Vi/En utterance to single line with ellipsis', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    const longUtterance =
      'Hôm nay chúng ta phân tích Red-Black Tree với các phép xoay trái xoay phải để giữ chiều cao cân bằng O(log n) ngay cả khi dữ liệu đầu vào có thứ tự tăng dần hoàn toàn trong thực tế hệ thống cơ sở dữ liệu phân tán quy mô lớn nhiều tầng bộ nhớ đệm.';
    expect(longUtterance.length).toBeGreaterThanOrEqual(220);

    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, longUtterance, {
        timestampMs: 25_000,
      }),
    );

    const stripText = page
      .locator('[data-testid="live-transcript-text"]')
      .or(page.getByText(/Hôm nay chúng ta phân tích/i))
      .first();
    await expect(stripText).toBeVisible();

    const metrics = await stripText.evaluate((el) => {
      const st = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return {
        whiteSpace: st.whiteSpace,
        textOverflow: st.textOverflow,
        overflowX: st.overflowX,
        height: rect.height,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      };
    });

    expect(metrics.whiteSpace).toBe('nowrap');
    expect(metrics.textOverflow).toBe('ellipsis');
    expect(metrics.overflowX).toBe('hidden');
    expect(metrics.height).toBeLessThanOrEqual(48);
    expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth);
  });

  test('F11-T2-19: Live Hearing Strip is hidden when captureState is IDLE or lecture is COMPLETED, and visible during RECORDING', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const completedLecture = makeLecture({
      id: 'lec_done',
      status: 'COMPLETED',
      durationMs: 120_000,
    });
    await hydrateActiveLecture(driver, {
      lectures: [completedLecture],
      activeLectureId: completedLecture.id,
      capture: {
        lectureId: completedLecture.id,
        captureState: 'IDLE',
      },
      captureTelemetry: {
        lectureId: completedLecture.id,
        captureState: 'IDLE',
      },
    });

    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeHidden();
    await expect(page.locator('[data-testid="live-transcript-text"]')).toBeHidden();

    // Switch to active RECORDING lecture
    const liveLecture = makeLecture({ id: 'lec_live', status: 'RECORDING' });
    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: liveLecture.id,
          captureState: 'RECORDING',
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: liveLecture.id,
        captureState: 'RECORDING',
        elapsedMs: 3_000,
      }),
      makeNotebookReset(
        {
          courses: [makeCourse()],
          activeCourseId: 'course_cs101',
          lectures: [liveLecture],
          activeLectureId: liveLecture.id,
          blocks: [],
          revision: 2,
        },
        { generation: 2 },
      ),
      makeCaptionTelemetry(liveLecture.id, 'Now recording live speech', {
        timestampMs: 3_000,
      }),
    ]);
    await expect(page.getByText('Now recording live speech')).toBeVisible();
  });

  test('F11-T2-20: Live Hearing Strip shows "Listening quietly..." when recording starts with empty or whitespace transcript', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, { blocks: [] });

    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeVisible();
    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyLectureListening)).toBeVisible();

    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, '   \t  ', {
        timestampMs: 5_000,
      }),
    );
    await expect(page.getByText(APPROVED_CONTROL_TEXT.liveHearingIdle)).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F11-T2-21: Live Hearing Strip never overlaps AudioPlayerBar or bottom safe-area across 1244x780 and 600x780 viewports', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'PAUSED', durationMs: 90_000 })],
      capture: { captureState: 'PAUSED' },
      captureTelemetry: { captureState: 'PAUSED', elapsedMs: 20_000 },
      blocks: [
        makeNoteBlock({
          id: 'blk_bar_1',
          contentMd: 'Timestamp block for bottom bar collision check.',
          audioStartMs: 12_000,
          audioEndMs: 18_000,
          status: 'stable',
        }),
      ],
    });

    await driver.drainIntents();
    await driver.tapTimestampUi('00:12');
    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lecture.id);
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(11_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 90_000,
        isPlaying: true,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 12_000,
        durationMs: 90_000,
        isPlaying: true,
      }),
    ]);

    await expect(page.getByRole('slider', { name: /Audio position/i })).toBeVisible();
    await expect(page.getByLabel('Live audio text')).toBeHidden();

    await assertViewportLayout(page, [
      { name: 'landscape', width: 1244, height: 780 },
      { name: 'splitScreen', width: 600, height: 780 },
    ]);

    for (const width of [1244, 600]) {
      await page.setViewportSize({ width, height: 780 });
      const playerBox = await page
        .getByRole('slider', { name: /Audio position/i })
        .boundingBox();
      expect(playerBox).not.toBeNull();
      expect(playerBox!.y + playerBox!.height).toBeLessThanOrEqual(780);
    }
  });

  test('F11-T2-22 [UX-1/UX-2]: Live Hearing Strip chrome, aria-label, and sound visualizer pass zero-jargon and zero-emoji DOM checks', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    // Even when spoken lecture content contains technical terms, chrome/aria-labels remain jargon-free
    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, 'Silero VAD chunk outbox explained in class', {
        timestampMs: 9_000,
      }),
    );
    await expect(page.getByText(/Silero VAD chunk outbox/i)).toBeVisible();

    await expect(
      page.locator('[aria-label*="Live audio" i] canvas[data-testid="fluid-sound-visualizer"]'),
    ).toBeVisible();
    await expect(page.locator('[data-testid="live-transcript-text"]')).toBeVisible();

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });
});
