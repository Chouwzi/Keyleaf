import { expect, test } from '@playwright/test';

test.describe('Flows A–F and UX-7, UX-8, UX-9 verification', () => {
  test('Flow A & B: Settings test connection + New Course + Start Lecture in <= 2 taps', async ({
    page,
  }) => {
    await page.goto('/');

    const width = page.viewportSize()?.width ?? 1244;
    if (width < 960) {
      await page.getByRole('button', { name: 'Show sidebar' }).click();
    }
    await page.getByRole('button', { name: 'Settings' }).first().click();
    await page.getByRole('button', { name: 'Test Connection' }).click();
    await expect(page.getByText('Connected (2.1s)')).toBeVisible();
    await page.getByRole('button', { name: 'Save' }).click();

    if (width < 960 && (await page.getByRole('button', { name: 'Hide sidebar' }).isVisible())) {
      await page.getByRole('button', { name: 'Hide sidebar' }).click();
    }

    // Create Course -> Start Lecture
    await page.getByRole('main').getByRole('button', { name: 'New Course' }).click();
    await page.getByLabel('Course Name').fill('Algorithms');
    await page.getByLabel('Topic Keywords').fill('AVL tree, Big-O');
    await page.getByRole('button', { name: 'Create Course' }).click();

    await expect(page.getByRole('heading', { name: 'No lectures yet' })).toBeVisible();
    await page.getByRole('button', { name: 'Start Lecture' }).click();
    await expect(page.getByText('Listening quietly...')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Binary Search & Complexity' })).toBeVisible({
      timeout: 5000,
    });
  });

  test('UX-7 & UX-8: 0.0px scroll jump when scrolled up during live inserts + retract + reduced motion', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    // Inject 18 blocks into a live lecture so the scroll container overflows cleanly
    await page.evaluate(() => {
      const blocks = Array.from({ length: 18 }, (_, i) => ({
        id: `scroll_b_${i}`,
        lectureId: 'lec_scroll',
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `Paragraph ${i + 1}: Explaining balanced search trees and asymptotic bounds in detail.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 5000,
        audioEndMs: (i + 1) * 5000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      }));

      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_scroll',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_scroll',
          lectures: [
            {
              id: 'lec_scroll',
              courseId: 'c_scroll',
              title: 'Scroll Anchor Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 90_000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: 'lec_scroll',
          blocks,
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: 'lec_scroll',
            captureState: 'RECORDING',
            elapsedMs: 90_000,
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
    });

    await expect(page.getByText('Paragraph 18:')).toBeVisible();

    // Scroll to top (away from live edge)
    const initialTop = await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
      return scroller.scrollTop;
    });
    expect(initialTop).toBe(40);
    await expect(page.getByRole('button', { name: 'Jump to live' })).toBeVisible();

    // Inject 5 inserts + 1 retract at bottom
    await page.evaluate(() => {
      const mutations: unknown[] = [];
      for (let i = 0; i < 5; i++) {
        mutations.push({
          type: 'insert',
          afterBlockId: i === 0 ? 'scroll_b_17' : `scroll_ins_${i - 1}`,
          block: {
            id: `scroll_ins_${i}`,
            lectureId: 'lec_scroll',
            sortKey: `z${i}`,
            type: 'paragraph',
            contentMd: `Live appended line ${i + 1}`,
            codeLang: null,
            calloutKind: null,
            audioStartMs: 95_000 + i * 2000,
            audioEndMs: 97_000 + i * 2000,
            status: 'draft',
            supersededBy: null,
            revision: 2,
            updatedAt: Date.now(),
          },
        });
      }
      mutations.push({
        type: 'retract',
        blockId: 'scroll_b_16',
        reason: 'Corrected',
        supersededBy: null,
      });

      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_scroll',
          revision: 2,
          mutations,
        },
      });
    });

    // Scroll position must remain locked at 40 with 0.0px unexpected jump
    const afterTop = await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      return scroller.scrollTop;
    });
    expect(afterTop).toBe(40);

    // At t~150ms, retracted block MUST survive in DOM with >= 1 .vn-strike-bar before vanishing at ~1000ms
    await page.waitForTimeout(150);
    await expect(page.locator('[data-block-id="scroll_b_16"]')).toHaveCount(1);
    const strikeBarCount = await page
      .locator('[data-block-id="scroll_b_16"] .vn-strike-bar')
      .count();
    expect(strikeBarCount).toBeGreaterThanOrEqual(1);

    // Wait for retract animation (~1000ms) -> retracted block removed from DOM
    await expect(page.locator('[data-block-id="scroll_b_16"]')).toHaveCount(0, { timeout: 3000 });

    // Replace first block (scroll_b_0) and send two rapid consecutive ApplyPatchOps in one frame
    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => boolean } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_scroll',
          revision: 3,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'scroll_b_0',
              reason: 'Refined opening',
              replacement: {
                id: 'scroll_b_0_new',
                lectureId: 'lec_scroll',
                sortKey: 'a00',
                type: 'paragraph',
                contentMd: 'Replaced first paragraph in place.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 0,
                audioEndMs: 5000,
                status: 'stable',
                supersededBy: null,
                revision: 3,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_scroll',
          revision: 4,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'scroll_ins_4',
              block: {
                id: 'scroll_rapid_1',
                lectureId: 'lec_scroll',
                sortKey: 'z8',
                type: 'paragraph',
                contentMd: 'Rapid patch line A',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 110_000,
                audioEndMs: 112_000,
                status: 'draft',
                supersededBy: null,
                revision: 4,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });

    // Wait for replace retract+insert choreography (~1100ms) and assert in-place index 0 + rapid insert
    await expect(page.locator('[data-block-id="scroll_b_0_new"]')).toBeVisible({ timeout: 3000 });
    await expect(page.locator('[data-block-id="scroll_rapid_1"]')).toBeVisible({ timeout: 3000 });
    const orderedIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(orderedIds[0]).toBe('scroll_b_0_new');
    expect(orderedIds[1]).toBe('scroll_b_1');

    // Click Jump to live -> returns to bottom
    await page.getByRole('button', { name: 'Jump to live' }).click();
    await expect(page.getByText('Rapid patch line A')).toBeVisible();

    // Verify reduced motion preference works cleanly
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_scroll',
          revision: 5,
          mutations: [{ type: 'retract', blockId: 'scroll_b_15', reason: 'Reduced motion check' }],
        },
      });
    });
    await expect(page.locator('[data-block-id="scroll_b_15"]')).toHaveCount(0, { timeout: 1000 });
  });

  test('UX-7 regression: switching from scrolled-up lecture to live lecture resets ScrollAnchorController and preserves Jump to live + auto-scroll', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeLectureState = (lectureId: string, title: string, prefix: string) => {
      const blocks = Array.from({ length: 18 }, (_, i) => ({
        id: `${prefix}_${i}`,
        lectureId,
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `${title} paragraph ${i + 1}: Analyzing graph traversal invariants and runtime complexity.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 4000,
        audioEndMs: (i + 1) * 4000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      }));
      return {
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_cross',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_cross',
          lectures: [
            {
              id: 'lec_cross_a',
              courseId: 'c_cross',
              title: 'Lecture Alpha',
              startedAt: 1,
              endedAt: null,
              durationMs: 72_000,
              audioPath: '',
              status: 'RECORDING',
            },
            {
              id: 'lec_cross_b',
              courseId: 'c_cross',
              title: 'Lecture Beta',
              startedAt: 2,
              endedAt: null,
              durationMs: 72_000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: lectureId,
          blocks,
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId,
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
      };
    };

    // 1. Hydrate Lecture Alpha and scroll up -> Jump to live visible
    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makeLectureState('lec_cross_a', 'Lecture Alpha', 'ca'));
    await expect(page.getByText('Lecture Alpha paragraph 18:')).toBeVisible();

    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 60;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByRole('button', { name: 'Jump to live' })).toBeVisible();

    // 2. Switch via HydrateState to Lecture Beta -> scroll up -> Jump to live MUST appear
    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makeLectureState('lec_cross_b', 'Lecture Beta', 'cb'));
    await expect(page.getByText('Lecture Beta paragraph 18:')).toBeVisible();

    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 60;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByRole('button', { name: 'Jump to live' })).toBeVisible();

    // 3. Click Jump to live -> inject live insert -> auto-scrolls to bottom
    await page.getByRole('button', { name: 'Jump to live' }).click();
    await expect(page.getByRole('button', { name: 'Jump to live' })).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_cross_b',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'cb_17',
              block: {
                id: 'cb_live_19',
                lectureId: 'lec_cross_b',
                sortKey: 'z9',
                type: 'paragraph',
                contentMd: 'Lecture Beta live auto-scroll check line 19.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 75_000,
                audioEndMs: 77_000,
                status: 'draft',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });

    await expect(page.locator('[data-block-id="cb_live_19"]')).toBeVisible();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
            return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
          }),
        { timeout: 3000 },
      )
      .toBeLessThanOrEqual(32);
    await expect(page.getByRole('button', { name: 'Jump to live' })).toHaveCount(0);
  });

  test('UX-7 regression: edit-mode cross-lecture switch preserves pinned on Edit->Read and auto-scrolls on live insert', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeEditLectureState = (lectureId: string, title: string, prefix: string) => {
      const blocks = Array.from({ length: 18 }, (_, i) => ({
        id: `${prefix}_${i}`,
        lectureId,
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `${title} paragraph ${i + 1}: Explaining red-black tree rotations and invariants.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 4000,
        audioEndMs: (i + 1) * 4000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      }));
      return {
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_edit_cross',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_edit_cross',
          lectures: [
            {
              id: 'lec_edit_a',
              courseId: 'c_edit_cross',
              title: 'Edit Lecture A',
              startedAt: 1,
              endedAt: 2,
              durationMs: 72_000,
              audioPath: '',
              status: 'COMPLETED',
            },
            {
              id: 'lec_edit_b',
              courseId: 'c_edit_cross',
              title: 'Edit Lecture B',
              startedAt: 3,
              endedAt: null,
              durationMs: 72_000,
              audioPath: '',
              status: 'COMPLETED',
            },
          ],
          activeLectureId: lectureId,
          blocks,
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: null,
            captureState: 'IDLE',
            elapsedMs: 0,
            rmsDb: -60,
            pendingChunks: 0,
            isSilenced: false,
          },
          permissions: {
            microphoneGranted: true,
            notificationsGranted: true,
            batteryUnrestricted: true,
          },
        },
      };
    };

    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makeEditLectureState('lec_edit_a', 'Edit Lecture A', 'ea'));
    await expect(page.getByText('Edit Lecture A paragraph 18:')).toBeVisible();

    await page.getByRole('radio', { name: 'Edit' }).click();
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 80;
      scroller.dispatchEvent(new Event('scroll'));
    });

    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makeEditLectureState('lec_edit_b', 'Edit Lecture B', 'eb'));
    await expect(page.getByText('Edit Lecture B paragraph 18:')).toBeVisible();

    await page.waitForTimeout(100);
    await page.getByRole('radio', { name: 'Read' }).click();
    await expect(page.getByRole('button', { name: 'Jump to live' })).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_edit_b',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'eb_17',
              block: {
                id: 'eb_live_19',
                lectureId: 'lec_edit_b',
                sortKey: 'z9',
                type: 'paragraph',
                contentMd: 'Post edit-switch live insert line 19.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 75_000,
                audioEndMs: 77_000,
                status: 'draft',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });

    await expect(page.locator('[data-block-id="eb_live_19"]')).toBeVisible();
    const distFromBottom = await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    });
    expect(distFromBottom).toBeLessThanOrEqual(32);
  });

  test('UX-7 regression: live cross-lecture switch to tall CodeBlockNode lecture lands pinned at bottom without Jump to live', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const plainBlocksA = Array.from({ length: 24 }, (_, i) => ({
      id: `pa_${i}`,
      lectureId: 'lec_plain_a',
      sortKey: `a${String(i).padStart(2, '0')}`,
      type: 'paragraph',
      contentMd: `Plain Lecture A paragraph ${i + 1}: Reviewing binary tree traversal and balanced search invariants.`,
      codeLang: null,
      calloutKind: null,
      audioStartMs: i * 3000,
      audioEndMs: (i + 1) * 3000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: Date.now(),
    }));

    const tallBlocksB = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `tb_p_${i}`,
        lectureId: 'lec_tall_b',
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `Tall Lecture B short line ${i + 1}.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 2000,
        audioEndMs: (i + 1) * 2000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `tb_code_${i}`,
        lectureId: 'lec_tall_b',
        sortKey: `b${String(i).padStart(2, '0')}`,
        type: 'code',
        contentMd: Array.from({ length: 12 }, (__, ln) => `int step_${i}_${ln}(int x) { return x + ${ln}; }`).join('\n'),
        codeLang: 'cpp',
        calloutKind: null,
        audioStartMs: 25_000 + i * 5000,
        audioEndMs: 30_000 + i * 5000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      })),
    ];

    const makePayload = (lectureId: string, blocks: unknown[]) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_tall',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_tall',
        lectures: [
          {
            id: 'lec_plain_a',
            courseId: 'c_tall',
            title: 'Plain Lecture A',
            startedAt: 1,
            endedAt: null,
            durationMs: 60_000,
            audioPath: '',
            status: 'RECORDING',
          },
          {
            id: 'lec_tall_b',
            courseId: 'c_tall',
            title: 'Tall Code Lecture B',
            startedAt: 2,
            endedAt: null,
            durationMs: 60_000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: lectureId,
        blocks,
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId,
          captureState: 'RECORDING',
          elapsedMs: 60_000,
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

    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makePayload('lec_plain_a', plainBlocksA));
    await expect(page.getByText('Plain Lecture A paragraph 24:')).toBeVisible();

    // Scroll up in Lecture A -> Jump to live visible
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await expect(page.getByRole('button', { name: 'Jump to live' })).toBeVisible();

    // Switch to tall CodeBlockNode Lecture B -> wait 200ms -> must be pinned at bottom without Jump to live
    await page.evaluate((msg) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
    }, makePayload('lec_tall_b', tallBlocksB));
    await expect(page.locator('[data-block-id="tb_code_3"]')).toBeVisible();
    await page.waitForTimeout(200);

    await expect(page.getByRole('button', { name: 'Jump to live' })).toHaveCount(0);
    const distFromBottom = await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    });
    expect(distFromBottom).toBeLessThanOrEqual(32);
  });

  test('Flow E & F (UX-9): Audio replay bar, Read/Edit Math & Code popovers, Export, and Search', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    // Tap block timestamp [02:35] -> AudioPlayerBar opens & plays
    await page.getByRole('button', { name: 'Play audio from 02:35' }).click();
    const player = page.getByRole('region', { name: 'Audio player' });
    await expect(player).toBeVisible();

    const slider = player.getByRole('slider', { name: 'Audio position' });
    await slider.focus();
    await page.keyboard.press('ArrowRight');

    await player.getByRole('combobox', { name: 'Playback speed' }).click();
    await page.getByRole('option', { name: '1.5x' }).click();
    await expect(player.getByRole('combobox', { name: 'Playback speed' })).toContainText('1.5x');

    // Switch Read -> Edit and edit Math formula via Popover
    await page.getByRole('radio', { name: 'Edit' }).click();
    await page
      .locator('[data-block-id="blk_7"]')
      .getByRole('button', { name: 'Edit math formula' })
      .click();
    await expect(page.getByText('Edit Math Formula')).toBeVisible();
    await page.getByRole('textbox', { name: 'Formula' }).fill('T(n) = O(n \\log n)');
    await page.getByRole('button', { name: 'Done' }).click();

    // Edit Code block via Popover
    await page
      .locator('[data-block-id="blk_8"]')
      .getByRole('button', { name: 'Edit code block' })
      .click();
    await expect(page.getByText('Edit Code')).toBeVisible();
    await page.getByRole('combobox', { name: 'Language' }).click();
    await page.getByRole('option', { name: 'Python' }).click();
    await page.getByRole('textbox', { name: 'Code' }).fill('def height(node):\n    return 0');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(page.locator('[data-block-id="blk_8"]')).toContainText('Python');

    // Export Popover
    await page.getByRole('button', { name: 'Export' }).click();
    await page.getByRole('button', { name: 'Copy Notes' }).click();
    await expect(page.getByRole('button', { name: 'Copied' })).toBeVisible();

    // Flow F Search (Vietnamese unaccented query)
    const width = page.viewportSize()?.width ?? 1244;
    if (width < 960) {
      await page.getByRole('button', { name: 'Show sidebar' }).click();
    }
    await page.getByPlaceholder('Search notes...').fill('duong di');
    await expect(
      page
        .getByRole('complementary', { name: 'Course navigation' })
        .getByText('Balanced Search Trees & Graph Paths'),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Clear search' }).click();
  });

  test('UX-9 regression: real pointer click on CodeBlock Edit/Copy and Math Edit near viewport bottom opens on first click', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();
    await page.getByRole('radio', { name: 'Edit' }).click();

    // Position blk_8 near the bottom edge of the scroll viewport so ProseMirror scroll-into-view would fire if stopEvent were missing
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      const codeCard = document.querySelector('[data-block-id="blk_8"]') as HTMLElement;
      if (scroller && codeCard) {
        const scrollerRect = scroller.getBoundingClientRect();
        const cardRect = codeCard.getBoundingClientRect();
        scroller.scrollTop += cardRect.top - (scrollerRect.bottom - 95);
      }
    });

    const editCodeBtn = page.locator('[data-block-id="blk_8"]').getByRole('button', {
      name: 'Edit code block',
    });
    await editCodeBtn.click();
    await expect(page.getByRole('dialog', { name: 'Edit Code' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog', { name: 'Edit Code' })).toHaveCount(0);

    const copyBtn = page.locator('[data-block-id="blk_8"]').getByRole('button', {
      name: 'Copy code',
    });
    await copyBtn.click();
    await expect(page.locator('[data-block-id="blk_8"]').getByText('Copied')).toBeVisible();

    // Also verify MathBlockNode Edit near bottom edge
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      const mathCard = document.querySelector('[data-block-id="blk_7"]') as HTMLElement;
      if (scroller && mathCard) {
        const scrollerRect = scroller.getBoundingClientRect();
        const cardRect = mathCard.getBoundingClientRect();
        scroller.scrollTop += cardRect.top - (scrollerRect.bottom - 70);
      }
    });
    await page
      .locator('[data-block-id="blk_7"]')
      .getByRole('button', { name: 'Edit math formula' })
      .click();
    await expect(page.getByRole('dialog', { name: 'Edit Math Formula' })).toBeVisible();
    await page.keyboard.press('Escape');
  });

  test('UX-7 regression: Jump to live smooth scroll has zero pill flicker and follows mid-scroll CodeBlockNode insert to bottom', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const tallBlocks = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `jt_p_${i}`,
        lectureId: 'lec_jump_tall',
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `Jump Smooth Line ${i + 1}: Analyzing balanced tree rotations and amortization.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 2000,
        audioEndMs: (i + 1) * 2000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      })),
      ...Array.from({ length: 4 }, (_, i) => ({
        id: `jt_code_${i}`,
        lectureId: 'lec_jump_tall',
        sortKey: `b${String(i).padStart(2, '0')}`,
        type: 'code',
        contentMd: Array.from({ length: 12 }, (__, ln) => `int fn_${i}_${ln}(int v) { return v + ${ln}; }`).join('\n'),
        codeLang: 'cpp',
        calloutKind: null,
        audioStartMs: 25_000 + i * 5000,
        audioEndMs: 30_000 + i * 5000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      })),
    ];

    await page.evaluate((blocks) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_jt',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_jt',
          lectures: [
            {
              id: 'lec_jump_tall',
              courseId: 'c_jt',
              title: 'Smooth Jump Lecture',
              startedAt: 1,
              endedAt: null,
              durationMs: 60_000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: 'lec_jump_tall',
          blocks,
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: 'lec_jump_tall',
            captureState: 'RECORDING',
            elapsedMs: 60_000,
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
    }, tallBlocks);

    await expect(page.locator('[data-block-id="jt_code_3"]')).toBeVisible();

    // 1. Scroll up -> Jump to live visible
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
    });
    const jumpBtn = page.getByRole('button', { name: 'Jump to live' });
    await expect(jumpBtn).toBeVisible();

    // 2. Click Jump to live and sample every 50ms -> Jump to live MUST remain hidden (0 flicker)
    await jumpBtn.click();
    const flickerSamples: boolean[] = [];
    for (let i = 0; i < 20; i++) {
      await page.waitForTimeout(50);
      flickerSamples.push(await jumpBtn.isVisible());
    }
    expect(flickerSamples).not.toContain(true);
    const afterSmoothDist = await page.evaluate(() => {
      const s = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      return s.scrollHeight - s.scrollTop - s.clientHeight;
    });
    expect(afterSmoothDist).toBeLessThanOrEqual(32);

    // 3. Scroll up again, click Jump to live, and inject a 14-line CodeBlockNode 150ms later mid-scroll
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 40;
      scroller.dispatchEvent(new Event('scroll'));
    });
    await expect(jumpBtn).toBeVisible();
    await jumpBtn.click();
    await page.waitForTimeout(150);

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_jump_tall',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 'jt_code_3',
              block: {
                id: 'jt_code_4',
                lectureId: 'lec_jump_tall',
                sortKey: 'b99',
                type: 'code',
                contentMd: Array.from({ length: 14 }, (_, ln) => `int mid_insert_${ln}(int a) { return a * ${ln + 1}; }`).join('\n'),
                codeLang: 'cpp',
                calloutKind: null,
                audioStartMs: 65_000,
                audioEndMs: 70_000,
                status: 'draft',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });

    await page.waitForTimeout(1200);
    await expect(jumpBtn).toHaveCount(0);
    const raceDist = await page.evaluate(() => {
      const s = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      return s.scrollHeight - s.scrollTop - s.clientHeight;
    });
    expect(raceDist).toBeLessThanOrEqual(32);
  });

  test('UX-8 regression: retracting a paragraph above CodeBlockNode keeps .vn-code-header aligned without content-visibility paint desync', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const blocks = [
      ...Array.from({ length: 10 }, (_, i) => ({
        id: `cv_p_${i}`,
        lectureId: 'lec_cv_retract',
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `Retract Paint Check line ${i + 1}.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 2000,
        audioEndMs: (i + 1) * 2000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      })),
      {
        id: 'cv_code_0',
        lectureId: 'lec_cv_retract',
        sortKey: 'b00',
        type: 'code',
        contentMd: Array.from({ length: 8 }, (_, ln) => `int code_line_${ln}(int x) { return x + ${ln}; }`).join('\n'),
        codeLang: 'cpp',
        calloutKind: null,
        audioStartMs: 22_000,
        audioEndMs: 28_000,
        status: 'stable',
        supersededBy: null,
        revision: 1,
        updatedAt: Date.now(),
      },
    ];

    await page.evaluate((b) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'HydrateState',
        requestId: null,
        payload: {
          courses: [
            {
              id: 'c_cv',
              title: 'Algorithms',
              colorHex: '#2563EB',
              glossaryHint: '',
              createdAt: 1,
              updatedAt: 1,
            },
          ],
          activeCourseId: 'c_cv',
          lectures: [
            {
              id: 'lec_cv_retract',
              courseId: 'c_cv',
              title: 'Code Retract Alignment',
              startedAt: 1,
              endedAt: null,
              durationMs: 40_000,
              audioPath: '',
              status: 'RECORDING',
            },
          ],
          activeLectureId: 'lec_cv_retract',
          blocks: b,
          revision: 1,
          theme: 'light',
          settings: {
            baseUrl: 'http://127.0.0.1:8045/v1',
            apiKey: 'sk-test',
            liveModel: 'gemini-4-hydrogen-low',
            consolidatorModel: 'gemini-4-hydrogen-medium',
            cfAccessClientId: '',
            cfAccessClientSecret: '',
            theme: 'light',
          },
          audioStatus: {
            lectureId: 'lec_cv_retract',
            captureState: 'RECORDING',
            elapsedMs: 40_000,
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
    }, blocks);

    await expect(page.locator('[data-block-id="cv_code_0"] .vn-code-header')).toBeVisible();

    // Verify .vn-block does NOT use content-visibility: auto (which causes Blink paint detachment on ReactNodeViewRenderer)
    const contentVis = await page.evaluate(() => {
      const el = document.querySelector('[data-block-id="cv_code_0"]') as HTMLElement;
      return getComputedStyle(el).contentVisibility;
    });
    expect(contentVis).not.toBe('auto');

    // Scroll so cv_p_8, cv_p_9, and cv_code_0 are clearly in view
    await page.evaluate(() => {
      const scroller = document.querySelector('.vn-canvas-scroll') as HTMLElement;
      scroller.scrollTop = 60;
      scroller.dispatchEvent(new Event('scroll'));
    });

    // Retract cv_p_9 immediately above cv_code_0
    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_cv_retract',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'cv_p_9', reason: 'Corrected' }],
        },
      });
    });

    await expect(page.locator('[data-block-id="cv_p_9"]')).toHaveCount(0, { timeout: 3000 });
    await page.waitForTimeout(550);

    const alignment = await page.evaluate(() => {
      const prev = document.querySelector('[data-block-id="cv_p_8"]') as HTMLElement;
      const codeBlock = document.querySelector('[data-block-id="cv_code_0"]') as HTMLElement;
      const hdr = codeBlock.querySelector('.vn-code-header') as HTMLElement;
      const copyBtn = hdr.querySelector('button[aria-label="Copy code"]') as HTMLElement;
      const copySvg = copyBtn.querySelector('svg') as SVGElement;
      const prevRect = prev.getBoundingClientRect();
      const hdrRect = hdr.getBoundingClientRect();
      const svgRect = copySvg.getBoundingClientRect();
      return {
        prevBottom: prevRect.bottom,
        hdrTop: hdrRect.top,
        hdrBottom: hdrRect.bottom,
        svgTop: svgRect.top,
        svgBottom: svgRect.bottom,
      };
    });

    expect(alignment.hdrTop).toBeGreaterThanOrEqual(alignment.prevBottom - 1);
    expect(alignment.svgTop).toBeGreaterThanOrEqual(alignment.hdrTop - 1);
    expect(alignment.svgBottom).toBeLessThanOrEqual(alignment.hdrBottom + 1);
  });

  test('UX-8 regression: duplicate, staggered, and same-batch retracts above CodeBlockNode never overlap or jump backward', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const mkBlock = (
      id: string,
      lectureId: string,
      sortKey: string,
      type: string,
      contentMd: string,
    ) => ({
      id,
      lectureId,
      sortKey,
      type,
      contentMd,
      codeLang: type === 'code' ? 'cpp' : null,
      calloutKind: null,
      audioStartMs: 1000,
      audioEndMs: 2000,
      status: 'stable',
      supersededBy: null,
      revision: 1,
      updatedAt: Date.now(),
    });

    // 1. Duplicate retract(dup_r1) at 0ms & 200ms above CodeBlockNode dup_c1
    await page.evaluate(
      ({ b }) => {
        const push = (m: unknown) =>
          (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (msg: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(m);
        push({
          type: 'HydrateState',
          requestId: null,
          payload: {
            courses: [
              {
                id: 'c_ret_multi',
                title: 'Algorithms',
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            activeCourseId: 'c_ret_multi',
            lectures: [
              {
                id: 'lec_dup',
                courseId: 'c_ret_multi',
                title: 'Duplicate Retract',
                startedAt: 1,
                endedAt: null,
                durationMs: 40_000,
                audioPath: '',
                status: 'RECORDING',
              },
            ],
            activeLectureId: 'lec_dup',
            blocks: b,
            revision: 1,
            theme: 'light',
            settings: {
              baseUrl: 'http://127.0.0.1:8045/v1',
              apiKey: 'sk-test',
              liveModel: 'gemini-4-hydrogen-low',
              consolidatorModel: 'gemini-4-hydrogen-medium',
              cfAccessClientId: '',
              cfAccessClientSecret: '',
              theme: 'light',
            },
            audioStatus: {
              lectureId: 'lec_dup',
              captureState: 'RECORDING',
              elapsedMs: 40_000,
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
      },
      {
        b: [
          mkBlock('dup_p0', 'lec_dup', 'a0', 'paragraph', 'Top anchor paragraph.'),
          mkBlock('dup_r1', 'lec_dup', 'a1', 'paragraph', 'Duplicate retracted line.'),
          mkBlock('dup_c1', 'lec_dup', 'a2', 'code', 'int dup_test() {\n  return 1;\n}'),
        ],
      },
    );
    await expect(page.locator('[data-block-id="dup_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_dup',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'dup_r1', reason: 'First' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_dup',
            revision: 3,
            mutations: [{ type: 'retract', blockId: 'dup_r1', reason: 'Duplicate' }],
          },
        });
      }, 200);
    });

    const dupSamples: Array<{ t: number; p0Bottom: number; c1Top: number }> = [];
    for (let t = 0; t <= 1600; t += 50) {
      const sample = await page.evaluate(() => {
        const p0 = document.querySelector('[data-block-id="dup_p0"]')?.getBoundingClientRect();
        const c1 = document.querySelector('[data-block-id="dup_c1"]')?.getBoundingClientRect();
        return { p0Bottom: p0?.bottom ?? 0, c1Top: c1?.top ?? 0 };
      });
      dupSamples.push({ t, ...sample });
      expect(sample.c1Top).toBeGreaterThanOrEqual(sample.p0Bottom - 1);
      await page.waitForTimeout(50);
    }
    for (let i = 1; i < dupSamples.length; i++) {
      // Never jump backward (> 2px downward) during collapse
      expect(dupSamples[i]!.c1Top).toBeLessThanOrEqual(dupSamples[i - 1]!.c1Top + 2);
    }
    await expect(page.locator('[data-block-id="dup_r1"]')).toHaveCount(0);

    // 2. Staggered retract(stg_r1) at 0ms + retract(stg_r2) at 200ms above CodeBlockNode stg_c1
    await page.evaluate(
      ({ b }) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
          type: 'HydrateState',
          requestId: null,
          payload: {
            courses: [
              {
                id: 'c_ret_multi',
                title: 'Algorithms',
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            activeCourseId: 'c_ret_multi',
            lectures: [
              {
                id: 'lec_stg',
                courseId: 'c_ret_multi',
                title: 'Staggered Retract',
                startedAt: 1,
                endedAt: null,
                durationMs: 40_000,
                audioPath: '',
                status: 'RECORDING',
              },
            ],
            activeLectureId: 'lec_stg',
            blocks: b,
            revision: 1,
            theme: 'light',
            settings: {
              baseUrl: 'http://127.0.0.1:8045/v1',
              apiKey: 'sk-test',
              liveModel: 'gemini-4-hydrogen-low',
              consolidatorModel: 'gemini-4-hydrogen-medium',
              cfAccessClientId: '',
              cfAccessClientSecret: '',
              theme: 'light',
            },
            audioStatus: {
              lectureId: 'lec_stg',
              captureState: 'RECORDING',
              elapsedMs: 40_000,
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
      },
      {
        b: [
          mkBlock('stg_p0', 'lec_stg', 'a0', 'paragraph', 'Staggered anchor paragraph.'),
          mkBlock('stg_r1', 'lec_stg', 'a1', 'paragraph', 'First staggered retract.'),
          mkBlock('stg_r2', 'lec_stg', 'a2', 'paragraph', 'Second staggered retract.'),
          mkBlock('stg_c1', 'lec_stg', 'a3', 'code', 'int stg_test() {\n  return 2;\n}'),
        ],
      },
    );
    await expect(page.locator('[data-block-id="stg_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_stg',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'stg_r1', reason: 'First' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_stg',
            revision: 3,
            mutations: [{ type: 'retract', blockId: 'stg_r2', reason: 'Second' }],
          },
        });
      }, 200);
    });

    const stgSamples: Array<{ t: number; p0Bottom: number; c1Top: number }> = [];
    for (let t = 0; t <= 2500; t += 50) {
      const sample = await page.evaluate(() => {
        const p0 = document.querySelector('[data-block-id="stg_p0"]')?.getBoundingClientRect();
        const c1 = document.querySelector('[data-block-id="stg_c1"]')?.getBoundingClientRect();
        return { p0Bottom: p0?.bottom ?? 0, c1Top: c1?.top ?? 0 };
      });
      stgSamples.push({ t, ...sample });
      expect(sample.c1Top).toBeGreaterThanOrEqual(sample.p0Bottom - 1);
      await page.waitForTimeout(50);
    }
    for (let i = 1; i < stgSamples.length; i++) {
      expect(stgSamples[i]!.c1Top).toBeLessThanOrEqual(stgSamples[i - 1]!.c1Top + 2);
    }
    await expect(page.locator('[data-block-id="stg_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="stg_r2"]')).toHaveCount(0);
    const finalStg = await page.evaluate(() => {
      const p0 = document.querySelector('[data-block-id="stg_p0"]')!.getBoundingClientRect();
      const c1 = document.querySelector('[data-block-id="stg_c1"]')!.getBoundingClientRect();
      return {
        p0Bottom: p0.bottom,
        c1Top: c1.top,
        transform: getComputedStyle(document.querySelector('[data-block-id="stg_c1"]')!).transform,
      };
    });
    expect(Math.abs(finalStg.c1Top - finalStg.p0Bottom)).toBeLessThanOrEqual(4);
    expect(finalStg.transform).toBe('none');

    // 3. Same-batch multi-retract [retract(sb_r1), retract(sb_r2)] above sb_c1
    await page.evaluate(
      ({ b }) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
          type: 'HydrateState',
          requestId: null,
          payload: {
            courses: [
              {
                id: 'c_ret_multi',
                title: 'Algorithms',
                colorHex: '#2563EB',
                glossaryHint: '',
                createdAt: 1,
                updatedAt: 1,
              },
            ],
            activeCourseId: 'c_ret_multi',
            lectures: [
              {
                id: 'lec_sb',
                courseId: 'c_ret_multi',
                title: 'Same-Batch Retract',
                startedAt: 1,
                endedAt: null,
                durationMs: 40_000,
                audioPath: '',
                status: 'RECORDING',
              },
            ],
            activeLectureId: 'lec_sb',
            blocks: b,
            revision: 1,
            theme: 'light',
            settings: {
              baseUrl: 'http://127.0.0.1:8045/v1',
              apiKey: 'sk-test',
              liveModel: 'gemini-4-hydrogen-low',
              consolidatorModel: 'gemini-4-hydrogen-medium',
              cfAccessClientId: '',
              cfAccessClientSecret: '',
              theme: 'light',
            },
            audioStatus: {
              lectureId: 'lec_sb',
              captureState: 'RECORDING',
              elapsedMs: 40_000,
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
      },
      {
        b: [
          mkBlock('sb_p0', 'lec_sb', 'a0', 'paragraph', 'Same-batch anchor.'),
          mkBlock('sb_r1', 'lec_sb', 'a1', 'paragraph', 'Batch retract one.'),
          mkBlock('sb_r2', 'lec_sb', 'a2', 'paragraph', 'Batch retract two.'),
          mkBlock('sb_c1', 'lec_sb', 'a3', 'code', 'int sb_test() {\n  return 3;\n}'),
        ],
      },
    );
    await expect(page.locator('[data-block-id="sb_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_sb',
          revision: 2,
          mutations: [
            { type: 'retract', blockId: 'sb_r1', reason: 'Batch 1' },
            { type: 'retract', blockId: 'sb_r2', reason: 'Batch 2' },
          ],
        },
      });
    });

    const sbSamples: Array<{ t: number; p0Bottom: number; c1Top: number }> = [];
    for (let t = 0; t <= 1500; t += 50) {
      const sample = await page.evaluate(() => {
        const p0 = document.querySelector('[data-block-id="sb_p0"]')?.getBoundingClientRect();
        const c1 = document.querySelector('[data-block-id="sb_c1"]')?.getBoundingClientRect();
        return { p0Bottom: p0?.bottom ?? 0, c1Top: c1?.top ?? 0 };
      });
      sbSamples.push({ t, ...sample });
      expect(sample.c1Top).toBeGreaterThanOrEqual(sample.p0Bottom - 1);
      await page.waitForTimeout(50);
    }
    for (let i = 1; i < sbSamples.length; i++) {
      expect(sbSamples[i]!.c1Top).toBeLessThanOrEqual(sbSamples[i - 1]!.c1Top + 2);
    }
    await expect(page.locator('[data-block-id="sb_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="sb_r2"]')).toHaveCount(0);
  });

  test('UX-8 regression: replace + retract (same-batch & staggered, paragraph & CodeBlockNode) and Phase-3 retract + insert never teleport or cross siblings', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeHydrate = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; type: string; contentMd: string; codeLang?: string | null }>,
    ) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_mix',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_mix',
        lectures: [
          {
            id: lectureId,
            courseId: 'c_mix',
            title: 'Mixed Choreography Check',
            startedAt: 1,
            endedAt: null,
            durationMs: 40_000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: lectureId,
        blocks: blocks.map((b) => ({
          id: b.id,
          lectureId,
          sortKey: b.sortKey,
          type: b.type,
          contentMd: b.contentMd,
          codeLang: b.codeLang ?? null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        })),
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId,
          captureState: 'RECORDING',
          elapsedMs: 40_000,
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

    const sixLineText = Array.from({ length: 6 }, (_, i) => `Replacement line ${i + 1} expanding height cleanly.`).join(' ');
    const codeText = Array.from({ length: 6 }, (_, i) => `int step_${i}(int v) { return v + ${i}; }`).join('\n');

    // Helper: sample every animation frame in-page for durationMs so single-frame teleports cannot hide between IPC polls
    const sampleFrames = async (
      durationMs: number,
      ids: { p0: string; r2?: string; r1?: string; r1New?: string; n2?: string; c1: string },
    ) =>
      page.evaluate(
        ({ duration, targetIds }) =>
          new Promise<
            Array<{
              t: number;
              p0Bottom: number;
              r1NewPresent: boolean;
              r1NewBottom: number;
              r1NewOpacity: number;
              r1NewStrikeBarCount: number;
              r2Present: boolean;
              r2Top: number;
              r2Bottom: number;
              r2Opacity: number;
              r2StrikeBarCount: number;
              r1Present: boolean;
              r1Top: number;
              n2Present: boolean;
              n2Bottom: number;
              n2Opacity: number;
              c1Top: number;
            }>
          >((resolve) => {
            const out: Array<{
              t: number;
              p0Bottom: number;
              r1NewPresent: boolean;
              r1NewBottom: number;
              r1NewOpacity: number;
              r1NewStrikeBarCount: number;
              r2Present: boolean;
              r2Top: number;
              r2Bottom: number;
              r2Opacity: number;
              r2StrikeBarCount: number;
              r1Present: boolean;
              r1Top: number;
              n2Present: boolean;
              n2Bottom: number;
              n2Opacity: number;
              c1Top: number;
            }> = [];
            const t0 = performance.now();
            const tick = () => {
              const t = performance.now() - t0;
              const p0 = document.querySelector(`[data-block-id="${targetIds.p0}"]`)?.getBoundingClientRect();
              const r1NewEl = targetIds.r1New
                ? (document.querySelector(`[data-block-id="${targetIds.r1New}"]`) as HTMLElement | null)
                : null;
              const r1New = r1NewEl?.getBoundingClientRect();
              const r1NewOpacity = r1NewEl ? Number.parseFloat(getComputedStyle(r1NewEl).opacity || '1') : 0;
              const r1NewStrikeBarCount = r1NewEl ? r1NewEl.querySelectorAll('.vn-strike-bar').length : 0;
              const r2El = targetIds.r2
                ? (document.querySelector(`[data-block-id="${targetIds.r2}"]`) as HTMLElement | null)
                : null;
              const r2 = r2El?.getBoundingClientRect();
              const r2Opacity = r2El ? Number.parseFloat(getComputedStyle(r2El).opacity || '1') : 0;
              const r2StrikeBarCount = r2El ? r2El.querySelectorAll('.vn-strike-bar').length : 0;
              const r1 = targetIds.r1
                ? document.querySelector(`[data-block-id="${targetIds.r1}"]`)?.getBoundingClientRect()
                : undefined;
              const n2El = targetIds.n2
                ? (document.querySelector(`[data-block-id="${targetIds.n2}"]`) as HTMLElement | null)
                : null;
              const n2 = n2El?.getBoundingClientRect();
              const n2Opacity = n2El ? Number.parseFloat(getComputedStyle(n2El).opacity || '1') : 0;
              const c1 = document.querySelector(`[data-block-id="${targetIds.c1}"]`)?.getBoundingClientRect();
              out.push({
                t,
                p0Bottom: p0?.bottom ?? 0,
                r1NewPresent: Boolean(r1New),
                r1NewBottom: r1New?.bottom ?? 0,
                r1NewOpacity,
                r1NewStrikeBarCount,
                r2Present: Boolean(r2),
                r2Top: r2?.top ?? 0,
                r2Bottom: r2?.bottom ?? 0,
                r2Opacity,
                r2StrikeBarCount,
                r1Present: Boolean(r1),
                r1Top: r1?.top ?? 0,
                n2Present: Boolean(n2),
                n2Bottom: n2?.bottom ?? 0,
                n2Opacity,
                c1Top: c1?.top ?? 0,
              });
              if (t < duration) {
                requestAnimationFrame(tick);
              } else {
                resolve(out);
              }
            };
            requestAnimationFrame(tick);
          }),
        { duration: durationMs, targetIds: ids },
      );

    // 1. Same-batch [replace(r1 -> r1_new[6-line paragraph]), retract(r2)] above c1
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_mix_1', [
        { id: 'm1_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Anchor block.' },
        { id: 'm1_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'Draft to replace.' },
        { id: 'm1_r2', sortKey: 'a2', type: 'paragraph', contentMd: 'Draft to retract.' },
        { id: 'm1_c1', sortKey: 'a3', type: 'code', contentMd: 'int tail() { return 1; }', codeLang: 'cpp' },
      ]),
    );
    await expect(page.locator('[data-block-id="m1_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate((replacementMd) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_mix_1',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'm1_r1',
              reason: 'Consolidated',
              replacement: {
                id: 'm1_r1_new',
                lectureId: 'lec_mix_1',
                sortKey: 'a1',
                type: 'paragraph',
                contentMd: replacementMd,
                codeLang: null,
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
            { type: 'retract', blockId: 'm1_r2', reason: 'Merged' },
          ],
        },
      });
    }, sixLineText);

    const frames1 = await sampleFrames(1800, { p0: 'm1_p0', r1New: 'm1_r1_new', r2: 'm1_r2', c1: 'm1_c1' });
    let seenR2Phase3_1 = false;
    for (let i = 0; i < frames1.length; i++) {
      const f = frames1[i]!;
      expect(f.c1Top).toBeGreaterThanOrEqual(f.p0Bottom - 1.5);
      expect(f.r1NewStrikeBarCount).toBe(0);
      if (f.r1NewPresent && f.r1NewOpacity > 0.05) {
        if (f.r2Present) {
          expect(f.r2Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        } else {
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        }
      }
      if (f.r2Present) {
        if (f.r2Opacity < 0.54) {
          seenR2Phase3_1 = true;
        }
        if (!seenR2Phase3_1) {
          if (f.t > 100) {
            expect(f.r2StrikeBarCount).toBeGreaterThanOrEqual(1);
          }
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r2Bottom - 1.5);
          // c1 must stay locked to r2's bottom (never detach +160px below r2!)
          expect(f.c1Top - f.r2Bottom).toBeLessThanOrEqual(8);
          if (i > 0 && frames1[i - 1]!.r2Present) {
            const prev = frames1[i - 1]!;
            expect(Math.abs((f.c1Top - f.r2Bottom) - (prev.c1Top - prev.r2Bottom))).toBeLessThanOrEqual(6);
          }
        } else {
          if (f.r1NewPresent) {
            expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
          }
          if (i > 0 && frames1[i - 1]!.r2Present && frames1[i - 1]!.r2Opacity < 0.54) {
            // During r2 Phase 3, c1 glides monotonically upward without jumping backward
            expect(f.c1Top).toBeLessThanOrEqual(frames1[i - 1]!.c1Top + 2);
          }
        }
      } else if (f.r1NewPresent) {
        expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
      }
    }
    await expect(page.locator('[data-block-id="m1_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m1_r2"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m1_r1_new"]')).toBeVisible();

    // 2. Same-batch [replace(r1 -> r1_new[CodeBlockNode]), retract(r2)] above c1
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_mix_2', [
        { id: 'm2_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Anchor block 2.' },
        { id: 'm2_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'Draft before code.' },
        { id: 'm2_r2', sortKey: 'a2', type: 'paragraph', contentMd: 'Draft below code.' },
        { id: 'm2_c1', sortKey: 'a3', type: 'code', contentMd: 'int tail2() { return 2; }', codeLang: 'cpp' },
      ]),
    );
    await expect(page.locator('[data-block-id="m2_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate((codeContent) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_mix_2',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'm2_r1',
              reason: 'Structured as code',
              replacement: {
                id: 'm2_r1_new',
                lectureId: 'lec_mix_2',
                sortKey: 'a1',
                type: 'code',
                contentMd: codeContent,
                codeLang: 'cpp',
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
            { type: 'retract', blockId: 'm2_r2', reason: 'Merged' },
          ],
        },
      });
    }, codeText);

    const frames2 = await sampleFrames(1800, { p0: 'm2_p0', r1New: 'm2_r1_new', r2: 'm2_r2', c1: 'm2_c1' });
    let seenR2Phase3_2 = false;
    for (let i = 0; i < frames2.length; i++) {
      const f = frames2[i]!;
      expect(f.c1Top).toBeGreaterThanOrEqual(f.p0Bottom - 1.5);
      expect(f.r1NewStrikeBarCount).toBe(0);
      if (f.r1NewPresent && f.r1NewOpacity > 0.05) {
        if (f.r2Present) {
          expect(f.r2Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        } else {
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        }
      }
      if (f.r2Present) {
        if (f.r2Opacity < 0.54) {
          seenR2Phase3_2 = true;
        }
        if (!seenR2Phase3_2) {
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r2Bottom - 1.5);
          expect(f.c1Top - f.r2Bottom).toBeLessThanOrEqual(8);
          if (i > 0 && frames2[i - 1]!.r2Present) {
            const prev = frames2[i - 1]!;
            // Verify r2 did not teleport instantaneously (no missing FLIP on ReactNodeViewRenderer mount)
            expect(Math.abs(f.r2Top - prev.r2Top)).toBeLessThan(90);
            expect(Math.abs((f.c1Top - f.r2Bottom) - (prev.c1Top - prev.r2Bottom))).toBeLessThanOrEqual(6);
          }
        } else {
          if (f.r1NewPresent) {
            expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
          }
          if (i > 0 && frames2[i - 1]!.r2Present && frames2[i - 1]!.r2Opacity < 0.54) {
            expect(f.c1Top).toBeLessThanOrEqual(frames2[i - 1]!.c1Top + 2);
          }
        }
      } else if (f.r1NewPresent) {
        expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
      }
    }
    await expect(page.locator('[data-block-id="m2_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m2_r2"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m2_r1_new"] .vn-code-header')).toBeVisible();

    // 3. Staggered replace(r1 -> CodeBlockNode) at 0ms + retract(r2) at 200ms
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_mix_3', [
        { id: 'm3_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Anchor block 3.' },
        { id: 'm3_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'Staggered replace source.' },
        { id: 'm3_r2', sortKey: 'a2', type: 'paragraph', contentMd: 'Staggered retract target.' },
        { id: 'm3_c1', sortKey: 'a3', type: 'code', contentMd: 'int tail3() { return 3; }', codeLang: 'cpp' },
      ]),
    );
    await expect(page.locator('[data-block-id="m3_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate((codeContent) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_mix_3',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'm3_r1',
              reason: 'Code replace',
              replacement: {
                id: 'm3_r1_new',
                lectureId: 'lec_mix_3',
                sortKey: 'a1',
                type: 'code',
                contentMd: codeContent,
                codeLang: 'cpp',
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_mix_3',
            revision: 3,
            mutations: [{ type: 'retract', blockId: 'm3_r2', reason: 'Staggered retract' }],
          },
        });
      }, 200);
    }, codeText);

    const frames3 = await sampleFrames(1900, { p0: 'm3_p0', r1New: 'm3_r1_new', r2: 'm3_r2', c1: 'm3_c1' });
    let seenR2Phase3_3 = false;
    for (let i = 0; i < frames3.length; i++) {
      const f = frames3[i]!;
      expect(f.c1Top).toBeGreaterThanOrEqual(f.p0Bottom - 1.5);
      expect(f.r1NewStrikeBarCount).toBe(0);
      if (f.r1NewPresent && f.r1NewOpacity > 0.05) {
        if (f.r2Present) {
          expect(f.r2Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        } else {
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
        }
      }
      if (f.r2Present) {
        if (f.r2Opacity < 0.54) {
          seenR2Phase3_3 = true;
        }
        if (!seenR2Phase3_3) {
          expect(f.c1Top).toBeGreaterThanOrEqual(f.r2Bottom - 1.5);
          expect(f.c1Top - f.r2Bottom).toBeLessThanOrEqual(8);
        } else {
          if (f.r1NewPresent) {
            expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
          }
          if (i > 0 && frames3[i - 1]!.r2Present && frames3[i - 1]!.r2Opacity < 0.54) {
            expect(f.c1Top).toBeLessThanOrEqual(frames3[i - 1]!.c1Top + 2);
          }
        }
      } else if (f.r1NewPresent) {
        expect(f.c1Top).toBeGreaterThanOrEqual(f.r1NewBottom - 1.5);
      }
    }
    await expect(page.locator('[data-block-id="m3_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m3_r2"]')).toHaveCount(0);

    // 4. Mid-Phase-3 retract(r1) at 0ms + insert(n2, afterBlockId: 'm4_p0') at 800ms
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_mix_4', [
        { id: 'm4_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Anchor block 4.' },
        { id: 'm4_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting block 4.' },
        { id: 'm4_c1', sortKey: 'a2', type: 'code', contentMd: 'int tail4() { return 4; }', codeLang: 'cpp' },
      ]),
    );
    await expect(page.locator('[data-block-id="m4_c1"] .vn-code-header')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_mix_4',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'm4_r1', reason: 'Retracted' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_mix_4',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'm4_p0',
                block: {
                  id: 'm4_n2',
                  lectureId: 'lec_mix_4',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'Inserted after Phase 3 completes.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 800);
    });

    const frames4 = await sampleFrames(1500, { p0: 'm4_p0', r1: 'm4_r1', n2: 'm4_n2', c1: 'm4_c1' });
    for (let i = 0; i < frames4.length; i++) {
      const f = frames4[i]!;
      expect(f.c1Top).toBeGreaterThanOrEqual(f.p0Bottom - 1.5);
      if (f.n2Present && f.n2Opacity > 0.05) {
        expect(f.c1Top).toBeGreaterThanOrEqual(f.n2Bottom - 1.5);
      }
      // n2 and r1 must NEVER coexist/overlap
      expect(f.r1Present && f.n2Present).toBe(false);
      if (i > 0) {
        const prev = frames4[i - 1]!;
        expect(Math.abs(f.c1Top - prev.c1Top)).toBeLessThanOrEqual(30);
      }
    }
    await expect(page.locator('[data-block-id="m4_r1"]')).toHaveCount(0);
    await expect(page.locator('[data-block-id="m4_n2"]')).toBeVisible();
  });

  test('S3, S9, S10 regression: deferred insert after replacement and replace targeting deferred insert preserve exact DOM order', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeHydrate = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; type: string; contentMd: string; codeLang?: string | null }>,
    ) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_def',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_def',
        lectures: [
          {
            id: lectureId,
            courseId: 'c_def',
            title: 'Deferred Order Check',
            startedAt: 1,
            endedAt: null,
            durationMs: 40_000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: lectureId,
        blocks: blocks.map((b) => ({
          id: b.id,
          lectureId,
          sortKey: b.sortKey,
          type: b.type,
          contentMd: b.contentMd,
          codeLang: b.codeLang ?? null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        })),
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId,
          captureState: 'RECORDING',
          elapsedMs: 40_000,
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

    // S3: replace(r1 -> r1_new) at 0ms + insert(n2, afterBlockId: 'r1_new') at 800ms
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_s3', [
        { id: 's3_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'S3 anchor.' },
        { id: 's3_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'S3 replacing.' },
        { id: 's3_c1', sortKey: 'a3', type: 'paragraph', contentMd: 'S3 tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="s3_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_s3',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 's3_r1',
              reason: 'Refined',
              replacement: {
                id: 's3_r1_new',
                lectureId: 'lec_s3',
                sortKey: 'a1',
                type: 'paragraph',
                contentMd: 'S3 r1_new replacement.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_s3',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 's3_r1_new',
                block: {
                  id: 's3_n2',
                  lectureId: 'lec_s3',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'S3 deferred insert after r1_new.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="s3_n2"]')).toBeVisible({ timeout: 3000 });
    await page.waitForTimeout(350);
    const s3Ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(s3Ids).toEqual(['s3_p0', 's3_r1_new', 's3_n2', 's3_c1']);

    // S9: retract(r1) at 0ms -> insert(x) at 800ms -> replace(x -> x_new) at 850ms
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_s9', [
        { id: 's9_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'S9 anchor.' },
        { id: 's9_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'S9 retracting.' },
        { id: 's9_c1', sortKey: 'a2', type: 'paragraph', contentMd: 'S9 tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="s9_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_s9',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 's9_r1', reason: 'Corrected' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_s9',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 's9_p0',
                block: {
                  id: 's9_x',
                  lectureId: 'lec_s9',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'Draft x that should be replaced',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'draft',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 800);
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_s9',
            revision: 4,
            mutations: [
              {
                type: 'replace',
                retractedBlockId: 's9_x',
                reason: 'Consolidated',
                replacement: {
                  id: 's9_x_new',
                  lectureId: 'lec_s9',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'Final consolidated x_new',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 4,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 850);
    });
    await expect(page.locator('[data-block-id="s9_x_new"]')).toBeVisible({ timeout: 3000 });
    await page.waitForTimeout(350);
    const s9Ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(s9Ids).toEqual(['s9_p0', 's9_x_new', 's9_c1']);

    // S10: same-batch [insert(cb1[code], afterBlockId: 's10_p0'), insert(x, afterBlockId: 's10_cb1'), replace(x -> x_new)]
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_s10', [
        { id: 's10_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'S10 anchor.' },
        { id: 's10_c1', sortKey: 'a3', type: 'paragraph', contentMd: 'S10 tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="s10_c1"]')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_s10',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              afterBlockId: 's10_p0',
              block: {
                id: 's10_cb1',
                lectureId: 'lec_s10',
                sortKey: 'a1',
                type: 'code',
                contentMd: 'int fn() { return 1; }',
                codeLang: 'cpp',
                calloutKind: null,
                audioStartMs: 2000,
                audioEndMs: 3000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
            {
              type: 'insert',
              afterBlockId: 's10_cb1',
              block: {
                id: 's10_x',
                lectureId: 'lec_s10',
                sortKey: 'a2',
                type: 'paragraph',
                contentMd: 'Draft x queued behind cb1 portal',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 3000,
                audioEndMs: 4000,
                status: 'draft',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
            {
              type: 'replace',
              retractedBlockId: 's10_x',
              reason: 'Refined behind portal',
              replacement: {
                id: 's10_x_new',
                lectureId: 'lec_s10',
                sortKey: 'a2',
                type: 'paragraph',
                contentMd: 'Replaced x_new',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 3000,
                audioEndMs: 4000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
    });
    await expect(page.locator('[data-block-id="s10_x_new"]')).toBeVisible({ timeout: 3000 });
    await page.waitForTimeout(350);
    const s10Ids = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(s10Ids).toEqual(['s10_p0', 's10_cb1', 's10_x_new', 's10_c1']);

    // E1f: retract(r1) at 0ms -> at 800ms [insert(x, afterBlockId: p0), insert(y, afterBlockId: x), retract(x)] -> ['e1f_p0', 'e1f_y', 'e1f_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1f', [
        { id: 'e1f_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1f anchor.' },
        { id: 'e1f_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'E1f retracting.' },
        { id: 'e1f_c1', sortKey: 'a3', type: 'paragraph', contentMd: 'E1f tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1f_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1f',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'e1f_r1', reason: 'Corrected' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1f',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1f_p0',
                block: {
                  id: 'e1f_x',
                  lectureId: 'lec_e1f',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'Draft x cancelled while deferred',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'draft',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'insert',
                afterBlockId: 'e1f_x',
                block: {
                  id: 'e1f_y',
                  lectureId: 'lec_e1f',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'Dependent y anchored to x',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1f_x',
                reason: 'Cancelled before drain',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1f_y"]')).toBeVisible({ timeout: 3000 });
    await page.waitForTimeout(350);
    const e1fIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1fIds).toEqual(['e1f_p0', 'e1f_y', 'e1f_c1']);

    // E1g: retract(p0) at 0ms -> replace(r1 -> r1_new) at 500ms -> [insert(y, afterBlockId: r1_new), retract(r1_new)] at 800ms -> ['e1g_y', 'e1g_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1g', [
        { id: 'e1g_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1g retracting predecessor.' },
        { id: 'e1g_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'E1g replacing block.' },
        { id: 'e1g_c1', sortKey: 'a3', type: 'paragraph', contentMd: 'E1g tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1g_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1g',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'e1g_p0', reason: 'Removed predecessor' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1g',
            revision: 3,
            mutations: [
              {
                type: 'replace',
                retractedBlockId: 'e1g_r1',
                reason: 'Refined r1',
                replacement: {
                  id: 'e1g_r1_new',
                  lectureId: 'lec_e1g',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'E1g pending replacement r1_new',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 500);
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1g',
            revision: 4,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1g_r1_new',
                block: {
                  id: 'e1g_y',
                  lectureId: 'lec_e1g',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'E1g dependent y after r1_new',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 4,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1g_r1_new',
                reason: 'Cancelled replacement',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1g_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1g_p0"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1g_r1"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    const e1gIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1gIds).toEqual(['e1g_y', 'e1g_c1']);

    // E1h: replace(p0 -> p0_new) at 0ms -> replace(r1 -> r1_new) at 20ms -> [insert(y, afterBlockId: r1_new), retract(r1_new)] at 800ms -> ['e1h_p0_new', 'e1h_y', 'e1h_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1h', [
        { id: 'e1h_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1h replacing predecessor.' },
        { id: 'e1h_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'E1h replacing block.' },
        { id: 'e1h_c1', sortKey: 'a3', type: 'paragraph', contentMd: 'E1h tail.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1h_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1h',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'e1h_p0',
              reason: 'Refined p0',
              replacement: {
                id: 'e1h_p0_new',
                lectureId: 'lec_e1h',
                sortKey: 'a0',
                type: 'paragraph',
                contentMd: 'E1h replacement p0_new',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1h',
            revision: 3,
            mutations: [
              {
                type: 'replace',
                retractedBlockId: 'e1h_r1',
                reason: 'Refined r1',
                replacement: {
                  id: 'e1h_r1_new',
                  lectureId: 'lec_e1h',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'E1h pending replacement r1_new',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
            ],
          },
        });
      }, 20);
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1h',
            revision: 4,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1h_r1_new',
                block: {
                  id: 'e1h_y',
                  lectureId: 'lec_e1h',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'E1h dependent y after r1_new',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 4,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1h_r1_new',
                reason: 'Cancelled replacement',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1h_p0_new"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1h_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1h_p0"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1h_r1"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    const e1hIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1hIds).toEqual(['e1h_p0_new', 'e1h_y', 'e1h_c1']);
  });

  test('E1j, E1k, E1l regression: deferred insert sibling order across retracted siblings preserves canonical order', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeHydrate = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; type: string; contentMd: string }>,
    ) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_e1_order',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_e1_order',
        lectures: [
          {
            id: lectureId,
            courseId: 'c_e1_order',
            title: 'Deferred Sibling Order Check',
            startedAt: 1,
            endedAt: null,
            durationMs: 40_000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: lectureId,
        blocks: blocks.map((b) => ({
          id: b.id,
          lectureId,
          sortKey: b.sortKey,
          type: b.type,
          contentMd: b.contentMd,
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        })),
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId,
          captureState: 'RECORDING',
          elapsedMs: 40_000,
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

    // E1j: ['p0', 'r1', 'c1'] -> 0ms: replace(p0->p0_new) -> 800ms: [insert(x, p0_new), insert(y, r1), retract(r1)] -> ['e1j_p0_new', 'e1j_x', 'e1j_y', 'e1j_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1j', [
        { id: 'e1j_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1j preceding p0.' },
        { id: 'e1j_r1', sortKey: 'a2', type: 'paragraph', contentMd: 'E1j target r1.' },
        { id: 'e1j_c1', sortKey: 'a4', type: 'paragraph', contentMd: 'E1j tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1j_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1j',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'e1j_p0',
              reason: 'Refined p0',
              replacement: {
                id: 'e1j_p0_new',
                lectureId: 'lec_e1j',
                sortKey: 'a0',
                type: 'paragraph',
                contentMd: 'E1j replacement p0_new.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: 1000,
                audioEndMs: 2000,
                status: 'stable',
                supersededBy: null,
                revision: 2,
                updatedAt: Date.now(),
              },
            },
          ],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1j',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1j_p0_new',
                block: {
                  id: 'e1j_x',
                  lectureId: 'lec_e1j',
                  sortKey: 'a1',
                  type: 'paragraph',
                  contentMd: 'E1j sibling x after p0_new.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'insert',
                afterBlockId: 'e1j_r1',
                block: {
                  id: 'e1j_y',
                  lectureId: 'lec_e1j',
                  sortKey: 'a3',
                  type: 'paragraph',
                  contentMd: 'E1j sibling y after r1.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1j_r1',
                reason: 'Removed r1',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1j_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1j_p0"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1j_r1"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    const e1jIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1jIds).toEqual(['e1j_p0_new', 'e1j_x', 'e1j_y', 'e1j_c1']);

    // E1k: ['p0', 'r1', 'r2', 'c1'] -> 0ms: retract(p0) -> 800ms: [insert(x, r1), retract(r1), insert(y, r2), retract(r2)] -> ['e1k_x', 'e1k_y', 'e1k_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1k', [
        { id: 'e1k_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1k preceding p0.' },
        { id: 'e1k_r1', sortKey: 'a1', type: 'paragraph', contentMd: 'E1k target r1.' },
        { id: 'e1k_r2', sortKey: 'a3', type: 'paragraph', contentMd: 'E1k target r2.' },
        { id: 'e1k_c1', sortKey: 'a5', type: 'paragraph', contentMd: 'E1k tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1k_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1k',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'e1k_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1k',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1k_r1',
                block: {
                  id: 'e1k_x',
                  lectureId: 'lec_e1k',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'E1k prepended x.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1k_r1',
                reason: 'Removed r1',
              },
              {
                type: 'insert',
                afterBlockId: 'e1k_r2',
                block: {
                  id: 'e1k_y',
                  lectureId: 'lec_e1k',
                  sortKey: 'a4',
                  type: 'paragraph',
                  contentMd: 'E1k following y.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1k_r2',
                reason: 'Removed r2',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1k_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1k_p0"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1k_r1"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1k_r2"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    const e1kIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1kIds).toEqual(['e1k_x', 'e1k_y', 'e1k_c1']);

    // E1l: ['a0', 'p0', 'r1', 'c1'] -> 0ms: retract(p0) -> 800ms: [insert(x, a0), insert(y, r1), retract(r1)] -> ['e1l_a0', 'e1l_x', 'e1l_y', 'e1l_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_e1l', [
        { id: 'e1l_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'E1l ancestor a0.' },
        { id: 'e1l_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'E1l retracting p0.' },
        { id: 'e1l_r1', sortKey: 'a3', type: 'paragraph', contentMd: 'E1l target r1.' },
        { id: 'e1l_c1', sortKey: 'a5', type: 'paragraph', contentMd: 'E1l tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="e1l_c1"]')).toBeVisible();

    await page.evaluate(() => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_e1l',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'e1l_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_e1l',
            revision: 3,
            mutations: [
              {
                type: 'insert',
                afterBlockId: 'e1l_a0',
                block: {
                  id: 'e1l_x',
                  lectureId: 'lec_e1l',
                  sortKey: 'a2',
                  type: 'paragraph',
                  contentMd: 'E1l sibling x after a0.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 2000,
                  audioEndMs: 3000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'insert',
                afterBlockId: 'e1l_r1',
                block: {
                  id: 'e1l_y',
                  lectureId: 'lec_e1l',
                  sortKey: 'a4',
                  type: 'paragraph',
                  contentMd: 'E1l sibling y after r1.',
                  codeLang: null,
                  calloutKind: null,
                  audioStartMs: 3000,
                  audioEndMs: 4000,
                  status: 'stable',
                  supersededBy: null,
                  revision: 3,
                  updatedAt: Date.now(),
                },
              },
              {
                type: 'retract',
                blockId: 'e1l_r1',
                reason: 'Removed r1',
              },
            ],
          },
        });
      }, 800);
    });
    await expect(page.locator('[data-block-id="e1l_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="e1l_p0"]')).toHaveCount(0, { timeout: 4000 });
    await expect(page.locator('[data-block-id="e1l_r1"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    const e1lIds = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
        el.getAttribute('data-block-id'),
      ),
    );
    expect(e1lIds).toEqual(['e1l_a0', 'e1l_x', 'e1l_y', 'e1l_c1']);
  });

  test('cancelled deferred insert sibling-order regression: null-tail, same-anchor, mid-chain, and prepend modes', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makeHydrate = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; type: string; contentMd: string }>,
    ) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_cancel_order',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_cancel_order',
        lectures: [
          {
            id: lectureId,
            courseId: 'c_cancel_order',
            title: 'Cancelled Deferred Order Check',
            startedAt: 1,
            endedAt: null,
            durationMs: 40_000,
            audioPath: '',
            status: 'RECORDING',
          },
        ],
        activeLectureId: lectureId,
        blocks: blocks.map((b) => ({
          id: b.id,
          lectureId,
          sortKey: b.sortKey,
          type: b.type,
          contentMd: b.contentMd,
          codeLang: null,
          calloutKind: null,
          audioStartMs: 1000,
          audioEndMs: 2000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: Date.now(),
        })),
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId,
          captureState: 'RECORDING',
          elapsedMs: 40_000,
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

    const mkBlock = (lectureId: string, id: string, sortKey: string, contentMd: string) => ({
      id,
      lectureId,
      sortKey,
      type: 'paragraph',
      contentMd,
      codeLang: null,
      calloutKind: null,
      audioStartMs: 2000,
      audioEndMs: 3000,
      status: 'stable',
      supersededBy: null,
      revision: 3,
      updatedAt: Date.now(),
    });

    // 1. Adv_NEW_null_tail_cancel_r1_with_z -> ['nt_c1', 'nt_y', 'nt_z']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_nt', [
        { id: 'nt_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'nt_c1', sortKey: 'a1', type: 'paragraph', contentMd: 'Live c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="nt_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_nt',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'nt_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_nt',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: null, block: blocks[0] },
              { type: 'insert', afterBlockId: null, block: blocks[1] },
              { type: 'insert', afterBlockId: 'nt_r1', block: blocks[2] },
              { type: 'retract', blockId: 'nt_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_nt', 'nt_r1', 'a2', 'Cancelled r1'),
      mkBlock('lec_nt', 'nt_z', 'a4', 'Null-tail z'),
      mkBlock('lec_nt', 'nt_y', 'a3', 'Dependent y'),
    ]);
    await expect(page.locator('[data-block-id="nt_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="nt_z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="nt_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['nt_c1', 'nt_y', 'nt_z']);

    // 2. Adv_NEW_same_anchor_cancel_r1_with_z -> ['sa_a0', 'sa_z', 'sa_y', 'sa_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_sa', [
        { id: 'sa_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'Live a0.' },
        { id: 'sa_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'sa_c1', sortKey: 'a5', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="sa_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_sa',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'sa_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_sa',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'sa_a0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'sa_a0', block: blocks[1] },
              { type: 'insert', afterBlockId: 'sa_r1', block: blocks[2] },
              { type: 'retract', blockId: 'sa_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_sa', 'sa_r1', 'a3', 'Cancelled r1'),
      mkBlock('lec_sa', 'sa_z', 'a2', 'Sibling z'),
      mkBlock('lec_sa', 'sa_y', 'a4', 'Dependent y'),
    ]);
    await expect(page.locator('[data-block-id="sa_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="sa_z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="sa_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['sa_a0', 'sa_z', 'sa_y', 'sa_c1']);

    // 3. Adv_NEW_mid_chain_cancel_r1_with_z -> ['mc_a0', 'mc_x1', 'mc_z', 'mc_y', 'mc_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_mc', [
        { id: 'mc_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'Live a0.' },
        { id: 'mc_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'mc_c1', sortKey: 'a6', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="mc_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_mc',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'mc_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_mc',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'mc_a0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'mc_x1', block: blocks[1] },
              { type: 'insert', afterBlockId: 'mc_x1', block: blocks[2] },
              { type: 'insert', afterBlockId: 'mc_r1', block: blocks[3] },
              { type: 'retract', blockId: 'mc_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_mc', 'mc_x1', 'a2', 'Chain x1'),
      mkBlock('lec_mc', 'mc_r1', 'a4', 'Cancelled r1'),
      mkBlock('lec_mc', 'mc_z', 'a3', 'Sibling z'),
      mkBlock('lec_mc', 'mc_y', 'a5', 'Dependent y'),
    ]);
    await expect(page.locator('[data-block-id="mc_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="mc_z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="mc_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['mc_a0', 'mc_x1', 'mc_z', 'mc_y', 'mc_c1']);

    // 4. Adv_NEW_prepend_cancel_r1_with_z -> ['pp_z', 'pp_y', 'pp_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_pp', [
        { id: 'pp_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'pp_c1', sortKey: 'a4', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="pp_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_pp',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'pp_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_pp',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'pp_p0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'pp_p0', block: blocks[1] },
              { type: 'insert', afterBlockId: 'pp_r1', block: blocks[2] },
              { type: 'retract', blockId: 'pp_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_pp', 'pp_r1', 'a2', 'Cancelled r1'),
      mkBlock('lec_pp', 'pp_z', 'a1', 'Sibling z'),
      mkBlock('lec_pp', 'pp_y', 'a3', 'Dependent y'),
    ]);
    await expect(page.locator('[data-block-id="pp_y"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="pp_z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="pp_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['pp_z', 'pp_y', 'pp_c1']);

    // 5. Adv_BUG_y1_before_z_and_y2_after_z_same_anchor -> ['b1_a0', 'b1_z', 'b1_y2', 'b1_y1', 'b1_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_bug1', [
        { id: 'b1_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'Live a0.' },
        { id: 'b1_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'b1_c1', sortKey: 'a9', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="b1_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_bug1',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'b1_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_bug1',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'b1_a0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'b1_r1', block: blocks[1] },
              { type: 'insert', afterBlockId: 'b1_a0', block: blocks[2] },
              { type: 'insert', afterBlockId: 'b1_r1', block: blocks[3] },
              { type: 'retract', blockId: 'b1_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_bug1', 'b1_r1', 'a3', 'Cancelled r1'),
      mkBlock('lec_bug1', 'b1_y1', 'a5', 'Dependent y1'),
      mkBlock('lec_bug1', 'b1_z', 'a2', 'Sibling z'),
      mkBlock('lec_bug1', 'b1_y2', 'a4', 'Dependent y2'),
    ]);
    await expect(page.locator('[data-block-id="b1_y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b1_y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b1_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['b1_a0', 'b1_z', 'b1_y2', 'b1_y1', 'b1_c1']);

    // 6. Adv_BUG_chained_cancel_r1_then_z_then_y2_cancel_r2 -> ['b2_a0', 'b2_z', 'b2_y2', 'b2_y1', 'b2_c1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_bug2', [
        { id: 'b2_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'Live a0.' },
        { id: 'b2_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'b2_c1', sortKey: 'a9', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="b2_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_bug2',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'b2_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_bug2',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'b2_a0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'b2_a0', block: blocks[1] },
              { type: 'insert', afterBlockId: 'b2_r1', block: blocks[2] },
              { type: 'retract', blockId: 'b2_r1', reason: 'Cancelled r1' },
              { type: 'insert', afterBlockId: 'b2_a0', block: blocks[3] },
              { type: 'insert', afterBlockId: 'b2_r2', block: blocks[4] },
              { type: 'retract', blockId: 'b2_r2', reason: 'Cancelled r2' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_bug2', 'b2_r1', 'a4', 'Cancelled r1'),
      mkBlock('lec_bug2', 'b2_r2', 'a3', 'Cancelled r2'),
      mkBlock('lec_bug2', 'b2_y1', 'a6', 'Dependent y1'),
      mkBlock('lec_bug2', 'b2_z', 'a2', 'Sibling z'),
      mkBlock('lec_bug2', 'b2_y2', 'a5', 'Dependent y2'),
    ]);
    await expect(page.locator('[data-block-id="b2_y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b2_y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b2_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['b2_a0', 'b2_z', 'b2_y2', 'b2_y1', 'b2_c1']);

    // 7. Adv_BUG_null_tail_y1_before_z_on_c1_and_y2 -> ['b3_c1', 'b3_z', 'b3_y2', 'b3_y1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_bug3', [
        { id: 'b3_p0', sortKey: 'a0', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'b3_c1', sortKey: 'a1', type: 'paragraph', contentMd: 'Live c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="b3_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_bug3',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'b3_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_bug3',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: null, block: blocks[0] },
              { type: 'insert', afterBlockId: 'b3_r1', block: blocks[1] },
              { type: 'insert', afterBlockId: 'b3_c1', block: blocks[2] },
              { type: 'insert', afterBlockId: 'b3_r1', block: blocks[3] },
              { type: 'retract', blockId: 'b3_r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_bug3', 'b3_r1', 'a3', 'Cancelled r1'),
      mkBlock('lec_bug3', 'b3_y1', 'a5', 'Dependent y1'),
      mkBlock('lec_bug3', 'b3_z', 'a2', 'Sibling z'),
      mkBlock('lec_bug3', 'b3_y2', 'a4', 'Dependent y2'),
    ]);
    await expect(page.locator('[data-block-id="b3_y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b3_y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b3_p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['b3_c1', 'b3_z', 'b3_y2', 'b3_y1']);

    // 8. Live-doc retract(r1) interleaved + prepend-at-head interleaved
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makeHydrate('lec_bug4', [
        { id: 'b4_a0', sortKey: 'a0', type: 'paragraph', contentMd: 'Live a0.' },
        { id: 'b4_p0', sortKey: 'a1', type: 'paragraph', contentMd: 'Retracting p0.' },
        { id: 'b4_r1', sortKey: 'a3', type: 'paragraph', contentMd: 'Live r1.' },
        { id: 'b4_c1', sortKey: 'a9', type: 'paragraph', contentMd: 'Tail c1.' },
      ]),
    );
    await expect(page.locator('[data-block-id="b4_c1"]')).toBeVisible();
    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_bug4',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'b4_p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_bug4',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'b4_r1', block: blocks[0] },
              { type: 'insert', afterBlockId: 'b4_a0', block: blocks[1] },
              { type: 'insert', afterBlockId: 'b4_r1', block: blocks[2] },
              { type: 'retract', blockId: 'b4_r1', reason: 'Removed live r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_bug4', 'b4_y1', 'a5', 'Dependent y1'),
      mkBlock('lec_bug4', 'b4_z', 'a2', 'Sibling z'),
      mkBlock('lec_bug4', 'b4_y2', 'a4', 'Dependent y2'),
    ]);
    await expect(page.locator('[data-block-id="b4_y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b4_y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="b4_r1"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(350);
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        ),
      ),
    ).toEqual(['b4_a0', 'b4_z', 'b4_y2', 'b4_y1', 'b4_c1']);
  });

  test('sole-block retract during RECORDING plays strikethrough, drains patches, preserves head-prepend at 800ms & 1200ms, and handles empty state transitions', async ({
    page,
  }) => {
    await page.goto('/?demo=1');
    await expect(page.getByRole('heading', { name: 'Balanced Search Trees & Shortest Paths' })).toBeVisible();

    const makePayload = (
      lectureId: string,
      blocks: Array<{ id: string; sortKey: string; contentMd: string }>,
      captureState: 'RECORDING' | 'PAUSED' | 'IDLE',
      lectureStatus: 'RECORDING' | 'PAUSED' | 'COMPLETED',
    ) => ({
      type: 'HydrateState',
      requestId: null,
      payload: {
        courses: [
          {
            id: 'c_sole_e2e',
            title: 'Algorithms',
            colorHex: '#2563EB',
            glossaryHint: '',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        activeCourseId: 'c_sole_e2e',
        lectures: [
          {
            id: lectureId,
            courseId: 'c_sole_e2e',
            title: `Lecture ${lectureId}`,
            startedAt: 1,
            endedAt: lectureStatus === 'COMPLETED' ? 2 : null,
            durationMs: 5000,
            audioPath: '',
            status: lectureStatus,
          },
        ],
        activeLectureId: lectureId,
        blocks: blocks.map((b) => ({
          id: b.id,
          lectureId,
          sortKey: b.sortKey,
          type: 'paragraph',
          contentMd: b.contentMd,
          codeLang: null,
          calloutKind: null,
          audioStartMs: 0,
          audioEndMs: 1000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: 1,
        })),
        revision: 1,
        theme: 'light',
        settings: {
          baseUrl: 'http://127.0.0.1:8045/v1',
          apiKey: 'sk-test',
          liveModel: 'gemini-4-hydrogen-low',
          consolidatorModel: 'gemini-4-hydrogen-medium',
          cfAccessClientId: '',
          cfAccessClientSecret: '',
          theme: 'light',
        },
        audioStatus: {
          lectureId: captureState === 'IDLE' ? null : lectureId,
          captureState,
          elapsedMs: 5000,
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

    const mkBlock = (lectureId: string, id: string, sortKey: string, contentMd: string) => ({
      id,
      lectureId,
      sortKey,
      type: 'paragraph',
      contentMd,
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 1000,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1,
    });

    const readDomState = () =>
      page.evaluate(() => {
        const ids = Array.from(document.querySelectorAll('[data-block-id]')).map((el) =>
          el.getAttribute('data-block-id'),
        );
        const emptyPs = Array.from(document.querySelectorAll('.ProseMirror p')).filter(
          (p) => !p.closest('[data-block-id]') && (p.textContent ?? '').trim() === '',
        ).length;
        const strikeCount = document.querySelectorAll('.vn-strike-layer').length;
        const insertBarCount = document.querySelectorAll('.vn-insert-bar').length;
        const animatingCount = document.querySelectorAll('[data-animating="true"]').length;
        return { ids, emptyPs, strikeCount, insertBarCount, animatingCount };
      });

    // 1. Brand new RECORDING lecture with blocks: [] -> Listening for speech... -> first insert b1 -> 0 empty <p>
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_empty_start', [], 'RECORDING', 'RECORDING'),
    );
    await expect(page.getByText('Listening for speech...')).toBeVisible();

    await page.evaluate((b1) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_empty_start',
          revision: 2,
          mutations: [{ type: 'insert', afterBlockId: null, block: b1 }],
        },
      });
    }, mkBlock('lec_empty_start', 'b1', 'a0', 'First spoken block'));
    await expect(page.locator('[data-block-id="b1"]')).toBeVisible();
    await expect(page.getByText('Listening for speech...')).toHaveCount(0);
    expect((await readDomState()).emptyPs).toBe(0);

    // 2. Sole-block ['p0'] retract -> at 200ms strikeCount===1 & Listening hidden -> after 1200ms settles to Listening visible
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_sole_only', [{ id: 'p0', sortKey: 'a0', contentMd: 'Sole block p0' }], 'RECORDING', 'RECORDING'),
    );
    await expect(page.locator('[data-block-id="p0"]')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_sole_only',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Corrected' }],
        },
      });
    });

    await page.waitForTimeout(200);
    await expect(page.locator('[data-block-id="p0"]')).toBeVisible();
    await expect(page.locator('[data-block-id="p0"] .vn-strike-layer')).toHaveCount(1);
    await expect(page.getByText('Listening for speech...')).toHaveCount(0);

    await expect(page.locator('[data-block-id="p0"]')).toHaveCount(0, { timeout: 3000 });
    await expect(page.getByText('Listening for speech...')).toBeVisible();

    // 3. Sole-block ['p0'] retract at 0ms + 800ms head-prepend -> settles to ['z', 'y2', 'y1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_hp_800', [{ id: 'p0', sortKey: 'a0', contentMd: 'Sole block p0' }], 'RECORDING', 'RECORDING'),
    );
    await expect(page.locator('[data-block-id="p0"]')).toBeVisible();

    await page.evaluate((blocks) => {
      const hook = (
        window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }
      ).__voiceNoteMock;
      hook.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_hp_800',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
        },
      });
      setTimeout(() => {
        hook.pushKotlinMessage({
          type: 'ApplyPatchOps',
          requestId: null,
          payload: {
            lectureId: 'lec_hp_800',
            revision: 3,
            mutations: [
              { type: 'insert', afterBlockId: 'p0', block: blocks[0] },
              { type: 'insert', afterBlockId: 'r1', block: blocks[1] },
              { type: 'insert', afterBlockId: 'p0', block: blocks[2] },
              { type: 'insert', afterBlockId: 'r1', block: blocks[3] },
              { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
            ],
          },
        });
      }, 800);
    }, [
      mkBlock('lec_hp_800', 'r1', 'a1', 'Temp r1'),
      mkBlock('lec_hp_800', 'y1', 'a2', 'Child y1'),
      mkBlock('lec_hp_800', 'z', 'a0', 'Sibling z'),
      mkBlock('lec_hp_800', 'y2', 'a3', 'Child y2'),
    ]);

    await expect(page.locator('[data-block-id="z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="p0"]')).toHaveCount(0, { timeout: 4000 });
    await page.waitForTimeout(1100);
    const state800 = await readDomState();
    expect(state800.ids).toEqual(['z', 'y2', 'y1']);
    expect(state800.emptyPs).toBe(0);
    expect(state800.strikeCount).toBe(0);
    expect(state800.insertBarCount).toBe(0);
    expect(state800.animatingCount).toBe(0);

    // 4. Sole-block ['p0'] retract at 0ms + 1200ms head-prepend (after collapse finished) -> settles to ['z', 'y2', 'y1']
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_hp_1200', [{ id: 'p0', sortKey: 'a0', contentMd: 'Sole block p0' }], 'RECORDING', 'RECORDING'),
    );
    await expect(page.locator('[data-block-id="p0"]')).toBeVisible();

    await page.evaluate(() => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_hp_1200',
          revision: 2,
          mutations: [{ type: 'retract', blockId: 'p0', reason: 'Removed p0' }],
        },
      });
    });
    await expect(page.getByText('Listening for speech...')).toBeVisible({ timeout: 3000 });

    await page.evaluate((blocks) => {
      (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage({
        type: 'ApplyPatchOps',
        requestId: null,
        payload: {
          lectureId: 'lec_hp_1200',
          revision: 3,
          mutations: [
            { type: 'insert', afterBlockId: 'p0', block: blocks[0] },
            { type: 'insert', afterBlockId: 'r1', block: blocks[1] },
            { type: 'insert', afterBlockId: 'p0', block: blocks[2] },
            { type: 'insert', afterBlockId: 'r1', block: blocks[3] },
            { type: 'retract', blockId: 'r1', reason: 'Cancelled r1' },
          ],
        },
      });
    }, [
      mkBlock('lec_hp_1200', 'r1', 'a1', 'Temp r1'),
      mkBlock('lec_hp_1200', 'y1', 'a2', 'Child y1'),
      mkBlock('lec_hp_1200', 'z', 'a0', 'Sibling z'),
      mkBlock('lec_hp_1200', 'y2', 'a3', 'Child y2'),
    ]);

    await expect(page.locator('[data-block-id="z"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="y2"]')).toBeVisible({ timeout: 4000 });
    await expect(page.locator('[data-block-id="y1"]')).toBeVisible({ timeout: 4000 });
    await expect(page.getByText('Listening for speech...')).toHaveCount(0);
    await page.waitForTimeout(1300);
    const state1200 = await readDomState();
    expect(state1200.ids).toEqual(['z', 'y2', 'y1']);
    expect(state1200.emptyPs).toBe(0);
    expect(state1200.strikeCount).toBe(0);
    expect(state1200.insertBarCount).toBe(0);
    expect(state1200.animatingCount).toBe(0);

    // 5. Switch to another empty recording lecture + PAUSED -> IDLE (COMPLETED) transitions
    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_empty_other', [], 'RECORDING', 'RECORDING'),
    );
    await expect(page.getByText('Listening for speech...')).toBeVisible();
    expect((await readDomState()).ids).toEqual([]);

    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_empty_other', [], 'PAUSED', 'PAUSED'),
    );
    await expect(page.getByText('Listening for speech...')).toBeVisible();

    await page.evaluate(
      (msg) => {
        (window as unknown as { __voiceNoteMock: { pushKotlinMessage: (m: unknown) => void } }).__voiceNoteMock.pushKotlinMessage(msg);
      },
      makePayload('lec_empty_other', [], 'IDLE', 'COMPLETED'),
    );
    await expect(page.getByText('Listening for speech...')).toHaveCount(0);
    await expect(page.getByRole('radio', { name: 'Read' })).toBeVisible();
    await expect(page.getByRole('radio', { name: 'Edit' })).toBeVisible();
  });
});
