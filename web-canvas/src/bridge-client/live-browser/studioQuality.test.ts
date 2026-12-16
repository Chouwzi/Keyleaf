import { describe, expect, it, vi } from 'vitest';
import type { KotlinToWebMessage, NoteBlock } from '../types';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  buildConsolidationSystemPrompt, buildLiveSystemPrompt, buildLiveUserContext,
  sanitizeAiOps, stitchOverlappingTranscript,
} from './pcAiPipeline';
import { analyzeSpeechFrame, normalizeSpeechSamples, slicePcmIntoOverlappingSpeechChunks } from './pcAudioDsp';
import {
  FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE,
  SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE,
} from '../../shared/browserCaptureSupport';
import { createRealBrowserAudioSession, VadChunkSegmenter } from './pcAudioEngine';
import { attachAudioCaptureNode } from './pcAudioWorklet';
import { PcNotebookStore } from './pcStorage';

type FakeTrack = { kind: string; readyState: string; stop: ReturnType<typeof vi.fn> };
const makeFakeTrack = (kind: 'audio' | 'video'): FakeTrack => ({ kind, readyState: 'live', stop: vi.fn() });
const makeFakeStream = (audioTracks: FakeTrack[], videoTracks: FakeTrack[] = []) =>
  ({ getAudioTracks: () => audioTracks, getVideoTracks: () => videoTracks, getTracks: () => [...videoTracks, ...audioTracks] }) as unknown as MediaStream;

const makeDummyAudioNode = () => ({
  connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, frequency: { value: 0 }, Q: { value: 1 },
  threshold: { value: 0 }, knee: { value: 0 }, ratio: { value: 1 }, attack: { value: 0 }, release: { value: 0 },
  type: 'highpass', fftSize: 128, smoothingTimeConstant: 0.74, onaudioprocess: null,
});

const buildFakeAudioContextClass = (opts: {
  sampleRate?: number; connectedSources?: MediaStream[]; destTrack?: FakeTrack;
  audioWorklet?: { addModule: ReturnType<typeof vi.fn> }; onScriptProcessor?: () => void;
} = {}) =>
  class FakeAudioContext {
    state = 'running'; sampleRate = opts.sampleRate ?? 16_000;
    destination = makeDummyAudioNode(); audioWorklet = opts.audioWorklet;
    resume = vi.fn().mockResolvedValue(undefined); close = vi.fn().mockResolvedValue(undefined);
    createMediaStreamSource = vi.fn((s: MediaStream) => { opts.connectedSources?.push(s); return makeDummyAudioNode(); });
    createBiquadFilter = vi.fn(() => makeDummyAudioNode());
    createDynamicsCompressor = vi.fn(() => makeDummyAudioNode());
    createGain = vi.fn(() => makeDummyAudioNode());
    createAnalyser = vi.fn(() => makeDummyAudioNode());
    createScriptProcessor = vi.fn(() => { opts.onScriptProcessor?.(); return makeDummyAudioNode(); });
    createMediaStreamDestination = vi.fn(() => ({ ...makeDummyAudioNode(), stream: makeFakeStream([opts.destTrack ?? makeFakeTrack('audio')]) }));
  };

const makeMemoryStorage = (): Storage => {
  const backing = new Map<string, string>();
  return {
    getItem: (k: string) => backing.get(k) ?? null,
    setItem: (k: string, v: string) => { backing.set(k, v); },
    removeItem: (k: string) => { backing.delete(k); },
  } as unknown as Storage;
};

