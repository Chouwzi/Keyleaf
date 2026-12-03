import { setActiveAcousticAnalyser } from './acousticFeed';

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

export interface VadChunkSegmenterOptions {
  sampleRate?: number;
  onChunk: (chunk: SegmentedAudioChunk) => void;
  onIdleSilence?: (silenceDurationMs: number) => void;
}

export class VadChunkSegmenter {
  private readonly sampleRate: number;
  private readonly onChunk: (chunk: SegmentedAudioChunk) => void;
  private readonly onIdleSilence?: (silenceDurationMs: number) => void;

  private readonly preRollFrames: Float32Array[] = [];
  private readonly maxPreRollFrames = 8; // ~256ms at 32ms/frame
  private activeBuffers: Float32Array[] = [];
  private activeSamplesCount = 0;
  private chunkStartMs = 0;
  private totalSamplesProcessed = 0;
  private inSpeech = false;
  private trailingSilenceMs = 0;
  private continuousSilenceMs = 0;
  private idleSilenceFired = false;
  private noiseFloorRms = 0.002;

  constructor(options: VadChunkSegmenterOptions) {
    this.sampleRate = options.sampleRate ?? 16_000;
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

    let sumSq = 0;
    for (let i = 0; i < frameCopy.length; i += 1) {
      sumSq += frameCopy[i]! * frameCopy[i]!;
    }
    const rms = Math.sqrt(sumSq / frameCopy.length);
    const onsetThreshold = Math.max(0.011, this.noiseFloorRms * 2.4);
    const sustainThreshold = Math.max(0.0065, this.noiseFloorRms * 1.65);
    const isSpeech = this.inSpeech ? rms >= sustainThreshold : rms >= onsetThreshold;

    if (!this.inSpeech) {
      if (isSpeech) {
        this.inSpeech = true;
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
        this.noiseFloorRms = Math.max(
          0.0005,
          Math.min(0.025, this.noiseFloorRms * 0.85 + rms * 0.15),
        );
        this.preRollFrames.push(frameCopy);
        if (this.preRollFrames.length > this.maxPreRollFrames) {
          this.preRollFrames.shift();
        }
        this.continuousSilenceMs += frameMs;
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
      this.trailingSilenceMs = 0;
      this.continuousSilenceMs = 0;
      this.idleSilenceFired = false;
    } else {
      this.trailingSilenceMs += frameMs;
      this.continuousSilenceMs += frameMs;
    }

    const pauseThresholdMs = chunkDurationMs >= 8000 ? 220 : 380;
    const shouldCutOnNaturalPause =
      chunkDurationMs >= 3200 && this.trailingSilenceMs >= pauseThresholdMs;
    const shouldFlushShortUtteranceOnLongPause =
      chunkDurationMs >= 900 && this.trailingSilenceMs >= 950;
    const shouldHardCut = chunkDurationMs >= 10_000;

    if (shouldCutOnNaturalPause || shouldFlushShortUtteranceOnLongPause || shouldHardCut) {
      this.flushCurrentChunk();
    }
  }

  flushRemaining(): void {
    if (!this.inSpeech || this.activeSamplesCount === 0) return;
    const durationMs = (this.activeSamplesCount / this.sampleRate) * 1000;
    if (durationMs >= 700) {
      this.flushCurrentChunk();
    } else {
      this.activeBuffers = [];
      this.activeSamplesCount = 0;
      this.inSpeech = false;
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

    this.activeBuffers = [];
    this.activeSamplesCount = 0;
    this.inSpeech = false;
    this.trailingSilenceMs = 0;

    this.onChunk({
      samples: merged,
      startMs,
      endMs,
    });
  }
}

export interface BrowserAudioSessionCallbacks {
  onLevel: (rmsDb: number, elapsedMs: number) => void;
  onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  onIdleSilence: (silenceDurationMs: number) => void;
  onMicError: (message: string) => void;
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
  let stream: MediaStream | null = null;
  let audioCtx: AudioContext | null = null;
  let sourceNode: MediaStreamAudioSourceNode | null = null;
  let filterNode: BiquadFilterNode | null = null;
  let analyserNode: AnalyserNode | null = null;
  let processorNode: ScriptProcessorNode | null = null;
  let muteGainNode: GainNode | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  const recordedBlobs: Blob[] = [];
  let recorderMime = 'audio/webm';
  let paused = false;
  let lastLevelEmitMs = 0;
  let pcmRemainder = new Float32Array(0);

  const segmenter = new VadChunkSegmenter({
    sampleRate: 16_000,
    onChunk: ({ samples, startMs, endMs }) => {
      const wavBytes = encodePcm16Wav(samples, 16_000);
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
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        callbacks.onMicError('Microphone access is not available in this browser.');
        throw new Error('getUserMedia unavailable');
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: true,
          },
        });
      } catch {
        callbacks.onMicError('Allow microphone access in your browser to start recording.');
        throw new Error('Microphone permission denied');
      }

      const AudioContextCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      audioCtx = new AudioContextCtor();
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      sourceNode = audioCtx.createMediaStreamSource(stream);
      filterNode = audioCtx.createBiquadFilter();
      filterNode.type = 'highpass';
      filterNode.frequency.value = 80;

      processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
      muteGainNode = audioCtx.createGain();
      muteGainNode.gain.value = 0;

      const inputRate = audioCtx.sampleRate;
      processorNode.onaudioprocess = (event: AudioProcessingEvent) => {
        if (paused) return;
        const input = event.inputBuffer.getChannelData(0);
        const down16k = downsampleTo16kHz(input, inputRate);

        const combined = new Float32Array(pcmRemainder.length + down16k.length);
        combined.set(pcmRemainder, 0);
        combined.set(down16k, pcmRemainder.length);

        let offset = 0;
        while (offset + 512 <= combined.length) {
          segmenter.pushFrame(combined.subarray(offset, offset + 512));
          offset += 512;
        }
        pcmRemainder = combined.slice(offset);

        const now = Date.now();
        if (now - lastLevelEmitMs >= 180) {
          lastLevelEmitMs = now;
          callbacks.onLevel(computeRmsDb(down16k), segmenter.getElapsedMs());
        }
      };

      sourceNode.connect(filterNode);
      if (typeof audioCtx.createAnalyser === 'function') {
        analyserNode = audioCtx.createAnalyser();
        analyserNode.fftSize = 128;
        analyserNode.smoothingTimeConstant = 0.74;
        filterNode.connect(analyserNode);
        setActiveAcousticAnalyser(analyserNode);
      }
      filterNode.connect(processorNode);
      processorNode.connect(muteGainNode);
      muteGainNode.connect(audioCtx.destination);

      if (typeof MediaRecorder !== 'undefined') {
        try {
          recorderMime = pickSupportedMime();
          mediaRecorder = recorderMime
            ? new MediaRecorder(stream, { mimeType: recorderMime })
            : new MediaRecorder(stream);
          mediaRecorder.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) {
              recordedBlobs.push(ev.data);
            }
          };
          mediaRecorder.start(1000);
        } catch {
          mediaRecorder = null;
        }
      }
    },

    pause(): void {
      if (paused) return;
      paused = true;
      setActiveAcousticAnalyser(null);
      segmenter.flushRemaining();
      if (mediaRecorder && mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.pause();
        } catch {
          // Ignore
        }
      }
    },

    async resume(): Promise<void> {
      paused = false;
      if (analyserNode) {
        setActiveAcousticAnalyser(analyserNode);
      }
      if (audioCtx && audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }
      if (mediaRecorder && mediaRecorder.state === 'paused') {
        try {
          mediaRecorder.resume();
        } catch {
          // Ignore
        }
      }
    },

    async stop(): Promise<Blob | null> {
      paused = true;
      if (pcmRemainder.length > 0) {
        segmenter.pushFrame(pcmRemainder);
        pcmRemainder = new Float32Array(0);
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

      setActiveAcousticAnalyser(null);
      try {
        analyserNode?.disconnect();
        processorNode?.disconnect();
        filterNode?.disconnect();
        sourceNode?.disconnect();
        muteGainNode?.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
      }
      if (audioCtx) {
        try {
          await audioCtx.close();
        } catch {
          // Ignore
        }
      }
      stream = null;
      audioCtx = null;
      return archiveBlob;
    },
  };
};
