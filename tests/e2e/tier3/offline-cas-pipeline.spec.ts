import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  makeCaptionTelemetry,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { AiTestClient } from '../helpers/ai-client';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT } from '../helpers/env';
import { assertPageZeroEmojis, assertPageZeroJargon } from '../helpers/ui-audit';
import { runGradleSerialized } from '../tier4/workload-helpers';

const AUDIO_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');

test.describe('Tier 3: Offline Coalescing, VAD & CAS Pipeline (T3-02, T3-13, T3-14)', () => {
  test.describe.configure({ mode: 'serial' });

  test('T3-02: Offline >4 chunk queue shows plain-language sync pill, coalesces backlog, and commits Idle CAS consolidation', async ({
    page,
  }) => {
    test.setTimeout(360_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_t3_02',
      title: 'Distributed Systems',
      glossaryHint: 'consensus, replication, quorum',
    });
    const lecture = makeLecture({
      id: 'lec_t3_02',
      courseId: course.id,
      title: 'Lecture 3 — State Replication',
      status: 'RECORDING',
    });

    const d1 = makeNoteBlock({
      id: 'blk_d1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'paragraph',
      contentMd: 'Quorum replication requires overlapping read and write sets.',
      status: 'draft',
    });
    const d2 = makeNoteBlock({
      id: 'blk_d2',
      lectureId: lecture.id,
      sortKey: 'a0001',
      type: 'paragraph',
      contentMd: 'Write quorum W plus read quorum R exceeds total replicas N.',
      status: 'draft',
    });
    const d3 = makeNoteBlock({
      id: 'blk_d3',
      lectureId: lecture.id,
      sortKey: 'a0002',
      type: 'paragraph',
      contentMd: 'Specifically W + R > N guarantees overlap.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 6,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 95_000,
        pendingChunks: 6,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [d1, d2, d3],
        revision: 1,
      }),
    ]);

    const syncPill = page
      .locator('header, [role="status"]')
      .filter({ hasText: /Offline|Saving locally|Syncing/i })
      .first();
    await expect(syncPill).toBeVisible();
    await assertPageZeroJargon(page);

    const consolidatedText =
      'Quorum rule $W + R > N$ ensures every read overlaps with the latest write.';
    await driver.injectFrames([
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'update',
              block: {
                ...d1,
                type: 'callout',
                calloutKind: 'definition',
                contentMd: consolidatedText,
                status: 'stable',
                revision: 2,
              },
            },
            { type: 'retract', blockId: d2.id, reason: 'Merged into quorum rule' },
            { type: 'retract', blockId: d3.id, reason: 'Merged into quorum rule' },
          ],
        },
        { revision: 2 },
      ),
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 102_000,
        pendingChunks: 0,
      }),
    ]);

    await expect(
      page.locator('header, [role="status"]').filter({ hasText: /^Connected$/i }).first(),
    ).toBeVisible();
    await expect(page.locator('.ProseMirror')).toContainText(
      'ensures every read overlaps with the latest write',
    );

    const aiClient = new AiTestClient();
    const consolidated = await aiClient.consolidateDrafts(
      [
        { id: d1.id, type: d1.type, content_md: d1.contentMd },
        { id: d2.id, type: d2.type, content_md: d2.contentMd },
        { id: d3.id, type: d3.type, content_md: d3.contentMd },
      ],
      { glossaryHint: course.glossaryHint },
    );
    expect(consolidated.status).toBe(200);
    expect(consolidated.parsed.ops.length).toBeGreaterThanOrEqual(1);
    for (const op of consolidated.parsed.ops) {
      expect(['update_block', 'retract_block', 'append_block']).toContain(op.op);
    }

    const gradleRes = await runGradleSerialized([
      ':ai-pipeline:test',
      ':notebook-store:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });

  test('T3-13: 80Hz Butterworth HPF and Silero VAD 2.5s whiteboard pause flush pair with single-line Live Transcript strip', async ({
    page,
  }) => {
    test.setTimeout(360_000);

    const noisyWav = path.join(AUDIO_DIR, 'cs_lecture_noisy_80hz.wav');
    expect(fs.existsSync(noisyWav)).toBe(true);
    expect(fs.statSync(noisyWav).size).toBeGreaterThan(100_000);

    const gradleRes = await runGradleSerialized(':audio-capture:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_13', title: 'Data Structures' });
    const lecture = makeLecture({
      id: 'lec_t3_13',
      courseId: course.id,
      title: 'Lecture 4 — Red-Black Trees',
      status: 'RECORDING',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 12_500,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [],
      }),
    ]);

    const liveText =
      'Binary search halves the remaining search interval on every comparison step and guarantees logarithmic time complexity.';
    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, liveText, {
        timestampMs: 12_500,
      }),
    );

    const strip = page.getByTestId('live-transcript-text');
    await expect(strip).toBeVisible();
    await expect(strip).toContainText('Binary search halves');

    const metrics = await strip.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        height: rect.height,
        whiteSpace: style.whiteSpace,
        overflow: style.overflow,
      };
    });
    expect(metrics.height).toBeLessThanOrEqual(48);
    expect(metrics.whiteSpace).toBe('nowrap');
    await assertPageZeroEmojis(page);
  });

  test('T3-14: 20.0s forced cut with 500ms overlap preserves AI sliding context continuity across segments', async () => {
    test.setTimeout(360_000);

    const longWav = path.join(AUDIO_DIR, 'long_continuous_25s.wav');
    expect(fs.existsSync(longWav)).toBe(true);
    expect(fs.statSync(longWav).size).toBeGreaterThan(500_000);

    const gradleRes = await runGradleSerialized(':audio-capture:test');
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);

    const aiClient = new AiTestClient();
    const firstClip = await aiClient.sendAudioChunk(
      path.join(AUDIO_DIR, 'binary_search_clean.ogg'),
      {
        startMs: 0,
        endMs: 7040,
        glossaryHint: 'binary search, sorted array, Big-O',
      },
    );
    expect(firstClip.status).toBe(200);
    expect(firstClip.parsed.no_lecture_content).toBe(false);
    expect(firstClip.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const priorContext = JSON.stringify([
      {
        id: 'blk_101',
        type: 'bullet',
        content_md: 'Time complexity is $O(n^2)$.',
      },
    ]);

    const secondClip = await aiClient.sendAudioChunk(
      path.join(AUDIO_DIR, 'backtrack_correction.ogg'),
      {
        startMs: 7040,
        endMs: 13_590,
        priorContext,
      },
    );
    expect(secondClip.status).toBe(200);
    expect(secondClip.parsed.no_lecture_content).toBe(false);

    const hasTargetCorrection = secondClip.parsed.ops.some(
      (op) =>
        (op.op === 'update_block' || op.op === 'retract_block') &&
        op.target_id === 'blk_101',
    );
    expect(hasTargetCorrection).toBe(true);

    const serializedOps = JSON.stringify(secondClip.parsed.ops).toLowerCase();
    expect(serializedOps).toMatch(/n\s*\\?log\s*n|n\s+log\s+n|log\s*n/);
  });
});
