import { readFile } from 'node:fs/promises';
import { expect, test, type FrameLocator, type Page } from '@playwright/test';

async function openPrivacyTool(
  root: Page | FrameLocator,
  tab: 'private' | 'browse' = 'browse',
): Promise<void> {
  await root
    .locator('[data-testid="studio-document-tools"], [data-testid="mobile-open-studio-rail"]')
    .first()
    .waitFor({ state: 'visible' });
  const openRailBtn = root.getByTestId('mobile-open-studio-rail');
  if (await openRailBtn.isVisible().catch(() => false)) {
    const tools = root.getByTestId('studio-document-tools');
    if (!(await tools.isVisible().catch(() => false))) {
      await openRailBtn.click();
      await tools.waitFor({ state: 'visible' });
    }
  }
  await root.locator('[data-private-note-controls] > button[aria-expanded]').click();
  if (tab === 'browse') {
    await root.locator('[data-testid="privacy-manager-tabs"] button[role="radio"]', { hasText: 'Browse' }).click();
  }
}

async function closePrivacyToolAndSheet(root: Page | FrameLocator): Promise<void> {
  const privacyTrigger = root.locator('[data-private-note-controls] > button[aria-expanded]');
  if ((await privacyTrigger.getAttribute('aria-expanded').catch(() => null)) === 'true') {
    await privacyTrigger.click();
  }
  const sheet = root.getByTestId('mobile-studio-rail-sheet');
  if (await sheet.isVisible().catch(() => false)) {
    await sheet.getByRole('button', { name: 'Close' }).click();
  }
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { sessionStorage.setItem('privacy-test-clipboard', text); },
    } });
    if (localStorage.getItem('keyleaf:pc:notebook:v1')) return;
    const base = { lectureId: 'lecture', status: 'stable', type: 'paragraph', codeLang: null, calloutKind: null,
      audioStartMs: 0, audioEndMs: 0, supersededBy: null, revision: 1, updatedAt: 1 };
    localStorage.setItem('keyleaf:pc:notebook:v1', JSON.stringify({
      courses: [{ id: 'course', title: 'Course', colorHex: '#2563eb', glossaryHint: '', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Study Session', startedAt: 1, endedAt: 2,
        durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course', activeLectureId: 'lecture', revision: 1,
      blocksByLecture: { lecture: [
        { ...base, id: 'hidden', sortKey: 'a0', contentMd: 'Personal budget limit' },
        { ...base, id: 'contacts', sortKey: 'a1', contentMd: 'Keep the agenda. Contact name@example.com or +84 912 345 678.' },
        { ...base, id: 'aside', sortKey: 'a2', contentMd: 'Nói riêng: follow up on the price.' },
        { ...base, id: 'diagram', sortKey: 'a3', type: 'code', codeLang: 'svg',
          contentMd: '<svg viewBox="0 0 100 100"><title>Private diagram</title><circle cx="50" cy="50" r="30"/></svg>' },
        { ...base, id: 'bullet', sortKey: 'a4', type: 'bullet', contentMd: 'Budget ratio $a/b$' },
        { ...base, id: 'numbered', sortKey: 'a5', type: 'numbered', contentMd: 'Forecast $x+2$' },
      ] },
    }));
  });
});

