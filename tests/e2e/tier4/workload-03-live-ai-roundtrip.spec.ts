import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  makeCaptionTelemetry,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { AiTestClient } from '../helpers/ai-client';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT } from '../helpers/env';
import { assertPageZeroEmojis, assertPageZeroJargon } from '../helpers/ui-audit';
import { g4OpsToBlockDeltas } from './workload-helpers';

const AUDIO_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');

test.describe('Tier 4 Workload 3: Live :8045/v1 Spoken Audio Round-Trip', () => {
  test('Tier 4 Workload 3: Live :8045/v1 spoken OGG clips stream G4 JSON patches through HostLink notebook deltas onto TipTap canvas', async ({
    page,
  }) => {
    test.setTimeout(210_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_w3',
      title: 'Data Structures',
      glossaryHint: 'binary search, Big-O, sorted array',
    });
    const lecture = makeLecture({
      id: 'lec_w3',
      courseId: course.id,
      title: 'Lecture 1 — Binary Search',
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
        elapsedMs: 1_000,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [],
        revision: 0,
      }),
    ]);

    const aiClient = new AiTestClient();

    // Clip 1: binary_search_clean.ogg
    const res1 = await aiClient.sendAudioChunk(
      path.join(AUDIO_DIR, 'binary_search_clean.ogg'),
      {
        glossaryHint: course.glossaryHint,
        startMs: 0,
        endMs: 7040,
      },
    );
    expect(res1.status).toBe(200);
    expect(res1.parsed.no_lecture_content).toBe(false);
    expect(res1.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const transcript1 =
      res1.parsed.verbatim_heard ?? res1.parsed.raw_transcript ?? '';
    expect(transcript1.toLowerCase()).toContain('binary search');

    await driver.injectFrame(
      makeCaptionTelemetry(lecture.id, transcript1, {
        timestampMs: 7040,
        source: 'live_audio',
      }),
    );
    const strip = page.getByTestId('live-transcript-text');
    await expect(strip).toBeVisible();
    await expect(strip).toContainText(/binary search/i);
    const stripHeight = await strip.evaluate((el) => el.getBoundingClientRect().height);
    expect(stripHeight).toBeLessThanOrEqual(48);

    const step1 = g4OpsToBlockDeltas(lecture.id, res1.parsed.ops, [], 0, 7040);
    expect(step1.nextBlocks.length).toBeGreaterThanOrEqual(1);
    await driver.injectFrame(
      makeNotebookDelta(
        { lectureId: lecture.id, revision: 1, mutations: step1.deltas },
        { revision: 1 },
      ),
    );

    const prose = page.locator('.ProseMirror');
    await expect(prose).toContainText(/binary search|sorted array|log/i);

    // Clip 2: backtrack_correction.ogg referencing target block
    const targetBlock = step1.nextBlocks[0];
    expect(targetBlock).toBeDefined();

    const priorContext = JSON.stringify(
      step1.nextBlocks.map((b) => ({
        id: b.id,
        type: b.type,
        content_md:
          b.id === targetBlock!.id
            ? 'Time complexity of this step is $O(n^2)$.'
            : b.contentMd,
      })),
    );

    const res2 = await aiClient.sendAudioChunk(
      path.join(AUDIO_DIR, 'backtrack_correction.ogg'),
      {
        priorContext,
        startMs: 7040,
        endMs: 13_590,
      },
    );
    expect(res2.status).toBe(200);
    expect(res2.parsed.no_lecture_content).toBe(false);
    expect(
      res2.parsed.ops.some(
        (op) =>
          (op.op === 'update_block' || op.op === 'retract_block') &&
          op.target_id === targetBlock!.id,
      ),
    ).toBe(true);

    const step2 = g4OpsToBlockDeltas(
      lecture.id,
      res2.parsed.ops,
      step1.nextBlocks,
      7040,
      13_590,
    );
    await driver.injectFrame(
      makeNotebookDelta(
        { lectureId: lecture.id, revision: 2, mutations: step2.deltas },
        { revision: 2 },
      ),
    );
    await page.waitForTimeout(1_200);
    await expect(prose).toContainText(/log\s*n|n\s*log\s*n/i);

    // Step 3: Idle Consolidator (gemini-4-hydrogen-medium)
    const drafts = step2.nextBlocks.map((b) => ({
      id: b.id,
      type: b.type,
      content_md: b.contentMd,
    }));
    const res3 = await aiClient.consolidateDrafts(drafts, {
      glossaryHint: course.glossaryHint,
    });
    expect(res3.status).toBe(200);
    expect(res3.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const step3 = g4OpsToBlockDeltas(
      lecture.id,
      res3.parsed.ops,
      step2.nextBlocks,
      0,
      13_590,
    );
    await driver.injectFrame(
      makeNotebookDelta(
        { lectureId: lecture.id, revision: 3, mutations: step3.deltas },
        { revision: 3 },
      ),
    );

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });
});
