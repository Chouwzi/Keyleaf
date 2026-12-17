import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, type Page, type Route } from '@playwright/test';

const CHROME_EXT_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../chrome-extension',
);

const IDB_NAME = 'keyleaf_lecture_visuals_v1';
const NOTEBOOK_KEY = 'keyleaf:pc:notebook:v1';
const SECRETS_KEY = 'keyleaf:pc:secrets:v1';
const SERVICE_MODE_KEY = 'keyleaf:service_mode:v1';

interface FourStoreCounts {
  version: number;
  stores: string[];
  visuals: number;
  files: number;
  captures: number;
  captureFiles: number;
}

function readFourStoreCounts(page: Page): Promise<FourStoreCounts> {
  return page.evaluate(
    (dbName) =>
      new Promise<FourStoreCounts>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => reject(req.error ?? new Error('Could not open IDB'));
        req.onsuccess = () => {
          const db = req.result;
          const stores = Array.from(db.objectStoreNames).sort();
          const hasV2 = stores.includes('captures') && stores.includes('capture_files');
          const scope = hasV2 ? ['visuals', 'files', 'captures', 'capture_files'] : ['visuals', 'files'];
          const tx = db.transaction(scope, 'readonly');
          const visuals = tx.objectStore('visuals').count();
          const files = tx.objectStore('files').count();
          const captures = hasV2 ? tx.objectStore('captures').count() : null;
          const captureFiles = hasV2 ? tx.objectStore('capture_files').count() : null;
          tx.oncomplete = () => {
            const version = db.version;
            db.close();
            resolve({
              version,
              stores,
              visuals: visuals.result,
              files: files.result,
              captures: captures ? captures.result : -1,
              captureFiles: captureFiles ? captureFiles.result : -1,
            });
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error ?? new Error('IDB count aborted'));
          };
        };
      }),
    IDB_NAME,
  );
}

function readCaptureBytesFromIdb(page: Page, assetId: string): Promise<number[] | null> {
  return page.evaluate(
    ({ dbName, id }) =>
      new Promise<number[] | null>((resolve, reject) => {
        const req = indexedDB.open(dbName);
        req.onerror = () => reject(req.error ?? new Error('Could not open IDB'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['capture_files'], 'readonly');
          const getReq = tx.objectStore('capture_files').get(id);
          tx.oncomplete = () => {
            db.close();
            const record = getReq.result as { bytes?: ArrayBuffer } | ArrayBuffer | undefined;
            const buf = record instanceof ArrayBuffer ? record : record?.bytes;
            if (!buf) {
              resolve(null);
              return;
            }
            resolve(Array.from(new Uint8Array(buf)));
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error ?? new Error('Read aborted'));
          };
        };
      }),
    { dbName: IDB_NAME, id: assetId },
  );
}

function hasValidWebpMagic(bytes: readonly number[]): boolean {
  return (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  );
}

function hasValidJpegMagic(bytes: readonly number[]): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

function extractBase64ImagesFromRequestBody(bodyText: string): Buffer[] {
  const images: Buffer[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return images;
  }

  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    // Hosted /v1/synthesis/visual_grounding: { frames: [{ base64, mimeType }] }
    if (typeof obj['base64'] === 'string' && obj['base64'].length > 16) {
      images.push(Buffer.from(obj['base64'], 'base64'));
    }
    // Gemini native REST: { inline_data: { mime_type, data } } or { inlineData: { mimeType, data } }
    const inlineData = (obj['inline_data'] ?? obj['inlineData']) as Record<string, unknown> | undefined;
    if (inlineData && typeof inlineData['data'] === 'string' && inlineData['data'].length > 16) {
      images.push(Buffer.from(inlineData['data'], 'base64'));
    }
    // OpenAI-compat: { image_url: { url: 'data:image/webp;base64,...' } }
    const imageUrl = obj['image_url'] as Record<string, unknown> | undefined;
    if (imageUrl && typeof imageUrl['url'] === 'string') {
      const match = imageUrl['url'].match(/^data:image\/(?:webp|jpeg);base64,(.+)$/i);
      if (match?.[1]) {
        images.push(Buffer.from(match[1], 'base64'));
      }
    }
    for (const value of Object.values(obj)) {
      if (value && typeof value === 'object') visit(value);
    }
  };
  visit(parsed);
  return images;
}

