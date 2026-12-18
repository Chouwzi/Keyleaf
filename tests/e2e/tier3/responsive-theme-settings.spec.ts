import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCaptureTelemetry,
  makeCourse,
  makeIntentReplyError,
  makeLecture,
  makeNoteBlock,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import { BridgeDriver } from '../helpers/bridge-driver';
import { readE2eConfig } from '../helpers/env';
import {
  assertCustomControlsOnly,
  assertLightDarkContrast,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertTouchTargets,
  assertViewportLayout,
} from '../helpers/ui-audit';

function walkKotlinFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkKotlinFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.kt')) {
      out.push(full);
    }
  }
  return out;
}

test.describe('Tier 3: Responsive Layout, Theme Sync & Settings (T3-09, T3-10, T3-16)', () => {
  test('T3-09: Split-Screen <960px auto-collapses sidebar and completes course switch plus Start Lecture in <=2 taps', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 600, height: 780 });
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const c1 = makeCourse({ id: 'course_c1', title: 'Data Structures' });
    const c2 = makeCourse({
      id: 'course_c2',
      title: 'Operating Systems',
      colorHex: '#0D9488',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeCaptureTelemetry({ lectureId: null, captureState: 'IDLE', elapsedMs: 0 }),
      makeNotebookReset({
        courses: [c1, c2],
        activeCourseId: c1.id,
        lectures: [],
        activeLectureId: null,
        blocks: [],
      }),
    ]);

    const showSidebarBtn = page.getByRole('button', { name: 'Show sidebar' });
    await expect(showSidebarBtn).toBeVisible();
    await assertViewportLayout(page, [{ name: 'splitScreen', width: 600, height: 780 }]);

    await showSidebarBtn.click();
    await driver.selectCourseUi('Operating Systems');
    const selectCourseMsg = await driver.waitForIntent('notebook.selectCourse');
    expect(selectCourseMsg.payload.courseId).toBe(c2.id);

    await driver.injectFrame(
      makeNotebookReset(
        {
          courses: [c1, c2],
          activeCourseId: c2.id,
          lectures: [],
          activeLectureId: null,
          blocks: [],
        },
        { generation: 2 },
      ),
    );

    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe(c2.id);
    await assertTouchTargets(page);
  });

  test('T3-10: Dark mode toggle syncs data-theme, Shiki surface, WCAG AA contrast, and Kotlin system bar contract', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_10', title: 'Compilers' });
    const lecture = makeLecture({
      id: 'lec_t3_10',
      courseId: course.id,
      title: 'Lecture 1 — Lexing',
      status: 'COMPLETED',
      durationMs: 60_000,
    });

    await driver.injectFrames([
      makeVaultReset({ theme: 'light' }),
      makeCaptureReset({ captureState: 'IDLE', lectureId: null }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [
          makeNoteBlock({
            id: 'blk_t3_10_h1',
            lectureId: lecture.id,
            sortKey: 'a0000',
            type: 'h1',
            contentMd: 'Finite Automata',
            status: 'stable',
          }),
          makeNoteBlock({
            id: 'blk_t3_10_def',
            lectureId: lecture.id,
            sortKey: 'a0001',
            type: 'callout',
            calloutKind: 'definition',
            contentMd: 'A deterministic automaton has one transition per symbol.',
            status: 'stable',
          }),
          makeNoteBlock({
            id: 'blk_t3_10_code',
            lectureId: lecture.id,
            sortKey: 'a0002',
            type: 'code',
            codeLang: 'cpp',
            contentMd: 'int state = 0;\nstate = next_state(state, ch);',
            status: 'stable',
          }),
        ],
        revision: 1,
      }),
    ]);

    const readSurfaces = async () =>
      await page.evaluate(() => {
        const bodyBg = getComputedStyle(document.body).backgroundColor;
        const pre = document.querySelector('.ProseMirror pre');
        const preBg = pre ? getComputedStyle(pre).backgroundColor : '';
        return { bodyBg, preBg };
      });

    const lightSurfaces = await readSurfaces();
    await assertLightDarkContrast(page, { toggleThemes: false });

    await driver.setTheme('dark');
    const themeMsg = await driver.waitForIntent('vault.setTheme');
    expect(themeMsg.payload.theme).toBe('dark');
    expect(await driver.getTheme()).toBe('dark');

    const darkSurfaces = await readSurfaces();
    expect(darkSurfaces.bodyBg).not.toBe(lightSurfaces.bodyBg);
    expect(darkSurfaces.preBg).not.toBe('');
    expect(darkSurfaces.preBg).not.toBe(lightSurfaces.preBg);

    await assertLightDarkContrast(page, { toggleThemes: false });
    await driver.setTheme('light');
    await assertLightDarkContrast(page, { toggleThemes: false });

    const cfg = readE2eConfig();
    const appKtDir = path.join(cfg.androidRoot, 'app/src/main/kotlin');
    const ktSources = walkKotlinFiles(appKtDir)
      .map((file) => fs.readFileSync(file, 'utf8'))
      .join('\n');

    expect(ktSources).toMatch(/WindowInsetsControllerCompat|isAppearanceLightStatusBars/);
    expect(ktSources).toMatch(/vault\.setTheme|SetTheme|setTheme/);
  });

  test('T3-16: Settings Server Address and Test Connection fail gracefully while offline recording passes UX-1..UX-3', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse({ id: 'course_t3_16', title: 'Software Design' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        captureState: 'IDLE',
        lectureId: null,
        permissions: {
          microphoneGranted: true,
          notificationsGranted: true,
          batteryUnrestricted: true,
        },
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [],
        activeLectureId: null,
        blocks: [],
      }),
    ]);

    await driver.openSettingsUi();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible();

    const privateAccessToggle = dialog.getByRole('button', {
      name: APPROVED_CONTROL_TEXT.privateAccessLabel,
    });
    await expect(privateAccessToggle).toHaveAttribute('aria-expanded', 'false');
    await privateAccessToggle.click();
    await expect(privateAccessToggle).toHaveAttribute('aria-expanded', 'true');
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceIdLabel)).toBeVisible();
    await expect(dialog.getByLabel(APPROVED_CONTROL_TEXT.serviceSecretLabel)).toBeVisible();

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
    await assertTouchTargets(page);

    await dialog
      .getByLabel(APPROVED_CONTROL_TEXT.serverAddressLabel)
      .fill('http://127.0.0.1:59999/v1');
    await driver.testConnectionUi();

    const tcMsg = await driver.waitForIntent('vault.testEndpoint');
    expect(tcMsg.payload.config?.baseUrl).toBe('http://127.0.0.1:59999/v1');

    const offlineErr = 'Could not reach server. Check the server address or Wi-Fi.';
    await driver.injectFrame(
      makeIntentReplyError(tcMsg.intentId, 'NETWORK_ERROR', offlineErr),
    );

    await expect(dialog).toContainText(offlineErr);
    await assertPageZeroJargon(page);

    await dialog.getByRole('button', { name: /^Save$/i }).click();
    await expect(dialog).toBeHidden();

    const saveMsg = await driver.waitForIntent('vault.updateEndpoint');
    expect(saveMsg.payload.config.baseUrl).toBe('http://127.0.0.1:59999/v1');

    await driver.startLectureUi();
    const startMsg = await driver.waitForIntent('capture.start');
    expect(startMsg.payload.courseId).toBe(course.id);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  });
});
