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
import { loadPcAudioBlob } from './pcStorage';

export {
  analyzeSpeechFrame,
  buildStudioVoiceGraph,
  ClassroomVadClassifier,
  computeMicSensitivityThresholdScale,
  computeRmsDb,
  DEFAULT_MIC_SENSITIVITY,
  downsampleTo16kHz,
  encodePcm16Wav,
  normalizeSpeechSamples,
  slicePcmIntoOverlappingSpeechChunks,
  VadChunkSegmenter,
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

function readAscii(bytes: Uint8Array, offset: number, len: number): string {
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(bytes[offset + i]!);
  }
  return out;
}

function decodePcm16Mono16kWav(wavBytes: Uint8Array): Int16Array | null {
  if (wavBytes.byteLength <= 44) return null;
  if (readAscii(wavBytes, 0, 4) !== 'RIFF' || readAscii(wavBytes, 8, 4) !== 'WAVE') return null;
  if (readAscii(wavBytes, 12, 4) !== 'fmt ' || readAscii(wavBytes, 36, 4) !== 'data') return null;

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const fmtChunkSize = view.getUint32(16, true);
  const audioFormat = view.getUint16(20, true);
  const numChannels = view.getUint16(22, true);
  const sampleRate = view.getUint32(24, true);
  const bitsPerSample = view.getUint16(34, true);
  if (
    fmtChunkSize !== 16 ||
    audioFormat !== 1 ||
    numChannels !== 1 ||
    sampleRate !== 16_000 ||
    bitsPerSample !== 16
  ) {
    return null;
  }

  const dataByteLen = view.getUint32(40, true);
  if (dataByteLen < 2 || dataByteLen % 2 !== 0 || 44 + dataByteLen > wavBytes.byteLength) {
    return null;
  }

  const sampleCount = dataByteLen / 2;
  const pcm = new Int16Array(sampleCount);
  for (let i = 0; i < sampleCount; i += 1) {
    pcm[i] = view.getInt16(44 + i * 2, true);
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

export async function decodeAudioBlobToMono16k(blob: Blob): Promise<Float32Array | null> {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;

  const ctx = new Ctor();
  try {
    const arrayBuf = await blob.arrayBuffer();
    const audioBuf = await ctx.decodeAudioData(arrayBuf.slice(0));
    const ch0 = audioBuf.getChannelData(0);
    const mono = new Float32Array(ch0.length);
    if (audioBuf.numberOfChannels > 1) {
      const ch1 = audioBuf.getChannelData(1);
      for (let i = 0; i < mono.length; i += 1) {
        mono[i] = (ch0[i]! + ch1[i]!) * 0.5;
      }
    } else {
      mono.set(ch0);
    }
    return downsampleTo16kHz(mono, audioBuf.sampleRate);
  } catch {
    return null;
  } finally {
    try {
      await ctx.close();
    } catch {
      // Ignore
    }
  }
}

export type DecodedSavedAudioResult =
  | { ok: true; chunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> }
  | { ok: false; reason: 'too_short' | 'no_speech' };

export async function decodeSavedAudioToSpeechChunks(
  blob: Blob,
): Promise<DecodedSavedAudioResult> {
  const samples16k = await decodeAudioBlobToMono16k(blob);
  if (!samples16k || samples16k.length < 8000) {
    return { ok: false, reason: 'too_short' };
  }
  const chunks = slicePcmIntoOverlappingSpeechChunks(samples16k, 16_000);
  if (chunks.length === 0) {
    return { ok: false, reason: 'no_speech' };
  }
  return { ok: true, chunks };
}

// ---------------------------------------------------------------------------
// 2. Browser Live Audio Capture Session
// ---------------------------------------------------------------------------

export type AudioCaptureMode = 'mic' | 'meeting';

export interface BrowserAudioSessionCallbacks {
  captureMode?: AudioCaptureMode;
  capturePace?: CapturePace;
  micSensitivity?: number;
  getMicSensitivity?: () => number;
  enableDenoise?: boolean;
  isDenoiseEnabled?: () => boolean;
  useBrowserSpeechPreview?: boolean;
  onLevel: (rmsDb: number, elapsedMs: number) => void;
  onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  onIdleSilence: (silenceDurationMs: number) => void;
  onMicError: (message: string) => void;
  onInterimSpeech?: (text: string) => void;
  /** Same recognition stream, but each update is offered for a transcript. */
  onSpeechResult?: (text: string, isFinal: boolean) => void;
  /** BCP-47 tag used by the browser recogniser. */
  speechLanguage?: string;
}

export interface BrowserAudioSession {
  start(): Promise<void>;
  pause(): void;
  resume(): Promise<void>;
  stop(): Promise<Blob | null>;
}

export type BrowserAudioSessionFactory = (
  callbacks: BrowserAudioSessionCallbacks,
) => BrowserAudioSession;

export const createRealBrowserAudioSession: BrowserAudioSessionFactory = (callbacks) => {
  const managedStreams: MediaStream[] = [];
  const sourceNodes: AudioNode[] = [];
  let fallbackRecordStream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let voiceGraph: ReturnType<typeof buildStudioVoiceGraph> | null = null;
  let analyserNode: AnalyserNode | null = null;
  let captureHandle: AudioCaptureHandle | null = null;
  let speechPreview: InstantSpeechPreviewHandle | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  const recordedBlobs: Blob[] = [];
  let recorderMime = 'audio/webm';
  let paused = false;
  let lastLevelEmitMs = 0;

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
    getMicSensitivity: resolveMicSensitivity,
    onChunk: ({ samples, startMs, endMs }) => {
      const wavBytes = encodePcm16Wav(
        normalizeSpeechSamples(samples, { enableDenoise: resolveDenoiseEnabled() }),
        16_000,
      );
      callbacks.onSpeechChunk({ wavBytes, startMs, endMs });
    },
    onIdleSilence: (ms) => callbacks.onIdleSilence(ms),
  });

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

  return {
    async start(): Promise<void> {
      const mode: AudioCaptureMode = callbacks.captureMode ?? 'mic';
      let displayStream: MediaStream | null = null;
      let micStream: MediaStream | null = null;

      if (mode === 'meeting') {
        if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
          callbacks.onMicError('Screen and tab audio sharing is not available in this browser.');
          throw new Error('getDisplayMedia unavailable');
        }
        try {
          displayStream = await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          });
        } catch {
          callbacks.onMicError('Share a browser tab with audio enabled to capture your meeting.');
          throw new Error('Display capture permission denied');
        }

        const tabAudioTracks = displayStream.getAudioTracks();
        if (tabAudioTracks.length === 0) {
          for (const track of displayStream.getTracks()) {
            try {
              track.stop();
            } catch {
              // Ignore
            }
          }
          callbacks.onMicError('Share a browser tab with audio enabled to capture your meeting.');
          throw new Error('Shared display stream has no audio track');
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

      const AudioContextCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtx = new AudioContextCtor();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      let inputGraphNode: AudioNode;
      if (mode === 'meeting' && displayStream) {
        const tabAudioTracks = displayStream.getAudioTracks();
        let tabAudioOnlyStream: MediaStream = displayStream;
        if (typeof MediaStream !== 'undefined') {
          try {
            tabAudioOnlyStream = new MediaStream(tabAudioTracks as MediaStreamTrack[]);
          } catch {
            tabAudioOnlyStream = displayStream;
          }
        }
        fallbackRecordStream = tabAudioOnlyStream;

        const tabSource = audioCtx.createMediaStreamSource(tabAudioOnlyStream);
        sourceNodes.push(tabSource);

        if (micStream) {
          const mixBus = audioCtx.createGain();
          mixBus.gain.value = 1;
          sourceNodes.push(mixBus);
          tabSource.connect(mixBus);

          const micSource = audioCtx.createMediaStreamSource(micStream);
          sourceNodes.push(micSource);
          micSource.connect(mixBus);
          inputGraphNode = mixBus;
        } else {
          inputGraphNode = tabSource;
        }
      } else {
        fallbackRecordStream = micStream;
        const micSource = audioCtx.createMediaStreamSource(micStream!);
        sourceNodes.push(micSource);
        inputGraphNode = micSource;
      }

      voiceGraph = buildStudioVoiceGraph(audioCtx, inputGraphNode);

      if (typeof audioCtx.createAnalyser === 'function') {
        analyserNode = audioCtx.createAnalyser();
        analyserNode.fftSize = 128;
        analyserNode.smoothingTimeConstant = 0.74;
        voiceGraph.outputNode.connect(analyserNode);
        setActiveAcousticAnalyser(analyserNode);
      }

      captureHandle = await attachAudioCaptureNode(audioCtx, voiceGraph.outputNode, (frame16k) => {
        if (paused) return;
        segmenter.pushFrame(frame16k);
        const now = Date.now();
        if (now - lastLevelEmitMs >= 180) {
          lastLevelEmitMs = now;
          callbacks.onLevel(computeRmsDb(frame16k), segmenter.getElapsedMs());
        }
      });

      if (
        callbacks.useBrowserSpeechPreview !== false &&
        (callbacks.onInterimSpeech || callbacks.onSpeechResult)
      ) {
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
          onSpeechResult: callbacks.onSpeechResult,
          lang: callbacks.speechLanguage,
        });
      }

      if (typeof MediaRecorder !== 'undefined') {
        try {
          recorderMime = pickSupportedMime();
          const recordTargetStream = voiceGraph.processedStream ?? fallbackRecordStream;
          if (recordTargetStream) {
            mediaRecorder = recorderMime
              ? new MediaRecorder(recordTargetStream, { mimeType: recorderMime })
              : new MediaRecorder(recordTargetStream);
            mediaRecorder.ondataavailable = (ev) => {
              if (ev.data && ev.data.size > 0) {
                recordedBlobs.push(ev.data);
              }
            };
            mediaRecorder.start(1000);
          }
        } catch {
          mediaRecorder = null;
        }
      }
    },

    pause(): void {
      if (paused) return;
      paused = true;
      captureHandle?.setPaused(true);
      speechPreview?.pause();
      setActiveAcousticAnalyser(null);
      segmenter.flushRemaining();
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.pause();
        } catch {
          /* ignore */
        }
      }
    },

    async resume(): Promise<void> {
      paused = false;
      captureHandle?.setPaused(false);
      speechPreview?.resume();
      if (analyserNode) setActiveAcousticAnalyser(analyserNode);
      if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
      if (mediaRecorder && mediaRecorder.state === 'paused') {
        try {
          mediaRecorder.resume();
        } catch {
          /* ignore */
        }
      }
    },

    async stop(): Promise<Blob | null> {
      speechPreview?.stop();
      speechPreview = null;
      if (captureHandle) {
        captureHandle.setPaused(true);
        await captureHandle.flush();
      }
      paused = true;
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

      setActiveAcousticAnalyser(null);
      try {
        analyserNode?.disconnect();
        captureHandle?.disconnect();
        captureHandle = null;
        voiceGraph?.disconnectAll();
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
      if (audioCtx) {
        try {
          await audioCtx.close();
        } catch {
          // Ignore
        }
      }
      audioCtx = null;
      return archiveBlob;
    },
  };
};