test('upgrades real IDB v1 to v2, preserves v1 attachments, renders [Problem | Solved | Updated], blurs raw IDB bytes, undoes, and cascades 4-store lecture delete', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  // Same-origin blank staging document so real IDB v1 exists strictly BEFORE Keyleaf opens v2.
  await page.route('**/__sqc_seed_v1', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><body>sqc-v1-seed</body></html>',
    }),
  );

  await page.goto('/__sqc_seed_v1');

  await page.evaluate(
    async ({ dbName, notebookKey }) => {
      // 1. Delete any stale DB and seed genuine IDB v1 (`visuals` + `files` only)
      await new Promise<void>((resolve, reject) => {
        const del = indexedDB.deleteDatabase(dbName);
        del.onsuccess = () => resolve();
        del.onerror = () => reject(del.error);
        del.onblocked = () => resolve();
      });

      const pdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n').buffer;
      await new Promise<void>((resolve, reject) => {
        const open = indexedDB.open(dbName, 1);
        open.onupgradeneeded = () => {
          const db = open.result;
          db.createObjectStore('visuals', { keyPath: 'id' }).createIndex('collection', 'collection');
          db.createObjectStore('files');
        };
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction(['visuals', 'files'], 'readwrite');
          tx.objectStore('visuals').put({
            id: 'vis_v1_pdf',
            collection: 'lec_sqc',
            kind: 'pdf',
            name: 'DeckV1.pdf',
            extension: 'pdf',
            mimeType: 'application/pdf',
            markers: [{ page: 1, atMs: 0 }],
          });
          tx.objectStore('files').put(pdfBytes, 'vis_v1_pdf');
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      });

      // 2. Seed notebook with Question paragraph + 3-revision screen_capture block
      const payload = {
        schemaVersion: 1,
        entityId: 'ent_q2',
        artifactType: 'question_exercise',
        title: 'Question 2: Quadratic Roots',
        ocrSummary: 'Solve x^2 - 5x + 6 = 0 for Student ID 99182.',
        anchorBlockId: 'blk_q2_text',
        utteranceTimestampMs: 92_000,
        revisions: [
          {
            revId: 'rev_1',
            state: 'prompt',
            capturedAtMs: 91_500,
            cropAssetRef: 'cap_crop_1',
            fullStageAssetRef: 'cap_full_1',
            stageBox2d: [50, 100, 950, 900],
            targetBox2d: [180, 160, 520, 820],
            dHash: '0123456789abcdef',
            clarityScore: 0.9,
            confidence: 0.94,
          },
          {
            revId: 'rev_2',
            state: 'solved_annotated',
            capturedAtMs: 120_000,
            cropAssetRef: 'cap_crop_2',
            fullStageAssetRef: 'cap_full_2',
            stageBox2d: [65, 115, 965, 915],
            targetBox2d: [185, 165, 525, 825],
            dHash: 'fedcba9876543210',
            clarityScore: 0.93,
            confidence: 0.96,
          },
          {
            revId: 'rev_3',
            state: 'corrected',
            capturedAtMs: 690_000,
            cropAssetRef: 'cap_crop_3',
            fullStageAssetRef: 'cap_full_3',
            stageBox2d: [0, 0, 300, 300],
            targetBox2d: [20, 20, 260, 260],
            dHash: '1122334455667788',
            clarityScore: 0.95,
            confidence: 0.97,
          },
        ],
      };

      localStorage.setItem(
        notebookKey,
        JSON.stringify({
          revision: 1,
          courses: [
            {
              id: 'course_sqc',
              title: 'Linear Algebra',
              glossaryHint: '',
              colorHex: '#2563eb',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          lectures: [
            {
              id: 'lec_sqc',
              courseId: 'course_sqc',
              title: 'Lecture 4: Eigenvalues',
              startedAt: 1,
              endedAt: 720_000,
              durationMs: 720_000,
              audioPath: '',
              status: 'COMPLETED',
            },
          ],
          activeCourseId: 'course_sqc',
          activeLectureId: 'lec_sqc',
          blocksByLecture: {
            lec_sqc: [
              {
                id: 'blk_q2_text',
                lectureId: 'lec_sqc',
                sortKey: 'a0',
                type: 'paragraph',
                contentMd: 'Question 2: Solve x^2 - 5x + 6 = 0.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 90_000,
                audioEndMs: 95_000,
                status: 'stable',
                supersededBy: null,
                revision: 1,
                updatedAt: 1,
              },
              {
                id: 'blk_cap_q2',
                lectureId: 'lec_sqc',
                sortKey: 'a1',
                type: 'code',
                contentMd: JSON.stringify(payload),
                codeLang: 'screen_capture',
                calloutKind: null,
                audioStartMs: 92_000,
                audioEndMs: 92_000,
                status: 'stable',
                supersededBy: null,
                revision: 1,
                updatedAt: 2,
              },
            ],
          },
        }),
      );
    },
    { dbName: IDB_NAME, notebookKey: NOTEBOOK_KEY },
  );

  // Confirm DB starts strictly at v1 with 2 stores before app boot
  const beforeUpgrade = await readFourStoreCounts(page);
  expect(beforeUpgrade.version).toBe(1);
  expect(beforeUpgrade.stores).toEqual(['files', 'visuals']);
  expect(beforeUpgrade.visuals).toBe(1);
  expect(beforeUpgrade.files).toBe(1);

  // Boot app -> triggers real browser IDB v1 -> v2 upgrade!
  await page.goto('/?live=1');
  await expect(page.getByText('Question 2: Quadratic Roots')).toBeVisible();

  // Verify real browser IDB v1 -> v2 upgrade preserved v1 attachment with zero errors
  await expect.poll(() => readFourStoreCounts(page)).toMatchObject({
    version: 2,
    stores: ['capture_files', 'captures', 'files', 'visuals'],
    visuals: 1,
    files: 1,
  });

  // Render real Chromium WebP images via HTMLCanvasElement and store into upgraded v2 IDB
  const seedWebpCaptures = async () => {
    await page.evaluate(async (dbName) => {
      const renderSlideWebp = async (bg: string, fg: string, label: string, w: number, h: number) => {
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = fg;
        ctx.fillRect(24, 24, w - 48, 36);
        ctx.font = 'bold 28px sans-serif';
        ctx.fillText(label, 36, Math.round(h / 2));
        for (let i = 0; i < 6; i += 1) {
          ctx.fillRect(36 + i * 64, h - 68, 42, 34);
        }
        const blob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob null'))), 'image/webp', 0.9);
        });
        const bytes = await blob.arrayBuffer();
        return { bytes, mimeType: 'image/webp' as const, width: w, height: h };
      };

      const assets = [
        { id: 'cap_crop_1', revId: 'rev_1', role: 'crop', bg: '#ffffff', fg: '#1e3a8a', text: 'Problem: x^2-5x+6=0', w: 480, h: 270 },
        { id: 'cap_full_1', revId: 'rev_1', role: 'full_stage', bg: '#f8fafc', fg: '#0f172a', text: 'Full Slide Problem', w: 640, h: 360 },
        { id: 'cap_crop_2', revId: 'rev_2', role: 'crop', bg: '#eff6ff', fg: '#047857', text: 'Solved: x=2, x=3', w: 480, h: 270 },
        { id: 'cap_full_2', revId: 'rev_2', role: 'full_stage', bg: '#ecfdf5', fg: '#065f46', text: 'Full Slide Solved', w: 640, h: 360 },
        { id: 'cap_crop_3', revId: 'rev_3', role: 'crop', bg: '#fef3c7', fg: '#92400e', text: 'Updated: Verify roots', w: 480, h: 270 },
        { id: 'cap_full_3', revId: 'rev_3', role: 'full_stage', bg: '#fffbeb', fg: '#78350f', text: 'Full Slide Updated', w: 640, h: 360 },
      ];

      const rendered = await Promise.all(
        assets.map(async (item) => ({
          item,
          data: await renderSlideWebp(item.bg, item.fg, item.text, item.w, item.h),
        })),
      );

      await new Promise<void>((resolve, reject) => {
        const req = indexedDB.open(dbName, 2);
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(['captures', 'capture_files'], 'readwrite');
          for (const { item, data } of rendered) {
            tx.objectStore('captures').put({
              id: item.id,
              lectureId: 'lec_sqc',
              entityId: 'ent_q2',
              revId: item.revId,
              role: item.role,
              mimeType: data.mimeType,
              width: data.width,
              height: data.height,
              byteLength: data.bytes.byteLength,
              createdAt: 1_000,
              syncedAt: null,
            });
            tx.objectStore('capture_files').put({ id: item.id, bytes: data.bytes });
          }
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onabort = () => {
            db.close();
            reject(tx.error);
          };
        };
      });
    }, IDB_NAME);
  };

  await seedWebpCaptures();
  await page.reload();

  // Verify v1 PDF attachment survived upgrade and reload
  await page.getByText(/^Slides & Images/).click();
  await expect(page.getByRole('button', { name: /DeckV1\.pdf/ })).toBeVisible();
  await page.getByText(/^Slides & Images/).click();

  // Verify inline ScreenCaptureBlockNode rendered directly beneath question block
  const card = page.locator('[data-block-id="blk_cap_q2"]');
  await expect(card).toBeVisible();
  const img = card.locator('.vn-sc-image');
  await expect(img).toBeVisible();
  await expect
    .poll(() => img.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);

  // Verify [Problem | Solved | Updated] tabs & >= 44px touch targets
  const problemTab = card.getByRole('tab', { name: 'Problem', exact: true });
  const solvedTab = card.getByRole('tab', { name: 'Solved', exact: true });
  const updatedTab = card.getByRole('tab', { name: 'Updated', exact: true });
  await expect(problemTab).toBeVisible();
  await expect(solvedTab).toBeVisible();
  await expect(updatedTab).toBeVisible();

  for (const control of [
    problemTab,
    solvedTab,
    updatedTab,
    card.getByRole('button', { name: 'View full slide' }),
    card.getByRole('button', { name: 'Blur capture' }),
    card.getByRole('button', { name: 'Undo capture' }),
  ]) {
    const box = await control.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThanOrEqual(43.5);
    expect(box!.height).toBeGreaterThanOrEqual(43.5);
  }

  // Switch tabs & verify .vn-ts-chip updates and seeks audio cleanly
  await problemTab.click();
  await expect(problemTab).toHaveAttribute('aria-selected', 'true');
  const tsChip = card.locator('.vn-ts-chip');
  await expect(tsChip).toHaveText('01:32');
  await tsChip.click();

  await solvedTab.click();
  await expect(solvedTab).toHaveAttribute('aria-selected', 'true');
  await expect(tsChip).toHaveText('02:00');

  // Keyboard arrow navigation between tabs
  await solvedTab.focus();
  await page.keyboard.press('ArrowRight');
  await expect(updatedTab).toBeFocused();
  await expect(updatedTab).toHaveAttribute('aria-selected', 'true');
  await expect(tsChip).toHaveText('11:30');

  // View full slide modal -> Escape closes & restores focus
  const viewFullBtn = card.getByRole('button', { name: 'View full slide' });
  await viewFullBtn.click();
  const fullDialog = page.getByRole('dialog', { name: 'Question 2: Quadratic Roots' });
  await expect(fullDialog).toBeVisible();
  const fullImg = fullDialog.locator('.vn-sc-lightbox-image');
  await expect
    .poll(() => fullImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);
  await page.keyboard.press('Escape');
  await expect(fullDialog).toHaveCount(0);
  await expect(viewFullBtn).toBeFocused();

  // Reload persistence check
  await page.reload();
  await expect(card.locator('.vn-sc-image')).toBeVisible();
  await expect
    .poll(() => card.locator('.vn-sc-image').evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);

  // Snapshot raw bytes BEFORE real Canvas Blur
  const beforeCrop1 = await readCaptureBytesFromIdb(page, 'cap_crop_1');
  const beforeFull1 = await readCaptureBytesFromIdb(page, 'cap_full_1');
  const beforeCrop2 = await readCaptureBytesFromIdb(page, 'cap_crop_2');
  const beforeFull2 = await readCaptureBytesFromIdb(page, 'cap_full_2');
  const beforeCrop3 = await readCaptureBytesFromIdb(page, 'cap_crop_3');
  expect(beforeCrop1 && hasValidWebpMagic(beforeCrop1)).toBe(true);
  expect(beforeFull1 && hasValidWebpMagic(beforeFull1)).toBe(true);
  expect(beforeCrop2 && hasValidWebpMagic(beforeCrop2)).toBe(true);
  expect(beforeFull2 && hasValidWebpMagic(beforeFull2)).toBe(true);
  expect(beforeCrop3 && hasValidWebpMagic(beforeCrop3)).toBe(true);

  // Switch to Problem tab -> click Blur -> real Canvas pixelation mutates EVERY revision's crop & full_stage (including full-stage margins & non-overlapping rev_3) and scrubs title + ocrSummary!
  await card.getByRole('tab', { name: 'Problem', exact: true }).click();
  await card.getByRole('button', { name: 'Blur capture' }).click();
  await expect(card.getByText('Blurred', { exact: true })).toBeVisible();
  await expect(card.getByText('Blurred screen capture', { exact: true })).toBeVisible();
  await expect(card).not.toContainText('99182');
  await expect(card).not.toContainText('Question 2: Quadratic Roots');

  // Verify raw bytes in IDB actually mutated across ALL revisions (crop & full_stage) and remain valid WebP/JPEG
  const afterCrop1 = await readCaptureBytesFromIdb(page, 'cap_crop_1');
  const afterFull1 = await readCaptureBytesFromIdb(page, 'cap_full_1');
  const afterCrop2 = await readCaptureBytesFromIdb(page, 'cap_crop_2');
  const afterFull2 = await readCaptureBytesFromIdb(page, 'cap_full_2');
  const afterCrop3 = await readCaptureBytesFromIdb(page, 'cap_crop_3');
  const afterFull3 = await readCaptureBytesFromIdb(page, 'cap_full_3');

  expect(afterCrop1 && (hasValidWebpMagic(afterCrop1) || hasValidJpegMagic(afterCrop1))).toBe(true);
  expect(afterFull1 && (hasValidWebpMagic(afterFull1) || hasValidJpegMagic(afterFull1))).toBe(true);
  expect(afterCrop2 && (hasValidWebpMagic(afterCrop2) || hasValidJpegMagic(afterCrop2))).toBe(true);
  expect(afterFull2 && (hasValidWebpMagic(afterFull2) || hasValidJpegMagic(afterFull2))).toBe(true);
  expect(afterCrop3 && (hasValidWebpMagic(afterCrop3) || hasValidJpegMagic(afterCrop3))).toBe(true);
  expect(afterFull3 && (hasValidWebpMagic(afterFull3) || hasValidJpegMagic(afterFull3))).toBe(true);
  expect(Buffer.compare(Buffer.from(beforeCrop1!), Buffer.from(afterCrop1!))).not.toBe(0);
  expect(Buffer.compare(Buffer.from(beforeFull1!), Buffer.from(afterFull1!))).not.toBe(0);
  expect(Buffer.compare(Buffer.from(beforeCrop2!), Buffer.from(afterCrop2!))).not.toBe(0);
  expect(Buffer.compare(Buffer.from(beforeFull2!), Buffer.from(afterFull2!))).not.toBe(0);
  expect(Buffer.compare(Buffer.from(beforeCrop3!), Buffer.from(afterCrop3!))).not.toBe(0);

  // Verify localStorage payload has redacted: true, scrubbed title, ocrSummary: '', and status: 'user_locked'
  const storedAfterBlur = await page.evaluate((key) => {
    const nb = JSON.parse(localStorage.getItem(key)!) as {
      blocksByLecture: Record<string, Array<{ id: string; status: string; contentMd: string }>>;
    };
    return nb.blocksByLecture['lec_sqc']?.find((b) => b.id === 'blk_cap_q2') ?? null;
  }, NOTEBOOK_KEY);
  expect(storedAfterBlur).not.toBeNull();
  expect(storedAfterBlur!.status).toBe('user_locked');
  expect(storedAfterBlur!.contentMd).not.toContain('99182');
  expect(storedAfterBlur!.contentMd).not.toContain('Question 2: Quadratic Roots');
  expect(JSON.parse(storedAfterBlur!.contentMd)).toMatchObject({
    redacted: true,
    title: 'Blurred screen capture',
    ocrSummary: '',
  });

  // Click Undo -> removes even a user_locked blurred capture block AND cleans its IDB blobs!
  await card.getByRole('button', { name: 'Undo capture' }).click();
  await expect(card).toHaveCount(0);
  await expect.poll(() => readFourStoreCounts(page)).toMatchObject({
    visuals: 1,
    files: 1,
    captures: 0,
    captureFiles: 0,
  });

  // Re-seed capture assets on lec_sqc, then delete the lecture -> ALL 4 IDB stores drop to 0 rows!
  await seedWebpCaptures();
  await expect.poll(() => readFourStoreCounts(page)).toMatchObject({
    visuals: 1,
    files: 1,
    captures: 6,
    captureFiles: 6,
  });

  await page.goto('/?live=1&view=course&course=course_sqc');
  await page.getByRole('button', { name: /Delete.*Lecture 4/i }).first().click().catch(async () => {
    // Fallback to lecture action menu button when delete is inside a menu
    await page.getByRole('button', { name: /Lecture 4: Eigenvalues/i }).first().hover();
    await page.getByRole('button', { name: /Delete/i }).first().click();
  });
  const confirmDialog = page.getByRole('alertdialog');
  await expect(confirmDialog).toBeVisible();
  await confirmDialog.getByRole('button', { name: /Delete/i }).click();

  await expect.poll(() => readFourStoreCounts(page)).toMatchObject({
    visuals: 0,
    files: 0,
    captures: 0,
    captureFiles: 0,
  });

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('drives real canvas.captureStream(5) + AudioContext through getDisplayMedia, validates Snap Now a11y/reduced-motion, and intercepts outbound WebP vision calls', async ({
  page,
  browserName,
}) => {
  test.skip(
    browserName === 'webkit',
    'Desktop getDisplayMedia meeting capture is exercised on Chromium.',
  );

  await page.emulateMedia({ reducedMotion: 'reduce' });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const interceptedVisionUrls: string[] = [];
  const interceptedWebpCount = { count: 0 };
  let maxInterceptedVisionBytes = 0;

  const handleOutboundAiRoute = async (route: Route) => {
    const url = route.request().url();
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);

    if (images.length > 0 || url.includes('visual_grounding')) {
      interceptedVisionUrls.push(url);
      for (const imgBuf of images) {
        expect(
          imgBuf.byteLength,
          `Outbound vision image to ${url} must be <= 600 KiB`,
        ).toBeLessThanOrEqual(600 * 1024);
        maxInterceptedVisionBytes = Math.max(maxInterceptedVisionBytes, imgBuf.byteLength);
        const arr = Array.from(imgBuf);
        expect(
          hasValidWebpMagic(arr) || hasValidJpegMagic(arr),
          `Outbound vision request to ${url} must contain real RIFF....WEBP or JPEG bytes`,
        ).toBe(true);
        if (hasValidWebpMagic(arr)) {
          interceptedWebpCount.count += 1;
        }
      }

      const groundingJson = {
        selected_frame_index: 0,
        is_capturable_artifact: true,
        visual_adds_value: true,
        artifact_type: 'question_exercise',
        entity_action: 'create_new',
        canonical_label: 'Question 1: Eigenvalues',
        ocr_summary: 'Find all eigenvalues of matrix A = [[2,1],[1,2]].',
        stage_box_2d: [40, 60, 960, 940],
        target_box_2d: [140, 120, 640, 880],
        content_state: 'prompt',
        matched_entity_id: null,
        visible_items_count: 1,
        needs_zoom_refine: false,
        confidence: 0.94,
      };

      if (url.includes('/v1/synthesis/')) {
        await route.fulfill({ json: { ok: true, result: groundingJson } });
        return;
      }
      if (url.includes('/v1beta/models/')) {
        await route.fulfill({
          json: {
            candidates: [
              { content: { parts: [{ text: JSON.stringify(groundingJson) }] } },
            ],
            usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 60 },
          },
        });
        return;
      }
      await route.fulfill({
        json: {
          choices: [{ message: { content: JSON.stringify(groundingJson) } }],
        },
      });
      return;
    }

    // Standard audio synthesis route
    const synthPayload = {
      ops: [
        {
          op: 'append',
          tempId: 'q1_tmp',
          type: 'paragraph',
          contentMd: 'Question 1: Find all eigenvalues of matrix A.',
          audioStartMs: 2_000,
          audioEndMs: 6_000,
        },
      ],
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Question 1',
          temporalHint: 'now',
          anchorBlockAlias: 'q1_tmp',
          utteranceOffsetMs: 3_000,
          confidence: 0.92,
        },
      ],
    };
    if (url.includes('/v1beta/models/')) {
      await route.fulfill({
        json: {
          candidates: [
            { content: { parts: [{ text: JSON.stringify(synthPayload) }] } },
          ],
        },
      });
      return;
    }
    await route.fulfill({ json: synthPayload });
  };

  // Intercept real outbound AI URLs (never /__ai_proxy)
  await page.route('**/v1/synthesis/**', handleOutboundAiRoute);
  await page.route('**/v1beta/models/**', handleOutboundAiRoute);
  await page.route('**/chat/completions', handleOutboundAiRoute);

  await page.addInitScript(
    ({ notebookKey, secretsKey, serviceModeKey }) => {
      localStorage.setItem(serviceModeKey, 'personal');
      sessionStorage.setItem(
        secretsKey,
        JSON.stringify({ apiKey: 'test-e2e-vision-key', cfAccessClientSecret: '' }),
      );
      if (!localStorage.getItem(notebookKey)) {
        localStorage.setItem(
          notebookKey,
          JSON.stringify({
            revision: 1,
            courses: [
              {
                id: 'course_meet',
                title: 'Calculus II',
                glossaryHint: '',
                colorHex: '#2563eb',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            lectures: [],
            activeCourseId: 'course_meet',
            activeLectureId: null,
            blocksByLecture: {},
            settings: {
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              liveModel: 'gemini-2.5-flash',
              consolidatorModel: 'gemini-2.5-flash',
            },
          }),
        );
      }

      const makeAudioTrack = async () => {
        const audioCtx = new AudioContext();
        await audioCtx.resume();
        const dest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = 220;
        gain.gain.value = 0.08;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream.getAudioTracks()[0]!;
      };

      navigator.mediaDevices.getUserMedia = async () => {
        const track = await makeAudioTrack();
        return new MediaStream([track]);
      };

      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d')!;
        const drawSlide = (tick: number) => {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#0f172a';
          ctx.font = 'bold 42px sans-serif';
          ctx.fillText('Question 1: Find the eigenvalues of A', 120, 180);
          ctx.font = '32px monospace';
          ctx.fillText('A = [[2, 1], [1, 2]]', 120, 260);
          ctx.fillText('det(A - lambda*I) = 0', 120, 330);
          ctx.fillStyle = tick % 2 === 0 ? '#2563eb' : '#1d4ed8';
          ctx.fillRect(120, 410, 420, 12);
        };
        let frameTick = 0;
        drawSlide(frameTick);
        const videoStream = canvas.captureStream(5);
        const timer = window.setInterval(() => {
          frameTick += 1;
          drawSlide(frameTick);
        }, 200);
        const videoTrack = videoStream.getVideoTracks()[0]!;
        const origGetSettings = videoTrack.getSettings.bind(videoTrack);
        videoTrack.getSettings = () => ({
          ...origGetSettings(),
          width: 1280,
          height: 720,
          frameRate: 5,
          displaySurface: 'browser',
        }) as MediaTrackSettings;
        const origStop = videoTrack.stop.bind(videoTrack);
        videoTrack.stop = () => {
          clearInterval(timer);
          origStop();
        };
        const audioTrack = await makeAudioTrack();
        return new MediaStream([videoTrack, audioTrack]);
      };
    },
    { notebookKey: NOTEBOOK_KEY, secretsKey: SECRETS_KEY, serviceModeKey: SERVICE_MODE_KEY },
  );

  await page.goto('/?live=1');

  // Select Online meeting source in Studio Rail before clicking Start Lecture
  const meetingRadio = page.getByRole('radio', { name: 'Online meeting' }).filter({ visible: true }).first();
  if (await meetingRadio.isVisible().catch(() => false)) {
    await meetingRadio.click();
    await expect(meetingRadio).toHaveAttribute('aria-checked', 'true');
  }

  // Start Meeting Mode capture
  const startBtn = page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first();
  await startBtn.click();

  // If the New Lecture capture mode dialog appears, select Online meeting and confirm
  const modeDialog = page.getByRole('dialog');
  if (await modeDialog.isVisible().catch(() => false)) {
    const meetingOption = modeDialog.getByRole('radio', { name: /Online meeting/i });
    if (await meetingOption.count()) {
      await meetingOption.click();
    } else {
      await modeDialog.getByText(/Online meeting/i).first().click();
    }
    await modeDialog.getByRole('button', { name: /Start/i }).click();
  }

  // Verify SmartCaptureToolbarButton ("Snap Now") renders cleanly in Meeting Mode
  const toolbar = page.locator('[data-smart-capture-toolbar="true"]');
  await expect(toolbar).toBeVisible();
  const snapBtn = toolbar.getByRole('button', { name: 'Snap Now' });
  await expect(snapBtn).toBeVisible();

  // UX-6: Snap Now >= 44x44px, reduced-motion respected, zero horizontal overflow
  const snapBox = await snapBtn.boundingBox();
  expect(snapBox).not.toBeNull();
  expect(snapBox!.width).toBeGreaterThanOrEqual(43.5);
  expect(snapBox!.height).toBeGreaterThanOrEqual(43.5);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth),
  ).toBe(false);
  expect(
    await snapBtn.evaluate((el) => parseFloat(getComputedStyle(el).transitionDuration)),
  ).toBeLessThanOrEqual(0.01);

  // Keyboard focus & Enter activation on Snap Now
  await snapBtn.focus();
  await expect(snapBtn).toBeFocused();
  await page.keyboard.press('Enter');

  // Strictly assert integrated pipeline is wired (no conditional skipping):
  // verify real outbound RIFF....WEBP vision call (<= 600 KiB), genuine high-res crop from 1280x720 canvas,
  // and real IDB v2 persistence of crop + full_stage blobs!
  await expect(toolbar).toHaveAttribute('data-smart-capture-wired', 'true');
  await expect.poll(() => interceptedVisionUrls.length, { timeout: 12_000 }).toBeGreaterThan(0);
  expect(interceptedWebpCount.count).toBeGreaterThan(0);
  expect(maxInterceptedVisionBytes).toBeGreaterThan(0);
  expect(maxInterceptedVisionBytes).toBeLessThanOrEqual(600 * 1024);

  const liveCard = page.locator('[data-screen-capture-card="true"]').first();
  await expect(liveCard).toBeVisible({ timeout: 12_000 });
  await expect(liveCard).toContainText('Question 1: Eigenvalues');
  const liveImg = liveCard.locator('.vn-sc-image');
  await expect(liveImg).toBeVisible();
  await expect
    .poll(() => liveImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);

  // Verify the rendered crop was genuinely cropped at high resolution from the 1280x720 <canvas>
  // (neither an uncropped 1280x720 frame nor a blurry 320x180 sensor thumbnail!)
  const liveImgDims = await liveImg.evaluate((el: HTMLImageElement) => ({
    naturalWidth: el.naturalWidth,
    naturalHeight: el.naturalHeight,
  }));
  expect(liveImgDims.naturalWidth).toBeGreaterThan(400);
  expect(liveImgDims.naturalWidth).toBeLessThan(1200);
  expect(liveImgDims.naturalHeight).toBeGreaterThan(200);
  expect(liveImgDims.naturalHeight).toBeLessThan(650);

  // Verify real browser IDB v2 persisted both crop + full_stage capture assets
  await expect
    .poll(async () => {
      const counts = await readFourStoreCounts(page);
      return counts.captures >= 2 && counts.captureFiles >= 2;
    })
    .toBe(true);

  // End recording cleanly
  const endBtn = page.getByRole('button', { name: 'End', exact: true }).filter({ visible: true }).first();
  if (await endBtn.isVisible().catch(() => false)) {
    await endBtn.click();
    const endAlert = page.getByRole('alertdialog');
    if (await endAlert.isVisible().catch(() => false)) {
      await endAlert.getByRole('button', { name: 'End Lecture', exact: true }).click();
    }
  }

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

