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
import { assertCustomControlsOnly, assertPageZeroJargon } from '../helpers/ui-audit';
import { runGradleSerialized } from './workload-helpers';

test.describe('Tier 4 Workload 6: S Pen & Vietnamese Telex Edit Mode', () => {
  test('Tier 4 Workload 6: S Pen and Vietnamese Telex Edit Mode protects user_locked blocks from live AI overwrite, supports Math/Code popover previews, and exports cleanly', async ({
    page,
  }) => {
    test.setTimeout(360_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_w6', title: 'Algorithms' });
    const lecture = makeLecture({
      id: 'lec_w6',
      courseId: course.id,
      title: 'Lecture 5 — Tree Traversals',
      status: 'COMPLETED',
      durationMs: 150_000,
    });

    const blkPara = makeNoteBlock({
      id: 'blk_w6_para',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'paragraph',
      contentMd: 'Initial note: ',
      status: 'draft',
    });
    const blkMath = makeNoteBlock({
      id: 'blk_w6_math',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'math',
      contentMd: 'O(n^2)',
      status: 'draft',
    });
    const blkCode = makeNoteBlock({
      id: 'blk_w6_code',
      lectureId: lecture.id,
      sortKey: 'a0002',
      type: 'code',
      codeLang: 'cpp',
      contentMd: 'void dfs(int u) {}',
      status: 'draft',
    });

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
        blocks: [blkPara, blkMath, blkCode],
        revision: 1,
      }),
    ]);

    const prose = page.locator('.ProseMirror');
    await expect(prose).toHaveAttribute('contenteditable', 'false');

    await driver.setEditorModeUi('Edit');
    await expect(prose).toHaveAttribute('contenteditable', 'true');

    // Vietnamese Telex / S Pen composition without duplicated characters or caret-0 collapse
    const p = prose.locator('p').first();
    await p.click();
    await page.keyboard.press('End');
    await driver.drainIntents();

    const cdp = await page.context().newCDPSession(page);
    try {
      for (const word of [
        { partials: ['d', 'dd', 'đ', 'đo', 'đô', 'độ'], commit: 'độ ' },
        { partials: ['p', 'ph', 'phu', 'phuc', 'phức'], commit: 'phức ' },
        { partials: ['t', 'ta', 'tap', 'tạp'], commit: 'tạp' },
      ]) {
        for (const partial of word.partials) {
          await cdp.send('Input.imeSetComposition', {
            text: partial,
            selectionStart: partial.length,
            selectionEnd: partial.length,
          });
        }
        await cdp.send('Input.insertText', { text: word.commit });
      }
    } finally {
      await cdp.detach().catch(() => null);
    }

    let paraEditMsg = await driver.waitForIntent('notebook.editBlock');
    const editDeadline = Date.now() + 5_000;
    while (!paraEditMsg.payload.contentMd.includes('độ phức tạp') && Date.now() < editDeadline) {
      const remaining = Math.max(200, editDeadline - Date.now());
      try {
        paraEditMsg = await driver.waitForIntent('notebook.editBlock', remaining);
      } catch {
        break;
      }
    }
    expect(paraEditMsg.payload.blockId).toBe(blkPara.id);
    expect(paraEditMsg.payload.contentMd).toContain('độ phức tạp');
    expect(paraEditMsg.payload.contentMd).not.toMatch(/đđ|độđộ|tạptạp/);

    const pText = await p.innerText();
    expect(pText).toContain('độ phức tạp');
    expect(pText).not.toMatch(/đđ|độđộ|tạptạp/);

    // Lock paragraph and verify stale AI update cannot overwrite user edit
    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: [
            { ...blkPara, contentMd: 'độ phức tạp', status: 'user_locked', revision: 2 },
            blkMath,
            blkCode,
          ],
          revision: 2,
        },
        { generation: 2 },
      ),
    );
    await driver.injectFrame(
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 3,
          mutations: [
            {
              type: 'update',
              block: {
                ...blkPara,
                contentMd: 'Unwanted AI overwrite',
                status: 'draft',
                revision: 3,
              },
            },
          ],
        },
        { generation: 2, revision: 3 },
      ),
    );
    await expect(prose).toContainText('độ phức tạp');
    await expect(prose).not.toContainText('Unwanted AI overwrite');

    // Math popover live preview + incomplete syntax guard
    await prose.locator('.katex').first().click();
    const mathDialog = page
      .getByRole('dialog')
      .filter({ hasText: /Edit Math Formula/i })
      .first();
    await expect(mathDialog).toBeVisible();

    const formulaInput = mathDialog.getByLabel(/^Formula$/i);
    await formulaInput.fill('\\frac{a}{');
    await expect(mathDialog).toContainText(/Check formula syntax/i);
    await expect(prose.locator('.katex-error')).toHaveCount(0);

    await formulaInput.fill('O(n \\log n)');
    await expect(mathDialog.getByText(/Check formula syntax/i)).toBeHidden();
    await expect(mathDialog.locator('.katex').first()).toBeVisible();
    await mathDialog.getByRole('button', { name: /^Done$/i }).click();

    const mathEditMsg = await driver.waitForIntent('notebook.editBlock');
    expect(mathEditMsg.payload.type).toBe('math');
    expect(mathEditMsg.payload.contentMd).toBe('O(n \\log n)');

    // Code popover CustomSelect -> Python + spellcheck="false"
    await page.locator('[data-code-header]').first().getByRole('button', { name: /Edit/i }).click();
    const codeDialog = page.getByRole('dialog').filter({ hasText: /Edit Code/i }).first();
    await expect(codeDialog).toBeVisible();

    await codeDialog.locator('[aria-haspopup="listbox"]').first().click();
    await page.getByRole('option', { name: /Python/i }).click();

    const codeArea = codeDialog.getByLabel(/^Code$/i);
    await expect(codeArea).toHaveAttribute('spellcheck', 'false');
    await expect(codeArea).toHaveAttribute('autocorrect', 'off');
    await codeArea.fill('def dfs(node):\n    return node');
    await codeDialog.getByRole('button', { name: /^Done$/i }).click();

    const codeEditMsg = await driver.waitForIntent('notebook.editBlock');
    expect(codeEditMsg.payload.type).toBe('code');
    expect(codeEditMsg.payload.codeLang).toBe('python');

    await driver.exportNotesUi('Copy Notes');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload.mode).toBe('clipboard');
    await driver.injectFrame(
      makeIntentReplyOk(
        expMsg.intentId,
        makeExportResultData({ ok: true, mode: 'clipboard', message: 'Copied' }),
      ),
    );
    await expect(page.getByText('Copied').first()).toBeVisible();

    await assertCustomControlsOnly(page);
    await assertPageZeroJargon(page);

    const gradleRes = await runGradleSerialized([
      ':notebook-store:test',
      ':ai-pipeline:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
