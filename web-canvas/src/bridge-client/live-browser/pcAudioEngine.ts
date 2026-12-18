import {
  CHROMIUM_TAB_AUDIO_MISSING_MESSAGE,
  detectBrowserTabAudioSupport,
  DISPLAY_AUDIO_UNAVAILABLE_MESSAGE,
  SCREEN_SELECTION_CANCELLED_MESSAGE,
} from '../../shared/browserCaptureSupport';
import type { CapturePace } from '../../shared/noteFormatting';
import type { PlaybackProgress } from '../types';
import { setActiveAcousticAnalyser } from './acousticFeed';
import {
  analyzeSpeechFrame,
  buildStudioVoiceGraph,
  ClassroomVadClassifier,
  computeMicSensitivityThresholdScale,
  computeRmsDb,
  DEFAULT_MIC_SENSITIVITY,
  downsampleTo16kHz,
  encodePcm16Wav,
  extractPcm16Mono16kWavData,
  hasAudibleSpeechInWav,
  normalizeSpeechSamples,
  type SegmentedAudioChunk,
  slicePcmIntoOverlappingSpeechChunks,
  type SpeechFrameFeatures,
  type StudioVoiceGraph,
  type VadCadence,
  VadChunkSegmenter,
  type VadChunkSegmenterOptions,
} from './pcAudioDsp';
import {
  attachAudioCaptureNode,
  type AudioCaptureHandle,
  type InstantSpeechPreviewHandle,
  startInstantSpeechPreview,
} from './pcAudioWorklet';
import {
  decodeAudioBlobToMono16k,
  type LectureAudioSegment,
  loadLectureAudioSegments,
  mixAudioBufferToMono,
  readBlobArrayBuffer,
  stitchAudioSegmentsToWav,
} from './sessionAudioStore';
import {
  type DisplaySurfaceKind,
  readDisplaySurfaceFromTrack,
} from './visualRingBuffer';

export {
  analyzeSpeechFrame,
  buildStudioVoiceGraph,
  ClassroomVadClassifier,
  computeMicSensitivityThresholdScale,
  computeRmsDb,
  decodeAudioBlobToMono16k,
  DEFAULT_MIC_SENSITIVITY,
  downsampleTo16kHz,
  encodePcm16Wav,
  hasAudibleSpeechInWav,
  normalizeSpeechSamples,
  slicePcmIntoOverlappingSpeechChunks,
  VadChunkSegmenter,
  type DisplaySurfaceKind,
  type LectureAudioSegment,
  type SegmentedAudioChunk,
  type SpeechFrameFeatures,
  type StudioVoiceGraph,
  type VadCadence,
  type VadChunkSegmenterOptions,
};

// ---------------------------------------------------------------------------
// 1. WAV Chunk Coalescing & Saved-Audio Decoding
// ---------------------------------------------------------------------------

export interface CoalescableWavChunk {
  lectureId: string;
  wavBytes: Uint8Array;
  startMs: number;
  endMs: number;
  retries: number;
}

function decodePcm16Mono16kWav(wavBytes: Uint8Array): Int16Array | null {
  const payload = extractPcm16Mono16kWavData(wavBytes);
  if (!payload) return null;

  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const sampleCount = payload.byteLength / 2;
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = view.getInt16(i * 2, true);
  }
  return pcm;
}

export function coalesceQueuedWavChunks<T extends CoalescableWavChunk>(
  queue: T[],
  maxCombinedMs = 30_000,
): { merged: T; consumedCount: number } {
  const first = queue[0]!;
  if (queue.length <= 1 || first.retries > 0) {
    return { merged: first, consumedCount: 1 };
  }

  const firstPcm = decodePcm16Mono16kWav(first.wavBytes);
  if (!firstPcm) {
    return { merged: first, consumedCount: 1 };
  }

  const slices: Int16Array[] = [firstPcm];
  let totalSamples = firstPcm.length;
  let prev = first;
  let consumedCount = 1;

  for (let i = 1; i < queue.length; i += 1) {
    const next = queue[i]!;
    if (next.lectureId !== first.lectureId || next.retries > 0) break;
    if (next.startMs < prev.startMs || next.endMs < prev.endMs) break;
    if (next.endMs - first.startMs > maxCombinedMs) break;

    const nextPcm = decodePcm16Mono16kWav(next.wavBytes);
    if (!nextPcm) break;

    const overlapMs = Math.max(0, prev.endMs - next.startMs);
    const overlapSamples = Math.min(nextPcm.length, Math.round(overlapMs * 16));
    const trimmed = overlapSamples > 0 ? nextPcm.subarray(overlapSamples) : nextPcm;

    slices.push(trimmed);
    totalSamples += trimmed.length;
    prev = next;
    consumedCount += 1;
  }

  if (consumedCount === 1) {
    return { merged: first, consumedCount: 1 };
  }

  const combinedFloat = new Float32Array(totalSamples);
  let cursor = 0;
  for (const slice of slices) {
    for (let i = 0; i < slice.length; i += 1) {
      const sample = slice[i]!;
      combinedFloat[cursor] = sample < 0 ? sample / 0x8000 : sample / 0x7fff;
      cursor += 1;
    }
  }

  const mergedWav = encodePcm16Wav(combinedFloat, 16_000);
  return {
    merged: {
      ...first,
      wavBytes: mergedWav,
      startMs: first.startMs,
      endMs: prev.endMs,
      retries: 0,
    },
    consumedCount,
  };
}

export type DecodedSavedAudioResult =
  | { ok: true; chunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> }
  | { ok: false; reason: 'unreadable' | 'too_short' | 'no_speech' };

export async function decodeSavedAudioToSpeechChunks(
  blob: Blob,
): Promise<DecodedSavedAudioResult> {
  const samples16k = await decodeAudioBlobToMono16k(blob);
  if (!samples16k) return { ok: false, reason: 'unreadable' };
  if (samples16k.length < 8000) {
    return { ok: false, reason: 'too_short' };
  }
  const chunks = slicePcmIntoOverlappingSpeechChunks(samples16k, 16_000);
  if (chunks.length === 0) {
    return { ok: false, reason: 'no_speech' };
  }
  return { ok: true, chunks };
}