const EXT_HOST_HTML = (iframeSrc: string) => `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;display:block;overflow:hidden}</style></head>
<body>
  <iframe id="kl-frame" src="${iframeSrc}" allow="microphone; display-capture"></iframe>
  <script>
    window.__extHost = (() => {
      const EXT_ORIGIN = 'chrome-extension://cpdncineeejjkjfdemcaedklicmohkcl';
      let port = null;
      let readyUrl = null;
      return {
        connect() {
          const iframe = document.getElementById('kl-frame');
          const targetWin = iframe.contentWindow;
          const url = targetWin.location.href;
          return new Promise((resolve, reject) => {
            const channel = new targetWin.MessageChannel();
            port = channel.port1;
            const timer = setTimeout(() => reject(new Error('WORKSPACE_READY timed out')), 8000);
            port.onmessage = (ev) => {
              if (ev.data && ev.data.type === 'WORKSPACE_READY') {
                clearTimeout(timer);
                readyUrl = ev.data.url;
                resolve(ev.data);
              }
            };
            const connectEvt = new targetWin.MessageEvent('message', {
              origin: EXT_ORIGIN,
              source: window,
              data: { type: 'KEYLEAF_WORKSPACE_CONNECT', url },
              ports: [channel.port2],
            });
            targetWin.dispatchEvent(connectEvt);
          });
        },
        send(msg) {
          if (!port) throw new Error('Extension port not connected');
          port.postMessage(msg);
        },
        async sendStageFrame(opts) {
          if (!port) throw new Error('Extension port not connected');
          const w = opts.width || 1280;
          const h = opts.height || 720;
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = opts.bg || '#ffffff';
          ctx.fillRect(0, 0, w, h);
          ctx.fillStyle = opts.accent || '#1d4ed8';
          ctx.fillRect(60, 48, w - 120, 64);
          ctx.fillStyle = opts.fg || '#0f172a';
          ctx.font = 'bold 46px sans-serif';
          ctx.fillText(opts.title || 'Slide Title', 96, 220);
          ctx.font = '34px monospace';
          ctx.fillText(opts.subtitle || 'det(A) = ad - bc', 96, 310);
          ctx.fillText(opts.line2 || 'Find A^{-1} when det(A) != 0', 96, 380);
          for (let i = 0; i < 6; i += 1) {
            ctx.fillRect(96 + i * 160, 470, 96, 48);
          }
          const blob = await new Promise((resolve, reject) => {
            canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/webp', 0.85);
          });
          const encodedBuffer = await blob.arrayBuffer();
          const origByteLength = encodedBuffer.byteLength;
          port.postMessage(
            {
              source: 'keyleaf-meet-extension',
              type: 'MEET_STAGE_FRAME',
              frame: {
                frameId: opts.frameId || 'ext_frame_1',
                provider: opts.provider || 'youtube',
                stageSource: opts.stageSource || 'video',
                capturedAtMs: opts.capturedAtMs || Date.now(),
                width: w,
                height: h,
                sourceWidth: w,
                sourceHeight: h,
                mimeType: 'image/webp',
                encodedBuffer,
                byteLength: origByteLength,
                dHash: opts.dHash || '0123456789abcdef',
                coreDHash: opts.coreDHash || '0123456789abcdef',
                stageRectNorm: opts.stageRectNorm || [80, 40, 840, 780],
                stageRectReliable: opts.stageRectReliable !== false,
                nonChatterMad: opts.nonChatterMad ?? 0.2,
                isSettled: opts.isSettled !== false,
                chatterTileRatio: 0,
                captureEpoch: opts.captureEpoch ?? 1,
                videoId: opts.videoId || 'ytVidE2E',
              },
            },
            [encodedBuffer],
          );
          return { transferred: encodedBuffer.byteLength === 0, origByteLength };
        },
        getReadyUrl() {
          return readyUrl;
        },
      };
    })();
  </script>
</body>
</html>`;

