import { downsampleTo16kHz } from './pcAudioEngine';
import { debugLog } from './pcDebugLog';

export interface AudioCaptureHandle {
  readonly kind: 'worklet' | 'script-processor';
  readonly node: AudioNode;
  setPaused(paused: boolean): void;
  flush(): Promise<void>;
  disconnect(): void;
}

export interface InstantSpeechPreviewHandle { pause(): void; resume(): void; stop(): void; }

export interface InstantSpeechPreviewOptions {
  captureMode: 'mic' | 'meeting';
  sharedTrack: MediaStreamTrack | null;
  onInterimSpeech?: (text: string) => void;
  onSpeechText?: (text: string, resultIndex: number, isFinal: boolean) => void;
  lang?: string;
}

interface SpeechRecognitionResultItemLike {
  readonly isFinal?: boolean;
  readonly length: number;
  readonly [index: number]: { readonly transcript?: string } | undefined;
}

interface SpeechRecognitionLike {
  continuous: boolean; interimResults: boolean; maxAlternatives: number; lang: string;
  onresult: ((ev: { resultIndex?: number; results: ArrayLike<SpeechRecognitionResultItemLike> }) => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start(track?: MediaStreamTrack): void; stop(): void;
}

const WORKLET_PROCESSOR_NAME = 'voicenote-audio-16k-capture';
const registeredContexts = new WeakSet<BaseAudioContext>();

const WORKLET_PROCESSOR_SOURCE = [
  'class VoiceNoteAudio16kCapture extends AudioWorkletProcessor {',
  '  constructor() { super(); this.paused = false; this.stopped = false; this.staging = new Float32Array(512); this.fill = 0; this.srcPhase = 0; this.accum = 0; this.accumCount = 0;',
  '    this.port.onmessage = (ev) => { const msg = ev && ev.data; if (!msg || typeof msg !== "object") return;',
  '      if (msg.type === "pause") this.paused = Boolean(msg.paused);',
  '      else if (msg.type === "flush") { if (this.fill > 0) { const rem = this.staging.slice(0, this.fill); this.fill = 0; this.port.postMessage({ type: "frame", samples: rem }, [rem.buffer]); } this.port.postMessage({ type: "flushed" }); }',
  '      else if (msg.type === "stop") this.stopped = true; }; }',
  '  emitFull() { const out = this.staging.slice(); this.fill = 0; this.port.postMessage({ type: "frame", samples: out }, [out.buffer]); }',
  '  process(inputs) { if (this.stopped) return false; if (this.paused) return true;',
  '    const ch = inputs[0] && inputs[0][0]; if (!ch || ch.length === 0) return true; const inRate = sampleRate || 48000;',
  '    if (inRate === 16000) { for (let i = 0; i < ch.length; i++) { this.staging[this.fill++] = ch[i]; if (this.fill === 512) this.emitFull(); } return true; }',
  '    const ratio = inRate / 16000;',
  '    if (ratio > 1) { for (let i = 0; i < ch.length; i++) { this.accum += ch[i]; this.accumCount += 1; this.srcPhase += 1;',
  '      if (this.srcPhase >= ratio) { this.staging[this.fill++] = this.accum / this.accumCount; this.accum = 0; this.accumCount = 0; this.srcPhase -= ratio; if (this.fill === 512) this.emitFull(); } } }',
  '    else { while (this.srcPhase < ch.length) { const idx = Math.floor(this.srcPhase); const frac = this.srcPhase - idx;',
  '      const a = ch[Math.min(idx, ch.length - 1)] || 0; const b = ch[Math.min(idx + 1, ch.length - 1)] ?? a;',
  '      this.staging[this.fill++] = a + (b - a) * frac; this.srcPhase += ratio; if (this.fill === 512) this.emitFull(); } this.srcPhase -= ch.length; }',
  '    return true; } }',
  `registerProcessor('${WORKLET_PROCESSOR_NAME}', VoiceNoteAudio16kCapture);`,
].join('\n');

export async function attachAudioCaptureNode(
  audioCtx: AudioContext, sourceNode: AudioNode, onFrame16k: (frame: Float32Array) => void,
): Promise<AudioCaptureHandle> {
  const canTryWorklet =
    Boolean(audioCtx.audioWorklet && typeof audioCtx.audioWorklet.addModule === 'function') &&
    typeof AudioWorkletNode === 'function' && typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function';

  if (canTryWorklet) {
    try {
      if (!registeredContexts.has(audioCtx)) {
        const blobUrl = URL.createObjectURL(new Blob([WORKLET_PROCESSOR_SOURCE], { type: 'application/javascript' }));
        try { await audioCtx.audioWorklet.addModule(blobUrl); registeredContexts.add(audioCtx); }
        finally { URL.revokeObjectURL?.(blobUrl); }
      }
      const workletNode = new AudioWorkletNode(audioCtx, WORKLET_PROCESSOR_NAME, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      const muteGain = audioCtx.createGain(); muteGain.gain.value = 0;
      const flushWaiters: Array<() => void> = [];
      workletNode.port.onmessage = (ev: MessageEvent) => {
        const msg = ev?.data as { type?: string; samples?: Float32Array } | undefined;
        if (msg?.type === 'frame' && msg.samples) {
          const s = msg.samples instanceof Float32Array ? msg.samples : new Float32Array(msg.samples);
          if (s.length > 0) onFrame16k(s);
        } else if (msg?.type === 'flushed') {
          while (flushWaiters.length > 0) flushWaiters.shift()?.();
        }
      };
      sourceNode.connect(workletNode); workletNode.connect(muteGain); muteGain.connect(audioCtx.destination);
      return {
        kind: 'worklet', node: workletNode,
        setPaused(paused: boolean) { try { workletNode.port.postMessage({ type: 'pause', paused }); } catch { /* ignore */ } },
        flush: () => new Promise<void>((resolve) => {
          let done = false;
          const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
          const timer = setTimeout(finish, 35); flushWaiters.push(finish);
          try { workletNode.port.postMessage({ type: 'flush' }); } catch { finish(); }
        }),
        disconnect() {
          try { workletNode.port.postMessage({ type: 'stop' }); } catch { /* ignore */ }
          workletNode.port.onmessage = null;
          try { workletNode.disconnect(); } catch { /* ignore */ }
          try { muteGain.disconnect(); } catch { /* ignore */ }
        },
      };
    } catch { /* Fall back to ScriptProcessorNode */ }
  }

  const processor = audioCtx.createScriptProcessor(4096, 1, 1);
  const muteGain = audioCtx.createGain();
  muteGain.gain.value = 0;
  const inputRate = audioCtx.sampleRate;
  let paused = false;
  let remainder = new Float32Array(0);

  processor.onaudioprocess = (event: AudioProcessingEvent) => {
    if (paused) return;
    const down16k = downsampleTo16kHz(event.inputBuffer.getChannelData(0), inputRate);
    const combined = new Float32Array(remainder.length + down16k.length);
    combined.set(remainder, 0);
    combined.set(down16k, remainder.length);
    let offset = 0;
    while (offset + 512 <= combined.length) {
      onFrame16k(combined.subarray(offset, offset + 512));
      offset += 512;
    }
    remainder = combined.slice(offset);
  };
  sourceNode.connect(processor);
  processor.connect(muteGain);
  muteGain.connect(audioCtx.destination);

  return {
    kind: 'script-processor',
    node: processor,
    setPaused(next: boolean) { paused = next; },
    async flush() { if (remainder.length > 0) { onFrame16k(remainder); remainder = new Float32Array(0); } },
    disconnect() {
      processor.onaudioprocess = null;
      try { processor.disconnect(); } catch { /* ignore */ }
      try { muteGain.disconnect(); } catch { /* ignore */ }
    },
  };
}

const NOOP_PREVIEW: InstantSpeechPreviewHandle = { pause() {}, resume() {}, stop() {} };
const FATAL_SPEECH_ERRORS = new Set(['not-allowed', 'service-not-allowed', 'audio-capture', 'language-not-supported']);

export function startInstantSpeechPreview(options: InstantSpeechPreviewOptions): InstantSpeechPreviewHandle {
  type SpeechGlobal = {
    SpeechRecognition?: new () => SpeechRecognitionLike;
    webkitSpeechRecognition?: new () => SpeechRecognitionLike;
    window?: { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike };
    __enableSpeechPreviewInWebdriver?: boolean;
  };
  const g = globalThis as unknown as SpeechGlobal;
  if (!options.onInterimSpeech && !options.onSpeechText) return NOOP_PREVIEW;
  if (typeof navigator !== 'undefined' && navigator.webdriver === true && !g.__enableSpeechPreviewInWebdriver) return NOOP_PREVIEW;
  const Ctor = g.SpeechRecognition ?? g.webkitSpeechRecognition ?? g.window?.SpeechRecognition ?? g.window?.webkitSpeechRecognition;
  if (typeof Ctor !== 'function') return NOOP_PREVIEW;

  let recognition: SpeechRecognitionLike;
  try { recognition = new Ctor(); } catch { return NOOP_PREVIEW; }
  recognition.continuous = true;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;
  recognition.lang = options.lang ?? 'vi-VN';

  let paused = false; let stopped = false; let permanentlyDisabled = false;
  let running = false; let emptyRestarts = 0; let lastEmitted = '';
  let restartTimer: ReturnType<typeof setTimeout> | null = null;

  const tryStart = () => {
    if (permanentlyDisabled || paused || stopped || running) return;
    const track = options.sharedTrack;
    if (track && (track.readyState === 'live' || track.readyState === undefined)) {
      try { recognition.start(track); running = true; return; } catch {
        if (options.captureMode !== 'mic') { permanentlyDisabled = true; return; }
      }
    }
    if (options.captureMode === 'mic') {
      try { recognition.start(); running = true; } catch { permanentlyDisabled = true; }
    } else permanentlyDisabled = true;
  };

  recognition.onresult = (ev) => {
    if (paused || stopped || permanentlyDisabled) return;
    emptyRestarts = 0;
    let text = '';
    for (let i = ev.resultIndex ?? 0; i < ev.results.length; i += 1) text += `${ev.results[i]?.[0]?.transcript ?? ''} `;
    options.onSpeechText?.(text.replace(/\s+/g, ' ').trim(), ev.resultIndex ?? 0, Boolean(ev.results[ev.results.length - 1]?.isFinal));
    const cleaned = text.replace(/\s+/g, ' ').trim().slice(-140).trim();
    if (cleaned && cleaned !== lastEmitted) { lastEmitted = cleaned; options.onInterimSpeech?.(cleaned); }
  };
  recognition.onerror = (ev) => {
    const code = String(ev?.error ?? '');
    if (code !== 'no-speech' && code !== 'aborted') debugLog('speech.error', { code, fatal: FATAL_SPEECH_ERRORS.has(code) });
    if (FATAL_SPEECH_ERRORS.has(code)) { permanentlyDisabled = true; debugLog('speech.disabled', { code }); }
  };
  recognition.onend = () => {
    running = false;
    if (permanentlyDisabled || paused || stopped) return;
    emptyRestarts += 1;
    // Long sessions have silent stretches and short network errors: keep restarting (backoff up to 5 s).
    const delay = Math.min(600 * emptyRestarts, 5000);
    if (emptyRestarts === 1 || emptyRestarts % 20 === 0) debugLog('speech.restart', { emptyRestarts, delay });
    restartTimer = setTimeout(tryStart, delay);
  };

  tryStart();
  return {
    pause() { paused = true; if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; } try { recognition.stop(); } catch { /* ignore */ } },
    resume() { if (!stopped && !permanentlyDisabled) { paused = false; tryStart(); } },
    stop() {
      stopped = true; if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
      recognition.onresult = null; recognition.onerror = null; recognition.onend = null;
      try { recognition.stop(); } catch { /* ignore */ }
    },
  };
}
