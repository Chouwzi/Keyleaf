import { expect, test } from '@playwright/test';
import {
  makeAudioStatus,
  makeCourse,
  makeHydrateState,
  makeLecture,
  makeNoteBlock,
  makeApplyPatchOps,
} from '../fixtures/bridge/sample-envelopes';
import { BridgeDriver } from '../helpers/bridge-driver';
import { assertCustomControlsOnly } from '../helpers/ui-audit';
import { runGradleSerialized } from '../tier4/workload-helpers';

test.describe('Tier 3: Code Coalescing, KaTeX Math & Telex Guard (T3-07, T3-08)', () => {
  test('T3-07: Adjacent <15s code block merge renders Shiki block, opens Code popover, and copies code', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_07', title: 'Systems Programming' });
    const lecture = makeLecture({
      id: 'lec_t3_07',
      courseId: course.id,
      title: 'Lecture 3 — Vectors',
      status: 'COMPLETED',
      durationMs: 90_000,
    });
    const codeBlock = makeNoteBlock({
      id: 'blk_code_1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'std::vector<int> v;',
      audioStartMs: 10_000,
      audioEndMs: 14_000,
      status: 'draft',
    });

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [codeBlock],
        revision: 1,
      }),
    );

    await driver.injectEnvelope(
      makeApplyPatchOps(lecture.id, 2, [
        {
          type: 'update',
          block: {
            ...codeBlock,
            contentMd: 'std::vector<int> v;\nv.push_back(42);',
            audioEndMs: 18_000,
            status: 'stable',
            revision: 2,
          },
        },
      ]),
    );

    const codeHeader = page.locator('[data-code-header]').first();
    await expect(codeHeader).toBeVisible();
    await expect(codeHeader).toContainText(/C\+\+|cpp/i);
    await expect(page.locator('.ProseMirror pre code')).toHaveCount(1);
    await expect(page.locator('.ProseMirror pre code')).toContainText('v.push_back(42);');

    const copyBtn = codeHeader.getByRole('button', { name: /Copy/i });
    await expect(copyBtn).toBeVisible();
    const copyBox = await copyBtn.boundingBox();
    expect(copyBox).not.toBeNull();
    expect(copyBox!.width).toBeGreaterThanOrEqual(43.5);
    expect(copyBox!.height).toBeGreaterThanOrEqual(43.5);

    await copyBtn.click();
    await expect(codeHeader).toContainText('Copied');

    await driver.setEditorModeUi('Edit');
    const editCodeBtn = codeHeader.getByRole('button', { name: /Edit/i });
    await expect(editCodeBtn).toBeVisible();
    await editCodeBtn.click();

    const codeDialog = page.getByRole('dialog').filter({ hasText: /Edit Code/i }).first();
    await expect(codeDialog).toBeVisible();

    const langTrigger = codeDialog.locator('[aria-haspopup="listbox"]').first();
    await expect(langTrigger).toBeVisible();
    await langTrigger.click();
    await page.getByRole('option', { name: /Python/i }).click();

    const codeArea = codeDialog.getByLabel(/^Code$/i);
    await expect(codeArea).toHaveAttribute('spellcheck', 'false');
    await codeArea.fill('items = [1, 2, 3]\nitems.append(42)');

    await codeDialog.getByRole('button', { name: /^Done$/i }).click();
    await expect(codeDialog).toBeHidden();

    const editMsg = await driver.waitForOutbound('UserEditBlock');
    expect(editMsg.payload.type).toBe('code');
    expect(editMsg.payload.codeLang).toBe('python');
    expect(editMsg.payload.contentMd).toContain('items.append(42)');
    await assertCustomControlsOnly(page);

    const gradleRes = await runGradleSerialized(':ai-pipeline:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });

  test('T3-08: Unclosed KaTeX coalesces safely, Math popover shows live preview, and Telex composition is guarded', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_08', title: 'Algorithms' });
    const lecture = makeLecture({
      id: 'lec_t3_08',
      courseId: course.id,
      title: 'Lecture 4 — Recurrences',
      status: 'RECORDING',
    });
    const paraBlock = makeNoteBlock({
      id: 'blk_telex_p',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'paragraph',
      contentMd: 'Ghi chú: ',
      status: 'draft',
    });

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [paraBlock],
        revision: 1,
        audioStatus: makeAudioStatus({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          elapsedMs: 15_000,
        }),
      }),
    );

    const mathBlock = makeNoteBlock({
      id: 'blk_math_1',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'math',
      contentMd: '\\frac{a}{',
      status: 'draft',
    });

    await driver.injectEnvelope(
      makeApplyPatchOps(lecture.id, 2, [
        { type: 'insert', afterBlockId: paraBlock.id, block: mathBlock },
      ]),
    );

    await expect(page.locator('.ProseMirror .katex-error')).toHaveCount(0);
    await expect(page.locator('.ProseMirror')).toContainText('\\frac{a}{');

    await driver.injectEnvelope(
      makeApplyPatchOps(lecture.id, 3, [
        {
          type: 'update',
          block: {
            ...mathBlock,
            contentMd: 'O(n \\log n)',
            status: 'stable',
            revision: 2,
          },
        },
      ]),
    );

    await expect(page.locator('.ProseMirror .katex').first()).toBeVisible();

    await driver.endLectureUi(true);
    const stopMsg = await driver.waitForOutbound('StopLecture');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [{ ...lecture, status: 'COMPLETED', durationMs: 20_000 }],
        activeLectureId: lecture.id,
        blocks: [
          paraBlock,
          {
            ...mathBlock,
            contentMd: 'O(n \\log n)',
            status: 'stable',
            revision: 2,
          },
        ],
        revision: 3,
        audioStatus: makeAudioStatus({
          lectureId: lecture.id,
          captureState: 'IDLE',
          elapsedMs: 20_000,
        }),
      }),
    );

    await driver.setEditorModeUi('Edit');
    await page.locator('.ProseMirror .katex').first().click();

    const mathDialog = page
      .getByRole('dialog')
      .filter({ hasText: /Edit Math Formula/i })
      .first();
    await expect(mathDialog).toBeVisible();

    const formulaInput = mathDialog.getByLabel(/^Formula$/i);
    await formulaInput.fill('\\frac{a}{');
    await expect(mathDialog).toContainText(/Check formula syntax/i);

    await formulaInput.fill('\\sum_{i=1}^{n} i');
    await expect(mathDialog.getByText(/Check formula syntax/i)).toBeHidden();
    await expect(mathDialog.locator('.katex').first()).toBeVisible();

    await mathDialog.getByRole('button', { name: /^Done$/i }).click();
    await expect(mathDialog).toBeHidden();

    const mathEditMsg = await driver.waitForOutbound('UserEditBlock');
    expect(mathEditMsg.payload.type).toBe('math');
    expect(mathEditMsg.payload.contentMd).toContain('\\sum_{i=1}^{n} i');

    const p = page.locator('.ProseMirror p').first();
    await p.click();
    await page.keyboard.press('End');
    await driver.drainOutbound();

    const cdp = await page.context().newCDPSession(page);
    try {
      for (const partial of ['d', 'dd', 'đ', 'đư', 'đươ', 'đườ']) {
        await cdp.send('Input.imeSetComposition', {
          text: partial,
          selectionStart: partial.length,
          selectionEnd: partial.length,
        });
      }

      // No premature UserEditBlock while view.composing is active
      const midOutbound = await driver.drainOutbound();
      expect(midOutbound.some((m) => m.type === 'UserEditBlock')).toBe(false);

      await cdp.send('Input.insertText', { text: 'đường' });
    } finally {
      await cdp.detach().catch(() => null);
    }

    const telexEditMsg = await driver.waitForOutbound('UserEditBlock');
    expect(telexEditMsg.payload.blockId).toBe(paraBlock.id);
    expect(telexEditMsg.payload.contentMd).toContain('đường');
    expect(telexEditMsg.payload.contentMd).not.toMatch(/đưđư|đđường|đươơng/);

    const finalParaText = await p.innerText();
    expect(finalParaText).toContain('đường');
    expect(finalParaText).not.toMatch(/đưđư|đđường|đươơng/);
    expect(pageErrors).toEqual([]);
  });
});