test('persists private notes and filters clipboard, files and sharing without changing the original', async ({ page }) => {
  await page.goto('/?live=1');
  await expect(page.getByText('Personal budget limit', { exact: true })).toHaveCount(1);
  const diagram = page.locator('[data-block-id="diagram"]');
  await expect(diagram.getByRole('button', { name: 'Download SVG' })).toBeVisible();
  await openPrivacyTool(page);
  await expect(page.locator('[data-private-note-controls]').getByText('Diagram', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Make private, note 1' }).click();
  await page.getByRole('button', { name: 'Make private, note 4' }).click();
  await closePrivacyToolAndSheet(page);
  await expect(page.locator('[data-block-id="hidden"]')).toHaveAttribute('data-private-note', '');
  await page.evaluate(() => {
    const key = 'keyleaf:pc:notebook:v1';
    const stored = JSON.parse(localStorage.getItem(key)!);
    const original = stored.blocksByLecture.lecture[0];
    stored.blocksByLecture.lecture.splice(0, 1,
      { ...original, status: 'retracted', supersededBy: 'replacement' },
      { ...original, id: 'replacement' },
    );
    localStorage.setItem(key, JSON.stringify(stored));
  });
  await page.reload();
  const privateNote = page.locator('[data-block-id="replacement"]');
  await expect(privateNote).toHaveAttribute('data-private-note', '');
  await expect(diagram).toHaveAttribute('data-private-note', '');
  await expect(diagram.getByRole('button', { name: 'Download SVG' })).toHaveCount(0);
  await expect(diagram.getByRole('button', { name: 'Expand visual' })).toHaveCount(0);
  await expect(diagram.getByRole('button', { name: 'Copy source' })).toBeHidden();
  await page.emulateMedia({ media: 'print' });
  await expect(diagram).toBeHidden();
  await expect(privateNote).toBeHidden();
  await page.emulateMedia({ media: 'screen' });
  if (test.info().project.name === 'tablet-landscape') {
    await page.getByRole('button', { name: 'Edit notes', exact: true }).filter({ visible: true }).first().click();
    await diagram.getByRole('button', { name: 'Edit visual' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Diagram' });
    const source = editor.getByRole('textbox', { name: 'Diagram markup (SVG)' });
    await expect(source).toBeVisible();
    expect(await source.evaluate((input) => input.dispatchEvent(new Event('copy', {
      bubbles: true, cancelable: true,
    })))).toBe(false);
    await page.emulateMedia({ media: 'print' });
    await expect(editor).toBeHidden();
    await page.emulateMedia({ media: 'screen' });
    await editor.getByRole('button', { name: 'Cancel' }).click();
    await page.getByRole('button', { name: 'Done editing' }).filter({ visible: true }).first().click();
  }
  const prevented = await privateNote.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    const allowed = document.body.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    return !allowed;
  });
  expect(prevented).toBe(true);
  const publicCopy = await privateNote.evaluate(() => {
    const outside = document.createElement('button');
    outside.textContent = 'Outside the editor';
    document.body.prepend(outside);
    const range = document.createRange();
    range.setStartBefore(outside);
    range.setEndAfter(document.querySelector('[data-block-id="contacts"]')!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    let copied = '';
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData: (_format: string, text: string) => { copied = text; } } });
    outside.dispatchEvent(event);
    selection.removeAllRanges();
    outside.remove();
    return copied;
  });
  expect(publicCopy).toBe('Keep the agenda. Contact name@example.com or +84 912 345 678.');
  const unrelatedCopyAllowed = await privateNote.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection()!;
    const outside = document.createElement('textarea');
    document.body.append(outside);
    selection.removeAllRanges();
    selection.addRange(range);
    const allowed = outside.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true }));
    selection.removeAllRanges();
    outside.remove();
    return allowed;
  });
  expect(unrelatedCopyAllowed).toBe(true);
  const openExport = () => page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const maskedExport = async () => {
    await openExport();
    const dialog = page.getByRole('dialog', { name: /^Export & Share/ });
    await expect(dialog.getByRole('region', { name: 'Privacy Check' })).toContainText('1 phone number, 1 email address, 1 private aside');
    await dialog.getByRole('button', { name: 'Hide sensitive details' }).click();
    return dialog;
  };
  const checkFiltered = (value: string | null) => {
    expect(value).toContain('Keep the agenda');
    expect(value).toContain('email hidden');
    expect(value).toContain('phone hidden');
    expect(value).not.toMatch(/Personal budget limit|Private diagram|name@example\.com|912 345 678|follow up on the price/);
  };
  const clipboard = () => page.evaluate(() => sessionStorage.getItem('privacy-test-clipboard'));
  let dialog = await maskedExport();
  await dialog.getByRole('button', { name: 'Show sensitive details' }).click();
  await expect(dialog.getByRole('region', { name: 'Privacy Check' })).toContainText('2 private notes excluded.');
  await expect(dialog.getByRole('radio', { name: /Audio Track/ })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Hide sensitive details' }).click();
  await dialog.getByRole('button', { name: 'Copy Notes' }).click();
  checkFiltered(await clipboard());
  dialog = await maskedExport();
  await dialog.getByRole('radio', { name: /Word \(\.docx\)/ }).click();
  const [download] = await Promise.all([page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download Word' }).click()]);
  checkFiltered((await readFile((await download.path())!)).toString('utf8'));
  dialog = await maskedExport();
  await dialog.getByRole('tab', { name: /Share/ }).click();
  await expect(dialog.getByRole('button', { name: 'Copy Link', exact: true })).toHaveCount(0);
  await dialog.getByRole('button', { name: /Copy.*Summary/ }).click();
  checkFiltered(await clipboard());
  await expect(privateNote).toContainText('Personal budget limit');
  await expect(page.locator('[data-block-id="contacts"]')).toContainText('name@example.com');
  await openPrivacyTool(page, 'private');
  await page.getByRole('button', { name: 'Make public, note 1' }).click();
  await page.getByRole('button', { name: 'Make public, note 4' }).click();
  await closePrivacyToolAndSheet(page);
  await openExport();
  dialog = page.getByRole('dialog', { name: /^Export & Share/ });
  await dialog.getByRole('tab', { name: /Share/ }).click();
  await expect(dialog.getByRole('button', { name: 'Copy Link', exact: true })).toBeVisible();
  await dialog.getByRole('tab', { name: 'Export File', exact: true }).click();
  await dialog.getByRole('button', { name: 'Copy Notes' }).click();
  await expect.poll(clipboard).toContain('Personal budget limit');
  const meetingSource = page.getByRole('button', { name: 'Online meeting', exact: true }).filter({ visible: true });
  if (await meetingSource.count()) {
    await meetingSource.first().click();
    await page.getByRole('button', { name: 'Copy recording notice' }).click();
    expect(await clipboard()).toContain('recording this meeting to help prepare the notes');
  }
});

test('keeps inline formulas in private list notes out of copies and print', async ({ page }) => {
  await page.goto('/?live=1');
  await openPrivacyTool(page);
  await page.getByRole('button', { name: 'Make private, note 5' }).click();
  await page.getByRole('button', { name: 'Make private, note 6' }).click();
  await closePrivacyToolAndSheet(page);
  await page.getByRole('button', { name: 'Edit notes', exact: true }).filter({ visible: true }).first().click();
  for (const blockId of ['bullet', 'numbered']) {
    const block = page.locator(`[data-block-id="${blockId}"]`);
    await block.getByRole('button', { name: 'Edit math formula' }).click();
    const editor = page.getByRole('dialog', { name: 'Edit Math Formula' });
    await expect(editor).toBeVisible();
    const guardedEvents = await editor.getByRole('heading', { name: 'Edit Math Formula' }).evaluate((heading) => {
      const text = heading.firstChild!;
      const canceled = ['copy', 'cut', 'dragstart'].map((type) =>
        !text.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })));
      const selection = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(heading);
      selection.removeAllRanges();
      selection.addRange(range);
      canceled.push(!document.body.dispatchEvent(new Event('copy', { bubbles: true, cancelable: true })));
      selection.removeAllRanges();
      return canceled;
    });
    expect(guardedEvents).toEqual([true, true, true, true]);
    await page.emulateMedia({ media: 'print' });
    await expect(editor).toBeHidden();
    await page.emulateMedia({ media: 'screen' });
    await editor.getByRole('button', { name: 'Cancel' }).click();
  }
});

