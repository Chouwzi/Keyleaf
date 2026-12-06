import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
  type SearchHit,
} from '../fixtures/bridge/sample-envelopes';
import { AiTestClient } from '../helpers/ai-client';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT } from '../helpers/env';
import { g4OpsToBlockDeltas, runGradleSerialized } from './workload-helpers';

const VI_EN_OGG = path.join(E2E_ROOT, 'fixtures', 'audio', 'vi_en_lecture.ogg');

test.describe('Tier 4 Workload 2: Bilingual Vietnamese & English Recall', () => {
  test('Tier 4 Workload 2: Bilingual Vietnamese/English lecture captures vi_en_lecture.ogg and recalls accented and unaccented (đ -> d) terms via FTS5 search', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const aiClient = new AiTestClient();
    const aiRes = await aiClient.sendAudioChunk(VI_EN_OGG, {
      glossaryHint: 'Binary Search, cây nhị phân tìm kiếm, O(log n)',
      startMs: 0,
      endMs: 6410,
    });

    expect(aiRes.status).toBe(200);
    expect(aiRes.parsed.no_lecture_content).toBe(false);
    expect(aiRes.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const transcript = (
      aiRes.parsed.verbatim_heard ??
      aiRes.parsed.raw_transcript ??
      ''
    ).toLowerCase();
    expect(transcript).toMatch(/binary search|cây nhị phân|nhi phan|cây/);

    const course = makeCourse({
      id: 'course_w2',
      title: 'Algorithms',
      glossaryHint: 'Binary Search, cây nhị phân tìm kiếm, O(log n)',
    });
    const lecture = makeLecture({
      id: 'lec_w2',
      courseId: course.id,
      title: 'Lecture 2 — Cây nhị phân tìm kiếm',
      status: 'COMPLETED',
      durationMs: 120_000,
    });

    const { nextBlocks } = g4OpsToBlockDeltas(
      lecture.id,
      aiRes.parsed.ops,
      [],
      0,
      6410,
    );
    const bilingualBlock = makeNoteBlock({
      id: 'blk_w2_bilingual',
      lectureId: lecture.id,
      sortKey: 'a9000',
      type: 'paragraph',
      contentMd:
        'Đường đi từ gốc đến nút lá trên cây nhị phân tìm kiếm cân bằng có độ phức tạp $O(\\log n)$ với Binary Search.',
      audioStartMs: 24_000,
      audioEndMs: 36_000,
      status: 'stable',
    });
    const allBlocks = [...nextBlocks, bilingualBlock];

    const driver = new BridgeDriver(page);
    await driver.open('/');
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
        blocks: allBlocks,
        revision: 1,
      }),
    ]);

    const prose = page.locator('.ProseMirror');
    await expect(prose).toContainText('Đường đi từ gốc đến nút lá');
    await expect(prose).toContainText('cây nhị phân tìm kiếm');

    const hit: SearchHit = {
      blockId: bilingualBlock.id,
      lectureId: lecture.id,
      courseId: course.id,
      lectureTitle: lecture.title,
      courseTitle: course.title,
      blockType: bilingualBlock.type,
      snippet: bilingualBlock.contentMd,
      audioStartMs: bilingualBlock.audioStartMs,
      rank: 1,
    };

    // 1. Unaccented Vietnamese query exercising đ -> d normalization
    await driver.searchNotesUi('duong di cay nhi phan');
    const unaccentedQuery = await driver.waitForIntent('notebook.search');
    expect(unaccentedQuery.payload.query).toBe('duong di cay nhi phan');
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'duong di cay nhi phan', searchHits: [hit] }),
      makeIntentReplyOk(unaccentedQuery.intentId, {
        query: 'duong di cay nhi phan',
        hits: [hit],
      }),
    ]);

    const sidebar = page.locator('aside');
    await expect(sidebar).toContainText(course.title);
    await expect(sidebar).toContainText(lecture.title);
    await expect(sidebar).toContainText('00:24');

    // 2. Accented Vietnamese query
    await driver.searchNotesUi('Đường đi');
    const accentedQuery = await driver.waitForIntent('notebook.search');
    expect(accentedQuery.payload.query).toBe('Đường đi');
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'Đường đi', searchHits: [hit] }),
      makeIntentReplyOk(accentedQuery.intentId, { query: 'Đường đi', hits: [hit] }),
    ]);
    await expect(sidebar).toContainText('Đường đi');

    // 3. English CS token query & click navigation
    await driver.searchNotesUi('Binary Search');
    const csQuery = await driver.waitForIntent('notebook.search');
    expect(csQuery.payload.query).toBe('Binary Search');
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'Binary Search', searchHits: [hit] }),
      makeIntentReplyOk(csQuery.intentId, { query: 'Binary Search', hits: [hit] }),
    ]);

    await sidebar.getByText(/Đường đi từ gốc/i).first().click();
    await expect(prose).toContainText('Đường đi từ gốc đến nút lá');

    const gradleRes = await runGradleSerialized(':notebook-store:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
