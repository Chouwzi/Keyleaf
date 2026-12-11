import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import {
  makeCaptureReset,
  makeCourse,
  makeEndpointHealthResult,
  makeIntentReplyError,
  makeIntentReplyOk,
  makeLecture,
  makeNoteBlock,
  makeNotebookDelta,
  makeNotebookReset,
  makeVaultReset,
} from '../fixtures/bridge/sample-envelopes';
import { APPROVED_CONTROL_TEXT } from '../fixtures/lexicon/ux-rules';
import {
  AiHttpError,
  AiTestClient,
  repairTrailingCommas,
  stripMarkdownFences,
  validateG4Payload,
} from '../helpers/ai-client';
import {
  runGradleTask,
  verifyBridgeSchemaParity,
  type GradleRunResult,
} from '../helpers/android-runner';
import { BridgeDriver } from '../helpers/bridge-driver';
import { E2E_ROOT, readE2eConfig } from '../helpers/env';
import {
  assertCustomControlsOnly,
  assertPageZeroEmojis,
  assertPageZeroJargon,
  assertZeroLayoutAnimations,
} from '../helpers/ui-audit';

const AUDIO_FIXTURES_DIR = path.join(E2E_ROOT, 'fixtures', 'audio');
const GRADLE_LOCK_PATH = path.join(os.tmpdir(), 'keyleaf-gradle-e2e.lock');

interface JunitSummary {
  xmlFiles: number;
  totalTests: number;
  failures: number;
  errors: number;
  skipped: number;
}

