import { setActiveAcousticAnalyser } from './acousticFeed';
import {
  buildStudioVoiceGraph,
  ClassroomVadClassifier,
  normalizeSpeechSamples,
} from './pcAudioDsp';
import {
  attachAudioCaptureNode,
  type AudioCaptureHandle,
  type InstantSpeechPreviewHandle,
  startInstantSpeechPreview,
} from './pcAudioWorklet';
import { readStoredNotePreferences } from './pcPromptRecipes';

export function downsampleTo16kHz(
  samples: Float32Array,
  inputSampleRate: number,
): Float32Array {
  const targetRate = 16_000;
  if (inputSampleRate <= 0 || samples.length === 0) {
    return new Float32Array(0);
  }
  if (inputSampleRate === targetRate) {
    return samples.slice();
  }

  const ratio = inputSampleRate / targetRate;
  const outputLength = Math.max(1, Math.round(samples.length / ratio));
  const out = new Float32Array(outputLength);

  if (ratio > 1) {
    let offsetResult = 0;
    let offsetBuffer = 0;
    while (offsetResult < out.length) {
      const nextOffsetBuffer = Math.min(
        samples.length,
        Math.round((offsetResult + 1) * ratio),
      );
      let accum = 0;
      let count = 0;
      for (let i = offsetBuffer; i < nextOffsetBuffer; i += 1) {
        accum += samples[i]!;
        count += 1;
      }
      out[offsetResult] = count > 0 ? accum / count : 0;
      offsetResult += 1;
      offsetBuffer = nextOffsetBuffer;
    }
    return out;
  }

  for (let i = 0; i < outputLength; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = samples[Math.min(idx, samples.length - 1)] ?? 0;
    const b = samples[Math.min(idx + 1, samples.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function encodePcm16Wav(
  samples: Float32Array,
  sampleRate = 16_000,
): Uint8Array {
  const numSamples = samples.length;
  const dataByteLength = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataByteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataByteLength, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, dataByteLength, true);

  let byteOffset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!));
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    view.setInt16(byteOffset, int16, true);
    byteOffset += 2;
  }

  return new Uint8Array(buffer);
}

export function computeRmsDb(samples: Float32Array): number {
  if (samples.length === 0) return -60;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const s = samples[i]!;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / samples.length);
  if (rms <= 1e-5) return -60;
  return Math.max(-60, Math.min(0, Math.round(20 * Math.log10(rms))));
}

export interface SegmentedAudioChunk {
  samples: Float32Array;
  startMs: number;
  endMs: number;
}

export type VadCadence = 'responsive' | 'balanced';

export interface VadChunkSegmenterOptions {
  sampleRate?: number;
  cadence?: VadCadence;
  onChunk: (chunk: SegmentedAudioChunk) => void;
  onIdleSilence?: (silenceDurationMs: number) => void;
}

export class VadChunkSegmenter {
  private readonly sampleRate: number;
  private readonly cadence: VadCadence;
  private readonly onChunk: (chunk: SegmentedAudioChunk) => void;
  private readonly onIdleSilence?: (silenceDurationMs: number) => void;
  private readonly classifier = new ClassroomVadClassifier();

  private readonly preRollFrames: Float32Array[] = [];
  private readonly maxPreRollFrames = 20; // ~640ms (20 * 32ms) acoustic boundary overlap
  private activeBuffers: Float32Array[] = [];
  private activeSamplesCount = 0;
  private chunkStartMs = 0;
  private totalSamplesProcessed = 0;
  private inSpeech = false;
  private fastHorizonArmed = true;
  private voicedSpeechMs = 0;
  private trailingSilenceMs = 0;
  private continuousSilenceMs = 0;
  private idleSilenceFired = false;

  constructor(options: VadChunkSegmenterOptions) {
    this.sampleRate = options.sampleRate ?? 16_000;
    this.cadence = options.cadence ?? 'responsive';
    this.onChunk = options.onChunk;
    this.onIdleSilence = options.onIdleSilence;
  }

