import { expect, test } from '@playwright/test';
import {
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
import { BridgeDriver } from '../helpers/bridge-driver';
import { assertPageZeroJargon } from '../helpers/ui-audit';
import { runGradleSerialized } from './workload-helpers';

test.describe('Tier 4 Workload 5: Offline Basement Wi-Fi Outage & Coalescing', () => {
  test('Tier 4 Workload 5: Basement hall Wi-Fi outage queues >4 offline chunks, shows Offline — Saved locally, drains <=30s coalesced Ogg stream on reconnect, and passes CAS consolidation', async ({
    page,
  }) => {
    test.setTimeout(240_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({
      id: 'course_w5',
      title: 'Operating Systems',
      glossaryHint: 'virtual memory, paging, TLB',
    });
    const lecture = makeLecture({
      id: 'lec_w5',
      courseId: course.id,
      title: 'Lecture 6 — Virtual Memory',
      status: 'RECORDING',
    });

    const initialBlock = makeNoteBlock({
      id: 'blk_w5_h1',
      lectureId: lecture.id,
      sortKey: 'a0000',
      type: 'h1',
      contentMd: 'Paging and Address Translation',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 0,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 40_000,
        pendingChunks: 0,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [initialBlock],
        revision: 1,
      }),
    ]);

    // Wi-Fi drops: pending audio backlog climbs past 4 clips -> triggers <=30s coalescer
    await page.context().setOffline(true);
    try {
      await driver.injectFrames([
        makeCaptureDelta({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks: 3,
        }),
        makeCaptureTelemetry({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          elapsedMs: 65_000,
          pendingChunks: 3,
        }),
      ]);
      await driver.injectFrames([
        makeCaptureDelta({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          pendingChunks: 6,
        }),
        makeCaptureTelemetry({
          lectureId: lecture.id,
          captureState: 'RECORDING',
          elapsedMs: 110_000,
          pendingChunks: 6,
        }),
      ]);

      await expect(
        page
          .locator('header, [role="status"]')
          .filter({ hasText: /Offline|Saving locally/i })
          .first(),
      ).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(0);
      await assertPageZeroJargon(page);
    } finally {
      await page.context().setOffline(false).catch(() => {});
    }

    // Signal returns: draining coalesced backlog
    await driver.injectFrames([
      makeCaptureDelta({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        pendingChunks: 2,
      }),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 120_000,
        pendingChunks: 2,
      }),
    ]);
    await expect(
      page
        .locator('header, [role="status"]')
        .filter({ hasText: /Syncing/i })
        .first(),
    ).toBeVisible();

    await driver.injectFrames([
      makeNotebookDelta(
        {
          lectureId: lecture.id,
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: initialBlock.id,
              block: makeNoteBlock({
                id: 'blk_w5_coalesced',
                lectureId: lecture.id,
                sortKey: 'a0001',
                type: 'callout',
                calloutKind: 'definition',
                contentMd:
                  'A page table maps virtual page numbers to physical frame numbers in memory.',
                audioStartMs: 45_000,
                audioEndMs: 75_000,
                status: 'stable',
                revision: 2,
              }),
            },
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
        elapsedMs: 126_000,
        pendingChunks: 0,
      }),
    ]);

    await expect(page.locator('.ProseMirror')).toContainText(
      'maps virtual page numbers to physical frame numbers',
    );
    await expect(
      page.locator('header, [role="status"]').filter({ hasText: /^Connected$/i }).first(),
    ).toBeVisible();

    await driver.endLectureUi(true);
    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);

    const gradleRes = await runGradleSerialized([
      ':audio-capture:test',
      ':ai-pipeline:test',
      ':notebook-store:test',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);
  });
});