export async function decodeSavedAudioSegmentsToSpeechChunks(
  segments: readonly LectureAudioSegment[],
): Promise<DecodedSavedAudioResult> {
  const chunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
  let totalDecodedSamples = 0;
  let cumulativeMs = 0;

  for (const seg of segments) {
    const samples16k = await decodeAudioBlobToMono16k(seg.blob);
    if (!samples16k || samples16k.length === 0) {
      const fallbackMs =
        typeof seg.durationMs === 'number' && Number.isFinite(seg.durationMs)
          ? Math.max(0, Math.round(seg.durationMs))
          : 0;
      cumulativeMs += fallbackMs;
      continue;
    }

    totalDecodedSamples += samples16k.length;
    const segDurationMs = Math.round((samples16k.length / 16_000) * 1000);
    const segChunks = slicePcmIntoOverlappingSpeechChunks(samples16k, 16_000);
    for (const chunk of segChunks) {
      chunks.push({
        wavBytes: chunk.wavBytes,
        startMs: chunk.startMs + cumulativeMs,
        endMs: chunk.endMs + cumulativeMs,
      });
    }
    cumulativeMs += segDurationMs;
  }

  if (totalDecodedSamples === 0 && segments.length > 0) {
    return { ok: false, reason: 'unreadable' };
  }
  if (totalDecodedSamples < 8000) {
    return { ok: false, reason: 'too_short' };
  }
  if (chunks.length === 0) {
    return { ok: false, reason: 'no_speech' };
  }
  return { ok: true, chunks };
}

// ---------------------------------------------------------------------------
// 2. Browser Live Audio Capture Session
// ---------------------------------------------------------------------------

export type AudioCaptureMode = 'mic' | 'meeting';

interface CaptureControllerLike {
  setFocusBehavior?: (behavior: 'focus-captured-surface' | 'no-focus-change') => void;
}

type CaptureControllerCtor = new () => CaptureControllerLike;

interface ExtendedDisplayMediaStreamOptions extends DisplayMediaStreamOptions {
  selfBrowserSurface?: 'include' | 'exclude';
  surfaceSwitching?: 'include' | 'exclude';
  controller?: CaptureControllerLike;
}

function resolveCaptureControllerCtor(): CaptureControllerCtor | null {
  if (typeof window !== 'undefined') {
    const winCtor = (window as unknown as { CaptureController?: CaptureControllerCtor })
      .CaptureController;
    if (typeof winCtor === 'function') return winCtor;
  }
  const globalCtor = (globalThis as unknown as { CaptureController?: CaptureControllerCtor })
    .CaptureController;
  return typeof globalCtor === 'function' ? globalCtor : null;
}

