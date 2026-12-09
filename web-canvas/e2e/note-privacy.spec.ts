import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('persists private notes and filters clipboard, files and sharing without changing the original', async ({ page }) => {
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
      ] },
    }));
  });
  await page.goto('/?live=1');
  await page.getByText('Private Notes', { exact: true }).click();
  await page.getByRole('button', { name: 'Make private, note 1' }).click();
  await expect(page.locator('[data-block-id="hidden"]')).toHaveAttribute('data-private-note', '');
  await page.reload();
  const privateNote = page.locator('[data-block-id="hidden"]');
  await expect(privateNote).toHaveAttribute('data-private-note', '');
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
  const publicCopy = await privateNote.evaluate((node) => {
    const range = document.createRange();
    range.setStartBefore(node);
    range.setEndAfter(document.querySelector('[data-block-id="contacts"]')!);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    let copied = '';
    const event = new Event('copy', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { setData: (_format: string, text: string) => { copied = text; } } });
    document.body.dispatchEvent(event);
    selection.removeAllRanges();
    return copied;
  });
  expect(publicCopy).toContain('Keep the agenda');
  expect(publicCopy).not.toContain('Personal budget limit');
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
    expect(value).not.toMatch(/Personal budget limit|name@example\.com|912 345 678|follow up on the price/);
  };
  const clipboard = () => page.evaluate(() => sessionStorage.getItem('privacy-test-clipboard'));
  let dialog = await maskedExport();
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
  const meetingSource = page.getByRole('button', { name: 'Online meeting', exact: true }).filter({ visible: true });
  if (await meetingSource.count()) {
    await meetingSource.first().click();
    await page.getByRole('button', { name: 'Copy recording notice' }).click();
    expect(await clipboard()).toContain('recording this meeting to help prepare the notes');
  }
});