test('filters both text formats and printable notes before downloading', async ({ page }) => {
  await page.route('**/protected-export-fixture', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<iframe sandbox="allow-scripts allow-same-origin allow-downloads" src="/?live=1" title="Workspace" style="width:100%;height:95vh"></iframe>',
  }));
  await page.goto('/protected-export-fixture');
  const workspace = page.frameLocator('iframe');
  await openPrivacyTool(workspace);
  await workspace.getByRole('button', { name: 'Make private, note 1' }).click();
  await closePrivacyToolAndSheet(workspace);
  for (const [format, action, extension] of [
    [/Plain Text/, 'Save Note File', '.md'],
    [/Formatted Notes/, 'Save Note File', '.txt'],
    [/Printable Notes/, 'Download Printable Notes', '.html'],
  ] as const) {
    await workspace.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
    const dialog = workspace.getByRole('dialog', { name: /^Export & Share/ });
    await dialog.getByRole('button', { name: 'Hide sensitive details' }).click();
    await dialog.getByRole('radio', { name: format }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'), dialog.getByRole('button', { name: action }).click(),
    ]);
    expect(download.suggestedFilename()).toBe('study-session' + extension);
    const text = await readFile((await download.path())!, 'utf8');
    expect(text).toContain('Keep the agenda');
    expect(text).toContain('email hidden');
    expect(text).not.toMatch(/Personal budget limit|name@example\.com|912 345 678|follow up on the price/);
  }
});

