export interface AcousticSpectrumFrame {
  bands: readonly number[];
  energy: number;
  active: boolean;
  timestampMs: number;
}

const BAND_COUNT = 8;
const ZERO_BANDS: readonly number[] = [0, 0, 0, 0, 0, 0, 0, 0];

let currentFrame: AcousticSpectrumFrame = {
  bands: ZERO_BANDS,
  energy: 0,
  active: false,
  timestampMs: 0,
};

let activeAnalyser: AnalyserNode | null = null;
let analyserBuffer: Uint8Array<ArrayBuffer> | null = null;
const listeners = new Set<(frame: AcousticSpectrumFrame) => void>();

export function setActiveAcousticAnalyser(analyser: AnalyserNode | null): void {
  activeAnalyser = analyser;
  analyserBuffer = analyser ? new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)) : null;
  if (!analyser) {
    publishAcousticFrame(ZERO_BANDS, false);
  }
}

export function publishAcousticFrame(rawBands: readonly number[], active: boolean): void {
  const clamped: number[] = [];
  let sum = 0;
  for (let i = 0; i < BAND_COUNT; i += 1) {
    const v = Math.max(0, Math.min(1, rawBands[i] ?? 0));
    clamped.push(v);
    sum += v;
  }
  currentFrame = {
    bands: clamped,
    energy: active ? sum / BAND_COUNT : 0,
    active,
    timestampMs: Date.now(),
  };
  for (const listener of listeners) {
    listener(currentFrame);
  }
}

export function subscribeAcousticSpectrum(
  listener: (frame: AcousticSpectrumFrame) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetAcousticFeed(): void {
  activeAnalyser = null;
  analyserBuffer = null;
  currentFrame = {
    bands: ZERO_BANDS,
    energy: 0,
    active: false,
    timestampMs: 0,
  };
  listeners.clear();
}

export function sampleLiveAcousticFrame(
  fallbackRmsDb: number,
  isFallbackActive: boolean,
  phaseSec: number,
): AcousticSpectrumFrame {
  if (activeAnalyser && analyserBuffer) {
    activeAnalyser.getByteFrequencyData(analyserBuffer);
    const binCount = analyserBuffer.length;
    // Focus on human speech & harmonic range (roughly first 65% of bins)
    const usableBins = Math.max(BAND_COUNT, Math.floor(binCount * 0.65));
    const bands: number[] = [];
    let sum = 0;
    for (let b = 0; b < BAND_COUNT; b += 1) {
      const start = Math.floor((b * usableBins) / BAND_COUNT);
      const end = Math.max(start + 1, Math.floor(((b + 1) * usableBins) / BAND_COUNT));
      let bandMax = 0;
      let bandSum = 0;
      for (let i = start; i < end && i < binCount; i += 1) {
        const val = (analyserBuffer[i] ?? 0) / 255;
        if (val > bandMax) bandMax = val;
        bandSum += val;
      }
      const avg = bandSum / (end - start);
      const normalized = Math.min(1, Math.max(0, (avg * 0.65 + bandMax * 0.35) * 1.35));
      bands.push(normalized);
      sum += normalized;
    }
    return {
      bands,
      energy: sum / BAND_COUNT,
      active: true,
      timestampMs: Date.now(),
    };
  }

  if (currentFrame.active && Date.now() - currentFrame.timestampMs < 500) {
    return currentFrame;
  }

  if (!isFallbackActive) {
    return {
      bands: ZERO_BANDS,
      energy: 0,
      active: false,
      timestampMs: Date.now(),
    };
  }

  const level = Math.max(0.04, Math.min(1, (fallbackRmsDb + 58) / 48));
  const bands: number[] = [];
  let sum = 0;
  for (let i = 0; i < BAND_COUNT; i += 1) {
    const wave =
      0.55 +
      0.28 * Math.sin(phaseSec * (3.1 + i * 0.7) + i * 1.1) +
      0.17 * Math.cos(phaseSec * (5.2 - i * 0.4) - i * 0.6);
    const val = Math.max(0, Math.min(1, level * wave));
    bands.push(val);
    sum += val;
  }
  return {
    bands,
    energy: sum / BAND_COUNT,
    active: true,
    timestampMs: Date.now(),
  };
}