function isTopLevelBrowsingContext(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

export interface BrowserAudioSessionCallbacks {
  captureMode?: AudioCaptureMode;
  capturePace?: CapturePace;
  micSensitivity?: number;
  getMicSensitivity?: () => number;
  enableDenoise?: boolean;
  isDenoiseEnabled?: () => boolean;
  useBrowserSpeechPreview?: boolean;
  initialElapsedMs?: number;
  enableDisplayVideoTap?: boolean;
  onLevel: (rmsDb: number, elapsedMs: number) => void;
  onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  onIdleSilence: (silenceDurationMs: number) => void;
  onMicError: (message: string) => void;
  onInterimSpeech?: (text: string) => void;
  onAudioCheckpoint?: (blob: Blob, segmentElapsedMs: number, totalElapsedMs: number) => void;
  onDisplayVideoTrack?: (
    track: MediaStreamTrack | null,
    info: { displaySurface: DisplaySurfaceKind; trackLabel: string },
  ) => void;
}

export interface BrowserAudioSession {
  start(): Promise<void>;
  pause(): void;
  resume(): Promise<void>;
  stop(): Promise<Blob | null>;
  readonly displayVideoTrack?: MediaStreamTrack | null;
  readonly displaySurface?: DisplaySurfaceKind;
  getDisplayVideoTrack?(): MediaStreamTrack | null;
  getDisplaySurface?(): DisplaySurfaceKind;
  getLiveAudioSnapshot?(): Promise<{ blob: Blob; durationMs: number } | null>;
}

export type BrowserAudioSessionFactory = (
  callbacks: BrowserAudioSessionCallbacks,
) => BrowserAudioSession;

export const createRealBrowserAudioSession: BrowserAudioSessionFactory = (callbacks) => {
  const managedStreams: MediaStream[] = [];
  const sourceNodes: AudioNode[] = [];
  let fallbackRecordStream: MediaStream | null = null;
  let displayVideoTrack: MediaStreamTrack | null = null;
  let displaySurface: DisplaySurfaceKind = 'unknown';
  let audioCtx: AudioContext | null = null;
  let voiceGraph: ReturnType<typeof buildStudioVoiceGraph> | null = null;
  let analyserNode: AnalyserNode | null = null;
  let captureHandle: AudioCaptureHandle | null = null;
  let speechPreview: InstantSpeechPreviewHandle | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  const recordedBlobs: Blob[] = [];
  const pendingSnapshotWaiters: Array<() => void> = [];
  let chunksSinceCheckpoint = 0;
  let recorderMime = 'audio/webm';
  let paused = false;
  let stopped = false;
  let lastLevelEmitMs = 0;

  const baseOffsetMs =
    typeof callbacks.initialElapsedMs === 'number' && Number.isFinite(callbacks.initialElapsedMs)
      ? Math.max(0, Math.round(callbacks.initialElapsedMs))
      : 0;

  const stopManagedStreams = () => {
    for (const activeStream of managedStreams) {
      for (const track of activeStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // Ignore track cleanup errors
        }
      }
    }
    managedStreams.length = 0;
  };

  const teardownGraphAndStreams = async (): Promise<void> => {
    setActiveAcousticAnalyser(null);
    try {
      analyserNode?.disconnect();
      analyserNode = null;
      captureHandle?.disconnect();
      captureHandle = null;
      voiceGraph?.disconnectAll();
      voiceGraph = null;
      for (const node of sourceNodes) {
        try {
          node.disconnect();
        } catch {
          /* ignore */
        }
      }
      sourceNodes.length = 0;
    } catch {
      // Ignore disconnect errors
    }
    stopManagedStreams();
    fallbackRecordStream = null;
    const hadVideoTrack = displayVideoTrack !== null;
    displayVideoTrack = null;
    displaySurface = 'unknown';
    if (hadVideoTrack && callbacks.onDisplayVideoTrack) {
      try {
        callbacks.onDisplayVideoTrack(null, { displaySurface: 'unknown', trackLabel: '' });
      } catch {
        // Ignore teardown callback errors
      }
    }
    const ctxToClose = audioCtx;
    audioCtx = null;
    if (ctxToClose) {
      try {
        await ctxToClose.close();
      } catch {
        // Ignore
      }
    }
  };

  const resolveDenoiseEnabled = (): boolean => {
    if (callbacks.isDenoiseEnabled) return callbacks.isDenoiseEnabled();
    return callbacks.enableDenoise !== false;
  };

  const resolveMicSensitivity = (): number => {
    if (callbacks.getMicSensitivity) return callbacks.getMicSensitivity();
    if (typeof callbacks.micSensitivity === 'number' && Number.isFinite(callbacks.micSensitivity)) {
      return callbacks.micSensitivity;
    }
    return DEFAULT_MIC_SENSITIVITY;
  };

  const cadence: VadCadence =
    callbacks.capturePace === 'fast' ? 'responsive' : 'balanced';

  const segmenter = new VadChunkSegmenter({
    sampleRate: 16_000,
    cadence,
    initialElapsedMs: baseOffsetMs,
    getMicSensitivity: resolveMicSensitivity,
    onChunk: ({ samples, startMs, endMs }) => {
      const wavBytes = encodePcm16Wav(
        normalizeSpeechSamples(samples, { enableDenoise: resolveDenoiseEnabled() }),
        16_000,
      );
      if (!hasAudibleSpeechInWav(wavBytes, { strictShortClips: true })) {
        return;
      }
      callbacks.onSpeechChunk({ wavBytes, startMs, endMs });
    },
    onIdleSilence: (ms) => callbacks.onIdleSilence(ms),
  });

  const emitAudioCheckpoint = (): void => {
    if (!callbacks.onAudioCheckpoint || recordedBlobs.length === 0) return;
    const snapshot = new Blob(recordedBlobs, {
      type: mediaRecorder?.mimeType || recorderMime || 'audio/webm',
    });
    const totalElapsedMs = segmenter.getElapsedMs();
    const segmentElapsedMs = Math.max(0, totalElapsedMs - baseOffsetMs);
    try {
      callbacks.onAudioCheckpoint(snapshot, segmentElapsedMs, totalElapsedMs);
    } catch {
      // Ignore checkpoint listener errors so audio capture continues smoothly
    }
  };

  const pickSupportedMime = (): string => {
    if (typeof MediaRecorder === 'undefined') return '';
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/ogg;codecs=opus',
      'audio/mp4',
      'audio/webm',
    ];
    for (const mime of candidates) {
      if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(mime)) {
        return mime;
      }
    }
    return '';
  };

  const pauseActiveHandles = (): void => {
    captureHandle?.setPaused(true);
    speechPreview?.pause();
    setActiveAcousticAnalyser(null);
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      try {
        mediaRecorder.pause();
      } catch {
        /* ignore */
      }
    }
  };

  const abortFailedStart = async (): Promise<void> => {
    stopped = true;
    paused = true;
    speechPreview?.stop();
    speechPreview = null;
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      try {
        mediaRecorder.stop();
      } catch {
        /* ignore */
      }
    }
    mediaRecorder = null;
    await teardownGraphAndStreams();
  };

  const connectInputGraphNode = (
    ctx: AudioContext,
    mode: AudioCaptureMode,
    displayStream: MediaStream | null,
    micStream: MediaStream | null,
  ): AudioNode => {
    if (mode !== 'meeting' || !displayStream) {
      fallbackRecordStream = micStream;
      const micSource = ctx.createMediaStreamSource(micStream!);
      sourceNodes.push(micSource);
      return micSource;
    }

    const tabAudioTracks = displayStream
      .getAudioTracks()
      .filter((track) => track.readyState !== 'ended');
    let tabAudioOnlyStream: MediaStream = displayStream;
    if (typeof MediaStream !== 'undefined') {
      try {
        tabAudioOnlyStream = new MediaStream(tabAudioTracks as MediaStreamTrack[]);
      } catch {
        tabAudioOnlyStream = displayStream;
      }
    }
    fallbackRecordStream = tabAudioOnlyStream;

    const tabSource = ctx.createMediaStreamSource(tabAudioOnlyStream);
    sourceNodes.push(tabSource);
    if (!micStream) return tabSource;

    const mixBus = ctx.createGain();
    mixBus.gain.value = 1;
    sourceNodes.push(mixBus);
    tabSource.connect(mixBus);

    const micSource = ctx.createMediaStreamSource(micStream);
    sourceNodes.push(micSource);
    micSource.connect(mixBus);
    return mixBus;
  };

  const startArchiveMediaRecorder = (): void => {
    if (stopped || typeof MediaRecorder === 'undefined') return;
    try {
      recorderMime = pickSupportedMime();
      const recordTargetStream = voiceGraph?.processedStream ?? fallbackRecordStream;
      if (!recordTargetStream) return;
      mediaRecorder = recorderMime
        ? new MediaRecorder(recordTargetStream, { mimeType: recorderMime })
        : new MediaRecorder(recordTargetStream);
      mediaRecorder.ondataavailable = (ev) => {
        if (!ev.data || ev.data.size <= 0) return;
        recordedBlobs.push(ev.data);
        if (pendingSnapshotWaiters.length > 0) {
          const waiters = pendingSnapshotWaiters.splice(0, pendingSnapshotWaiters.length);
          for (const resolve of waiters) {
            resolve();
          }
        }
        chunksSinceCheckpoint += 1;
        if (chunksSinceCheckpoint >= 5) {
          chunksSinceCheckpoint = 0;
          emitAudioCheckpoint();
        }
      };
      mediaRecorder.start(1000);
      if (paused && mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.pause();
        } catch {
          /* ignore */
        }
      }
    } catch {
      mediaRecorder = null;
    }
  };

  const initializeAudioGraphAndRecorder = async (
    mode: AudioCaptureMode,
    displayStream: MediaStream | null,
    micStream: MediaStream | null,
  ): Promise<void> => {
    const AudioContextCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    audioCtx = new AudioContextCtor();
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    if (stopped) {
      await teardownGraphAndStreams();
      return;
    }

    const inputGraphNode = connectInputGraphNode(audioCtx, mode, displayStream, micStream);
    voiceGraph = buildStudioVoiceGraph(audioCtx, inputGraphNode);

    if (typeof audioCtx.createAnalyser === 'function') {
      analyserNode = audioCtx.createAnalyser();
      analyserNode.fftSize = 128;
      analyserNode.smoothingTimeConstant = 0.74;
      voiceGraph.outputNode.connect(analyserNode);
      if (!paused && !stopped) {
        setActiveAcousticAnalyser(analyserNode);
      }
    }

    captureHandle = await attachAudioCaptureNode(audioCtx, voiceGraph.outputNode, (frame16k) => {
      if (paused || stopped) return;
      segmenter.pushFrame(frame16k);
      const now = Date.now();
      if (now - lastLevelEmitMs >= 180) {
        lastLevelEmitMs = now;
        callbacks.onLevel(computeRmsDb(frame16k), segmenter.getElapsedMs());
      }
    });
    if (stopped) {
      await teardownGraphAndStreams();
      return;
    }
    if (paused) {
      captureHandle.setPaused(true);
      setActiveAcousticAnalyser(null);
    }

    if (callbacks.useBrowserSpeechPreview !== false && callbacks.onInterimSpeech) {
      const sharedTrack =
        (mode === 'mic' ? micStream?.getAudioTracks()[0] : null) ??
        voiceGraph.processedStream?.getAudioTracks()[0] ??
        micStream?.getAudioTracks()[0] ??
        displayStream?.getAudioTracks()[0] ??
        null;
      speechPreview = startInstantSpeechPreview({
        captureMode: mode,
        sharedTrack,
        onInterimSpeech: callbacks.onInterimSpeech,
        initiallyPaused: paused,
      });
      if (paused) {
        speechPreview.pause();
      }
    }

    startArchiveMediaRecorder();
  };

  return {
    async start(): Promise<void> {
      const mode: AudioCaptureMode = callbacks.captureMode ?? 'mic';
      let displayStream: MediaStream | null = null;
      let micStream: MediaStream | null = null;

      if (mode === 'meeting') {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
          callbacks.onMicError(DISPLAY_AUDIO_UNAVAILABLE_MESSAGE);
          throw new Error('getDisplayMedia unavailable');
        }
        const baseAudioConstraints: MediaTrackConstraints = {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        };
        const fallbackDisplayOptions: DisplayMediaStreamOptions = {
          video: true,
          audio: baseAudioConstraints,
        };
        const hasSupportedConstraintsProbe =
          typeof navigator.mediaDevices.getSupportedConstraints === 'function';
        const CaptureControllerCtor = resolveCaptureControllerCtor();
        const useExtendedDisplayOptions =
          Boolean(callbacks.onDisplayVideoTrack) ||
          callbacks.enableDisplayVideoTap === true ||
          hasSupportedConstraintsProbe ||
          CaptureControllerCtor !== null;

        let controller: CaptureControllerLike | null = null;
        try {
          if (useExtendedDisplayOptions) {
            if (CaptureControllerCtor) {
              try {
                controller = new CaptureControllerCtor();
              } catch {
                controller = null;
              }
            }
            const extendedOptions: ExtendedDisplayMediaStreamOptions = {
              video: {
                frameRate: { ideal: 2, max: 5 },
                width: { ideal: 1920, max: 2560 },
                height: { ideal: 1080, max: 1440 },
              },
              audio: baseAudioConstraints,
              selfBrowserSurface: 'exclude',
              surfaceSwitching: 'include',
              ...(controller ? { controller } : {}),
            };
            try {
              displayStream = await navigator.mediaDevices.getDisplayMedia(extendedOptions);
            } catch (extendedErr) {
              const extErrName =
                typeof extendedErr === 'object' && extendedErr !== null && 'name' in extendedErr
                  ? String((extendedErr as { name: unknown }).name)
                  : '';
              if (extErrName === 'TypeError' || extErrName === 'OverconstrainedError') {
                controller = null;
                displayStream = await navigator.mediaDevices.getDisplayMedia(fallbackDisplayOptions);
              } else {
                throw extendedErr;
              }
            }
          } else {
            displayStream = await navigator.mediaDevices.getDisplayMedia(fallbackDisplayOptions);
          }
        } catch (err) {
          const errName =
            typeof err === 'object' && err !== null && 'name' in err
              ? String((err as { name: unknown }).name)
              : '';
          if (errName === 'NotSupportedError' || errName === 'TypeError') {
            const tabAudioSupport = detectBrowserTabAudioSupport();
            callbacks.onMicError(
              tabAudioSupport.unsupportedMessage ?? DISPLAY_AUDIO_UNAVAILABLE_MESSAGE,
            );
          } else {
            callbacks.onMicError(SCREEN_SELECTION_CANCELLED_MESSAGE);
          }
          throw new Error('Display capture permission denied');
        }

        const tabAudioTracks = displayStream
          .getAudioTracks()
          .filter((track) => track.readyState !== 'ended');
        if (tabAudioTracks.length === 0) {
          displayVideoTrack = null;
          displaySurface = 'unknown';
          for (const track of displayStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore
            }
          }
          const tabAudioSupport = detectBrowserTabAudioSupport();
          callbacks.onMicError(
            tabAudioSupport.unsupportedMessage ?? CHROMIUM_TAB_AUDIO_MISSING_MESSAGE,
          );
          throw new Error('Shared display stream has no audio track');
        }

        // Read displaySurface synchronously BEFORE awaiting getUserMedia so
        // CaptureController.setFocusBehavior runs inside the allowed microtask.
        const liveVideoTrack =
          (typeof displayStream.getVideoTracks === 'function'
            ? displayStream.getVideoTracks().find((track) => track.readyState !== 'ended')
            : undefined) ?? null;
        displayVideoTrack = liveVideoTrack;
        displaySurface = readDisplaySurfaceFromTrack(liveVideoTrack);

        if (
          controller &&
          typeof controller.setFocusBehavior === 'function' &&
          (displaySurface === 'browser' || displaySurface === 'window') &&
          isTopLevelBrowsingContext()
        ) {
          try {
            controller.setFocusBehavior('focus-captured-surface');
          } catch {
            // Never abort audio capture if conditional focus is rejected
          }
        }

        managedStreams.push(displayStream);

        if (typeof navigator.mediaDevices.getUserMedia === 'function') {
          try {
            const candidateMic = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (candidateMic.getAudioTracks().length > 0) {
              micStream = candidateMic;
              managedStreams.push(candidateMic);
            } else {
              for (const track of candidateMic.getTracks()) track.stop();
            }
          } catch {
            micStream = null;
          }
        }
      } else {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
          callbacks.onMicError('Microphone access is not available in this browser.');
          throw new Error('getUserMedia unavailable');
        }
        try {
          micStream = await navigator.mediaDevices.getUserMedia({
            audio: {
              channelCount: 1,
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: true,
            },
          });
          managedStreams.push(micStream);
        } catch {
          callbacks.onMicError('Allow microphone access in your browser to start recording.');
          throw new Error('Microphone permission denied');
        }
      }

      if (stopped) {
        await teardownGraphAndStreams();
        return;
      }

      try {
        await initializeAudioGraphAndRecorder(mode, displayStream, micStream);
      } catch (err) {
        await abortFailedStart();
        throw err;
      }

      if (!stopped && mode === 'meeting' && displayVideoTrack && callbacks.onDisplayVideoTrack) {
        try {
          callbacks.onDisplayVideoTrack(displayVideoTrack, {
            displaySurface,
            trackLabel: typeof displayVideoTrack.label === 'string' ? displayVideoTrack.label : '',
          });
        } catch {
          // Never disturb meeting audio capture if video tap consumer throws
        }
      }
    },

    get displayVideoTrack(): MediaStreamTrack | null {
      return displayVideoTrack && displayVideoTrack.readyState !== 'ended'
        ? displayVideoTrack
        : null;
    },

    get displaySurface(): DisplaySurfaceKind {
      return displaySurface;
    },

    getDisplayVideoTrack(): MediaStreamTrack | null {
      return displayVideoTrack && displayVideoTrack.readyState !== 'ended'
        ? displayVideoTrack
        : null;
    },

    getDisplaySurface(): DisplaySurfaceKind {
      return displaySurface;
    },

    pause(): void {
      const wasPaused = paused;
      paused = true;
      pauseActiveHandles();
      if (wasPaused) return;
      segmenter.flushRemaining();
      if (recordedBlobs.length > 0 && callbacks.onAudioCheckpoint) {
        chunksSinceCheckpoint = 0;
        emitAudioCheckpoint();
      }
    },

    async resume(): Promise<void> {
      if (stopped) return;
      paused = false;
      if (audioCtx && audioCtx.state === 'suspended') {
        try {
          await audioCtx.resume();
        } catch (err) {
          paused = true;
          pauseActiveHandles();
          throw err;
        }
      }
      if (paused || stopped) {
        pauseActiveHandles();
        return;
      }
      captureHandle?.setPaused(false);
      speechPreview?.resume();
      if (analyserNode) setActiveAcousticAnalyser(analyserNode);
      if (mediaRecorder && mediaRecorder.state === 'paused') {
        try {
          mediaRecorder.resume();
        } catch {
          /* ignore */
        }
      }
    },

    async stop(): Promise<Blob | null> {
      stopped = true;
      paused = true;
      speechPreview?.stop();
      speechPreview = null;
      if (captureHandle) {
        captureHandle.setPaused(true);
        await captureHandle.flush();
      }
      segmenter.flushRemaining();

      let archiveBlob: Blob | null = null;
      if (mediaRecorder && mediaRecorder.state !== 'inactive') {
        await new Promise<void>((resolve) => {
          const rec = mediaRecorder!;
          rec.onstop = () => resolve();
          try {
            rec.stop();
          } catch {
            resolve();
          }
        });
      }
      if (recordedBlobs.length > 0) {
        archiveBlob = new Blob(recordedBlobs, {
          type: mediaRecorder?.mimeType || recorderMime || 'audio/webm',
        });
      }

      await teardownGraphAndStreams();
      return archiveBlob;
    },

    async getLiveAudioSnapshot(): Promise<{ blob: Blob; durationMs: number } | null> {
      if (
        mediaRecorder &&
        mediaRecorder.state === 'recording' &&
        typeof mediaRecorder.requestData === 'function'
      ) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const idx = pendingSnapshotWaiters.indexOf(finish);
            if (idx >= 0) pendingSnapshotWaiters.splice(idx, 1);
            resolve();
          };
          const timer = setTimeout(finish, 120);
          pendingSnapshotWaiters.push(finish);
          try {
            mediaRecorder?.requestData();
          } catch {
            finish();
          }
        });
      }
      if (recordedBlobs.length === 0) return null;
      const blob = new Blob(recordedBlobs, {
        type: mediaRecorder?.mimeType || recorderMime || 'audio/webm',
      });
      const durationMs = Math.max(0, segmenter.getElapsedMs() - baseOffsetMs);
      return { blob, durationMs };
    },
  };
};