describe('Studio Audio DSP, Boundary-Overlap VAD, and Deep Lecture Consolidation', () => {
  it('boosts quiet far-field speech safely up to studio clarity without amplifying pure silence or clipping', () => {
    const quietSpeech = new Float32Array(1600);
    for (let i = 0; i < quietSpeech.length; i += 1) quietSpeech[i] = Math.sin((2 * Math.PI * 300 * i) / 16_000) * 0.06;
    const boosted = normalizeSpeechSamples(quietSpeech);
    let maxBoosted = 0;
    for (let i = 0; i < boosted.length; i += 1) maxBoosted = Math.max(maxBoosted, Math.abs(boosted[i]!));
    expect(maxBoosted).toBeGreaterThanOrEqual(0.4);
    expect(maxBoosted).toBeLessThanOrEqual(0.98);
    expect(Math.abs(normalizeSpeechSamples(new Float32Array(1600).fill(0.0004))[0]!)).toBeLessThan(0.005);
  });

  it('captures quiet far-field speech (0.006 RMS) and preserves ~480ms overlap across continuous hard cuts', () => {
    const chunks: Array<{ startMs: number; endMs: number; samples: Float32Array }> = [];
    const vad = new VadChunkSegmenter({ sampleRate: 16_000, onChunk: (c) => chunks.push(c) });
    const quietRoom = new Float32Array(512).fill(0.0005);
    const softFarFieldSpeech = new Float32Array(512).fill(0.0062);
    for (let i = 0; i < 10; i += 1) vad.pushFrame(quietRoom);
    for (let i = 0; i < 500; i += 1) vad.pushFrame(softFarFieldSpeech);
    vad.flushRemaining();

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const overlapMs = chunks[0]!.endMs - chunks[1]!.startMs;
    expect(overlapMs).toBeGreaterThanOrEqual(400);
    expect(overlapMs).toBeLessThanOrEqual(650);
  });

  it('slices decoded saved audio into overlapping speech-only WAV chunks for Rebuild from Audio', () => {
    const sampleRate = 16_000;
    const fullPcm = new Float32Array(sampleRate * 16);
    for (let i = 0; i < fullPcm.length; i += 1) fullPcm[i] = Math.sin((2 * Math.PI * 240 * i) / sampleRate) * 0.08;
    const slices = slicePcmIntoOverlappingSpeechChunks(fullPcm, sampleRate);
    expect(slices.length).toBeGreaterThanOrEqual(2);
    expect(slices[0]!.endMs - slices[1]!.startMs).toBeGreaterThanOrEqual(400);
  });

  it('runs deferred idle consolidation after queue drain and supports one-click polishLecture on saved notes', async () => {
    let emitChunk: ((wav: Uint8Array, startMs: number, endMs: number) => void) | null = null;
    let emitIdle: ((ms: number) => void) | null = null;
    const consolidateMock = vi.fn().mockImplementation(async (_s, _p, draftsJson: string) => {
      const parsed = JSON.parse(draftsJson) as { draft_blocks: Array<{ id: string; content_md: string }> };
      const [first, second] = parsed.draft_blocks;
      if (!first || !second) return { rawContent: '{"ops":[]}', latencyMs: 80 };
      return {
        rawContent: JSON.stringify({
          ops: [
            { op: 'update_block', target_id: first.id, type: 'callout', callout_kind: 'definition', content_md: `${first.content_md} — ${second.content_md}`, target_status: 'stable' },
            { op: 'retract_block', target_id: second.id, reason: 'Merged into unified definition' },
          ],
        }),
        latencyMs: 120,
      };
    });

    const adapter = new BrowserLiveAdapter({
      store: new PcNotebookStore({ storage: makeMemoryStorage() }),
      audioSessionFactory: (cb) => {
        emitChunk = (wav, startMs, endMs) => cb.onSpeechChunk({ wavBytes: wav, startMs, endMs });
        emitIdle = (ms) => cb.onIdleSilence(ms);
        return { start: vi.fn().mockResolvedValue(undefined), pause: vi.fn(), resume: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(null) };
      },
      aiClient: {
        testConnection: vi.fn(),
        completeAudioChunk: vi.fn().mockImplementation(async () => {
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
    adapter.send({ type: 'SaveCourse', payload: { title: 'Hình học 12', colorHex: '#2563EB', glossaryHint: 'vectơ, Oxyz' } });
    const courseId = messages.filter((m) => m.type === 'HydrateState').pop()!.payload.courses[0]!.id;
    adapter.send({ type: 'StartLecture', payload: { courseId, title: 'Tích vô hướng' } });
    await vi.waitFor(() => expect(emitChunk).not.toBeNull());

    emitChunk!(new Uint8Array([1, 2, 3]), 0, 6000);
    emitIdle!(5200);
    await vi.waitFor(() => expect(consolidateMock).toHaveBeenCalledTimes(1));

    const lectureId = messages.filter((m) => m.type === 'HydrateState').pop()!.payload.lectures[0]!.id;
    adapter.send({ type: 'StopLecture', payload: { lectureId } });
    await adapter.polishLecture(lectureId);
    expect(consolidateMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});

describe('Google Meet & Online Class Dual-Source Audio Capture (captureMode: meeting)', () => {
  const installFakeWebAudioWindow = () => {
    const connectedSources: MediaStream[] = [];
    vi.stubGlobal('window', { AudioContext: buildFakeAudioContextClass({ connectedSources }) });
    return { connectedSources };
  };

  it('mixes Google Meet tab audio and local mic in AudioContext and stops all video+audio tracks on stop()', async () => {
    const { connectedSources } = installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const tabAudio = makeFakeTrack('audio');
    const micAudio = makeFakeTrack('audio');
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([tabAudio], [tabVideo]));
    const getUserMedia = vi.fn().mockResolvedValue(makeFakeStream([micAudio]));
    vi.stubGlobal('navigator', { webdriver: true, mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting', onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(), onMicError,
    });
    await session.start();
    expect(getDisplayMedia).toHaveBeenCalledWith({
      video: true,
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true });
    expect(connectedSources.length).toBe(2);
    expect(onMicError).not.toHaveBeenCalled();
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
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([tabAudio], [tabVideo]));
    const getUserMedia = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    vi.stubGlobal('navigator', { webdriver: true, mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting', onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(), onMicError,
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
    vi.stubGlobal('navigator', { webdriver: true, mediaDevices: { getDisplayMedia, getUserMedia } });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting', onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(), onMicError,
    });
    await expect(session.start()).rejects.toThrow();
    expect(onMicError).toHaveBeenCalledWith('Share a browser tab with audio enabled to capture your meeting.');
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('emits clear screen-selection cancellation guidance when getDisplayMedia is dismissed', async () => {
    installFakeWebAudioWindow();
    const getDisplayMedia = vi
      .fn()
      .mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', { webdriver: true, mediaDevices: { getDisplayMedia, getUserMedia } });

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
      'No screen was selected. Choose a browser tab or screen with audio enabled to record your meeting.',
    );
    expect(getUserMedia).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('emits Firefox-specific plain-language guidance and stops video tracks when Firefox getDisplayMedia returns 0 audio tracks', async () => {
    installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([], [tabVideo]));
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', {
      webdriver: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
      mediaDevices: { getDisplayMedia, getUserMedia },
    });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });
    await expect(session.start()).rejects.toThrow();
    expect(onMicError).toHaveBeenCalledWith(FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE);
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(getUserMedia).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('emits Safari-specific guidance when Safari getDisplayMedia returns only ended or missing audio tracks', async () => {
    installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const endedAudio = { kind: 'audio', readyState: 'ended', stop: vi.fn() };
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([endedAudio], [tabVideo]));
    const getUserMedia = vi.fn();
    vi.stubGlobal('navigator', {
      webdriver: true,
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15',
      mediaDevices: { getDisplayMedia, getUserMedia },
    });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });
    await expect(session.start()).rejects.toThrow();
    expect(onMicError).toHaveBeenCalledWith(SAFARI_TAB_AUDIO_UNSUPPORTED_MESSAGE);
    expect(tabVideo.stop).toHaveBeenCalledTimes(1);
    expect(endedAudio.stop).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('allows meeting audio capture to succeed if a Firefox build provides a live display audio track', async () => {
    const { connectedSources } = installFakeWebAudioWindow();
    const tabVideo = makeFakeTrack('video');
    const tabAudio = makeFakeTrack('audio');
    const getDisplayMedia = vi.fn().mockResolvedValue(makeFakeStream([tabAudio], [tabVideo]));
    const getUserMedia = vi.fn().mockRejectedValue(new Error('NotAllowedError'));
    vi.stubGlobal('navigator', {
      webdriver: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:145.0) Gecko/20100101 Firefox/145.0',
      mediaDevices: { getDisplayMedia, getUserMedia },
    });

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
    vi.unstubAllGlobals();
  });

  it('emits browser unsupported guidance when getDisplayMedia throws NotSupportedError on Firefox', async () => {
    installFakeWebAudioWindow();
    const getDisplayMedia = vi
      .fn()
      .mockRejectedValue(new DOMException('Audio capture unsupported', 'NotSupportedError'));
    vi.stubGlobal('navigator', {
      webdriver: true,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0',
      mediaDevices: { getDisplayMedia, getUserMedia: vi.fn() },
    });

    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting',
      onLevel: vi.fn(),
      onSpeechChunk: vi.fn(),
      onIdleSilence: vi.fn(),
      onMicError,
    });
    await expect(session.start()).rejects.toThrow();
    expect(onMicError).toHaveBeenCalledWith(FIREFOX_TAB_AUDIO_UNSUPPORTED_MESSAGE);
    vi.unstubAllGlobals();
  });
});

describe('Noisy Classroom Multi-Feature VAD & Wiener Spectral Speech Enhancement', () => {
  const makeDeterministicNoise = (length: number, amplitude: number, seedStart = 1337) => {
    let seed = seedStart >>> 0;
    const out = new Float32Array(length);
    for (let i = 0; i < length; i += 1) {
      seed = (1664525 * seed + 1013904223) >>> 0;
      out[i] = ((seed / 0xffffffff) * 2 - 1) * amplitude;
    }
    return out;
  };

  it('distinguishes harmonic voice-band speech (180Hz-3800Hz) from classroom HVAC rumble and broadband fan hiss', () => {
    const sampleRate = 16_000;
    const hvacRumble = new Float32Array(512);
    const lecturerVoice = new Float32Array(512);
    for (let i = 0; i < 512; i += 1) {
      hvacRumble[i] = 0.03 * Math.sin((2 * Math.PI * 60 * i) / sampleRate) + 0.02 * Math.sin((2 * Math.PI * 110 * i) / sampleRate);
      lecturerVoice[i] =
        0.025 * Math.sin((2 * Math.PI * 220 * i) / sampleRate) + 0.018 * Math.sin((2 * Math.PI * 660 * i) / sampleRate) +
        0.012 * Math.sin((2 * Math.PI * 1540 * i) / sampleRate) + 0.008 * Math.sin((2 * Math.PI * 2640 * i) / sampleRate);
    }
    const hvacFeat = analyzeSpeechFrame(hvacRumble, sampleRate);
    const fanFeat = analyzeSpeechFrame(makeDeterministicNoise(512, 0.025, 42), sampleRate);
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
    const vad = new VadChunkSegmenter({ sampleRate, onChunk: (c) => chunks.push({ startMs: c.startMs, endMs: c.endMs }) });

    let sampleCursor = 0;
    const nextAmbientClassroomFrame = (withSpeech: boolean, withDeskKnock = false) => {
      const noise = makeDeterministicNoise(512, 0.005, 9000 + sampleCursor);
      const frame = new Float32Array(512);
      for (let i = 0; i < 512; i += 1) {
        const idx = sampleCursor + i;
        let v = 0.035 * Math.sin((2 * Math.PI * 65 * idx) / sampleRate) + noise[i]!;
        if (withSpeech) {
          v += 0.009 * Math.sin((2 * Math.PI * 230 * idx) / sampleRate) + 0.006 * Math.sin((2 * Math.PI * 690 * idx) / sampleRate) + 0.004 * Math.sin((2 * Math.PI * 1610 * idx) / sampleRate);
        }
        if (withDeskKnock) v += Math.exp(-i / 90) * (0.18 * Math.sin((2 * Math.PI * 95 * idx) / sampleRate) + noise[i]! * 24);
        frame[i] = v;
      }
      sampleCursor += 512;
      return frame;
    };

    for (let f = 0; f < 50; f += 1) vad.pushFrame(nextAmbientClassroomFrame(false, f === 15 || f === 35));
    expect(chunks).toHaveLength(0);
    for (let f = 0; f < 130; f += 1) vad.pushFrame(nextAmbientClassroomFrame(true, false));
    expect(chunks).toHaveLength(0);
    for (let f = 0; f < 16; f += 1) vad.pushFrame(nextAmbientClassroomFrame(false, f === 6));
    expect(chunks).toHaveLength(1);
  });

  it('attenuates stationary classroom noise between words via Wiener spectral gate before 0.82 peak normalization', () => {
    const sampleRate = 16_000;
    const backgroundNoise = makeDeterministicNoise(sampleRate, 0.014, 777);
    const noisyClip = new Float32Array(sampleRate);
    for (let i = 0; i < sampleRate; i += 1) {
      let s = 0.022 * Math.sin((2 * Math.PI * 60 * i) / sampleRate) + backgroundNoise[i]!;
      if (i >= 4800 && i < 11_520) {
        s += 0.048 * Math.sin((2 * Math.PI * 240 * i) / sampleRate) + 0.028 * Math.sin((2 * Math.PI * 720 * i) / sampleRate) + 0.016 * Math.sin((2 * Math.PI * 1680 * i) / sampleRate);
      }
      noisyClip[i] = s;
    }

    const sliceRms = (arr: Float32Array, start: number, end: number) => {
      let sum = 0;
      for (let i = start; i < end; i += 1) sum += arr[i]! * arr[i]!;
      return Math.sqrt(sum / (end - start));
    };

    const inSnr = sliceRms(noisyClip, 5600, 10_400) / sliceRms(noisyClip, 800, 3800);
    const enhanced = normalizeSpeechSamples(noisyClip);
    const outPauseRms = sliceRms(enhanced, 800, 3800);
    const outSnr = sliceRms(enhanced, 5600, 10_400) / outPauseRms;

    let maxAbs = 0;
    for (let i = 0; i < enhanced.length; i += 1) maxAbs = Math.max(maxAbs, Math.abs(enhanced[i]!));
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
    expect(stitchOverlappingTranscript(prev, curr)).toBe('nên suy ra chuỗi ban đầu hội tụ.');
    expect(stitchOverlappingTranscript('Ta xét trường hợp một và', 'và kết luận bài toán')).toBe('và kết luận bài toán');
    expect(buildLiveUserContext([], [prev, curr], 5000, 10_000).userContext).toContain('LAST_BOUNDARY_TAIL:');
  });

  it('coalesces duplicate boundary-overlap append_block ops while keeping distinct numbered steps separate', () => {
    const tailBlock: NoteBlock = {
      id: 'b_tail', lectureId: 'lec_1', sortKey: 'a0', type: 'bullet',
      contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Sáu tuần này',
      codeLang: null, calloutKind: null, audioStartMs: 0, audioEndMs: 5200,
      status: 'draft', supersededBy: null, revision: 1, updatedAt: 1000,
    };

    const dupOps = sanitizeAiOps(
      [{ op: 'append_block', type: 'bullet', contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Sáu tuần này lúc 17h' }],
      [tailBlock], null, 4720, 9800,
    );
    expect(dupOps).toHaveLength(1);
    expect(dupOps[0]!.kind).toBe('update');

    const distinctStepOps = sanitizeAiOps(
      [{ op: 'append_block', type: 'bullet', contentMd: 'Quyết định chốt hạn nộp báo cáo nhóm vào thứ Bảy tuần thứ 2' }],
      [tailBlock], null, 4720, 9800,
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

    const store = new PcNotebookStore({ storage: makeMemoryStorage() });
    let capturedPayload = '';
    const consolidateMock = vi.fn().mockImplementation(async (_s, _p, payloadJson: string) => {
      capturedPayload = payloadJson;
      return { rawContent: '{"ops":[]}', latencyMs: 40 };
    });

    const adapter = new BrowserLiveAdapter({
      store,
      aiClient: { testConnection: vi.fn(), completeAudioChunk: vi.fn(), consolidateDrafts: consolidateMock },
    });
    adapter.send({ type: 'Ready', payload: { anchorBlockId: null } });
    const course = store.saveCourse({ title: 'Seminar AI', colorHex: '#2563EB', glossaryHint: 'Transformer' });
    const lecture = store.createLecture(course.id, 'Weekly Sync');
    store.setBlocks(lecture.id, [
      {
        id: 'h_anchor', lectureId: lecture.id, sortKey: 'a0', type: 'h2',
        contentMd: 'Kế hoạch triển khai thực nghiệm', codeLang: null, calloutKind: null,
        audioStartMs: 0, audioEndMs: 0, status: 'user_locked', supersededBy: null, revision: 1, updatedAt: 100,
      },
      {
        id: 'd_1', lectureId: lecture.id, sortKey: 'a1', type: 'bullet',
        contentMd: 'Minh phụ trách chuẩn bị bộ dữ liệu kiểm thử trước thứ Tư.', codeLang: null, calloutKind: null,
        audioStartMs: 1000, audioEndMs: 5000, status: 'draft', supersededBy: null, revision: 2, updatedAt: 200,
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

describe('Round-2 Fast-First-Chunk Endpointing, OM-LSA/Dereverb DSP & Off-Main-Thread AudioWorklet', () => {
  it('cuts first speech chunk fast at >=2.4s on natural breath pause, uses >=3.6s steady horizon with 640ms overlap, and re-arms after >=4s silence', () => {
    const chunks: Array<{ startMs: number; endMs: number; samples: Float32Array }> = [];
    const vad = new VadChunkSegmenter({ sampleRate: 16_000, onChunk: (c) => chunks.push(c) });
    const silence = new Float32Array(512).fill(0.0004);
    const speech = new Float32Array(512).fill(0.05);

    for (let i = 0; i < 6; i += 1) vad.pushFrame(silence);
    for (let i = 0; i < 70; i += 1) vad.pushFrame(speech);
    expect(chunks).toHaveLength(0);
    for (let i = 0; i < 10; i += 1) vad.pushFrame(silence);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.endMs - chunks[0]!.startMs).toBeLessThan(3100);

    for (let i = 0; i < 70; i += 1) vad.pushFrame(speech);
    for (let i = 0; i < 10; i += 1) vad.pushFrame(silence);
    expect(chunks).toHaveLength(1);

    for (let i = 0; i < 35; i += 1) vad.pushFrame(speech);
    for (let i = 0; i < 14; i += 1) vad.pushFrame(silence);
    expect(chunks).toHaveLength(2);
    const overlapMs = chunks[0]!.endMs - chunks[1]!.startMs;
    expect(overlapMs).toBeGreaterThanOrEqual(600);
    expect(overlapMs).toBeLessThanOrEqual(640);

    for (let i = 0; i < 130; i += 1) vad.pushFrame(silence);
    for (let i = 0; i < 70; i += 1) vad.pushFrame(speech);
    for (let i = 0; i < 10; i += 1) vad.pushFrame(silence);
    expect(chunks).toHaveLength(3);
  });

  it('preserves 3.9-5.7kHz unvoiced sibilant onsets and 115Hz Vietnamese tonal creak while suppressing >48ms classroom reverb tails across 12s chunks', () => {
    const sr = 16_000;
    const calcRms = (a: Float32Array, s: number, e: number) => {
      let sq = 0;
      for (let i = s; i < e; i += 1) sq += a[i]! * a[i]!;
      return Math.sqrt(sq / Math.max(1, e - s));
    };

    const len = Math.floor(sr * 1.5);
    const dry = new Float32Array(len);
    let seed = 20261204 >>> 0;
    const nextRand = () => { seed = (1664525 * seed + 1013904223) >>> 0; return (seed / 0xffffffff) * 2 - 1; };

    for (let i = 4000; i < 5920; i += 1) {
      dry[i] =
        (0.014 * Math.sin((2 * Math.PI * 3980 * i) / sr) + 0.013 * Math.sin((2 * Math.PI * 4520 * i) / sr) +
          0.011 * Math.sin((2 * Math.PI * 5180 * i) / sr) + 0.009 * Math.sin((2 * Math.PI * 5620 * i) / sr)) *
        (0.75 + 0.25 * nextRand());
    }
    for (let i = 5920; i < 13_920; i += 1) {
      const inCreak = i >= 9200 && i < 9840;
      const env = inCreak ? 0.24 : 1.0;
      const f0 = inCreak ? 115 : 128;
      dry[i] = env * (0.055 * Math.sin((2 * Math.PI * f0 * i) / sr) + 0.038 * Math.sin((2 * Math.PI * f0 * 2 * i) / sr) +
        0.024 * Math.sin((2 * Math.PI * f0 * 4 * i) / sr) + 0.015 * Math.sin((2 * Math.PI * f0 * 9 * i) / sr));
    }

    const taps = [832, 1088, 1424, 1840, 2320, 2880, 3520, 4240];
    const reverbClip = new Float32Array(len);
    for (let i = 0; i < len; i += 1) {
      let v = dry[i]! + 0.012 * Math.sin((2 * Math.PI * 60 * i) / sr) + nextRand() * 0.006;
      for (let t = 0; t < taps.length; t += 1) {
        const d = taps[t]!;
        if (i >= d) v += 0.34 * Math.exp((-6.9 * (d / sr)) / 0.55) * (t % 2 === 0 ? 1 : -0.85) * dry[i - d]!;
      }
      reverbClip[i] = v;
    }

    const inTailRatio = calcRms(reverbClip, 14_880, 17_600) / calcRms(reverbClip, 6400, 8800);
    const out = normalizeSpeechSamples(reverbClip);
    const outVowelRms = calcRms(out, 6400, 8800);
    expect(calcRms(out, 4200, 5760) / outVowelRms).toBeGreaterThan(0.12);
    expect(calcRms(out, 9280, 9760) / outVowelRms).toBeGreaterThan(0.14);
    expect(calcRms(out, 14_880, 17_600) / outVowelRms).toBeLessThan(inTailRatio * 0.68);
    expect(calcRms(out, 640, 3520)).toBeLessThan(0.05);

    const long12s = new Float32Array(sr * 12);
    for (let i = 0; i < long12s.length; i += 1) {
      let s = nextRand() * 0.004;
      if (i >= 6400 && i < 180_800) s += 0.05 * Math.sin((2 * Math.PI * 220 * i) / sr) + 0.025 * Math.sin((2 * Math.PI * 660 * i) / sr);
      else if (i >= 182_400 && i < 185_600) s += 0.018 * Math.sin((2 * Math.PI * 4400 * i) / sr) + 0.014 * Math.sin((2 * Math.PI * 5200 * i) / sr);
      long12s[i] = s;
    }
    const outLong = normalizeSpeechSamples(long12s);
    expect(calcRms(outLong, 182_600, 185_400) / calcRms(outLong, 32_000, 64_000)).toBeGreaterThan(0.2);
  });

  it('loads Blob-URL AudioWorkletProcessor with URL.revokeObjectURL + async tail flush + WeakSet guard and falls back to ScriptProcessorNode', async () => {
    let lastBlob: Blob | null = null;
    const createObjSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj) => {
      lastBlob = obj as Blob;
      return 'blob:keyleaf-test-worklet';
    });
    const revokeObjSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    type WorkletProcInstance = { process: (inputs: Float32Array[][]) => boolean };
    let activeProcessor: WorkletProcInstance | null = null;
    let shouldFailWorklet = false;
    let scriptProcCalls = 0;
    let lastWorkletCode = '';
    const addModuleSpy = vi.fn(async () => {
      if (shouldFailWorklet) throw new Error('CSP blocked blob worklet');
      lastWorkletCode = await lastBlob!.text();
    });

    class WorkletFakeNode {
      connect = vi.fn(); disconnect = vi.fn();
      port: { onmessage: ((ev: { data: unknown }) => void) | null; postMessage: (d: unknown) => void };
      constructor() {
        let mainOnMsg: ((ev: { data: unknown }) => void) | null = null;
        const workerPort = { onmessage: null as ((ev: { data: unknown }) => void) | null, postMessage: (data: unknown) => queueMicrotask(() => mainOnMsg?.({ data })) };
        this.port = {
          get onmessage() { return mainOnMsg; }, set onmessage(fn) { mainOnMsg = fn; },
          postMessage: (data: unknown) => queueMicrotask(() => workerPort.onmessage?.({ data })),
        };
        let BuiltCtor: (new () => WorkletProcInstance) | null = null;
        class BoundBase { port = workerPort; }
        new Function('AudioWorkletProcessor', 'sampleRate', 'registerProcessor', lastWorkletCode)(
          BoundBase, 44_100, (_n: string, c: new () => WorkletProcInstance) => { BuiltCtor = c; },
        );
        activeProcessor = new BuiltCtor!();
      }
    }

    const FakeCtx = buildFakeAudioContextClass({ sampleRate: 44_100, audioWorklet: { addModule: addModuleSpy }, onScriptProcessor: () => { scriptProcCalls += 1; } });
    vi.stubGlobal('AudioWorkletNode', WorkletFakeNode);
    vi.stubGlobal('window', { AudioContext: FakeCtx });
    vi.stubGlobal('navigator', { webdriver: true, mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(makeFakeStream([makeFakeTrack('audio')])) } });

    const receivedChunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
    const session = createRealBrowserAudioSession({
      onLevel: vi.fn(), onSpeechChunk: (c) => receivedChunks.push(c), onIdleSilence: vi.fn(), onMicError: vi.fn(),
    });
    await session.start();
    expect(createObjSpy).toHaveBeenCalledTimes(1);
    expect(addModuleSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjSpy).toHaveBeenCalledWith('blob:keyleaf-test-worklet');
    expect(scriptProcCalls).toBe(0);

    const qSpeech = new Float32Array(128).fill(0.06);
    for (let q = 0; q < 380; q += 1) activeProcessor!.process([[qSpeech]]);
    await new Promise((r) => setTimeout(r, 15));
    await session.stop();
    expect(receivedChunks.length).toBeGreaterThanOrEqual(1);

    const sharedCtx = new FakeCtx() as unknown as AudioContext;
    const h1 = await attachAudioCaptureNode(sharedCtx, makeDummyAudioNode() as unknown as AudioNode, vi.fn());
    const h2 = await attachAudioCaptureNode(sharedCtx, makeDummyAudioNode() as unknown as AudioNode, vi.fn());
    expect(h1.kind).toBe('worklet');
    expect(h2.kind).toBe('worklet');
    expect(addModuleSpy).toHaveBeenCalledTimes(2);
    h1.disconnect(); h2.disconnect();

    shouldFailWorklet = true;
    const onMicErr2 = vi.fn();
    const fallbackSession = createRealBrowserAudioSession({
      onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(), onMicError: onMicErr2,
    });
    await fallbackSession.start();
    expect(revokeObjSpy).toHaveBeenCalledTimes(3);
    expect(scriptProcCalls).toBe(1);
    expect(onMicErr2).not.toHaveBeenCalled();
    await fallbackSession.stop();
    createObjSpy.mockRestore(); revokeObjSpy.mockRestore(); vi.unstubAllGlobals();
  });

  it('streams non-blocking <300ms interim captions via SpeechRecognition sharedTrack and never fails recording on speech errors', async () => {
    const startedWithArgs: unknown[][] = [];
    let recInstance: {
      continuous: boolean; interimResults: boolean; lang: string;
      onresult: ((ev: unknown) => void) | null; onerror: ((ev: { error: string }) => void) | null;
      onend: (() => void) | null; stop: ReturnType<typeof vi.fn>;
    } | null = null;
    let rejectTrackArg = false;

    class FakeSpeechRecognition {
      continuous = false; interimResults = false; maxAlternatives = 1; lang = '';
      onresult: ((ev: unknown) => void) | null = null;
      onerror: ((ev: { error: string }) => void) | null = null;
      onend: (() => void) | null = null;
      stop = vi.fn();
      start(...args: unknown[]) {
        if (rejectTrackArg && args.length > 0) throw new TypeError('1-arg start unsupported');
        startedWithArgs.push(args);
      }
      constructor() { recInstance = this; }
    }

    const processedTrack = makeFakeTrack('audio');
    const SimpleCtx = buildFakeAudioContextClass({ destTrack: processedTrack });
    vi.stubGlobal('webkitSpeechRecognition', FakeSpeechRecognition);
    vi.stubGlobal('window', { AudioContext: SimpleCtx, webkitSpeechRecognition: FakeSpeechRecognition });
    vi.stubGlobal('navigator', {
      webdriver: false,
      mediaDevices: {
        getDisplayMedia: vi.fn().mockResolvedValue(makeFakeStream([makeFakeTrack('audio')])),
        getUserMedia: vi.fn().mockRejectedValue(new Error('No mic')),
      },
    });

    const interimTexts: string[] = [];
    const onMicError = vi.fn();
    const session = createRealBrowserAudioSession({
      captureMode: 'meeting', onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(),
      onMicError, onInterimSpeech: (t) => interimTexts.push(t),
    });

    await session.start();
    expect(recInstance!.continuous).toBe(true);
    expect(recInstance!.interimResults).toBe(true);
    expect(recInstance!.lang).toBe('vi-VN');
    expect(startedWithArgs[0]?.[0]).toBe(processedTrack);

    recInstance!.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: '  Định lý quy nạp toán học  ' }, length: 1 }],
    });
    expect(interimTexts).toEqual(['Định lý quy nạp toán học']);

    recInstance!.onerror?.({ error: 'network' });
    recInstance!.onend?.();
    expect(onMicError).not.toHaveBeenCalled();
    expect(startedWithArgs).toHaveLength(1);
    await session.stop();

    rejectTrackArg = true;
    startedWithArgs.length = 0;
    const session2 = createRealBrowserAudioSession({
      captureMode: 'meeting', onLevel: vi.fn(), onSpeechChunk: vi.fn(), onIdleSilence: vi.fn(),
      onMicError: vi.fn(), onInterimSpeech: vi.fn(),
    });
    await session2.start();
    expect(startedWithArgs).toHaveLength(0);
    await session2.stop();
    vi.unstubAllGlobals();
  });
});