async function withGradleCrossProcessLock<T>(fn: () => Promise<T>): Promise<T> {
  const staleThresholdMs = 5 * 60_000;
  const maxWaitMs = 6 * 60_000;
  const deadline = Date.now() + maxWaitMs;
  let fd: number | null = null;

  while (fd === null) {
    try {
      fd = fs.openSync(GRADLE_LOCK_PATH, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}`, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(GRADLE_LOCK_PATH);
        if (Date.now() - stat.mtimeMs > staleThresholdMs) {
          fs.unlinkSync(GRADLE_LOCK_PATH);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for Gradle lockfile: ${GRADLE_LOCK_PATH}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close errors
    }
    try {
      fs.unlinkSync(GRADLE_LOCK_PATH);
    } catch {
      // ignore unlink errors
    }
  }
}

function readJunitSummary(moduleDir: string): JunitSummary {
  const candidates = [
    path.join(moduleDir, 'build', 'test-results', 'testDebugUnitTest'),
    path.join(moduleDir, 'build', 'test-results', 'test'),
  ];
  const resultsDir = candidates.find((dir) => fs.existsSync(dir));
  if (!resultsDir) {
    return { xmlFiles: 0, totalTests: 0, failures: 0, errors: 0, skipped: 0 };
  }

  const files = fs
    .readdirSync(resultsDir)
    .filter((name) => name.startsWith('TEST-') && name.endsWith('.xml'));

  let totalTests = 0;
  let failures = 0;
  let errors = 0;
  let skipped = 0;

  for (const file of files) {
    const xml = fs.readFileSync(path.join(resultsDir, file), 'utf8');
    const suiteMatch = xml.match(/<testsuite\b([^>]*)>/);
    const attrs = suiteMatch?.[1] ?? '';
    const readAttr = (name: string): number => {
      const m = attrs.match(new RegExp(`\\b${name}="(\\d+)"`));
      return m?.[1] ? Number.parseInt(m[1], 10) : 0;
    };
    totalTests += readAttr('tests');
    failures += readAttr('failures');
    errors += readAttr('errors');
    skipped += readAttr('skipped');
  }

  return { xmlFiles: files.length, totalTests, failures, errors, skipped };
}

let aiPipelineTestsPromise: Promise<{ gradle: GradleRunResult; junit: JunitSummary }> | null = null;
function runAiPipelineTestsOnce(): Promise<{ gradle: GradleRunResult; junit: JunitSummary }> {
  if (!aiPipelineTestsPromise) {
    aiPipelineTestsPromise = withGradleCrossProcessLock(async () => {
      const cfg = readE2eConfig();
      const gradle = await runGradleTask(':ai-pipeline:test', {
        androidRoot: cfg.androidRoot,
      });
      const junit = readJunitSummary(path.join(cfg.androidRoot, 'ai-pipeline'));
      return { gradle, junit };
    });
  }
  return aiPipelineTestsPromise;
}

test.describe('Tier 1 — F5..F7 OpenAI Audio Client, Live Writer + Consolidator & Anti-Flicker', () => {
  // ── F5: OpenAI-Compatible input_audio Client (5 tests) ─────────────────────

  test('F5: live :8045 input_audio OGG with max_tokens=4096 transcribes binary_search_clean.ogg into valid G4 ops', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
      {
        glossaryHint: 'binary search, Big-O, sorted array',
        startMs: 0,
        endMs: 7040,
        maxTokens: 4096,
      },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(false);
    const transcript = (res.parsed.verbatim_heard ?? res.parsed.raw_transcript ?? '').toLowerCase();
    expect(transcript).toContain('binary search');
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    expect(validateG4Payload(res.parsed).valid).toBe(true);
  });

  test('F5: live :8045 input_audio OGG handles bilingual Vietnamese/English lecture vi_en_lecture.ogg', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'vi_en_lecture.ogg'),
      {
        glossaryHint: 'Binary Search, cây nhị phân, O(log n)',
        startMs: 0,
        endMs: 6410,
      },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(false);
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    const transcript = (res.parsed.verbatim_heard ?? res.parsed.raw_transcript ?? '').toLowerCase();
    expect(
      transcript.includes('binary search') || transcript.includes('cây nhị phân'),
      `Expected bilingual transcript to mention binary search or cây nhị phân, got: "${transcript}"`,
    ).toBe(true);
  });

  test('F5: AI HTTP client sends Authorization + max_tokens >= 4096, repairs fenced/comma JSON safely, and handles 401/500/timeout', async () => {
    let mode: 'ok' | 'fenced-comma-alias' | '401' | '500' | 'timeout-then-ok' = 'ok';
    let attemptCount = 0;
    let lastAuthHeader = '';
    interface CapturedAiRequestBody {
      max_tokens?: number;
      messages?: Array<{ content?: unknown }>;
    }
    let lastBody: CapturedAiRequestBody | null = null;

    const server = http.createServer((req, res) => {
      attemptCount++;
      lastAuthHeader = String(req.headers.authorization ?? '');
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (rawBody) {
          lastBody = JSON.parse(rawBody) as CapturedAiRequestBody;
        }

        if (mode === '401' || mode === '500') {
          const status = mode === '401' ? 401 : 500;
          res.statusCode = status;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ error: { message: `Simulated ${status}` } }));
          return;
        }

        if (mode === 'timeout-then-ok' && attemptCount === 1) {
          setTimeout(() => {
            if (!res.writableEnded) res.destroy();
          }, 500);
          return;
        }

        const content =
          mode === 'fenced-comma-alias'
            ? 'Response:\n```json\n{"raw_transcript":"int a[] = {1, 2, };","no_lecture_content":false,"ops":[{"op":"append_block","type":"code","code_lang":"cpp","content_md":"int b[] = {3, 4, };",},]}\n```\nTrailing {ignored}'
            : '{"verbatim_heard":"ok","no_lecture_content":false,"ops":[{"op":"append_block","type":"paragraph","content_md":"Recovered note."}]}';

        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            model: 'mock-live-model',
            choices: [{ message: { content } }],
          }),
        );
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });

    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to bind ephemeral HTTP test server');
    }

    const client = new AiTestClient({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      apiKey: 'sk-ephemeral',
      timeoutMs: 250,
      timeoutRetries: 1,
    });
    const oggPath = path.join(AUDIO_FIXTURES_DIR, 'silence_room.ogg');

    try {
      mode = 'fenced-comma-alias';
      attemptCount = 0;
      const fenced = await client.sendAudioChunk(oggPath, { maxTokens: 4096 });
      const capturedBody = lastBody as CapturedAiRequestBody | null;
      expect(lastAuthHeader).toBe('Bearer sk-ephemeral');
      expect(capturedBody?.max_tokens).toBeGreaterThanOrEqual(4096);
      const userParts = capturedBody?.messages?.[1]?.content as Array<{
        type?: string;
        input_audio?: { format?: string; data?: string };
      }>;
      const audioPart = userParts?.find((p) => p.type === 'input_audio');
      expect(audioPart?.input_audio?.format).toBe('ogg');
      expect((audioPart?.input_audio?.data ?? '').length).toBeGreaterThan(100);

      expect(fenced.parsed.raw_transcript).toBe('int a[] = {1, 2, };');
      expect(fenced.parsed.ops[0]?.content_md).toBe('int b[] = {3, 4, };');

      // Direct helper sanity checks
      const repaired = repairTrailingCommas('{"arr":["{1, }",],}');
      expect(JSON.parse(repaired)).toEqual({ arr: ['{1, }'] });
      expect(stripMarkdownFences('```json\n{"a":1}\n```')).toBe('{"a":1}');

      mode = '401';
      attemptCount = 0;
      await expect(client.sendAudioChunk(oggPath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 401,
      } satisfies Partial<AiHttpError>);
      expect(attemptCount).toBe(1);

      mode = '500';
      attemptCount = 0;
      await expect(client.sendAudioChunk(oggPath)).rejects.toMatchObject({
        name: 'AiHttpError',
        status: 500,
      } satisfies Partial<AiHttpError>);
      expect(attemptCount).toBe(1);

      mode = 'timeout-then-ok';
      attemptCount = 0;
      const retried = await client.sendAudioChunk(oggPath);
      expect(attemptCount).toBe(2);
      expect(retried.parsed.verbatim_heard).toBe('ok');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('F5: :ai-pipeline JVM suite passes FIFO outbox, >4-chunk Ogg coalescer, and 3-retry bookmark tests', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const appGradle = fs.readFileSync(path.join(cfg.androidRoot, 'app/build.gradle.kts'), 'utf8');
    expect(appGradle).toContain('work.runtime.ktx');
    expect(appGradle).toContain('project(":ai-pipeline")');

    const { gradle, junit } = await runAiPipelineTestsOnce();
    expect(gradle.daemonStopped).toBe(true);
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.xmlFiles).toBeGreaterThan(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(5);
    expect(junit.failures).toBe(0);
    expect(junit.errors).toBe(0);
    expect(junit.skipped).toBe(0);
  });

  test('F5: UI renders plain-language audio bookmark card and Settings Test Connection flow with zero jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [],
      }),
    ]);

    const bookmarkBlock = makeNoteBlock({
      id: 'blk_bm_01',
      lectureId: lecture.id,
      type: 'audio_bookmark',
      contentMd: APPROVED_CONTROL_TEXT.missedAudioCard,
      audioStartMs: 862_000,
      audioEndMs: 874_000,
      status: 'stable',
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 1,
        mutations: [{ type: 'insert', block: bookmarkBlock }],
      }),
    );

    const card = page.locator('.ProseMirror [data-block-id="blk_bm_01"]');
    await expect(card).toBeVisible();
    await expect(card).toContainText(APPROVED_CONTROL_TEXT.missedAudioCard);

    await driver.drainIntents();
    await driver.tapTimestampUi('14:22');
    const seek = await driver.waitForIntent('playback.seek');
    expect(seek.payload.lectureId).toBe(lecture.id);
    expect(seek.payload.positionMs).toBe(862_000);

    await driver.openSettingsUi();
    await driver.drainIntents();
    await driver.testConnectionUi();
    const testOkReq = await driver.waitForIntent('vault.testEndpoint');

    await driver.injectFrame(
      makeIntentReplyOk(
        testOkReq.intentId,
        makeEndpointHealthResult({ ok: true, latencyMs: 2100, model: 'gemini-4-hydrogen-low' }),
      ),
    );
    await expect(page.getByText(/Connected/i).first()).toBeVisible();

    await driver.drainIntents();
    await driver.testConnectionUi();
    const testFailReq = await driver.waitForIntent('vault.testEndpoint');

    await driver.injectFrame(
      makeIntentReplyError(
        testFailReq.intentId,
        'NETWORK_ERROR',
        'Could not reach server. Check the address or Wi-Fi.',
      ),
    );
    await expect(
      page.getByText(/Could not reach server\. Check the address or Wi-Fi\./i).first(),
    ).toBeVisible();

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  // ── F6: Single Live Writer + Idle CAS Consolidator (5 tests) ───────────────

  test('F6: live :8045 consolidator model (gemini-4-hydrogen-medium) consolidates >= 3 draft blocks into valid G4 ops', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.consolidateDrafts(
      [
        { id: 'd1', type: 'paragraph', content_md: 'Binary search works on sorted arrays.' },
        { id: 'd2', type: 'paragraph', content_md: 'Each step compares the middle element.' },
        { id: 'd3', type: 'paragraph', content_md: 'The runtime complexity is $O(\\log n)$.' },
      ],
      { glossaryHint: 'binary search, Big-O' },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    expect(validateG4Payload(res.parsed).valid).toBe(true);
  });

  test('F6: live :8045 single live writer respects priorContext outline and emits valid G4 ops', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'binary_search_clean.ogg'),
      {
        startMs: 5000,
        endMs: 12040,
        glossaryHint: 'binary search, Big-O',
        priorContext: JSON.stringify([
          { id: 'blk_h1', type: 'h1', content_md: 'Searching Algorithms' },
          { id: 'blk_h2', type: 'h2', content_md: 'Divide and Conquer' },
        ]),
      },
    );

    expect(res.status).toBe(200);
    expect(res.parsed.no_lecture_content).toBe(false);
    expect(res.parsed.ops.length).toBeGreaterThanOrEqual(1);
    expect(validateG4Payload(res.parsed).valid).toBe(true);
  });

  test('F6: :ai-pipeline passes Live Writer & Idle CAS Consolidator tests and :core-model CAS contracts match TS wire schema', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const parity = await verifyBridgeSchemaParity({
      androidRoot: cfg.androidRoot,
      webCanvasRoot: cfg.appRoot,
    });
    expect(parity.ok, JSON.stringify(parity.mismatches, null, 2)).toBe(true);
    expect(parity.checkedCounts.blockStatuses).toBe(4);
    expect(parity.checkedCounts.sanitizedMutations).toBe(5);
    expect(parity.checkedCounts.blockDeltaVariants).toBe(4);

    const { gradle, junit } = await runAiPipelineTestsOnce();
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(5);
    expect(junit.failures).toBe(0);
  });

  test('F6: UI executes notebook delta consolidation replace cleanly without leaving retracted draft ghosts', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const d1 = makeNoteBlock({
      id: 'd1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Draft fragment one about sorted arrays.',
      status: 'draft',
    });
    const d2 = makeNoteBlock({
      id: 'd2',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Draft fragment two about midpoint check.',
      status: 'draft',
    });
    const d3 = makeNoteBlock({
      id: 'd3',
      lectureId: lecture.id,
      sortKey: 'a2',
      contentMd: 'Draft fragment three about logarithmic steps.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [d1, d2, d3],
        revision: 1,
      }),
    ]);

    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Draft fragment one');

    const consolidated = makeNoteBlock({
      id: 'blk_consolidated',
      lectureId: lecture.id,
      sortKey: 'a0',
      type: 'h2',
      contentMd: 'Binary Search Overview',
      status: 'stable',
      revision: 2,
    });

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          { type: 'replace', retractedBlockId: 'd1', replacement: consolidated },
          { type: 'retract', blockId: 'd2', supersededBy: 'blk_consolidated' },
          { type: 'retract', blockId: 'd3', supersededBy: 'blk_consolidated' },
        ],
      }),
    );

    await expect(editor).toContainText('Binary Search Overview');
    await expect(editor).not.toContainText('Draft fragment one', { timeout: 5_000 });
    await expect(editor).not.toContainText('Draft fragment two', { timeout: 5_000 });
    await expect(editor).not.toContainText('Draft fragment three', { timeout: 5_000 });

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });

  test('F6: UI post-stop pending-notes draining state hides CAS, Consolidator, Draft, and Outbox jargon', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 60_000 });
    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({
        lectureId: lecture.id,
        captureState: 'IDLE',
        pendingChunks: 2,
        isSilenced: false,
      }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [makeNoteBlock({ lectureId: lecture.id, status: 'stable' })],
      }),
    ]);

    await expect(page.getByText(/Finishing notes|Syncing|2 left|waiting/i).first()).toBeVisible();
    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
    await assertCustomControlsOnly(page);
  });

  // ── F7: Anti-Flicker Gatekeeper & Coalescer (5 tests) ──────────────────────

  test('F7: live :8045 backtrack_correction.ogg with prior block emits update_block or retract_block targeting blk_101', async () => {
    test.setTimeout(180_000);
    const client = new AiTestClient();
    const res = await client.sendAudioChunk(
      path.join(AUDIO_FIXTURES_DIR, 'backtrack_correction.ogg'),
      {
        startMs: 7040,
        endMs: 13590,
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
    const corrected = res.parsed.ops.some(
      (op) =>
        (op.op === 'update_block' || op.op === 'retract_block') &&
        op.target_id === 'blk_101',
    );
    expect(
      corrected,
      `Expected update_block or retract_block targeting blk_101, got: ${JSON.stringify(res.parsed.ops)}`,
    ).toBe(true);
  });

  test('F7: G4 validator enforces all 5 patch op schemas and rejects malformed retract/update/insert ops', () => {
    const valid = validateG4Payload({
      verbatim_heard: 'Sorted search runs in log time.',
      no_lecture_content: false,
      ops: [
        { op: 'append_block', type: 'h2', content_md: 'Binary Search' },
        { op: 'insert_after', after_id: 'blk_1', type: 'paragraph', content_md: 'Requires sorted input.' },
        { op: 'append_lines', target_id: 'blk_2', content_md: 'Midpoint avoids overflow.' },
        { op: 'update_block', target_id: 'blk_2', type: 'callout', callout_kind: 'exam_tip', content_md: 'Use low + (high - low) / 2.' },
        {
          op: 'retract_block',
          target_id: 'blk_3',
          reason: 'speaker corrected',
          replacement: { type: 'math', content_md: 'O(\\log n)' },
        },
      ],
    });
    expect(valid.valid, valid.errors.join('; ')).toBe(true);

    expect(
      validateG4Payload({
        verbatim_heard: 'x',
        no_lecture_content: false,
        ops: [{ op: 'retract_block', reason: 'missing target' }],
      }).valid,
    ).toBe(false);

    expect(
      validateG4Payload({
        verbatim_heard: 'x',
        no_lecture_content: false,
        ops: [{ op: 'insert_after', type: 'paragraph', content_md: 'missing after_id' }],
      }).valid,
    ).toBe(false);

    expect(
      validateG4Payload({
        verbatim_heard: 'x',
        no_lecture_content: false,
        ops: [{ op: 'append_block', type: 'callout', callout_kind: 'bogus', content_md: 'bad' }],
      }).valid,
    ).toBe(false);

    expect(
      validateG4Payload({
        verbatim_heard: 'x',
        no_lecture_content: 'false',
        ops: [],
      }).valid,
    ).toBe(false);
  });

  test('F7: :ai-pipeline passes Anti-Flicker Gatekeeper (user_locked, Jaccard > 0.65 downgrade, adjacent code merge, superseded_by)', async () => {
    test.setTimeout(240_000);
    const cfg = readE2eConfig();
    const repoKt = fs.readFileSync(
      path.join(cfg.androidRoot, 'core-model/src/main/kotlin/com/keyleaf/core/port/NotebookRepository.kt'),
      'utf8',
    );
    expect(repoKt).toContain('commitLivePatchBatch');
    expect(repoKt).toContain('applyUserEdit');

    const patchModelsKt = fs.readFileSync(
      path.join(cfg.androidRoot, 'core-model/src/main/kotlin/com/keyleaf/core/model/OutboxPatchModels.kt'),
      'utf8',
    );
    expect(patchModelsKt).toContain('skippedUserLockedIds');

    const { gradle, junit } = await runAiPipelineTestsOnce();
    expect(gradle.exitCode, `${gradle.stdout}\n${gradle.stderr}`).toBe(0);
    expect(junit.totalTests).toBeGreaterThanOrEqual(5);
    expect(junit.failures).toBe(0);
  });

  test('F7: UI smoothly updates blocks in-place on update delta and collapses retracted blocks with GPU-only animations (UX-8)', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'RECORDING' });
    const b1 = makeNoteBlock({
      id: 'b1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Initial complexity estimate.',
      status: 'draft',
    });
    const b2 = makeNoteBlock({
      id: 'b2',
      lectureId: lecture.id,
      sortKey: 'a1',
      contentMd: 'Mistaken quadratic bound to retract.',
      status: 'draft',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: lecture.id, captureState: 'RECORDING' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [b1, b2],
        revision: 1,
      }),
    ]);

    const editor = page.locator('.ProseMirror');
    await expect(editor).toContainText('Initial complexity estimate.');
    await expect(editor).toContainText('Mistaken quadratic bound to retract.');

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 2,
        mutations: [
          {
            type: 'update',
            block: {
              ...b1,
              contentMd: 'Confirmed logarithmic complexity O(log n).',
              status: 'stable',
              revision: 2,
            },
          },
        ],
      }),
    );

    await expect(editor).toContainText('Confirmed logarithmic complexity O(log n).');
    await expect(editor).toContainText('Mistaken quadratic bound to retract.');

    await driver.injectFrame(
      makeNotebookDelta({
        lectureId: lecture.id,
        revision: 3,
        mutations: [{ type: 'retract', blockId: 'b2', supersededBy: 'b1' }],
      }),
    );

    await assertZeroLayoutAnimations(page);
    await expect(editor).not.toContainText('Mistaken quadratic bound to retract.', {
      timeout: 5_000,
    });
  });

  test('F7: Edit mode emits notebook.editBlock and hides user_locked/superseded/retracted jargon across UI chrome', async ({
    page,
  }) => {
    const driver = new BridgeDriver(page);
    await driver.open('/');

    const course = makeCourse();
    const lecture = makeLecture({ courseId: course.id, status: 'COMPLETED', durationMs: 50_000 });
    const b1 = makeNoteBlock({
      id: 'b1',
      lectureId: lecture.id,
      sortKey: 'a0',
      contentMd: 'Initial lecture summary line.',
      status: 'stable',
    });

    await driver.injectFrames([
      makeVaultReset(),
      makeCaptureReset({ lectureId: null, captureState: 'IDLE' }),
      makeNotebookReset({
        courses: [course],
        activeCourseId: course.id,
        lectures: [lecture],
        activeLectureId: lecture.id,
        blocks: [b1],
      }),
    ]);

    await driver.setEditorModeUi('Edit');
    await driver.drainIntents();

    const blockEl = page.locator('.ProseMirror [data-block-id="b1"]').first();
    await expect(blockEl).toBeVisible();
    await blockEl.click();
    await page.keyboard.type(' Edited by student.');
    await page.locator('header').first().click();

    const editMsg = await driver.waitForIntent('notebook.editBlock');
    expect(editMsg.payload.lectureId).toBe(lecture.id);
    expect(editMsg.payload.blockId).toBe('b1');

    await assertPageZeroJargon(page);
    await assertPageZeroEmojis(page);
  });
});
