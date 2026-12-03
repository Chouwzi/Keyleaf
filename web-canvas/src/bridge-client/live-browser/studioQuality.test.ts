import { describe, expect, it, vi } from 'vitest';
import type { KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  buildConsolidationSystemPrompt,
  buildLiveSystemPrompt,
  buildLiveUserContext,
  sanitizeAiOps,
  stitchOverlappingTranscript,
} from './pcAiPipeline';
import {
  analyzeSpeechFrame,
  normalizeSpeechSamples,
  slicePcmIntoOverlappingSpeechChunks,
} from './pcAudioDsp';
import { createRealBrowserAudioSession, VadChunkSegmenter } from './pcAudioEngine';
import { PcNotebookStore } from './pcStorage';

describe('Studio Audio DSP, Boundary-Overlap VAD, and Deep Lecture Consolidation', () => {
  it('boosts quiet far-field speech safely up to studio clarity without amplifying pure silence or clipping', () => {
    // Quiet speech at peak 0.06 (-24 dB) -> boosted cleanly (>= 0.40) without clipping
    const quietSpeech = new Float32Array(1600);
    for (let i = 0; i < quietSpeech.length; i += 1) {
      quietSpeech[i] = Math.sin((2 * Math.PI * 300 * i) / 16_000) * 0.06;
    }
    const boosted = normalizeSpeechSamples(quietSpeech);
    let maxBoosted = 0;
    for (let i = 0; i < boosted.length; i += 1) {
      maxBoosted = Math.max(maxBoosted, Math.abs(boosted[i]!));
    }
    expect(maxBoosted).toBeGreaterThanOrEqual(0.4);
    expect(maxBoosted).toBeLessThanOrEqual(0.98);

    // Pure room silence (peak 0.0004) -> NOT over-amplified into loud static
    const silence = new Float32Array(1600).fill(0.0004);
    const normSilence = normalizeSpeechSamples(silence);
    expect(Math.abs(normSilence[0]!)).toBeLessThan(0.005);
  });

  it('captures quiet far-field speech (0.006 RMS) and preserves ~480ms overlap across continuous hard cuts', () => {
    const chunks: Array<{ startMs: number; endMs: number; samples: Float32Array }> = [];
    const vad = new VadChunkSegmenter({
      sampleRate: 16_000,
      onChunk: (c) => chunks.push(c),
    });

    const quietRoom = new Float32Array(512).fill(0.0005);
    const softFarFieldSpeech = new Float32Array(512).fill(0.0062); // previously dropped (< 0.011)!

    for (let i = 0; i < 10; i += 1) vad.pushFrame(quietRoom);
    // 16s continuous soft speech -> triggers hard cut around 15s, then flushRemaining for part 2
    for (let i = 0; i < 500; i += 1) vad.pushFrame(softFarFieldSpeech);
    vad.flushRemaining();

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // Chunk 2 must start ~480ms BEFORE Chunk 1 ended so boundary words are never cut in half!
    const overlapMs = chunks[0]!.endMs - chunks[1]!.startMs;
    expect(overlapMs).toBeGreaterThanOrEqual(400);
    expect(overlapMs).toBeLessThanOrEqual(650);
  });

  it('slices decoded saved audio into overlapping speech-only WAV chunks for Rebuild from Audio', () => {
    const sampleRate = 16_000;
    // 16 seconds of speech -> produces 2 overlapping WAV chunks
    const fullPcm = new Float32Array(sampleRate * 16);
    for (let i = 0; i < fullPcm.length; i += 1) {
      fullPcm[i] = Math.sin((2 * Math.PI * 240 * i) / sampleRate) * 0.08;
    }
    const slices = slicePcmIntoOverlappingSpeechChunks(fullPcm, sampleRate);
    expect(slices.length).toBeGreaterThanOrEqual(2);
    expect(slices[0]!.endMs - slices[1]!.startMs).toBeGreaterThanOrEqual(400);
  });

  it('runs deferred idle consolidation after queue drain and supports one-click polishLecture on saved notes', async () => {
    const backing = new Map<string, string>();
    const storageLike = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    } as unknown as Storage;

    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let emitIdle: ((ms: number) => void) | null = null;

    const consolidateMock = vi.fn().mockImplementation(async (_s, _p, draftsJson: string) => {
      const parsed = JSON.parse(draftsJson) as {
        draft_blocks: Array<{ id: string; content_md: string }>;
      };
      const first = parsed.draft_blocks[0];
      const second = parsed.draft_blocks[1];
      if (!first || !second) return { rawContent: '{"ops":[]}', latencyMs: 80 };
      return {
        rawContent: JSON.stringify({
          ops: [
            {
              op: 'update_block',
              target_id: first.id,
              type: 'callout',
              callout_kind: 'definition',
              content_md: `${first.content_md} — ${second.content_md}`,
              target_status: 'stable',
            },
            {
              op: 'retract_block',
              target_id: second.id,
              reason: 'Merged into unified definition',
            },
          ],
        }),
        latencyMs: 120,
      };
    });

    const adapter = new BrowserLiveAdapter({
      store: new PcNotebookStore({ storage: storageLike }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        emitIdle = (ms) => cb.onIdleSilence(ms);
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockImplementation(async () => {
          // Simulate slow AI upload during which idle silence fires!
          await new Promise((r) => setTimeout(r, 30));
          return {
            rawContent: JSON.stringify({
              verbatim_heard: 'Định nghĩa tích vô hướng của hai vectơ trong không gian Oxyz.',
              no_lecture_content: false,
              ops: [
                { op: 'append_block', type: 'bullet', content_md: 'Ý thành phần 1' },
                { op: 'append_block', type: 'bullet', content_md: 'Ý thành phần 2' },
                { op: 'append_block', type: 'bullet', content_md: 'Ý thành phần 3' },
              ],
            }),
            latencyMs: 30,
          };
        }),
        consolidateDrafts: consolidateMock,
      },
    });

    const messages: KotlinToWebMessage[] = [];
    adapter.subscribe((m) => messages.push(m));
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    adapter.send({
      type: 'SaveCourse',
      payload: { title: 'Hình học 12', colorHex: '#2563EB', glossaryHint: 'vectơ, Oxyz' },
    });
    const courseId = messages
      .filter((m) => m.type === 'HydrateState')
      .pop()!.payload.courses[0]!.id;
    adapter.send({ type: 'StartLecture', payload: { courseId, title: 'Tích vô hướng' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    // Emit chunk AND fire onIdleSilence WHILE completeAudioChunk is still in flight!
    emitChunk!(new Uint8Array([1, 2, 3]), 0, 6000);
    emitIdle!(5200);

    // Deferred idle consolidation MUST still execute automatically once the chunk finishes!
    await vi.waitFor(() => expect(consolidateMock).toHaveBeenCalledTimes(1));

    const lectureId = messages
      .filter((m) => m.type === 'HydrateState')
      .pop()!.payload.lectures[0]!.id;
    adapter.send({ type: 'StopLecture', payload: { lectureId } });

    // Also verify manual polishLecture works on any completed lecture (even stable blocks!)
    await adapter.polishLecture(lectureId);
    expect(consolidateMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('Google Meet & Online Class Dual-Source Audio Capture (captureMode: meeting)', () => {
  const makeFakeTrack = (kind: 'audio' | 'video') => ({
    kind,
    stop: vi.fn(),
  });

  const makeFakeStream = (
    audioTracks: Array<{ kind: string; stop: ReturnType<typeof vi.fn> }>,
    videoTracks: Array<{ kind: string; stop: ReturnType<typeof vi.fn> }> = [],
  ) =>
    ({
      getAudioTracks: () => audioTracks,
      getVideoTracks: () => videoTracks,
      getTracks: () => [...videoTracks, ...audioTracks],
    }) as unknown as MediaStream;

  const installFakeWebAudioWindow = () => {
    const connectedSources: MediaStream[] = [];
    const makeNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: { value: 1 },
      frequency: { value: 0 },
      Q: { value: 1 },
      threshold: { value: 0 },
      knee: { value: 0 },
      ratio: { value: 1 },
      attack: { value: 0 },
      release: { value: 0 },
      type: 'highpass',
      fftSize: 128,
      smoothingTimeConstant: 0.74,
      onaudioprocess: null,
    });

    class FakeAudioContext {
      state = 'running';
      sampleRate = 16_000;
      destination = makeNode();
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn((s: MediaStream) => {
        connectedSources.push(s);
        return makeNode();
      });
      createBiquadFilter = vi.fn(() => makeNode());
      createDynamicsCompressor = vi.fn(() => makeNode());
      createGain = vi.fn(() => makeNode());
      createAnalyser = vi.fn(() => makeNode());
      createScriptProcessor = vi.fn(() => makeNode());
      createMediaStreamDestination = vi.fn(() => ({
        ...makeNode(),
        stream: makeFakeStream([makeFakeTrack('audio')]),
      }));
    }

    vi.stubGlobal('window', { AudioContext: FakeAudioContext });
    return { connectedSources };
  };

  it('mixes Google Meet tab audio and local mic in AudioContext and stops all video+audio tracks on stop()', async () => {
    const { connectedSources } = installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const tabAudio = makeFakeTrack('audio');
    const micAudio = makeFakeTrack('audio');

    const getDisplayMedia = vi
      .fn()
      .mockResolvedValue(makeFakeStream([tabAudio], [tabVideo]));
    const getUserMedia = vi.fn().mockResolvedValue(makeFakeStream([micAudio]));
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });

    await session.start();

    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(connectedSources.length).toBe(2);
    expect(onMicError).not.toHaveBeenCalled();

    // Keep tab-share tracks alive during active recording so browser tab indicator stays clear
    expect(tabVideo.stop).not.toHaveBeenCalled();
    expect(tabAudio.stop).not.toHaveBeenCalled();

    await session.stop();
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(tabAudio.stop).toHaveBeenCalledTimes(1);
    expect(micAudio.stop).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('continues capturing shared meeting tab audio when local microphone permission is unavailable', async () => {
    const { connectedSources } = installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const tabAudio = makeFakeTrack('audio');

    const getDisplayMedia = vi
      .fn()
      .mockResolvedValue(makeFakeStream([tabAudio], [tabVideo]));
    const getUserMedia = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });

    await session.start();
    expect(connectedSources.length).toBe(1);
    expect(onMicError).not.toHaveBeenCalled();

    await session.stop();
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(tabAudio.stop).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('cleans up shared video tracks and emits jargon-free guidance when tab audio was not enabled', async () => {
    installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([], [tabVideo]));
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });

    await expect(session.start()).rejects.toThrow();
    expect(onMicError).toHaveBeenCalledWith(
      'Share a browser tab with audio enabled to capture your meeting.',
    );
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe('Noisy Classroom Multi-Feature VAD & Wiener Spectral Speech Enhancement', () => {
  const makeDeterministicNoise = (length: number, amplitude: number, seedStart = 1337) => {
    let seed = seedStart >>> 0;
    const out = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      const unit = seed / 0xffffffff;
      out[i] = (unit * 2 - 1) * amplitude;
    }
    return out;
  };

  it('distinguishes harmonic voice-band speech (180Hz-3800Hz) from classroom HVAC rumble and broadband fan hiss', () => {
    const sampleRate = 16_000;
    const hvacRumble = new Float32Array(512);
    const lecturerVoice = new Float32Array(512);
    for (let i = 0; i < 512; i += 1) {
      hvacRumble[i] =
        0.03 * Math.sin((2 * Math.PI * 60 * i) / sampleRate) +
        0.02 * Math.sin((2 * Math.PI * 110 * i) / sampleRate);
      lecturerVoice[i] =
        0.025 * Math.sin((2 * Math.PI * 220 * i) / sampleRate) +
        0.018 * Math.sin((2 * Math.PI * 660 * i) / sampleRate) +
        0.012 * Math.sin((2 * Math.PI * 1540 * i) / sampleRate) +
        0.008 * Math.sin((2 * Math.PI * 2640 * i) / sampleRate);
    }
    const broadbandFan = makeDeterministicNoise(512, 0.025, 42);

    const hvacFeat = analyzeSpeechFrame(hvacRumble, sampleRate);
    const fanFeat = analyzeSpeechFrame(broadbandFan, sampleRate);
    const voiceFeat = analyzeSpeechFrame(lecturerVoice, sampleRate);

    expect(hvacFeat.voiceBandRatio).toBeLessThan(0.15);
    expect(fanFeat.spectralFlatness).toBeGreaterThan(0.55);
    expect(fanFeat.zeroCrossingRate).toBeGreaterThan(0.32);
    expect(voiceFeat.voiceBandRatio).toBeGreaterThan(0.85);
    expect(voiceFeat.spectralFlatness).toBeLessThan(0.35);
  });

  it('rejects loud HVAC rumble, broadband fan noise, and sudden desk knocks while capturing distant lecturer speech', () => {
    const sampleRate = 16_000;
    const chunks: Array<{ startMs: number; endMs: number }> = [];
    const vad = new VadChunkSegmenter({
      sampleRate,
      onChunk: (c) => chunks.push({ startMs: c.startMs, endMs: c.endMs }),
    });

    let sampleCursor = 0;
    const nextAmbientClassroomFrame = (withSpeech: boolean, withDeskKnock = false) => {
      const noise = makeDeterministicNoise(512, 0.005, 9000 + sampleCursor);
      const frame = new Float32Array(512);
      for (let i = 0; i < 512; i += 1) {
        const idx = sampleCursor + i;
        // Loud 0.035 sub-bass 65Hz projector/HVAC rumble present continuously
        let v = 0.035 * Math.sin((2 * Math.PI * 65 * idx) / sampleRate) + noise[i]!;
        if (withSpeech) {
          // Soft distant lecturer (~0.010 RMS harmonic voice)
          v +=
            0.009 * Math.sin((2 * Math.PI * 230 * idx) / sampleRate) +
            0.006 * Math.sin((2 * Math.PI * 690 * idx) / sampleRate) +
            0.004 * Math.sin((2 * Math.PI * 1610 * idx) / sampleRate);
        }
        if (withDeskKnock) {
          // Sharp broadband desk impact + wood thump
          const decay = Math.exp(-i / 90);
          v += decay * (0.18 * Math.sin((2 * Math.PI * 95 * idx) / sampleRate) + noise[i]! * 24);
        }
        frame[i] = v;
      }
      sampleCursor += 512;
      return frame;
    };

    // 1.6s of noisy classroom + 2 desk knocks -> MUST NOT emit false speech chunks
    for (let f = 0; f < 50; f += 1) {
      vad.pushFrame(nextAmbientClassroomFrame(false, f === 15 || f === 35));
    }
    expect(chunks).toHaveLength(0);

    // 4.16s (130 frames) of soft distant lecturer over loud 65Hz HVAC rumble
    for (let f = 0; f < 130; f += 1) {
      vad.pushFrame(nextAmbientClassroomFrame(true, false));
    }
    expect(chunks).toHaveLength(0);

    // 16 frames (~512ms) of pause with a sudden 1-frame desk knock at frame 6 -> still cuts cleanly!
    for (let f = 0; f < 16; f += 1) {
      vad.pushFrame(nextAmbientClassroomFrame(false, f === 6));
    }
    expect(chunks).toHaveLength(1);
  });

  it('attenuates stationary classroom noise between words via Wiener spectral gate before 0.82 peak normalization', () => {
    const sampleRate = 16_000;
    const totalSamples = sampleRate; // 1.0s
    const backgroundNoise = makeDeterministicNoise(totalSamples, 0.014, 777);
    const noisyClip = new Float32Array(totalSamples);

    for (let i = 0; i < totalSamples; i += 1) {
      let s = 0.022 * Math.sin((2 * Math.PI * 60 * i) / sampleRate) + backgroundNoise[i]!;
      if (i >= 4800 && i < 11_520) {
        s +=
          0.048 * Math.sin((2 * Math.PI * 240 * i) / sampleRate) +
          0.028 * Math.sin((2 * Math.PI * 720 * i) / sampleRate) +
          0.016 * Math.sin((2 * Math.PI * 1680 * i) / sampleRate);
      }
      noisyClip[i] = s;
    }

    const sliceRms = (arr: Float32Array, start: number, end: number) => {
      let sum = 0;
      for (let i = start; i < end; i += 1) sum += arr[i]! * arr[i]!;
      return Math.sqrt(sum / (end - start));
    };

    const inPauseRms = sliceRms(noisyClip, 800, 3800);
    const inSpeechRms = sliceRms(noisyClip, 5600, 10_400);
    const inSnr = inSpeechRms / inPauseRms;

    const enhanced = normalizeSpeechSamples(noisyClip);
    const outPauseRms = sliceRms(enhanced, 800, 3800);
    const outSpeechRms = sliceRms(enhanced, 5600, 10_400);
    const outSnr = outSpeechRms / outPauseRms;

    let maxAbs = 0;
    for (let i = 0; i < enhanced.length; i += 1) {
      maxAbs = Math.max(maxAbs, Math.abs(enhanced[i]!));
    }

    expect(outSnr).toBeGreaterThan(inSnr * 2.4);
    expect(outPauseRms).toBeLessThan(0.06);
    expect(maxAbs).toBeGreaterThanOrEqual(0.65);
    expect(maxAbs).toBeLessThanOrEqual(0.96);
  });
});

describe('Boundary Overlap Deduplication & Dual-Context Lecture/Meeting Synthesis', () => {
  it('stitches overlapping boundary transcripts and exposes LAST_BOUNDARY_TAIL in live context', () => {
    const prev = 'Định lý chuỗi hội tụ tuyệt đối khi tổng trị tuyệt đối hữu hạn.';
    const curr = 'tổng trị tuyệt đối hữu hạn nên suy ra chuỗi ban đầu hội tụ.';
    const stitched = stitchOverlappingTranscript(prev, curr);
    expect(stitched).toBe('nên suy ra chuỗi ban đầu hội tụ.');

    // Short 1-word coincidence ("và") must NOT be stripped
    expect(stitchOverlappingTranscript('Ta xét trường hợp một và', 'và kết luận bài toán')).toBe(
      'và kết luận bài toán',
    );

    const ctx = buildLiveUserContext([], [prev, curr], 5000, 10_000);
    expect(ctx.userContext).toContain('LAST_BOUNDARY_TAIL:');
  });

  it('coalesces duplicate boundary-overlap append_block ops while keeping distinct numbered steps separate', () => {
    const tailBlock: NoteBlock = {
      id: 'b_tail',
      lectureId: 'lec_1',
      sortKey: 'a0',
      type: 'bullet',
      contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Sáu tuần này',
      codeLang: null,
      calloutKind: null,
      audioStartMs: 0,
      audioEndMs: 5200,
      status: 'draft',
      supersededBy: null,
      revision: 1,
      updatedAt: 1000,
    };

    const dupOps = sanitizeAiOps(
      [
        {
          op: 'append_block',
          type: 'bullet',
          contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Sáu tuần này lúc 17h',
        },
      ],
      [tailBlock],
      null,
      4720,
      9800,
    );
    expect(dupOps).toHaveLength(1);
    expect(dupOps[0]!.kind).toBe('update');

    const distinctStepOps = sanitizeAiOps(
      [
        {
          op: 'append_block',
          type: 'bullet',
          contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Bảy tuần thứ 2',
        },
      ],
      [tailBlock],
      null,
      4720,
      9800,
    );
    expect(distinctStepOps).toHaveLength(1);
    expect(distinctStepOps[0]!.kind).toBe('append');
  });

  it('covers both academic lectures and online meetings (decisions, Q&A, action items) and passes section_context during consolidation', async () => {
    const livePrompt = buildLiveSystemPrompt('vectơ, Eigenvalue');
    const consolPrompt = buildConsolidationSystemPrompt('vectơ, Eigenvalue');

    expect(livePrompt).toContain('conversational');
    expect(livePrompt).not.toContain('non-lecture chatter');
    expect(livePrompt.toLowerCase()).toContain('action item');
    expect(livePrompt.toLowerCase()).toContain('decision');
    expect(consolPrompt.toLowerCase()).toContain('action item');

    const backing = new Map<string, string>();
    const storageLike = {
      getItem: (k: string) => backing.get(k) ?? null,
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
      removeItem: (k: string) => {
        backing.delete(k);
      },
    } as unknown as Storage;

    const store = new PcNotebookStore({ storage: storageLike });
    let capturedPayload = '';
    const consolidateMock = vi.fn().mockImplementation(async (_s, _p, payloadJson: string) => {
      capturedPayload = payloadJson;
      return { rawContent: '{"ops":[]}', latencyMs: 40 };
    });

    const adapter = new BrowserLiveAdapter({
      store,
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn(),
        consolidateDrafts: consolidateMock,
      },
    });
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({
      title: 'Seminar AI',
      colorHex: '#2563EB',
      glossaryHint: 'Transformer',
    });
    const lecture = store.createLecture(course.id, 'Weekly Sync');
    store.setBlocks(lecture.id, [
      {
        id: 'h_anchor',
        lectureId: lecture.id,
        sortKey: 'a0',
        type: 'h2',
        contentMd: 'Kế hoạch triển khai thực nghiệm',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 0,
        audioEndMs: 0,
        status: 'user_locked',
        supersededBy: null,
        revision: 1,
        updatedAt: 100,
      },
      {
        id: 'd_1',
        lectureId: lecture.id,
        sortKey: 'a1',
        type: 'bullet',
        contentMd: 'Minh phụ trách chuẩn bị bộ dữ liệu kiểm thử trước thứ Tư.',
        codeLang: null,
        calloutKind: null,
        audioStartMs: 1000,
        audioEndMs: 5000,
        status: 'draft',
        supersededBy: null,
        revision: 2,
        updatedAt: 200,
      },
    ]);

    await adapter.polishLecture(lecture.id);
    expect(consolidateMock).toHaveBeenCalledTimes(1);
    const parsedPayload = JSON.parse(capturedPayload) as {
      section_context?: Array<{ id: string; content_md: string }>;
      draft_blocks: Array<{ id: string }>;
    };
    expect(parsedPayload.section_context?.some((b) => b.id === 'h_anchor')).toBe(true);
    expect(parsedPayload.draft_blocks.map((b) => b.id)).toEqual(['d_1']);
  });
});