test('reverses masking and keeps blocked export and share choices out of keyboard navigation', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/?live=1');
  await page
    .locator('[data-testid="studio-document-tools"], [data-testid="mobile-open-studio-rail"]')
    .first()
    .waitFor({ state: 'visible' });
  const openRailBtn = page.getByTestId('mobile-open-studio-rail');
  if (await openRailBtn.isVisible().catch(() => false)) {
    await openRailBtn.click();
    await page.getByTestId('studio-document-tools').waitFor({ state: 'visible' });
  }
  const disclosure = page.locator('[data-private-note-controls] > button[aria-expanded]');
  const chevron = disclosure.locator('svg').last();
  await expect(chevron).toBeVisible();
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await disclosure.press('Enter');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  expect(await chevron.evaluate((icon) => parseFloat(getComputedStyle(icon).transitionDuration))).toBeLessThanOrEqual(0.01);
  await disclosure.press('Space');
  await expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  await closePrivacyToolAndSheet(page);

  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Export & Share/ });
  const privacy = dialog.getByRole('region', { name: 'Privacy Check' });
  const hide = privacy.getByRole('button', { name: 'Hide sensitive details' });
  const show = privacy.getByRole('button', { name: 'Show sensitive details' });
  const audio = dialog.getByRole('radio', { name: /^Audio Track|^M4A Audio Track/ });
  await audio.click();
  await expect(hide).toHaveAttribute('aria-pressed', 'false');
  await hide.press('Enter');
  await expect(show).toHaveAttribute('aria-pressed', 'true');
  await expect(show).toBeFocused();
  await expect(dialog.getByRole('radio', { name: /Plain Text/ })).toHaveAttribute('aria-checked', 'true');
  for (const format of [audio, ...await dialog.getByRole('radio', { name: /Captions/ }).all()]) {
    await expect(format).toBeDisabled();
    await expect(format).toContainText('Blocked by Privacy Check');
    await expect(format).toHaveAttribute('aria-checked', 'false');
  }
  await expect(dialog.getByRole('radio', { name: /Captions/ })).toHaveCount(2);
  await dialog.getByRole('radio', { name: /Printable PDF/ }).press('ArrowRight');
  const word = dialog.getByRole('radio', { name: /Word/ });
  await expect(word).toBeFocused();
  await expect(word).toHaveAttribute('aria-checked', 'true');

  await dialog.getByRole('tab', { name: /Share Link/ }).click();
  const link = dialog.getByRole('radio', { name: /Read-only study link/ });
  const summary = dialog.getByRole('radio', { name: /Formatted study summary/ });
  const portable = dialog.getByRole('radio', { name: /Portable note copy/ });
  await expect(link).toBeDisabled();
  await expect(link).toHaveAttribute('aria-checked', 'false');
  await expect(summary).toHaveAttribute('aria-checked', 'true');
  await expect(dialog.getByRole('button', { name: 'Copy Link', exact: true })).toHaveCount(0);
  await summary.press('ArrowLeft');
  await expect(portable).toBeFocused();
  await expect(portable).toHaveAttribute('aria-checked', 'true');
  await show.press('Space');
  await expect(hide).toHaveAttribute('aria-pressed', 'false');
  await expect(hide).toBeFocused();
  await expect(link).toBeEnabled();
  await expect(dialog.getByRole('button', { name: 'Copy Link', exact: true })).toBeVisible();

  await dialog.getByRole('tab', { name: 'Export File' }).click();
  await expect(audio).toBeEnabled();
  await dialog.getByRole('button', { name: 'Copy Notes' }).click();
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('privacy-test-clipboard'))).toContain('name@example.com');
});