  getElapsedMs(): number {
    return Math.round((this.totalSamplesProcessed / this.sampleRate) * 1000);
  }

  pushFrame(frame: Float32Array): void {
    if (frame.length === 0) return;
    const frameCopy = frame.slice();
    const frameMs = (frameCopy.length / this.sampleRate) * 1000;
    const frameStartMs = Math.round((this.totalSamplesProcessed / this.sampleRate) * 1000);
    this.totalSamplesProcessed += frameCopy.length;

    const { isSpeech } = this.classifier.evaluateFrame(
      frameCopy,
      this.sampleRate,
      this.inSpeech,
      this.trailingSilenceMs,
    );

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true;
        this.voicedSpeechMs =
          frameMs * Math.max(1, this.classifier.getConsecutiveSpeechFrames());
        this.trailingSilenceMs = 0;
        this.continuousSilenceMs = 0;
        this.idleSilenceFired = false;
        const preRollSamples = this.preRollFrames.reduce((acc, f) => acc + f.length, 0);
        const preRollMs = Math.round((preRollSamples / this.sampleRate) * 1000);
        this.chunkStartMs = Math.max(0, frameStartMs - preRollMs);
        this.activeBuffers = [...this.preRollFrames, frameCopy];
        this.activeSamplesCount = preRollSamples + frameCopy.length;
        this.preRollFrames.length = 0;
      } else {
        this.preRollFrames.push(frameCopy);
        this.trimPreRoll();
        this.continuousSilenceMs += frameMs;
        const rearmSilenceMs = this.cadence === 'balanced' ? 6000 : 4000;
        if (this.continuousSilenceMs >= rearmSilenceMs) {
          this.fastHorizonArmed = true;
        }
        if (!this.idleSilenceFired && this.continuousSilenceMs >= 5000) {
          this.idleSilenceFired = true;
          this.onIdleSilence?.(Math.round(this.continuousSilenceMs));
        }
      }
      return;
    }

    // Currently inside a buffered speech chunk
    this.activeBuffers.push(frameCopy);
    this.activeSamplesCount += frameCopy.length;
    const chunkDurationMs = (this.activeSamplesCount / this.sampleRate) * 1000;

    if (isSpeech) {
      this.voicedSpeechMs += frameMs;
      this.trailingSilenceMs = 0;
      this.continuousSilenceMs = 0;
      this.idleSilenceFired = false;
    } else {
      this.trailingSilenceMs += frameMs;
      this.continuousSilenceMs += frameMs;
      if (this.voicedSpeechMs < 110 && this.trailingSilenceMs >= 380) {
        this.activeBuffers = [];
        this.activeSamplesCount = 0;
        this.inSpeech = false;
        this.voicedSpeechMs = 0;
        this.trailingSilenceMs = 0;
        return;
      }
    }

    const isBalanced = this.cadence === 'balanced';
    const shouldCutFastFirstChunk =
      this.fastHorizonArmed &&
      chunkDurationMs >= (isBalanced ? 3200 : 2400) &&
      this.voicedSpeechMs >= (isBalanced ? 1100 : 900) &&
      this.trailingSilenceMs >= (isBalanced ? 450 : 320);
    const steadyPauseThresholdMs = isBalanced
      ? chunkDurationMs >= 14_000
        ? 320
        : chunkDurationMs >= 11_000
          ? 420
          : 560
      : chunkDurationMs >= 9000
        ? 280
        : chunkDurationMs >= 6000
          ? 360
          : 420;
    const shouldCutOnNaturalPause =
      chunkDurationMs >= (isBalanced ? 7500 : 3600) &&
      this.trailingSilenceMs >= steadyPauseThresholdMs;
    const shouldFlushShortUtteranceOnLongPause =
      chunkDurationMs >= (isBalanced ? 1100 : 520) &&
      this.voicedSpeechMs >= (isBalanced ? 380 : 140) &&
      this.trailingSilenceMs >= (isBalanced ? 1400 : 780);
    const shouldHardCut = chunkDurationMs >= (isBalanced ? 15_000 : 12_500);

    if (
      shouldCutFastFirstChunk ||
      shouldCutOnNaturalPause ||
      shouldFlushShortUtteranceOnLongPause ||
      shouldHardCut
    ) {
      this.flushCurrentChunk();
    }
  }

  flushRemaining(): void {
    if (!this.inSpeech || this.activeSamplesCount === 0) return;
    const durationMs = (this.activeSamplesCount / this.sampleRate) * 1000;
    if (durationMs >= 360 && this.voicedSpeechMs >= 120) {
      this.flushCurrentChunk();
    } else {
      this.activeBuffers = [];
      this.activeSamplesCount = 0;
      this.inSpeech = false;
      this.voicedSpeechMs = 0;
    }
  }

  private trimPreRoll(): void {
    const maxSamples = Math.round(this.sampleRate * 0.64);
    let total = 0;
    for (let i = 0; i < this.preRollFrames.length; i += 1) {
      total += this.preRollFrames[i]!.length;
    }
    while (
      this.preRollFrames.length > this.maxPreRollFrames ||
      (this.preRollFrames.length > 1 && total > maxSamples)
    ) {
      total -= this.preRollFrames.shift()!.length;
    }
  }

  private flushCurrentChunk(): void {
    const merged = new Float32Array(this.activeSamplesCount);
    let offset = 0;
    for (const buf of this.activeBuffers) {
      merged.set(buf, offset);
      offset += buf.length;
    }
    const endMs = Math.max(
      this.chunkStartMs + 1,
      Math.round((this.totalSamplesProcessed / this.sampleRate) * 1000),
    );
    const startMs = this.chunkStartMs;

    const overlapFrames = this.activeBuffers.slice(-this.maxPreRollFrames);
    this.preRollFrames.length = 0;
    this.preRollFrames.push(...overlapFrames);
    this.trimPreRoll();

    this.activeBuffers = [];
    this.activeSamplesCount = 0;
    this.inSpeech = false;
    this.fastHorizonArmed = false;
    this.classifier.resetConsecutiveSpeech();
    this.voicedSpeechMs = 0;
    this.trailingSilenceMs = 0;

    this.onChunk({
      samples: merged,
      startMs,
      endMs,
    });
  }
}

