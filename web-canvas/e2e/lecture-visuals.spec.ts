import { expect, test, type Page } from '@playwright/test';

function twoPagePdf(): Buffer {
  const drawing = '0 0 100 100 re f\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 5 0 R >>',
    '<< /Length ' + drawing.length + ' >>\nstream\n' + drawing + 'endstream',
  ];
  let text = '%PDF-1.4\n';
  const offsets = objects.map((value, index) => {
    const offset = text.length;
    text += (index + 1) + ' 0 obj\n' + value + '\nendobj\n';
    return offset;
  });
  const start = text.length;
  text += 'xref\n0 6\n0000000000 65535 f \n';
  for (const offset of offsets) text += String(offset).padStart(10, '0') + ' 00000 n \n';
  return Buffer.from(text + 'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + start + '\n%%EOF\n');
}

function attachmentCounts(page: Page): Promise<number[]> {
  return page.evaluate(() => new Promise<number[]>((resolve, reject) => {
    const open = indexedDB.open('keyleaf_lecture_visuals_v1');
    open.onerror = () => reject(new Error('Could not open attachment storage.', { cause: open.error }));
    open.onsuccess = () => {
      const database = open.result;
      const transaction = database.transaction(['visuals', 'files'], 'readonly');
      const metadata = transaction.objectStore('visuals').count();
      const bytes = transaction.objectStore('files').count();
      transaction.oncomplete = () => { database.close(); resolve([metadata.result, bytes.result]); };
    };
  }));
}