test('offers the filtered clipboard on mobile apps that cannot download filtered files', async ({ page }) => {
  await page.goto('/?live=1');
  await openPrivacyTool(page);
  await page.getByRole('button', { name: 'Make private, note 1' }).click();
  await closePrivacyToolAndSheet(page);
  await page.evaluate(() => {
    Object.defineProperty(window, 'webkit', { configurable: true, value: {
      messageHandlers: { keyleafHostLink: { postMessage() {} } },
    } });
  });
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Export & Share/ });
  await expect(dialog.getByText('Use Copy Notes to export filtered notes on this device.')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Save Note File' })).toHaveCount(0);
  await expect(dialog.getByRole('radio', { name: /Word|Printable|Audio Track|Captions/ })).toHaveCount(0);
  await dialog.getByRole('radio', { name: /Formatted Notes/ }).click();
  await expect(dialog.getByRole('button', { name: 'Download Word' })).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Copy Notes' }).click();
  const text = await page.evaluate(() => sessionStorage.getItem('privacy-test-clipboard'));
  expect(text).toContain('Keep the agenda');
  expect(text).not.toContain('Personal budget limit');
});

test('hides private headings and snippets from the outline, quick matches and full search', async ({ page }, info) => {
  test.skip(info.project.name !== 'tablet-landscape', 'Exercises the desktop outline and global search together.');
  await page.goto('/?live=1');
  await page.evaluate(() => {
    const key = 'keyleaf:pc:notebook:v1';
    const stored = JSON.parse(localStorage.getItem(key)!);
    stored.blocksByLecture.lecture[0].type = 'h2';
    stored.lectures.push({ ...stored.lectures[0], id: 'other', title: 'Previous session' });
    stored.blocksByLecture.other = [{
      ...stored.blocksByLecture.lecture[1],
      id: 'replacement', lectureId: 'other', contentMd: 'Inactive budget remains private',
    }];
    localStorage.setItem('keyleaf:private-notes:v1:other', JSON.stringify({ marked: ['original'], publicIds: [] }));
    localStorage.setItem(key, JSON.stringify(stored));
  });
  await page.reload();
  await expect(page.getByRole('button', { name: /Personal budget limit/ })).toBeVisible();
  await openPrivacyTool(page);
  await page.getByRole('button', { name: 'Make private, note 1' }).click();
  await closePrivacyToolAndSheet(page);
  await expect(page.getByRole('button', { name: /Personal budget limit/ })).toHaveCount(0);
  await page.getByRole('textbox', { name: 'Search notes', exact: true }).fill('budget');
  const quickMatches = page.getByRole('region', { name: 'Search results' });
  await expect(quickMatches).toContainText('Budget ratio');
  await expect(quickMatches).not.toContainText(/Personal budget limit|Inactive budget remains private/);
  await quickMatches.getByRole('button', { name: 'Open full search' }).click();
  const results = page.getByRole('dialog', { name: 'Global Search' });
  await results.getByRole('textbox', { name: 'Search Keyleaf' }).fill('budget');
  await expect(results).toContainText('Budget ratio');
  await expect(results).not.toContainText(/Personal budget limit|Inactive budget remains private/);
});

test('supports 1-tap direct-manipulation canvas locking and scoped Private (N) manager with Make all public', async ({
  page,
}) => {
  await page.goto('/?live=1');
  const firstBlock = page.locator('[data-block-id="hidden"]');
  await expect(firstBlock).toBeVisible();

  // Direct manipulation on canvas: tap note block -> 1-tap Lock button inside contextual action pill
  await firstBlock.click();
  const lockBtn = page.getByTestId('block-inline-privacy-toggle');
  await expect(lockBtn).toBeVisible();
  await expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
  await lockBtn.click();
  await expect(firstBlock).toHaveAttribute('data-private-note', '');
  await expect(lockBtn).toHaveAttribute('aria-pressed', 'true');

  // Open Private Notes popover -> defaults to Private (1) tab showing ONLY private items
  await openPrivacyTool(page, 'private');
  const privateTab = page.getByTestId('privacy-tab-private');
  await expect(privateTab).toBeVisible();
  await expect(privateTab).toContainText('Private note 1');
  await expect(privateTab).not.toContainText('Keep the agenda');

  // Make all public unlocks cleanly in one action
  await page.getByTestId('privacy-make-all-public').click();
  await expect(firstBlock).not.toHaveAttribute('data-private-note', '');
  await expect(privateTab).toContainText('No private notes yet');
});