export type AudioCaptureMode = 'mic' | 'meeting';

export interface BrowserAudioSessionCallbacks {
  captureMode?: AudioCaptureMode;
  useBrowserSpeechPreview?: boolean;
  onLevel: (rmsDb: number, elapsedMs: number) => void;
  onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  onIdleSilence: (silenceDurationMs: number) => void;
  onMicError: (message: string) => void;
  onInterimSpeech?: (text: string) => void;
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

  const isDenoiseEnabled = (): boolean => {
    try {
      const raw = typeof window !== 'undefined' ? window.localStorage?.getItem('voicenote_studio_preferences_v1') : null;
      return raw ? (JSON.parse(raw) as { noiseSuppression?: boolean }).noiseSuppression !== false : true;
    } catch { return true; }
  };

  const cadence: VadCadence =
    readStoredNotePreferences().capturePace === 'fast' ? 'responsive' : 'balanced';

  const segmenter = new VadChunkSegmenter({
    sampleRate: 16_000,
    cadence,
    onChunk: ({ samples, startMs, endMs }) => {
      const wavBytes = encodePcm16Wav(normalizeSpeechSamples(samples, { enableDenoise: isDenoiseEnabled() }), 16_000);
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
        try { mediaRecorder.pause(); } catch { /* ignore */ }
      }
    },

    async resume(): Promise<void> {
      paused = false;
      captureHandle?.setPaused(false);
      speechPreview?.resume();
      if (analyserNode) setActiveAcousticAnalyser(analyserNode);
      if (audioCtx && audioCtx.state === 'suspended') await audioCtx.resume();
      if (mediaRecorder && mediaRecorder.state === 'paused') {
        try { mediaRecorder.resume(); } catch { /* ignore */ }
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
          try { rec.stop(); } catch { resolve(); }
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
          try { node.disconnect(); } catch { /* ignore */ }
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
