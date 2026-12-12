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
  makePlaybackReset,
  makePlaybackTelemetry,
  makeVaultReset,
  type SearchHit,
} from '../fixtures/bridge/sample-envelopes';
import { AiTestClient } from '../helpers/ai-client';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT } from '../helpers/env';
import {
  g4OpsToBlockDeltas,
  runGradleSerialized,
} from '../tier4/workload-helpers';

const AUDIO_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');

test.describe('Tier 3: Course Keywords, AI Synthesis & FTS5 Search (T3-03, T3-12)', () => {
  test('T3-03: Course Topic Keywords flow to AI synthesis and FTS5 search indexes synthesized notes', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset(),
    ]);

    await driver.createCourseUi({
      title: 'Algorithms',
      colorLabel: 'Blue',
      topicKeywords: 'binary search, Big-O, sorted array',
    });

    const saveMsg = await driver.waitForIntent('notebook.saveCourse');
    expect(saveMsg.payload.title).toBe('Algorithms');
    expect(saveMsg.payload.glossaryHint).toBe('binary search, Big-O, sorted array');

    const aiClient = new AiTestClient();
    const aiRes = await aiClient.sendAudioChunk(
      path.join(AUDIO_DIR, 'binary_search_clean.ogg'),
      {
        glossaryHint: saveMsg.payload.glossaryHint ?? '',
        startMs: 0,
        endMs: 7040,
      },
    );
    expect(aiRes.status).toBe(200);
    expect(aiRes.parsed.no_lecture_content).toBe(false);
    expect(aiRes.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const course = makeCourse({
      id: 'course_t3_03',
      title: saveMsg.payload.title,
      colorHex: saveMsg.payload.colorHex,
      glossaryHint: saveMsg.payload.glossaryHint ?? '',
    });
    const lecture = makeLecture({
      id: 'lec_t3_03',
      courseId: course.id,
      title: 'Lecture 1 — Binary Search',
      status: 'COMPLETED',
      durationMs: 120_000,
    });

    const { nextBlocks } = g4OpsToBlockDeltas(
      lecture.id,
      aiRes.parsed.ops,
      [],
      0,
      7040,
    );
    const firstBlock = nextBlocks[0];
    expect(firstBlock).toBeDefined();

    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: null,
          captureState: 'IDLE',
        },
        { generation: 2 },
      ),
      makeCaptureTelemetry({
        lectureId: null,
        captureState: 'IDLE',
        elapsedMs: 0,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: nextBlocks,
          revision: 1,
        },
        { generation: 2 },
      ),
    ]);

    await driver.searchNotesUi('binary search');
    const searchMsg = await driver.waitForIntent('notebook.search');
    expect(searchMsg.payload.query).toBe('binary search');

    const hit: SearchHit = {
      blockId: firstBlock!.id,
      lectureId: lecture.id,
      courseId: course.id,
      lectureTitle: lecture.title,
      courseTitle: course.title,
      blockType: firstBlock!.type,
      snippet: firstBlock!.contentMd,
      audioStartMs: firstBlock!.audioStartMs,
      rank: 1,
    };
    await driver.injectFrames([
      makeNotebookDelta(
        { searchQuery: 'binary search', searchHits: [hit] },
        { generation: 2 },
      ),
      makeIntentReplyOk(searchMsg.intentId, { query: 'binary search', hits: [hit] }),
    ]);

    const sidebar = page.locator('aside');
    await expect(sidebar).toContainText(lecture.title);
    await expect(sidebar).toContainText(firstBlock!.contentMd.slice(0, 24));

    const gradleRes = await runGradleSerialized(':notebook-store:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });

  test('T3-12: Unaccented Vietnamese FTS5 search hit navigates to lecture, highlights block, and plays timestamp audio', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_t3_12',
      title: 'Data Structures',
      glossaryHint: 'cây nhị phân tìm kiếm, AVL',
    });
    const lec1 = makeLecture({
      id: 'lec_t3_12_1',
      courseId: course.id,
      title: 'Lecture 1 — Arrays',
      status: 'COMPLETED',
      durationMs: 180_000,
    });
    const lec2 = makeLecture({
      id: 'lec_t3_12_2',
      courseId: course.id,
      title: 'Lecture 2 — Binary Trees',
      status: 'COMPLETED',
      durationMs: 240_000,
    });

    const blkArray = makeNoteBlock({
      id: 'blk_arr',
      lectureId: lec1.id,
      contentMd: 'Contiguous memory allows constant-time indexing.',
      status: 'stable',
      audioStartMs: 10_000,
      audioEndMs: 18_000,
    });
    const blkVi = makeNoteBlock({
      id: 'blk_vi',
      lectureId: lec2.id,
      contentMd: 'Cây nhị phân tìm kiếm hỗ trợ tra cứu logarit.',
      status: 'stable',
      audioStartMs: 75_000,
      audioEndMs: 88_000,
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lec1, lec2],
        activeLectureId: lec1.id,
        blocks: [blkArray],
        revision: 1,
      }),
    ]);

    await driver.searchNotesUi('cay nhi phan');
    const searchMsg = await driver.waitForIntent('notebook.search');
    expect(searchMsg.payload.query).toBe('cay nhi phan');

    const hit: SearchHit = {
      blockId: blkVi.id,
      lectureId: lec2.id,
      courseId: course.id,
      lectureTitle: lec2.title,
      courseTitle: course.title,
      blockType: blkVi.type,
      snippet: blkVi.contentMd,
      audioStartMs: blkVi.audioStartMs,
      rank: 1,
    };
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'cay nhi phan', searchHits: [hit] }),
      makeIntentReplyOk(searchMsg.intentId, { query: 'cay nhi phan', hits: [hit] }),
    ]);

    const hitControl = page
      .locator('aside')
      .getByText(/Cây nhị phân tìm kiếm/i)
      .first();
    await expect(hitControl).toBeVisible();
    await hitControl.click();

    const selectMsg = await driver.waitForIntent('notebook.selectLecture');
    expect(selectMsg.payload.lectureId).toBe(lec2.id);

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lec1, lec2],
          activeLectureId: lec2.id,
          blocks: [blkVi],
          revision: 2,
        },
        { generation: 2 },
      ),
    );

    await expect(page.locator('.ProseMirror')).toContainText('Cây nhị phân tìm kiếm');
    await driver.tapTimestampUi('01:15');

    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.lectureId).toBe(lec2.id);
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(74_920);
    expect(seekMsg.payload.positionMs).toBeLessThanOrEqual(75_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lec2.id,
        durationMs: 240_000,
        isPlaying: true,
        speed: 1.0,
      }),
      makePlaybackTelemetry({
        lectureId: lec2.id,
        positionMs: 75_000,
        durationMs: 240_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    await expect(page.getByText(/01:15\s*\/\s*04:00/)).toBeVisible();
  });
});
