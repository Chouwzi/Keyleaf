import { createServer, request } from 'node:http';
import { expect, test, type Page } from '@playwright/test';
import { preview } from 'vite';
import type { Course } from '../src/bridge-client/types';
import { FILE_SUMMARY_PATH, FILE_SUMMARY_STREAM, type FileSummaryEvent } from '../src/shared/fileSummary.ts';

async function seedSession(page: Page, vietnameseImport = false): Promise<void> {
  await page.addInitScript((useVietnamese) => {
    const key = 'keyleaf:pc:notebook:v1';
    if (useVietnamese) localStorage.setItem('keyleaf.language.v1', 'vi');
    if (localStorage.getItem(key)) return;
    localStorage.setItem(key, JSON.stringify({
      courses: [
        { id: 'course', title: 'Course', colorHex: '#2563eb', glossaryHint: '', createdAt: 1, updatedAt: 1 },
        ...(useVietnamese
          ? [{ id: 'physics', title: 'Vật lý', colorHex: '#7c3aed', glossaryHint: '', createdAt: 2, updatedAt: 2 }]
          : []),
      ] satisfies Course[],
      ...(useVietnamese ? { settings: { theme: 'dark' } } : {}),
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
  }, vietnameseImport);
}

async function openFileSummary(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Export', exact: true }).filter({ visible: true }).click();
  const exportDialog = page.getByRole('dialog', { name: /^Export & Share/ });
  await expect(exportDialog.getByRole('button', { name: 'Copy Notes' })).toBeVisible();
  await expect(exportDialog.getByRole('button', { name: 'Save Note File' })).toBeVisible();
  await exportDialog.getByRole('button', { name: 'Import File & Video' }).click();
  await expect(exportDialog).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'Import File & Video' })).toBeVisible();
}