async function seedCleanExtTestEnv(
  page: Page,
  options: {
    courseTitle: string;
    displayTrackLabel?: string;
    displaySlideTitle?: string;
    displayBg?: string;
    displayAccent?: string;
  },
): Promise<void> {
  await page.addInitScript(
    ({ notebookKey, secretsKey, serviceModeKey, dbName, opts }) => {
      if (window.top === window) {
        try {
          indexedDB.deleteDatabase(dbName);
        } catch {
          // Ignore delete errors
        }
      }
      localStorage.setItem(serviceModeKey, 'personal');
      sessionStorage.setItem(
        secretsKey,
        JSON.stringify({ apiKey: 'test-e2e-vision-key', cfAccessClientSecret: '' }),
      );
      if (!localStorage.getItem(notebookKey)) {
        localStorage.setItem(
          notebookKey,
          JSON.stringify({
            revision: 1,
            courses: [
              {
                id: 'course_ext',
                title: opts.courseTitle,
                glossaryHint: '',
                colorHex: '#2563eb',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            lectures: [],
            activeCourseId: 'course_ext',
            activeLectureId: null,
            blocksByLecture: {},
            settings: {
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              liveModel: 'gemini-2.5-flash',
              consolidatorModel: 'gemini-2.5-flash',
            },
          }),
        );
      }

      const makeAudioTrack = async () => {
        const audioCtx = new AudioContext();
        await audioCtx.resume();
        const dest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = 210;
        gain.gain.value = 0.06;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream.getAudioTracks()[0]!;
      };

      navigator.mediaDevices.getUserMedia = async () => {
        const track = await makeAudioTrack();
        return new MediaStream([track]);
      };

      if (opts.displayTrackLabel) {
        navigator.mediaDevices.getDisplayMedia = async () => {
          const canvas = document.createElement('canvas');
          canvas.width = 1280;
          canvas.height = 720;
          const ctx = canvas.getContext('2d')!;
          const drawSlide = (tick: number) => {
            ctx.fillStyle = opts.displayBg || '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.fillStyle = opts.displayAccent || '#15803d';
            ctx.fillRect(80, 56, 1120, 72);
            ctx.fillStyle = '#0f172a';
            ctx.font = 'bold 44px sans-serif';
            ctx.fillText(opts.displaySlideTitle || 'PDF Homework Exercise', 100, 230);
            ctx.font = '32px monospace';
            ctx.fillText('Red-Black Tree Rotation Invariants', 100, 310);
            ctx.fillStyle = tick % 2 === 0 ? '#15803d' : '#166534';
            ctx.fillRect(100, 390, 500, 16);
          };
          let tick = 0;
          drawSlide(tick);
          const videoStream = canvas.captureStream(5);
          const timer = window.setInterval(() => {
            tick += 1;
            drawSlide(tick);
          }, 200);
          const videoTrack = videoStream.getVideoTracks()[0]!;
          Object.defineProperty(videoTrack, 'label', {
            configurable: true,
            get: () => opts.displayTrackLabel,
          });
          const origGetSettings = videoTrack.getSettings.bind(videoTrack);
          videoTrack.getSettings = () => ({
            ...origGetSettings(),
            width: 1280,
            height: 720,
            frameRate: 5,
            displaySurface: 'browser',
          }) as MediaTrackSettings;
          const origStop = videoTrack.stop.bind(videoTrack);
          videoTrack.stop = () => {
            clearInterval(timer);
            origStop();
          };
          const audioTrack = await makeAudioTrack();
          return new MediaStream([videoTrack, audioTrack]);
        };
      }
    },
    {
      notebookKey: NOTEBOOK_KEY,
      secretsKey: SECRETS_KEY,
      serviceModeKey: SERVICE_MODE_KEY,
      dbName: IDB_NAME,
      opts: options,
    },
  );
}

test('connects real extension MessageChannel for YouTube, transfers zero-copy WebP ArrayBuffer + MEET_CAPTION_LINE, and commits high-res ScreenCaptureBlockNode without display track', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'Chrome extension MessageChannel flow is exercised on Chromium.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  let visionCalls = 0;
  let lastVisionWebpBytes = 0;
  const handleAiRoute = async (route: Route) => {
    const url = route.request().url();
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);
    if (images.length > 0 || url.includes('visual_grounding')) {
      visionCalls += 1;
      for (const imgBuf of images) {
        expect(imgBuf.byteLength).toBeLessThanOrEqual(600 * 1024);
        const arr = Array.from(imgBuf);
        expect(hasValidWebpMagic(arr) || hasValidJpegMagic(arr)).toBe(true);
        lastVisionWebpBytes = imgBuf.byteLength;
      }
      const groundingJson = {
        selected_frame_index: 0,
        is_capturable_artifact: true,
        visual_adds_value: true,
        artifact_type: 'question_exercise',
        entity_action: 'create_new',
        canonical_label: 'Question 3: Matrix Inverse',
        ocr_summary: 'Find A^{-1} when det(A) != 0.',
        stage_box_2d: [20, 40, 960, 960],
        target_box_2d: [120, 80, 620, 860],
        content_state: 'prompt',
        matched_entity_id: null,
        visible_items_count: 1,
        needs_zoom_refine: false,
        confidence: 0.95,
      };
      await route.fulfill({
        json: {
          candidates: [{ content: { parts: [{ text: JSON.stringify(groundingJson) }] } }],
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    verbatim_heard: 'Notice how the matrix inverse scales area.',
                    no_lecture_content: false,
                    ops: [],
                  }),
                },
              ],
            },
          },
        ],
      },
    });
  };

  await page.route('**/__sqc_ext_host_yt', (route) =>
    route.fulfill({ contentType: 'text/html', body: EXT_HOST_HTML('/?live=1') }),
  );
  await page.route('**/v1beta/models/**', handleAiRoute);
  await page.route('**/chat/completions', handleAiRoute);

  await seedCleanExtTestEnv(page, { courseTitle: 'YouTube Linear Algebra' });
  await page.goto('/__sqc_ext_host_yt');

  const frame = page.frameLocator('#kl-frame');
  const startBtn = frame
    .getByRole('button', { name: 'Start Lecture', exact: true })
    .filter({ visible: true })
    .first();
  await expect(startBtn).toBeVisible();

  // 1. Real KEYLEAF_WORKSPACE_CONNECT -> WORKSPACE_READY MessageChannel handshake
  const ready = await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: { connect: () => Promise<{ type: string; url: string }> };
      }
    ).__extHost.connect(),
  );
  expect(ready.type).toBe('WORKSPACE_READY');
  expect(ready.url).toContain('/?live=1');

  // 2. Send YouTube MEET_CALL_STATUS -> triggers 'YouTube video opened' toast!
  await page.evaluate(() => {
    (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'ytE2E001',
        videoId: 'ytE2E001',
        callTitle: 'Essence of Linear Algebra - Inverse Matrices',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
        stageDimensions: { width: 1280, height: 720 },
      },
    });
  });
  await expect(frame.getByText('YouTube video opened')).toBeVisible();

  // 3. Start Lecture in audio-only Microphone mode (resolvedTrack === null) -> SmartCaptureToolbarButton activates!
  await startBtn.click();
  const modeDialog = frame.getByRole('dialog');
  if (await modeDialog.isVisible().catch(() => false)) {
    const micOption = modeDialog.getByRole('radio', { name: /Microphone/i });
    if (await micOption.count()) {
      await micOption.click();
    }
    await modeDialog.getByRole('button', { name: /Start/i }).click();
  }

  const toolbar = frame.locator('[data-smart-capture-toolbar="true"]');
  await expect(toolbar).toBeVisible({ timeout: 8_000 });
  await expect(toolbar).toHaveAttribute('data-smart-capture-wired', 'true');

  // 4. Transfer real 1280x720 WebP ArrayBuffer zero-copy via MEET_STAGE_FRAME + send YouTube MEET_CAPTION_LINE
  const transferInfo = await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: {
          sendStageFrame: (opts: Record<string, unknown>) => Promise<{
            transferred: boolean;
            origByteLength: number;
          }>;
        };
      }
    ).__extHost.sendStageFrame({
      frameId: 'ext_yt_e2e_1',
      provider: 'youtube',
      videoId: 'ytE2E001',
      title: 'Question 3: Matrix Inverse',
      subtitle: 'Find A^{-1} when det(A) != 0',
    }),
  );
  expect(transferInfo.transferred).toBe(true);
  expect(transferInfo.origByteLength).toBeGreaterThan(200);
  expect(transferInfo.origByteLength).toBeLessThanOrEqual(400 * 1024);

  await page.evaluate(() => {
    (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CAPTION_LINE',
      line: {
        lineId: 'yt-ytE2E001-1',
        provider: 'youtube',
        speaker: '3Blue1Brown',
        text: 'Look at Question 3 on the screen for the matrix inverse.',
        timestampMs: Date.now(),
      },
    });
  });
  await expect(
    frame.getByText('Look at Question 3 on the screen for the matrix inverse.'),
  ).toBeVisible();

  // Wait briefly for real createImageBitmap decode of transferred WebP, then click Snap Now!
  await page.waitForTimeout(300);
  const snapBtn = toolbar.getByRole('button', { name: 'Snap Now' });
  await snapBtn.click();

  await expect.poll(() => visionCalls, { timeout: 10_000 }).toBeGreaterThan(0);
  expect(lastVisionWebpBytes).toBeGreaterThan(0);
  expect(lastVisionWebpBytes).toBeLessThanOrEqual(600 * 1024);

  const liveCard = frame.locator('[data-screen-capture-card="true"]').first();
  await expect(liveCard).toBeVisible({ timeout: 10_000 });
  await expect(liveCard).toContainText('Question 3: Matrix Inverse');
  const liveImg = liveCard.locator('.vn-sc-image');
  await expect
    .poll(() => liveImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
    .toBe(true);
  const dims = await liveImg.evaluate((el: HTMLImageElement) => ({
    w: el.naturalWidth,
    h: el.naturalHeight,
  }));
  expect(dims.w).toBeGreaterThan(400);
  expect(dims.w).toBeLessThan(1200);
  expect(dims.h).toBeGreaterThan(200);
  expect(dims.h).toBeLessThan(650);

  await expect
    .poll(async () => {
      const counts = await readFourStoreCounts(page);
      return counts.captures >= 2 && counts.captureFiles >= 2;
    })
    .toBe(true);

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('suppresses YouTube ads with Paused during ad + hidden Resume toggle, then wipes 90s ring on YouTube SPA video_switched purge', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'Chrome extension YouTube ad & SPA flow is exercised on Chromium.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  let visionCalls = 0;
  const handleAiRoute = async (route: Route) => {
    const url = route.request().url();
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);
    if (images.length > 0 || url.includes('visual_grounding')) {
      visionCalls += 1;
      await route.fulfill({
        json: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      selected_frame_index: 0,
                      is_capturable_artifact: true,
                      visual_adds_value: true,
                      artifact_type: 'question_exercise',
                      entity_action: 'create_new',
                      canonical_label: 'Video B: Fourier Series',
                      ocr_summary: 'Compute Fourier coefficients a_n and b_n.',
                      stage_box_2d: [20, 40, 960, 960],
                      target_box_2d: [120, 80, 620, 860],
                      content_state: 'prompt',
                      matched_entity_id: null,
                      visible_items_count: 1,
                      needs_zoom_refine: false,
                      confidence: 0.94,
                    }),
                  },
                ],
              },
            },
          ],
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        candidates: [{ content: { parts: [{ text: JSON.stringify({ verbatim_heard: '', ops: [] }) }] } }],
      },
    });
  };

  await page.route('**/__sqc_ext_host_ad', (route) =>
    route.fulfill({ contentType: 'text/html', body: EXT_HOST_HTML('/?live=1') }),
  );
  await page.route('**/v1beta/models/**', handleAiRoute);
  await page.route('**/chat/completions', handleAiRoute);

  await seedCleanExtTestEnv(page, { courseTitle: 'Signals and Systems' });
  await page.goto('/__sqc_ext_host_ad');

  const frame = page.frameLocator('#kl-frame');
  const startBtn = frame
    .getByRole('button', { name: 'Start Lecture', exact: true })
    .filter({ visible: true })
    .first();
  await expect(startBtn).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { __extHost: { connect: () => Promise<unknown> } }).__extHost.connect(),
  );
  await page.evaluate(() => {
    (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'ytVidA',
        videoId: 'ytVidA',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
      },
    });
  });

  await startBtn.click();
  const modeDialog = frame.getByRole('dialog');
  if (await modeDialog.isVisible().catch(() => false)) {
    const micOption = modeDialog.getByRole('radio', { name: /Microphone/i });
    if (await micOption.count()) await micOption.click();
    await modeDialog.getByRole('button', { name: /Start/i }).click();
  }

  const toolbar = frame.locator('[data-smart-capture-toolbar="true"]');
  await expect(toolbar).toBeVisible({ timeout: 8_000 });

  // Send Video A frame, then trigger YouTube ad suppression + ad_started purge
  await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: { sendStageFrame: (o: Record<string, unknown>) => Promise<unknown> };
      }
    ).__extHost.sendStageFrame({
      frameId: 'yt_vid_a_1',
      provider: 'youtube',
      videoId: 'ytVidA',
      title: 'Video A: Laplace Transform',
    }),
  );
  await page.waitForTimeout(200);

  await page.evaluate(() => {
    const host = (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost;
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'ytVidA',
        videoId: 'ytVidA',
        presenting: false,
        adPlaying: true,
        stageSource: 'none',
      },
    });
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_STAGE_PURGE',
      purge: {
        provider: 'youtube',
        reason: 'ad_started',
        windowMs: 4_000,
        capturedAtMs: Date.now(),
        captureEpoch: 2,
        videoId: 'ytVidA',
      },
    });
  });

  // Verify toolbar shows 'Paused during ad', hides Resume toggle, keeps Snap Now >= 44px & enabled, and blocks capture!
  await expect(toolbar).toContainText('Paused during ad');
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'paused');
  await expect(toolbar.locator('button[aria-label*="auto-capture"]')).toHaveCount(0);
  const snapBtn = toolbar.getByRole('button', { name: 'Snap Now' });
  await expect(snapBtn).toBeEnabled();
  const snapBox = await snapBtn.boundingBox();
  expect(snapBox!.width).toBeGreaterThanOrEqual(43.5);
  expect(snapBox!.height).toBeGreaterThanOrEqual(43.5);

  // Even if a stray frame arrives during adPlaying: true, it is blocked and Snap Now triggers 0 vision calls
  await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: { sendStageFrame: (o: Record<string, unknown>) => Promise<unknown> };
      }
    ).__extHost.sendStageFrame({
      frameId: 'yt_ad_blocked',
      provider: 'youtube',
      videoId: 'ytVidA',
      title: 'BUY THIS PRODUCT NOW',
    }),
  );
  await page.waitForTimeout(200);
  await snapBtn.click();
  await page.waitForTimeout(250);
  expect(visionCalls).toBe(0);

  // Ad ends -> toolbar recovers to active and Pause auto-capture toggle returns!
  await page.evaluate(() => {
    (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'ytVidA',
        videoId: 'ytVidA',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
      },
    });
  });
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'active');
  await expect(toolbar.locator('button[aria-label="Pause auto-capture"]')).toHaveCount(1);

  // Ingest Video A frame, then switch YouTube SPA to Video B with 90_000ms purge!
  await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: { sendStageFrame: (o: Record<string, unknown>) => Promise<unknown> };
      }
    ).__extHost.sendStageFrame({
      frameId: 'yt_vid_a_post_ad',
      provider: 'youtube',
      videoId: 'ytVidA',
      title: 'Video A: Post-Ad Slide',
    }),
  );
  await page.waitForTimeout(250);

  await page.evaluate(() => {
    const host = (window as unknown as { __extHost: { send: (m: unknown) => void } }).__extHost;
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_STAGE_PURGE',
      purge: {
        provider: 'youtube',
        reason: 'video_switched',
        windowMs: 90_000,
        capturedAtMs: Date.now(),
        captureEpoch: 3,
        videoId: 'ytVidB',
      },
    });
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'ytVidB',
        videoId: 'ytVidB',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
      },
    });
  });

  // Immediately after 90s SPA purge (before Video B frame arrives), Snap Now finds 0 stale Video A frames!
  await snapBtn.click();
  await page.waitForTimeout(250);
  expect(visionCalls).toBe(0);

  // Now send Video B frame -> Snap Now captures Video B cleanly!
  await page.evaluate(() =>
    (
      window as unknown as {
        __extHost: { sendStageFrame: (o: Record<string, unknown>) => Promise<unknown> };
      }
    ).__extHost.sendStageFrame({
      frameId: 'yt_vid_b_1',
      provider: 'youtube',
      videoId: 'ytVidB',
      title: 'Video B: Fourier Series',
      subtitle: 'Compute Fourier coefficients a_n and b_n',
    }),
  );
  await page.waitForTimeout(300);
  await snapBtn.click();

  await expect.poll(() => visionCalls, { timeout: 10_000 }).toBe(1);
  await expect(frame.locator('[data-screen-capture-card="true"]').first()).toContainText(
    'Video B: Fourier Series',
  );

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('protects a separate display_media PDF tab from hijacking, suppression, and purges sent by a background Meet/YouTube extension tab', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'Desktop display_media separate-tab protection is exercised on Chromium.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const capturedVisionWebpB64: string[] = [];
  const handleAiRoute = async (route: Route) => {
    const url = route.request().url();
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);
    if (images.length > 0 || url.includes('visual_grounding')) {
      for (const imgBuf of images) {
        expect(imgBuf.byteLength).toBeLessThanOrEqual(600 * 1024);
        capturedVisionWebpB64.push(imgBuf.toString('base64'));
      }
      await route.fulfill({
        json: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      selected_frame_index: 0,
                      is_capturable_artifact: true,
                      visual_adds_value: true,
                      artifact_type: 'question_exercise',
                      entity_action: 'create_new',
                      canonical_label: 'PDF Homework: Red-Black Trees',
                      ocr_summary: 'Red-Black Tree Rotation Invariants',
                      stage_box_2d: [20, 40, 960, 960],
                      target_box_2d: [120, 80, 620, 860],
                      content_state: 'prompt',
                      matched_entity_id: null,
                      visible_items_count: 1,
                      needs_zoom_refine: false,
                      confidence: 0.95,
                    }),
                  },
                ],
              },
            },
          ],
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        candidates: [{ content: { parts: [{ text: JSON.stringify({ verbatim_heard: '', ops: [] }) }] } }],
      },
    });
  };

  await page.route('**/__sqc_ext_host_sep', (route) =>
    route.fulfill({ contentType: 'text/html', body: EXT_HOST_HTML('/?live=1&meet=1') }),
  );
  await page.route('**/v1beta/models/**', handleAiRoute);
  await page.route('**/chat/completions', handleAiRoute);

  // Separate PDF tab captured by getDisplayMedia: bright green header + crisp white page!
  await seedCleanExtTestEnv(page, {
    courseTitle: 'Algorithms PDF Study',
    displayTrackLabel: 'Algorithms_Homework.pdf - Google Chrome',
    displaySlideTitle: 'PDF Exercise: Red-Black Trees',
    displayBg: '#ffffff',
    displayAccent: '#15803d',
  });
  await page.goto('/__sqc_ext_host_sep');

  const frame = page.frameLocator('#kl-frame');
  const startBtn = frame
    .getByRole('button', { name: 'Start Lecture', exact: true })
    .filter({ visible: true })
    .first();
  await expect(startBtn).toBeVisible();

  await page.evaluate(() =>
    (window as unknown as { __extHost: { connect: () => Promise<unknown> } }).__extHost.connect(),
  );

  // Start Meeting Mode capture on the separate PDF tab
  await startBtn.click();
  const modeDialog = frame.getByRole('dialog');
  if (await modeDialog.isVisible().catch(() => false)) {
    const meetingOption = modeDialog.getByRole('radio', { name: /Online meeting/i });
    if (await meetingOption.count()) await meetingOption.click();
    await modeDialog.getByRole('button', { name: /Start/i }).click();
  }

  const toolbar = frame.locator('[data-smart-capture-toolbar="true"]');
  await expect(toolbar).toBeVisible({ timeout: 8_000 });
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'active');

  // Allow display_media sampler to ingest the PDF tab frames first
  await page.waitForTimeout(700);

  // Background Meet/YouTube extension tab blasts presenting:false, adPlaying:true, 90s purge, AND a bright-RED hijack frame!
  await page.evaluate(async () => {
    const host = (
      window as unknown as {
        __extHost: {
          send: (m: unknown) => void;
          sendStageFrame: (o: Record<string, unknown>) => Promise<unknown>;
        };
      }
    ).__extHost;
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'meet',
        callCode: 'abc-defg-hij',
        presenting: false,
        adPlaying: false,
        stageSource: 'none',
      },
    });
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_CALL_STATUS',
      callStatus: {
        inCall: true,
        provider: 'youtube',
        callCode: 'bgVid01',
        videoId: 'bgVid01',
        presenting: false,
        adPlaying: true,
        stageSource: 'none',
      },
    });
    host.send({
      source: 'keyleaf-meet-extension',
      type: 'MEET_STAGE_PURGE',
      purge: {
        provider: 'youtube',
        reason: 'video_switched',
        windowMs: 90_000,
        capturedAtMs: Date.now(),
        captureEpoch: 4,
        videoId: 'bgVid02',
      },
    });
    await host.sendStageFrame({
      frameId: 'red_hijack_frame',
      provider: 'youtube',
      videoId: 'bgVid02',
      bg: '#dc2626',
      accent: '#991b1b',
      fg: '#fecaca',
      title: 'BACKGROUND YOUTUBE HIJACK',
    });
  });

  await page.waitForTimeout(300);

  // Separate PDF tab MUST remain active (NEVER suppressed to Paused during ad / Waiting for shared presentation)!
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'active');
  await expect(toolbar).not.toContainText('Paused during ad');
  await expect(toolbar).not.toContainText('Waiting for shared presentation');
  await expect(toolbar.locator('button[aria-label="Pause auto-capture"]')).toHaveCount(1);

  // Snap Now captures the PDF tab's display_media frame (NOT wiped by purge, NOT hijacked by bright-red frame)!
  await toolbar.getByRole('button', { name: 'Snap Now' }).click();
  await expect.poll(() => capturedVisionWebpB64.length, { timeout: 10_000 }).toBeGreaterThan(0);

  // Pixel-level proof: decode the intercepted outbound WebP in real Chromium and confirm white/non-red PDF pixels!
  const sampleRgb = await page.evaluate(async (b64) => {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/webp' }));
    try {
      const c = document.createElement('canvas');
      c.width = bitmap.width;
      c.height = bitmap.height;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(bitmap, 0, 0);
      // Sample bottom-right background area (white #ffffff on PDF vs bright red #dc2626 on hijack)
      const px = ctx.getImageData(Math.floor(c.width * 0.85), Math.floor(c.height * 0.85), 1, 1).data;
      return { r: px[0]!, g: px[1]!, b: px[2]! };
    } finally {
      bitmap.close();
    }
  }, capturedVisionWebpB64[0]!);
  // White PDF background has high G and B (> 200), whereas bright red #dc2626 hijack has G < 60, B < 60!
  expect(sampleRgb.r).toBeGreaterThan(200);
  expect(sampleRgb.g).toBeGreaterThan(200);
  expect(sampleRgb.b).toBeGreaterThan(200);

  await expect(frame.locator('[data-screen-capture-card="true"]').first()).toContainText(
    'PDF Homework: Red-Black Trees',
  );

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('executes real stage-capture.js, youtube-content.js, and sidepanel.js in Chromium across video captureStream, rolling 1-word ASR revision, .ad-showing purge, WebGL blank fallback, and IDB commit', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'Real Chrome extension script pipeline is exercised on Chromium.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  const extScripts: Record<string, string> = {
    'workspace-config.js': readFileSync(path.join(CHROME_EXT_DIR, 'workspace-config.js'), 'utf8'),
    'stage-capture.js': readFileSync(path.join(CHROME_EXT_DIR, 'stage-capture.js'), 'utf8'),
    'youtube-content.js': readFileSync(path.join(CHROME_EXT_DIR, 'youtube-content.js'), 'utf8'),
    'sidepanel.js': readFileSync(path.join(CHROME_EXT_DIR, 'sidepanel.js'), 'utf8'),
  };

  for (const [name, source] of Object.entries(extScripts)) {
    await page.route(`**/__real_ext/${name}`, (route) =>
      route.fulfill({ contentType: 'application/javascript; charset=utf-8', body: source }),
    );
  }

  let visionCalls = 0;
  let lastVisionWebpBytes = 0;
  const handleAiRoute = async (route: Route) => {
    const url = route.request().url();
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);
    if (images.length > 0 || url.includes('visual_grounding')) {
      visionCalls += 1;
      for (const imgBuf of images) {
        expect(imgBuf.byteLength).toBeLessThanOrEqual(600 * 1024);
        const arr = Array.from(imgBuf);
        expect(hasValidWebpMagic(arr) || hasValidJpegMagic(arr)).toBe(true);
        lastVisionWebpBytes = imgBuf.byteLength;
      }
      await route.fulfill({
        json: {
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      selected_frame_index: 0,
                      is_capturable_artifact: true,
                      visual_adds_value: true,
                      artifact_type: 'question_exercise',
                      entity_action: 'create_new',
                      canonical_label: 'Question 7: Eigenvalues of A',
                      ocr_summary: 'Solve det(A - lambda I) = 0 for eigenvalues.',
                      stage_box_2d: [20, 40, 960, 960],
                      target_box_2d: [110, 80, 620, 880],
                      content_state: 'prompt',
                      matched_entity_id: null,
                      visible_items_count: 1,
                      needs_zoom_refine: false,
                      confidence: 0.96,
                    }),
                  },
                ],
              },
            },
          ],
        },
      });
      return;
    }
    await route.fulfill({
      json: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    verbatim_heard: 'Notice how eigenvalues determine matrices.',
                    no_lecture_content: false,
                    ops: [],
                  }),
                },
              ],
            },
          },
        ],
      },
    });
  };

  const realExtHostHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; }
    #kl-frame { position: fixed; left: 0; top: 0; width: 100%; height: 600px; border: 0; display: block; z-index: 2; }
    #movie_player { position: fixed; left: 0; top: 600px; width: 320px; height: 180px; z-index: 2; background: #0f172a; }
    #movie_player video.html5-main-video { width: 320px; height: 180px; object-fit: contain; display: block; }
  </style>
  <script>window.__KeyleafDisableAutoMount = true;</script>
  <script src="/__real_ext/workspace-config.js"></script>
  <script src="/__real_ext/stage-capture.js"></script>
  <script src="/__real_ext/youtube-content.js"></script>
  <script src="/__real_ext/sidepanel.js"></script>
