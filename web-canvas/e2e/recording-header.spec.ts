import { expect, test } from '@playwright/test';
import type { KotlinToWebMessage } from '../src/bridge-client/types';

const courseTitle = 'Advanced Algorithms and Architectural Design for Distributed Data Systems';
const lectureTitle = 'Distributed Search Trees, Shortest Paths, and Replicated Data Under Network Partitions';

test.skip(({ viewport }) => !viewport || viewport.width < 960, 'Desktop studio layout');

for (const width of [1024, 1280]) {
  for (const theme of ['light', 'dark'] as const) {
    test(`recording header stays on one row at ${width}px in ${theme} mode`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto('/?demo=1');
      await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

      const hydrated = await page.evaluate(({ courseTitle, lectureTitle, theme }) => {
        const { __keyleafMock } = window as unknown as {
          __keyleafMock: { pushKotlinMessage: (message: KotlinToWebMessage) => boolean };
        };
        return __keyleafMock.pushKotlinMessage({
          type: 'HydrateState',
          requestId: null,
          payload: {
            courses: [{
              id: 'course',
              title: courseTitle,
              colorHex: '#2563eb',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            }],
            lectures: [{
              id: 'lecture',
              courseId: 'course',
              title: lectureTitle,
              startedAt: 1,
              endedAt: null,
              durationMs: 72_000,
              audioPath: '',
              status: 'RECORDING',
            }],
            activeCourseId: 'course',
            activeLectureId: 'lecture',
            blocks: [{
              id: 'note',
              lectureId: 'lecture',
              sortKey: 'a0',
              type: 'h1',
              contentMd: lectureTitle,
              codeLang: null,
              calloutKind: null,
              audioStartMs: 0,
              audioEndMs: 1000,
              status: 'stable',
              supersededBy: null,
              revision: 1,
              updatedAt: 1,
            }],
            revision: 1,
            theme,
            settings: {
              baseUrl: '',
              apiKey: '',
              liveModel: '',
              consolidatorModel: '',
              cfAccessClientId: '',
              cfAccessClientSecret: '',
              theme,
            },
            audioStatus: {
              lectureId: 'lecture',
              captureState: 'RECORDING',
              elapsedMs: 72_000,
              rmsDb: -20,
              pendingChunks: 0,
              isSilenced: false,
            },
            permissions: {
              microphoneGranted: true,
              notificationsGranted: true,
              batteryUnrestricted: true,
            },
          },
        });
      }, { courseTitle, lectureTitle, theme });
      expect(hydrated).toBe(true);

      await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
      await expect(page.getByRole('heading', { name: lectureTitle })).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      const header = page.locator('[data-studio-header="desktop"]');
      const course = header.getByRole('button', { name: new RegExp(courseTitle) });
      const star = header.getByRole('button', { name: 'Star lecture' });
      const edit = header.getByTestId('edit-notes-toggle');

      const expectSingleRow = async (label: string, isEditing: boolean) => {
        await expect(edit).toHaveAccessibleName(label);
        await expect(edit).toHaveAttribute('aria-pressed', String(isEditing));
        const clock = header.getByRole('timer', { name: 'Capture elapsed time' });
        await expect(clock).toHaveText('01:12');
        await expect
          .poll(async () =>
            page.evaluate(() => {
              const prose = document.querySelector<HTMLElement>('.vn-editor-prose');
              return prose ? getComputedStyle(prose).transform : 'none';
            }),
          )
          .toBe('none');

        const [headerBox, courseBox, starBox, editBox, clockBox] = await Promise.all(
          [header, course, star, edit, clock].map(async (element) => {
            await expect(element).toBeVisible();
            return (await element.boundingBox())!;
          }),
        );
        expect(headerBox.height).toBeLessThanOrEqual(editBox.height + 16);
        expect(courseBox.y).toBeCloseTo(editBox.y, 0);
        expect(starBox.y).toBeCloseTo(editBox.y, 0);
        expect(clockBox.x).toBeGreaterThanOrEqual(editBox.x + editBox.width);
        expect(clockBox.x + clockBox.width).toBeLessThanOrEqual(headerBox.x + headerBox.width);
        expect(clockBox.y + clockBox.height / 2).toBeCloseTo(editBox.y + editBox.height / 2, 0);
      };

      await expectSingleRow('Edit notes', false);
      await edit.click();
      await expectSingleRow('Done editing', true);
      await edit.click();
      await expectSingleRow('Edit notes', false);
    });
  }
}