// ---------------------------------------------------------------------------
// 3. Browser Lecture Audio Playback Controller
// ---------------------------------------------------------------------------

function resolvePlaybackAudioContextCtor(): typeof AudioContext | undefined {
  if (typeof window !== 'undefined') {
    const winCtor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (winCtor) return winCtor;
  }
  return typeof AudioContext !== 'undefined' ? AudioContext : undefined;
}

async function closeAudioContextAsync(ctx: AudioContext): Promise<void> {
  try {
    await ctx.close();
  } catch {
    // Ignore audio context close errors during teardown
  }
}

function closeAudioContextQuietly(ctx: AudioContext | null): void {
  if (!ctx) return;
  void closeAudioContextAsync(ctx);
}

export interface PcAudioPlayerOptions {
  resolveLiveAudio?: (lectureId: string) => Promise<LectureAudioSegment[] | null>;
  resolveClipAudio?: (
    lectureId: string,
    positionMs: number,
  ) => Promise<{ blob: Blob; startMs: number; durationMs: number } | null>;
}

const HTML_AUDIO_METADATA_TIMEOUT_MS = 1500;

export class PcAudioPlayerController {
  private audioEl: HTMLAudioElement | null = null;
  private audioObjectUrl: string | null = null;
  private playbackCtx: AudioContext | null = null;
  private playbackAnalyser: AnalyserNode | null = null;
  private primedCtx: AudioContext | null = null;
  private primedCtxSeq = 0;
  private primedResumePromise: Promise<void> | null = null;
  private readonly closedContexts = new WeakSet<AudioContext>();
  private decodedBuffer: AudioBuffer | null = null;
  private bufferSource: AudioBufferSourceNode | null = null;
  private bufferStartedCtxSec = 0;
  private bufferOffsetMs = 0;
  private bufferGen = 0;
  private opSeq = 0;
  private staleMedia = false;
  private clipOffsetMs = 0;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private state: PlaybackProgress = {
    lectureId: null,
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
  };

