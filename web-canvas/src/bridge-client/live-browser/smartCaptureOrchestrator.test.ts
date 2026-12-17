import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isScreenCaptureBlock,
  parseScreenCapturePayload,
  SCREEN_CAPTURE_CODE_LANG,
  serializeScreenCapturePayload,
  type ScreenCaptureAssetMeta,
  type ScreenCaptureBlockPayload,
  type SmartCaptureDiagnosticEvent,
  type SmartCaptureStatusSnapshot,
} from '../../shared/screenCapturePayload';
import { BrowserLiveHostLink } from '../browserLiveHostLink';
import { createHostRuntime } from '../hostRuntime';
import { InMemoryNotebookPersistence, NotebookStore } from '../notebookStore';
import type { AppSettings, BlockDelta, NoteBlock } from '../types';
import { LiveSessionController } from './liveSessionController';
import { PcAiClient, type PcAiClientLike, type VisualGroundingResponse } from './pcAiClient';
import {
  buildCompactRefinerPayload,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  findOpenConstructTargetId,
  LiveNoteSynthesisEngine,
  parseAiPatchJson,
  sanitizeAiOps,
} from './pcAiPipeline';
import {
  coalesceQueuedWavChunks,
  encodePcm16Wav,
  VadChunkSegmenter,
  type BrowserAudioSession,
  type BrowserAudioSessionCallbacks,
} from './pcAudioEngine';
import { createDefaultPcSettings } from './pcStorage';
import {
  appendMockLectureQaTurn,
  buildTutorRequest,
  runLiveLectureQaTurn,
} from './pcTutorChat';
import {
  defaultEncodeRegion,
  type EncodeRegionOptions,
  MAX_VISUAL_GROUNDING_FRAME_BYTES,
  SmartCaptureOrchestrator,
  type SmartCaptureAssetStore,
  type SmartCaptureGroundingRequest,
  type SmartCaptureGroundingResult,
  VLM_GROUND_1_2_MAX_HEIGHT,
  VLM_GROUND_1_2_MAX_WIDTH,
  VLM_GROUND_3_MAX_HEIGHT,
  VLM_GROUND_3_MAX_WIDTH,
  VLM_TRIAGE_MAX_HEIGHT,
  VLM_TRIAGE_MAX_WIDTH,
  VLM_ZOOM_MAX_HEIGHT,
  VLM_ZOOM_MAX_WIDTH,
} from './smartCaptureOrchestrator';
import {
  type BrowserVideoFrameSamplerOptions,
  type SampledVideoFrame,
  VisualRingBuffer,
} from './visualRingBuffer';
import {
  computeDHash64FromGray,
  computeSubRectDHash64,
  CORE_DHASH_INNER_ROI,
  hammingDistance64,
  rgbaToGray320x180,
} from './visualSensorMath';

// ---------------------------------------------------------------------------
// Synthetic RGBA Pixel & 16 kHz Harmonic PCM Audio Generators (Real Signals)
// ---------------------------------------------------------------------------

interface PixelCanvas {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

function createSlideCanvas(
  width = 320,
  height = 180,
  bg: readonly [number, number, number] = [248, 250, 252],
): PixelCanvas {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = bg[0];
    rgba[i + 1] = bg[1];
    rgba[i + 2] = bg[2];
    rgba[i + 3] = 255;
  }
  return { width, height, rgba };
}

function drawRect(
  canvas: PixelCanvas,
  x0: number,
  y0: number,
  w: number,
  h: number,
  color: readonly [number, number, number],
): void {
  const sx = Math.max(0, Math.floor(x0));
  const sy = Math.max(0, Math.floor(y0));
  const ex = Math.min(canvas.width, Math.ceil(x0 + w));
  const ey = Math.min(canvas.height, Math.ceil(y0 + h));
  for (let y = sy; y < ey; y += 1) {
    for (let x = sx; x < ex; x += 1) {
      const off = (y * canvas.width + x) * 4;
      canvas.rgba[off] = color[0];
      canvas.rgba[off + 1] = color[1];
      canvas.rgba[off + 2] = color[2];
      canvas.rgba[off + 3] = 255;
    }
  }
}

function drawTextStrokes(
  canvas: PixelCanvas,
  x0: number,
  y0: number,
  w: number,
  h: number,
  seed: number,
  ink: readonly [number, number, number] = [18, 24, 38],
  density = 1,
): void {
  let state = (seed * 2654435761) >>> 0;
  const rand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
  const lineStep = Math.max(5, Math.round(9 / Math.max(0.4, density)));
  for (let row = y0 + 2; row < y0 + h - 4; row += lineStep) {
    for (let col = x0 + 2; col < x0 + w - 4; col += 5) {
      if (rand() > 0.78 / Math.max(0.5, density)) continue;
      drawRect(canvas, col, row, 1, 5, ink);
      if (rand() > 0.35) {
        drawRect(canvas, col, row + 2, 3, 1, ink);
      }
      if (rand() > 0.5) {
        drawRect(canvas, col + 2, row, 1, 5, ink);
      }
    }
  }
}

function makeRichSlide(seed: number, extraDensity = 1): PixelCanvas {
  const c = createSlideCanvas(320, 180);
  // Distinct header/layout block per seed so dHash/pHash vary cleanly
  const headerShift = (seed * 17) % 120;
  drawRect(c, 16 + headerShift, 10, 120, 18, [30, 64, 175]);
  drawTextStrokes(c, 20, 36, 280, 124, seed, [15, 23, 42], extraDensity);
  return c;
}

function createHarmonicSpeechPcm(durationSec: number, sampleRate = 16_000): Float32Array {
  const total = Math.round(durationSec * sampleRate);
  const out = new Float32Array(total);
  for (let i = 0; i < total; i += 1) {
    const t = i / sampleRate;
    const f0 = 185 + 25 * Math.sin(2 * Math.PI * 1.4 * t);
    const env = 0.7 + 0.3 * Math.sin(2 * Math.PI * 3.2 * t);
    out[i] =
      env *
      (0.24 * Math.sin(2 * Math.PI * f0 * t) +
        0.14 * Math.sin(2 * Math.PI * 2 * f0 * t) +
        0.08 * Math.sin(2 * Math.PI * 3 * f0 * t));
  }
  return out;
}

function createSilencePcm(durationSec: number, sampleRate = 16_000): Float32Array {
  return new Float32Array(Math.round(durationSec * sampleRate));
}

function createInMemoryAssetStore(): SmartCaptureAssetStore & {
  assets: Map<string, { meta: ScreenCaptureAssetMeta; bytes: Uint8Array }>;
  deletedIds: string[];
} {
  const assets = new Map<string, { meta: ScreenCaptureAssetMeta; bytes: Uint8Array }>();
  const deletedIds: string[] = [];
  return {
    assets,
    deletedIds,
    async putScreenCaptureAsset(meta, bytes) {
      const arr = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes.slice(0));
      assets.set(meta.id, { meta: { ...meta }, bytes: arr });
    },
    async deleteScreenCaptureAssets(assetIds) {
      for (const id of assetIds) {
        deletedIds.push(id);
        assets.delete(id);
      }
    },
    async requestPersistentCaptureStorage() {
      return true;
    },
  };
}

function createTestStore(clock: () => number): {
  store: NotebookStore;
  courseId: string;
  lectureId: string;
} {
  const store = new NotebookStore({
    persistence: new InMemoryNotebookPersistence(),
    clock,
  });
  const course = store.saveCourse({
    title: 'Linear Algebra',
    colorHex: '#2563EB',
    glossaryHint: 'eigenvalue, eigenvector, matrix',
  });
  const lecture = store.createLecture(course.id, 'Session 1');
  return { store, courseId: course.id, lectureId: lecture.id };
}

function makeWebpBytes(seed = 1): Uint8Array {
  const out = new Uint8Array(32);
  out[0] = 0x52; // R
  out[1] = 0x49; // I
  out[2] = 0x46; // F
  out[3] = 0x46; // F
  out[4] = 24;
  out[8] = 0x57; // W
  out[9] = 0x45; // E
  out[10] = 0x42; // B
  out[11] = 0x50; // P
  out[12] = 0x56;
  out[13] = 0x50;
  out[14] = 0x38;
  out[15] = 0x4c;
  out[16] = seed & 0xff;
  return out;
}

function makeSampleScreenCaptureBlock(
  lectureId: string,
  overrides?: Partial<ScreenCaptureBlockPayload> & {
    id?: string;
    sortKey?: string;
    status?: NoteBlock['status'];
    revision?: number;
  },
): NoteBlock {
  const payload: ScreenCaptureBlockPayload = {
    schemaVersion: 1,
    entityId: overrides?.entityId ?? 'sce_sample_1',
    artifactType: overrides?.artifactType ?? 'question_exercise',
    title: overrides?.title ?? 'Question 2: Eigenvalue Proof',
    ocrSummary: overrides?.ocrSummary ?? 'Find all eigenvalues of matrix A = [[2,1],[1,2]].',
    ...(overrides?.redacted ? { redacted: true } : {}),
    anchorBlockId: overrides?.anchorBlockId ?? 'blk_q2',
    utteranceTimestampMs: overrides?.utteranceTimestampMs ?? 12_000,
    revisions: overrides?.revisions ?? [
      {
        revId: 'rev_1',
        state: 'prompt',
        capturedAtMs: 12_000,
        cropAssetRef: 'sca_crop_1',
        fullStageAssetRef: 'sca_stage_1',
        stageBox2d: [50, 50, 950, 950],
        targetBox2d: [150, 120, 620, 880],
        dHash: '0123456789abcdef',
        clarityScore: 0.92,
        confidence: 0.91,
      },
    ],
  };

  return {
    id: overrides?.id ?? 'sc_block_1',
    lectureId,
    sortKey: overrides?.sortKey ?? 'a1',
    type: 'code',
    contentMd: serializeScreenCapturePayload(payload),
    codeLang: SCREEN_CAPTURE_CODE_LANG,
    calloutKind: null,
    audioStartMs: payload.utteranceTimestampMs,
    audioEndMs: payload.utteranceTimestampMs + 500,
    status: overrides?.status ?? 'stable',
    supersededBy: null,
    revision: overrides?.revision ?? 2,
    updatedAt: 12_500,
  };
}

function makeDefaultGroundResult(
  overrides: Partial<SmartCaptureGroundingResult> = {},
): SmartCaptureGroundingResult {
  return {
    selectedFrameIndex: 0,
    isCapturableArtifact: true,
    visualAddsValue: true,
    artifactType: 'question_exercise',
    entityAction: 'create_new',
    matchedEntityId: null,
    canonicalLabel: 'Question 2: Eigenvalues',
    contentState: 'prompt',
    stageBox2d: [40, 40, 960, 960],
    targetBox2d: [140, 100, 680, 900],
    visibleItemsCount: 1,
    multiItemDisambiguation: null,
    ocrSummary: 'Compute eigenvalues of A = [[2,1],[1,2]]',
    needsZoomRefine: false,
    confidence: 0.93,
    ...overrides,
  };
}

function createFakeVideoTrack(
  displaySurface: 'browser' | 'window' | 'monitor' = 'browser',
  label = 'Google Meet - CS101',
): MediaStreamTrack {
  const listeners = new Map<string, Set<() => void>>();
  return {
    id: `trk_${displaySurface}`,
    kind: 'video',
    label,
    readyState: 'live',
    muted: false,
    enabled: true,
    getSettings: () => ({ displaySurface } as MediaTrackSettings),
    addEventListener: (ev: string, fn: () => void) => {
      const set = listeners.get(ev) ?? new Set();
      set.add(fn);
      listeners.set(ev, set);
    },
    removeEventListener: (ev: string, fn: () => void) => {
      listeners.get(ev)?.delete(fn);
    },
    stop: vi.fn(),
  } as unknown as MediaStreamTrack;
}

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Real Balanced VAD (13.5s/22s + 30s Coalescing), Same-Chunk Anchoring,
//    Visual-Lead & Speech-Lead Temporal Alignment
// ---------------------------------------------------------------------------

