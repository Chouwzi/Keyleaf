import { expect, test } from '@playwright/test';
import {
  makeAbnormalTermination,
  makeCaptureDelta,
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeEndpointHealthResult,
  makeExportResultData,
  makeIntentReplyError,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makePlaybackDelta,
  makePlaybackReset,
  makePlaybackTelemetry,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT, TABLET_VIEWPORTS } from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertModalFocusTrap,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
} from '../helpers/ui-audit';
import {
  assertModuleGradlePassed,
  hydrateActiveLecture,
  runModuleGradleOnce,
} from './tier2-helpers';

test.describe('Tier 2 Boundaries: F12-F16 Audio Player, Search, Organization, Export & UX', () => {
  // ---------------------------------------------------------------------------
  // F12 — Audio Timestamp Sync & Custom Floating Player
  // ---------------------------------------------------------------------------

  test('F12-T2-01: 80ms pre-roll clamps at 0ms for 00:00 blocks, clamps at durationMs at audio end, and passes :audio-playback unit suite', async ({
    page,
  }) => {
    test.setTimeout(360_000);
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_start_zero',
          contentMd: 'Opening definition at 00:00.',
          audioStartMs: 0,
          audioEndMs: 5_000,
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_near_end',
          contentMd: 'Closing remark near 00:59.',
          audioStartMs: 59_990,
          audioEndMs: 60_000,
          status: 'stable',
        }),
      ],
    });

    await driver.drainIntents();
    await driver.tapTimestampUi('00:00');
    const seekStart = await driver.waitForIntent('playback.seek');
    expect(seekStart.payload.lectureId).toBe(lecture.id);
    expect(seekStart.payload.positionMs).toBe(0);

    // Out-of-bounds progress (> durationMs) must clamp slider & displayed position
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 60_000,
        isPlaying: true,
        speed: 1.0,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 75_000,
        durationMs: 60_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    const slider = page.getByRole('slider', { name: /Audio position/i });
    await expect(slider).toBeVisible();
    const valNow = Number(await slider.getAttribute('aria-valuenow'));
    expect(valNow).toBeLessThanOrEqual(60_000);
    await expect(page.locator('body')).not.toContainText('01:15');

    const playbackSummary = await runModuleGradleOnce(
      ':audio-playback:testDebugUnitTest',
      'audio-playback/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(playbackSummary, 1);
  });

  test('F12-T2-02: playback speed control steps cleanly across 1.0x, 1.25x, 1.5x, 2.0x boundary values', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 120_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_spd',
          contentMd: 'Playback speed test block.',
          audioStartMs: 12_000,
          audioEndMs: 18_000,
          status: 'stable',
        }),
      ],
    });

    await driver.tapTimestampUi('00:12');
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 12_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
    ]);

    await assertCustomControlsOnly(page);
    const resolveSpeedTrigger = () =>
      page
        .getByRole('combobox', { name: /Playback speed|1\.0x|1\.25x|1\.5x|2\.0x/i })
        .or(
          page.getByRole('button', {
            name: /Playback speed|1\.0x|1\.25x|1\.5x|2\.0x/i,
          }),
        )
        .first();
    await expect(resolveSpeedTrigger()).toBeVisible();

    for (const expectedSpeed of [1.25, 1.5, 2.0, 1.0]) {
      const speedBtn = resolveSpeedTrigger();
      await expect(speedBtn).toBeVisible();
      const hasListboxPopup =
        (await speedBtn.getAttribute('aria-haspopup')) === 'listbox';

      await driver.drainIntents();
      await speedBtn.click();
      const listbox = page.getByRole('listbox');
      const listboxOpened =
        hasListboxPopup ||
        (await listbox
          .waitFor({ state: 'visible', timeout: 800 })
          .then(
            () => true,
            () => false,
          ));
      if (listboxOpened) {
        await expect(listbox).toBeVisible();
        const speedOptionPattern =
          expectedSpeed === 1.5
            ? /1\.50?x/i
            : new RegExp(
                `${expectedSpeed
                  .toFixed(expectedSpeed === 1 || expectedSpeed === 2 ? 1 : 2)
                  .replace('.', '\\.')}x`,
                'i',
              );
        await listbox.getByRole('option', { name: speedOptionPattern }).click();
      }
      const msg = await driver.waitForIntent('playback.setSpeed');
      expect(msg.payload.speed).toBeCloseTo(expectedSpeed, 2);

      await driver.injectFrames([
        makePlaybackDelta({ speed: expectedSpeed }),
        makePlaybackTelemetry({
          lectureId: lecture.id,
          positionMs: 12_000,
          durationMs: 120_000,
          isPlaying: true,
          speed: expectedSpeed,
        }),
      ]);
    }
  });

  test('F12-T2-03: CustomSlider keyboard navigation obeys ArrowLeft/Right (±5s), PageUp/Down (±15s), Home (0ms), and End (durationMs)', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_slider',
          contentMd: 'Slider keyboard navigation block.',
          audioStartMs: 10_000,
          audioEndMs: 15_000,
          status: 'stable',
        }),
      ],
    });

    await driver.tapTimestampUi('00:10');
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 60_000,
        isPlaying: false,
        speed: 1.0,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 10_000,
        durationMs: 60_000,
        isPlaying: false,
        speed: 1.0,
      }),
    ]);

    const slider = page.getByRole('slider', { name: /Audio position/i });
    await expect(slider).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuemin', '0');
    await expect(slider).toHaveAttribute('aria-valuemax', '60000');
    await expect(slider).toHaveAttribute('aria-valuenow', '10000');
    const valueText = (await slider.getAttribute('aria-valuetext')) ?? '';
    expect(valueText.trim().length).toBeGreaterThan(0);

    await slider.focus();

    const stepAndAssert = async (key: string, expectedPos: number) => {
      await driver.drainIntents();
      await page.keyboard.press(key);
      const seek = await driver.waitForIntent('playback.seek');
      expect(seek.payload.positionMs).toBe(expectedPos);
      await driver.injectFrame(
        makePlaybackTelemetry({
          lectureId: lecture.id,
          positionMs: expectedPos,
          durationMs: 60_000,
          isPlaying: false,
          speed: 1.0,
        }),
      );
      await expect(slider).toHaveAttribute('aria-valuenow', String(expectedPos));
    };

    await stepAndAssert('ArrowRight', 15_000);
    await stepAndAssert('ArrowLeft', 10_000);
    await stepAndAssert('PageUp', 25_000);
    await stepAndAssert('PageDown', 10_000);
    await stepAndAssert('Home', 0);
    await stepAndAssert('ArrowLeft', 0);
    await stepAndAssert('End', 60_000);
    await stepAndAssert('ArrowRight', 60_000);
  });

  test('F12-T2-04: AudioPlayerBar handles missing audioPath or durationMs=0 gracefully without NaN/Infinity or uncaught errors', async ({
    page,
  }) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (err) => pageErrors.push(err.message));

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [
        makeLecture({
          status: 'COMPLETED',
          audioPath: '',
          durationMs: 0,
        }),
      ],
      blocks: [
        makeNoteBlock({
          id: 'blk_no_audio',
          contentMd: 'Block when audio file is unavailable.',
          audioStartMs: 0,
          audioEndMs: 0,
          status: 'stable',
        }),
      ],
    });

    await driver.tapTimestampUi('00:00').catch(() => null);
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 0,
        isPlaying: false,
        available: false,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 0,
        durationMs: 0,
        isPlaying: false,
      }),
    ]);

    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toMatch(/\b(NaN|Infinity)\b/);
    expect(pageErrors).toEqual([]);
    await assertPageZeroJargon(page);
  });

  test('F12-T2-05: tapping missed-audio fallback card opens AudioPlayerBar and Close dismisses it', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 180_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_bm_play',
          type: 'audio_bookmark',
          contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
          audioStartMs: 120_000,
          audioEndMs: 130_000,
          status: 'stable',
        }),
      ],
    });

    await driver.drainIntents();
    const bmTrigger = page
      .locator('[data-audio-bookmark-label]')
      .or(page.getByText(APPROVED_CONTROL_TEXT.missedAudioCard))
      .first();
    await bmTrigger.click();

    const seekMsg = await driver.waitForIntent('playback.seek');
    expect(seekMsg.payload.positionMs).toBeGreaterThanOrEqual(119_000);

    await driver.injectFrames([
      makePlaybackReset({
        lectureId: 'lec_001',
        durationMs: 180_000,
        isPlaying: true,
      }),
      makePlaybackTelemetry({
        lectureId: 'lec_001',
        positionMs: 120_000,
        durationMs: 180_000,
        isPlaying: true,
      }),
    ]);

    const closeBtn = page.getByRole('button', { name: /Close audio player/i });
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    await expect(page.getByRole('slider', { name: /Audio position/i })).toBeHidden();
  });

  // ---------------------------------------------------------------------------
  // F13 — Room SQLite WAL + Bundled FTS5 Search (đ -> d & CS Symbols)
  // ---------------------------------------------------------------------------

  test('F13-T2-06: unaccented Vietnamese ("duong di") search renders matching "đường đi" hit and passes :notebook-store FTS5 unit suite', async ({
    page,
  }) => {
    test.setTimeout(360_000);
    const driver = new BridgeDriver(page);
    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED' });
    await hydrateActiveLecture(driver, {
      courses: [course],
      lectures: [lecture],
    });

    await driver.drainIntents();
    await driver.searchNotesUi('duong di');
    const queryMsg = await driver.waitForIntent('notebook.search');
    expect(queryMsg.payload.query).toBe('duong di');

    const hits = [
      {
        blockId: 'blk_vi_hit',
        lectureId: lecture.id,
        courseId: course.id,
        lectureTitle: lecture.title,
        courseTitle: course.title,
        blockType: 'paragraph' as const,
        snippet: 'Thuật toán tìm đường đi ngắn nhất trên đồ thị',
        audioStartMs: 42_000,
        rank: -1.5,
      },
    ];
    await driver.injectFrames([
      makeNotebookDelta({
        searchQuery: 'duong di',
        searchHits: hits,
      }),
      makeIntentReplyOk(queryMsg.intentId, { query: 'duong di', hits }),
    ]);

    await expect(page.getByText(/đường đi/i).first()).toBeVisible();
    await expect(page.getByText(/00:42/).first()).toBeVisible();

    const storeSummary = await runModuleGradleOnce(
      ':notebook-store:testDebugUnitTest',
      'notebook-store/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(storeSummary, 5);
  });

  test('F13-T2-07: CS symbol search ("std::vector" and "O(log n)") emits exact query and tapping result navigates to lecture', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const course = makeCourse();
    const lec1 = makeLecture({ id: 'lec_001', courseId: course.id, title: 'Lecture 1', status: 'COMPLETED' });
    const lec2 = makeLecture({ id: 'lec_002', courseId: course.id, title: 'Lecture 2 — STL', status: 'COMPLETED' });

    await hydrateActiveLecture(driver, {
      courses: [course],
      lectures: [lec1, lec2],
      activeLectureId: lec1.id,
    });

    await driver.drainIntents();
    await driver.searchNotesUi('std::vector');
    const q1 = await driver.waitForIntent('notebook.search');
    expect(q1.payload.query).toBe('std::vector');

    const vectorHits = [
      {
        blockId: 'blk_099',
        lectureId: 'lec_002',
        courseId: course.id,
        lectureTitle: lec2.title,
        courseTitle: course.title,
        blockType: 'code' as const,
        snippet: 'std::vector<int> values;',
        audioStartMs: 90_000,
        rank: -2.0,
      },
    ];
    await driver.injectFrames([
      makeNotebookDelta({
        searchQuery: 'std::vector',
        searchHits: vectorHits,
      }),
      makeIntentReplyOk(q1.intentId, { query: 'std::vector', hits: vectorHits }),
    ]);

    await driver.drainIntents();
    await page.getByText(/std::vector<int>/i).first().click();
    const sel = await driver.waitForIntent('notebook.selectLecture');
    expect(sel.payload.lectureId).toBe('lec_002');

    await driver.drainIntents();
    await driver.searchNotesUi('O(log n)');
    const q2 = await driver.waitForIntent('notebook.search');
    expect(q2.payload.query).toBe('O(log n)');
  });

  test('F13-T2-08: zero search results displays "No matching notes" and Clear search button restores course tree', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      courses: [makeCourse({ title: 'Data Structures' })],
    });

    await driver.searchNotesUi('xyznonexistent');
    const queryMsg = await driver.waitForIntent('notebook.search');
    await driver.injectFrames([
      makeNotebookDelta({ searchQuery: 'xyznonexistent', searchHits: [] }),
      makeIntentReplyOk(queryMsg.intentId, { query: 'xyznonexistent', hits: [] }),
    ]);

    await expect(page.getByText(/No matching notes/i)).toBeVisible();
    await assertPageZeroJargon(page);

    const clearBtn = page.getByRole('button', { name: /Clear search/i }).first();
    await expect(clearBtn).toBeVisible();
    await clearBtn.click();

    await expect(
      page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder),
    ).toHaveValue('');
    await expect(page.getByText('Data Structures').first()).toBeVisible();
  });

  test('F13-T2-09: empty and whitespace-only search queries do not emit SearchQuery and preserve sidebar tree', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      courses: [makeCourse({ title: 'Algorithms' })],
    });

    await driver.drainIntents();
    await driver.searchNotesUi('   ');
    await page.waitForTimeout(400);

    const outbound = await driver.drainIntents();
    expect(outbound.some((m) => m.op === 'notebook.search')).toBe(false);
    await expect(page.getByText('Algorithms').first()).toBeVisible();
  });

  test('F13-T2-10: rapid consecutive search typing debounces SearchQuery and ignores stale out-of-order SearchResults', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const course = makeCourse({ title: 'Course A' });
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED' });
    await hydrateActiveLecture(driver, {
      courses: [course],
      lectures: [lecture],
    });

    const input = page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder);
    await expect(input).toBeVisible();
    await driver.drainIntents();

    await input.click();
    await input.pressSequentially('binary', { delay: 20 });
    await page.waitForTimeout(500);

    const outbound = await driver.drainIntents();
    const searchMsgs = outbound.filter((m) => m.op === 'notebook.search');
    expect(searchMsgs.length).toBeGreaterThanOrEqual(1);
    expect(searchMsgs.length).toBeLessThan(6);
    expect((searchMsgs[searchMsgs.length - 1]?.payload as { query: string }).query).toBe('binary');

    // Inject fresh results for 'binary' at generation 2 then stale results for 'b' at generation 1 -> stale must not overwrite fresh
    await driver.injectFrame(
      makeNotebookDelta(
        {
          searchQuery: 'binary',
          searchHits: [
            {
              blockId: 'blk_fresh',
              lectureId: lecture.id,
              courseId: course.id,
              lectureTitle: lecture.title,
              courseTitle: course.title,
              blockType: 'paragraph',
              snippet: 'Fresh binary search hit',
              audioStartMs: 12_000,
              rank: -1.0,
            },
          ],
        },
        { generation: 2 },
      ),
    );
    await driver.injectFrame(
      makeNotebookDelta(
        {
          searchQuery: 'b',
          searchHits: [
            {
              blockId: 'blk_stale',
              lectureId: lecture.id,
              courseId: course.id,
              lectureTitle: lecture.title,
              courseTitle: course.title,
              blockType: 'paragraph',
              snippet: 'Stale single letter hit',
              audioStartMs: 5_000,
              rank: -0.5,
            },
          ],
        },
        { generation: 1 },
      ),
    );

    await expect(page.getByText('Fresh binary search hit')).toBeVisible();
    await expect(page.getByText('Stale single letter hit')).toBeHidden();
  });

  // ---------------------------------------------------------------------------
  // F14 — 2-Level Course & Lecture Organization
  // ---------------------------------------------------------------------------

  test('F14-T2-11: New Course dialog rejects blank Course Name and trims surrounding spaces on SaveCourse', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');
    await driver.waitForIntent('notebook.ready', 1_500).catch(() => null);
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: null,
        blocks: [],
      }),
    ]);

    await page.getByRole('button', { name: /New Course/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    await driver.drainIntents();
    await dialog.getByLabel(/Course Name/i).fill('   ');
    const createBtn = dialog.getByRole('button', {
      name: APPROVED_CONTROL_TEXT.createCourse,
    });
    if (await createBtn.isDisabled()) {
      await expect(createBtn).toBeDisabled();
    } else {
      await createBtn.click();
      await page.waitForTimeout(100);
      await expect(dialog).toBeVisible();
    }

    const afterBlank = await driver.drainIntents();
    expect(afterBlank.some((m) => m.op === 'notebook.saveCourse')).toBe(false);
    await assertPageZeroJargon(page);

    await dialog.getByLabel(/Course Name/i).fill('  Operating Systems  ');
    await dialog.getByLabel(/Topic Keywords/i).fill('  mutex, deadlock  ');
    await dialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.createCourse }).click();

    const saveMsg = await driver.waitForIntent('notebook.saveCourse');
    expect(saveMsg.payload.title).toBe('Operating Systems');
    expect(saveMsg.payload.glossaryHint).toBe('mutex, deadlock');
  });

  test('F14-T2-12: New Course dialog handles 120-char Course Name and 240-char Topic Keywords without clipping or overflow', async ({
    page,
  }) => {
    const longTitle = 'Advanced Distributed Operating Systems '.repeat(3).slice(0, 120);
    const longKeywords = 'consensus, raft, paxos, linearizability, vector clocks, '.repeat(5).slice(0, 240);

    const driver = new BridgeDriver(page);
    await driver.open('/');
    await driver.waitForIntent('notebook.ready', 1_500).catch(() => null);
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [],
        activeCourseId: null,
        lectures: [],
        activeLectureId: null,
        blocks: [],
      }),
    ]);

    await page.getByRole('button', { name: /New Course/i }).first().click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByLabel(/Course Name/i).fill(longTitle);
    await dialog.getByLabel(/Topic Keywords/i).fill(longKeywords);

    await assertViewportLayout(page, [
      { name: 'landscape', width: 1244, height: 780 },
      { name: 'splitScreen', width: 600, height: 780 },
    ]);

    await dialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.createCourse }).click();
    await driver.waitForIntent('notebook.saveCourse');

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [makeCourse({ id: 'course_long', title: longTitle, glossaryHint: longKeywords })],
          activeCourseId: 'course_long',
          lectures: [],
          activeLectureId: null,
          blocks: [],
        },
        { generation: 2 },
      ),
    );

    await assertViewportLayout(page, [
      { name: 'landscape', width: 1244, height: 780 },
      { name: 'splitScreen', width: 600, height: 780 },
    ]);
  });

  test('F14-T2-13 [UX-6]: Delete Lecture uses CustomAlertDialog with Cancel default focus and blocks delete while RECORDING', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const course = makeCourse();
    const liveLec = makeLecture({
      id: 'lec_live_del',
      courseId: course.id,
      title: 'Live Lecture',
      status: 'RECORDING',
    });
    const doneLec = makeLecture({
      id: 'lec_done_del',
      courseId: course.id,
      title: 'Finished Lecture',
      status: 'COMPLETED',
      durationMs: 60_000,
    });

    await hydrateActiveLecture(driver, {
      courses: [course],
      lectures: [liveLec, doneLec],
      activeLectureId: liveLec.id,
      capture: { lectureId: liveLec.id, captureState: 'RECORDING' },
      captureTelemetry: { lectureId: liveLec.id, captureState: 'RECORDING' },
    });

    // Open contextual menu on RECORDING lecture -> Delete must be disabled or blocked
    const liveMenuBtn = page
      .locator('aside')
      .getByRole('button', { name: /^(?:More|Lecture) options.*Live Lecture|Live Lecture.*options/i })
      .first();
    await expect(liveMenuBtn).toBeVisible();
    await liveMenuBtn.click();
    const disabledDelete = page
      .getByRole('menuitem', { name: /Delete|Stop recording/i })
      .or(page.getByRole('button', { name: /Delete|Stop recording/i }))
      .first();
    const isDisabled =
      (await disabledDelete.isDisabled().catch(() => false)) ||
      (await disabledDelete.getAttribute('aria-disabled')) === 'true' ||
      /Stop recording/i.test((await disabledDelete.innerText().catch(() => '')) || '');
    expect(isDisabled).toBe(true);
    await page.keyboard.press('Escape');

    // Switch to COMPLETED lecture in the lecture switcher popover, then open Delete -> CustomAlertDialog with Cancel focused by default
    await liveMenuBtn.click();
    await driver.drainIntents();
    await page.locator('[data-lecture-id="lec_done_del"]').click();
    const selectDone = await driver.waitForIntent('notebook.selectLecture');
    expect(selectDone.payload.lectureId).toBe(doneLec.id);
    await driver.injectFrame(makeNotebookDelta({ activeLectureId: doneLec.id }));

    const doneMenuBtn = page
      .locator('aside')
      .getByRole('button', { name: /^(?:More|Lecture) options.*Finished Lecture|Finished Lecture.*options/i })
      .first();
    await expect(doneMenuBtn).toBeVisible();
    await doneMenuBtn.click();
    await page
      .getByRole('menuitem', { name: /^Delete$/i })
      .or(page.getByRole('button', { name: /^Delete$/i }))
      .first()
      .click();

    const alertDlg = page.getByRole('alertdialog');
    await expect(alertDlg).toBeVisible();
    await expect(alertDlg.getByRole('button', { name: /^Cancel$/i })).toBeFocused();
    await assertModalFocusTrap(page, alertDlg);
    await assertCustomControlsOnly(page);

    // Re-open and confirm delete
    await doneMenuBtn.click();
    await page
      .getByRole('menuitem', { name: /^Delete$/i })
      .or(page.getByRole('button', { name: /^Delete$/i }))
      .first()
      .click();
    await expect(alertDlg).toBeVisible();
    await driver.drainIntents();
    await alertDlg.getByRole('button', { name: /^Delete$/i }).click();

    const delMsg = await driver.waitForIntent('notebook.deleteLecture');
    expect(delMsg.payload.lectureId).toBe('lec_done_del');
  });

  test('F14-T2-14: End button requires CustomAlertDialog ("Keep Recording" default focus) when RECORDING, but stops directly when PAUSED', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);

    await driver.drainIntents();
    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first().click();

    const alertDlg = page.getByRole('alertdialog');
    await expect(alertDlg).toBeVisible();
    await expect(alertDlg).toContainText(APPROVED_CONTROL_TEXT.endLectureConfirmTitle);
    const keepBtn = alertDlg.getByRole('button', { name: APPROVED_CONTROL_TEXT.keepRecording });
    await expect(keepBtn).toBeFocused();
    await keepBtn.click();
    await expect(alertDlg).toBeHidden();

    const afterKeep = await driver.drainIntents();
    expect(afterKeep.some((m) => m.op === 'capture.stop')).toBe(false);

    // Transition to PAUSED -> End stops immediately without modal
    await driver.injectFrames([
      makeCaptureDelta({ lectureId: lecture.id, captureState: 'PAUSED' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'PAUSED' }),
    ]);
    await driver.drainIntents();
    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end }).first().click();
    await expect(alertDlg).toBeHidden();

    const stopMsg = await driver.waitForIntent('capture.stop');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);
  });

  test('F14-T2-15: switching between empty course ("No lectures yet" + "Start Lecture") and populated course updates canvas accurately', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const courseA = makeCourse({ id: 'course_a', title: 'Course A' });
    const courseB = makeCourse({ id: 'course_b', title: 'Course B' });
    const lecA = makeLecture({ id: 'lec_a', courseId: courseA.id, status: 'COMPLETED' });

    await hydrateActiveLecture(driver, {
      courses: [courseA, courseB],
      activeCourseId: courseA.id,
      lectures: [lecA],
      activeLectureId: lecA.id,
      blocks: [makeNoteBlock({ lectureId: lecA.id, contentMd: 'Course A content' })],
    });

    await driver.drainIntents();
    await driver.selectCourseUi('Course B');
    const selCourse = await driver.waitForIntent('notebook.selectCourse');
    expect(selCourse.payload.courseId).toBe('course_b');

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [courseA, courseB],
          activeCourseId: 'course_b',
          lectures: [],
          activeLectureId: null,
          blocks: [],
        },
        { generation: 2 },
      ),
    );

    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyCourseHeadline)).toBeVisible();
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.startLecture }),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.drainIntents();
    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe('course_b');
  });

  // ---------------------------------------------------------------------------
  // F15 — Markdown Copy & Export
  // ---------------------------------------------------------------------------

  test('F15-T2-16: Markdown export excludes retracted blocks, preserves user_locked blocks, and passes :notebook-store export suite', async ({
    page,
  }) => {
    test.setTimeout(360_000);
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 60_000 })],
      blocks: [
        makeNoteBlock({
          id: 'blk_exp_stable',
          sortKey: 'a0',
          contentMd: 'Kept stable point',
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_exp_locked',
          sortKey: 'a1',
          contentMd: 'User locked point',
          status: 'user_locked',
        }),
        makeNoteBlock({
          id: 'blk_exp_ret',
          sortKey: 'a2',
          contentMd: 'Retracted hidden point',
          status: 'retracted',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror')).toContainText('Kept stable point');
    await expect(page.locator('.ProseMirror')).toContainText('User locked point');
    await expect(page.locator('.ProseMirror')).not.toContainText('Retracted hidden point');

    await driver.drainIntents();
    await driver.exportNotesUi('Save Note File');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
    expect(expMsg.payload.mode).toBe('file');

    const storeSummary = await runModuleGradleOnce(
      ':notebook-store:testDebugUnitTest',
      'notebook-store/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(storeSummary, 5);
  });

  test('F15-T2-17: exporting an empty lecture with zero blocks emits ExportMarkdown cleanly and displays ExportResult feedback', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 10_000 })],
      blocks: [],
    });

    await driver.drainIntents();
    await driver.exportNotesUi('Save Note File');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload).toEqual({ lectureId: lecture.id, mode: 'file' });

    await driver.injectFrame(
      makeIntentReplyOk(
        expMsg.intentId,
        makeExportResultData({ ok: true, mode: 'file', message: 'Saved' }),
      ),
    );
    await expect(page.getByText(/^Saved$/i).first()).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F15-T2-18: Copy Notes emits ExportMarkdown(mode="clipboard") and shows "Copied" feedback passing UX-1/UX-2', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 30_000 })],
      blocks: [makeNoteBlock({ status: 'stable' })],
    });

    await driver.drainIntents();
    await driver.exportNotesUi('Copy Notes');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload).toEqual({ lectureId: lecture.id, mode: 'clipboard' });

    await driver.injectFrame(
      makeIntentReplyOk(
        expMsg.intentId,
        makeExportResultData({ ok: true, mode: 'clipboard', message: 'Copied' }),
      ),
    );
    await expect(page.getByText(/^Copied$/i).first()).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F15-T2-19: failed ExportResult (ok=false) displays plain-language error banner without jargon or stacktraces', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 30_000 })],
      blocks: [makeNoteBlock({ status: 'stable' })],
    });

    await driver.exportNotesUi('Save Note File');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    await driver.injectFrame(
      makeIntentReplyError(
        expMsg.intentId,
        'INTERNAL_ERROR',
        'Could not save note file. Please try again.',
      ),
    );

    await expect(
      page.getByText('Could not save note file. Please try again.'),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F15-T2-20: Export popover fits bounds across 1244x780 & 600x780, restores focus on Escape, and exports rich lecture blocks', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 90_000 })],
      blocks: [
        makeNoteBlock({ id: 'b1', type: 'h1', contentMd: '# Trees', sortKey: 'a0' }),
        makeNoteBlock({ id: 'b2', type: 'math', contentMd: '$$h = O(\\log n)$$', sortKey: 'a1' }),
        makeNoteBlock({ id: 'b3', type: 'code', codeLang: 'cpp', contentMd: 'int h = 0;', sortKey: 'a2' }),
        makeNoteBlock({ id: 'b4', type: 'callout', calloutKind: 'exam_tip', contentMd: 'Know height proof.', sortKey: 'a3' }),
        makeNoteBlock({ id: 'b5', type: 'audio_bookmark', contentMd: APPROVED_CONTROL_TEXT.missedAudioCard, audioStartMs: 45_000, audioEndMs: 50_000, sortKey: 'a4' }),
      ],
    });

    const exportBtn = page.getByRole('button', { name: APPROVED_CONTROL_TEXT.exportButton }).first();
    await expect(exportBtn).toBeVisible();
    await exportBtn.focus();
    await exportBtn.click();

    const copyOption = page
      .getByRole('menuitem', { name: APPROVED_CONTROL_TEXT.copyNotes })
      .or(page.getByRole('button', { name: APPROVED_CONTROL_TEXT.copyNotes }))
      .first();
    await expect(copyOption).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(copyOption).toBeHidden();
    await expect(exportBtn).toBeFocused();

    await assertViewportLayout(page, [
      { name: 'landscape', width: 1244, height: 780 },
      { name: 'splitScreen', width: 600, height: 780 },
    ]);

    await driver.drainIntents();
    await driver.exportNotesUi('Copy Notes');
    const expMsg = await driver.waitForIntent('notebook.exportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
  });

  // ---------------------------------------------------------------------------
  // F16 + UX-4..UX-6 — Settings, Theme, Contrast, Viewports & Accessibility
  // ---------------------------------------------------------------------------

  test('F16-T2-21 [UX-4]: Light (#ffffff) and Dark (#0b0d12) populated workspace passes >=4.5:1 contrast, 0 gradients, and emits vault.setTheme', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      lectures: [makeLecture({ status: 'COMPLETED', durationMs: 120_000 })],
      blocks: [
        makeNoteBlock({ id: 'b1', type: 'h1', contentMd: '# Contrast Audit', sortKey: 'a0' }),
        makeNoteBlock({ id: 'b2', type: 'callout', calloutKind: 'definition', contentMd: 'Flat surface check.', sortKey: 'a1' }),
        makeNoteBlock({ id: 'b3', type: 'code', codeLang: 'cpp', contentMd: 'int x = 1;', sortKey: 'a2' }),
        makeNoteBlock({ id: 'b4', type: 'math', contentMd: '$$O(\\log n)$$', audioStartMs: 10_000, audioEndMs: 15_000, sortKey: 'a3' }),
      ],
    });

    await driver.tapTimestampUi('00:10');
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: 'lec_001',
        durationMs: 120_000,
        isPlaying: false,
      }),
      makePlaybackTelemetry({
        lectureId: 'lec_001',
        positionMs: 10_000,
        durationMs: 120_000,
        isPlaying: false,
      }),
    ]);

    const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(lightBg).toBe('rgb(255, 255, 255)');
    await assertLightDarkContrast(page, { toggleThemes: true });

    await driver.drainIntents();
    await driver.setTheme('dark');
    const themeMsg = await driver.waitForIntent('vault.setTheme');
    expect(themeMsg.payload.theme).toBe('dark');

    const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(darkBg).toBe('rgb(11, 13, 18)');
    await assertLightDarkContrast(page);
  });

  test('F16-T2-22 [UX-5]: all 3 tablet viewports (1244x780, 600x780, 780x1244) have 0 overflow and auto-collapse sidebar <960px', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [makeNoteBlock({ status: 'stable' })],
    });

    // At 1244x780 landscape, sidebar is open by default
    await page.setViewportSize({ width: 1244, height: 780 });
    await expect(
      page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder),
    ).toBeVisible();

    // At 600x780 split-screen & 780x1244 portrait (<960px), sidebar auto-collapses into drawer
    for (const vp of [
      { width: 600, height: 780 },
      { width: 780, height: 1244 },
    ]) {
      await page.setViewportSize(vp);
      const showSidebarBtn = page.getByRole('button', { name: /Show sidebar/i });
      await expect(showSidebarBtn).toBeVisible();
      await showSidebarBtn.click();
      await expect(
        page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder),
      ).toBeVisible();
      await page.getByRole('button', { name: /Hide sidebar/i }).first().click();
    }

    await assertViewportLayout(page, TABLET_VIEWPORTS);
  });

  test('F16-T2-23 [UX-6]: interactive controls across recording workspace, AudioPlayerBar, and Settings meet >=44x44px and >=8px gap', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_tt_code',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'int n = 10;',
          audioStartMs: 12_000,
          audioEndMs: 16_000,
          status: 'stable',
        }),
      ],
    });

    await assertTouchTargets(page);

    await driver.injectFrames([
      makeCaptureDelta({ lectureId: lecture.id, captureState: 'PAUSED' }),
      makeCaptureTelemetry({ lectureId: lecture.id, captureState: 'PAUSED' }),
    ]);
    await driver.tapTimestampUi('00:12');
    await driver.injectFrames([
      makePlaybackReset({
        lectureId: lecture.id,
        durationMs: 60_000,
        isPlaying: true,
      }),
      makePlaybackTelemetry({
        lectureId: lecture.id,
        positionMs: 12_000,
        durationMs: 60_000,
        isPlaying: true,
      }),
    ]);
    await assertTouchTargets(page);

    await driver.openSettingsUi();
    await assertTouchTargets(page);
  });

  test('F16-T2-24 [UX-6]: Settings CustomDialog and New Course CustomDialog trap Tab focus, close on Escape, and restore focus', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver);

    const settingsBtn = page.getByRole('button', { name: /^Settings$/i }).first();
    await settingsBtn.focus();
    await settingsBtn.click();
    await assertModalFocusTrap(page, page.getByRole('dialog'), settingsBtn);

    await page.getByRole('button', { name: /Keyleaf home/i }).first().click();
    const newCourseBtn = page.getByRole('button', { name: /New course/i }).first();
    await newCourseBtn.focus();
    await newCourseBtn.click();
    await assertModalFocusTrap(page, page.getByRole('dialog'), newCourseBtn);
  });

  test('F16-T2-25: Settings Private Access section defaults collapsed (aria-expanded=false) and saves Service ID/Secret cleanly', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      endpoint: { cfAccessClientId: '' },
      hasCfAccess: false,
    });

    await driver.openSettingsUi();
    const dialog = page.getByRole('dialog');
    const privateToggle = dialog.getByRole('button', {
      name: APPROVED_CONTROL_TEXT.privateAccessLabel,
    });
    await expect(privateToggle).toHaveAttribute('aria-expanded', 'false');
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceIdLabel)).toBeHidden();

    await privateToggle.click();
    await expect(privateToggle).toHaveAttribute('aria-expanded', 'true');
    const idInput = dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceIdLabel);
    const secretInput = dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceSecretLabel);
    await expect(idInput).toBeVisible();
    await expect(secretInput).toBeVisible();

    await idInput.fill('svc-id-123');
    await secretInput.fill('svc-secret-xyz');
    await driver.drainIntents();
    await dialog.getByRole('button', { name: /^Save$/i }).click();

    const saveMsg = await driver.waitForIntent('vault.updateEndpoint');
    expect(saveMsg.payload.config.cfAccessClientId).toBe('svc-id-123');
    expect(saveMsg.payload.writeOnlySecrets?.cfAccessClientSecret).toBe('svc-secret-xyz');
  });

  test('F16-T2-26: Settings Access Key stays redacted on load, allows fill/paste, and toggles Show/Hide visibility', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      hasApiKey: true,
    });

    await driver.openSettingsUi();
    const dialog = page.getByRole('dialog');
    const keyInput = dialog.getByLabel(APPROVED_CONTROL_TEXT.accessKeyLabel, { exact: true });
    await expect(keyInput).toHaveAttribute('type', 'password');
    // HostLink VaultProjection never exposes raw credentials back to the WebView DOM
    await expect(keyInput).toHaveValue('');
    await expect(dialog.getByText(/Saved securely on this device/i).first()).toBeVisible();

    const revealBtn = dialog
      .getByRole('button', { name: /^(?:Show|Hide)(?:\s+value|\s*key)?$/i })
      .first();
    await expect(revealBtn).toHaveAttribute('aria-pressed', 'false');
    await revealBtn.click();
    await expect(revealBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(keyInput).toHaveAttribute('type', 'text');

    await keyInput.fill('sk-custom-999');
    await revealBtn.click();
    await expect(keyInput).toHaveAttribute('type', 'password');

    await driver.drainIntents();
    await dialog.getByRole('button', { name: /^Save$/i }).click();
    const saveMsg = await driver.waitForIntent('vault.updateEndpoint');
    expect(saveMsg.payload.writeOnlySecrets?.apiKey).toBe('sk-custom-999');
  });

  test('F16-T2-27: Settings Test Connection renders inline connected latency and unreachable-server errors with zero jargon/emojis', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver);

    await driver.openSettingsUi();
    await driver.drainIntents();
    await driver.testConnectionUi();
    const req1 = await driver.waitForIntent('vault.testEndpoint');

    await driver.injectFrame(
      makeIntentReplyOk(
        req1.intentId,
        makeEndpointHealthResult({ ok: true, latencyMs: 2_100 }),
      ),
    );
    await expect(page.getByRole('dialog').getByText(/Connected/i)).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.drainIntents();
    await driver.testConnectionUi();
    const req2 = await driver.waitForIntent('vault.testEndpoint');
    await driver.injectFrame(
      makeIntentReplyError(
        req2.intentId,
        'NETWORK_ERROR',
        'Could not reach server. Check the address or Wi-Fi.',
      ),
    );

    await expect(
      page.getByRole('dialog').getByText('Could not reach server. Check the address or Wi-Fi.'),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F16-T2-28: missing Mic permission & post-abnormal-termination battery guidance show non-blocking status pills and keep Settings usable', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    const course = makeCourse();

    await driver.open('/');
    await driver.waitForIntent('notebook.ready', 1_500).catch(() => null);
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        captureState: 'IDLE',
        lectureId: null,
        permissions: {
          microphoneGranted: false,
          notificationsGranted: false,
          batteryUnrestricted: false,
        },
        lastAbnormalTermination: null,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [],
        activeLectureId: null,
        blocks: [],
      }),
    ]);

    const micBanner = page.getByText(/Allow microphone/i).first();
    const batteryBanner = page.getByText(/Keep recording/i).first();
    await expect(micBanner).toBeVisible();
    await expect(batteryBanner).toBeHidden();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);

    await driver.drainIntents();
    await page.getByRole('button', { name: /^Allow$/i }).first().click();
    const permMsg = await driver.waitForIntent('capture.requestPermissions');
    expect(['microphone', 'battery', 'notifications', 'all']).toContain(permMsg.payload.kind);

    // Grant mic without abnormal termination -> Play Vitals policy keeps battery prompt hidden
    await driver.injectFrame(
      makeCaptureDelta({
        permissions: {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: false,
        },
        lastAbnormalTermination: null,
      }),
    );
    await expect(micBanner).toBeHidden();
    await expect(batteryBanner).toBeHidden();

    // After an OEM abnormal termination -> recovery battery guidance pill surfaces cleanly
    await driver.injectFrame(
      makeCaptureDelta({
        lastAbnormalTermination: makeAbnormalTermination({ oemGuidanceAvailable: true }),
      }),
    );
    await expect(batteryBanner).toBeVisible();

    // Non-blocking: Settings dialog can still be opened and closed cleanly
    await driver.openSettingsUi();
    await expect(page.getByRole('dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
  });
});