  constructor(
    private readonly onProgress: (progress: PlaybackProgress) => void,
    private readonly options?: PcAudioPlayerOptions,
  ) {}

  invalidateLectureMedia(lectureId: string): void {
    if (this.state.lectureId === lectureId) {
      this.staleMedia = true;
    }
  }

  getState(): PlaybackProgress {
    return this.state;
  }

  setSpeed(speed: number): void {
    if (this.decodedBuffer && this.playbackCtx && this.bufferSource && this.state.isPlaying) {
      this.bufferOffsetMs = this.computeBufferPositionMs();
      this.bufferStartedCtxSec = this.playbackCtx.currentTime;
      this.bufferSource.playbackRate.value = speed;
    }
    this.state = {
      ...this.state,
      speed,
      positionMs: this.decodedBuffer
        ? this.clipOffsetMs + this.bufferOffsetMs
        : this.state.positionMs,
    };
    if (this.audioEl) {
      this.audioEl.playbackRate = speed;
    }
    this.onProgress(this.state);
  }

  reset(): void {
    this.cleanup();
    this.state = {
      lectureId: null,
      positionMs: 0,
      durationMs: 0,
      isPlaying: false,
      speed: this.state.speed,
    };
    this.onProgress(this.state);
  }

  async seek(lectureId: string, positionMs: number, fallbackDurationMs: number): Promise<boolean> {
    const seq = ++this.opSeq;
    if (
      this.options?.resolveLiveAudio &&
      this.state.lectureId === lectureId &&
      positionMs >= Math.max(0, this.state.durationMs - 250)
    ) {
      this.staleMedia = true;
    }
    this.primePlaybackContextSync(lectureId, seq, positionMs);
    const ready = await this.ensureMediaLoaded(lectureId, fallbackDurationMs, seq, positionMs);
    if (seq !== this.opSeq) return true;
    if (!ready) return false;

    const effectiveSeekMs = Math.max(0, positionMs - this.clipOffsetMs);
    if (this.decodedBuffer && this.playbackCtx) {
      await this.startBufferPlaybackAt(lectureId, effectiveSeekMs, seq);
      return true;
    }

    await this.seekHtmlAudioElement(lectureId, effectiveSeekMs, seq);
    return true;
  }

