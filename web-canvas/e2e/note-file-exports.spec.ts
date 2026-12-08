import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';

test('downloads structured Word notes and waits for a saved transcript before exporting captions', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'keyleaf:pc:notebook:v1';
    const base = { lectureId: 'lecture', status: 'stable', codeLang: null, calloutKind: null, audioStartMs: 0, audioEndMs: 0,
      supersededBy: null, revision: 1, updatedAt: 1 };
    localStorage.setItem(key, JSON.stringify({
      courses: [{ id: 'course', title: 'Course', colorHex: '#2563eb', glossaryHint: '', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Study Session', startedAt: 1, endedAt: 2,
        durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course', activeLectureId: 'lecture', revision: 1,
      blocksByLecture: { lecture: [
        { ...base, id: 'heading', sortKey: 'a0', type: 'h2', contentMd: 'Bài ôn tập' },
        { ...base, id: 'list', sortKey: 'a1', type: 'bullet', contentMd: '- Giữ gạch đầu dòng' },
        { ...base, id: 'table', sortKey: 'a2', type: 'paragraph', contentMd: '| Tên | Kết quả |\n| --- | --- |\n| An | 42 |' },
      ] },
    }));
  });

  await page.goto('/?live=1');
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const dialog = page.getByRole('dialog', { name: /^Export & Share/ });
  for (const type of ['vtt', 'srt']) {
    await dialog.getByRole('radio', { name: new RegExp(`Captions \\(\\.${type}\\)`) }).click();
    await expect(dialog.getByRole('button', { name: 'Download Captions' })).toBeDisabled();
  }

  await dialog.getByRole('radio', { name: /Word \(\.docx\)/ }).click();
  const [download] = await Promise.all([
    page.waitForEvent('download'), dialog.getByRole('button', { name: 'Download Word' }).click(),
  ]);
  expect(download.suggestedFilename()).toBe('study-session.docx');
  const bytes = await readFile((await download.path())!);
  expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
  const content = bytes.toString('utf8');
  expect(content).toContain('<w:pStyle w:val="Heading2"/>');
  expect(content).toContain('Bài ôn tập');
  expect(content).toContain('<w:numPr>');
  expect(content).toContain('<w:tbl>');
  expect(content).toContain('Kết quả');
});

test('waits for audio permission before reporting a successful recording', async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => new Promise((_resolve, reject) => {
      setTimeout(() => reject(new DOMException('Microphone permission denied', 'NotAllowedError')), 750);
    });
  });

  await page.goto('/?live=1');
  await page.getByRole('main').getByRole('button', { name: 'New Course', exact: true }).click();
  await page.getByRole('textbox', { name: 'Course Name' }).fill('Recording permissions');
  await page.getByRole('button', { name: 'Create Course', exact: true }).click();
  const start = page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first();
  await start.click();
  await expect(page.getByText('Recording started', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Recording could not start', { exact: true })).toBeVisible();
  await expect(page.getByText('Recording started', { exact: true })).toHaveCount(0);
  await expect(start).toBeVisible();
});
