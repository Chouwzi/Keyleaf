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
});