  async togglePlayPause(
    lectureId: string | null,
    fallbackLectureId: string | null,
    fallbackDurationMs: number,
  ): Promise<boolean> {
    if (lectureId === null) {
      this.cleanup();
      this.state = { ...this.state, lectureId: null, isPlaying: false };
      this.onProgress(this.state);
      return true;
    }
    const targetId = lectureId || this.state.lectureId || fallbackLectureId;
    if (!targetId) return false;

    if (
      targetId === this.state.lectureId &&
      this.state.isPlaying &&
      (this.decodedBuffer || this.audioEl)
    ) {
      const seq = ++this.opSeq;
      if (this.decodedBuffer && this.playbackCtx) {
        await this.toggleBufferPlayPause(targetId, seq);
      } else {
        await this.toggleHtmlAudioPlayPause(targetId, seq);
      }
      return true;
    }

    const seq = ++this.opSeq;
    this.primePlaybackContextSync(targetId, seq);
    const ready = await this.ensureMediaLoaded(targetId, fallbackDurationMs, seq);
    if (seq !== this.opSeq) return true;
    if (!ready) return false;

    if (this.decodedBuffer && this.playbackCtx) {
      await this.toggleBufferPlayPause(targetId, seq);
      return true;
    }

    await this.toggleHtmlAudioPlayPause(targetId, seq);
    return true;
  }

  cleanup(): void {
    this.opSeq += 1;
    this.staleMedia = false;
    this.releaseMediaResources(false);
  }

  private closeContextOnce(ctx: AudioContext | null): void {
    if (!ctx || this.closedContexts.has(ctx)) return;
    this.closedContexts.add(ctx);
    closeAudioContextQuietly(ctx);
  }

