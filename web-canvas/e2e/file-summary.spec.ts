import { expect, test } from '@playwright/test';

test('imports files from Export, retries failures, and preserves the existing notes', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'voicenote:pc:notebook:v1';
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify({
      courses: [{ id: 'course', title: 'Course', colorHex: '#2563eb', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Session 1', startedAt: 1, endedAt: 2,
        durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course',
      activeLectureId: 'lecture',
      revision: 1,
      blocksByLecture: {
        lecture: [{ id: 'original', lectureId: 'lecture', sortKey: 'a0', type: 'paragraph',
          contentMd: 'Original note kept', codeLang: null, calloutKind: null, audioStartMs: 0,
          audioEndMs: 0, status: 'user_locked', supersededBy: null, revision: 1, updatedAt: 1 }],
      },
    }));
  });
  const uploads: string[] = [];
  await page.route('**/__file_summary', (route) => {
    const extension = route.request().headers()['x-keyleaf-file-extension'] ?? '';
    uploads.push(extension);
    if (extension === 'mp4' && uploads.filter((ext) => ext === 'mp4').length === 1) {
      return route.fulfill({ status: 503, json: { error: 'Gemini is busy. Try again later.' } });
    }
    return route.fulfill({ json: { overview: 'Overview for ' + extension, points: ['One key point'] } });
  });
  await page.goto('/?live=1');
  const main = page.getByRole('main');
  await expect(main.getByText('Original note kept')).toBeVisible();
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  await expect(page.getByRole('button', { name: 'Copy Notes' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Save Note File' })).toBeVisible();
  await page.getByRole('button', { name: 'Up File and Video' }).click();

  const dialog = page.getByRole('dialog', { name: 'Up File and Video' });
  const summarize = dialog.getByRole('button', { name: 'Summarize' });
  await expect(summarize).toBeDisabled();
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'slides.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') },
    { name: 'clip.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video') },
  ]);
  await summarize.click();
  await expect(dialog.getByText('Gemini is busy. Try again later.')).toBeVisible();
  await expect(dialog.getByText('Added to notes', { exact: true })).toHaveCount(1);
  await summarize.click();
  await expect(dialog.getByText('Added to notes', { exact: true })).toHaveCount(2);
  expect(uploads).toEqual(['pdf', 'mp4', 'mp4']);
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expect(main.getByText('Overview for pdf')).toBeVisible();
  await expect(main.getByText('Overview for mp4')).toBeVisible();
  await expect(main.getByText('Original note kept')).toBeVisible();
  await page.reload();
  await expect(main.getByText('Overview for pdf')).toHaveCount(1);
  await expect(main.getByText('Overview for mp4')).toHaveCount(1);
  await expect(main.getByText('Original note kept')).toBeVisible();

  // Closing must stop the current import and leave the rest of its queue unsent.
  await page.unroute('**/__file_summary');
  let finishResponse!: () => void;
  const responseGate = new Promise<void>((resolve) => { finishResponse = resolve; });
  const canceledUploads: string[] = [];
  await page.route('**/__file_summary', async (route) => {
    canceledUploads.push(route.request().headers()['x-keyleaf-file-extension'] ?? '');
    await responseGate;
    await route.fulfill({ json: { overview: 'Canceled note', points: [] } }).catch(() => {});
  });
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  await page.getByRole('button', { name: 'Up File and Video' }).click();
  await dialog.locator('input[type=file]').setInputFiles([
    { name: 'cancel.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') },
    { name: 'never-start.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video') },
  ]);
  await summarize.click();
  await expect.poll(() => canceledUploads).toEqual(['pdf']);
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expect(dialog).toBeHidden();
  finishResponse();
  await page.reload();
  await expect(main.getByText('Original note kept')).toBeVisible();
  await expect(main.getByText('Canceled note')).toHaveCount(0);
  expect(canceledUploads).toEqual(['pdf']);
});