test('imports into the chosen course in Vietnamese from Home and Course Detail', async ({ page }) => {
  const mobile = (page.viewportSize()?.width ?? 0) < 960;
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await seedSession(page, true);
  let rateLimited = false;
  await page.route('**/__file_summary', (route) => rateLimited
    ? route.fulfill({ status: 429, json: {
      error: 'Gemini has reached its usage limit for file summaries. Try again in about 2 hr.',
    } })
    : route.fulfill({ json: { overview: 'Nội dung mẫu', points: [] } }));
  const importButton = page.getByRole('button', { name: 'Nhập tệp', exact: true }).filter({ visible: true });
  const dialog = page.getByRole('dialog', { name: 'Nhập tệp và video' });
  const fileInput = dialog.locator('input[type=file]');
  const files = [
    { name: 'Handout.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from('docx') },
    { name: 'Slides.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') },
  ];
  const assertCourse = async (title: string, courseId: string) => {
    const found = await page.evaluate((name) => {
      const snapshot = JSON.parse(localStorage.getItem('keyleaf:pc:notebook:v1')!);
      return snapshot.lectures.find((lecture: { title: string }) => lecture.title === name);
    }, title);
    expect(found).toMatchObject({ courseId, status: 'COMPLETED' });
  };

  await page.goto('/?live=1&view=home');
  await importButton.first().click();
  await expect(dialog.getByRole('button', { name: 'Chọn tệp' })).toBeVisible();
  await expect(dialog.getByText(/PDF tối đa 50 MB/)).toBeVisible();
  await dialog.getByRole('combobox', { name: 'Môn học đích' }).click();
  await page.getByRole('option', { name: 'Vật lý', exact: true }).click();
  await expect(dialog.getByText('Tạo một buổi học mới trong môn Vật lý cho mỗi tệp.')).toBeVisible();
  await fileInput.setInputFiles({ name: 'Empty.pdf', mimeType: 'application/pdf', buffer: Buffer.alloc(0) });
  await expect(dialog.getByRole('alert')).toHaveText('Tệp này trống.');
  await fileInput.setInputFiles(files);
  await dialog.getByRole('button', { name: 'Nhập tệp', exact: true }).click();
  await expect(dialog.getByText('Đã nhập 2 tệp.', { exact: true })).toBeVisible();
  await assertCourse('Handout', 'physics');
  await assertCourse('Slides', 'physics');
  await dialog.getByRole('button', { name: 'Đóng', exact: true }).last().click();

  await page.goto('/?live=1&view=course&course=course');
  await importButton.first().click();
  await expect(dialog.getByRole('combobox', { name: 'Môn học đích' })).toHaveCount(0);
  await expect(dialog.getByText('Tạo một buổi học mới trong môn Course cho mỗi tệp.')).toBeVisible();
  await fileInput.setInputFiles({ ...files[0]!, name: 'Course handout.docx' });
  rateLimited = true;
  await dialog.getByRole('button', { name: 'Nhập tệp', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText(
    'Gemini đã đạt giới hạn sử dụng để tóm tắt tệp. Hãy thử lại sau khoảng 2 giờ.',
  );
  rateLimited = false;
  await dialog.getByRole('button', { name: 'Nhập tệp', exact: true }).click();
  await expect(dialog.getByText('Đã nhập 1 tệp.', { exact: true })).toBeVisible();
  await assertCourse('Course handout', 'course');
});

test('imports files from Export, retries failures, and preserves the existing notes', async ({ page }) => {
  if ((page.viewportSize()?.width ?? 0) >= 960) await page.setViewportSize({ width: 1440, height: 900 });
  await seedSession(page);
  const uploads: string[] = [];
  const literalOverview = 'Overview for pdf: [source](https://example.com) and **bold**';
  await page.route('**/__file_summary', (route) => {
    const extension = route.request().headers()['x-keyleaf-file-extension'] ?? '';
    uploads.push(extension);
    if (extension === 'mp4' && uploads.filter((ext) => ext === 'mp4').length === 1) {
      return route.fulfill({ status: 503, json: { error: 'Gemini is busy. Try again later.' } });
    }
    return route.fulfill({ json: { overview: extension === 'pdf' ? literalOverview : 'Overview for ' + extension, points: ['One key point'] } });
  });
  await page.goto('/?live=1');
  const main = page.getByRole('main');
  await expect(main.getByText('Original note kept')).toBeVisible();
  await openFileSummary(page);

  const dialog = page.getByRole('dialog', { name: 'Import File & Video' });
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
  await expect(main.getByText(literalOverview, { exact: true })).toBeVisible();
  await expect(main.locator('a[href="https://example.com"]')).toHaveCount(0);
  await expect(main.getByText('Overview for mp4')).toBeVisible();
  await expect(main.getByText('Original note kept')).toBeVisible();
  await page.reload();
  await expect(main.getByText(literalOverview, { exact: true })).toHaveCount(1);
  await expect(main.locator('a[href="https://example.com"]')).toHaveCount(0);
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
  await openFileSummary(page);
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

test('leaves the file summary route off in preview by default', async ({ request }) => {
  const response = await request.post(FILE_SUMMARY_PATH, {
    headers: { 'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf' },
    data: Buffer.from('sample'),
  });
  expect(response.status()).toBe(404);
});

test('imports through the real Vite preview endpoint when opted in', async ({ page }) => {
  const originalFetch = globalThis.fetch;
  const originalOptIn = process.env.E2E_ALLOW_LOCAL_AI_PROXY;
  const originalApiKey = process.env.GEMINI_API_KEY;
  const providerInputs: unknown[] = [];
  process.env.E2E_ALLOW_LOCAL_AI_PROXY = '1';
  process.env.GEMINI_API_KEY = 'preview-test-key';
  globalThis.fetch = async (input, init) => {
    if (String(input) !== 'https://generativelanguage.googleapis.com/v1beta/interactions') {
      return originalFetch(input, init);
    }
    providerInputs.push(JSON.parse(String(init?.body)).input[1]);
    return Response.json({
      status: 'completed',
      steps: [{
        type: 'model_output',
        content: [{ type: 'text', text: JSON.stringify({
          overview: 'Preview summary with [literal text]',
          points: ['Upload passed through the preview server'],
        }) }],
      }],
    });
  };
  let server: Awaited<ReturnType<typeof preview>> | undefined;
  try {
    server = await preview({ logLevel: 'silent', preview: { host: '127.0.0.1', port: 0, strictPort: true } });
    const address = server.httpServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP preview server address.');
    const previewUrl = 'http://127.0.0.1:' + address.port;

    const differentOrigin = address.port === 5173 ? 'http://127.0.0.1:4173' : 'http://127.0.0.1:5173';
    const proxyResponse = await page.request.post(previewUrl + '/__ai_proxy', {
      headers: { Origin: differentOrigin, 'Sec-Fetch-Site': 'same-site' },
      data: { targetUrl: 'https://example.test/v1/chat/completions' },
    });
    expect(proxyResponse.status()).toBe(403);
    const summaryResponse = await page.request.post(previewUrl + FILE_SUMMARY_PATH, {
      headers: {
        'Content-Type': 'application/octet-stream', 'X-Keyleaf-File-Extension': 'pdf', 'X-Keyleaf-Proxy-Hop': '1',
      },
      data: Buffer.from('preview fixture'),
    });
    expect(summaryResponse.status()).toBe(403);
    expect(providerInputs).toHaveLength(0);

    await seedSession(page);
    await page.goto(previewUrl + '/?live=1');
    await openFileSummary(page);
    const dialog = page.getByRole('dialog', { name: 'Import File & Video' });
    const document = Buffer.from('%PDF-1.4\nPreview fixture');
    await dialog.locator('input[type=file]').setInputFiles({
      name: 'lecture_01.pdf', mimeType: 'application/pdf', buffer: document,
    });
    await dialog.getByRole('button', { name: 'Summarize' }).click();
    await expect(dialog.getByText('Added to notes', { exact: true })).toBeVisible();
    await dialog.getByRole('button', { name: 'Close' }).last().click();
    await expect(page.getByRole('main').getByText('Preview summary with [literal text]')).toBeVisible();
    expect(providerInputs).toEqual([{ type: 'document', mime_type: 'application/pdf', data: document.toString('base64') }]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalOptIn === undefined) delete process.env.E2E_ALLOW_LOCAL_AI_PROXY;
    else process.env.E2E_ALLOW_LOCAL_AI_PROXY = originalOptIn;
    if (originalApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalApiKey;
    await server?.close();
  }
});

test('shows PDF model fallback and video extraction progress before the summaries finish', async ({ page, baseURL }) => {
  test.setTimeout(45_000);
  if (!baseURL) throw new Error('Expected a local web URL.');
  const appOrigin = new URL(baseURL).origin;
  let switchPdfModel!: () => void;
  let finishPdf!: () => void;
  let finishVideo!: () => void;
  const pdfFallback = new Promise<void>((resolve) => { switchPdfModel = resolve; });
  const pdfReady = new Promise<void>((resolve) => { finishPdf = resolve; });
  const videoReady = new Promise<void>((resolve) => { finishVideo = resolve; });
  const proxy = createServer((req, res) => {
    if (req.url !== FILE_SUMMARY_PATH) {
      const target = new URL(req.url ?? '/', appOrigin);
      if (target.origin !== appOrigin) {
        res.writeHead(400).end();
        return;
      }
      const upstream = request(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (result) => {
        res.writeHead(result.statusCode ?? 502, result.headers);
        result.pipe(res);
      });
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
      return;
    }
    req.resume();
    req.once('end', () => {
      const video = req.headers['x-keyleaf-file-extension'] === 'mp4';
      const event: FileSummaryEvent = video
        ? { type: 'progress', progress: { stage: 'extracting', percent: 38 } }
        : { type: 'progress', progress: { stage: 'summarizing' } };
      res.writeHead(200, { 'Content-Type': FILE_SUMMARY_STREAM, 'X-Content-Type-Options': 'nosniff' });
      res.write(JSON.stringify(event) + '\n');
      if (!video) void pdfFallback.then(() => {
        const fallback: FileSummaryEvent = { type: 'progress', progress: { stage: 'switchingModel' } };
        if (!res.destroyed) res.write(JSON.stringify(fallback) + '\n');
      });
      void (video ? videoReady : pdfReady).then(() => {
        const summary: FileSummaryEvent = {
          type: 'result', summary: { overview: video ? 'Video audio summary' : 'PDF summary', points: [] },
        };
        if (!res.destroyed) res.end(JSON.stringify(summary) + '\n');
      });
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  try {
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Expected a browser test port.');
    await seedSession(page);
    await page.goto('http://127.0.0.1:' + address.port + '/?live=1');
    await openFileSummary(page);
    const dialog = page.getByRole('dialog', { name: 'Import File & Video' });
    await dialog.locator('input[type=file]').setInputFiles([
      { name: 'lecture.pdf', mimeType: 'application/pdf', buffer: Buffer.from('pdf') },
      { name: 'lecture.mp4', mimeType: 'video/mp4', buffer: Buffer.from('video') },
    ]);
    await dialog.getByRole('button', { name: 'Summarize' }).click();
    const pdfProgress = dialog.getByRole('progressbar', { name: 'Summarizing notes: lecture.pdf' });
    await expect(pdfProgress).toBeVisible();
    await expect(pdfProgress).not.toHaveAttribute('aria-valuenow');
    await expect(dialog.getByText('Waiting', { exact: true })).toBeVisible();
    switchPdfModel();
    await expect(dialog.getByRole('progressbar', { name: 'Trying another AI model: lecture.pdf' })).toBeVisible();
    finishPdf();
    const videoProgress = dialog.getByRole('progressbar', { name: 'Extracting audio: lecture.mp4' });
    await expect(videoProgress).toHaveAttribute('aria-valuenow', '38');
    await expect(dialog.getByText('Extracting audio · 38%')).toBeVisible();
    finishVideo();
    await expect(dialog.getByText('Added to notes', { exact: true })).toHaveCount(2);
  } finally {
    switchPdfModel();
    finishPdf();
    finishVideo();
    await new Promise<void>((resolve) => {
      proxy.close(() => resolve());
      proxy.closeAllConnections();
    });
  }
});