  private primePlaybackContextSync(
    targetLectureId: string,
    seq: number,
    requestedPositionMs?: number,
  ): void {
    const canReuseClip = requestedPositionMs === undefined || this.clipOffsetMs === 0;
    const canReuseLoaded =
      !this.staleMedia &&
      canReuseClip &&
      this.state.lectureId === targetLectureId &&
      Boolean(this.decodedBuffer || this.audioEl);
    if (canReuseLoaded) {
      if (this.playbackCtx?.state === 'suspended' && typeof this.playbackCtx.resume === 'function') {
        void this.playbackCtx.resume().catch(() => undefined);
      }
      return;
    }

    if (this.primedCtx) {
      this.closeContextOnce(this.primedCtx);
      this.primedCtx = null;
      this.primedCtxSeq = 0;
      this.primedResumePromise = null;
    }

    const Ctor = resolvePlaybackAudioContextCtor();
    if (!Ctor) return;
    try {
      const ctx = new Ctor();
      this.primedCtx = ctx;
      this.primedCtxSeq = seq;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        this.primedResumePromise = ctx.resume().catch(() => undefined);
      } else {
        this.primedResumePromise = null;
      }
    } catch {
      this.primedCtx = null;
      this.primedCtxSeq = 0;
      this.primedResumePromise = null;
    }
  }

  private takePrimedContext(expectedSeq: number): AudioContext | null {
    if (!this.primedCtx || this.primedCtxSeq !== expectedSeq) return null;
    const ctx = this.primedCtx;
    this.primedCtx = null;
    this.primedCtxSeq = 0;
    return ctx;
  }

  private releaseUnusedPrimedContext(expectedSeq: number): void {
    if (!this.primedCtx || this.primedCtxSeq !== expectedSeq) return;
    const ctx = this.primedCtx;
    this.primedCtx = null;
    this.primedCtxSeq = 0;
    this.primedResumePromise = null;
    this.closeContextOnce(ctx);
  }

  private async waitForHtmlAudioMetadata(
    el: HTMLAudioElement,
    expectedSeq: number,
  ): Promise<boolean> {
    if (expectedSeq !== this.opSeq || this.audioEl !== el) return false;
    if (
      (typeof el.readyState === 'number' && el.readyState >= 1) ||
      typeof el.addEventListener !== 'function'
    ) {
      return true;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        el.removeEventListener('loadedmetadata', done);
        el.removeEventListener('canplay', done);
        el.removeEventListener('error', done);
        resolve();
      };
      const timer = setTimeout(done, HTML_AUDIO_METADATA_TIMEOUT_MS);
      el.addEventListener('loadedmetadata', done, { once: true });
      el.addEventListener('canplay', done, { once: true });
      el.addEventListener('error', done, { once: true });
    });
    return expectedSeq === this.opSeq && this.audioEl === el;
  }

  private async playHtmlAudioElement(
    el: HTMLAudioElement,
    expectedSeq: number,
  ): Promise<boolean> {
    if (this.playbackCtx?.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => undefined);
    }
    if (expectedSeq !== this.opSeq || this.audioEl !== el) return false;
    await el.play().catch(() => undefined);
    if (expectedSeq !== this.opSeq || this.audioEl !== el) {
      if (!el.paused) el.pause();
      return false;
    }
    if (!el.paused && this.playbackAnalyser) {
      setActiveAcousticAnalyser(this.playbackAnalyser);
    }
    return true;
  }

  private async seekHtmlAudioElement(
    lectureId: string,
    positionMs: number,
    expectedSeq: number,
  ): Promise<void> {
    const el = this.audioEl;
    if (!el) return;
    const metaReady = await this.waitForHtmlAudioMetadata(el, expectedSeq);
    if (!metaReady) return;
    const safeSec = Math.max(0, positionMs / 1000);
    el.currentTime = safeSec;
    const active = await this.playHtmlAudioElement(el, expectedSeq);
    if (!active) return;
    this.state = {
      ...this.state,
      lectureId,
      positionMs: this.clipOffsetMs + Math.round(safeSec * 1000),
      durationMs:
        Number.isFinite(el.duration) && el.duration > 0
          ? this.clipOffsetMs + Math.round(el.duration * 1000)
          : this.state.durationMs,
      isPlaying: !el.paused,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  private async toggleBufferPlayPause(targetId: string, expectedSeq: number): Promise<void> {
    if (this.state.isPlaying) {
      const pausedAt = this.computeBufferPositionMs();
      this.stopBufferSource();
      this.bufferOffsetMs = pausedAt;
      setActiveAcousticAnalyser(null);
      this.state = {
        ...this.state,
        lectureId: targetId,
        positionMs: this.clipOffsetMs + pausedAt,
        isPlaying: false,
      };
      this.onProgress(this.state);
      return;
    }
    const clipDurationMs = this.decodedBuffer
      ? Math.max(1000, Math.round(this.decodedBuffer.duration * 1000))
      : Math.max(0, this.state.durationMs - this.clipOffsetMs);
    const resumeMs =
      this.bufferOffsetMs >= clipDurationMs - 150 ? 0 : this.bufferOffsetMs;
    await this.startBufferPlaybackAt(targetId, resumeMs, expectedSeq);
  }

  private async toggleHtmlAudioPlayPause(targetId: string, expectedSeq: number): Promise<void> {
    const el = this.audioEl;
    if (!el) return;
    if (el.paused) {
      const active = await this.playHtmlAudioElement(el, expectedSeq);
      if (!active) return;
      this.startProgressLoop();
    } else {
      el.pause();
      setActiveAcousticAnalyser(null);
    }
    this.state = { ...this.state, lectureId: targetId, isPlaying: !el.paused };
    this.onProgress(this.state);
  }

  private releaseMediaResources(preservePrimed = false): void {
    setActiveAcousticAnalyser(null);
    this.stopBufferSource();
    this.decodedBuffer = null;
    this.bufferOffsetMs = 0;
    this.clipOffsetMs = 0;
    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
    if (this.playbackCtx) {
      this.closeContextOnce(this.playbackCtx);
      this.playbackCtx = null;
      this.playbackAnalyser = null;
    }
    if (!preservePrimed) {
      if (this.primedCtx) {
        this.closeContextOnce(this.primedCtx);
        this.primedCtx = null;
        this.primedCtxSeq = 0;
      }
      this.primedResumePromise = null;
    }
    if (this.audioEl) {
      try {
        this.audioEl.pause();
        this.audioEl.src = '';
      } catch {
        // Ignore
      }
      this.audioEl = null;
    }
    if (this.audioObjectUrl) {
      try {
        URL.revokeObjectURL(this.audioObjectUrl);
      } catch {
        // Ignore
      }
      this.audioObjectUrl = null;
    }
  }

  private stopBufferSource(): void {
    this.bufferGen += 1;
    if (!this.bufferSource) return;
    try {
      this.bufferSource.onended = null;
      this.bufferSource.stop();
      this.bufferSource.disconnect();
    } catch {
      // Ignore
    }
    this.bufferSource = null;
  }

  private computeBufferPositionMs(): number {
    if (!this.decodedBuffer || !this.playbackCtx) return this.bufferOffsetMs;
    const totalMs = Math.max(1, Math.round(this.decodedBuffer.duration * 1000));
    if (!this.state.isPlaying || !this.bufferSource) {
      return Math.min(totalMs, Math.max(0, this.bufferOffsetMs));
    }
    const elapsedSec = Math.max(0, this.playbackCtx.currentTime - this.bufferStartedCtxSec);
    return Math.min(totalMs, Math.round(this.bufferOffsetMs + elapsedSec * 1000 * this.state.speed));
  }

  private async startBufferPlaybackAt(
    lectureId: string,
    requestedMs: number,
    expectedSeq: number,
  ): Promise<void> {
    if (!this.decodedBuffer || !this.playbackCtx) return;
    this.stopBufferSource();
    if (this.playbackCtx.state === 'suspended') {
      if (this.primedResumePromise) {
        const pendingResume = this.primedResumePromise;
        this.primedResumePromise = null;
        await pendingResume;
      }
      if (expectedSeq !== this.opSeq || !this.playbackCtx || !this.decodedBuffer) return;
      if (this.playbackCtx.state === 'suspended') {
        await this.playbackCtx.resume().catch(() => undefined);
      }
    }
    this.primedResumePromise = null;
    if (expectedSeq !== this.opSeq || !this.playbackCtx || !this.decodedBuffer) return;

    const totalMs = Math.max(1, Math.round(this.decodedBuffer.duration * 1000));
    const clampedMs = Math.min(Math.max(0, Math.round(requestedMs)), Math.max(0, totalMs - 10));
    const gen = this.bufferGen;
    const src = this.playbackCtx.createBufferSource();
    src.buffer = this.decodedBuffer;
    src.playbackRate.value = this.state.speed;
    if (this.playbackAnalyser) {
      src.connect(this.playbackAnalyser);
    } else {
      src.connect(this.playbackCtx.destination);
    }
    src.onended = () => {
      if (gen !== this.bufferGen) return;
      this.bufferSource = null;
      this.bufferOffsetMs = totalMs;
      setActiveAcousticAnalyser(null);
      this.state = {
        ...this.state,
        positionMs: this.clipOffsetMs + totalMs,
        durationMs: this.clipOffsetMs + totalMs,
        isPlaying: false,
      };
      this.onProgress(this.state);
    };
    this.bufferOffsetMs = clampedMs;
    this.bufferStartedCtxSec = this.playbackCtx.currentTime;
    this.bufferSource = src;
    src.start(0, clampedMs / 1000);
    if (this.playbackAnalyser) {
      setActiveAcousticAnalyser(this.playbackAnalyser);
    }
    this.state = {
      ...this.state,
      lectureId,
      positionMs: this.clipOffsetMs + clampedMs,
      durationMs: this.clipOffsetMs + totalMs,
      isPlaying: true,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  private async decodeSingleSegment(
    ctx: AudioContext,
    blob: Blob,
    expectedSeq: number,
  ): Promise<AudioBuffer | null> {
    const rawBuf = await readBlobArrayBuffer(blob);
    if (expectedSeq !== this.opSeq) return null;
    const copyBuf =
      rawBuf && typeof (rawBuf as ArrayBuffer).slice === 'function'
        ? rawBuf.slice(0)
        : new ArrayBuffer(0);
    const decoded = await ctx.decodeAudioData(copyBuf);
    if (expectedSeq !== this.opSeq) return null;
    return decoded && decoded.duration > 0 ? decoded : null;
  }

  private async decodeSegmentToMono16k(
    ctx: AudioContext,
    blob: Blob,
    expectedSeq: number,
  ): Promise<Float32Array | null> {
    try {
      const decoded = await this.decodeSingleSegment(ctx, blob, expectedSeq);
      if (!decoded || typeof decoded.getChannelData !== 'function') return null;
      const mono = mixAudioBufferToMono(decoded);
      return downsampleTo16kHz(mono, decoded.sampleRate || 16_000);
    } catch {
      // Skip undecodable segment and keep remaining segments playable
      return null;
    }
  }

  private async assembleMultiSegmentBuffer(
    ctx: AudioContext,
    segments: readonly LectureAudioSegment[],
    expectedSeq: number,
  ): Promise<AudioBuffer | null> {
    if (typeof ctx.createBuffer !== 'function') return null;

    const normalizedChunks: Float32Array[] = [];
    let totalSamples = 0;
    for (const seg of segments) {
      if (expectedSeq !== this.opSeq) return null;
      const mono16k = await this.decodeSegmentToMono16k(ctx, seg.blob, expectedSeq);
      if (expectedSeq !== this.opSeq) return null;
      if (mono16k && mono16k.length > 0) {
        normalizedChunks.push(mono16k);
        totalSamples += mono16k.length;
      }
    }

    if (expectedSeq !== this.opSeq || totalSamples === 0) return null;
    const stitched = ctx.createBuffer(1, totalSamples, 16_000);
    const out = stitched.getChannelData(0);
    let offset = 0;
    for (const chunk of normalizedChunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return stitched.duration > 0 ? stitched : null;
  }

  private async decodeSegmentsToAudioBuffer(
    ctx: AudioContext,
    segments: readonly LectureAudioSegment[],
    expectedSeq: number,
  ): Promise<AudioBuffer | null> {
    if (typeof ctx.decodeAudioData !== 'function' || typeof ctx.createBufferSource !== 'function') {
      return null;
    }
    if (segments.length === 1) {
      return this.decodeSingleSegment(ctx, segments[0]!.blob, expectedSeq);
    }
    return this.assembleMultiSegmentBuffer(ctx, segments, expectedSeq);
  }

  private async tryLoadWebAudioBuffer(
    lectureId: string,
    segments: readonly LectureAudioSegment[],
    expectedSeq: number,
  ): Promise<boolean> {
    const Ctor = resolvePlaybackAudioContextCtor();
    if (!Ctor) return false;

    let ctx: AudioContext | null = null;
    try {
      ctx = this.takePrimedContext(expectedSeq) ?? new Ctor();
      const decoded = await this.decodeSegmentsToAudioBuffer(ctx, segments, expectedSeq);
      if (!decoded || expectedSeq !== this.opSeq) {
        this.closeContextOnce(ctx);
        this.primedResumePromise = null;
        return false;
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.74;
      analyser.connect(ctx.destination);

      this.playbackCtx = ctx;
      this.playbackAnalyser = analyser;
      this.decodedBuffer = decoded;
      const totalMs = Math.max(1000, Math.round(decoded.duration * 1000));
      this.state = {
        lectureId,
        positionMs: 0,
        durationMs: totalMs,
        isPlaying: false,
        speed: this.state.speed,
      };
      return true;
    } catch {
      this.closeContextOnce(ctx);
      this.primedResumePromise = null;
      return false;
    }
  }

  private attachHtmlAudioAnalyser(el: HTMLAudioElement, expectedSeq: number): void {
    const Ctor = resolvePlaybackAudioContextCtor();
    if (!Ctor) return;
    let ctx: AudioContext | null = null;
    try {
      ctx = this.takePrimedContext(expectedSeq) ?? new Ctor();
      if (typeof ctx.createMediaElementSource !== 'function') {
        this.closeContextOnce(ctx);
        this.primedResumePromise = null;
        return;
      }
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 128;
      analyser.smoothingTimeConstant = 0.74;
      analyser.connect(ctx.destination);
      const mediaSrc = ctx.createMediaElementSource(el);
      mediaSrc.connect(analyser);
      this.playbackCtx = ctx;
      this.playbackAnalyser = analyser;
    } catch {
      this.closeContextOnce(ctx);
      this.primedResumePromise = null;
    }
  }

  private async tryLoadHtmlAudioFallback(
    lectureId: string,
    segments: readonly LectureAudioSegment[],
    fallbackDurationMs: number,
    expectedSeq: number,
  ): Promise<boolean> {
    if (typeof Audio === 'undefined') {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }
    const fallbackBlob =
      segments.length === 1
        ? segments[0]!.blob
        : await stitchAudioSegmentsToWav(segments, decodeAudioBlobToMono16k);
    if (expectedSeq !== this.opSeq || !fallbackBlob) {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }

    const objectUrl = URL.createObjectURL(fallbackBlob);
    this.audioObjectUrl = objectUrl;
    const el = new Audio(objectUrl);
    el.playbackRate = this.state.speed;
    el.onended = () => {
      setActiveAcousticAnalyser(null);
      this.state = { ...this.state, isPlaying: false };
      this.onProgress(this.state);
    };
    this.attachHtmlAudioAnalyser(el, expectedSeq);
    this.audioEl = el;
    const segmentsDurationMs = segments.reduce((acc, seg) => acc + seg.durationMs, 0);
    this.state = {
      lectureId,
      positionMs: 0,
      durationMs: fallbackDurationMs || segmentsDurationMs || 60_000,
      isPlaying: false,
      speed: this.state.speed,
    };
    return true;
  }

  private async ensureMediaLoaded(
    lectureId: string,
    fallbackDurationMs: number,
    expectedSeq: number,
    requestedPositionMs?: number,
  ): Promise<boolean> {
    const canReuseLoaded = requestedPositionMs === undefined || this.clipOffsetMs === 0;
    if (
      !this.staleMedia &&
      canReuseLoaded &&
      this.state.lectureId === lectureId &&
      (this.decodedBuffer || this.audioEl)
    ) {
      return expectedSeq === this.opSeq;
    }
    this.releaseMediaResources(true);
    this.staleMedia = false;
    this.clipOffsetMs = 0;
    const liveResolved = this.options?.resolveLiveAudio
      ? await Promise.resolve(this.options.resolveLiveAudio(lectureId)).catch(() => null)
      : null;
    if (expectedSeq !== this.opSeq) {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }
    let segments =
      liveResolved && liveResolved.length > 0
        ? liveResolved
        : await loadLectureAudioSegments(lectureId);

    if (expectedSeq !== this.opSeq) {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }

    if (segments.length === 0 && requestedPositionMs !== undefined && this.options?.resolveClipAudio) {
      const clipAudio = await this.options
        .resolveClipAudio(lectureId, requestedPositionMs)
        .catch(() => null);
      if (expectedSeq !== this.opSeq) {
        this.releaseUnusedPrimedContext(expectedSeq);
        return false;
      }
      if (clipAudio && clipAudio.blob.size > 0) {
        this.clipOffsetMs = Math.max(0, Math.round(clipAudio.startMs));
        segments = [{ blob: clipAudio.blob, durationMs: clipAudio.durationMs }];
      }
    }

    if (expectedSeq !== this.opSeq || segments.length === 0) {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }

    if (await this.tryLoadWebAudioBuffer(lectureId, segments, expectedSeq)) {
      return true;
    }
    if (expectedSeq !== this.opSeq) {
      this.releaseUnusedPrimedContext(expectedSeq);
      return false;
    }

    return this.tryLoadHtmlAudioFallback(lectureId, segments, fallbackDurationMs, expectedSeq);
  }

  private startProgressLoop(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = setInterval(() => {
      if (this.decodedBuffer && this.playbackCtx) {
        if (!this.state.isPlaying || !this.bufferSource) return;
        const pos = this.computeBufferPositionMs();
        const dur = Math.max(1000, Math.round(this.decodedBuffer.duration * 1000));
        this.state = {
          ...this.state,
          positionMs: this.clipOffsetMs + pos,
          durationMs: this.clipOffsetMs + dur,
          isPlaying: true,
        };
        this.onProgress(this.state);
        return;
      }
      if (!this.audioEl || this.audioEl.paused || (this.audioEl as { seeking?: boolean }).seeking) {
        return;
      }
      const hasFiniteDuration = Number.isFinite(this.audioEl.duration) && this.audioEl.duration > 0;
      const nextDurationMs = hasFiniteDuration
        ? this.clipOffsetMs + Math.round(this.audioEl.duration * 1000)
        : this.state.durationMs;
      this.state = {
        ...this.state,
        positionMs: this.clipOffsetMs + Math.round(this.audioEl.currentTime * 1000),
        durationMs: nextDurationMs,
        isPlaying: true,
      };
      this.onProgress(this.state);
    }, 250);
  }
}