describe('SmartCaptureOrchestrator real pipeline integration', () => {
  it('runs real 16kHz PCM through balanced VadChunkSegmenter (preserving capturePace), coalesces chunks, and anchors Visual-Lead capture right beneath the exact question block', async () => {
    let nowMs = 0;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const emittedDeltas: BlockDelta[] = [];

    // 1. Verify default capturePace stays 'balanced' (no secret override to 'fast')
    expect(store.getPreferences().capturePace).toBe('balanced');

    // 2. Drive REAL VadChunkSegmenter under 'balanced' cadence with real 16kHz speech + pause waveforms
    const vadChunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
    const segmenter = new VadChunkSegmenter({
      sampleRate: 16_000,
      cadence: 'balanced',
      onChunk: (chunk) => {
        vadChunks.push({
          wavBytes: encodePcm16Wav(chunk.samples, 16_000),
          startMs: chunk.startMs,
          endMs: chunk.endMs,
        });
      },
    });

    // Feed 15s of real harmonic speech + 2s silence -> balanced soft cut around ~13.5s..15s
    const speech1 = createHarmonicSpeechPcm(14.5);
    const silence1 = createSilencePcm(2.0);
    const speech2 = createHarmonicSpeechPcm(6.0);
    const silence2 = createSilencePcm(1.5);
    const pushPcmInFrames = (pcm: Float32Array) => {
      const frameLen = 512; // 32ms at 16kHz
      for (let off = 0; off < pcm.length; off += frameLen) {
        segmenter.pushFrame(pcm.subarray(off, Math.min(pcm.length, off + frameLen)));
      }
    };
    pushPcmInFrames(speech1);
    pushPcmInFrames(silence1);
    pushPcmInFrames(speech2);
    pushPcmInFrames(silence2);
    segmenter.flushRemaining();

    expect(vadChunks.length).toBeGreaterThanOrEqual(2);
    // Verify real 30s coalescing combines back-to-back queued balanced chunks cleanly
    const queuedForCoalesce = vadChunks.slice(0, 2).map((c) => ({
      lectureId,
      wavBytes: c.wavBytes,
      startMs: c.startMs,
      endMs: c.endMs,
      retries: 0,
    }));
    const { merged, consumedCount } = coalesceQueuedWavChunks(queuedForCoalesce, 30_000);
    expect(consumedCount).toBe(2);
    expect(merged.endMs - merged.startMs).toBeLessThanOrEqual(30_000);

    // 3. Visual-Lead: Slide for Question 2 appears early at t=4s, settles at t=5.5s, BEFORE speaker finishes balanced chunk at t=16s
    const seenGroundingReqs: SmartCaptureGroundingRequest[] = [];
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: (_lecId, _rev, mutations) => {
        emittedDeltas.push(...mutations);
      },
      storage: assetStore,
      clock,
      groundVisual: async (req) => {
        if (req.mode === 'triage') {
          return makeDefaultGroundResult({
            isCapturableArtifact: false,
            visualAddsValue: false,
            artifactType: 'none_noise',
            confidence: 0.1,
          });
        }
        seenGroundingReqs.push(req);
        return makeDefaultGroundResult({
          canonicalLabel: 'Question 2: Matrix Eigenvalues',
          ocrSummary: 'Given A = [[2,1],[1,2]], compute det(A - lambda I) = 0.',
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser', trackLabel: 'Slides Tab' });

    const slideQ2 = makeRichSlide(42);
    nowMs = 4_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_q2_early',
      capturedAtMs: 4_000,
      width: slideQ2.width,
      height: slideQ2.height,
      rgba: slideQ2.rgba,
    });
    // Static-slide clock tick at t=5.5s settles & pins scene in 12-scene stack
    nowMs = 5_500;
    orchestrator.tick(5_500);

    // 4. Real LiveNoteSynthesisEngine processes the balanced WAV chunk with enableVisualCues: true
    nowMs = 15_500;
    const synthesisEngine = new LiveNoteSynthesisEngine({
      aiClient: {
        testConnection: vi.fn(),
        consolidateDrafts: vi.fn(),
        completeAudioChunk: vi.fn(async (_settings, sysPrompt) => {
          expect(sysPrompt).toContain('VISUAL_CUES');
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Các em nhìn câu 2 trên slide: tìm trị riêng của ma trận A.',
              no_lecture_content: false,
              ops: [
                {
                  op: 'append_block',
                  temp_id: 'q2_block',
                  type: 'paragraph',
                  content_md: 'Câu 2: Tìm trị riêng của ma trận $A = [[2,1],[1,2]]$.',
                },
                {
                  op: 'append_block',
                  temp_id: 'after_q2_note',
                  type: 'bullet',
                  content_md: 'Nhắc lại phương trình đặc trưng $\\det(A - \\lambda I) = 0$.',
                },
              ],
              visual_cues: [
                {
                  intent: 'question_exercise',
                  target_ref: 'Câu 2 ma trận A',
                  temporal_hint: 'past',
                  anchor_block_alias: 'q2_block',
                  utterance_offset_ms: 8_000,
                  confidence: 0.92,
                },
              ],
            }),
            latencyMs: 45,
          };
        }),
      },
    });

    const settings = createDefaultPcSettings();
    const synthRes = await synthesisEngine.processAudioChunk({
      lectureId,
      glossaryHint: 'eigenvalue',
      settings,
      getCurrentBlocks: () => store.getBlocks(lectureId),
      wavBytes: vadChunks[0]!.wavBytes,
      startMs: 0,
      endMs: 14_500,
      enableVisualCues: true,
    });

    expect(synthRes.committed).toBe(true);
    expect(synthRes.visualCues).toHaveLength(1);

    // Commit chunk ops via store & record tempId -> realId mapping
    const tempIdMap = new Map<string, string>();
    const createdIds: string[] = [];
    // Use applySanitizedOpsToBlocks through LiveNoteSynthesisEngine contract
    const { applySanitizedOpsToBlocks } = await import('./pcAiPipeline');
    const appliedChunk = applySanitizedOpsToBlocks(
      lectureId,
      store.getBlocks(lectureId),
      store.getRevision() + 1,
      synthRes.ops,
      { tempIdMap },
    );
    store.setBlocks(lectureId, appliedChunk.blocks);
    for (const m of appliedChunk.mutations) {
      if (m.type === 'insert') createdIds.push(m.block.id);
    }

    const q2BlockId = tempIdMap.get('q2_block')!;
    const afterNoteId = tempIdMap.get('after_q2_note')!;
    expect(q2BlockId).toBeTruthy();
    expect(afterNoteId).toBeTruthy();

    // Forward speech cue AFTER chunk ops committed
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 0,
      chunkEndMs: 14_500,
      transcript: synthRes.displayTranscript ?? '',
      visualCues: synthRes.visualCues!,
      aliasToBlockId: synthRes.aliasToBlockId,
      tempIdToRealId: tempIdMap,
      createdBlockIds: createdIds,
    });
    await orchestrator.flush();

    expect(seenGroundingReqs).toHaveLength(1);
    expect(seenGroundingReqs[0]!.frames[0]!.capturedAtMs).toBe(4_000);

    // Verify exact inline anchoring: [q2_block, screen_capture, after_q2_note]
    const finalBlocks = store.getActiveBlocks(lectureId);
    expect(finalBlocks).toHaveLength(3);
    expect(finalBlocks[0]!.id).toBe(q2BlockId);
    expect(isScreenCaptureBlock(finalBlocks[1])).toBe(true);
    expect(finalBlocks[2]!.id).toBe(afterNoteId);

    const captureBlock = finalBlocks[1]!;
    expect(captureBlock.status).toBe('stable');
    expect(captureBlock.type).toBe('code');
    expect(captureBlock.codeLang).toBe('screen_capture');
    expect(captureBlock.audioStartMs).toBe(8_000);

    const parsedPayload = parseScreenCapturePayload(captureBlock.contentMd);
    expect(parsedPayload).not.toBeNull();
    expect(parsedPayload!.anchorBlockId).toBe(q2BlockId);
    expect(parsedPayload!.utteranceTimestampMs).toBe(8_000);
    expect(parsedPayload!.revisions).toHaveLength(1);
    expect(assetStore.assets.has(parsedPayload!.revisions[0]!.cropAssetRef)).toBe(true);
    expect(assetStore.assets.has(parsedPayload!.revisions[0]!.fullStageAssetRef!)).toBe(true);
    expect(emittedDeltas.some((d) => d.type === 'insert' && d.block.id === captureBlock.id)).toBe(true);
  });

  it('handles Speech-Lead (upcoming cue with <1s MEET_CAPTION_LINE timestamp) by waiting forward until slide arrives and settles', async () => {
    let nowMs = 10_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const slideBefore = makeRichSlide(11);
    const slideQuestion3 = makeRichSlide(99);
    const seenFrameTimestamps: number[] = [];

    // Seed an existing spoken question block
    store.applyUserCreateBlock({
      lectureId,
      type: 'paragraph',
      contentMd: 'Next slide shows Question 3 on Dijkstra.',
      audioStartMs: 10_200,
      audioEndMs: 10_800,
    });

    let orchestratorRef: SmartCaptureOrchestrator | null = null;
    let sleepCalls = 0;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async (ms) => {
        sleepCalls += 1;
        nowMs += ms;
        if (sleepCalls === 1 && orchestratorRef) {
          // New Question 3 slide appears at t=11.7s and settles at t=13.2s
          orchestratorRef.ingestVideoFrame({
            frameId: 'vf_q3_new',
            capturedAtMs: nowMs,
            width: slideQuestion3.width,
            height: slideQuestion3.height,
            rgba: slideQuestion3.rgba,
          });
        } else if (sleepCalls === 2 && orchestratorRef) {
          orchestratorRef.tick(nowMs);
        }
      },
      groundVisual: async (req) => {
        for (const f of req.frames) seenFrameTimestamps.push(f.capturedAtMs);
        const latestIdx = req.frames.length - 1;
        return makeDefaultGroundResult({
          selectedFrameIndex: latestIdx,
          canonicalLabel: 'Question 3: Dijkstra Shortest Path',
          ocrSummary: 'Trace Dijkstra on graph G starting from node A.',
        });
      },
    });
    orchestratorRef = orchestrator;

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });
    // Old slide at t=5s
    orchestrator.ingestVideoFrame({
      frameId: 'vf_old_intro',
      capturedAtMs: 5_000,
      width: slideBefore.width,
      height: slideBefore.height,
      rgba: slideBefore.rgba,
    });
    orchestrator.tick(6_500);

    // <1s MEET_CAPTION_LINE arrives at 10_200ms
    nowMs = 10_500;
    orchestrator.recordMeetCaption({
      lineId: 'cap_1',
      speaker: 'Prof',
      text: 'Look at the next slide for Question 3 Dijkstra',
      timestampMs: 10_200,
    });

    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 2_000,
      chunkEndMs: 10_500,
      transcript: 'Look at the next slide for Question 3 Dijkstra',
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Question 3 Dijkstra',
          temporalHint: 'upcoming',
          confidence: 0.9,
        },
      ],
    });
    await orchestrator.flush();

    expect(sleepCalls).toBeGreaterThanOrEqual(2);
    expect(seenFrameTimestamps.some((ts) => ts >= 11_000)).toBe(true);
    const capture = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock);
    expect(capture).toBeDefined();
    expect(capture!.audioStartMs).toBe(10_200);
    const payload = parseScreenCapturePayload(capture!.contentMd)!;
    expect(payload.title).toContain('Question 3');
  });

  // -------------------------------------------------------------------------
  // 2. 90s Unfolding Solution + Pre-Erasure Save (t - 2s)
  // -------------------------------------------------------------------------

  it('tracks 90s unfolding ink growth (>= 10% + >= 3s pause) into rolling slot 1 and saves pre-erasure peak (~t - 2s) on >= 30% ink + >= 25% D_text drop', async () => {
    let nowMs = 5_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];

    const boardPrompt = createSlideCanvas(320, 180);
    drawTextStrokes(boardPrompt, 35, 30, 240, 26, 10, [15, 23, 42], 1.0);

    const boardPartial = createSlideCanvas(320, 180);
    drawTextStrokes(boardPartial, 35, 30, 240, 26, 10, [15, 23, 42], 1.0);
    drawTextStrokes(boardPartial, 35, 62, 240, 38, 20, [15, 23, 42], 1.2);

    const boardSolved = createSlideCanvas(320, 180);
    drawTextStrokes(boardSolved, 35, 30, 240, 26, 10, [15, 23, 42], 1.0);
    drawTextStrokes(boardSolved, 35, 62, 240, 38, 20, [15, 23, 42], 1.2);
    drawTextStrokes(boardSolved, 35, 104, 240, 44, 30, [15, 23, 42], 1.3);

    const boardErased = createSlideCanvas(320, 180); // blank wiped whiteboard!

    let entityIdCreated: string | null = null;
    let groundCalls = 0;
    const groundedTimestamps: number[] = [];

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: async (req) => {
        groundCalls += 1;
        groundedTimestamps.push(req.frames[0]!.capturedAtMs);
        if (groundCalls === 1) {
          return makeDefaultGroundResult({
            entityAction: 'create_new',
            canonicalLabel: 'Derivation: Integral by Parts',
            contentState: 'prompt',
            stageBox2d: [0, 0, 1000, 1000],
            targetBox2d: [120, 80, 900, 920],
            ocrSummary: 'Evaluate integral x e^x dx',
          });
        }
        entityIdCreated = req.activeEntities?.[0]?.entityId ?? entityIdCreated;
        if (req.cue?.targetRef === 'pre_erasure_save') {
          return makeDefaultGroundResult({
            entityAction: 'upgrade_inplace',
            matchedEntityId: entityIdCreated,
            canonicalLabel: 'Derivation: Integral by Parts',
            contentState: 'solved_annotated',
            stageBox2d: [0, 0, 1000, 1000],
            targetBox2d: [120, 80, 900, 920],
            ocrSummary: 'Solved: (x - 1)e^x + C',
          });
        }
        return makeDefaultGroundResult({
          entityAction: 'upgrade_inplace',
          matchedEntityId: entityIdCreated,
          canonicalLabel: 'Derivation: Integral by Parts',
          contentState: 'partial',
          stageBox2d: [0, 0, 1000, 1000],
          targetBox2d: [120, 80, 900, 920],
          ocrSummary: 'Step 1: u = x, dv = e^x dx',
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'window' });

    // t=5s: Initial Problem prompt committed
    orchestrator.ingestVideoFrame({
      frameId: 'vf_board_prompt',
      capturedAtMs: 5_000,
      width: 320,
      height: 180,
      rgba: boardPrompt.rgba,
    });
    nowMs = 6_600;
    orchestrator.tick(6_600);
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 4_000,
      chunkEndMs: 6_500,
      transcript: 'Let us solve this integral by parts',
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Integral by Parts',
          temporalHint: 'now',
          confidence: 0.92,
        },
      ],
    });
    await orchestrator.flush();

    let capture = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    expect(parseScreenCapturePayload(capture.contentMd)!.revisions).toHaveLength(1);

    // t=28s: Instructor writes partial steps (>= 10% ink growth) and pauses >= 3s (> 20s interval)
    nowMs = 28_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_board_partial',
      capturedAtMs: 28_000,
      width: 320,
      height: 180,
      rgba: boardPartial.rgba,
    });
    nowMs = 31_500;
    orchestrator.tick(31_500);
    await orchestrator.flush();

    capture = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    let payload = parseScreenCapturePayload(capture.contentMd)!;
    expect(payload.revisions).toHaveLength(2);
    expect(payload.revisions[1]!.state).toBe('partial');

    // t=56s: Instructor finishes full derivation on whiteboard (peak frame)
    nowMs = 56_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_board_solved_peak',
      capturedAtMs: 56_000,
      width: 320,
      height: 180,
      rgba: boardSolved.rgba,
    });

    // t=58s: Instructor wipes the whiteboard clean!
    nowMs = 58_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_board_erased',
      capturedAtMs: 58_000,
      width: 320,
      height: 180,
      rgba: boardErased.rgba,
    });
    await orchestrator.flush();

    expect(diagnostics.some((d) => d.code === 'pre_erasure_alert')).toBe(true);
    // Must have selected the peak solved frame BEFORE erasure (t=56_000), NOT the blank t=58_000 frame!
    expect(groundedTimestamps[groundedTimestamps.length - 1]).toBe(56_000);

    capture = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    payload = parseScreenCapturePayload(capture.contentMd)!;
    expect(payload.revisions).toHaveLength(2);
    expect(payload.revisions[1]!.state).toBe('solved_annotated');
    expect(payload.revisions[1]!.capturedAtMs).toBe(56_000);
    expect(payload.ocrSummary).toContain('(x - 1)e^x + C');
  });

  // -------------------------------------------------------------------------
  // 3. 5s Silent Poll Flash (Stage 1B Triage -> Ground & Noise Rejection)
  // -------------------------------------------------------------------------

  it('captures a 5-second silent poll flash via Stage 1B triage -> ground, and drops non-educational noise at triage', async () => {
    let nowMs = 1_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];
    const modesCalled: string[] = [];

    let rejectNextTriage = true;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: async (req) => {
        modesCalled.push(req.mode);
        if (req.mode === 'triage') {
          if (rejectNextTriage) {
            return makeDefaultGroundResult({
              isCapturableArtifact: false,
              visualAddsValue: false,
              artifactType: 'none_noise',
              confidence: 0.2,
            });
          }
          return makeDefaultGroundResult({
            artifactType: 'quiz_poll',
            canonicalLabel: 'Live Poll: Time Complexity',
            confidence: 0.88,
          });
        }
        return makeDefaultGroundResult({
          artifactType: 'quiz_poll',
          canonicalLabel: 'Live Poll: Time Complexity',
          ocrSummary: 'Poll: What is average lookup of hash table? A) O(1) B) O(log n)',
          confidence: 0.91,
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });

    // Scene 1: Rejected at Stage 1B triage (no ground call!)
    const noiseSlide = makeRichSlide(3);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_noise_1',
      capturedAtMs: 1_000,
      width: 320,
      height: 180,
      rgba: noiseSlide.rgba,
    });
    nowMs = 2_800;
    orchestrator.tick(2_800);
    await orchestrator.flush();

    expect(modesCalled).toEqual(['triage']);
    expect(diagnostics.some((d) => d.code === 'visual_adds_value_false')).toBe(true);
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(0);

    // Scene 2: 5-second silent poll flashes at t=10s, stays 2s, disappears at t=15s
    rejectNextTriage = false;
    const pollSlide = makeRichSlide(77, 1.4);
    nowMs = 10_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_poll_flash',
      capturedAtMs: 10_000,
      width: 320,
      height: 180,
      rgba: pollSlide.rgba,
    });
    nowMs = 11_800;
    orchestrator.tick(11_800);
    await orchestrator.flush();

    expect(modesCalled).toEqual(['triage', 'triage', 'ground']);
    const captures = store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock);
    expect(captures).toHaveLength(1);
    const payload = parseScreenCapturePayload(captures[0]!.contentMd)!;
    expect(payload.artifactType).toBe('quiz_poll');
    expect(payload.title).toContain('Live Poll');
  });

  // -------------------------------------------------------------------------
  // 4. 10-Min Q2 Revisit (Hybrid Top-8) + Updated 3rd Revision + 2-Pass Zoom
  // -------------------------------------------------------------------------

  it('resolves a 10-minute Q2 revisit via hybrid top-8 ActiveEntityTable and appends Updated 3rd revision with revisit timestamp', async () => {
    let nowMs = 10_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();

    let nextLabel = '';
    let nextAction: SmartCaptureGroundingResult['entityAction'] = 'create_new';
    let nextState: SmartCaptureGroundingResult['contentState'] = 'prompt';
    let nextNeedsZoom = false;
    let lastSentActiveEntities: SmartCaptureGroundingRequest['activeEntities'] = [];
    let zoomRefineCalls = 0;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      groundVisual: async (req) => {
        if (req.isZoomRefine) {
          zoomRefineCalls += 1;
          return makeDefaultGroundResult({
            canonicalLabel: nextLabel,
            entityAction: nextAction,
            matchedEntityId:
              nextAction === 'append_revision'
                ? req.activeEntities?.find((e) => e.canonicalLabel === 'Question 2: Eigenvalues')?.entityId ??
                  null
                : null,
            contentState: nextState,
            stageBox2d: [0, 0, 1000, 1000],
            targetBox2d: [200, 150, 750, 850],
            ocrSummary: `Refined OCR for ${nextLabel}`,
            needsZoomRefine: false,
            confidence: 0.95,
          });
        }
        lastSentActiveEntities = req.activeEntities ?? [];
        const matchedQ2 =
          nextAction === 'append_revision'
            ? lastSentActiveEntities.find((e) => e.canonicalLabel === 'Question 2: Eigenvalues')?.entityId ??
              null
            : null;
        return makeDefaultGroundResult({
          canonicalLabel: nextLabel,
          entityAction: nextAction,
          matchedEntityId: matchedQ2,
          contentState: nextState,
          targetBox2d: nextNeedsZoom ? [100, 100, 210, 400] : [140, 100, 680, 900], // < 15% height triggers zoom refine
          ocrSummary: `OCR details for ${nextLabel}`,
          needsZoomRefine: nextNeedsZoom,
          confidence: 0.94,
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });

    const commitSlideCue = async (
      seed: number,
      label: string,
      action: SmartCaptureGroundingResult['entityAction'],
      state: SmartCaptureGroundingResult['contentState'],
      needsZoom = false,
      targetRef = label,
    ) => {
      nextLabel = label;
      nextAction = action;
      nextState = state;
      nextNeedsZoom = needsZoom;
      const slide = makeRichSlide(seed);
      orchestrator.ingestVideoFrame({
        frameId: `vf_s_${seed}_${nowMs}`,
        capturedAtMs: nowMs,
        width: 320,
        height: 180,
        rgba: slide.rgba,
      });
      nowMs += 1_400;
      orchestrator.tick(nowMs);
      orchestrator.onSpeechChunkCommitted({
        lectureId,
        chunkStartMs: nowMs - 2_000,
        chunkEndMs: nowMs,
        transcript: `Discussing ${targetRef}`,
        visualCues: [
          {
            intent: action === 'append_revision' ? 'state_milestone' : 'question_exercise',
            targetRef,
            temporalHint: 'now',
            confidence: 0.92,
          },
        ],
      });
      await orchestrator.flush();
    };

    // Capture Q1 and Q2 (Problem + Solved; Q2 also exercises 2-pass zoom-refine!)
    await commitSlideCue(1, 'Question 1: Vector Spaces', 'create_new', 'prompt', false);
    nowMs += 30_000;
    await commitSlideCue(2, 'Question 2: Eigenvalues', 'create_new', 'prompt', true);
    expect(zoomRefineCalls).toBe(1);

    nowMs += 35_000;
    await commitSlideCue(202, 'Question 2: Eigenvalues', 'append_revision', 'solved_annotated', false);

    // Capture 8 MORE distinct entities Q3..Q10 over the next 8 minutes so Q2 falls out of the 4 most recent!
    for (let q = 3; q <= 10; q += 1) {
      nowMs += 45_000;
      await commitSlideCue(q * 11, `Question ${q}: Topic ${q}`, 'create_new', 'prompt', false);
    }

    // 10 minutes after Q2: revisit Q2!
    nowMs += 180_000;
    const revisitTime = nowMs;
    await commitSlideCue(
      2, // same visual structure as Q2!
      'Question 2: Eigenvalues',
      'append_revision',
      'corrected',
      false,
      'Question 2 Eigenvalues correction',
    );

    // Hybrid top-8 sent to VLM MUST be <= 8 entries AND include Q2 alongside the 4 most recent (Q7..Q10)!
    expect(lastSentActiveEntities!.length).toBeLessThanOrEqual(8);
    expect(lastSentActiveEntities!.some((e) => e.canonicalLabel === 'Question 2: Eigenvalues')).toBe(true);
    expect(lastSentActiveEntities!.some((e) => e.canonicalLabel === 'Question 10: Topic 10')).toBe(true);

    const q2Block = store
      .getActiveBlocks(lectureId)
      .filter(isScreenCaptureBlock)
      .find((b) => parseScreenCapturePayload(b.contentMd)?.title === 'Question 2: Eigenvalues')!;
    expect(q2Block).toBeDefined();
    const q2Payload = parseScreenCapturePayload(q2Block.contentMd)!;
    expect(q2Payload.revisions).toHaveLength(3);
    expect(q2Payload.revisions[0]!.state).toBe('prompt');
    expect(q2Payload.revisions[1]!.state).toBe('solved_annotated');
    expect(q2Payload.revisions[2]!.state).toBe('corrected');
    expect(q2Payload.utteranceTimestampMs).toBeGreaterThanOrEqual(revisitTime);
  });

  // -------------------------------------------------------------------------
  // 5. Privacy Gates: monitor_auto_blocked (BOTH Stage 1A & 1B), Snap Now,
  //    setExtensionPresenting (meeting-tab-only guard), purgeRecentFrames
  // -------------------------------------------------------------------------

  it('blocks BOTH Stage 1A and Stage 1B on displaySurface=monitor, allows manual Snap Now without re-enabling auto, and enforces meeting-tab presenting & purgeRecentFrames', async () => {
    let nowMs = 2_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];
    const statuses: SmartCaptureStatusSnapshot[] = [];
    let vlmCalls = 0;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      onStatusChange: (s) => statuses.push(s),
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: async () => {
        vlmCalls += 1;
        return makeDefaultGroundResult({ canonicalLabel: `Manual Snap ${vlmCalls}` });
      },
    });

    // 1. Start on 'monitor'
    orchestrator.startSession({ lectureId, displaySurface: 'monitor' });
    expect(orchestrator.getStatus().mode).toBe('monitor_manual_only');
    expect(orchestrator.getStatus().statusMessage).toBe('Full screen shared: use Snap Now to capture');

    const slide = makeRichSlide(55);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_mon_1',
      capturedAtMs: 2_000,
      width: 320,
      height: 180,
      rgba: slide.rgba,
    });
    // Stage 1B silent trigger at t=3.8s -> MUST be blocked!
    nowMs = 3_800;
    orchestrator.tick(3_800);
    // Stage 1A speech cue -> MUST ALSO be blocked!
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 1_000,
      chunkEndMs: 3_800,
      transcript: 'Look at Question 1',
      visualCues: [
        { intent: 'question_exercise', targetRef: 'Q1', temporalHint: 'now', confidence: 0.95 },
      ],
    });
    await orchestrator.flush();

    expect(vlmCalls).toBe(0);
    expect(diagnostics.filter((d) => d.code === 'monitor_auto_blocked').length).toBeGreaterThanOrEqual(2);

    // 2. Manual Snap Now executes ONE explicit capture without re-enabling automatic Stage 1A/1B!
    const snapped = await orchestrator.triggerManualCapture(lectureId);
    expect(snapped).toBe(true);
    expect(vlmCalls).toBe(1);
    expect(orchestrator.getStatus().mode).toBe('monitor_manual_only');
    expect(orchestrator.isAutomaticCaptureAllowed()).toBe(false);

    // Subsequent automatic Stage 1A & 1B remain blocked!
    const slide2 = makeRichSlide(88);
    nowMs = 30_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_mon_2',
      capturedAtMs: 30_000,
      width: 320,
      height: 180,
      rgba: slide2.rgba,
    });
    nowMs = 32_000;
    orchestrator.tick(32_000);
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 29_000,
      chunkEndMs: 32_000,
      transcript: 'Now look at Question 2',
      visualCues: [
        { intent: 'question_exercise', targetRef: 'Q2', temporalHint: 'now', confidence: 0.95 },
      ],
    });
    await orchestrator.flush();
    expect(vlmCalls).toBe(1);

    // 3. Extension presenting guard: suppresses ONLY when presenting===false AND captured tab is meeting tab!
    orchestrator.setDisplaySurface('browser', 'Google Meet - Algorithm Class');
    orchestrator.setExtensionPresenting(false, true);
    expect(orchestrator.isAutomaticCaptureAllowed()).toBe(false);

    // When capturing a non-meeting tab (PDF/IDE), presenting===false does NOT suppress!
    orchestrator.setExtensionPresenting(false, false);
    expect(orchestrator.isAutomaticCaptureAllowed()).toBe(true);

    // 4. External isolated stage seam + purgeRecentFrames(3000) aborts in-flight ticket
    let inFlightAborted = false;
    let resolveBlockedGround: (() => void) | null = null;
    const purgeOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: (_req, signal) =>
        new Promise<SmartCaptureGroundingResult>((resolve, reject) => {
          signal.addEventListener('abort', () => {
            inFlightAborted = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
          resolveBlockedGround = () => resolve(makeDefaultGroundResult());
        }),
    });
    purgeOrch.startSession({ lectureId, displaySurface: 'browser' });
    nowMs = 40_000;
    purgeOrch.ingestExternalStageFrame({
      capturedAtMs: 40_000,
      width: 320,
      height: 180,
      rgba: slide2.rgba,
    });
    expect(purgeOrch.ringBuffer.getLatestFrame()?.sourceKind).toBe('isolated_stage');
    const manualPromise = purgeOrch.triggerManualCapture(lectureId);
    // Let ticket enter groundVisual
    await Promise.resolve();
    await Promise.resolve();
    nowMs = 41_000;
    const purged = purgeOrch.purgeRecentFrames(3_000, 41_000);
    expect(purged.length).toBeGreaterThanOrEqual(1);
    const manualResult = await manualPromise;
    expect(inFlightAborted).toBe(true);
    expect(manualResult).toBe(false);
    expect(diagnostics.some((d) => d.code === 'privacy_purged')).toBe(true);
    expect(resolveBlockedGround).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // 6. Zero-Await Synchronous user_locked CAS Skip + Staged-Blob Rollback
  // -------------------------------------------------------------------------

  it('skips upgrade synchronously via zero-await CAS when block becomes user_locked mid-flight and rolls back staged IDB blobs immediately', async () => {
    let nowMs = 5_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];

    let callIndex = 0;
    let entityId = '';
    let blockId = '';

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: async (req) => {
        if (req.mode === 'triage') {
          return makeDefaultGroundResult({
            isCapturableArtifact: false,
            visualAddsValue: false,
            artifactType: 'none_noise',
            confidence: 0.1,
          });
        }
        callIndex += 1;
        if (callIndex === 1) {
          return makeDefaultGroundResult({
            canonicalLabel: 'Question 5: Graph Coloring',
            ocrSummary: 'Color graph K4 with minimum colors.',
          });
        }
        // Simulate user editing / blurring & locking the block while Stage 3 is in-flight!
        const live = store.getBlocks(lectureId).find((b) => b.id === blockId)!;
        const parsed = parseScreenCapturePayload(live.contentMd)!;
        const blurredPayload: ScreenCaptureBlockPayload = {
          ...parsed,
          redacted: true,
          ocrSummary: '',
        };
        store.applyUserEditBlock({
          lectureId,
          blockId,
          contentMd: serializeScreenCapturePayload(blurredPayload),
        });
        return makeDefaultGroundResult({
          entityAction: 'append_revision',
          matchedEntityId: req.activeEntities?.[0]?.entityId ?? entityId,
          canonicalLabel: 'Question 5: Graph Coloring',
          contentState: 'solved_annotated',
          ocrSummary: 'Solved: chromatic number is 4.',
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });
    const s1 = makeRichSlide(15);
    orchestrator.ingestVideoFrame({ frameId: 'vf_cas_1', capturedAtMs: 5_000, width: 320, height: 180, rgba: s1.rgba });
    nowMs = 6_600;
    orchestrator.tick(6_600);
    await orchestrator.triggerManualCapture(lectureId);

    const createdBlock = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    blockId = createdBlock.id;
    entityId = parseScreenCapturePayload(createdBlock.contentMd)!.entityId;
    const assetsCountBeforeUpgrade = assetStore.assets.size;
    expect(assetsCountBeforeUpgrade).toBe(2);

    // Trigger upgrade that races against user lock
    nowMs = 40_000;
    const s2 = makeRichSlide(16);
    orchestrator.ingestVideoFrame({ frameId: 'vf_cas_2', capturedAtMs: 40_000, width: 320, height: 180, rgba: s2.rgba });
    nowMs = 41_600;
    orchestrator.tick(41_600);
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 39_000,
      chunkEndMs: 41_600,
      transcript: 'Question 5 is solved',
      visualCues: [
        { intent: 'state_milestone', targetRef: 'Question 5', temporalHint: 'now', confidence: 0.95 },
      ],
    });
    await orchestrator.flush();

    // Verify user_locked block stayed completely untouched & redacted
    const afterBlock = store.getBlocks(lectureId).find((b) => b.id === blockId)!;
    expect(afterBlock.status).toBe('user_locked');
    const afterPayload = parseScreenCapturePayload(afterBlock.contentMd)!;
    expect(afterPayload.redacted).toBe(true);
    expect(afterPayload.ocrSummary).toBe('');
    expect(afterPayload.revisions).toHaveLength(1);
    expect(diagnostics.some((d) => d.code === 'user_locked_cas_skip')).toBe(true);
    // Staged blobs from aborted upgrade MUST be rolled back immediately!
    expect(assetStore.assets.size).toBe(assetsCountBeforeUpgrade);
  });

  // -------------------------------------------------------------------------
  // 7. Unconditional AI Protection (Live, Consolidation, Master Review,
  //    Tutor ALL 4 Paths) & NotebookStore.search() Redaction Scrub
  // -------------------------------------------------------------------------

  it('unconditionally protects screen_capture across Live, Consolidation, Master Review (stubStableVisuals: false), Tutor (all 4 paths), and NotebookStore.search()', async () => {
    const clock = () => 50_000;
    const { store, lectureId } = createTestStore(clock);

    const proseBlocks: NoteBlock[] = [];
    for (let i = 1; i <= 12; i += 1) {
      proseBlocks.push({
        id: `blk_p_${i}`,
        lectureId,
        sortKey: `a${String(i).padStart(2, '0')}`,
        type: 'paragraph',
        contentMd: `English explanation number ${i} about eigenvalues and linear transforms.`,
        codeLang: null,
        calloutKind: null,
        audioStartMs: i * 1_000,
        audioEndMs: i * 1_000 + 800,
        status: 'draft',
        supersededBy: null,
        revision: 1,
        updatedAt: 50_000,
      });
    }
    const captureBlock = makeSampleScreenCaptureBlock(lectureId, {
      id: 'sc_protected',
      sortKey: 'a05m',
      title: 'Matrix Determinant Question',
      ocrSummary: 'Compute determinant of B = [[3,2],[1,4]].',
      status: 'stable',
    });
    store.setBlocks(lectureId, [...proseBlocks.slice(0, 5), captureBlock, ...proseBlocks.slice(5)]);

    // A. Live context & openConstructTargetId
    const liveCtx = buildLiveUserContext([proseBlocks[0]!, captureBlock], [], 0, 10_000);
    expect(liveCtx.userContext).toContain('<visual preserved (screen_capture): Matrix Determinant Question - Compute determinant of B = [[3,2],[1,4]].>');
    expect(liveCtx.userContext).not.toContain('cropAssetRef');
    expect(liveCtx.userContext).not.toContain('schemaVersion');
    expect(findOpenConstructTargetId([proseBlocks[0]!, captureBlock])).toBeNull();

    // B. buildCompactRefinerPayload with stubStableVisuals: false (Master Review!)
    const refinerPayload = buildCompactRefinerPayload({
      slice: [proseBlocks[0]!, captureBlock],
      sectionContext: [],
      stubStableVisuals: false,
    });
    expect(refinerPayload.stubbedIds.has('sc_protected')).toBe(true);
    expect(refinerPayload.payloadJson).toContain('<visual preserved (screen_capture): Matrix Determinant Question');
    expect(refinerPayload.payloadJson).not.toContain('cropAssetRef');

    // C. LiveNoteSynthesisEngine Master Review + Consolidation drop malicious mutations & forged creates
    const maliciousAiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      completeAudioChunk: vi.fn(),
      consolidateDrafts: vi.fn(async () => ({
        rawContent: JSON.stringify({
          ops: [
            { op: 'update_block', target_id: 'sc_protected', type: 'paragraph', content_md: 'OVERWRITTEN!' },
            { op: 'retract_block', target_id: 'sc_protected' },
            {
              op: 'insert_after',
              after_id: 'blk_p_1',
              type: 'code',
              code_lang: 'screen_capture',
              content_md: '{"forged":true}',
            },
            { op: 'update_block', target_id: 'blk_p_1', type: 'paragraph', content_md: 'Cleaned prose 1', target_status: 'stable' },
          ],
        }),
        latencyMs: 25,
      })),
      askLectureQuestion: vi.fn(async () => ({
        answerMd: JSON.stringify({
          reply_md: 'Done',
          edit_summary: 'Edited notes',
          ops: [
            { op: 'update_block', target_id: 'sc_protected', type: 'paragraph', content_md: 'TUTOR OVERWRITE!' },
            { op: 'retract_block', target_id: 'sc_protected' },
            {
              op: 'append_block',
              type: 'code',
              code_lang: 'screen_capture',
              content_md: '{"forged_by_tutor":true}',
            },
            { op: 'update_block', target_id: 'blk_p_2', type: 'paragraph', content_md: 'Translated block 2' },
          ],
        }),
        latencyMs: 25,
      })),
    };

    const synthesis = new LiveNoteSynthesisEngine({ aiClient: maliciousAiClient });
    const { applySanitizedOpsToBlocks } = await import('./pcAiPipeline');
    await synthesis.runMasterReview({
      lectureId,
      lectureTitle: 'Session 1',
      glossaryHint: '',
      settings: createDefaultPcSettings(),
      getCurrentBlocks: () => store.getBlocks(lectureId),
      commitOps: (ops) => {
        const applied = applySanitizedOpsToBlocks(lectureId, store.getBlocks(lectureId), store.getRevision() + 1, ops);
        store.setBlocks(lectureId, applied.blocks);
      },
    });

    const afterMaster = store.getActiveBlocks(lectureId);
    const scAfterMaster = afterMaster.find((b) => b.id === 'sc_protected');
    expect(scAfterMaster).toBeDefined();
    expect(scAfterMaster!.contentMd).toBe(captureBlock.contentMd);
    expect(afterMaster.filter(isScreenCaptureBlock)).toHaveLength(1);

    // Direct sanitizeAiOps also drops forged creation and mutation
    const directSanitized = sanitizeAiOps(
      [
        { op: 'update_block', targetId: 'sc_protected', contentMd: 'hack' },
        { op: 'append_block', type: 'code', codeLang: 'screen_capture', contentMd: '{}' },
      ],
      store.getBlocks(lectureId),
      null,
      0,
      10_000,
    );
    expect(directSanitized).toHaveLength(0);

    // D. Tutor ALL 4 Paths:
    // Path 1: buildTutorRequest with isVisualTargeted: true ("redraw diagram / visual")
    const tutorReqVisual = buildTutorRequest({
      courseTitle: 'Linear Algebra',
      glossaryHint: '',
      lectureTitle: 'Session 1',
      lectureStatus: 'COMPLETED',
      blocks: store.getBlocks(lectureId),
      recentTranscripts: [],
      priorTurns: [],
      question: 'Edit and redraw the diagram and visual blocks',
    });
    expect(tutorReqVisual.readOnlyVisualIds.has('sc_protected')).toBe(true);
    expect(tutorReqVisual.messages[0]!.content).toContain('<visual preserved (screen_capture): Matrix Determinant Question');
    expect(tutorReqVisual.messages[0]!.content).not.toContain('cropAssetRef');

    // Path 2: runLiveLectureQaTurn direct visual-targeted edit attempt
    await runLiveLectureQaTurn({
      store,
      aiClient: maliciousAiClient,
      lectureId,
      question: 'Redraw the diagram and update sc_protected',
      recentTranscripts: [],
    });
    expect(store.getBlocks(lectureId).find((b) => b.id === 'sc_protected')!.contentMd).toBe(
      captureBlock.contentMd,
    );
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(1);

    // Path 3: runLiveLectureQaTurn whole-note batched transform (> 10 blocks)
    await runLiveLectureQaTurn({
      store,
      aiClient: maliciousAiClient,
      lectureId,
      question: 'Dịch toàn bộ sang tiếng Việt',
      recentTranscripts: [],
    });
    expect(store.getBlocks(lectureId).find((b) => b.id === 'sc_protected')!.contentMd).toBe(
      captureBlock.contentMd,
    );

    // Path 4: Offline mock transform (even with visual keyword!)
    let mockNextBlocks: NoteBlock[] = [];
    appendMockLectureQaTurn(
      [],
      lectureId,
      'Session 1',
      store.getBlocks(lectureId),
      'Rút gọn toàn bộ diagram và visual ghi chú',
      { onApplyBlocks: (b) => { mockNextBlocks = b; } },
    );
    expect(mockNextBlocks.find((b) => b.id === 'sc_protected')!.contentMd).toBe(
      captureBlock.contentMd,
    );

    // E. NotebookStore.search() searches title + ocrSummary, NEVER raw JSON keys, and returns 0 hits after Blur scrubs ocrSummary!
    const titleHits = store.search('Determinant');
    expect(titleHits.some((h) => h.blockId === 'sc_protected')).toBe(true);
    expect(titleHits.find((h) => h.blockId === 'sc_protected')!.snippet).not.toContain('schemaVersion');

    const ocrHits = store.search('[[3,2],[1,4]]');
    expect(ocrHits.some((h) => h.blockId === 'sc_protected')).toBe(true);

    expect(store.search('schemaVersion')).toHaveLength(0);
    expect(store.search('cropAssetRef')).toHaveLength(0);
    expect(store.search('dHash')).toHaveLength(0);

    // Simulate Blur redaction scrubbing ocrSummary: ''
    const redactedPayload = {
      ...parseScreenCapturePayload(captureBlock.contentMd)!,
      redacted: true,
      ocrSummary: '',
    };
    store.applyUserEditBlock({
      lectureId,
      blockId: 'sc_protected',
      contentMd: serializeScreenCapturePayload(redactedPayload),
    });

    // Redacted OCR text MUST yield 0 hits in Search AND be absent from Tutor prompt!
    expect(store.search('[[3,2],[1,4]]')).toHaveLength(0);
    const tutorAfterBlur = buildTutorRequest({
      courseTitle: 'Linear Algebra',
      glossaryHint: '',
      lectureTitle: 'Session 1',
      lectureStatus: 'COMPLETED',
      blocks: store.getBlocks(lectureId),
      recentTranscripts: [],
      priorTurns: [],
      question: 'Explain the matrix problem',
    });
    expect(tutorAfterBlur.messages[0]!.content).not.toContain('[[3,2],[1,4]]');
  });

  // -------------------------------------------------------------------------
  // 8. 60-Min Anti-Spam Stress (<= 40/hr, 3-Min Discussion = 1 Block)
  //    & Kahoot/Forms Fixed-Chrome Q1->Q2 Protection
  // -------------------------------------------------------------------------

  it('enforces <= 40/hr cap on 60-min stress, collapses 3-min single-question discussion into 1 block, and preserves fixed-chrome Kahoot Q1->Q2', async () => {
    let nowMs = 1_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];

    let nextRes: SmartCaptureGroundingResult = makeDefaultGroundResult();
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: async (req) => {
        if (req.mode === 'triage') {
          return makeDefaultGroundResult({
            isCapturableArtifact: false,
            visualAddsValue: false,
            artifactType: 'none_noise',
            confidence: 0.1,
          });
        }
        return nextRes;
      },
    });
    orchestrator.startSession({ lectureId, displaySurface: 'browser' });

    // A. 3-minute discussion on the same question (12 repeated cues over 180s) -> exactly 1 block!
    const q1Slide = makeRichSlide(101);
    orchestrator.ingestVideoFrame({ frameId: 'vf_disc_1', capturedAtMs: nowMs, width: 320, height: 180, rgba: q1Slide.rgba });
    nowMs += 1_500;
    orchestrator.tick(nowMs);
    for (let i = 0; i < 12; i += 1) {
      nextRes = makeDefaultGroundResult({
        entityAction: i === 0 ? 'create_new' : 'noop_duplicate',
        canonicalLabel: 'Question 1: Hash Collisions',
        ocrSummary: 'Explain separate chaining vs linear probing.',
        confidence: 0.9,
      });
      orchestrator.onSpeechChunkCommitted({
        lectureId,
        chunkStartMs: nowMs - 1_000,
        chunkEndMs: nowMs,
        transcript: 'Still discussing Question 1 hash collisions',
        visualCues: [
          { intent: 'question_exercise', targetRef: 'Question 1', temporalHint: 'now', confidence: 0.9 },
        ],
      });
      await orchestrator.flush();
      nowMs += 15_000;
    }
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(1);

    // B. Fixed-chrome Kahoot/Forms Q1 -> Q2 template (nearly identical frame, distinct label/OCR) -> creates 2nd block!
    const kahootQ2 = createSlideCanvas(320, 180);
    kahootQ2.rgba.set(q1Slide.rgba);
    // Small question text change inside center ROI only
    drawTextStrokes(kahootQ2, 110, 75, 100, 24, 555, [220, 38, 38], 1.2);
    nowMs += 30_000;
    orchestrator.ingestVideoFrame({ frameId: 'vf_kahoot_q2', capturedAtMs: nowMs, width: 320, height: 180, rgba: kahootQ2.rgba });
    nowMs += 1_500;
    orchestrator.tick(nowMs);
    nextRes = makeDefaultGroundResult({
      entityAction: 'create_new',
      canonicalLabel: 'Kahoot Q2: Load Factor',
      ocrSummary: 'What is the ideal load factor alpha for open addressing?',
      confidence: 0.92,
    });
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: nowMs - 1_000,
      chunkEndMs: nowMs,
      transcript: 'Now Kahoot Q2 load factor',
      visualCues: [
        { intent: 'question_exercise', targetRef: 'Kahoot Q2', temporalHint: 'now', confidence: 0.92 },
      ],
    });
    await orchestrator.flush();
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(2);

    // C. 60-minute anti-spam stress: 75 distinct slides across 50 minutes -> strictly <= 40 captures/hr!
    for (let s = 1; s <= 75; s += 1) {
      nowMs += 40_000; // 40s spacing -> 75 * 40s = 50 minutes (< 1 hour)
      const slide = makeRichSlide(1000 + s * 7);
      orchestrator.ingestVideoFrame({
        frameId: `vf_stress_${s}`,
        capturedAtMs: nowMs,
        width: 320,
        height: 180,
        rgba: slide.rgba,
      });
      nowMs += 1_500;
      orchestrator.tick(nowMs);
      nextRes = makeDefaultGroundResult({
        entityAction: 'create_new',
        canonicalLabel: `Slide Item ${s}`,
        ocrSummary: `Unique derivation formula item number ${s} with result ${s * 13}.`,
        // After 25 captures, confidence 0.78 should be rejected by dynamic 0.85 bump; >= 0.9 passes until 40 cap
        confidence: s % 2 === 0 ? 0.92 : 0.78,
      });
      orchestrator.onSpeechChunkCommitted({
        lectureId,
        chunkStartMs: nowMs - 1_000,
        chunkEndMs: nowMs,
        transcript: `Slide Item ${s}`,
        visualCues: [
          { intent: 'question_exercise', targetRef: `Slide Item ${s}`, temporalHint: 'now', confidence: 0.9 },
        ],
      });
      await orchestrator.flush();
    }

    const totalAutoCaptures = store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock).length;
    expect(totalAutoCaptures).toBeLessThanOrEqual(40);
    expect(totalAutoCaptures).toBeGreaterThanOrEqual(15);
    expect(diagnostics.some((d) => d.code === 'token_bucket')).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 9. Undo (60s Hash Suppression + In-Flight Entity Abort) + HostRuntime Wiring
  // -------------------------------------------------------------------------

  it('suppresses dismissed dHash for 60s, aborts in-flight entity upgrade ticket on Undo, and wires HostRuntime seam cleanly', async () => {
    let nowMs = 5_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];

    let secondCallAborted = false;
    let callCount = 0;
    let notifySecondGroundEntered: (() => void) | null = null;
    const secondGroundEntered = new Promise<void>((resolve) => {
      notifySecondGroundEntered = resolve;
    });

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      onDiagnosticEvent: (ev) => diagnostics.push(ev),
      groundVisual: (req, signal) => {
        if (req.mode === 'triage') {
          return Promise.resolve(
            makeDefaultGroundResult({
              isCapturableArtifact: false,
              visualAddsValue: false,
              artifactType: 'none_noise',
              confidence: 0.1,
            }),
          );
        }
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve(
            makeDefaultGroundResult({
              canonicalLabel: 'Undoable Quiz Slide',
              ocrSummary: 'Quick quiz question 9',
              stageBox2d: [0, 0, 1000, 1000],
              targetBox2d: [100, 80, 900, 920],
            }),
          );
        }
        if (callCount === 2) {
          notifySecondGroundEntered?.();
          // Hang until aborted by dismissCapture!
          return new Promise<SmartCaptureGroundingResult>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              secondCallAborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return Promise.resolve(
          makeDefaultGroundResult({
            canonicalLabel: `Re-captured Quiz ${callCount}`,
            ocrSummary: 'Quick quiz question 9',
          }),
        );
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });
    const slide = createSlideCanvas(320, 180);
    drawTextStrokes(slide, 35, 28, 240, 28, 77, [15, 23, 42], 1.0);
    orchestrator.ingestVideoFrame({ frameId: 'vf_undo_1', capturedAtMs: 5_000, width: 320, height: 180, rgba: slide.rgba });
    nowMs = 6_600;
    orchestrator.tick(6_600);
    await orchestrator.flush();
    await orchestrator.triggerManualCapture(lectureId);

    const block = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    const payload = parseScreenCapturePayload(block.contentMd)!;

    // Kick off an unfolding upgrade for this entity (>50% ink growth + >= 3s pause) so it is deterministically in-flight
    nowMs = 30_000;
    const slide2 = createSlideCanvas(320, 180);
    slide2.rgba.set(slide.rgba);
    drawTextStrokes(slide2, 35, 70, 240, 70, 88, [15, 23, 42], 1.4);
    orchestrator.ingestVideoFrame({ frameId: 'vf_undo_2', capturedAtMs: 30_000, width: 320, height: 180, rgba: slide2.rgba });
    nowMs = 33_500;
    orchestrator.tick(33_500);
    await secondGroundEntered;

    // Undo / Dismiss while ticket #2 is in-flight -> must abort ticket #2 & suppress dHash for 60s!
    orchestrator.dismissCapture(block.id, payload.revisions[0]!.dHash, payload.entityId);
    store.applyUserDeleteBlock(lectureId, block.id);
    await orchestrator.flush();
    expect(secondCallAborted).toBe(true);
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(0);

    // Re-triggering same slide within 60s (at t=50s < 33.5s + 60s) MUST be suppressed by 60s dismissed hash!
    nowMs = 50_000;
    orchestrator.ingestVideoFrame({ frameId: 'vf_undo_dup', capturedAtMs: 50_000, width: 320, height: 180, rgba: slide.rgba });
    nowMs = 51_600;
    orchestrator.tick(51_600);
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 49_000,
      chunkEndMs: 51_600,
      transcript: 'Same slide again',
      visualCues: [
        { intent: 'question_exercise', targetRef: 'Quiz', temporalHint: 'now', confidence: 0.9 },
      ],
    });
    await orchestrator.flush();
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(0);
    expect(diagnostics.some((d) => d.code === 'l1_hash_dup' && d.detail === 'dismissed_60s')).toBe(true);

    // After 60s (at t=100s > 33.5s + 60s), automatic capture is allowed again!
    nowMs = 100_000;
    orchestrator.ingestVideoFrame({ frameId: 'vf_undo_after', capturedAtMs: 100_000, width: 320, height: 180, rgba: slide.rgba });
    nowMs = 101_600;
    orchestrator.tick(101_600);
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 99_000,
      chunkEndMs: 101_600,
      transcript: 'Back to quiz after 60s',
      visualCues: [
        { intent: 'question_exercise', targetRef: 'Quiz', temporalHint: 'now', confidence: 0.95 },
      ],
    });
    await orchestrator.flush();
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(1);

    // Verify HostRuntime + BrowserLiveHostLink exposes the locked Smart Capture seam
    const link = new BrowserLiveHostLink({ store, clock });
    const runtime = createHostRuntime(link);
    expect(typeof runtime.triggerManualScreenCapture).toBe('function');
    expect(typeof runtime.setSmartCapturePaused).toBe('function');
    expect(typeof runtime.dismissScreenCapture).toBe('function');
    expect(typeof runtime.getSmartCaptureStatus).toBe('function');
    expect(typeof runtime.subscribeSmartCaptureStatus).toBe('function');
    expect(runtime.getSmartCaptureStatus!().available).toBe(false);
    runtime.dispose();
  });

  // -------------------------------------------------------------------------
  // 10. sessionGeneration Abort on Stop/Delete + Vision-Only Circuit Breaker
  //     Leaving Live Audio 100% Unaffected
  // -------------------------------------------------------------------------

  it('aborts in-flight grounding via sessionGeneration on stop/delete and isolates 3 vision failures into vision-only circuit breaker while audio stays 100% live', async () => {
    let nowMs = 1_000;
    const clock = () => nowMs;
    const { store, courseId } = createTestStore(clock);
    const diagnostics: SmartCaptureDiagnosticEvent[] = [];

    let audioCallbacks: BrowserAudioSessionCallbacks | null = null;
    const fakeVideoTrack = createFakeVideoTrack('browser', 'Google Meet - Live Session');

    const audioSessionFactory = (cb: BrowserAudioSessionCallbacks): BrowserAudioSession => {
      audioCallbacks = cb;
      return {
        displayVideoTrack: fakeVideoTrack,
        displaySurface: 'browser',
        getDisplayVideoTrack: () => fakeVideoTrack,
        getDisplaySurface: () => 'browser',
        async start() {
          cb.onDisplayVideoTrack?.(fakeVideoTrack, {
            displaySurface: 'browser',
            trackLabel: fakeVideoTrack.label,
          });
        },
        pause() {},
        async resume() {},
        async stop() {
          return null;
        },
      };
    };

    let audioChunksSucceeded = 0;
    let visionCalls = 0;
    let abortOnStopSeen = false;
    let hangVision = false;

    const aiClient: PcAiClientLike = {
      testConnection: vi.fn(),
      consolidateDrafts: vi.fn(),
      completeAudioChunk: vi.fn(async () => {
        audioChunksSucceeded += 1;
        return {
          rawContent: JSON.stringify({
            verbatim_heard: `Audio chunk ${audioChunksSucceeded} spoken content.`,
            no_lecture_content: false,
            ops: [
              {
                op: 'append_block',
                type: 'paragraph',
                content_md: `Live audio note ${audioChunksSucceeded}`,
              },
            ],
            visual_cues: [
              {
                intent: 'question_exercise',
                target_ref: `Question ${audioChunksSucceeded}`,
                temporal_hint: 'now',
                confidence: 0.9,
              },
            ],
          }),
          latencyMs: 15,
        };
      }),
      completeVisualGrounding: vi.fn((_settings, _req, signal) => {
        visionCalls += 1;
        if (hangVision) {
          return new Promise<VisualGroundingResponse>((_resolve, reject) => {
            signal?.addEventListener('abort', () => {
              abortOnStopSeen = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        return Promise.reject(new Error('Vision upstream 503 overloaded'));
      }),
    };

    const controller = new LiveSessionController({
      store,
      audioSessionFactory,
      aiClient,
      enableWebSpeechPreview: false,
      clock,
      onSmartCaptureDiagnostic: (ev) => diagnostics.push(ev),
      delegate: {
        getCaptureMode: () => 'meeting',
        getCapturePreferences: () => store.getPreferences(),
        getRefinementProgressScale: () => 1,
        resetPlayer: () => undefined,
        onCaptureStateChanged: () => undefined,
        onCaptureTelemetry: () => undefined,
        onCapturePendingChange: () => undefined,
        onNotebookReset: () => undefined,
        onPlaybackReset: () => undefined,
        onBlockDeltas: () => undefined,
        onLectureListChanged: () => undefined,
        onLiveCaption: () => undefined,
        onRefinementStatus: () => undefined,
      },
    });

    const startRes = await controller.startCapture(courseId, 'Meeting Circuit Test');
    expect(startRes.ok).toBe(true);
    const activeLecId = startRes.ok ? startRes.lectureId : '';
    expect(audioCallbacks!.capturePace).toBe('balanced'); // NEVER overridden to 'fast'!

    const orchestrator = controller.getSmartCaptureOrchestrator();
    expect(orchestrator.getStatus().available).toBe(true);

    // Seed a settled frame into the ring buffer
    const slide = makeRichSlide(33);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_cb_1',
      capturedAtMs: 1_000,
      width: 320,
      height: 180,
      rgba: slide.rgba,
    });
    nowMs = 2_500;
    orchestrator.tick(2_500);

    // Feed 4 real audio chunks; first 3 trigger failing vision calls -> vision circuit opens!
    // Audio note synthesis MUST keep succeeding 4/4 times (100% live)!
    const wav = encodePcm16Wav(createHarmonicSpeechPcm(1.2));
    for (let i = 1; i <= 4; i += 1) {
      nowMs += 2_000;
      audioCallbacks!.onSpeechChunk({
        wavBytes: wav,
        startMs: i * 2_000,
        endMs: i * 2_000 + 1_200,
      });
      await new Promise((r) => setTimeout(r, 15));
      await orchestrator.flush();
    }

    expect(audioChunksSucceeded).toBe(4);
    expect(visionCalls).toBe(3); // 4th skipped because vision circuit opened after 3 consecutive errors!
    expect(orchestrator.getMetrics().circuitOpen).toBe(true);
    expect(orchestrator.getStatus().mode).toBe('circuit_open');
    expect(diagnostics.some((d) => d.code === 'circuit_open')).toBe(true);
    expect(
      store.getActiveBlocks(activeLecId).filter((b) => b.contentMd.startsWith('Live audio note')),
    ).toHaveLength(4);

    // Verify sessionGeneration aborts in-flight grounding on stopRecordingSession!
    nowMs += 65_000; // past 60s circuit cooldown
    orchestrator.tick(nowMs);
    hangVision = true;
    const snapPromise = controller.triggerManualScreenCapture(activeLecId);
    await Promise.resolve();
    await Promise.resolve();
    await controller.stopRecordingSession(activeLecId, false);
    const snapRes = await snapPromise;

    expect(abortOnStopSeen).toBe(true);
    expect(snapRes).toBe(false);
    expect(orchestrator.getStatus().available).toBe(false);
    controller.dispose();
  });

  // -------------------------------------------------------------------------
  // 11. BYOK PcAiClient.completeVisualGrounding: thinkingBudget: 0 Bypass,
  //     Native Gemini REST + OpenAI-Compat 400 Fallback & Box Sanitization
  // -------------------------------------------------------------------------

  it('bypasses withThinkingEffort in BYOK PcAiClient.completeVisualGrounding, enforces thinkingBudget: 0 with 400 fallback, and sanitizes/clamps malformed boxes', async () => {
    const requestsSeen: Array<{ url: string; body: Record<string, unknown>; headers: Record<string, string> }> = [];
    let return400First = true;

    const mockFetch: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      const headers = (init?.headers ?? {}) as Record<string, string>;
      requestsSeen.push({ url, body, headers });

      if (return400First) {
        return400First = false;
        return new Response(
          JSON.stringify({ error: { message: 'thinking_config is not supported for this model' } }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes(':generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        selected_frame_index: 0,
                        is_capturable_artifact: true,
                        visual_adds_value: true,
                        artifact_type: 'question_exercise',
                        entity_action: 'create_new',
                        matched_entity_id: 'hallucinated_id',
                        canonical_label: 'Gemini Native Q1',
                        content_state: 'prompt',
                        stage_box_2d: [100, 100, 900, 900],
                        // Swapped/inverted box -> must fall back safely to stage_box_2d!
                        target_box_2d: [700, 800, 200, 300],
                        visible_items_count: 2,
                        ocr_summary: 'Find x when 2x + 3 = 7.',
                        needs_zoom_refine: false,
                        confidence: 0.91,
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  selected_frame_index: 0,
                  is_capturable_artifact: true,
                  visual_adds_value: true,
                  artifact_type: 'diagram_chart',
                  entity_action: 'create_new',
                  canonical_label: 'OpenAI Compat Diagram',
                  content_state: 'reference',
                  stage_box_2d: [50, 50, 950, 950],
                  // Giant box (>92% of stage) with visible_items_count >= 2 -> fallback + needsZoomRefine!
                  target_box_2d: [52, 52, 948, 948],
                  visible_items_count: 3,
                  ocr_summary: 'Architecture flowchart',
                  needs_zoom_refine: false,
                  confidence: 0.89,
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const client = new PcAiClient({ fetchImpl: mockFetch });
    const webp = makeWebpBytes(7);

    // 1. Native Gemini REST path with thinkingEffortMode: 'high' (MUST bypass withThinkingEffort & send thinkingBudget: 0!)
    const geminiSettings: AppSettings = {
      ...createDefaultPcSettings(),
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      apiKey: 'AIza-test-key',
      liveModel: 'gemini-2.5-flash',
      thinkingEffortMode: 'high',
    };
    const geminiRes = await client.completeVisualGrounding(geminiSettings, {
      lectureId: 'lec_byok',
      mode: 'ground',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 1_000, bytes: webp }],
    });

    // First attempt sent thinkingConfig: { thinkingBudget: 0 } + responseSchema + x-goog-api-key header
    expect(requestsSeen[0]!.url).toContain('/v1beta/models/gemini-2.5-flash:generateContent');
    expect(requestsSeen[0]!.headers['x-goog-api-key']).toBe('AIza-test-key');
    const genCfg0 = requestsSeen[0]!.body.generationConfig as Record<string, unknown>;
    expect(genCfg0.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(genCfg0.responseSchema).toBeDefined();
    // Second attempt fell back cleanly without thinkingConfig after 400
    const genCfg1 = requestsSeen[1]!.body.generationConfig as Record<string, unknown>;
    expect(genCfg1.thinkingConfig).toBeUndefined();
    // Anti-hallucination matchedEntityId & swapped box fallback to stageBox2d
    expect(geminiRes.matchedEntityId).toBeNull();
    expect(geminiRes.stageBox2d).toEqual([100, 100, 900, 900]);
    expect(geminiRes.targetBox2d).toEqual([100, 100, 900, 900]);

    // 2. OpenAI-compat path with thinkingEffortMode: 'high' (MUST NOT emit reasoning_effort: 'high'!)
    requestsSeen.length = 0;
    return400First = true;
    const openAiSettings: AppSettings = {
      ...createDefaultPcSettings(),
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      apiKey: 'AIza-test-key',
      liveModel: 'gemini-2.5-flash',
      thinkingEffortMode: 'high',
    };
    const openAiRes = await client.completeVisualGrounding(openAiSettings, {
      lectureId: 'lec_byok',
      mode: 'ground',
      frames: [{ mimeType: 'image/webp', capturedAtMs: 2_000, bytes: webp }],
    });

    expect(requestsSeen[0]!.url).toContain('/v1beta/openai/chat/completions');
    expect(requestsSeen[0]!.body.reasoning_effort).toBeUndefined();
    expect(requestsSeen[0]!.body.extra_body).toEqual({
      google: { thinking_config: { thinking_budget: 0 } },
    });
    // Fallback stripped extra_body on 400
    expect(requestsSeen[1]!.body.extra_body).toBeUndefined();
    // Giant box with visible_items_count >= 2 flagged needsZoomRefine = true
    expect(openAiRes.needsZoomRefine).toBe(true);
    expect(openAiRes.targetBox2d).toEqual([50, 50, 950, 950]);

    // 3. Verify parseAiPatchJson omits visualCues when empty and parses when present
    expect(parseAiPatchJson('{"verbatim_heard":"ok","ops":[]}').visualCues).toBeUndefined();
    expect(buildLiveSystemPrompt('', undefined, { enableVisualCues: false })).not.toContain('VISUAL_CUES');
    expect(buildLiveSystemPrompt('', undefined, { enableVisualCues: true })).toContain('VISUAL_CUES');
    expect(new VisualRingBuffer().getMetrics().ringBytes).toBe(0);

    // 4. Gemini 3.1 (native + Vertex Express + OpenAI-compat) uses thinkingLevel:'minimal' and retries camelCase 400
    const g3Requests: Array<{ url: string; headers: Record<string, string>; body: Record<string, unknown> }> = [];
    let g3FailOnce = true;
    const g3Client = new PcAiClient({
      fetchImpl: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers: Record<string, string> = {};
        if (init?.headers instanceof Headers) {
          init.headers.forEach((v, k) => {
            headers[k.toLowerCase()] = v;
          });
        } else if (init?.headers && !Array.isArray(init.headers)) {
          for (const [k, v] of Object.entries(init.headers)) {
            if (typeof v === 'string') headers[k.toLowerCase()] = v;
          }
        }
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        g3Requests.push({ url, headers, body });

        if (g3FailOnce) {
          g3FailOnce = false;
          return new Response(
            JSON.stringify({
              error: { message: 'Unknown name "thinkingLevel" at generation_config' },
            }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }

        const payloadJson = JSON.stringify({
          selected_frame_index: 0,
          is_capturable_artifact: true,
          visual_adds_value: true,
          artifact_type: 'question_exercise',
          entity_action: 'create_new',
          canonical_label: 'Gemini 3.1 Q1',
          content_state: 'prompt',
          stage_box_2d: [0, 0, 1000, 1000],
          target_box_2d: [100, 100, 700, 900],
          visible_items_count: 1,
          ocr_summary: 'Question 1',
          needs_zoom_refine: false,
          confidence: 0.92,
        });
        if (url.includes(':generateContent')) {
          return new Response(
            JSON.stringify({ candidates: [{ content: { parts: [{ text: payloadJson }] } }] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(
          JSON.stringify({ choices: [{ message: { content: payloadJson } }] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }),
    });

    await g3Client.completeVisualGrounding(
      {
        ...createDefaultPcSettings(),
        baseUrl: 'https://aiplatform.googleapis.com/v1/publishers/google',
        apiKey: 'AQ.vertex-express-test',
        liveModel: 'gemini-3.1-flash-lite',
        thinkingEffortMode: 'high',
      },
      {
        lectureId: 'lec_g3_vertex',
        mode: 'ground',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 3_000, bytes: webp }],
      },
    );
    expect(g3Requests).toHaveLength(2);
    expect(g3Requests[0]!.url).toBe(
      'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.1-flash-lite:generateContent',
    );
    expect(g3Requests[0]!.headers['x-goog-api-key']).toBe('AQ.vertex-express-test');
    expect((g3Requests[0]!.body.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: 'minimal',
    });
    expect(
      (g3Requests[1]!.body.generationConfig as Record<string, unknown>).thinkingConfig,
    ).toBeUndefined();

    g3Requests.length = 0;
    await g3Client.completeVisualGrounding(
      {
        ...createDefaultPcSettings(),
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKey: 'AIza-test-key',
        liveModel: 'gemini-3.1-flash-lite',
        thinkingEffortMode: 'high',
      },
      {
        lectureId: 'lec_g3_openai',
        mode: 'ground',
        frames: [{ mimeType: 'image/webp', capturedAtMs: 4_000, bytes: webp }],
      },
    );
    expect(g3Requests[0]!.body.extra_body).toEqual({
      google: { thinking_config: { thinking_level: 'minimal' } },
    });
  });

  it('wires Hosted synthesis visualCues -> HostedSynthesisBridge.visualGrounding through LiveSessionController and deletes block on BrowserLiveHostLink.dismissScreenCapture', async () => {
    let nowMs = 2_000;
    const clock = () => nowMs;
    const { store, courseId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const fakeVideoTrack = createFakeVideoTrack('browser', 'Lecture Slides Tab');
    let audioCallbacks: BrowserAudioSessionCallbacks | null = null;

    const audioSessionFactory = (cb: BrowserAudioSessionCallbacks): BrowserAudioSession => {
      audioCallbacks = cb;
      return {
        displayVideoTrack: fakeVideoTrack,
        displaySurface: 'browser',
        getDisplayVideoTrack: () => fakeVideoTrack,
        getDisplaySurface: () => 'browser',
        async start() {
          cb.onDisplayVideoTrack?.(fakeVideoTrack, {
            displaySurface: 'browser',
            trackLabel: fakeVideoTrack.label,
          });
        },
        pause() {},
        async resume() {},
        async stop() {
          return null;
        },
      };
    };

    let hostedEnableVisualCuesSeen = false;
    let hostedGroundCalled = false;
    const fakeHostedBridge = {
      synthesizeAudioChunk: vi.fn(async (input: { enableVisualCues?: boolean; lectureId: string; startMs: number; endMs: number }) => {
        hostedEnableVisualCuesSeen = input.enableVisualCues === true;
        return {
          verbatimTranscript: 'Look at Example 4 on screen.',
          deltas: [
            {
              type: 'insert' as const,
              afterBlockId: null,
              block: {
                id: 'blk_hosted_ex4',
                lectureId: input.lectureId,
                sortKey: 'a0',
                type: 'paragraph' as const,
                contentMd: 'Example 4: Matrix rank proof.',
                codeLang: null,
                calloutKind: null,
                audioStartMs: input.startMs,
                audioEndMs: input.endMs,
                status: 'draft' as const,
                supersededBy: null,
                revision: 2,
                updatedAt: nowMs,
              },
            },
          ],
          model: 'gemini-flash-lite-latest',
          skippedLockedBlockIds: [],
          fallbackModelUsed: null,
          visualCues: [
            {
              intent: 'question_exercise' as const,
              targetRef: 'Example 4',
              temporalHint: 'now' as const,
              anchorBlockAlias: 'blk_hosted_ex4',
              confidence: 0.94,
            },
          ],
        };
      }),
      visualGrounding: vi.fn(async (req: { mode?: string }, _signal?: unknown) => {
        if (req?.mode === 'triage') {
          return {
            action: 'visual_grounding' as const,
            lectureId: 'lec_hosted',
            mode: 'triage' as const,
            provider: 'gemini' as const,
            model: 'gemini-flash-lite-latest',
            ...makeDefaultGroundResult({
              isCapturableArtifact: false,
              visualAddsValue: false,
              artifactType: 'none_noise',
              confidence: 0.1,
            }),
          };
        }
        hostedGroundCalled = true;
        return {
          action: 'visual_grounding' as const,
          lectureId: 'lec_hosted',
          mode: 'ground' as const,
          provider: 'gemini' as const,
          model: 'gemini-2.5-flash',
          ...makeDefaultGroundResult({
            canonicalLabel: 'Example 4: Matrix Rank',
            ocrSummary: 'Show rank(AB) <= min(rank(A), rank(B)).',
          }),
        };
      }),
    };

    const customOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      groundVisual: (req, signal) =>
        fakeHostedBridge.visualGrounding(req as never, signal as never),
    });

    const controller = new LiveSessionController({
      store,
      audioSessionFactory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
      hosted: {
        isActive: () => true,
        getServiceFingerprintContext: () => ({
          serviceMode: 'hosted',
          cloudBaseUrl: 'https://cloud.example.com',
        }),
        bridge: fakeHostedBridge as never,
        onFallbackModel: () => undefined,
        classifyError: () => ({
          kind: 'network',
          retryable: true,
          retryAfterMs: null,
          userMessage: 'Network error',
          openSettingsSuggested: false,
          hostErrorCode: 'NETWORK_ERROR',
        }),
      },
      enableWebSpeechPreview: false,
      clock,
      smartCaptureOrchestrator: customOrch,
      delegate: {
        getCaptureMode: () => 'meeting',
        getCapturePreferences: () => store.getPreferences(),
        getRefinementProgressScale: () => 1,
        resetPlayer: () => undefined,
        onCaptureStateChanged: () => undefined,
        onCaptureTelemetry: () => undefined,
        onCapturePendingChange: () => undefined,
        onNotebookReset: () => undefined,
        onPlaybackReset: () => undefined,
        onBlockDeltas: () => undefined,
        onLectureListChanged: () => undefined,
        onLiveCaption: () => undefined,
        onRefinementStatus: () => undefined,
      },
    });

    const started = await controller.startCapture(courseId, 'Hosted Meeting');
    expect(started.ok).toBe(true);
    const activeLecId = started.ok ? started.lectureId : '';

    const slide = makeRichSlide(64);
    customOrch.ingestVideoFrame({
      frameId: 'vf_hosted_ex4',
      capturedAtMs: 2_000,
      width: 320,
      height: 180,
      rgba: slide.rgba,
    });
    nowMs = 3_600;
    customOrch.tick(3_600);
    await customOrch.flush();

    const wav = encodePcm16Wav(createHarmonicSpeechPcm(1.2));
    audioCallbacks!.onSpeechChunk({ wavBytes: wav, startMs: 1_500, endMs: 3_600 });
    await new Promise((r) => setTimeout(r, 20));
    await customOrch.flush();

    expect(hostedEnableVisualCuesSeen).toBe(true);
    expect(hostedGroundCalled).toBe(true);

    const blocks = store.getActiveBlocks(activeLecId);
    const scBlock = blocks.find(isScreenCaptureBlock);
    expect(scBlock).toBeDefined();
    expect(blocks[0]!.id).toBe('blk_hosted_ex4');
    expect(blocks[1]!.id).toBe(scBlock!.id);

    // Verify BrowserLiveHostLink.dismissScreenCapture removes EVEN a user_locked (post-Blur) block
    // from BOTH NotebookStore AND ProjectionCore/HostRuntime via emitNotebookReset()!
    const link = new BrowserLiveHostLink({ store, clock });
    const runtime = createHostRuntime(link);
    runtime.start();
    await runtime.submit('notebook.selectLecture', { lectureId: activeLecId });
    const parsed = parseScreenCapturePayload(scBlock!.contentMd)!;
    // Simulate Blur marking block user_locked
    await runtime.submit('notebook.editBlock', {
      lectureId: activeLecId,
      blockId: scBlock!.id,
      contentMd: serializeScreenCapturePayload({ ...parsed, redacted: true, ocrSummary: '' }),
    });
    expect(runtime.read().document.blocks.find((b) => b.id === scBlock!.id)?.status).toBe('user_locked');

    await runtime.dismissScreenCapture!(activeLecId, scBlock!.id, parsed.revisions[0]!.dHash, parsed.entityId);
    expect(store.getActiveBlocks(activeLecId).some((b) => b.id === scBlock!.id)).toBe(false);
    expect(runtime.read().document.blocks.some((b) => b.id === scBlock!.id)).toBe(false);

    runtime.dispose();
    controller.dispose();
  });

  // -------------------------------------------------------------------------
  // 14. VLM Downscaling & <= 600 KiB Cap, 0.75 Triage Threshold,
  //     isolated_stage Zoom Skip, & In-Flight supersededBy Chain Following
  // -------------------------------------------------------------------------

  it('enforces VLM triage/ground/zoom downscaling & <=600 KiB cap, 0.75 triage threshold, isolated_stage zoom skip, and strips large RGBA when real WebP exists', async () => {
    const makeValidWebp = (len: number): Uint8Array => {
      const b = new Uint8Array(len);
      b[0] = 0x52;
      b[1] = 0x49;
      b[2] = 0x46;
      b[3] = 0x46;
      b[8] = 0x57;
      b[9] = 0x45;
      b[10] = 0x42;
      b[11] = 0x50;
      return b;
    };

    // Direct defaultEncodeRegion verification on an oversized (> 600 KiB) 1920x1080 frame
    const huge1080pFrame = {
      frameId: 'vf_huge',
      capturedAtMs: 5_000,
      width: 1920,
      height: 1080,
      dHash: '0123456789abcdef',
      pHash: '0123456789abcdef',
      dText: 0.5,
      qSharp: 0.9,
      qStable: 1,
      chatterTileRatio: 0,
      nonChatterMad: 0,
      sourceKind: 'display_media' as const,
      mimeType: 'image/webp' as const,
      encodedBytes: makeValidWebp(750 * 1024),
      byteLength: 750 * 1024,
    };

    const triageEnc = await defaultEncodeRegion(huge1080pFrame, null, {
      maxWidth: VLM_TRIAGE_MAX_WIDTH,
      maxHeight: VLM_TRIAGE_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(triageEnc.width).toBeLessThanOrEqual(VLM_TRIAGE_MAX_WIDTH);
    expect(triageEnc.height).toBeLessThanOrEqual(VLM_TRIAGE_MAX_HEIGHT);
    expect(triageEnc.bytes.byteLength).toBeLessThanOrEqual(MAX_VISUAL_GROUNDING_FRAME_BYTES);

    const ground1Enc = await defaultEncodeRegion(huge1080pFrame, null, {
      maxWidth: VLM_GROUND_1_2_MAX_WIDTH,
      maxHeight: VLM_GROUND_1_2_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(ground1Enc.width).toBeLessThanOrEqual(VLM_GROUND_1_2_MAX_WIDTH);
    expect(ground1Enc.height).toBeLessThanOrEqual(VLM_GROUND_1_2_MAX_HEIGHT);
    expect(ground1Enc.bytes.byteLength).toBeLessThanOrEqual(MAX_VISUAL_GROUNDING_FRAME_BYTES);

    const ground3Enc = await defaultEncodeRegion(huge1080pFrame, null, {
      maxWidth: VLM_GROUND_3_MAX_WIDTH,
      maxHeight: VLM_GROUND_3_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(ground3Enc.width).toBeLessThanOrEqual(VLM_GROUND_3_MAX_WIDTH);
    expect(ground3Enc.height).toBeLessThanOrEqual(VLM_GROUND_3_MAX_HEIGHT);
    expect(ground3Enc.bytes.byteLength).toBeLessThanOrEqual(MAX_VISUAL_GROUNDING_FRAME_BYTES);

    const zoomEnc = await defaultEncodeRegion(huge1080pFrame, [0, 0, 1000, 1000], {
      maxWidth: VLM_ZOOM_MAX_WIDTH,
      maxHeight: VLM_ZOOM_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(zoomEnc.width).toBeLessThanOrEqual(VLM_ZOOM_MAX_WIDTH);
    expect(zoomEnc.height).toBeLessThanOrEqual(VLM_ZOOM_MAX_HEIGHT);
    expect(zoomEnc.bytes.byteLength).toBeLessThanOrEqual(MAX_VISUAL_GROUNDING_FRAME_BYTES);

    // Orchestrator integration: verify encodeRegion receives exact triage/ground/zoom caps,
    // confidence 0.70 (< 0.75) is rejected at triage, and isolated_stage skips 2-pass zoom
    let nowMs = 1_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const encodeCalls: Array<{ box: unknown; options?: EncodeRegionOptions }> = [];
    const groundModes: Array<{ mode: string; isZoom?: boolean; frames: number }> = [];
    let triageConfidence = 0.7;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      encodeRegion: async (frame, box2d, options) => {
        encodeCalls.push({ box: box2d, options });
        return defaultEncodeRegion(frame, box2d, options);
      },
      groundVisual: async (req) => {
        groundModes.push({
          mode: req.mode,
          isZoom: req.isZoomRefine,
          frames: req.frames.length,
        });
        for (const f of req.frames) {
          expect(f.bytes).toBeDefined();
          expect(f.bytes!.byteLength).toBeLessThanOrEqual(MAX_VISUAL_GROUNDING_FRAME_BYTES);
        }
        if (req.mode === 'triage') {
          return makeDefaultGroundResult({
            isCapturableArtifact: true,
            visualAddsValue: true,
            artifactType: 'quiz_poll',
            confidence: triageConfidence,
          });
        }
        return makeDefaultGroundResult({
          canonicalLabel: `Problem ${groundModes.length}`,
          ocrSummary: `Unique problem ${groundModes.length}`,
          needsZoomRefine: !req.isZoomRefine,
          visibleItemsCount: 4,
          confidence: 0.92,
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });

    // 1. Ingest a 1920x1080 frame with 320x180 sensor RGBA + real WebP encodedBytes -> ring strips rgba!
    const slide1 = makeRichSlide(11);
    const pushed1 = orchestrator.ingestVideoFrame({
      frameId: 'vf_triage_low',
      capturedAtMs: 1_000,
      width: 1920,
      height: 1080,
      rgba: slide1.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(160 * 1024),
    });
    expect(pushed1?.rgba).toBeUndefined();

    // Triage with confidence 0.70 (< 0.75) MUST reject without calling ground
    nowMs = 2_600;
    orchestrator.tick(2_600);
    await orchestrator.flush();
    expect(groundModes).toEqual([{ mode: 'triage', isZoom: undefined, frames: 1 }]);
    expect(encodeCalls[0]?.options).toEqual({
      maxWidth: VLM_TRIAGE_MAX_WIDTH,
      maxHeight: VLM_TRIAGE_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });

    // 2. Triage with confidence 0.80 (>= 0.75) passes -> ground (1 frame <= 1366x768) + 2-pass zoom (<= 1536x768)
    triageConfidence = 0.8;
    encodeCalls.length = 0;
    groundModes.length = 0;
    const slide2 = makeRichSlide(42, 1.3);
    nowMs = 10_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_triage_pass',
      capturedAtMs: 10_000,
      width: 1920,
      height: 1080,
      rgba: slide2.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(160 * 1024),
    });
    nowMs = 11_600;
    orchestrator.tick(11_600);
    await orchestrator.flush();
    expect(groundModes).toEqual([
      { mode: 'triage', isZoom: undefined, frames: 1 },
      { mode: 'ground', isZoom: undefined, frames: 1 },
      { mode: 'ground', isZoom: true, frames: 1 },
    ]);
    expect(encodeCalls[0]?.options).toEqual({
      maxWidth: VLM_TRIAGE_MAX_WIDTH,
      maxHeight: VLM_TRIAGE_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(encodeCalls[1]?.options).toEqual({
      maxWidth: VLM_GROUND_1_2_MAX_WIDTH,
      maxHeight: VLM_GROUND_1_2_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });
    expect(encodeCalls[2]?.options).toEqual({
      maxWidth: VLM_ZOOM_MAX_WIDTH,
      maxHeight: VLM_ZOOM_MAX_HEIGHT,
      maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
    });

    // 3. 3-candidate speech cue uses 1024x576 ground cap
    encodeCalls.length = 0;
    groundModes.length = 0;
    const sA = makeRichSlide(71);
    const sB = makeRichSlide(83, 1.2);
    const sC = makeRichSlide(97, 1.5);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_3c_a',
      capturedAtMs: 30_000,
      width: 1920,
      height: 1080,
      rgba: sA.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(120 * 1024),
    });
    orchestrator.ringBuffer.pinSettledScene('vf_3c_a', 30_000, 31_000, true);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_3c_b',
      capturedAtMs: 32_500,
      width: 1920,
      height: 1080,
      rgba: sB.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(120 * 1024),
    });
    orchestrator.ringBuffer.pinSettledScene('vf_3c_b', 32_500, 33_500, true);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_3c_c',
      capturedAtMs: 35_000,
      width: 1920,
      height: 1080,
      rgba: sC.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(120 * 1024),
    });
    orchestrator.ringBuffer.pinSettledScene('vf_3c_c', 35_000, 36_000, true);

    nowMs = 36_000;
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 28_000,
      chunkEndMs: 36_000,
      transcript: 'Compare all three matrices shown on the slide.',
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Three Matrices',
          temporalHint: 'past',
          utteranceOffsetMs: 35_000,
          confidence: 0.9,
        },
      ],
    });
    await orchestrator.flush();
    const ground3Call = groundModes.find((m) => m.mode === 'ground' && !m.isZoom);
    expect(ground3Call?.frames).toBe(3);
    expect(encodeCalls.slice(0, 3).map((c) => c.options)).toEqual([
      {
        maxWidth: VLM_GROUND_3_MAX_WIDTH,
        maxHeight: VLM_GROUND_3_MAX_HEIGHT,
        maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
      },
      {
        maxWidth: VLM_GROUND_3_MAX_WIDTH,
        maxHeight: VLM_GROUND_3_MAX_HEIGHT,
        maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
      },
      {
        maxWidth: VLM_GROUND_3_MAX_WIDTH,
        maxHeight: VLM_GROUND_3_MAX_HEIGHT,
        maxBytes: MAX_VISUAL_GROUNDING_FRAME_BYTES,
      },
    ]);

    // 4. isolated_stage frame NEVER runs redundant 2-pass zoom even when needsZoomRefine: true
    groundModes.length = 0;
    const isolatedSlide = makeRichSlide(131, 1.1);
    nowMs = 60_000;
    orchestrator.ingestExternalStageFrame({
      capturedAtMs: 60_000,
      width: 1920,
      height: 1080,
      rgba: isolatedSlide.rgba,
      sensorWidth: 320,
      sensorHeight: 180,
      mimeType: 'image/webp',
      encodedBytes: makeValidWebp(140 * 1024),
    });
    const manualOk = await orchestrator.triggerManualCapture(lectureId);
    expect(manualOk).toBe(true);
    expect(groundModes.some((m) => m.isZoom === true)).toBe(false);
    expect(groundModes).toEqual([{ mode: 'ground', isZoom: undefined, frames: 1 }]);

    orchestrator.dispose();
  });

  it('follows supersededBy chains inside commitNewCaptureSynchronously when Consolidation retracts anchorBlockId in-flight', async () => {
    let nowMs = 5_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();

    // Seed initial question block + a later unrelated block
    store.applyBlockDeltas(lectureId, [
      {
        type: 'insert',
        afterBlockId: null,
        block: {
          id: 'blk_live_q1',
          lectureId,
          sortKey: '',
          type: 'paragraph',
          contentMd: 'Question 1: Compute the determinant.',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 4_000,
          audioEndMs: 5_000,
          status: 'draft',
          supersededBy: null,
          revision: 1,
          updatedAt: 5_000,
        },
      },
      {
        type: 'insert',
        afterBlockId: 'blk_live_q1',
        block: {
          id: 'blk_later_note',
          lectureId,
          sortKey: '',
          type: 'paragraph',
          contentMd: 'Unrelated closing remark.',
          codeLang: null,
          calloutKind: null,
          audioStartMs: 8_000,
          audioEndMs: 9_000,
          status: 'stable',
          supersededBy: null,
          revision: 1,
          updatedAt: 9_000,
        },
      },
    ]);

    let releaseGround!: (res: SmartCaptureGroundingResult) => void;
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      groundVisual: (req) => {
        if (req.mode === 'triage') {
          return Promise.resolve(
            makeDefaultGroundResult({
              isCapturableArtifact: false,
              visualAddsValue: false,
              artifactType: 'none_noise',
              confidence: 0.1,
            }),
          );
        }
        return new Promise<SmartCaptureGroundingResult>((resolve) => {
          releaseGround = resolve;
        });
      },
    });

    orchestrator.startSession({ lectureId, displaySurface: 'browser' });
    const slide = makeRichSlide(55);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_sup_1',
      capturedAtMs: 5_000,
      width: 320,
      height: 180,
      rgba: slide.rgba,
    });
    nowMs = 6_600;
    orchestrator.tick(6_600);
    await orchestrator.flush();

    // Enqueue speech cue anchored to blk_live_q1
    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 4_000,
      chunkEndMs: 6_600,
      transcript: 'Look at Question 1 determinant.',
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Question 1',
          temporalHint: 'now',
          anchorBlockAlias: 'blk_live_q1',
          utteranceOffsetMs: 5_000,
          confidence: 0.92,
        },
      ],
    });
    await vi.waitFor(() => expect(releaseGround).toBeDefined());

    // While Stage 3 grounding is IN-FLIGHT, Consolidation supersedes blk_live_q1 -> blk_mid_q1 -> blk_final_q1!
    const liveQ1 = store.getBlocks(lectureId).find((b) => b.id === 'blk_live_q1')!;
    store.applyBlockDeltas(lectureId, [
      {
        type: 'insert',
        afterBlockId: 'blk_live_q1',
        block: {
          ...liveQ1,
          id: 'blk_mid_q1',
          status: 'retracted',
          supersededBy: 'blk_final_q1',
          revision: 2,
          updatedAt: 7_000,
        },
      },
      {
        type: 'insert',
        afterBlockId: 'blk_mid_q1',
        block: {
          ...liveQ1,
          id: 'blk_final_q1',
          contentMd: 'Question 1: Compute the determinant of A.',
          status: 'stable',
          supersededBy: null,
          revision: 3,
          updatedAt: 7_100,
        },
      },
      {
        type: 'retract',
        blockId: 'blk_live_q1',
        supersededBy: 'blk_mid_q1',
      },
    ]);

    releaseGround(
      makeDefaultGroundResult({
        canonicalLabel: 'Question 1: Determinant',
        ocrSummary: 'det(A) = ad - bc',
        confidence: 0.95,
      }),
    );
    await orchestrator.flush();

    const activeBlocks = store.getActiveBlocks(lectureId);
    const scIdx = activeBlocks.findIndex(isScreenCaptureBlock);
    const finalQ1Idx = activeBlocks.findIndex((b) => b.id === 'blk_final_q1');
    const laterIdx = activeBlocks.findIndex((b) => b.id === 'blk_later_note');

    expect(finalQ1Idx).toBeGreaterThanOrEqual(0);
    expect(scIdx).toBe(finalQ1Idx + 1);
    expect(scIdx).toBeLessThan(laterIdx);
    const payload = parseScreenCapturePayload(activeBlocks[scIdx]!.contentMd)!;
    expect(payload.anchorBlockId).toBe('blk_final_q1');

    orchestrator.dispose();
  });

  // -------------------------------------------------------------------------
  // 15. Chrome Extension Duplicate-Source Arbitration, coreDHash Correlation,
  //     Wall-Clock Alignment, Epoch Guard, Keep-Latest Queue & YouTube Flows
  // -------------------------------------------------------------------------

  // Helper: embed a 320x180 stage canvas inside a 320x180 display canvas surrounded by dark Meet/YouTube chrome
  const embedStageInChrome = (
    stage: PixelCanvas,
    rectNorm: readonly [number, number, number, number],
  ): PixelCanvas => {
    const display = createSlideCanvas(320, 180, [20, 22, 28]);
    // Draw simulated YouTube sidebar & top search chrome outside the stage rect
    drawRect(display, 0, 0, 320, 16, [38, 42, 52]);
    drawTextStrokes(display, 245, 20, 70, 150, 999, [210, 215, 225], 1.2);
    const x0 = Math.round((rectNorm[1] / 1000) * 320);
    const y0 = Math.round((rectNorm[0] / 1000) * 180);
    const x1 = Math.round((rectNorm[3] / 1000) * 320);
    const y1 = Math.round((rectNorm[2] / 1000) * 180);
    const rw = Math.max(1, x1 - x0);
    const rh = Math.max(1, y1 - y0);
    for (let y = 0; y < rh; y += 1) {
      const sy = Math.min(stage.height - 1, Math.floor((y * stage.height) / rh));
      for (let x = 0; x < rw; x += 1) {
        const sx = Math.min(stage.width - 1, Math.floor((x * stage.width) / rw));
        const srcIdx = (sy * stage.width + sx) * 4;
        const dstIdx = ((y0 + y) * 320 + (x0 + x)) * 4;
        display.rgba[dstIdx] = stage.rgba[srcIdx]!;
        display.rgba[dstIdx + 1] = stage.rgba[srcIdx + 1]!;
        display.rgba[dstIdx + 2] = stage.rgba[srcIdx + 2]!;
        display.rgba[dstIdx + 3] = 255;
      }
    }
    return display;
  };

  it('arbitrates same-tab coreDHash (incl. pre-roll YouTube ad & wallCapturedAtMs after pause/resume), prevents motion lockout, recovers soft mismatch, and protects separate PDF/IDE tabs', async () => {

    const stageRect: readonly [number, number, number, number] = [100, 40, 820, 760];
    const adSlide = makeRichSlide(301, 1.3);
    const lectureSlide = makeRichSlide(405, 1.4);
    const pdfSlide = createSlideCanvas(320, 180, [255, 255, 255]);
    drawRect(pdfSlide, 10, 10, 300, 35, [20, 20, 20]);
    drawRect(pdfSlide, 10, 120, 150, 50, [20, 20, 20]);

    const adGray = rgbaToGray320x180(adSlide.rgba, 320, 180);
    const adCoreDHash = computeDHash64FromGray(adGray.luma, 320, 180, CORE_DHASH_INNER_ROI);
    const displayAd = embedStageInChrome(adSlide, stageRect);
    const displayAdGray = rgbaToGray320x180(displayAd.rgba, 320, 180);
    const subCheck = computeSubRectDHash64(displayAdGray, stageRect, true);
    expect(subCheck.valid).toBe(true);
    expect(subCheck.lumaStdDev).toBeGreaterThanOrEqual(5);
    expect(hammingDistance64(subCheck.dHash, adCoreDHash)).toBeLessThanOrEqual(14);

    // 1. Opaque Chrome tab (`web-contents-media-stream://...`) + pre-roll YouTube ad verified via probeCoreDHash
    //    AND wallCapturedAtMs alignment even after 120s recording pause -> resume!
    let wallNowMs = 1_750_000_000_000;
    let audioElapsedMs = 10_000; // Drifted 120s behind wall clock after recording pause!
    const clock = () => wallNowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    let capturedSamplerOpts: BrowserVideoFrameSamplerOptions | null = null;
    let decodeCalls = 0;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      getAudioElapsedMs: () => audioElapsedMs,
      sleep: async () => undefined,
      decodeExternalFrame: async () => {
        decodeCalls += 1;
        return { rgba: lectureSlide.rgba, width: 320, height: 180 };
      },
      samplerFactory: (opts) => {
        capturedSamplerOpts = opts;
        return {
          start: () => undefined,
          stop: () => undefined,
          getMetrics: () => ({
            mode: 'track_processor',
            videoFramesReceived: 0,
            videoFramesClosed: 0,
            displaySurface: 'browser',
            trackLabel: opts.track.label,
            surfaceSwitchCount: 0,
            tickCount: 0,
            lockHeld: true,
          }),
        };
      },
      groundVisual: async () => makeDefaultGroundResult(),
    });

    const opaqueTrack = createFakeVideoTrack('browser', 'web-contents-media-stream://0:1');
    orchestrator.startSession({
      lectureId,
      track: opaqueTrack,
      displaySurface: 'browser',
      trackLabel: opaqueTrack.label,
    });
    expect(orchestrator.getExternalSourceState().sameTabState).toBe('unknown');

    // Display sampler delivers pre-roll YouTube ad frame at wallNowMs (while audioElapsedMs = 10_000)
    const emitDisplayFrame = (canvas: PixelCanvas) => {
      const sample: SampledVideoFrame = {
        capturedAtMs: audioElapsedMs,
        width: 1280,
        height: 720,
        rgba: canvas.rgba,
        sensorWidth: 320,
        sensorHeight: 180,
        displaySurface: 'browser',
      };
      capturedSamplerOpts!.onFrame?.(sample);
    };

    emitDisplayFrame(displayAd);
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(1);

    // Extension fires ad_started purge with probeCoreDHash + wall clock (+150ms <= 750ms)
    wallNowMs += 150;
    const purgedAd = orchestrator.handleExtensionStagePurge({
      provider: 'youtube',
      reason: 'ad_started',
      windowMs: 4_000,
      capturedAtMs: wallNowMs,
      probeCoreDHash: adCoreDHash,
      stageRectNorm: stageRect,
      stageRectReliable: true,
      probeLowMotion: true,
      captureEpoch: 1,
      videoId: 'ytVidA',
    });
    expect(purgedAd.length).toBeGreaterThanOrEqual(1);
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(0);
    expect(orchestrator.getExternalSourceState()).toMatchObject({
      sameTabState: 'verified',
      isMeetingTabTrack: true,
      extensionAdPlaying: true,
    });
    expect(orchestrator.getStatus()).toMatchObject({
      mode: 'paused',
      paused: false,
      statusMessage: 'Paused during ad',
    });
    expect(orchestrator.isAutomaticCaptureAllowed()).toBe(false);

    // Additional display_media frames during verified ad MUST NOT enter ringBuffer!
    wallNowMs += 500;
    audioElapsedMs += 500;
    emitDisplayFrame(displayAd);
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(0);

    // Ad ends -> lecture video resumes -> isolated_stage takes over with ZERO double-ingestion!
    wallNowMs += 2_500;
    audioElapsedMs += 2_500;
    orchestrator.handleExtensionCallStatus({
      inCall: true,
      provider: 'youtube',
      callCode: 'ytVidA',
      callTitle: 'Lecture A',
      videoId: 'ytVidA',
      presenting: true,
      adPlaying: false,
      stageSource: 'video',
    });
    expect(orchestrator.getStatus().mode).toBe('active');

    const lectureGray = rgbaToGray320x180(lectureSlide.rgba, 320, 180);
    const lectureCoreDHash = computeDHash64FromGray(lectureGray.luma, 320, 180, CORE_DHASH_INNER_ROI);
    const displayLecture = embedStageInChrome(lectureSlide, stageRect);
    emitDisplayFrame(displayLecture);
    const countBeforeExt = orchestrator.ringBuffer.getRingFrames().length;

    wallNowMs += 100;
    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'ext_lec_1',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: wallNowMs,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: makeWebpBytes(12),
      coreDHash: lectureCoreDHash,
      stageRectNorm: stageRect,
      stageRectReliable: true,
      nonChatterMad: 0.2,
      isSettled: true,
      captureEpoch: 2,
      videoId: 'ytVidA',
    });
    await orchestrator.flush();
    expect(decodeCalls).toBe(1);
    expect(orchestrator.getExternalSourceState().activeVisualSource).toBe('isolated_stage');
    expect(orchestrator.ringBuffer.getLatestFrame()?.sourceKind).toBe('isolated_stage');

    // While isolated_stage is active, display_media sampler.onFrame MUST NOT push duplicate frames!
    const countAfterExt = orchestrator.ringBuffer.getRingFrames().length;
    expect(countAfterExt).toBe(countBeforeExt + 1);
    wallNowMs += 500;
    audioElapsedMs += 500;
    emitDisplayFrame(displayLecture);
    expect(orchestrator.ringBuffer.getRingFrames().length).toBe(countAfterExt);

    // Motion mismatch during playing video (high nonChatterMad) MUST NOT lock out sameTabState!
    const movingFrame = embedStageInChrome(pdfSlide, stageRect);
    wallNowMs += 100;
    emitDisplayFrame(movingFrame);
    for (let i = 0; i < 4; i += 1) {
      wallNowMs += 50;
      orchestrator.handleExtensionStageHeartbeat({
        provider: 'youtube',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
        capturedAtMs: wallNowMs,
        probeCoreDHash: '0000000000000000',
        stageRectNorm: stageRect,
        stageRectReliable: true,
        probeLowMotion: false,
        nonChatterMad: 12.0,
        captureEpoch: 2,
        videoId: 'ytVidA',
      });
    }
    expect(orchestrator.getExternalSourceState().sameTabState).toBe('verified');

    // 3 consecutive settled low-motion mismatches demote soft sameTabState -> 'mismatch' & fall back to display_media!
    wallNowMs += 500;
    emitDisplayFrame(movingFrame); // second identical frame -> quickMad === 0 (< 2.5)!
    for (let i = 0; i < 3; i += 1) {
      wallNowMs += 50;
      orchestrator.handleExtensionStageHeartbeat({
        provider: 'youtube',
        presenting: true,
        adPlaying: false,
        stageSource: 'video',
        capturedAtMs: wallNowMs,
        probeCoreDHash: lectureCoreDHash,
        stageRectNorm: stageRect,
        stageRectReliable: true,
        probeLowMotion: true,
        nonChatterMad: 0.1,
        captureEpoch: 2,
        videoId: 'ytVidA',
      });
    }
    expect(orchestrator.getExternalSourceState()).toMatchObject({
      sameTabState: 'mismatch',
      hardTabMismatch: false,
      activeVisualSource: 'display_media',
    });

    // Soft mismatch recovers to 'unknown' on video switch transition!
    orchestrator.handleExtensionCallStatus({
      inCall: true,
      provider: 'youtube',
      callCode: 'ytVidB',
      callTitle: 'Lecture B',
      videoId: 'ytVidB',
      presenting: true,
      adPlaying: false,
      stageSource: 'video',
    });
    expect(orchestrator.getExternalSourceState().sameTabState).toBe('unknown');

    // 2. Separate PDF/IDE tab (hardTabMismatch via human label OR getCaptureHandle().origin OR window surface)
    //    is 100% protected from background Meet/YouTube frames, presenting: false, adPlaying: true, and purges!
    const pdfTrack = Object.assign(
      createFakeVideoTrack('browser', 'Homework 3.pdf - Google Chrome'),
      { getCaptureHandle: () => ({ origin: 'https://docs.example.edu' }) },
    );
    orchestrator.startSession({
      lectureId,
      track: pdfTrack,
      displaySurface: 'browser',
      trackLabel: pdfTrack.label,
    });
    expect(orchestrator.getExternalSourceState()).toMatchObject({
      hardTabMismatch: true,
      sameTabState: 'mismatch',
      isMeetingTabTrack: false,
    });
    decodeCalls = 0;
    emitDisplayFrame(pdfSlide);
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(1);

    // Background YouTube frame -> DROPPED with 0ms decode cost!
    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'bg_yt_hijack',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: wallNowMs,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: makeWebpBytes(9),
      coreDHash: lectureCoreDHash,
      stageRectNorm: stageRect,
      stageRectReliable: true,
      isSettled: true,
    });
    await orchestrator.flush();
    expect(decodeCalls).toBe(0);
    expect(orchestrator.ringBuffer.getLatestFrame()?.sourceKind).toBe('display_media');

    // Background Meet presenting: false + YouTube adPlaying: true + 90s video_switched purge -> ALL IGNORED!
    orchestrator.handleExtensionCallStatus({
      inCall: true,
      provider: 'meet',
      callCode: 'abc-defg-hij',
      callTitle: 'Meet - abc-defg-hij',
      videoId: null,
      presenting: false,
      adPlaying: true,
      stageSource: 'none',
    });
    expect(orchestrator.isAutomaticCaptureAllowed()).toBe(true);
    expect(orchestrator.getStatus().mode).toBe('active');

    const ignoredPurge = orchestrator.handleExtensionStagePurge({
      provider: 'youtube',
      reason: 'video_switched',
      windowMs: 90_000,
      capturedAtMs: wallNowMs,
      probeCoreDHash: null,
      stageRectNorm: null,
      stageRectReliable: false,
      probeLowMotion: false,
      captureEpoch: 5,
      videoId: 'ytVidC',
    });
    expect(ignoredPurge).toEqual([]);
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(1);

    // 3. Expanded MEETING_TAB_LABEL_RE recognizes real Chrome Meet code titles (`Meet - xxx-xxxx-xxx`), YouTube, and Teams
    for (const label of [
      'Meet - abc-defg-hij',
      'Meet – xyz-pqrs-tuv',
      'Linear Algebra - YouTube',
      'Microsoft Teams | teams.cloud.microsoft',
    ]) {
      const track = createFakeVideoTrack('browser', label);
      orchestrator.startSession({ lectureId, track, displaySurface: 'browser', trackLabel: label });
      expect(orchestrator.getExternalSourceState().sameTabState, label).toBe('verified');
      expect(orchestrator.getExternalSourceState().isMeetingTabTrack, label).toBe(true);
    }

    orchestrator.dispose();
  });

  it('guards async decodeExternalFrame with monotonic externalCaptureEpoch, keeps latest frame on single-flight queue, drives enableExternalClockTimer for static slides, and wipes 90s ring on YouTube SPA switch', async () => {
    let nowMs = 5_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();

    const slideA = makeRichSlide(501);
    const slideB = makeRichSlide(502);
    const slideC = makeRichSlide(503);

    const decodeOrder: number[] = [];
    let releaseFirstDecode!: () => void;
    const firstDecodeReady = new Promise<void>((resolve) => {
      releaseFirstDecode = resolve;
    });
    let firstDecodeStarted!: () => void;
    const waitFirstDecodeStarted = new Promise<void>((resolve) => {
      firstDecodeStarted = resolve;
    });

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      enableExternalClockTimer: false, // Default false: zero dangling timers!
      decodeExternalFrame: async (bytes) => {
        const tag = bytes[12] ?? 0;
        decodeOrder.push(tag);
        if (tag === 1) {
          firstDecodeStarted();
          await firstDecodeReady;
          return { rgba: slideA.rgba, width: 320, height: 180 };
        }
        if (tag === 2) return { rgba: slideB.rgba, width: 320, height: 180 };
        return { rgba: slideC.rgba, width: 320, height: 180 };
      },
      groundVisual: async () => makeDefaultGroundResult(),
    });

    const taggedWebp = (tag: number): Uint8Array => {
      const b = makeWebpBytes(tag);
      b[12] = tag;
      return b;
    };

    orchestrator.startSession({ lectureId, displaySurface: 'browser', isMeetingTabTrack: true });

    // A. Keep-latest single-flight decode queue: send frames 1, 2, 3 while frame 1 is in-flight -> frame 2 dropped, frame 3 decoded!
    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'f1',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: 5_000,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: taggedWebp(1),
    });
    await waitFirstDecodeStarted;

    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'f2_dropped',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: 5_500,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: taggedWebp(2),
    });
    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'f3_kept_latest',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: 6_000,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: taggedWebp(3),
    });

    releaseFirstDecode();
    await orchestrator.flush();
    expect(decodeOrder).toEqual([1, 3]);
    expect(orchestrator.ringBuffer.getRingFrames().map((f) => f.frameId)).toEqual([
      'f1',
      'f3_kept_latest',
    ]);

    // B. Monotonic externalCaptureEpoch drops stale in-flight decode after YouTube SPA 90s video_switched purge!
    let releaseStaleDecode!: () => void;
    let staleStarted!: () => void;
    const waitStaleStarted = new Promise<void>((resolve) => {
      staleStarted = resolve;
    });
    const epochOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      sleep: async () => undefined,
      decodeExternalFrame: async () => {
        staleStarted();
        await new Promise<void>((resolve) => {
          releaseStaleDecode = resolve;
        });
        return { rgba: slideA.rgba, width: 320, height: 180 };
      },
      groundVisual: async () => makeDefaultGroundResult(),
    });
    epochOrch.startSession({ lectureId, displaySurface: 'browser', isMeetingTabTrack: true });
    // Seed an earlier frame from Video A
    epochOrch.ingestExternalStageFrame({
      capturedAtMs: 2_000,
      width: 320,
      height: 180,
      rgba: slideB.rgba,
    });
    expect(epochOrch.ringBuffer.getRingFrames()).toHaveLength(1);

    // Start decoding another Video A frame, then fire YouTube SPA video_switched 90s purge BEFORE decode finishes!
    epochOrch.ingestExternalEncodedStageFrame({
      frameId: 'video_a_inflight',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: 5_000,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: taggedWebp(9),
      videoId: 'vidA',
    });
    await waitStaleStarted;

    nowMs = 6_000;
    const wiped = epochOrch.handleExtensionStagePurge({
      provider: 'youtube',
      reason: 'video_switched',
      windowMs: 90_000,
      capturedAtMs: 6_000,
      probeCoreDHash: null,
      stageRectNorm: null,
      stageRectReliable: false,
      probeLowMotion: false,
      captureEpoch: 2,
      videoId: 'vidB',
    });
    expect(wiped).toHaveLength(1);
    expect(epochOrch.ringBuffer.getRingFrames()).toHaveLength(0);

    // Complete stale decode -> MUST be discarded by externalCaptureEpoch so ZERO Video A frames leak into Video B!
    releaseStaleDecode();
    await epochOrch.flush();
    expect(epochOrch.ringBuffer.getRingFrames()).toHaveLength(0);
    epochOrch.dispose();

    // C. Static-slide enableExternalClockTimer settles a static slide when sampler === null and cleans up cleanly
    vi.useFakeTimers();
    try {
      let timerNow = 1_000;
      const timerOrch = new SmartCaptureOrchestrator({
        store,
        onBlockDeltas: () => undefined,
        storage: assetStore,
        clock: () => timerNow,
        enableExternalClockTimer: true,
        groundVisual: async () =>
          makeDefaultGroundResult({
            isCapturableArtifact: false,
            visualAddsValue: false,
            artifactType: 'none_noise',
            confidence: 0.1,
          }),
      });
      timerOrch.startSession({ lectureId, displaySurface: 'browser', isMeetingTabTrack: true });
      timerOrch.ingestExternalStageFrame({
        capturedAtMs: 1_000,
        width: 320,
        height: 180,
        rgba: slideC.rgba,
      });
      expect(timerOrch.ringBuffer.getPinnedScenes()).toHaveLength(0);

      // Advance fake clock 1.5s -> internal 500ms tick settles & pins static slide automatically!
      timerNow += 500;
      await vi.advanceTimersByTimeAsync(500);
      timerNow += 500;
      await vi.advanceTimersByTimeAsync(500);
      timerNow += 500;
      await vi.advanceTimersByTimeAsync(500);

      expect(timerOrch.ringBuffer.getPinnedScenes().length).toBeGreaterThanOrEqual(1);
      timerOrch.stopSession(lectureId);
      expect(vi.getTimerCount()).toBe(0);
      timerOrch.dispose();
    } finally {
      vi.useRealTimers();
    }

    orchestrator.dispose();
  });

  it('activates SmartCaptureOrchestrator in LiveSessionController during audio-only RECORDING when extension isolated_stage is live with resolvedTrack === null', async () => {
    const nowMs = 1_000;
    const clock = () => nowMs;
    const { store, courseId } = createTestStore(clock);

    // Audio-only session with resolvedTrack === null (e.g. mic mode in Side Panel)
    const audioOnlyFactory = (): BrowserAudioSession => ({
      async start() {},
      pause() {},
      async resume() {},
      async stop() {
        return null;
      },
    });

    const controller = new LiveSessionController({
      store,
      audioSessionFactory: audioOnlyFactory,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: vi.fn(),
      },
      enableWebSpeechPreview: false,
      clock,
      delegate: {
        getCaptureMode: () => 'mic',
        getCapturePreferences: () => store.getPreferences(),
        getRefinementProgressScale: () => 1,
        resetPlayer: () => undefined,
        onCaptureStateChanged: () => undefined,
        onCaptureTelemetry: () => undefined,
        onCapturePendingChange: () => undefined,
        onNotebookReset: () => undefined,
        onPlaybackReset: () => undefined,
        onBlockDeltas: () => undefined,
        onLectureListChanged: () => undefined,
        onLiveCaption: () => undefined,
        onRefinementStatus: () => undefined,
      },
    });

    const started = await controller.startCapture(courseId, 'YouTube Mic Mode');
    expect(started.ok).toBe(true);
    expect(controller.getSmartCaptureStatus().available).toBe(false);

    // Extension YouTube status arrives during RECORDING -> auto-starts SmartCaptureOrchestrator!
    controller.handleExternalStageStatus({
      inCall: true,
      provider: 'youtube',
      callCode: 'ytAudioOnly1',
      callTitle: 'MIT 18.06 Lecture 1',
      videoId: 'ytAudioOnly1',
      presenting: true,
      adPlaying: false,
      stageSource: 'video',
    });
    expect(controller.getSmartCaptureStatus()).toMatchObject({
      available: true,
      mode: 'active',
      displaySurface: 'browser',
    });

    controller.dispose();
  });

  it('verifies a static slide or paused video across a 2500ms display_media repaint gap without promoting a mismatched static tab', async () => {
    let wallNowMs = 1_710_000_000_000;
    let audioElapsedMs = 5_000;
    const clock = () => wallNowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();

    const staticSlide = makeRichSlide(601, 1.3);
    const otherTabSlide = createSlideCanvas(320, 180, [255, 255, 255]);
    drawRect(otherTabSlide, 10, 10, 300, 35, [20, 20, 20]);
    drawRect(otherTabSlide, 10, 120, 150, 50, [20, 20, 20]);
    const stageRect: [number, number, number, number] = [100, 60, 820, 760];
    const displayMatching = embedStageInChrome(staticSlide, stageRect);
    const displayMismatched = embedStageInChrome(otherTabSlide, stageRect);

    const staticGray = rgbaToGray320x180(staticSlide.rgba, 320, 180);
    const staticCoreDHash = computeDHash64FromGray(staticGray.luma, 320, 180, CORE_DHASH_INNER_ROI);
    const mismatchSub = computeSubRectDHash64(
      rgbaToGray320x180(displayMismatched.rgba, 320, 180),
      stageRect,
      true,
    );
    expect(hammingDistance64(mismatchSub.dHash, staticCoreDHash)).toBeGreaterThan(14);

    let capturedSamplerOpts: BrowserVideoFrameSamplerOptions | null = null;
    let decodeCalls = 0;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      getAudioElapsedMs: () => audioElapsedMs,
      sleep: async () => undefined,
      decodeExternalFrame: async () => {
        decodeCalls += 1;
        return { rgba: staticSlide.rgba, width: 320, height: 180 };
      },
      samplerFactory: (opts) => {
        capturedSamplerOpts = opts;
        return {
          start: () => undefined,
          stop: () => undefined,
          getMetrics: () => ({
            mode: 'track_processor',
            videoFramesReceived: 0,
            videoFramesClosed: 0,
            displaySurface: 'browser',
            trackLabel: opts.track.label,
            surfaceSwitchCount: 0,
            tickCount: 0,
            lockHeld: true,
          }),
        };
      },
      groundVisual: async () => makeDefaultGroundResult(),
    });

    const emitDisplayFrame = (canvas: PixelCanvas) => {
      capturedSamplerOpts!.onFrame?.({
        capturedAtMs: audioElapsedMs,
        width: 1280,
        height: 720,
        rgba: canvas.rgba,
        sensorWidth: 320,
        sensorHeight: 180,
        displaySurface: 'browser',
      });
    };

    // 1. Static matching slide on opaque tab: display_media emits once, then zero repaints for 2_500ms!
    const opaqueTrack = createFakeVideoTrack('browser', 'web-contents-media-stream://0:42');
    orchestrator.startSession({
      lectureId,
      track: opaqueTrack,
      displaySurface: 'browser',
      trackLabel: opaqueTrack.label,
    });
    expect(orchestrator.getExternalSourceState().sameTabState).toBe('unknown');

    emitDisplayFrame(displayMatching);
    // Advance 2_500ms with zero display_media repaints -> exceeds 750ms strict window
    wallNowMs += 2_500;
    audioElapsedMs += 2_500;

    orchestrator.ingestExternalEncodedStageFrame({
      frameId: 'static_gap_frame_1',
      provider: 'youtube',
      stageSource: 'video',
      capturedAtMs: wallNowMs,
      width: 1280,
      height: 720,
      mimeType: 'image/webp',
      encodedBytes: makeWebpBytes(33),
      coreDHash: staticCoreDHash,
      stageRectNorm: stageRect,
      stageRectReliable: true,
      nonChatterMad: 0.1,
      isSettled: true,
      captureEpoch: 1,
      videoId: 'ytStaticGap',
    });
    await orchestrator.flush();

    expect(orchestrator.getExternalSourceState()).toMatchObject({
      sameTabState: 'verified',
      isMeetingTabTrack: true,
      activeVisualSource: 'isolated_stage',
    });
    expect(decodeCalls).toBe(1);
    expect(orchestrator.ringBuffer.getLatestFrame()?.frameId).toBe('static_gap_frame_1');

    // 2. Mismatched static tab across a 2_500ms repaint gap MUST NOT promote and MUST NOT add mismatch strikes!
    decodeCalls = 0;
    orchestrator.startSession({
      lectureId,
      track: opaqueTrack,
      displaySurface: 'browser',
      trackLabel: opaqueTrack.label,
    });
    emitDisplayFrame(displayMismatched);
    wallNowMs += 2_500;
    audioElapsedMs += 2_500;

    for (let i = 0; i < 3; i += 1) {
      orchestrator.ingestExternalEncodedStageFrame({
        frameId: `mismatched_static_${i}`,
        provider: 'youtube',
        stageSource: 'video',
        capturedAtMs: wallNowMs + i * 200,
        width: 1280,
        height: 720,
        mimeType: 'image/webp',
        encodedBytes: makeWebpBytes(40 + i),
        coreDHash: staticCoreDHash,
        stageRectNorm: stageRect,
        stageRectReliable: true,
        nonChatterMad: 0.1,
        isSettled: true,
        captureEpoch: 2,
        videoId: 'ytStaticGap',
      });
    }
    await orchestrator.flush();
    expect(decodeCalls).toBe(0);
    expect(orchestrator.getExternalSourceState()).toMatchObject({
      sameTabState: 'unknown',
      isMeetingTabTrack: false,
      activeVisualSource: 'display_media',
    });

    orchestrator.dispose();
  });

  it('evicts pre-verification pre-roll YouTube ad frames from VisualRingBuffer when first adPlaying heartbeat verifies opaque tab', () => {
    let wallNowMs = 1_710_000_500_000;
    let audioElapsedMs = 8_000;
    const clock = () => wallNowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();

    const preRollAd = makeRichSlide(701, 1.3);
    const stageRect: [number, number, number, number] = [100, 40, 820, 760];
    const displayAd = embedStageInChrome(preRollAd, stageRect);
    const adGray = rgbaToGray320x180(preRollAd.rgba, 320, 180);
    const adCoreDHash = computeDHash64FromGray(adGray.luma, 320, 180, CORE_DHASH_INNER_ROI);
    const adSubCheck = computeSubRectDHash64(
      rgbaToGray320x180(displayAd.rgba, 320, 180),
      stageRect,
      true,
    );
    expect(adSubCheck.valid).toBe(true);
    expect(hammingDistance64(adSubCheck.dHash, adCoreDHash)).toBeLessThanOrEqual(14);

    let capturedSamplerOpts: BrowserVideoFrameSamplerOptions | null = null;
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      getAudioElapsedMs: () => audioElapsedMs,
      sleep: async () => undefined,
      samplerFactory: (opts) => {
        capturedSamplerOpts = opts;
        return {
          start: () => undefined,
          stop: () => undefined,
          getMetrics: () => ({
            mode: 'track_processor',
            videoFramesReceived: 0,
            videoFramesClosed: 0,
            displaySurface: 'browser',
            trackLabel: opts.track.label,
            surfaceSwitchCount: 0,
            tickCount: 0,
            lockHeld: true,
          }),
        };
      },
      groundVisual: async () => makeDefaultGroundResult(),
    });

    const opaqueTrack = createFakeVideoTrack('browser', 'web-contents-media-stream://0:99');
    orchestrator.startSession({
      lectureId,
      track: opaqueTrack,
      displaySurface: 'browser',
      trackLabel: opaqueTrack.label,
    });
    expect(orchestrator.getExternalSourceState().isMeetingTabTrack).toBe(false);

    // Pre-roll ad is ALREADY playing when recording begins: display_media ingests 2 ad frames before heartbeat!
    for (let i = 0; i < 2; i += 1) {
      capturedSamplerOpts!.onFrame?.({
        capturedAtMs: audioElapsedMs,
        width: 1280,
        height: 720,
        rgba: displayAd.rgba,
        sensorWidth: 320,
        sensorHeight: 180,
        displaySurface: 'browser',
      });
      wallNowMs += 200;
      audioElapsedMs += 200;
    }
    expect(orchestrator.ringBuffer.getRingFrames().length).toBeGreaterThanOrEqual(1);

    // First MEET_STAGE_HEARTBEAT arrives with adPlaying: true and matching probeCoreDHash -> verifies same tab AND purges residue!
    orchestrator.handleExtensionStageHeartbeat({
      provider: 'youtube',
      presenting: false,
      adPlaying: true,
      stageSource: 'none',
      capturedAtMs: wallNowMs,
      probeCoreDHash: adCoreDHash,
      stageRectNorm: stageRect,
      stageRectReliable: true,
      probeLowMotion: true,
      nonChatterMad: 0.1,
      captureEpoch: 1,
      videoId: 'ytPreRoll1',
    });

    expect(orchestrator.getExternalSourceState()).toMatchObject({
      sameTabState: 'verified',
      isMeetingTabTrack: true,
      extensionAdPlaying: true,
    });
    expect(orchestrator.ringBuffer.getRingFrames()).toHaveLength(0);
    expect(orchestrator.getStatus()).toMatchObject({
      mode: 'paused',
      paused: false,
      statusMessage: 'Paused during ad',
    });

    orchestrator.dispose();
  });

  it('aborts in-flight automatic tickets via isTicketStale when paused, switched to monitor, or ad starts mid-flight (H2)', async () => {
    let nowMs = 1_710_000_900_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const slide = makeRichSlide(808, 1.4);

    let resolveGround!: (res: SmartCaptureGroundingResult) => void;
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      getAudioElapsedMs: () => 5_000,
      sleep: async () => undefined,
      groundVisual: async () =>
        new Promise<SmartCaptureGroundingResult>((resolve) => {
          resolveGround = resolve;
        }),
    });

    orchestrator.startSession({
      lectureId,
      displaySurface: 'browser',
      trackLabel: 'Google Meet',
      isMeetingTabTrack: true,
    });
    orchestrator.ingestVideoFrame({
      capturedAtMs: 4_500,
      width: 320,
      height: 180,
      rgba: slide.rgba,
      displaySurface: 'browser',
    });

    orchestrator.onSpeechChunkCommitted({
      lectureId,
      chunkStartMs: 3_000,
      chunkEndMs: 5_000,
      transcript: 'Look at question 1',
      visualCues: [
        {
          intent: 'question_exercise',
          targetRef: 'Question 1',
          temporalHint: 'now',
          confidence: 0.95,
        },
      ],
    });
    await vi.waitFor(() => expect(typeof resolveGround).toBe('function'));

    // User clicks Pause while VLM grounding is in-flight -> ticket becomes stale and MUST NOT commit!
    orchestrator.setPaused(true);
    resolveGround(makeDefaultGroundResult({ canonicalLabel: 'Should Not Commit' }));
    await orchestrator.flush();

    expect(store.getActiveBlocks(lectureId)).toHaveLength(0);
    expect(assetStore.assets.size).toBe(0);
    orchestrator.dispose();
  });

  it('removes blurred screen_capture entities from VLM activeEntities and ROI tracking on notebook.editBlock and defensively prunes user_locked/redacted blocks', async () => {
    let nowMs = 1_710_002_000_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const observedCalls: Array<{
      mode: 'triage' | 'ground';
      activeEntities: readonly { entityId: string; canonicalLabel: string }[];
    }> = [];

    let groundSeq = 0;
    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      getAudioElapsedMs: () => nowMs - 1_710_002_000_000,
      sleep: async () => undefined,
      groundVisual: async (req) => {
        observedCalls.push({
          mode: req.mode,
          activeEntities: (req.activeEntities ?? []).map((e) => ({
            entityId: e.entityId,
            canonicalLabel: e.canonicalLabel,
          })),
        });
        if (req.mode === 'triage') {
          return makeDefaultGroundResult({
            visualAddsValue: false,
            isCapturableArtifact: false,
            artifactType: 'none_noise',
          });
        }
        groundSeq += 1;
        return makeDefaultGroundResult({
          canonicalLabel:
            groundSeq === 1
              ? 'Confidential Payroll Table 99182'
              : groundSeq === 2
                ? 'Private Medical Chart 44210'
                : `Safe Follow-Up Slide ${groundSeq}`,
          ocrSummary: `OCR details ${groundSeq}`,
          targetBox2d: [120, 80, 620, 880],
        });
      },
    });

    const hostLink = new BrowserLiveHostLink({
      store,
      clock,
      smartCaptureOrchestrator: orchestrator,
    });

    orchestrator.startSession({
      lectureId,
      displaySurface: 'browser',
      trackLabel: 'Google Meet',
      isMeetingTabTrack: true,
    });

    // 1. Capture sensitive entity #1 via manual snap
    const slide1 = createSlideCanvas(320, 180);
    drawTextStrokes(slide1, 30, 30, 240, 30, 101, [15, 23, 42], 1.1);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_blur_1',
      capturedAtMs: 4_000,
      width: 320,
      height: 180,
      rgba: slide1.rgba,
      displaySurface: 'browser',
    });
    nowMs += 2_000;
    orchestrator.tick(nowMs);
    await orchestrator.triggerManualCapture(lectureId);

    const block1 = store.getActiveBlocks(lectureId).find(isScreenCaptureBlock)!;
    expect(block1).toBeDefined();
    const payload1 = parseScreenCapturePayload(block1.contentMd)!;
    expect(payload1.title).toBe('Confidential Payroll Table 99182');
    expect(orchestrator.getMetrics().activeEntityCount).toBe(1);

    // 2. User clicks Blur -> BrowserLiveHostLink handles notebook.editBlock with redacted: true
    hostLink.send({
      frame: 'intent_req',
      intentId: 'i_blur_cap_1',
      domain: 'notebook',
      op: 'notebook.editBlock',
      payload: {
        lectureId,
        blockId: block1.id,
        type: 'code',
        codeLang: SCREEN_CAPTURE_CODE_LANG,
        contentMd: serializeScreenCapturePayload({
          ...payload1,
          title: 'Blurred screen capture',
          ocrSummary: '',
          redacted: true,
        }),
      },
    });
    expect(orchestrator.getMetrics().activeEntityCount).toBe(0);

    // 3. Heavy ink growth inside entity #1's former ROI MUST NOT spawn any ROI ground VLM ticket!
    const groundsBeforeRoi = groundSeq;
    nowMs += 25_000;
    const slide1Heavy = createSlideCanvas(320, 180);
    slide1Heavy.rgba.set(slide1.rgba);
    drawTextStrokes(slide1Heavy, 30, 70, 240, 70, 202, [15, 23, 42], 1.8);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_blur_1_ink',
      capturedAtMs: 29_000,
      width: 320,
      height: 180,
      rgba: slide1Heavy.rgba,
      displaySurface: 'browser',
    });
    nowMs += 4_000;
    orchestrator.tick(nowMs);
    await orchestrator.flush();
    expect(groundSeq).toBe(groundsBeforeRoi);

    // 4. Subsequent capture #2 MUST NOT leak entity #1's pre-Blur canonicalLabel in activeEntities!
    nowMs += 2_000;
    const slide2 = createSlideCanvas(320, 180);
    drawTextStrokes(slide2, 40, 110, 260, 110, 303, [20, 60, 140], 1.3);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_blur_2',
      capturedAtMs: 35_000,
      width: 320,
      height: 180,
      rgba: slide2.rgba,
      displaySurface: 'browser',
    });
    nowMs += 2_000;
    orchestrator.tick(nowMs);
    await orchestrator.triggerManualCapture(lectureId);

    expect(groundSeq).toBe(2);
    const groundCallsAfter2 = observedCalls.filter((c) => c.mode === 'ground');
    expect(groundCallsAfter2[1]!.activeEntities).toEqual([]);

    const block2 = store
      .getActiveBlocks(lectureId)
      .filter(isScreenCaptureBlock)
      .find((b) => b.id !== block1.id)!;
    const payload2 = parseScreenCapturePayload(block2.contentMd)!;
    expect(payload2.title).toBe('Private Medical Chart 44210');
    expect(orchestrator.getMetrics().activeEntityCount).toBe(1);

    // 5. Defensive live-block guard: mutate block #2 directly in NotebookStore to user_locked + redacted
    //    WITHOUT calling notifyCaptureRedacted -> both ROI evaluation AND selectHybridTop8Entities MUST skip & prune it!
    store.applyUserEditBlock({
      lectureId,
      blockId: block2.id,
      type: 'code',
      codeLang: SCREEN_CAPTURE_CODE_LANG,
      contentMd: serializeScreenCapturePayload({
        ...payload2,
        title: 'Blurred screen capture',
        ocrSummary: '',
        redacted: true,
      }),
    });

    // Ink growth in block #2's ROI must NOT trigger ROI ground VLM ticket (defensively pruned!)
    nowMs += 25_000;
    const slide2Heavy = createSlideCanvas(320, 180);
    slide2Heavy.rgba.set(slide2.rgba);
    drawTextStrokes(slide2Heavy, 40, 140, 260, 140, 404, [20, 60, 140], 1.8);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_blur_2_ink',
      capturedAtMs: 62_000,
      width: 320,
      height: 180,
      rgba: slide2Heavy.rgba,
      displaySurface: 'browser',
    });
    nowMs += 4_000;
    orchestrator.tick(nowMs);
    await orchestrator.flush();
    expect(groundSeq).toBe(2);
    expect(orchestrator.getMetrics().activeEntityCount).toBe(0);

    // Next VLM call #3 receives ZERO leaked labels from either redacted block!
    nowMs += 2_000;
    const slide3 = createSlideCanvas(320, 180);
    drawTextStrokes(slide3, 50, 45, 250, 130, 505, [120, 30, 30], 1.2);
    orchestrator.ingestVideoFrame({
      frameId: 'vf_blur_3',
      capturedAtMs: 68_000,
      width: 320,
      height: 180,
      rgba: slide3.rgba,
      displaySurface: 'browser',
    });
    nowMs += 2_000;
    orchestrator.tick(nowMs);
    await orchestrator.triggerManualCapture(lectureId);

    expect(groundSeq).toBe(3);
    for (const call of observedCalls) {
      for (const entity of call.activeEntities) {
        expect(entity.canonicalLabel).not.toContain('Confidential Payroll');
        expect(entity.canonicalLabel).not.toContain('Private Medical');
      }
    }

    hostLink.dispose();
  });

  it('grabs an on-demand frame for Snap Now on a static screen and gracefully commits full-frame capture if VLM fails or returns none_noise', async () => {
    let nowMs = 10_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const assetStore = createInMemoryAssetStore();
    const slide1 = makeRichSlide(33);
    const slide2 = makeRichSlide(44);
    let mode: 'vlm_error' | 'vlm_none_noise' = 'vlm_error';
    let onDemandCalls = 0;

    const fakeTrack = {
      readyState: 'live',
      muted: false,
      label: 'Phone screen',
      getSettings: () => ({ displaySurface: 'window' as const }),
    } as unknown as MediaStreamTrack;

    const orchestrator = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: assetStore,
      clock,
      samplerFactory: () => ({
        start: () => undefined,
        stop: () => undefined,
        getMetrics: () => ({
          mode: 'track_processor',
          videoFramesReceived: 0,
          videoFramesClosed: 0,
          displaySurface: 'window',
          trackLabel: 'Phone screen',
          surfaceSwitchCount: 0,
          tickCount: 0,
          lockHeld: false,
        }),
        captureFrameNow: async () => {
          onDemandCalls += 1;
          const src = onDemandCalls === 1 ? slide1 : slide2;
          return {
            capturedAtMs: nowMs,
            width: 320,
            height: 180,
            rgba: src.rgba,
            displaySurface: 'window',
          };
        },
      }),
      groundVisual: async () => {
        if (mode === 'vlm_error') {
          throw new Error('HTTP 502 SYNTHESIS_UNAVAILABLE');
        }
        return makeDefaultGroundResult({
          isCapturableArtifact: false,
          visualAddsValue: false,
          artifactType: 'none_noise',
          canonicalLabel: 'noise',
          confidence: 0.2,
        });
      },
    });

    // 1. Static screen has 0 frames in ringBuffer -> Snap Now grabs on-demand frame & falls back cleanly on VLM 502!
    orchestrator.startSession({
      lectureId,
      track: fakeTrack,
      displaySurface: 'window',
      trackLabel: 'Phone screen',
    });
    expect(orchestrator.ringBuffer.getLatestFrame()).toBeNull();

    const firstOk = await orchestrator.triggerManualCapture(lectureId);
    expect(firstOk).toBe(true);
    expect(onDemandCalls).toBe(1);
    const blocksAfterFirst = store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock);
    expect(blocksAfterFirst).toHaveLength(1);
    const firstPayload = parseScreenCapturePayload(blocksAfterFirst[0]!.contentMd)!;
    expect(firstPayload.title).toBe('Captured screen');
    expect(firstPayload.artifactType).toBe('slide_summary');
    expect(firstPayload.revisions[0]!.stageBox2d).toEqual([0, 0, 1000, 1000]);
    expect(firstPayload.revisions[0]!.targetBox2d).toEqual([0, 0, 1000, 1000]);

    // 2. When VLM succeeds but classifies screen as none_noise / visualAddsValue=false, explicit Snap Now STILL commits!
    mode = 'vlm_none_noise';
    nowMs += 5_000;
    orchestrator.ingestVideoFrame({
      frameId: 'vf_manual_noise',
      capturedAtMs: nowMs,
      width: 320,
      height: 180,
      rgba: slide2.rgba,
      displaySurface: 'window',
    });
    const secondOk = await orchestrator.triggerManualCapture(lectureId);
    expect(secondOk).toBe(true);
    const blocksAfterSecond = store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock);
    expect(blocksAfterSecond).toHaveLength(2);
    const secondPayload = parseScreenCapturePayload(blocksAfterSecond[1]!.contentMd)!;
    expect(secondPayload.title).toBe('Captured screen');

    // 3. Even if matched block was user_locked earlier, explicit Snap Now creates a fresh block instead of returning false!
    store.applyUserEditBlock({
      lectureId,
      blockId: blocksAfterSecond[1]!.id,
      contentMd: blocksAfterSecond[1]!.contentMd,
    });
    nowMs += 5_000;
    const thirdOk = await orchestrator.triggerManualCapture(lectureId);
    expect(thirdOk).toBe(true);
    expect(store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock)).toHaveLength(3);

    orchestrator.dispose();
  });

  it('never stays stuck in Capturing screen / Snapping when captureFrameNow, groundVisual, or IDB storage hangs indefinitely', async () => {
    let nowMs = 20_000;
    const clock = () => nowMs;
    const { store, lectureId } = createTestStore(clock);
    const slide = makeRichSlide(66);
    const fakeTrack = {
      readyState: 'live',
      muted: false,
      label: 'Phone screen',
      getSettings: () => ({ displaySurface: 'window' as const }),
    } as unknown as MediaStreamTrack;

    // 1. Hanging sampler.captureFrameNow() MUST time out cleanly instead of hanging Snap Now forever!
    const hangingFrameOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: createInMemoryAssetStore(),
      clock,
      manualFrameGrabTimeoutMs: 40,
      samplerFactory: () => ({
        start: () => undefined,
        stop: () => undefined,
        getMetrics: () => ({
          mode: 'track_processor',
          videoFramesReceived: 0,
          videoFramesClosed: 0,
          displaySurface: 'window',
          trackLabel: 'Phone screen',
          surfaceSwitchCount: 0,
          tickCount: 0,
          lockHeld: false,
        }),
        captureFrameNow: () => new Promise(() => undefined), // never resolves
      }),
      groundVisual: async () => makeDefaultGroundResult(),
    });
    hangingFrameOrch.startSession({
      lectureId,
      track: fakeTrack,
      displaySurface: 'window',
      trackLabel: 'Phone screen',
    });
    const frameTimeoutRes = await Promise.race([
      hangingFrameOrch.triggerManualCapture(lectureId),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 350)),
    ]);
    expect(frameTimeoutRes).toBe(false);
    expect(hangingFrameOrch.getStatus().capturing).toBe(false);
    hangingFrameOrch.dispose();

    // 2. Hanging groundVisual() (e.g. stalled Hosted fetch) MUST abort after manual VLM timeout and commit full-frame fallback!
    let abortedByTimeout = false;
    const hangingVlmOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: createInMemoryAssetStore(),
      clock,
      manualVisionTimeoutMs: 50,
      groundVisual: (_req, signal) =>
        new Promise<SmartCaptureGroundingResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            abortedByTimeout = true;
            const err = new Error('timed out');
            err.name = 'AbortError';
            reject(err);
          });
        }),
    });
    hangingVlmOrch.startSession({ lectureId, displaySurface: 'window' });
    hangingVlmOrch.ingestVideoFrame({
      frameId: 'vf_hang_vlm',
      capturedAtMs: nowMs,
      width: 320,
      height: 180,
      rgba: slide.rgba,
      displaySurface: 'window',
    });
    const vlmTimeoutRes = await Promise.race([
      hangingVlmOrch.triggerManualCapture(lectureId),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 400)),
    ]);
    expect(vlmTimeoutRes).toBe(true);
    expect(abortedByTimeout).toBe(true);
    expect(hangingVlmOrch.getStatus().capturing).toBe(false);
    expect(hangingVlmOrch.getStatus().capturedCount).toBe(1);
    const committedBlocks = store.getActiveBlocks(lectureId).filter(isScreenCaptureBlock);
    expect(committedBlocks).toHaveLength(1);
    expect(parseScreenCapturePayload(committedBlocks[0]!.contentMd)?.title).toBe('Captured screen');
    hangingVlmOrch.dispose();

    // 3. Hanging storage.putScreenCaptureAsset() (e.g. IDB onblocked) MUST time out cleanly & clear capturing=false!
    const hangingStorageOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: {
        putScreenCaptureAsset: () => new Promise<void>(() => undefined),
        deleteScreenCaptureAssets: async () => undefined,
      },
      clock,
      storageWriteTimeoutMs: 50,
      groundVisual: async () => makeDefaultGroundResult(),
    });
    hangingStorageOrch.startSession({ lectureId, displaySurface: 'window' });
    nowMs += 5_000;
    hangingStorageOrch.ingestVideoFrame({
      frameId: 'vf_hang_idb',
      capturedAtMs: nowMs,
      width: 320,
      height: 180,
      rgba: slide.rgba,
      displaySurface: 'window',
    });
    const storageTimeoutRes = await Promise.race([
      hangingStorageOrch.triggerManualCapture(lectureId),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 400)),
    ]);
    expect(storageTimeoutRes).toBe(false);
    expect(hangingStorageOrch.getStatus().capturing).toBe(false);
    hangingStorageOrch.dispose();

    // 4. Manual Snap Now MUST immediately preempt an in-flight stalled automatic background ticket!
    let autoAborted = false;
    let manualGroundCalls = 0;
    const preemptOrch = new SmartCaptureOrchestrator({
      store,
      onBlockDeltas: () => undefined,
      storage: createInMemoryAssetStore(),
      clock,
      triageVisionTimeoutMs: 10_000,
      manualVisionTimeoutMs: 5_000,
      groundVisual: (req, signal) => {
        if (req.mode === 'triage') {
          return new Promise<SmartCaptureGroundingResult>((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              autoAborted = true;
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          });
        }
        manualGroundCalls += 1;
        return Promise.resolve(
          makeDefaultGroundResult({
            canonicalLabel: 'Manual Preempted Slide',
            ocrSummary: 'Preempted stalled auto triage',
          }),
        );
      },
    });
    preemptOrch.startSession({ lectureId, displaySurface: 'window' });
    nowMs += 5_000;
    preemptOrch.ingestVideoFrame({
      frameId: 'vf_preempt_1',
      capturedAtMs: nowMs,
      width: 320,
      height: 180,
      rgba: slide.rgba,
      displaySurface: 'window',
    });
    nowMs += 2_000;
    preemptOrch.tick(nowMs); // Fires Stage 1B silent_visual triage -> stalls in-flight!
    await Promise.resolve();
    await Promise.resolve();
    expect(preemptOrch.getStatus().capturing).toBe(true);

    // Clicking Snap Now must preempt the stalled auto ticket in < 250ms (NOT wait 10s)!
    const preemptRes = await Promise.race([
      preemptOrch.triggerManualCapture(lectureId),
      new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), 350)),
    ]);
    expect(preemptRes).toBe(true);
    expect(autoAborted).toBe(true);
    expect(manualGroundCalls).toBe(1);
    expect(preemptOrch.getStatus().capturing).toBe(false);
    preemptOrch.dispose();
  });
});
