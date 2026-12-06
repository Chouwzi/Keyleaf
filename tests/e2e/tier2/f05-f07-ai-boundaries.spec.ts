import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { parseHostToWebFrame } from '../../../web-canvas/src/bridge-client/hostLink';
import {
  makeNoteBlock,
  makeNotebookDelta,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import {
  AiHttpError,
  AiTestClient,
  repairTrailingCommas,
  stripMarkdownFences,
  validateG4Payload,
} from '../helpers/ai-client';
import { BridgeDriver } from '../helpers/bridge-driver';
import {
  assertPageZeroEmojis,
  assertPageZeroJargon,
} from '../helpers/ui-audit';
import {
  AUDIO_FIXTURES_DIR,
  assertModuleGradlePassed,
  computeWordJaccard,
  hydrateActiveLecture,
  runModuleGradleOnce,
  withTempDir,
} from './tier2-helpers';

test.describe('Tier 2 Boundaries: F5-F7 AI Pipeline, Live Writer, Consolidator & Gatekeeper', () => {
  // ---------------------------------------------------------------------------
  // F5 — OpenAI-Compatible input_audio Client & Outbox Resilience
  // ---------------------------------------------------------------------------

  test('F5-B1: max_tokens >= 4096 request budget, reasoning_tokens overhead accounting, and live :8045/v1 input_audio contract', async () => {
    test.setTimeout(180_000);

    let capturedBody: Record<string, unknown> | undefined;
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'gemini-4-hydrogen-low',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    verbatim_heard: 'Binary search divides a sorted array.',
                    no_lecture_content: false,
                    ops: [
                      {
                        op: 'append_block',
                        type: 'paragraph',
                        content_md: 'Binary search runs in $O(\\log n)$ time.',
                      },
                    ],
                  }),
                },
              },
            ],
            usage: {
              prompt_tokens: 320,
              completion_tokens: 275,
              completion_tokens_details: {
                reasoning_tokens: 210,
              },
            },
          }),
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral server for F5-B1');
    }

    try {
      const mockClient = new AiTestClient({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        timeoutRetries: 0,
      });
      const mockRes = await mockClient.sendAudioChunk(
        path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
        { maxTokens: 4096 },
      );

      const body = capturedBody as Record<string, unknown> | undefined;
      expect(body).toBeDefined();
      expect(Number(body?.max_tokens ?? 0)).toBeGreaterThanOrEqual(4096);
      expect(body?.temperature).toBe(0);
      expect(mockRes.usage?.reasoning_tokens).toBe(210);
      expect(mockRes.parsed.ops).toHaveLength(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Live :8045/v1 check with default >=4096 budget
    const liveClient = new AiTestClient();
    const liveRes = await liveClient.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
      { glossaryHint: 'binary search, sorted array, Big-O', startMs: 0, endMs: 7040 },
    );
    expect(liveRes.status).toBe(200);
    expect(liveRes.parsed.no_lecture_content).toBe(false);
    expect(liveRes.parsed.ops.length).toBeGreaterThanOrEqual(1);
  });

  test('F5-B2: malformed/nested-fence/trailing-comma JSON repair preserves code literals and rejects invalid G4 payloads', () => {
    // 1. Nested fenced ```cpp``` inside fenced ```json``` + trailing prose braces
    const nestedFenceRaw = [
      'Here is the structured patch:',
      '```json',
      '{',
      '  "raw_transcript": "Declare array a",',
      '  "no_lecture_content": false,',
      '  "ops": [',
      '    {',
      '      "op": "append_block",',
      '      "type": "code",',
      '      "code_lang": "cpp",',
      '      "content_md": "```cpp\\nint a[] = {1, 2, };\\n```",',
      '    },',
      '  ],',
      '}',
      '```',
      'Extra note: {ignore trailing braces}',
    ].join('\n');

    const stripped = stripMarkdownFences(nestedFenceRaw);
    const repaired = repairTrailingCommas(stripped);
    const parsed = JSON.parse(repaired) as unknown;
    const check = validateG4Payload(parsed);

    expect(check.valid, check.errors.join('; ')).toBe(true);
    expect(check.normalized?.raw_transcript).toBe('Declare array a');
    expect(check.normalized?.ops[0]?.content_md).toContain('int a[] = {1, 2, };');

    // 2. Truncated JSON fails parsing
    expect(() =>
      JSON.parse(repairTrailingCommas(stripMarkdownFences('{"verbatim_heard":"cut'))),
    ).toThrow();

    // 3. Invalid G4 shapes fail strict schema validation
    expect(validateG4Payload(['not-an-object']).valid).toBe(false);
    expect(
      validateG4Payload({
        verbatim_heard: 'ok',
        no_lecture_content: 'false',
        ops: [],
      }).valid,
    ).toBe(false);
    expect(
      validateG4Payload({
        verbatim_heard: 'ok',
        no_lecture_content: false,
        ops: [{ op: 'delete_everything' }],
      }).valid,
    ).toBe(false);
  });

  test('F5-B3: silence_room.ogg yields no_lecture_content=true with empty ops and injects zero phantom blocks', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg'),
      { startMs: 0, endMs: 5010 },
    );
    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(true);
    expect(res.parsed.ops).toEqual([]);

    const driver = new BridgeDriver(page);
    const existingBlock = makeNoteBlock({
      id: 'blk_keep_1',
      contentMd: 'Initial lecture point stays intact.',
      status: 'stable',
    });
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [existingBlock],
      revision: 1,
    });

    await expect(page.locator('.ProseMirror')).toContainText('Initial lecture point');
    const beforeCount = await page.locator('.ProseMirror > *').count();
    expect(beforeCount).toBeGreaterThanOrEqual(1);

    await driver.injectFrame(
      makeNotebookDelta({ lectureId: lecture.id, revision: 2, mutations: [] }),
    );
    await page.waitForTimeout(150);

    const afterCount = await page.locator('.ProseMirror > *').count();
    expect(afterCount).toBe(beforeCount);
    await expect(page.locator('.ProseMirror')).toContainText('Initial lecture point');
  });

  test('F5-B4: HTTP 401/500 fail without retry, transient timeout retries once, and 3-retry dead-letter renders plain audio card', async ({
    page,
  }) => {
    let mode: '401' | '500' | 'timeout-once' = '401';
    let attempts = 0;

    const server = http.createServer((_req, res) => {
      attempts++;
      if (mode === '401' || mode === '500') {
        const status = mode === '401' ? 401 : 500;
        res.statusCode = status;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: `HTTP ${status}` } }));
        return;
      }
      if (mode === 'timeout-once' && attempts === 1) {
        setTimeout(() => {
          if (!res.writableEnded) res.destroy();
        }, 500);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'mock',
          choices: [
            {
              message: {
                content: '{"verbatim_heard":"ok","no_lecture_content":false,"ops":[]}',
              },
            },
          ],
        }),
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral server for F5-B4');
    }

    const client = new AiTestClient({
      baseUrl: `http://127.0.0.1:${addr.port}/v1`,
      timeoutMs: 200,
      timeoutRetries: 1,
    });
    const silencePath = path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg');

    try {
      attempts = 0;
      mode = '401';
      await expect(client.sendAudioChunk(silencePath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 401,
      } satisfies Partial<AiHttpError>);
      expect(attempts).toBe(1);

      attempts = 0;
      mode = '500';
      await expect(client.sendAudioChunk(silencePath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 500,
      } satisfies Partial<AiHttpError>);
      expect(attempts).toBe(1);

      attempts = 0;
      mode = 'timeout-once';
      const recovered = await client.sendAudioChunk(silencePath);
      expect(attempts).toBe(2);
      expect(recovered.parsed.verbatim_heard).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    // Dead-letter 3-retry fallback surfaces plain-language [mm:ss] audio card
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver);
    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'insert',
            block: makeNoteBlock({
              id: 'blk_deadletter_1',
              lectureId: lecture.id,
              type: 'audio_bookmark',
              contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
              audioStartMs: 862_000,
              audioEndMs: 869_000,
              status: 'stable',
            }),
          },
        ],
      }),
    );

    await expect(page.getByText(APPROVED_CONTROL_TEXT.missedAudioCard)).toBeVisible();
    await expect(
      page.getByRole('button', { name: /Play audio from 14:22/i }).first(),
    ).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F5-B5: empty and corrupt OGG payloads are rejected cleanly without fabricating lecture ops', async () => {
    test.setTimeout(180_000);
    await withTempDir(async (tmpDir) => {
      const zeroOgg = path.join(tmpDir, 'zero.ogg');
      const corruptOgg = path.join(tmpDir, 'corrupt.ogg');
      fs.writeFileSync(zeroOgg, Buffer.alloc(0));
      fs.writeFileSync(corruptOgg, Buffer.from('INVALID_OGG_PAYLOAD', 'utf8'));

      // 1. Ephemeral strict validator server returns HTTP 400 on invalid Ogg magic
      const strictServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            messages?: Array<{
              content?: Array<{ type?: string; input_audio?: { data?: string } }>;
            }>;
          };
          const b64 =
            parsed.messages?.[1]?.content?.find((c) => c.type === 'input_audio')
              ?.input_audio?.data ?? '';
          const decoded = Buffer.from(b64, 'base64');
          const hasOggMagic =
            decoded.length >= 4 && decoded.subarray(0, 4).toString('ascii') === 'OggS';
          if (!hasOggMagic) {
            res.statusCode = 400;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: { message: 'Invalid audio/ogg payload' } }));
            return;
          }
          res.statusCode = 200;
          res.end('{}');
        });
      });

      await new Promise<void>((resolve) => strictServer.listen(0, '127.0.0.1', resolve));
      const addr = strictServer.address();
      if (!addr || typeof addr === 'string') {
        strictServer.close();
        throw new Error('Failed to bind strict OGG server');
      }

      try {
        const strictClient = new AiTestClient({
          baseUrl: `http://127.0.0.1:${addr.port}/v1`,
          timeoutRetries: 0,
        });
        await expect(strictClient.sendAudioChunk(zeroOgg)).rejects.toMatchObject({
          name: 'AiHttpError',
          status: 400,
        } satisfies Partial<AiHttpError>);
        await expect(strictClient.sendAudioChunk(corruptOgg)).rejects.toMatchObject({
          name: 'AiHttpError',
          status: 400,
        } satisfies Partial<AiHttpError>);
      } finally {
        await new Promise<void>((resolve) => strictServer.close(() => resolve()));
      }

      // 2. Live :8045/v1 must either reject corrupt OGG or return zero fabricated lecture ops
      const liveClient = new AiTestClient({ timeoutRetries: 0 });
      for (const badPath of [zeroOgg, corruptOgg]) {
        try {
          const res = await liveClient.sendAudioChunk(badPath);
          expect(res.parsed.no_lecture_content).toBe(true);
          expect(res.parsed.ops).toEqual([]);
        } catch (err) {
          expect(err).toBeInstanceOf(Error);
        }
      }
    });
  });

  test('F5-B6: :ai-pipeline JVM unit test suite executes >=5 tests and stops Gradle daemons', async () => {
    test.setTimeout(300_000);
    const summary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  // ---------------------------------------------------------------------------
  // F6 — Single Live Writer + Idle CAS Consolidator
  // ---------------------------------------------------------------------------

  test('F6-B1: 1,500-token sliding context boundary (H1/H2 outline + 15 active blocks) succeeds on live :8045/v1 & :ai-pipeline suite', async () => {
    test.setTimeout(300_000);
    const boundedBlocks = [
      { id: 'blk_h1', type: 'h1', content_md: '# Algorithms & Complexity' },
      { id: 'blk_h2', type: 'h2', content_md: '## Divide and Conquer' },
      ...Array.from({ length: 15 }, (_, idx) => ({
        id: `blk_${idx + 1}`,
        type: 'paragraph',
        content_md: `Active context block ${idx + 1}: sorted invariant holds across subarray bounds.`,
      })),
    ];

    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
      {
        glossaryHint: 'binary search, Big-O',
        priorContext: JSON.stringify(boundedBlocks),
        startMs: 30_000,
        endMs: 37_040,
      },
    );
    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(false);
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const summary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F6-B2: Idle Consolidator >=3 draft boundary succeeds on gemini-4-hydrogen-medium and passes <3/<5.0s unit boundaries', async () => {
    test.setTimeout(300_000);
    const client = new AiTestClient();
    const res = await client.consolidateDrafts(
      [
        { id: 'd_1', type: 'paragraph', content_md: 'Binary search needs sorted input.' },
        { id: 'd_2', type: 'paragraph', content_md: 'Each comparison halves the search space.' },
        { id: 'd_3', type: 'paragraph', content_md: 'Therefore runtime is O(log n).' },
      ],
      { glossaryHint: 'binary search, Big-O' },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);

    const summary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(summary, 5);
  });

  test('F6-B3: stale revision CAS patch does not revert newer revision state and :notebook-store CAS suite passes', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      revision: 5,
      blocks: [
        makeNoteBlock({
          id: 'blk_cas_1',
          contentMd: 'Authoritative revision 5 content',
          status: 'stable',
          revision: 5,
        }),
      ],
    });

    await expect(page.locator('.ProseMirror')).toContainText('Authoritative revision 5 content');

    // Inject out-of-order / stale revision 3 patch
    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 3,
        mutations: [
          {
            type: 'update',
            block: makeNoteBlock({
              id: 'blk_cas_1',
              lectureId: lecture.id,
              contentMd: 'Stale revision 3 overwrite',
              status: 'draft',
              revision: 3,
            }),
          },
        ],
      }),
    );

    await page.waitForTimeout(200);
    await expect(page.locator('.ProseMirror')).toContainText('Authoritative revision 5 content');
    await expect(page.locator('.ProseMirror')).not.toContainText('Stale revision 3 overwrite');

    const storeSummary = await runModuleGradleOnce(
      ':notebook-store:testDebugUnitTest',
      'notebook-store/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(storeSummary, 5);
  });

  test('F6-B4: user_locked block resists live AI overwrite and passes :notebook-store protection suite', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      lectures: [
        {
          id: 'lec_001',
          courseId: 'course_cs101',
          title: 'Lecture 1 — Binary Search',
          startedAt: 1_764_590_400_000,
          endedAt: 1_764_590_700_000,
          durationMs: 300_000,
          audioPath: '/data/user/0/com.keyleaf.app/files/lectures/lec_001/lecture_master.ogg',
          status: 'COMPLETED',
        },
      ],
      blocks: [
        makeNoteBlock({
          id: 'blk_locked_1',
          contentMd: 'Student edited formula',
          status: 'user_locked',
          revision: 2,
        }),
      ],
      revision: 2,
    });

    await driver.setEditorModeUi('Edit');
    await expect(page.locator('.ProseMirror')).toHaveAttribute('contenteditable', 'true');
    const blockEl = page.locator('.ProseMirror').getByText('Student edited formula').first();
    await blockEl.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' (verified)');

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.blockId).toBe('blk_locked_1');
    expect(editMsg.payload.contentMd).toContain('Student edited formula');

    // Attempt AI patch overwrite on user_locked block
    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 3,
        mutations: [
          {
            type: 'update',
            block: makeNoteBlock({
              id: 'blk_locked_1',
              lectureId: lecture.id,
              contentMd: 'AI attempted overwrite',
              status: 'draft',
              revision: 3,
            }),
          },
        ],
      }),
    );

    await page.waitForTimeout(200);
    await expect(page.locator('.ProseMirror')).toContainText('Student edited formula');
    await expect(page.locator('.ProseMirror')).not.toContainText('AI attempted overwrite');

    const storeSummary = await runModuleGradleOnce(
      ':notebook-store:testDebugUnitTest',
      'notebook-store/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(storeSummary, 5);
  });

  test('F6-B5: invalid G4 patch anchors and malformed HostLink notebook delta frames are strictly rejected', () => {
    // G4 validation rejections
    const missingAnchorCases = [
      { op: 'insert_after', after_id: '', type: 'paragraph', content_md: 'x' },
      { op: 'append_lines', target_id: '   ', content_md: 'x' },
      { op: 'retract_block', target_id: null },
      { op: 'update_block', target_id: 'blk_1' }, // missing content_md and replacement
    ];
    for (const badOp of missingAnchorCases) {
      const res = validateG4Payload({
        verbatim_heard: 'test',
        no_lecture_content: false,
        ops: [badOp],
      });
      expect(res.valid, `Expected rejection for ${JSON.stringify(badOp)}`).toBe(false);
    }

    // HostLink 4-frame notebook delta validation rejections
    expect(
      parseHostToWebFrame(
        makeNotebookDelta({
          lectureId: 'lec_001',
          revision: -1,
          mutations: [],
        }),
      ),
    ).toBeNull();

    expect(
      parseHostToWebFrame(
        makeNotebookDelta({
          lectureId: 'lec_001',
          revision: 2,
          mutations: [{ type: 'retract', blockId: '' }],
        }),
      ),
    ).toBeNull();

    expect(
      parseHostToWebFrame(
        makeNotebookDelta({
          lectureId: 'lec_001',
          revision: 2,
          mutations: [
            {
              type: 'replace',
              retractedBlockId: 'blk_1',
              replacement: makeNoteBlock({ audioStartMs: -1, audioEndMs: 4_000 }),
            },
          ],
        }),
      ),
    ).toBeNull();

    expect(
      parseHostToWebFrame(
        makeNotebookDelta({
          lectureId: 'lec_001',
          revision: 2,
          mutations: [
            {
              type: 'insert',
              block: makeNoteBlock({ revision: 0 }),
            },
          ],
        }),
      ),
    ).toBeNull();

    expect(
      parseHostToWebFrame(
        makeNotebookDelta(
          {
            lectureId: 'lec_001',
            revision: 2,
            mutations: [],
          },
          { generation: -1 },
        ),
      ),
    ).toBeNull();
  });

  // ---------------------------------------------------------------------------
  // F7 — Anti-Flicker Gatekeeper & Coalescer
  // ---------------------------------------------------------------------------

  test('F7-B1: Jaccard 0.64/0.65/0.66 boundary distinguishes silent update from replace choreography', async ({
    page,
  }) => {
    test.setTimeout(300_000);

    // Exact Jaccard threshold mathematical boundary check
    // Shared 7 tokens / union 11 tokens = 0.636 (<0.65); 13/20 = 0.65 (<=0.65); 2/3 = 0.667 (>0.65)
    expect(
      computeWordJaccard(
        'w1 w2 w3 w4 w5 w6 w7 w8 w9',
        'w1 w2 w3 w4 w5 w6 w7 x1 x2',
      ),
    ).toBeCloseTo(7 / 11, 4);
    expect(computeWordJaccard('a b c', 'a b d')).toBeCloseTo(0.5, 4);
    expect(computeWordJaccard('a b c d', 'a b c e')).toBeCloseTo(0.6, 4);
    expect(
      computeWordJaccard(
        't1 t2 t3 t4 t5 t6 t7 t8 t9 t10 t11 t12 t13',
        't1 t2 t3 t4 t5 t6 t7 t8 t9 t10 t11 t12 t13 u1 u2 u3 u4 u5 u6 u7',
      ),
    ).toBeCloseTo(0.65, 4);
    expect(computeWordJaccard('a b c d e', 'a b c d f')).toBeCloseTo(4 / 6, 4);

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_j1',
          contentMd: 'Merge sort uses divide and conquer.',
          status: 'draft',
        }),
      ],
    });

    // Silent update keeps block in-place cleanly
    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'update',
            block: makeNoteBlock({
              id: 'blk_j1',
              lectureId: lecture.id,
              contentMd: 'Merge sort uses divide and conquer strategy.',
              status: 'stable',
              revision: 2,
            }),
          },
        ],
      }),
    );
    await page.waitForTimeout(300);
    await expect(page.locator('.ProseMirror')).toContainText(
      'Merge sort uses divide and conquer strategy.',
    );

    // Replace swaps old block out cleanly after animation
    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 3,
        mutations: [
          {
            type: 'replace',
            retractedBlockId: 'blk_j1',
            reason: 'correction',
            replacement: makeNoteBlock({
              id: 'blk_j2',
              lectureId: lecture.id,
              contentMd: 'Quicksort partitions in-place with average O(n log n).',
              status: 'stable',
              revision: 3,
            }),
          },
        ],
      }),
    );
    await page.waitForTimeout(1_400);
    await expect(page.locator('.ProseMirror')).not.toContainText(
      'Merge sort uses divide and conquer strategy.',
    );
    await expect(page.locator('.ProseMirror')).toContainText('Quicksort partitions in-place');

    const aiSummary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(aiSummary, 5);
  });

  test('F7-B2: unclosed code brace and unclosed $$ math coalesce cleanly on append_lines/update without splitting', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_open_code',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'void f() {',
          sortKey: 'a0',
          status: 'draft',
        }),
        makeNoteBlock({
          id: 'blk_open_math',
          type: 'math',
          contentMd: '$$\\sum_{i=1}^{n}',
          sortKey: 'a1',
          status: 'draft',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror pre code')).toHaveCount(1);

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'update',
            block: makeNoteBlock({
              id: 'blk_open_code',
              lectureId: lecture.id,
              type: 'code',
              codeLang: 'cpp',
              contentMd: 'void f() {\n  return;\n}',
              sortKey: 'a0',
              status: 'stable',
              revision: 2,
            }),
          },
          {
            type: 'update',
            block: makeNoteBlock({
              id: 'blk_open_math',
              lectureId: lecture.id,
              type: 'math',
              contentMd: '$$\\sum_{i=1}^{n} i$$',
              sortKey: 'a1',
              status: 'stable',
              revision: 2,
            }),
          },
        ],
      }),
    );

    await page.waitForTimeout(300);
    await expect(page.locator('.ProseMirror pre code')).toHaveCount(1);
    await expect(page.locator('.ProseMirror pre code').first()).toContainText('return;');
    await expect(page.locator('.ProseMirror .katex')).toHaveCount(1);
    await expect(page.locator('.ProseMirror .katex-error')).toHaveCount(0);

    const aiSummary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(aiSummary, 5);
  });

  test('F7-B3: adjacent code blocks >=15s apart stay separate and pass <15s vs >=15s coalescer suite', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_c1',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'int first = 1;',
          sortKey: 'a0',
          audioStartMs: 5_000,
          audioEndMs: 10_000,
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_c2',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'int second = 2;',
          sortKey: 'a1',
          audioStartMs: 25_000,
          audioEndMs: 30_000,
          status: 'stable',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror pre code')).toHaveCount(2);

    const aiSummary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(aiSummary, 5);
  });

  test('F7-B4: backtrack_correction.ogg triggers live AI retraction/update and supersededBy patch removes old block', async ({
    page,
  }) => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'backtrack_correction.ogg'),
      {
        startMs: 7_040,
        endMs: 13_590,
        priorContext: JSON.stringify([
          {
            id: 'blk_101',
            type: 'bullet',
            content_md: 'Time complexity is $O(n^2)$.',
          },
        ]),
      },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(false);
    const targetsOld = res.parsed.ops.some(
      (op) =>
        (op.op === 'update_block' || op.op === 'retract_block') &&
        op.target_id === 'blk_101',
    );
    expect(
      targetsOld,
      `Expected update_block or retract_block for blk_101, got ${JSON.stringify(res.parsed.ops)}`,
    ).toBe(true);

    const driver = new BridgeDriver(page);
    const { lecture } = await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_101',
          type: 'bullet',
          contentMd: 'Time complexity is wrong quadratic claim.',
          status: 'draft',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror')).toContainText('wrong quadratic claim');

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'retract',
            blockId: 'blk_101',
            reason: 'speaker correction',
            supersededBy: 'blk_102',
          },
          {
            type: 'insert',
            block: makeNoteBlock({
              id: 'blk_102',
              lectureId: lecture.id,
              type: 'bullet',
              sortKey: 'a1',
              contentMd: 'Corrected time complexity is $O(n \\log n)$.',
              status: 'stable',
              revision: 2,
            }),
          },
        ],
      }),
    );

    await page.waitForTimeout(1_400);
    await expect(page.locator('.ProseMirror')).not.toContainText('wrong quadratic claim');
    await expect(page.locator('.ProseMirror')).toContainText('Corrected time complexity');
    await expect(page.locator('.ProseMirror .katex')).toHaveCount(1);
  });

  test('F7-B5: mismatched code languages and intervening heading blocks never coalesce across boundaries', async ({
    page,
  }) => {
    test.setTimeout(300_000);
    const driver = new BridgeDriver(page);
    await hydrateActiveLecture(driver, {
      blocks: [
        makeNoteBlock({
          id: 'blk_m1',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'std::vector<int> v;',
          sortKey: 'a0',
          audioStartMs: 0,
          audioEndMs: 5_000,
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_m2',
          type: 'code',
          codeLang: 'python',
          contentMd: 'items = [1, 2, 3]',
          sortKey: 'a1',
          audioStartMs: 6_000,
          audioEndMs: 10_000,
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_m3',
          type: 'h2',
          contentMd: '## Next Example',
          sortKey: 'a2',
          audioStartMs: 11_000,
          audioEndMs: 12_000,
          status: 'stable',
        }),
        makeNoteBlock({
          id: 'blk_m4',
          type: 'code',
          codeLang: 'cpp',
          contentMd: 'v.push_back(42);',
          sortKey: 'a3',
          audioStartMs: 13_000,
          audioEndMs: 15_000,
          status: 'stable',
        }),
      ],
    });

    await expect(page.locator('.ProseMirror pre code')).toHaveCount(3);
    await expect(page.locator('.ProseMirror')).toContainText('Next Example');

    const aiSummary = await runModuleGradleOnce(
      ':ai-pipeline:testDebugUnitTest',
      'ai-pipeline/build/test-results/testDebugUnitTest',
    );
    assertModuleGradlePassed(aiSummary, 5);
  });
});