// ---------------------------------------------------------------------------
// 3. Browser Lecture Audio Playback Controller
// ---------------------------------------------------------------------------

export class PcAudioPlayerController {
  private audioEl: HTMLAudioElement | null = null;
  private audioObjectUrl: string | null = null;
  private playbackCtx: AudioContext | null = null;
  private playbackAnalyser: AnalyserNode | null = null;
  private decodedBuffer: AudioBuffer | null = null;
  private bufferSource: AudioBufferSourceNode | null = null;
  private bufferStartedCtxSec = 0;
  private bufferOffsetMs = 0;
  private bufferGen = 0;
  private opSeq = 0;
  private playbackTimer: ReturnType<typeof setInterval> | null = null;
  private state: PlaybackProgress = {
    lectureId: null,
    positionMs: 0,
    durationMs: 0,
    isPlaying: false,
    speed: 1.0,
  };

  constructor(private readonly onProgress: (progress: PlaybackProgress) => void) {}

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
      positionMs: this.decodedBuffer ? this.bufferOffsetMs : this.state.positionMs,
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

  async seek(lectureId: string, positionMs: number, fallbackDurationMs: number): Promise<void> {
    const seq = ++this.opSeq;
    const ready = await this.ensureMediaLoaded(lectureId, fallbackDurationMs);
    if (!ready || seq !== this.opSeq) return;

    if (this.decodedBuffer && this.playbackCtx) {
      await this.startBufferPlaybackAt(lectureId, positionMs);
      return;
    }

    const el = this.audioEl;
    if (!el) return;
    const safeSec = Math.max(0, positionMs / 1000);
    el.currentTime = safeSec;
    if (this.playbackCtx?.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => undefined);
    }
    await el.play().catch(() => undefined);
    if (!el.paused && this.playbackAnalyser) {
      setActiveAcousticAnalyser(this.playbackAnalyser);
    }
    this.state = {
      ...this.state,
      lectureId,
      positionMs: Math.round(safeSec * 1000),
      durationMs:
        Number.isFinite(el.duration) && el.duration > 0
          ? Math.round(el.duration * 1000)
          : this.state.durationMs,
      isPlaying: !el.paused,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  async togglePlayPause(
    lectureId: string | null,
    fallbackLectureId: string | null,
    fallbackDurationMs: number,
  ): Promise<void> {
    if (lectureId === null) {
      this.cleanup();
      this.state = { ...this.state, lectureId: null, isPlaying: false };
      this.onProgress(this.state);
      return;
    }
    const targetId = lectureId || this.state.lectureId || fallbackLectureId;
    if (!targetId) return;
    const seq = ++this.opSeq;
    const ready = await this.ensureMediaLoaded(targetId, fallbackDurationMs);
    if (!ready || seq !== this.opSeq) return;

    if (this.decodedBuffer && this.playbackCtx) {
      if (this.state.isPlaying) {
        const pausedAt = this.computeBufferPositionMs();
        this.stopBufferSource();
        this.bufferOffsetMs = pausedAt;
        setActiveAcousticAnalyser(null);
        this.state = {
          ...this.state,
          lectureId: targetId,
          positionMs: pausedAt,
          isPlaying: false,
        };
        this.onProgress(this.state);
      } else {
        const resumeMs =
          this.bufferOffsetMs >= this.state.durationMs - 150 ? 0 : this.bufferOffsetMs;
        await this.startBufferPlaybackAt(targetId, resumeMs);
      }
      return;
    }

    const el = this.audioEl;
    if (!el) return;
    if (el.paused) {
      if (this.playbackCtx?.state === 'suspended') {
        await this.playbackCtx.resume().catch(() => undefined);
      }
      await el.play().catch(() => undefined);
      if (!el.paused && this.playbackAnalyser) {
        setActiveAcousticAnalyser(this.playbackAnalyser);
      }
      this.startProgressLoop();
    } else {
      el.pause();
      setActiveAcousticAnalyser(null);
    }
    this.state = { ...this.state, lectureId: targetId, isPlaying: !el.paused };
    this.onProgress(this.state);
  }

  cleanup(): void {
    this.opSeq += 1;
    this.releaseMediaResources();
  }

  private releaseMediaResources(): void {
    setActiveAcousticAnalyser(null);
    this.stopBufferSource();
    this.decodedBuffer = null;
    this.bufferOffsetMs = 0;
    if (this.playbackTimer) {
      clearInterval(this.playbackTimer);
      this.playbackTimer = null;
    }
    if (this.playbackCtx) {
      try {
        void this.playbackCtx.close();
      } catch {
        // Ignore
      }
      this.playbackCtx = null;
      this.playbackAnalyser = null;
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

  private async startBufferPlaybackAt(lectureId: string, requestedMs: number): Promise<void> {
    if (!this.decodedBuffer || !this.playbackCtx) return;
    this.stopBufferSource();
    if (this.playbackCtx.state === 'suspended') {
      await this.playbackCtx.resume().catch(() => undefined);
    }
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
      this.state = { ...this.state, positionMs: totalMs, durationMs: totalMs, isPlaying: false };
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
      positionMs: clampedMs,
      durationMs: totalMs,
      isPlaying: true,
    };
    this.startProgressLoop();
    this.onProgress(this.state);
  }

  private async ensureMediaLoaded(
    lectureId: string,
    fallbackDurationMs: number,
  ): Promise<boolean> {
    if (this.state.lectureId === lectureId && (this.decodedBuffer || this.audioEl)) {
      return true;
    }
    this.releaseMediaResources();
    const blob = await loadPcAudioBlob(lectureId);
    if (!blob) return false;

    const Ctor =
      (typeof window !== 'undefined'
        ? window.AudioContext ||
          (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined) ??
      (typeof AudioContext !== 'undefined' ? AudioContext : undefined);

    if (Ctor) {
      try {
        const ctx = new Ctor();
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.74;
        analyser.connect(ctx.destination);
        this.playbackCtx = ctx;
        this.playbackAnalyser = analyser;

        if (typeof ctx.decodeAudioData === 'function' && typeof ctx.createBufferSource === 'function') {
          const rawBuf =
            typeof blob.arrayBuffer === 'function'
              ? await blob.arrayBuffer()
              : await new Response(blob).arrayBuffer();
          const copyBuf =
            rawBuf && typeof (rawBuf as ArrayBuffer).slice === 'function'
              ? rawBuf.slice(0)
              : new ArrayBuffer(0);
          const decoded = await ctx.decodeAudioData(copyBuf);
          if (decoded && decoded.duration > 0) {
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
          }
        }
      } catch {
        // Fall through to HTMLAudioElement fallback
      }
    }

    if (typeof Audio === 'undefined') return false;
    this.audioObjectUrl = URL.createObjectURL(blob);
    const el = new Audio(this.audioObjectUrl);
    el.playbackRate = this.state.speed;
    el.onended = () => {
      setActiveAcousticAnalyser(null);
      this.state = { ...this.state, isPlaying: false };
      this.onProgress(this.state);
    };
    if (this.playbackCtx && this.playbackAnalyser) {
      try {
        const mediaSrc = this.playbackCtx.createMediaElementSource(el);
        mediaSrc.connect(this.playbackAnalyser);
      } catch {
        // Ignore
      }
    }
    this.audioEl = el;
    this.state = {
      lectureId,
      positionMs: 0,
      durationMs: fallbackDurationMs || 60_000,
      isPlaying: false,
      speed: this.state.speed,
    };
    return true;
  }

  private startProgressLoop(): void {
    if (this.playbackTimer) clearInterval(this.playbackTimer);
    this.playbackTimer = setInterval(() => {
      if (this.decodedBuffer && this.playbackCtx) {
        if (!this.state.isPlaying || !this.bufferSource) return;
        const pos = this.computeBufferPositionMs();
        const dur = Math.max(1000, Math.round(this.decodedBuffer.duration * 1000));
        this.state = { ...this.state, positionMs: pos, durationMs: dur, isPlaying: true };
        this.onProgress(this.state);
        return;
      }
      if (!this.audioEl || this.audioEl.paused || (this.audioEl as { seeking?: boolean }).seeking) {
        return;
      }
      const dur =
        Number.isFinite(this.audioEl.duration) && this.audioEl.duration > 0
          ? Math.round(this.audioEl.duration * 1000)
          : this.state.durationMs;
      this.state = {
        ...this.state,
        positionMs: Math.round(this.audioEl.currentTime * 1000),
        durationMs: dur,
        isPlaying: true,
      };
      this.onProgress(this.state);
    }, 250);
  }
}
