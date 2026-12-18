import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makePermissionStatus,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import {
  inspectApkArtifacts,
  scanAndroidStringsForUx,
  verifyBridgeSchemaParity,
} from '../helpers/android-runner';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertModalFocusTrap,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
  assertZeroLayoutAnimations,
  assertZeroScrollJump,
} from '../helpers/ui-audit';
import {
  makeLectureOverflowBlocks,
  resolveScrollContainerSelector,
  runGradleSerialized,
} from './workload-helpers';

test.describe('Tier 4 Workload 8: Cold Start, Crash Recovery, Full UX Audit & APK', () => {
  test('Tier 4 Workload 8: First-launch cold start (<=2 taps to record), onRenderProcessGone anchor restore, Light/Dark sync, full UX-1..UX-9 audit, and APK artifact verification', async ({
    page,
  }) => {
    test.setTimeout(300_000);

    const driver = new BridgeDriver(page);
    await driver.open('/');

    const readyMsg = await driver.waitForIntent('notebook.ready');
    expect(readyMsg.op).toBe('notebook.ready');

    // Cold-start empty state with missing microphone permission pill
    await driver.injectFrames([
      makeVaultReset({ theme: 'light' }, { generation: 1 }),
      makeCaptureReset(
        {
          lectureId: null,
          captureState: 'IDLE',
          permissions: makePermissionStatus({
            microphoneGranted: false,
            notificationsGranted: true,
            batteryUnrestricted: true,
          }),
        },
        { generation: 1 },
      ),
      makeCaptureTelemetry({
        lectureId: null,
        captureState: 'IDLE',
        elapsedMs: 0,
      }),
      makeNotebookReset(
        {
          courses: [],
          activeCourseId: null,
          lectures: [],
          activeLectureId: null,
          blocks: [],
          revision: 0,
        },
        { generation: 1 },
      ),
    ]);

    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyHeadline)).toBeVisible();
    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptySubtitle)).toBeVisible();
    await expect(
      page.getByText(/Allow microphone to start recording/i),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    // Create course + start lecture in <= 2 taps
    await driver.createCourseUi({
      title: 'Operating Systems',
      colorLabel: 'Blue',
      topicKeywords: 'mutex, deadlock, semaphore',
    });
    const saveCourseMsg = await driver.waitForIntent('notebook.saveCourse');
    expect(saveCourseMsg.payload.title).toBe('Operating Systems');
    expect(saveCourseMsg.payload.glossaryHint).toBe('mutex, deadlock, semaphore');

    const course = makeCourse({
      id: 'course_w8',
      title: saveCourseMsg.payload.title,
      colorHex: saveCourseMsg.payload.colorHex,
      glossaryHint: saveCourseMsg.payload.glossaryHint ?? '',
    });

    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: null,
          captureState: 'IDLE',
          permissions: makePermissionStatus({
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          }),
        },
        { generation: 2 },
      ),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [],
          activeLectureId: null,
          blocks: [],
          revision: 0,
        },
        { generation: 2 },
      ),
    ]);

    // Tap 1: Start Lecture
    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe(course.id);

    const lecture = makeLecture({
      id: 'lec_w8',
      courseId: course.id,
      title: 'Lecture 1 — Synchronization',
      status: 'RECORDING',
    });
    const blocks = makeLectureOverflowBlocks(lecture.id, 18, 'blk_w8');
    const midAnchor = blocks[7];
    expect(midAnchor).toBeDefined();

    await driver.injectFrames([
      makeCaptureReset(
        {
          lectureId: lecture.id,
          captureState: 'RECORDING',
        },
        { generation: 3 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 120_000,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks,
          revision: 1,
        },
        { generation: 3 },
      ),
    ]);

    const scrollSelector = await resolveScrollContainerSelector(page);

    const liveTailBlock = makeNoteBlock({
      id: 'blk_w8_live_tail',
      lectureId: lecture.id,
      sortKey: 'a0018',
      type: 'paragraph',
      contentMd: 'Semaphore wait and signal operations maintain mutual exclusion.',
      status: 'draft',
      revision: 2,
    });

    // Scroll up, verify zero scroll jump during live patches, and verify Jump to live
    await driver.drainIntents();
    await assertZeroScrollJump(page, scrollSelector, async () => {
      await driver.injectFrame(
        makeNotebookDelta(
          {
            lectureId: lecture.id,
            revision: 2,
            mutations: [
              {
                type: 'insert',
                afterBlockId: blocks[17]!.id,
                block: liveTailBlock,
              },
            ],
          },
          { generation: 3, revision: 2 },
        ),
      );
    });

    await driver.clickJumpToLiveUi();
    await expect
      .poll(
        async () =>
          page.evaluate((sel) => {
            const el = document.querySelector(sel) as HTMLElement | null;
            if (!el) return -1;
            return el.scrollHeight - el.clientHeight - el.scrollTop;
          }, scrollSelector),
        { timeout: 3_000 },
      )
      .toBeLessThanOrEqual(4);

    // Scroll back to mid-lecture anchor (blk_w8_008) and confirm SaveAnchor BEFORE simulating crash
    const midAnchorLocator = page
      .locator(`[data-block-id="${midAnchor!.id}"], [data-id="${midAnchor!.id}"]`)
      .or(page.locator('.ProseMirror').getByText('int mid = low + (high - low) / 2;'))
      .first();
    await expect(midAnchorLocator).toBeAttached();
    await page.waitForTimeout(700);
    await driver.drainIntents();

    await page.evaluate(
      ({ sel, blockId }) => {
        const container = document.querySelector(sel) as HTMLElement | null;
        if (!container) throw new Error(`Scroll container "${sel}" not found`);
        let target = document.querySelector(
          `[data-block-id="${blockId}"], [data-id="${blockId}"]`,
        ) as HTMLElement | null;
        if (!target) {
          const walker = document.createTreeWalker(
            document.querySelector('.ProseMirror') ?? container,
            NodeFilter.SHOW_TEXT,
          );
          while (walker.nextNode()) {
            if (
              walker.currentNode.textContent?.includes('int mid = low + (high - low) / 2;')
            ) {
              target = walker.currentNode.parentElement;
              break;
            }
          }
        }
        if (!target) throw new Error(`Anchor block ${blockId} not found in DOM`);
        const containerRect = container.getBoundingClientRect();
        const targetRect = target.getBoundingClientRect();
        container.scrollTop += targetRect.top - containerRect.top - 4;
        container.dispatchEvent(new Event('scroll', { bubbles: true }));
      },
      { sel: scrollSelector, blockId: midAnchor!.id },
    );

    const anchorMsg = await driver.waitForIntent('notebook.saveAnchor', 3_000);
    expect(anchorMsg.payload.lectureId).toBe(lecture.id);
    expect(anchorMsg.payload.blockId).toBe(midAnchor!.id);

    // Simulate WebView renderer restart (onRenderProcessGone) re-hydrating at saved anchor
    await driver.open('/');
    const rehydrateReady = await driver.waitForIntent('notebook.ready');
    expect(rehydrateReady.op).toBe('notebook.ready');
    if (
      rehydrateReady.payload.anchorBlockId !== undefined &&
      rehydrateReady.payload.anchorBlockId !== null
    ) {
      expect(rehydrateReady.payload.anchorBlockId).toBe(anchorMsg.payload.blockId);
    }

    await driver.injectFrames([
      makeVaultReset({ theme: 'light' }, { generation: 1 }),
      makeCaptureReset(
        {
          lectureId: lecture.id,
          captureState: 'RECORDING',
        },
        { generation: 1 },
      ),
      makeCaptureTelemetry({
        lectureId: lecture.id,
        captureState: 'RECORDING',
        elapsedMs: 125_000,
      }),
      makeNotebookReset(
        {
          courses: [course],
          activeCourseId: course.id,
          lectures: [lecture],
          activeLectureId: lecture.id,
          blocks: [...blocks, liveTailBlock],
          revision: 2,
        },
        { generation: 1 },
      ),
    ]);

    const restoredAnchorLocator = page
      .locator(`[data-block-id="${midAnchor!.id}"], [data-id="${midAnchor!.id}"]`)
      .or(page.locator('.ProseMirror').getByText('int mid = low + (high - low) / 2;'))
      .first();
    await expect(restoredAnchorLocator).toBeVisible();

    const restoredScrollSelector = await resolveScrollContainerSelector(page);
    await expect
      .poll(
        async () =>
          await page.evaluate(
            (sel) => (document.querySelector(sel) as HTMLElement | null)?.scrollTop ?? 0,
            restoredScrollSelector,
          ),
        { timeout: 3_000 },
      )
      .toBeGreaterThan(0);

    const anchorInViewport = await page.evaluate(
      ({ sel, blockId }) => {
        const container = document.querySelector(sel) as HTMLElement | null;
        if (!container) return false;
        let target = document.querySelector(
          `[data-block-id="${blockId}"], [data-id="${blockId}"]`,
        ) as HTMLElement | null;
        if (!target) {
          const walker = document.createTreeWalker(
            document.querySelector('.ProseMirror') ?? container,
            NodeFilter.SHOW_TEXT,
          );
          while (walker.nextNode()) {
            if (
              walker.currentNode.textContent?.includes('int mid = low + (high - low) / 2;')
            ) {
              target = walker.currentNode.parentElement;
              break;
            }
          }
        }
        if (!target) return false;
        const cRect = container.getBoundingClientRect();
        const tRect = target.getBoundingClientRect();
        return tRect.bottom > cRect.top && tRect.top < cRect.bottom;
      },
      { sel: restoredScrollSelector, blockId: midAnchor!.id },
    );
    expect(anchorInViewport).toBe(true);

    // Full UX-1..UX-8 + Light/Dark sync + Modal focus traps
    await driver.setTheme('dark');
    const darkMsg = await driver.waitForIntent('vault.setTheme');
    expect(darkMsg.payload.theme).toBe('dark');

    await assertLightDarkContrast(page, { toggleThemes: true });
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
    await assertViewportLayout(page);
    await assertZeroLayoutAnimations(page);

    const settingsBtn = page.getByRole('button', { name: /^Settings$/i }).first();
    await settingsBtn.click();
    await assertModalFocusTrap(page, page.getByRole('dialog'), settingsBtn);

    const endBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first();
    await endBtn.click();
    await assertModalFocusTrap(page, page.getByRole('alertdialog'), endBtn);

    // Android Opaque-Box Parity, UX Static Scan, Build & APK Artifact Inspection
    const parity = await verifyBridgeSchemaParity();
    expect(parity.ok, parity.mismatches.join('\n')).toBe(true);

    const androidUx = await scanAndroidStringsForUx();
    expect(
      androidUx.ok,
      androidUx.violations.map((v) => `${v.file}:${v.line} ${v.rule} ${v.token}`).join('\n'),
    ).toBe(true);

    const gradleRes = await runGradleSerialized([
      ':app:testDebugUnitTest',
      ':app:assembleDebug',
    ]);
    expect(gradleRes.exitCode, gradleRes.stderr || gradleRes.stdout).toBe(0);
    expect(gradleRes.daemonStopped).toBe(true);

    const apk = await inspectApkArtifacts();
    expect(apk.exists, `APK not found at ${apk.apkPath}`).toBe(true);
    expect(apk.hasWebAssetsIndex).toBe(true);
    expect(apk.webAssetEntries).toBeGreaterThan(0);
    expect(apk.hasSileroVad).toBe(true);
    expect(apk.arm64NativeLibs.some((lib) => lib.includes('opus'))).toBe(true);
    expect(apk.missingManifestPermissions).toEqual([]);
  });
});