</head>
<body>
  <h1 class="ytd-watch-metadata">Eigenvalues and Eigenvectors</h1>
  <div id="owner"><div id="channel-name"><a href="#">MIT OpenCourseWare</a></div></div>
  <div id="movie_player">
    <video class="html5-main-video" muted playsinline autoplay></video>
    <div class="ytp-caption-window-container">
      <span class="ytp-caption-segment"></span>
    </div>
  </div>
  <iframe id="kl-frame" src="/?live=1" allow="microphone; display-capture"></iframe>
  <script>
    window.__realExtHarness = (() => {
      const EXT_ORIGIN = 'chrome-extension://cpdncineeejjkjfdemcaedklicmohkcl';
      let workspacePort = null;
      let ytCompanion = null;
      let streamCanvasTimer = null;
      const emittedCaptions = [];
      const relayedFrames = [];
      const relayedPurges = [];

      function startVideoFeed() {
        const video = document.querySelector('#movie_player video.html5-main-video');
        const srcCanvas = document.createElement('canvas');
        srcCanvas.width = 1280;
        srcCanvas.height = 720;
        const ctx = srcCanvas.getContext('2d');
        const draw = () => {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, 1280, 720);
          ctx.fillStyle = '#1d4ed8';
          ctx.fillRect(64, 48, 1152, 72);
          ctx.fillStyle = '#0f172a';
          ctx.font = 'bold 48px sans-serif';
          ctx.fillText('Question 7: Eigenvalues of A', 96, 220);
          ctx.font = '36px monospace';
          ctx.fillText('Solve det(A - lambda I) = 0', 96, 310);
          ctx.fillText('Characteristic Polynomial: p(lambda) = 0', 96, 385);
          for (let i = 0; i < 6; i += 1) {
            ctx.fillStyle = i % 2 === 0 ? '#0f172a' : '#334155';
            ctx.fillRect(96 + i * 165, 470, 110, 56);
          }
        };
        const stream = srcCanvas.captureStream(10);
        draw();
        streamCanvasTimer = window.setInterval(() => {
          draw();
          const track = stream.getVideoTracks()[0];
          if (track && typeof track.requestFrame === 'function') track.requestFrame();
        }, 200);
        video.srcObject = stream;
        return video.play().then(
          () =>
            new Promise((resolve, reject) => {
              const deadline = Date.now() + 5000;
              const check = () => {
                if (video.readyState >= 2 && video.videoWidth >= 320 && video.videoHeight >= 180) {
                  resolve({ width: video.videoWidth, height: video.videoHeight, readyState: video.readyState });
                  return;
                }
                if (Date.now() > deadline) {
                  reject(new Error('Real video captureStream did not become ready'));
                  return;
                }
                window.setTimeout(check, 40);
              };
              check();
            }),
        );
      }

      function connectWorkspace() {
        const iframe = document.getElementById('kl-frame');
        const targetWin = iframe.contentWindow;
        const url = targetWin.location.href;
        return new Promise((resolve, reject) => {
          const channel = new targetWin.MessageChannel();
          workspacePort = channel.port1;
          const timer = window.setTimeout(() => reject(new Error('WORKSPACE_READY timed out')), 8000);
          workspacePort.onmessage = (ev) => {
            if (ev.data && ev.data.type === 'WORKSPACE_READY') {
              window.clearTimeout(timer);
              resolve(ev.data);
            }
          };
          const connectEvt = new targetWin.MessageEvent('message', {
            origin: EXT_ORIGIN,
            source: window,
            data: { type: 'KEYLEAF_WORKSPACE_CONNECT', url },
            ports: [channel.port2],
          });
          targetWin.dispatchEvent(connectEvt);
        });
      }

      function startRealYouTubeExtension() {
        const { decodeBase64ToArrayBuffer, workspaceCallStatus } = window.__KeyleafSidePanelInternals;
        const { startYouTubeCompanion } = window.__KeyleafYouTubeInternals;

        const messageListeners = new Set();
        const chromeApi = {
          runtime: {
            id: 'cpdncineeejjkjfdemcaedklicmohkcl',
            lastError: null,
            onMessage: {
              addListener: (fn) => messageListeners.add(fn),
              removeListener: (fn) => messageListeners.delete(fn),
            },
            sendMessage: (payload, cb) => {
              if (!payload) {
                cb?.(null);
                return;
              }
              if (payload.type === 'MEET_CALL_STATUS') {
                workspacePort?.postMessage({
                  source: 'keyleaf-meet-extension',
                  type: 'MEET_CALL_STATUS',
                  callStatus: workspaceCallStatus(payload),
                });
                cb?.({ ok: true, stageCaptureEnabled: true });
                return;
              }
              if (payload.type === 'MEET_CAPTION_LINE') {
                emittedCaptions.push(payload.line);
                workspacePort?.postMessage({
                  source: 'keyleaf-meet-extension',
                  type: 'MEET_CAPTION_LINE',
                  line: payload.line,
                });
                cb?.({ ok: true });
                return;
              }
              if (payload.type === 'MEET_STAGE_PURGE') {
                relayedPurges.push(payload.purge);
                workspacePort?.postMessage({
                  source: 'keyleaf-meet-extension',
                  type: 'MEET_STAGE_PURGE',
                  purge: payload.purge,
                });
                cb?.({ ok: true });
                return;
              }
              cb?.({ ok: true });
            },
            connect: ({ name }) => {
              if (name !== 'keyleaf-stage-stream') {
                throw new Error('Unexpected runtime port name: ' + name);
              }
              const disconnectListeners = new Set();
              return {
                name,
                onDisconnect: {
                  addListener: (fn) => disconnectListeners.add(fn),
                },
                disconnect: () => {
                  for (const fn of disconnectListeners) fn();
                },
                postMessage: (msg) => {
                  if (!msg || !workspacePort) return;
                  if (msg.type === 'MEET_STAGE_FRAME' && msg.frame && typeof msg.frame.webpBase64 === 'string') {
                    // Execute REAL sidepanel.js decodeBase64ToArrayBuffer -> Transferable ArrayBuffer!
                    const encodedBuffer = decodeBase64ToArrayBuffer(msg.frame.webpBase64);
                    if (!encodedBuffer) return;
                    const origByteLength = encodedBuffer.byteLength;
                    const magic = Array.from(new Uint8Array(encodedBuffer, 0, Math.min(12, origByteLength)));
                    const frameWire = { ...msg.frame, encodedBuffer, byteLength: origByteLength };
                    delete frameWire.webpBase64;
                    workspacePort.postMessage(
                      {
                        source: 'keyleaf-meet-extension',
                        type: 'MEET_STAGE_FRAME',
                        frame: frameWire,
                      },
                      [encodedBuffer],
                    );
                    relayedFrames.push({
                      frameId: frameWire.frameId,
                      width: frameWire.width,
                      height: frameWire.height,
                      mimeType: frameWire.mimeType,
                      origByteLength,
                      detachedAfterTransfer: encodedBuffer.byteLength === 0,
                      magic,
                      coreDHash: frameWire.coreDHash,
                      captureEpoch: frameWire.captureEpoch,
                    });
                    return;
                  }
                  if (msg.type === 'MEET_STAGE_HEARTBEAT' && msg.heartbeat) {
                    workspacePort.postMessage({
                      source: 'keyleaf-meet-extension',
                      type: 'MEET_STAGE_HEARTBEAT',
                      heartbeat: msg.heartbeat,
                    });
                    return;
                  }
                  if (msg.type === 'MEET_STAGE_PURGE' && msg.purge) {
                    relayedPurges.push(msg.purge);
                    workspacePort.postMessage({
                      source: 'keyleaf-meet-extension',
                      type: 'MEET_STAGE_PURGE',
                      purge: msg.purge,
                    });
                  }
                },
              };
            },
          },
        };

        const ytWin = {
          location: {
            protocol: 'https:',
            hostname: 'www.youtube.com',
            pathname: '/watch',
            search: '?v=ytRealExt99',
          },
          get innerWidth() { return window.innerWidth; },
          get innerHeight() { return window.innerHeight; },
          getComputedStyle: (el) => window.getComputedStyle(el),
          addEventListener: (t, fn) => window.addEventListener(t, fn),
          removeEventListener: (t, fn) => window.removeEventListener(t, fn),
          MutationObserver: window.MutationObserver,
        };

        ytCompanion = startYouTubeCompanion({
          doc: document,
          win: ytWin,
          chromeApi,
          setInterval: (fn, ms) => window.setInterval(fn, ms),
          clearInterval: (id) => window.clearInterval(id),
          setTimeout: (fn, ms) => window.setTimeout(fn, ms),
          clearTimeout: (id) => window.clearTimeout(id),
        });
        return { started: Boolean(ytCompanion) };
      }

      async function verifyRealWebglBlankFallback() {
        ytCompanion?.destroy();
        ytCompanion = null;
        if (streamCanvasTimer !== null) {
          window.clearInterval(streamCanvasTimer);
          streamCanvasTimer = null;
        }
        document.getElementById('movie_player')?.remove();

        const glCanvas = document.createElement('canvas');
        glCanvas.id = 'zoom-webgl-stage';
        glCanvas.width = 1280;
        glCanvas.height = 720;
        glCanvas.style.cssText = 'position:fixed;left:0;top:0;width:960px;height:540px;z-index:1;';
        document.body.appendChild(glCanvas);

        const gl = glCanvas.getContext('webgl', { preserveDrawingBuffer: false, alpha: true });
        if (!gl) {
          throw new Error('Chromium WebGL context unavailable');
        }
        const attrs = gl.getContextAttributes();

        // Render one frame inside rAF, then wait 2 rAFs so preserveDrawingBuffer:false clears to transparent blank
        await new Promise((resolve) =>
          window.requestAnimationFrame(() => {
            gl.viewport(0, 0, 1280, 720);
            gl.clearColor(0.15, 0.35, 0.85, 1.0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            window.requestAnimationFrame(() => {
              window.requestAnimationFrame(() => resolve(undefined));
            });
          }),
        );

        const statusHistory = [];
        const zoomCtrl = window.__KeyleafStageCapture.createStageCaptureController({
          provider: 'zoom',
          doc: document,
          win: window,
          chromeApi: {
            runtime: {
              connect: () => ({
                onDisconnect: { addListener: () => {} },
                postMessage: () => {},
                disconnect: () => {},
              }),
            },
          },
          setInterval: () => 1,
          clearInterval: () => {},
          setTimeout: (fn, ms) => window.setTimeout(fn, ms),
          clearTimeout: (id) => window.clearTimeout(id),
          onStageStatusChange: (st) => statusHistory.push({ ...st }),
        });
        zoomCtrl.setInCall(true, { videoId: 'zoomWebgl1' });
        zoomCtrl.setEnabled(true);

        // Execute 3 real sampleAndMaybeEmit reads against the cleared WebGL canvas
        await zoomCtrl.sampleAndMaybeEmit();
        await zoomCtrl.sampleAndMaybeEmit();
        await zoomCtrl.sampleAndMaybeEmit();
        const finalState = zoomCtrl.getStageState();
        zoomCtrl.destroy();
        glCanvas.remove();

        return {
          preserveDrawingBuffer: Boolean(attrs?.preserveDrawingBuffer),
          presenting: finalState.presenting,
          stageSource: finalState.stageSource,
          statusHistory,
        };
      }

      return {
        startVideoFeed,
        connectWorkspace,
        startRealYouTubeExtension,
        setCaptionText: (text) => {
          const seg = document.querySelector('#movie_player .ytp-caption-segment');
          if (seg) seg.textContent = text;
        },
        setAdShowing: (active) => {
          const player = document.getElementById('movie_player');
          if (!player) return;
          player.classList.toggle('ad-showing', Boolean(active));
        },
        getStats: () => ({
          emittedCaptions: emittedCaptions.slice(),
          relayedFrames: relayedFrames.slice(),
          relayedPurges: relayedPurges.slice(),
        }),
        verifyRealWebglBlankFallback,
      };
    })();
  </script>
