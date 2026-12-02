import { expect, test } from '@playwright/test';
import {
  makeAudioStatus,
  makeCourse,
  makeExportResult,
  makeHydrateState,
  makeLecture,
  makeNoteBlock,
  makePlaybackProgress,
  makeSearchResults,
  makeTestConnectionResult,
  type SearchHit,
} from '../fixtures/bridge/sample-envelopes';
import {
  APPROVED_CONTROL_TEXT,
  TABLET_VIEWPORTS,
} from '../fixtures/lexicon/ux-rules';
import {
  scanAndroidStringsForUx,
  verifyBridgeSchemaParity,
} from '../helpers/android-runner';
import { BridgeDriver } from '../helpers/bridge-driver';
import { readE2eConfig } from '../helpers/env';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertModalFocusTrap,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
  scanWebSourceForUx,
} from '../helpers/ui-audit';

test.describe('Tier 1 — F12..F16 Playback, Search, Organization, Export, Settings & UX Baselines', () => {
  // ── F12: Audio Timestamp Sync & Floating Player (5 tests) ──────────────────

  test('F12: block [mm:ss] timestamp is visible without hover and tapping emits SeekAudio', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 120_000 });
    const blk = makeNoteBlock({
      id: 'blk_001',
      lectureId: lecture.id,
      audioStartMs: 12_000,
      audioEndMs: 19_000,
      status: 'stable',
    });

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk],
      }),
    );

    const tsBtn = page.getByRole('button', { name: /00:12/ }).first();
    await expect(tsBtn).toBeVisible();
    const metrics = await tsBtn.evaluate((el) => ({
      opacity: Number.parseFloat(getComputedStyle(el).opacity),
      height: el.getBoundingClientRect().height,
    }));
    expect(metrics.opacity).toBeGreaterThan(0.4);
    expect(metrics.height).toBeGreaterThanOrEqual(43.5);

    await driver.drainOutbound();
    await driver.tapTimestampUi('00:12');
    const seek = await driver.waitForOutbound('SeekAudio');
    expect(seek.payload.lectureId).toBe(lecture.id);
    expect(seek.payload.positionMs).toBe(12_000);
  });

  test('F12: PlaybackProgress renders custom Audio Player Bar and highlights matching active block', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 120_000 });
    const blk = makeNoteBlock({
      id: 'blk_001',
      lectureId: lecture.id,
      audioStartMs: 12_000,
      audioEndMs: 19_000,
      status: 'stable',
    });

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blk],
      }),
    );

    await driver.injectEnvelope({
      type: 'PlaybackProgress',
      requestId: null,
      payload: makePlaybackProgress({
        lectureId: lecture.id,
        positionMs: 15_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
    });

    const slider = page.getByRole('slider', { name: /Audio position/i });
    await expect(slider).toBeVisible();
    await expect(slider).toHaveAttribute('aria-valuetext', /\S+/);
    await expect(page.getByText(/00:15\s*\/\s*02:00/)).toBeVisible();
    await expect(page.getByRole('button', { name: /Pause audio/i })).toBeVisible();

    const activeBlk = page.locator('.ProseMirror [data-block-id="blk_001"]');
    const isHighlighted = await activeBlk.evaluate(
      (el) =>
        el.getAttribute('data-active-playback') === 'true' ||
        el.getAttribute('data-playing') === 'true' ||
        el.getAttribute('aria-current') !== null,
    );
    expect(isHighlighted).toBe(true);
  });

  test('F12: Audio Player Play/Pause and CustomSlider keyboard/pointer seek emit bridge commands', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 120_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.injectEnvelope({
      type: 'PlaybackProgress',
      requestId: null,
      payload: makePlaybackProgress({
        lectureId: lecture.id,
        positionMs: 15_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
    });

    await driver.drainOutbound();
    await page.getByRole('button', { name: /Pause audio/i }).click();
    const toggleMsg = await driver.waitForOutbound('TogglePlayPause');
    expect(toggleMsg.payload.lectureId).toBe(lecture.id);

    const slider = page.getByRole('slider', { name: /Audio position/i });
    await slider.focus();
    await page.keyboard.press('ArrowRight');
    const seekMsg = await driver.waitForOutbound('SeekAudio');
    expect(seekMsg.payload.positionMs).toBeGreaterThan(15_000);

    await assertCustomControlsOnly(page);
  });

  test('F12: custom speed selector changes playback speed without native <select>', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 120_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.injectEnvelope({
      type: 'PlaybackProgress',
      requestId: null,
      payload: makePlaybackProgress({
        lectureId: lecture.id,
        positionMs: 15_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
    });

    await driver.drainOutbound();
    const speedBtn = page.locator('[aria-label="Playback speed"]').first();
    await expect(speedBtn).toBeVisible();
    await speedBtn.click();

    const opt15 = page.getByRole('option', { name: /1\.5x/i }).or(
      page.getByRole('button', { name: /1\.5x/i }),
    );
    if (await opt15.first().isVisible().catch(() => false)) {
      await opt15.first().click();
    } else {
      await speedBtn.click();
    }

    const speedMsg = await driver.waitForOutbound('SetPlaybackSpeed');
    expect(speedMsg.payload.speed).toBe(1.5);
    await assertCustomControlsOnly(page);
  });

  test('F12: closing Audio Player Bar hides player and player controls meet 44px touch target minimum', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 120_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.injectEnvelope({
      type: 'PlaybackProgress',
      requestId: null,
      payload: makePlaybackProgress({
        lectureId: lecture.id,
        positionMs: 15_000,
        durationMs: 120_000,
        isPlaying: true,
        speed: 1.0,
      }),
    });

    const slider = page.getByRole('slider', { name: /Audio position/i });
    await expect(slider).toBeVisible();
    await assertTouchTargets(page);

    await page.locator('button[aria-label="Close audio player"]').click();
    await expect(slider).toBeHidden();
    await expect(page.locator('[aria-label="Playback speed"]')).toBeHidden();
  });

  // ── F13: Room SQLite WAL + Bundled FTS5 Search (5 tests) ───────────────────

  test('F13: Sidebar search input emits SearchQuery and renders SearchResults metadata', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 50_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    );

    await driver.drainOutbound();
    await driver.searchNotesUi('binary search');
    const queryMsg = await driver.waitForOutbound('SearchQuery');
    expect(queryMsg.payload.query).toBe('binary search');

    const hit: SearchHit = {
      blockId: 'blk_001',
      lectureId: lecture.id,
      courseId: course.id,
      lectureTitle: lecture.title,
      courseTitle: course.title,
      blockType: 'paragraph',
      snippet: 'Binary search halves the sorted search interval.',
      audioStartMs: 12_000,
      rank: -1.42,
    };
    await driver.injectEnvelope(makeSearchResults('binary search', [hit]));

    await expect(page.getByText(course.title).first()).toBeVisible();
    await expect(page.getByText(lecture.title).first()).toBeVisible();
    await expect(page.getByText(/Binary search halves the sorted search interval\./i)).toBeVisible();
    await expect(page.getByText(/00:12/).first()).toBeVisible();
  });

  test('F13: supports unaccented Vietnamese and d->d folded search queries', async ({ page }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ title: 'Cấu trúc dữ liệu' });
    const lecture = makeLecture({
      courseId: course.id,
      title: 'Buổi 2 — Cây nhị phân',
      status: 'COMPLETED',
    });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    );

    await driver.drainOutbound();
    await driver.searchNotesUi('duong di cay nhi phan');
    const queryMsg = await driver.waitForOutbound('SearchQuery');
    expect(queryMsg.payload.query).toBe('duong di cay nhi phan');

    await driver.injectEnvelope(
      makeSearchResults('duong di cay nhi phan', [
        {
          blockId: 'blk_vi_1',
          lectureId: lecture.id,
          courseId: course.id,
          lectureTitle: lecture.title,
          courseTitle: course.title,
          blockType: 'paragraph',
          snippet: 'Đường đi trên cây nhị phân có độ dài tối đa h.',
          audioStartMs: 24_000,
          rank: -2.1,
        },
      ]),
    );

    await expect(page.getByText(/Đường đi trên cây nhị phân/i)).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F13: CS symbol search hit navigates to lecture and highlights matched block', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lec1 = makeLecture({ id: 'lec_001', courseId: course.id, title: 'Lecture 1', status: 'COMPLETED' });
    const lec2 = makeLecture({ id: 'lec_002', courseId: course.id, title: 'Lecture 2 — STL', status: 'COMPLETED' });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lec1, lec2],
        activeLectureId: lec1.id,
      }),
    );

    await driver.searchNotesUi('std::vector');
    await driver.waitForOutbound('SearchQuery');

    await driver.injectEnvelope(
      makeSearchResults('std::vector', [
        {
          blockId: 'blk_042',
          lectureId: 'lec_002',
          courseId: course.id,
          lectureTitle: lec2.title,
          courseTitle: course.title,
          blockType: 'code',
          snippet: 'std::vector<int> values;',
          audioStartMs: 42_000,
          rank: -3.0,
        },
      ]),
    );

    await driver.drainOutbound();
    await page.getByText(/std::vector<int> values;/i).first().click();
    const selectMsg = await driver.waitForOutbound('SelectLecture');
    expect(selectMsg.payload.lectureId).toBe('lec_002');
  });

  test('F13: empty SearchResults renders plain-language empty state with zero FTS5/SQLite jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
      }),
    );

    await driver.searchNotesUi('nonexistent_xyz');
    await driver.waitForOutbound('SearchQuery');
    await driver.injectEnvelope(makeSearchResults('nonexistent_xyz', []));

    await expect(page.getByText(/No matching notes/i)).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Clear search', exact: true }).filter({ hasText: 'Clear search' }),
    ).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F13: Clear search button clears query and restores course and lecture tree', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ title: 'Data Structures' });
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED' });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
      }),
    );

    await driver.searchNotesUi('nonexistent_xyz');
    await driver.waitForOutbound('SearchQuery');
    await driver.injectEnvelope(makeSearchResults('nonexistent_xyz', []));

    const clearBtn = page.locator('button[aria-label="Clear search"]').first();
    await expect(clearBtn).toBeVisible();
    await clearBtn.click();

    await expect(page.getByPlaceholder(APPROVED_CONTROL_TEXT.searchPlaceholder)).toHaveValue('');
    await expect(page.locator('aside').getByText('Data Structures').first()).toBeVisible();
  });

  // ── F14: 2-Level Course & Lecture Organization (5 tests) ───────────────────

  test('F14: first-launch New Course dialog uses plain Topic Keywords and emits SaveCourse', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    await driver.drainOutbound();
    await driver.createCourseUi({
      title: 'Operating Systems',
      colorLabel: 'Teal',
      topicKeywords: 'mutex, deadlock, paging',
    });

    const saveMsg = await driver.waitForOutbound('SaveCourse');
    expect(saveMsg.payload.title).toBe('Operating Systems');
    expect(saveMsg.payload.glossaryHint).toBe('mutex, deadlock, paging');
    await assertPageZeroJargon(page);
  });

  test('F14: empty course view starts a lecture in 1 tap via Start Lecture', async ({ page }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [],
        activeLectureId: null,
      }),
    );

    await expect(page.getByText(APPROVED_CONTROL_TEXT.emptyCourseHeadline)).toBeVisible();
    await driver.drainOutbound();
    await driver.startLectureUi();
    const startMsg = await driver.waitForOutbound('StartLecture');
    expect(startMsg.payload.courseId).toBe(course.id);
  });

  test('F14: Pause and Resume emit bridge commands and maintain >=8px separation from End', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        audioStatus: makeAudioStatus({ lectureId: lecture.id, captureState: 'RECORDING' }),
      }),
    );

    await assertTouchTargets(page);
    await driver.drainOutbound();
    await driver.pauseLectureUi();
    const pauseMsg = await driver.waitForOutbound('PauseLecture');
    expect(pauseMsg.payload.lectureId).toBe(lecture.id);

    await driver.injectEnvelope({
      type: 'AudioStatus',
      requestId: null,
      payload: makeAudioStatus({ lectureId: lecture.id, captureState: 'PAUSED' }),
    });

    await driver.resumeLectureUi();
    const resumeMsg = await driver.waitForOutbound('ResumeLecture');
    expect(resumeMsg.payload.lectureId).toBe(lecture.id);
  });

  test('F14: End while recording prompts CustomAlertDialog with Keep Recording default focus', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        audioStatus: makeAudioStatus({ lectureId: lecture.id, captureState: 'RECORDING' }),
      }),
    );

    await driver.drainOutbound();
    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.end, exact: true }).first().click();

    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog).toContainText(APPROVED_CONTROL_TEXT.endLectureConfirmTitle);
    const keepBtn = alertDialog.getByRole('button', { name: APPROVED_CONTROL_TEXT.keepRecording });
    await expect(keepBtn).toBeFocused();
    await assertCustomControlsOnly(page);

    await keepBtn.click();
    await expect(alertDialog).toBeHidden();
    const afterKeep = await driver.drainOutbound();
    expect(afterKeep.some((m) => m.type === 'StopLecture')).toBe(false);

    await driver.endLectureUi(true);
    const stopMsg = await driver.waitForOutbound('StopLecture');
    expect(stopMsg.payload.lectureId).toBe(lecture.id);
  });

  test('F14: sidebar auto-collapses below 960px across tablet viewports and delete uses CustomAlertDialog', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 50_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await assertViewportLayout(page, TABLET_VIEWPORTS);

    await page.setViewportSize({ width: 1244, height: 780 });
    await expect(page.locator('aside').first()).toBeVisible();

    for (const vp of [
      { width: 600, height: 780 },
      { width: 780, height: 1244 },
    ]) {
      await page.setViewportSize(vp);
      await expect(page.locator('button[aria-label="Show sidebar"]').first()).toBeVisible();
    }

    await page.setViewportSize({ width: 1244, height: 780 });
    const aside = page.locator('aside').first();
    const findMoreBtn = (scope: typeof aside) =>
      scope
        .getByRole('button', { name: /Options|More|Actions/i })
        .or(scope.locator('button[aria-haspopup="menu"]'));

    const lectureAttrRow = aside
      .locator('[data-lecture-id]')
      .filter({ hasText: lecture.title })
      .first();
    const lectureAttrMore = findMoreBtn(lectureAttrRow).first();

    const lectureNamedMore = aside
      .getByRole('button', {
        name: /Lecture.*(?:Options|More|Actions)|(?:Options|More|Actions).*Lecture/i,
      })
      .first();

    const lectureTitleBtn = aside.getByRole('button', { name: lecture.title }).first();
    const lectureImmediateRow = lectureTitleBtn
      .locator('xpath=parent::*[not(self::aside)]')
      .filter({ hasNotText: course.title });
    const lectureImmediateMore = findMoreBtn(lectureImmediateRow).first();
    const lectureParentRow = lectureTitleBtn
      .locator('xpath=../parent::*[not(self::aside)]')
      .filter({ hasNotText: course.title });
    const lectureParentMore = findMoreBtn(lectureParentRow).first();

    const lectureListItem = aside
      .locator('li, [role="listitem"]')
      .filter({ hasText: lecture.title })
      .last();
    const lectureListItemMore = findMoreBtn(lectureListItem).first();

    let moreBtn = findMoreBtn(aside).last();
    if ((await lectureAttrMore.count()) > 0) {
      moreBtn = lectureAttrMore;
    } else if ((await lectureNamedMore.count()) > 0) {
      moreBtn = lectureNamedMore;
    } else if ((await lectureImmediateMore.count()) > 0) {
      moreBtn = lectureImmediateMore;
    } else if ((await lectureParentMore.count()) > 0) {
      moreBtn = lectureParentMore;
    } else if ((await lectureListItemMore.count()) > 0) {
      moreBtn = lectureListItemMore;
    }
    await moreBtn.click();
    await page.getByRole('menuitem', { name: /^Delete$/i }).or(
      page.getByRole('button', { name: /^Delete$/i }),
    ).first().click();

    const alertDialog = page.getByRole('alertdialog');
    await expect(alertDialog).toBeVisible();
    await expect(alertDialog.getByRole('button', { name: /^Cancel$/i })).toBeFocused();

    await driver.drainOutbound();
    await alertDialog.getByRole('button', { name: /^Delete$/i }).click();
    const delMsg = await driver.waitForOutbound('DeleteLecture');
    expect(delMsg.payload.lectureId).toBe(lecture.id);
  });

  // ── F15: Markdown Copy & Export (5 tests) ──────────────────────────────────

  test('F15: Export button opens custom Popover with Copy Notes and Save Note File', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await page.getByRole('button', { name: APPROVED_CONTROL_TEXT.exportButton }).click();
    await expect(
      page.getByRole('menuitem', { name: APPROVED_CONTROL_TEXT.copyNotes }).or(
        page.getByRole('button', { name: APPROVED_CONTROL_TEXT.copyNotes }),
      ).first(),
    ).toBeVisible();
    await expect(
      page.getByRole('menuitem', { name: APPROVED_CONTROL_TEXT.saveNoteFile }).or(
        page.getByRole('button', { name: APPROVED_CONTROL_TEXT.saveNoteFile }),
      ).first(),
    ).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F15: Copy Notes emits ExportMarkdown(clipboard) and renders Copied confirmation', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.drainOutbound();
    await driver.exportNotesUi(APPROVED_CONTROL_TEXT.copyNotes);
    const expMsg = await driver.waitForOutbound('ExportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
    expect(expMsg.payload.mode).toBe('clipboard');

    await driver.injectEnvelope(
      makeExportResult({ ok: true, mode: 'clipboard', message: 'Copied' }),
    );
    await expect(page.getByText(/Copied/i).first()).toBeVisible();
  });

  test('F15: Save Note File emits ExportMarkdown(file) and renders Saved confirmation', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.drainOutbound();
    await driver.exportNotesUi(APPROVED_CONTROL_TEXT.saveNoteFile);
    const expMsg = await driver.waitForOutbound('ExportMarkdown');
    expect(expMsg.payload.lectureId).toBe(lecture.id);
    expect(expMsg.payload.mode).toBe('file');

    await driver.injectEnvelope(makeExportResult({ ok: true, mode: 'file', message: 'Saved' }));
    await expect(page.getByText(/Saved/i).first()).toBeVisible();
  });

  test('F15: failed ExportResult displays plain-language notice without technical jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    );

    await driver.injectEnvelope(
      makeExportResult({
        ok: false,
        mode: 'file',
        message: 'Could not save file on this tablet.',
      }),
    );

    await expect(page.getByText('Could not save file on this tablet.')).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F15: retracted blocks hydrated or patched are excluded from active notes before export', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    const blkKeep = makeNoteBlock({
      id: 'blk_keep',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Verified final theorem statement.',
      status: 'stable',
    });
    const blkGone = makeNoteBlock({
      id: 'blk_gone',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Retracted draft that must stay hidden.',
      status: 'retracted',
    });

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [blkKeep, blkGone],
      }),
    );

    await expect(page.locator('.ProseMirror [data-block-id="blk_keep"]')).toBeVisible();
    await expect(page.locator('.ProseMirror [data-block-id="blk_gone"]')).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.exportButton }),
    ).toBeEnabled();
  });

  // ── F16: Settings, Theme & Diagnostics (5 tests) ───────────────────────────

  test('F16: Settings dialog renders plain-language fields, Private Access toggle, Show/Hide key, and traps focus', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const settingsBtn = page.getByRole('button', { name: /^Settings$/i }).first();
    await driver.openSettingsUi();

    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serverAddressLabel)).toBeVisible();
    const keyInput = dialog.getByLabel(APPROVED_CONTROL_TEXT.accessKeyLabel);
    await expect(keyInput).toHaveAttribute('type', 'password');
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.fastNoteModeLabel)).toBeVisible();
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.deepSummaryModeLabel)).toBeVisible();

    const showBtn = dialog.getByRole('button', { name: /^Show(?:\s+value)?$/i }).first();
    await showBtn.click();
    await expect(keyInput).toHaveAttribute('type', 'text');

    const privateBtn = dialog.getByRole('button', {
      name: new RegExp(APPROVED_CONTROL_TEXT.privateAccessLabel, 'i'),
    });
    await expect(privateBtn).toHaveAttribute('aria-expanded', 'false');
    await privateBtn.click();
    await expect(privateBtn).toHaveAttribute('aria-expanded', 'true');
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceIdLabel)).toBeVisible();
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceSecretLabel)).toBeVisible();

    await assertPageZeroJargon(page);
    await assertModalFocusTrap(page, dialog, settingsBtn);
  });

  test('F16: saving Settings emits SaveSettings outbound envelope with updated AppSettings', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    await driver.openSettingsUi();
    await driver.drainOutbound();
    await driver.saveSettingsUi({
      serverAddress: 'http://10.0.0.5:8045/v1',
      accessKey: 'sk-custom',
      fastMode: 'gemini-4-hydrogen-low',
      deepMode: 'gemini-4-hydrogen-medium',
    });

    const saveMsg = await driver.waitForOutbound('SaveSettings');
    expect(saveMsg.payload.settings.baseUrl).toBe('http://10.0.0.5:8045/v1');
    expect(saveMsg.payload.settings.apiKey).toBe('sk-custom');
    expect(saveMsg.payload.settings.liveModel).toBe('gemini-4-hydrogen-low');
    expect(saveMsg.payload.settings.consolidatorModel).toBe('gemini-4-hydrogen-medium');
  });

  test('F16: Test Connection displays plain-language success and failure feedback', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    await driver.openSettingsUi();
    await driver.drainOutbound();
    await driver.testConnectionUi();
    await driver.waitForOutbound('TestConnection');

    await driver.injectEnvelope(
      makeTestConnectionResult({ ok: true, latencyMs: 2100, model: 'gemini-4-hydrogen-low' }),
    );
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText(/Connected/i).first()).toBeVisible();
    await expect(dialog.getByText(/2\.1s/i).first()).toBeVisible();

    await driver.injectEnvelope(
      makeTestConnectionResult({
        ok: false,
        latencyMs: 800,
        error: 'Could not reach server. Check the address or Wi-Fi.',
      }),
    );
    await expect(
      dialog.getByText('Could not reach server. Check the address or Wi-Fi.'),
    ).toBeVisible();
    await assertPageZeroJargon(page);
  });

  test('F16: Light and Dark theme switch emits SetTheme and passes WCAG AA contrast and flat-design checks', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 45_000 });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({ lectureId: lecture.id, type: 'h1', contentMd: 'Lecture Title', status: 'stable' }),
          makeNoteBlock({
            id: 'blk_2',
            lectureId: lecture.id,
            sortKey: 'a1',
            type: 'paragraph',
            contentMd: 'Flat academic paper and OLED ink contrast check.',
            status: 'stable',
          }),
        ],
      }),
    );

    await driver.drainOutbound();
    await driver.setTheme('dark');
    const setThemeMsg = await driver.waitForOutbound('SetTheme');
    expect(setThemeMsg.payload.theme).toBe('dark');

    await assertLightDarkContrast(page, { toggleThemes: true });

    await driver.openSettingsUi();
    await assertLightDarkContrast(page, { toggleThemes: false });
  });

  test('F16: missing Microphone/Battery permissions render non-blocking setup pills emitting RequestPermissions', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        permissions: {
          microphoneGranted: false,
          notificationsGranted: true,
          batteryUnrestricted: false,
        },
      }),
    );

    await expect(page.getByText(/Allow microphone/i).first()).toBeVisible();
    await expect(
      page.getByRole('button', { name: APPROVED_CONTROL_TEXT.startLecture }),
    ).toBeVisible();

    await driver.drainOutbound();
    await page.getByRole('button', { name: /^Allow$/i }).first().click();
    const micReqMsg = await driver.waitForOutbound('RequestPermissions');
    expect(['microphone', 'all']).toContain(micReqMsg.payload.kind);

    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        permissions: {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: false,
        },
      }),
    );

    await expect(page.getByText(/Keep recording/i).first()).toBeVisible();
    await driver.drainOutbound();
    await page.getByRole('button', { name: /Open Battery Settings/i }).first().click();
    const batteryReqMsg = await driver.waitForOutbound('RequestPermissions');
    expect(['battery', 'all']).toContain(batteryReqMsg.payload.kind);

    await assertPageZeroJargon(page);
  });

  // ── UX-1..UX-3 Baselines (2 tests: static M1-ready + runtime M5/M7) ────────

  test('UX-1..UX-3 (static): web-canvas source, android-app strings, and bridge wire schema pass zero-jargon, zero-emoji, custom-controls, and parity checks', async () => {
    const cfg = readE2eConfig();
    const webReport = scanWebSourceForUx(cfg.appRoot);
    expect(webReport.scannedFiles.length).toBeGreaterThan(0);
    expect(webReport.violations, JSON.stringify(webReport.violations, null, 2)).toEqual([]);
    expect(webReport.ok).toBe(true);

    const androidReport = await scanAndroidStringsForUx({
      androidRoot: cfg.androidRoot,
    });
    expect(androidReport.scannedFiles.length).toBeGreaterThan(0);
    expect(androidReport.violations, JSON.stringify(androidReport.violations, null, 2)).toEqual([]);
    expect(androidReport.ok).toBe(true);

    const parity = await verifyBridgeSchemaParity({
      androidRoot: cfg.androidRoot,
      webCanvasRoot: cfg.appRoot,
    });
    expect(parity.mismatches, JSON.stringify(parity.mismatches, null, 2)).toEqual([]);
    expect(parity.ok).toBe(true);
  });

  test('UX-1..UX-3 (runtime): populated workspace, editor blocks, and open Settings dialog pass DOM zero-jargon, zero-emoji, custom-controls, and touch-target audits', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectEnvelope(
      makeHydrateState({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({
            id: 'blk_ux_1',
            lectureId: lecture.id,
            sortKey: 'a0',
            type: 'callout',
            calloutKind: 'definition',
            contentMd: 'Binary search halves the remaining sorted subarray.',
            status: 'stable',
          }),
          makeNoteBlock({
            id: 'blk_ux_2',
            lectureId: lecture.id,
            sortKey: 'a1',
            type: 'code',
            codeLang: 'cpp',
            contentMd: 'int mid = lo + (hi - lo) / 2;',
            status: 'stable',
          }),
        ],
        audioStatus: makeAudioStatus({ lectureId: lecture.id, captureState: 'RECORDING' }),
      }),
    );

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);

    await driver.openSettingsUi();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);
  });
});