test('aligns the attachment panel with the notes and keeps keyboard focus clear of the progress bar', async ({ page }, info) => {
  if (info.project.name === 'tablet-landscape') await page.setViewportSize({ width: 1280, height: 500 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => {
    localStorage.setItem('keyleaf:pc:notebook:v1', JSON.stringify({
      revision: 1,
      courses: [{ id: 'course', title: 'Algorithms', glossaryHint: '', colorHex: '#2563eb', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Existing notes', startedAt: 1, endedAt: 2,
        durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course', activeLectureId: 'lecture',
      blocksByLecture: { lecture: Array.from({ length: 24 }, (_, index) => ({
        id: 'note-' + index, lectureId: 'lecture', sortKey: 'a' + String(index).padStart(3, '0'),
        type: 'paragraph', contentMd: 'A note from the lesson.', codeLang: null, calloutKind: null,
        status: 'stable', audioStartMs: 0, audioEndMs: 0, supersededBy: null, revision: 1, updatedAt: 1,
      })) },
    }));
  });
  await page.goto('/?live=1');
  const panel = page.getByRole('region', { name: 'Slide and image attachments' });
  const scroll = page.locator('.vn-canvas-scroll');
  await expect(panel).toHaveCSS('scrollbar-gutter', 'stable both-edges');
  await expect(scroll).toHaveCSS('scrollbar-gutter', 'stable both-edges');
  const summary = panel.locator('summary');
  const chevron = summary.locator('svg');
  await expect(chevron).toBeVisible();
  expect(await chevron.evaluate((icon) => parseFloat(getComputedStyle(icon).transitionDuration))).toBeLessThanOrEqual(0.01);
  await summary.focus();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await expect(summary).toBeFocused();

  const measure = () => summary.evaluate((element) => {
    const card = element.closest('details')!;
    const notes = document.querySelector('.vn-editor-prose')!;
    const progress = document.querySelector('.kl-read-progress--top');
    const cardRect = card.getBoundingClientRect();
    const panelRect = card.closest('section')!.getBoundingClientRect();
    const notesRect = notes.getBoundingClientRect();
    const notesStyle = getComputedStyle(notes);
    const focus = getComputedStyle(element);
    const focusExtent = parseFloat(focus.outlineWidth) + parseFloat(focus.outlineOffset);
    const probe = document.createElement('span');
    probe.style.color = 'var(--border-hairline)';
    card.append(probe);
    const expectedBorder = getComputedStyle(probe).color;
    probe.remove();

    return {
      top: cardRect.top,
      gapAboveFocus: cardRect.top - focusExtent - (progress?.getBoundingClientRect().bottom ?? 0),
      focusRoom: cardRect.top - panelRect.top - focusExtent,
      outlineWidth: parseFloat(focus.outlineWidth),
      leftShift: Math.abs(cardRect.left - (notesRect.left + parseFloat(notesStyle.paddingLeft))),
      rightShift: Math.abs(cardRect.right - (notesRect.right - parseFloat(notesStyle.paddingRight))),
      border: getComputedStyle(card).borderTopColor,
      expectedBorder,
    };
  });
  const initial = await measure();
  expect(initial.outlineWidth).toBeGreaterThanOrEqual(2);
  expect(initial.gapAboveFocus).toBeGreaterThanOrEqual(6);
  expect(initial.focusRoom).toBeGreaterThanOrEqual(0);
  expect(initial.leftShift).toBeLessThanOrEqual(2);
  expect(initial.rightShift).toBeLessThanOrEqual(2);
  expect(initial.border).toBe(initial.expectedBorder);

  await scroll.evaluate((container) => { container.scrollTop = 140; });
  await expect.poll(() => scroll.evaluate((container) => container.scrollTop)).toBeGreaterThan(0);
  expect((await measure()).top).toBe(initial.top);

  await page.keyboard.press('Space');
  await expect(panel.getByRole('button', { name: 'Add Slide PDF' })).toBeVisible();
  await expect(chevron).toHaveCSS('rotate', '180deg');
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('button', { name: 'Add Slide PDF' })).toBeHidden();
});

test('stages PDF slides, saves vocabulary, and expands the saved deck after reload', async ({ page }) => {
  let completeVocabulary!: () => void;
  const vocabularyResponse = new Promise<void>((resolve) => { completeVocabulary = resolve; });
  await page.addInitScript(() => {
    const key = 'keyleaf:pc:notebook:v1';
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify({
      revision: 1, courses: [{ id: 'course', title: 'Algorithms', glossaryHint: 'Shortest path', colorHex: '#2563eb', createdAt: 1, updatedAt: 1 }],
      lectures: [{ id: 'lecture', courseId: 'course', title: 'Previous session', startedAt: 1, endedAt: 2, durationMs: 0, audioPath: '', status: 'COMPLETED' }],
      activeCourseId: 'course', activeLectureId: 'lecture', blocksByLecture: {},
    }));
  });
  await page.route('**/__file_summary', async (route) => {
    expect(route.request().headers()['x-keyleaf-visual-task']).toBe('vocabulary');
    await vocabularyResponse;
    await route.fulfill({ json: { overview: 'Graph theory', points: ['Dijkstra', 'Đồ thị', 'shortest path'] } });
  });
  await page.goto('/?live=1');
  await page.getByText('Slides & Images', { exact: true }).click();
  await page.getByLabel('Choose a slide PDF').setInputFiles({ name: 'deck.pdf', mimeType: 'application/pdf', buffer: twoPagePdf() });
  try {
    await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
    const preview = page.getByRole('dialog', { name: 'deck.pdf' });
    expect(await preview.getByRole('textbox', { name: 'Slide' }).evaluate((input) => getComputedStyle(input).borderTopColor))
      .toBe(await preview.locator('iframe').evaluate((frame) => getComputedStyle(frame).borderTopColor));
    await preview.getByRole('button', { name: 'Next slide' }).click();
    await expect(preview.locator('iframe')).toHaveAttribute('src', /#page=2&view=Fit$/);
    await preview.getByRole('button', { name: 'Close', exact: true }).click();
  } finally {
    completeVocabulary();
  }
  const glossaryText = () => page.evaluate(() => JSON.parse(localStorage.getItem('keyleaf:pc:notebook:v1')!).courses[0].glossaryHint);
  await expect(page.getByText(/Suggested vocabulary from deck.pdf/)).toBeVisible();
  expect(await glossaryText()).toBe('Shortest path');
  await page.getByRole('button', { name: 'Add Vocabulary' }).click();
  await expect(page.getByText('Slide vocabulary added to this course.')).toBeVisible();
  expect(await glossaryText()).toBe('Shortest path, Dijkstra, Đồ thị');
  await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
  const reOpened = page.getByRole('dialog', { name: 'deck.pdf' });
  await expect(reOpened.getByRole('status')).toHaveCount(0);
  await reOpened.getByRole('button', { name: 'Close', exact: true }).click();
  await page.reload();
  await page.getByText(/^Slides & Images/).click();
  await expect(page.getByText('Next recording', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
  const dialog = page.getByRole('dialog', { name: 'deck.pdf' });
  await expect(dialog.locator('iframe')).toHaveAttribute('src', /#page=1&view=Fit$/);
  const firstFrame = await dialog.locator('iframe').elementHandle();
  await dialog.getByRole('button', { name: 'Next slide' }).click();
  expect(await firstFrame?.evaluate((frame) => frame.isConnected)).toBe(false);
  await dialog.getByRole('button', { name: 'Zoom in' }).click();
  await expect(dialog.locator('iframe')).toHaveAttribute('src', /#page=2&zoom=150$/);
  await expect(dialog.getByRole('link', { name: 'Open PDF in a tab' })).toHaveAttribute('href', /^blob:/);
  await dialog.getByRole('button', { name: 'Remove Attachment' }).click();
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(page.getByRole('button', { name: /deck\.pdf.*Slide/ })).toHaveCount(0);
  expect(await attachmentCounts(page)).toEqual([0, 0]);
  if (test.info().project.name === 'tablet-landscape') {
    await page.getByLabel('Choose a slide PDF').setInputFiles({ name: 'next.pdf', mimeType: 'application/pdf', buffer: twoPagePdf() });
    await expect(page.getByRole('button', { name: /next\.pdf.*Slide 1/ })).toBeVisible();
    expect(await attachmentCounts(page)).toEqual([1, 1]);
    await page.goto('/?live=1&view=course&course=course');
    await page.getByRole('button', { name: 'Course actions for Algorithms' }).filter({ visible: true }).first().click();
    await page.getByRole('button', { name: 'Delete Course', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete Course', exact: true }).click();
    await expect.poll(() => attachmentCounts(page)).toEqual([0, 0]);
  }
});

test('pins slide changes and captures a screen image while recording, then creates a code note', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', 'Screen sharing is exercised on Chromium; WebKit runs the deck preview and persistence scenario.');
  let completeDeckExtraction!: () => void;
  const deckExtraction = new Promise<void>((resolve) => { completeDeckExtraction = resolve; });
  await page.route('**/__file_summary', async (route) => {
    const headers = route.request().headers();
    const task = headers['x-keyleaf-visual-task'];
    if (task === 'formula' && headers['x-keyleaf-slide-page']) {
      expect(headers['x-keyleaf-slide-page']).toBe('1');
      await deckExtraction;
    }
    await route.fulfill({ json: task === 'vocabulary' ? { overview: 'Graph theory', points: ['Dijkstra'] }
      : task === 'formula' ? { overview: 'E = mc^2', points: [] }
      : { overview: 'function f() {\n  return 42;\n}', points: ['javascript'] } });
  });
  await page.addInitScript(() => {
    const encode = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (callback, type, quality) {
      if (type === 'image/jpeg') {
        sessionStorage.setItem('screen-encoding-quality', String(quality));
        if (quality === 0.92) {
          callback(new Blob([new Uint8Array(8 * 1024 * 1024 + 1)], { type }));
          return;
        }
      }
      encode.call(this, callback, type, quality);
    };
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext();
      await audio.resume();
      return audio.createMediaStreamDestination().stream;
    };
    navigator.mediaDevices.getDisplayMedia = async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 300;
      canvas.height = 200;
      const context = canvas.getContext('2d')!;
      context.fillRect(16, 16, 200, 150);
      const stream = canvas.captureStream(30);
      const refresh = window.setInterval(() => context.fillRect(16, 16, 200, 150), 40);
      const track = stream.getVideoTracks()[0]!;
      const stop = track.stop.bind(track);
      track.stop = () => {
        clearInterval(refresh);
        sessionStorage.setItem('screen-stopped', 'yes');
        stop();
      };
      return stream;
    };
  });
  await page.goto('/?live=1');
  await page.getByRole('main').getByRole('button', { name: 'New Course', exact: true }).click();
  await page.getByRole('textbox', { name: 'Course Name' }).fill('Visual recordings');
  await page.getByRole('button', { name: 'Create Course', exact: true }).click();
  await page.getByText('Slides & Images', { exact: true }).click();
  await page.getByLabel('Choose a slide PDF').setInputFiles({ name: 'deck.pdf', mimeType: 'application/pdf', buffer: twoPagePdf() });
  await page.getByRole('button', { name: 'Add Vocabulary' }).click();
  await expect(page.getByText('Slide vocabulary added to this course.')).toBeVisible();
  const startLecture = await page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first().elementHandle();
  await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
  const deck = page.getByRole('dialog', { name: 'deck.pdf' });
  await expect(deck.getByRole('button', { name: 'Extract Formula' })).toHaveCount(0);
  // Start through the workspace action while the PDF dialog is already open.
  await startLecture!.evaluate((button: HTMLElement) => button.click());
  await expect(page.getByText('Recording started', { exact: true })).toBeVisible();
  await expect(page.getByText('Next recording', { exact: true })).toHaveCount(0);
  await expect(deck.getByRole('button', { name: 'Extract Formula' })).toBeVisible();
  await expect(deck.locator('iframe')).toHaveAttribute('src', /#page=1&view=Fit$/);
  await deck.getByRole('button', { name: 'Read Vocabulary' }).click();
  await expect(deck.getByRole('button', { name: 'Add Vocabulary' })).toBeEnabled();
  // The real capture clock needs a tick before this transition can be distinguished from the initial marker.
  await page.waitForTimeout(1_300);
  await deck.getByRole('button', { name: 'Next slide' }).click();
  await expect(deck.getByRole('status')).toContainText('Slide 2 marked at');
  await deck.getByRole('button', { name: 'Add Vocabulary' }).click();
  await expect(deck.getByRole('status')).toHaveText('No new vocabulary was found.');
  await deck.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('button', { name: /deck\.pdf.*Slide 2/ })).toBeVisible();
  await page.getByRole('button', { name: 'Pause', exact: true }).filter({ visible: true }).first().click();
  await expect(page.getByRole('button', { name: 'Resume', exact: true }).filter({ visible: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Take or Add Photo' })).toBeVisible();
  await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
  await deck.getByRole('button', { name: 'Next slide' }).click();
  await expect(deck.getByRole('status')).toContainText('Slide 2 marked at');
  await deck.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: 'Resume', exact: true }).filter({ visible: true }).first().click();
  await page.getByRole('button', { name: 'Capture Screen' }).click();
  await expect(page.getByRole('button', { name: 'Screen capture.jpg', exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('screen-stopped'))).toBe('yes');
  expect(await page.evaluate(() => sessionStorage.getItem('screen-encoding-quality'))).toBe('0.75');
  await page.getByRole('button', { name: 'Screen capture.jpg', exact: true }).click();
  const image = page.getByRole('dialog', { name: 'Screen capture.jpg' });
  await expect(image.getByRole('img')).toBeVisible();
  await image.getByRole('button', { name: 'Zoom in' }).click();
  await expect(image.getByRole('button', { name: 'Fit to view' })).toBeVisible();
  await image.getByRole('button', { name: 'Extract Code' }).click();
  await expect(image.getByRole('status')).toHaveText('Code added to the notes.');
  await image.getByRole('button', { name: 'Extract Formula' }).click();
  await expect(image.getByRole('status')).toHaveText('Formula added to the notes.');
  const markers = await page.evaluate(() => new Promise<{ slide: number; image: number }>((resolve, reject) => {
    const open = indexedDB.open('keyleaf_lecture_visuals_v1');
    open.onerror = () => reject(new Error('Could not open attachment storage.', { cause: open.error }));
    open.onsuccess = () => {
      const database = open.result;
      const read = database.transaction('visuals', 'readonly').objectStore('visuals').getAll();
      read.onerror = () => { database.close(); reject(new Error('Could not read attachment markers.', { cause: read.error })); };
      read.onsuccess = () => {
        const deck = read.result.find((visual) => visual.kind === 'pdf');
        const screenshot = read.result.find((visual) => visual.kind === 'image');
        database.close();
        resolve({ slide: deck?.markers.find((marker: { page: number }) => marker.page === 2)?.atMs, image: screenshot?.markers[0]?.atMs });
      };
    };
  }));
  expect(markers.slide).toBeGreaterThanOrEqual(750);
  expect(markers.image).toBeGreaterThanOrEqual(markers.slide);
  const notes = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('keyleaf:pc:notebook:v1')!).blocksByLecture).flat());
  expect(notes).toContainEqual(expect.objectContaining({
    type: 'code', contentMd: 'function f() {\n  return 42;\n}', codeLang: 'javascript', audioStartMs: markers.image,
  }));
  expect(notes).toContainEqual(expect.objectContaining({ type: 'math', contentMd: 'E = mc^2', audioStartMs: markers.image }));
  await image.getByRole('button', { name: 'Close', exact: true }).click();
  await page.getByRole('button', { name: /deck\.pdf.*Slide 1/ }).click();
  const slide = deck.getByRole('textbox', { name: 'Slide' });
  await slide.fill('2');
  await deck.getByRole('button', { name: 'Extract Formula' }).click();
  try {
    await expect(slide).toBeDisabled();
    await expect(deck.getByRole('button', { name: 'Go' })).toBeDisabled();
    await slide.evaluate((input: HTMLInputElement) => {
      input.form?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await expect(deck.locator('iframe')).toHaveAttribute('src', /#page=1&view=Fit$/);
  } finally {
    completeDeckExtraction();
  }
  await expect(deck.getByRole('status')).toHaveText('Formula added to the notes.');
  await deck.getByRole('button', { name: 'Close', exact: true }).click();
  const blocks = page.locator('[data-block-id]');
  await expect(blocks.first()).toContainText(/E\s*=\s*m\s*c/);
  expect(await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('keyleaf:pc:notebook:v1')!).blocksByLecture).flat()[0]))
    .toMatchObject({ type: 'math', contentMd: 'E = mc^2', audioStartMs: 0 });
});