</body>
</html>`;

  await page.route('**/__sqc_real_ext_e2e', (route) =>
    route.fulfill({ contentType: 'text/html; charset=utf-8', body: realExtHostHtml }),
  );
  await page.route('**/v1beta/models/**', handleAiRoute);
  await page.route('**/chat/completions', handleAiRoute);

  await seedCleanExtTestEnv(page, { courseTitle: 'MIT 18.06 Real Extension E2E' });
  await page.goto('/__sqc_real_ext_e2e');

  const frame = page.frameLocator('#kl-frame');
  const startBtn = frame
    .getByRole('button', { name: 'Start Lecture', exact: true })
    .filter({ visible: true })
    .first();
  await expect(startBtn).toBeVisible();

  // 1. Start real video captureStream + connect real MessageChannel + boot real youtube-content.js & stage-capture.js
  const videoMeta = await page.evaluate(() =>
    (
      window as unknown as {
        __realExtHarness: {
          startVideoFeed: () => Promise<{ width: number; height: number; readyState: number }>;
        };
      }
    ).__realExtHarness.startVideoFeed(),
  );
  expect(videoMeta.width).toBe(1280);
  expect(videoMeta.height).toBe(720);

  const ready = await page.evaluate(() =>
    (
      window as unknown as {
        __realExtHarness: { connectWorkspace: () => Promise<{ type: string }> };
      }
    ).__realExtHarness.connectWorkspace(),
  );
  expect(ready.type).toBe('WORKSPACE_READY');

  const extBoot = await page.evaluate(() =>
    (
      window as unknown as {
        __realExtHarness: { startRealYouTubeExtension: () => { started: boolean } };
      }
    ).__realExtHarness.startRealYouTubeExtension(),
  );
  expect(extBoot.started).toBe(true);
  await expect(frame.getByText('YouTube video opened')).toBeVisible();

  // 2. Start Lecture in audio-only Microphone mode -> SmartCapture activates via real YouTube status!
  await startBtn.click();
  const modeDialog = frame.getByRole('dialog');
  if (await modeDialog.isVisible().catch(() => false)) {
    const micOption = modeDialog.getByRole('radio', { name: /Microphone/i });
    if (await micOption.count()) await micOption.click();
    await modeDialog.getByRole('button', { name: /Start/i }).click();
  }
  const toolbar = frame.locator('[data-smart-capture-toolbar="true"]');
  await expect(toolbar).toBeVisible({ timeout: 8_000 });
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'active');

  // 3. Wait for real stage-capture.js (OffscreenCanvas -> Base64 WebP) + real sidepanel.js (decodeBase64ToArrayBuffer -> zero-copy Transferable ArrayBuffer)
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __realExtHarness: {
                  getStats: () => {
                    relayedFrames: Array<{
                      origByteLength: number;
                      detachedAfterTransfer: boolean;
                      magic: number[];
                      coreDHash: string;
                    }>;
                  };
                };
              }
            ).__realExtHarness.getStats().relayedFrames.length,
        ),
      { timeout: 8_000 },
    )
    .toBeGreaterThan(0);

  const firstFrameStats = await page.evaluate(
    () =>
      (
        window as unknown as {
          __realExtHarness: {
            getStats: () => {
              relayedFrames: Array<{
                width: number;
                height: number;
                origByteLength: number;
                detachedAfterTransfer: boolean;
                magic: number[];
                coreDHash: string;
              }>;
            };
          };
        }
      ).__realExtHarness.getStats().relayedFrames[0]!,
  );
  expect(firstFrameStats.detachedAfterTransfer).toBe(true);
  expect(firstFrameStats.origByteLength).toBeGreaterThan(200);
  expect(firstFrameStats.origByteLength).toBeLessThanOrEqual(400 * 1024);
  expect(hasValidWebpMagic(firstFrameStats.magic) || hasValidJpegMagic(firstFrameStats.magic)).toBe(true);
  expect(firstFrameStats.coreDHash).toMatch(/^[0-9a-f]{16}$/);

  // 4. Exercise real rolling .ytp-caption-segment 1-word trailing ASR revision in youtube-content.js
  await page.evaluate(() =>
    (window as unknown as { __realExtHarness: { setCaptionText: (t: string) => void } }).__realExtHarness.setCaptionText(
      'Notice how eigenvalues determine matrix',
    ),
  );
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            (
              window as unknown as {
                __realExtHarness: { getStats: () => { emittedCaptions: Array<{ lineId: string; text: string }> } };
              }
            ).__realExtHarness.getStats().emittedCaptions.length,
        ),
      { timeout: 4_000 },
    )
    .toBeGreaterThanOrEqual(1);

  await page.evaluate(() =>
    (window as unknown as { __realExtHarness: { setCaptionText: (t: string) => void } }).__realExtHarness.setCaptionText(
      'Notice how eigenvalues determine matrices',
    ),
  );
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const caps = (
            window as unknown as {
              __realExtHarness: { getStats: () => { emittedCaptions: Array<{ lineId: string; text: string }> } };
            }
          ).__realExtHarness.getStats().emittedCaptions;
          return caps.some((c) => c.text.includes('matrices'));
        }),
      { timeout: 4_000 },
    )
    .toBe(true);

  const captionHistory = await page.evaluate(
    () =>
      (
        window as unknown as {
          __realExtHarness: { getStats: () => { emittedCaptions: Array<{ lineId: string; text: string; speaker: string }> } };
        }
      ).__realExtHarness.getStats().emittedCaptions,
  );
  const uniqueLineIds = new Set(captionHistory.map((c) => c.lineId));
  expect(uniqueLineIds.size).toBe(1);
  expect(captionHistory[captionHistory.length - 1]!.speaker).toBe('MIT OpenCourseWare');
  await expect(frame.getByText('Notice how eigenvalues determine matrices')).toBeVisible();

  // 5. Snap Now -> real VLM interception -> real ScreenCaptureBlockNode + real IDB WebP commit!
  // Stage 1B silent visual auto-capture may already have fired (triage + ground) on the settled slide,
  // so verify >= 1 vision call instead of racing the 1.5s settle timer.
  await page.waitForTimeout(250);
  await toolbar.getByRole('button', { name: 'Snap Now' }).click();
  await expect.poll(() => visionCalls, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
  expect(lastVisionWebpBytes).toBeGreaterThan(200);
  expect(lastVisionWebpBytes).toBeLessThanOrEqual(600 * 1024);

  const liveCard = frame.locator('[data-screen-capture-card="true"]').first();
  await expect(liveCard).toBeVisible({ timeout: 10_000 });
  await expect(liveCard).toContainText('Question 7: Eigenvalues of A');
  await expect
    .poll(async () => {
      const counts = await readFourStoreCounts(page);
      return counts.captures >= 2 && counts.captureFiles >= 2;
    })
    .toBe(true);

  // 6. Real .ad-showing MutationObserver -> MEET_STAGE_PURGE (ad_started 4000ms + probeCoreDHash) -> 'Paused during ad' + hidden Resume!
  await page.evaluate(() =>
    (window as unknown as { __realExtHarness: { setAdShowing: (a: boolean) => void } }).__realExtHarness.setAdShowing(
      true,
    ),
  );
  await expect(toolbar).toContainText('Paused during ad', { timeout: 4_000 });
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'paused');
  await expect(toolbar.locator('button[aria-label*="auto-capture"]')).toHaveCount(0);

  const adPurges = await page.evaluate(
    () =>
      (
        window as unknown as {
          __realExtHarness: {
            getStats: () => {
              relayedPurges: Array<{ reason: string; windowMs: number; probeCoreDHash: string | null }>;
            };
          };
        }
      ).__realExtHarness.getStats().relayedPurges,
  );
  expect(adPurges.some((p) => p.reason === 'ad_started' && p.windowMs === 4000 && /^[0-9a-f]{16}$/.test(p.probeCoreDHash ?? ''))).toBe(true);

  // Removing .ad-showing recovers after real 600ms post-ad settle!
  await page.evaluate(() =>
    (window as unknown as { __realExtHarness: { setAdShowing: (a: boolean) => void } }).__realExtHarness.setAdShowing(
      false,
    ),
  );
  await expect(toolbar).toHaveAttribute('data-smart-capture-mode', 'active', { timeout: 4_000 });
  await expect(toolbar.locator('button[aria-label="Pause auto-capture"]')).toHaveCount(1);

  // 7. Real WebGL preserveDrawingBuffer:false cleared buffer -> stage-capture.js Zoom 3-read blank fallback to stageSource:'none' while keeping presenting:true!
  const webglResult = await page.evaluate(() =>
    (
      window as unknown as {
        __realExtHarness: {
          verifyRealWebglBlankFallback: () => Promise<{
            preserveDrawingBuffer: boolean;
            presenting: boolean;
            stageSource: string;
          }>;
        };
      }
    ).__realExtHarness.verifyRealWebglBlankFallback(),
  );
  expect(webglResult.preserveDrawingBuffer).toBe(false);
  expect(webglResult.presenting).toBe(true);
  expect(webglResult.stageSource).toBe('none');

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('never hangs in Capturing screen / Snapping on a static display track with hanging ImageCapture.grabFrame() and 502 or stalled VLM, and visibly renders captured screen cards', async ({
  page,
  browserName,
}) => {
  test.skip(browserName === 'webkit', 'getDisplayMedia static-track recovery runs on Chromium.');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });

  // First manual Snap Now hits HTTP 502 from VLM; second manual Snap Now hits a permanently stalled VLM fetch.
  // Neither may leave the UI stuck in "Capturing screen..." / "Snapping..."!
  let visionCallIndex = 0;
  const stallRef: { resolve: (() => void) | null } = { resolve: null };
  const handleAiRoute = async (route: Route) => {
    const bodyText = route.request().postData() ?? '';
    const images = extractBase64ImagesFromRequestBody(bodyText);
    if (images.length > 0 || route.request().url().includes('visual_grounding')) {
      visionCallIndex += 1;
      if (visionCallIndex === 1) {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'SYNTHESIS_UNAVAILABLE' } }),
        });
        return;
      }
      // Permanently hang until client aborts or test tears down
      await new Promise<void>((resolve) => {
        stallRef.resolve = resolve;
      });
      await route.abort('timedout').catch(() => undefined);
      return;
    }
    await route.fulfill({
      json: {
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ verbatim_heard: 'Checking question on screen.', ops: [] }) }],
            },
          },
        ],
      },
    });
  };
  await page.route('**/v1beta/models/**', handleAiRoute);
  await page.route('**/chat/completions', handleAiRoute);

  await page.addInitScript(
    ({ notebookKey, secretsKey, serviceModeKey }) => {
      localStorage.setItem(serviceModeKey, 'personal');
      sessionStorage.setItem(
        secretsKey,
        JSON.stringify({ apiKey: 'test-e2e-static-key', cfAccessClientSecret: '' }),
      );
      if (!localStorage.getItem(notebookKey)) {
        localStorage.setItem(
          notebookKey,
          JSON.stringify({
            revision: 1,
            courses: [
              {
                id: 'course_static',
                title: 'Physics 101',
                glossaryHint: '',
                colorHex: '#2563eb',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            lectures: [],
            activeCourseId: 'course_static',
            activeLectureId: null,
            blocksByLecture: {},
            settings: {
              baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
              liveModel: 'gemini-3.1-flash-lite',
              consolidatorModel: 'gemini-3.1-flash-lite',
            },
          }),
        );
      }

      // Reproduce exact Windows Chrome static WGC track trap:
      // 1) MediaStreamTrackProcessor emits 0 VideoFrames
      // 2) ImageCapture.grabFrame() hangs forever
      // Only the warm hidden <video> element pipeline can yield the static frame!
      (window as unknown as { MediaStreamTrackProcessor?: unknown }).MediaStreamTrackProcessor = class {
        readonly readable = new ReadableStream({
          start() {
            // Never enqueues a VideoFrame
          },
        });
      };
      (window as unknown as { ImageCapture?: unknown }).ImageCapture = class {
        grabFrame() {
          return new Promise(() => undefined); // Never resolves!
        }
      };

      const makeAudioTrack = async () => {
        const audioCtx = new AudioContext();
        await audioCtx.resume();
        const dest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.frequency.value = 180;
        gain.gain.value = 0.04;
        osc.connect(gain);
        gain.connect(dest);
        osc.start();
        return dest.stream.getAudioTracks()[0]!;
      };

      navigator.mediaDevices.getUserMedia = async () => new MediaStream([await makeAudioTrack()]);

      navigator.mediaDevices.getDisplayMedia = async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 1280;
        canvas.height = 720;
        const ctx = canvas.getContext('2d')!;
        const drawStaticSlide = (heading: string, formula: string, bg: string, barColor: string) => {
          ctx.fillStyle = bg;
          ctx.fillRect(0, 0, 1280, 720);
          ctx.fillStyle = bg === '#0f172a' ? '#f8fafc' : '#0f172a';
          ctx.font = 'bold 44px sans-serif';
          ctx.fillText(heading, 90, 160);
          ctx.font = '32px monospace';
          ctx.fillText(formula, 90, 260);
          ctx.fillStyle = barColor;
          ctx.fillRect(90, 340, 720, 14);
        };
        const videoStream = canvas.captureStream(0);
        const videoTrack = videoStream.getVideoTracks()[0]! as MediaStreamTrack & {
          requestFrame?: () => void;
        };
        const pushStaticFrame = () => {
          videoTrack.requestFrame?.();
        };
        drawStaticSlide(
          'Question 4: Static Phone Screen Capture',
          'F = m * a   |   v(t) = v0 + a*t',
          '#0f172a',
          '#38bdf8',
        );
        pushStaticFrame();
        (window as unknown as { __drawSecondStaticSlide?: () => void }).__drawSecondStaticSlide = () => {
          drawStaticSlide(
            'Question 5: Energy Conservation',
            'E = 1/2 m*v^2 + m*g*h',
            '#ffffff',
            '#dc2626',
          );
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(90, 420, 520, 180);
          pushStaticFrame();
        };
        const origGetSettings = videoTrack.getSettings.bind(videoTrack);
        videoTrack.getSettings = () =>
          ({
            ...origGetSettings(),
            width: 1280,
            height: 720,
            displaySurface: 'window',
          }) as MediaTrackSettings;
        Object.defineProperty(videoTrack, 'label', { value: 'Phone screen', configurable: true });
        return new MediaStream([videoTrack, await makeAudioTrack()]);
      };
    },
    { notebookKey: NOTEBOOK_KEY, secretsKey: SECRETS_KEY, serviceModeKey: SERVICE_MODE_KEY },
  );

  try {
    await page.goto('/?live=1');
    const meetingRadio = page.getByRole('radio', { name: 'Online meeting' }).filter({ visible: true }).first();
    if (await meetingRadio.isVisible().catch(() => false)) {
      await meetingRadio.click();
    }
    const startBtn = page.getByRole('button', { name: 'Start Lecture', exact: true }).filter({ visible: true }).first();
    await startBtn.click();

    const modeDialog = page.getByRole('dialog');
    if (await modeDialog.isVisible().catch(() => false)) {
      const meetingOption = modeDialog.getByRole('radio', { name: /Online meeting/i });
      if (await meetingOption.count()) {
        await meetingOption.click();
      } else {
        await modeDialog.getByText(/Online meeting/i).first().click();
      }
      await modeDialog.getByRole('button', { name: /Start/i }).click();
    }

    const toolbar = page.locator('[data-smart-capture-toolbar="true"]');
    await expect(toolbar).toBeVisible({ timeout: 8_000 });
    const snapBtn = toolbar.getByRole('button', { name: 'Snap Now' });
    await expect(snapBtn).toBeVisible();

    // 1. Click Snap Now with static track + hanging ImageCapture.grabFrame() + 502 VLM
    await snapBtn.click();

    // Button MUST return to enabled "Snap Now" and badge MUST show "1 captured" (NEVER stuck in Capturing screen / Snapping!)
    await expect(toolbar).toContainText('1 captured', { timeout: 6_000 });
    await expect(snapBtn).toBeEnabled({ timeout: 6_000 });
    await expect(snapBtn).toContainText('Snap Now');
    await expect(page.getByText('No screen image ready to capture')).toHaveCount(0);

    // Visibly rendered card + real non-empty decoded image MUST appear inside LivingEditor!
    const cards = page.locator('[data-screen-capture-card="true"]');
    await expect(cards).toHaveCount(1, { timeout: 6_000 });
    const firstImg = cards.first().locator('.vn-sc-image');
    await expect(firstImg).toBeVisible();
    await expect
      .poll(() => firstImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBe(true);

    // 2. Switch to a distinct 2nd static slide and click Snap Now while VLM stalls forever -> hard 6s manual timeout MUST unblock and commit card #2!
    await page.evaluate(() =>
      (window as unknown as { __drawSecondStaticSlide?: () => void }).__drawSecondStaticSlide?.(),
    );
    await page.waitForTimeout(250);
    await snapBtn.click();
    await expect(toolbar).toContainText('2 captured', { timeout: 10_000 });
    await expect(snapBtn).toBeEnabled({ timeout: 2_000 });
    await expect(snapBtn).toContainText('Snap Now');
    await expect(cards).toHaveCount(2, { timeout: 4_000 });
    const secondImg = cards.nth(1).locator('.vn-sc-image');
    await expect(secondImg).toBeVisible();
    await expect
      .poll(() => secondImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBe(true);

    const screenshotPath = process.env.KEYLEAF_E2E_UI_SCREENSHOT_PATH;
    if (screenshotPath) {
      await page.screenshot({ path: screenshotPath, fullPage: false });
    }

    // Ignore expected 502 network console errors from intentional VLM 502 mock
    const unexpectedConsoleErrors = consoleErrors.filter((line) => !line.includes('502'));
    expect(unexpectedConsoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    stallRef.resolve?.();
  }
});
