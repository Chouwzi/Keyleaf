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

const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE >> 1;
const BIT_REV_512 = new Uint16Array(FFT_SIZE);
const COS_TABLE_512 = new Float64Array(HALF_FFT);
const SIN_TABLE_512 = new Float64Array(HALF_FFT);
const SINE_WINDOW_512 = new Float64Array(FFT_SIZE);

for (let i = 0; i < FFT_SIZE; i += 1) {
  let rev = 0;
  for (let b = 0, x = i; b < 9; b += 1, x >>= 1) rev = (rev << 1) | (x & 1);
  BIT_REV_512[i] = rev;
  SINE_WINDOW_512[i] = Math.sin((Math.PI * (i + 0.5)) / FFT_SIZE);
}
for (let k = 0; k < HALF_FFT; k += 1) {
  const angle = (2 * Math.PI * k) / FFT_SIZE;
  COS_TABLE_512[k] = Math.cos(angle);
  SIN_TABLE_512[k] = Math.sin(angle);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function fft512InPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = BIT_REV_512[i]!;
    if (j > i) {
      const tr = re[i]!; const ti = im[i]!;
      re[i] = re[j]!; im[i] = im[j]!; re[j] = tr; im[j] = ti;
    }
  }
  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const step = FFT_SIZE / len;
    for (let i = 0; i < FFT_SIZE; i += len) {
      for (let j = 0; j < half; j += 1) {
        const tw = j * step;
        const wr = COS_TABLE_512[tw]!; const wi = -SIN_TABLE_512[tw]!;
        const evenIdx = i + j; const oddIdx = evenIdx + half;
        const tr = wr * re[oddIdx]! - wi * im[oddIdx]!;
        const ti = wr * im[oddIdx]! + wi * re[oddIdx]!;
        re[oddIdx] = re[evenIdx]! - tr; im[oddIdx] = im[evenIdx]! - ti;
        re[evenIdx] = re[evenIdx]! + tr; im[evenIdx] = im[evenIdx]! + ti;
      }
    }
  }
}

function ifft512InPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i += 1) im[i] = -im[i]!;
  fft512InPlace(re, im);
  const invN = 1 / FFT_SIZE;
  for (let i = 0; i < FFT_SIZE; i += 1) {
    re[i] = re[i]! * invN;
    im[i] = -im[i]! * invN;
  }
}

function computeVoiceSubbandFlatness(
  powers: Float64Array,
  minVoiceBin: number,
  maxVoiceBin: number,
): number {
  const voiceSpan = Math.max(1, maxVoiceBin - minVoiceBin + 1);
  let bandArithSum = 0;
  let bandLogSum = 0;
  for (let b = 0; b < 16; b += 1) {
    const startK = minVoiceBin + Math.floor((b * voiceSpan) / 16);
    const endK = Math.max(startK, minVoiceBin + Math.floor(((b + 1) * voiceSpan) / 16) - 1);
    let subSum = 0;
    for (let j = startK; j <= endK; j += 1) subSum += powers[j]!;
    const subMean = subSum / (endK - startK + 1);
    bandArithSum += subMean;
    bandLogSum += Math.log(subMean + 1e-18);
  }
  return bandArithSum <= 1e-16 ? 1 : Math.min(1, Math.exp(bandLogSum / 16) / (bandArithSum / 16));
}

export interface SpeechFrameFeatures {
  rms: number;
  acRms: number;
  voiceBandRms: number;
  voiceBandRatio: number;
  voiceToHighRatio: number;
  zeroCrossingRate: number;
  spectralFlatness: number;
  crestFactor: number;
  isSyntheticDc: boolean;
}

export function analyzeSpeechFrame(frame: Float32Array, sampleRate = 16_000): SpeechFrameFeatures {
  const len = frame.length;
  if (len === 0) {
    return {
      rms: 0, acRms: 0, voiceBandRms: 0, voiceBandRatio: 0, voiceToHighRatio: 0,
      zeroCrossingRate: 0, spectralFlatness: 1, crestFactor: 1, isSyntheticDc: false,
    };
  }
  let sum = 0;
  let sumSq = 0;
  let peak = 0;
  for (let i = 0; i < len; i += 1) {
    const s = frame[i]!;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    sum += s;
    sumSq += s * s;
  }
  const mean = sum / len;
  const rms = Math.sqrt(sumSq / len);

  let acSumSq = 0;
  let crossings = 0;
  let prevCentered = frame[0]! - mean;
  for (let i = 0; i < len; i += 1) {
    const c = frame[i]! - mean;
    acSumSq += c * c;
    if (i > 0 && ((c >= 0 && prevCentered < 0) || (c < 0 && prevCentered >= 0))) crossings += 1;
    prevCentered = c;
  }
  const acRms = Math.sqrt(acSumSq / len);
  const zeroCrossingRate = len > 1 ? crossings / (len - 1) : 0;
  const crestFactor = rms > 1e-8 ? peak / rms : 1;

  if (acRms <= 1e-6) {
    return {
      rms, acRms, voiceBandRms: rms, voiceBandRatio: rms > 0 ? 1 : 0,
      voiceToHighRatio: rms > 0 ? 1 : 0, zeroCrossingRate: 0.08, spectralFlatness: 0.08,
      crestFactor: 1, isSyntheticDc: rms > 0,
    };
  }

  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  const copyLen = Math.min(len, FFT_SIZE);
  for (let i = 0; i < copyLen; i += 1) re[i] = (frame[i]! - mean) * SINE_WINDOW_512[i]!;
  fft512InPlace(re, im);

  const binHz = sampleRate / FFT_SIZE;
  const minVoiceBin = Math.max(1, Math.ceil(180 / binHz));
  const maxVoiceBin = Math.min(HALF_FFT - 1, Math.floor(3800 / binHz));
  let totalPower = 0;
  let voicePower = 0;
  let highPower = 0;
  const powers = new Float64Array(HALF_FFT + 1);
  for (let k = 1; k <= HALF_FFT; k += 1) {
    const p = re[k]! * re[k]! + im[k]! * im[k]!;
    powers[k] = p;
    totalPower += p;
    if (k >= minVoiceBin && k <= maxVoiceBin) voicePower += p;
    else if (k > maxVoiceBin) highPower += p;
  }

  const voiceBandRatio = totalPower > 1e-16 ? voicePower / totalPower : 0;
  const aboveRumblePower = voicePower + highPower;
  const voiceToHighRatio = aboveRumblePower > 1e-16 ? voicePower / aboveRumblePower : 0;
  const voiceBandRms = acRms * Math.sqrt(voiceBandRatio);
  const spectralFlatness = computeVoiceSubbandFlatness(powers, minVoiceBin, maxVoiceBin);

  return {
    rms, acRms, voiceBandRms, voiceBandRatio, voiceToHighRatio,
    zeroCrossingRate, spectralFlatness, crestFactor, isSyntheticDc: false,
  };
}

export class ClassroomVadClassifier {
  private framesProcessed = 0;
  private consecutiveSpeechFrames = 0;
  private noiseFloorRms = 0.0045;
  private voiceNoiseFloorRms = 0.002;
  private readonly minStatBuckets = new Float64Array(6).fill(0.02);
  private currentBucketMin = 0.02;
  private currentBucketFrames = 0;
  private bucketCursor = 0;

  resetConsecutiveSpeech(): void {
    this.consecutiveSpeechFrames = 0;
  }

  getConsecutiveSpeechFrames(): number {
    return this.consecutiveSpeechFrames;
  }

  evaluateFrame(
    frame: Float32Array,
    sampleRate: number,
    inSpeech: boolean,
    trailingSilenceMs: number,
  ): { isSpeech: boolean; rawSpeechCandidate: boolean; features: SpeechFrameFeatures } {
    const features = analyzeSpeechFrame(frame, sampleRate);
    if (this.framesProcessed === 0) {
      if (features.isSyntheticDc && features.rms <= 0.02) {
        this.noiseFloorRms = clamp(features.rms, 0.0005, 0.025);
        this.voiceNoiseFloorRms = this.noiseFloorRms;
      } else if (!features.isSyntheticDc && (features.voiceBandRms < 0.0035 || features.spectralFlatness > 0.56)) {
        this.noiseFloorRms = clamp(features.rms, 0.0005, 0.025);
        this.voiceNoiseFloorRms = clamp(features.voiceBandRms, 0.0004, 0.02);
      }
    }
    this.framesProcessed += 1;

    if (!features.isSyntheticDc && features.spectralFlatness >= 0.58 && features.crestFactor < 4.2) {
      this.currentBucketMin = Math.min(this.currentBucketMin, features.voiceBandRms);
      this.currentBucketFrames += 1;
      if (this.currentBucketFrames >= 8) {
        this.minStatBuckets[this.bucketCursor] = this.currentBucketMin;
        this.bucketCursor = (this.bucketCursor + 1) % this.minStatBuckets.length;
        this.currentBucketMin = 0.02;
        this.currentBucketFrames = 0;
        let slidingMin = 0.02;
        for (let i = 0; i < this.minStatBuckets.length; i += 1) {
          slidingMin = Math.min(slidingMin, this.minStatBuckets[i]!);
        }
        if (slidingMin < 0.02) {
          this.voiceNoiseFloorRms = clamp(this.voiceNoiseFloorRms * 0.7 + slidingMin * 0.375, 0.0004, 0.02);
        }
      }
    }

    let rawSpeechCandidate = false;
    let isSpeech = false;
    if (features.isSyntheticDc) {
      const threshold = inSpeech
        ? Math.max(0.003, this.noiseFloorRms * 1.45)
        : Math.max(0.0045, this.noiseFloorRms * 2.15);
      rawSpeechCandidate = features.rms >= threshold;
      isSpeech = rawSpeechCandidate;
    } else {
      const hasVoice = features.voiceToHighRatio >= (inSpeech ? 0.28 : 0.36) && features.zeroCrossingRate <= 0.48;
      const isFlatNoise = features.spectralFlatness >= (inSpeech ? 0.64 : 0.56);
      const isImpulse = features.crestFactor >= 4.2 && features.spectralFlatness >= 0.45;
      const isHarmonic = features.spectralFlatness <= 0.44 && features.voiceToHighRatio >= 0.5;
      const onset = isHarmonic ? Math.max(0.0032, this.voiceNoiseFloorRms * 1.55) : Math.max(0.0045, this.voiceNoiseFloorRms * 2.1);
      const sustain = isHarmonic ? Math.max(0.0024, this.voiceNoiseFloorRms * 1.3) : Math.max(0.0032, this.voiceNoiseFloorRms * 1.45);
      const isSibilantTail =
        inSpeech && trailingSilenceMs < 220 && !isImpulse &&
        features.zeroCrossingRate >= 0.24 && features.acRms >= Math.max(0.0045, this.noiseFloorRms * 2.2);
      rawSpeechCandidate =
        (hasVoice && !isFlatNoise && !isImpulse && features.voiceBandRms >= (inSpeech ? sustain : onset)) ||
        isSibilantTail;
      this.consecutiveSpeechFrames = rawSpeechCandidate ? this.consecutiveSpeechFrames + 1 : 0;
      isSpeech = !inSpeech || trailingSilenceMs >= 60 ? this.consecutiveSpeechFrames >= 2 : rawSpeechCandidate;
    }

    if (!inSpeech && !isSpeech && !rawSpeechCandidate && features.crestFactor < 4.2) {
      const aRms = features.rms < this.noiseFloorRms ? 0.25 : 0.15;
      this.noiseFloorRms = clamp(this.noiseFloorRms * (1 - aRms) + features.rms * aRms, 0.0005, 0.025);
      const aVoice = features.voiceBandRms < this.voiceNoiseFloorRms ? 0.25 : 0.15;
      this.voiceNoiseFloorRms = clamp(this.voiceNoiseFloorRms * (1 - aVoice) + features.voiceBandRms * aVoice, 0.0004, 0.02);
    }
    return { isSpeech, rawSpeechCandidate, features };
  }
}

function expIntegralE1(v: number): number {
  if (v <= 1e-12) return 26.9;
  if (v <= 1) {
    return (
      -Math.log(v) - 0.57721566 +
      v * (0.99999193 + v * (-0.24991055 + v * (0.05519968 + v * (-0.00976004 + 0.00107857 * v))))
    );
  }
  if (v <= 20) {
    const num = (((v + 8.5733287401) * v + 18.059016973) * v + 8.6347608925) * v + 0.2677737343;
    const den = (((v + 9.5733223454) * v + 25.6329561486) * v + 21.0996530827) * v + 3.9584969228;
    return (Math.exp(-v) / v) * (num / den);
  }
  return 0;
}

function estimatePitchF0Hz(
  powers: Float64Array,
  voiceRefPower: number,
  noiseFloor: number,
  binHz: number,
  minF0Bin: number,
  maxVoiceBin: number,
): number {
  if (voiceRefPower <= Math.max(1e-13, noiseFloor * 1.35)) return 0;
  let bestF0 = 0;
  let bestScore = 0;
  for (let f0 = 110; f0 <= 420; f0 += 6.25) {
    let comb = 0;
    let upperPower = 0;
    for (let h = 1; h <= 8; h += 1) {
      const freq = h * f0;
      if (freq > 3800) break;
      const center = Math.round(freq / binHz);
      const lo = Math.max(minF0Bin, center - 1);
      const hi = Math.min(maxVoiceBin, center + 1);
      let peakP = 0;
      for (let j = lo; j <= hi; j += 1) if (powers[j]! > peakP) peakP = powers[j]!;
      comb += peakP / Math.sqrt(h);
      if (h >= 2 && freq >= 200) upperPower += peakP;
    }
    if (upperPower >= 0.18 * voiceRefPower) {
      const score = comb / (voiceRefPower + 1e-14);
      if (score > bestScore) {
        bestScore = score;
        bestF0 = f0;
      }
    }
  }
  return bestScore >= 0.42 ? bestF0 : 0;
}

function enhanceSpeechOmLsaDereverb(samples: Float32Array, sampleRate = 16_000): Float32Array {
  const len = samples.length;
  if (len < FFT_SIZE) return samples.slice();
  let mean = 0;
  for (let i = 0; i < len; i += 1) mean += samples[i]!;
  mean /= len;

  let acSq = 0;
  for (let i = 0; i < len; i += 1) {
    const d = samples[i]! - mean;
    acSq += d * d;
  }
  if (Math.sqrt(acSq / len) <= 1e-6) return samples.slice();

  const hop = HALF_FFT;
  const padLeft = hop;
  const paddedLen = padLeft + len + FFT_SIZE;
  const numFrames = Math.floor((paddedLen - FFT_SIZE) / hop) + 1;
  const padded = new Float32Array(paddedLen);
  for (let i = 0; i < len; i += 1) padded[padLeft + i] = samples[i]! - mean;

  const binHz = sampleRate / FFT_SIZE;
  const rumbleCutoffBin = Math.max(1, Math.floor(85 / binHz));
  const minF0Bin = Math.max(rumbleCutoffBin + 1, Math.floor(110 / binHz));
  const minVoiceBin = Math.max(minF0Bin + 1, Math.ceil(180 / binHz));
  const minSibilantBin = Math.max(minVoiceBin + 1, Math.floor(2500 / binHz));
  const maxVoiceBin = Math.min(HALF_FFT - 1, Math.floor(3800 / binHz));
  const maxSibilantBin = Math.min(HALF_FFT - 1, Math.floor(6500 / binHz));
  const hissCutoffBin = Math.min(HALF_FFT, Math.ceil(7000 / binHz));

  const reFrames: Float64Array[] = new Array(numFrames);
  const imFrames: Float64Array[] = new Array(numFrames);
  const framePowers: Float64Array[] = new Array(numFrames);
  const speechBandPowers = new Float64Array(numFrames);
  const sibilantBandPowers = new Float64Array(numFrames);
  const voiceRefPowers = new Float64Array(numFrames);

  for (let m = 0; m < numFrames; m += 1) {
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);
    const base = m * hop;
    for (let n = 0; n < FFT_SIZE; n += 1) re[n] = padded[base + n]! * SINE_WINDOW_512[n]!;
    fft512InPlace(re, im);
    reFrames[m] = re;
    imFrames[m] = im;

    const pArr = new Float64Array(HALF_FFT + 1);
    let sp = 0;
    let sibP = 0;
    let vp = 0;
    for (let k = 0; k <= HALF_FFT; k += 1) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      pArr[k] = p;
      if (k >= minF0Bin && k <= maxSibilantBin) sp += p;
      if (k >= minSibilantBin && k <= maxSibilantBin) sibP += p;
      if (k >= minF0Bin && k <= maxVoiceBin) vp += p;
    }
    framePowers[m] = pArr;
    speechBandPowers[m] = sp;
    sibilantBandPowers[m] = sibP;
    voiceRefPowers[m] = vp;
  }

  const interiorStart = 1;
  const interiorEnd = Math.max(interiorStart + 1, numFrames - 2);
  const sortedSpeech: number[] = [];
  for (let m = interiorStart; m < interiorEnd; m += 1) {
    const sp = speechBandPowers[m]!;
    if (sp <= 1e-14 || sibilantBandPowers[m]! <= 0.72 * sp) sortedSpeech.push(sp);
  }
  sortedSpeech.sort((a, b) => a - b);

  const p15 = sortedSpeech[Math.floor(sortedSpeech.length * 0.15)] ?? 0;
  const p90 = sortedSpeech[Math.floor(sortedSpeech.length * 0.9)] ?? 0;
  const baseNoisePsd = new Float64Array(HALF_FFT + 1);
  let noiseSpeechFloor = 0;
  let noiseFrameCount = 0;
  if (sortedSpeech.length >= 4 && p90 > 1e-12 && p15 < p90 * 0.36) {
    const threshold = Math.min(p90 * 0.18, Math.max(p15 * 1.85, p90 * 0.06));
    for (let m = interiorStart; m < interiorEnd; m += 1) {
      const sp = speechBandPowers[m]!;
      if (sp <= threshold && (sp <= 1e-14 || sibilantBandPowers[m]! <= 0.72 * sp)) {
        const pArr = framePowers[m]!;
        for (let k = 0; k <= HALF_FFT; k += 1) baseNoisePsd[k] = baseNoisePsd[k]! + pArr[k]!;
        noiseSpeechFloor += sp;
        noiseFrameCount += 1;
      }
    }
    if (noiseFrameCount > 0) {
      for (let k = 0; k <= HALF_FFT; k += 1) baseNoisePsd[k] = baseNoisePsd[k]! / noiseFrameCount;
      noiseSpeechFloor /= noiseFrameCount;
    }
  }
  const hasNoiseReference = noiseFrameCount >= 2 && p90 > 1e-12;

  const reverbDelay = 3;
  const rhoRev = Math.exp((-6 * Math.LN10 * (hop / sampleRate)) / 0.55);
  let kappaRev = 0;
  if (hasNoiseReference && numFrames > reverbDelay + 4) {
    const excess = new Float64Array(numFrames);
    for (let m = 0; m < numFrames; m += 1) excess[m] = Math.max(0, speechBandPowers[m]! - noiseSpeechFloor * 1.25);
    const ratios: number[] = [];
    const floorGuard = Math.max(1e-14, noiseSpeechFloor * 3);
    for (let m = interiorStart + reverbDelay; m < interiorEnd; m += 1) {
      const prevEx = excess[m - reverbDelay]!;
      const currEx = excess[m]!;
      if (prevEx > floorGuard && currEx < 0.55 * prevEx) ratios.push(currEx / prevEx);
    }
    if (ratios.length >= 2) {
      ratios.sort((a, b) => a - b);
      kappaRev = clamp(1.15 * (ratios[Math.floor(ratios.length * 0.65)] ?? 0), 0, 0.28);
    }
  }

  const noisePsd = new Float64Array(HALF_FFT + 1);
  const smoothS = new Float64Array(HALF_FFT + 1);
  const minS = new Float64Array(HALF_FFT + 1);
  const lambdaRev = new Float64Array(HALF_FFT + 1);
  const prevCleanPower = new Float64Array(HALF_FFT + 1);
  const prevGain = new Float64Array(HALF_FFT + 1).fill(1);
  for (let k = 0; k <= HALF_FFT; k += 1) {
    noisePsd[k] = baseNoisePsd[k]! * 1.25;
    smoothS[k] = noisePsd[k]!;
    minS[k] = Math.max(1e-16, baseNoisePsd[k]! * 0.65);
  }

  const outPadded = new Float64Array(paddedLen);
  let tonalHoldFrames = 0;
  let lastF0Hz = 0;

  for (let m = 0; m < numFrames; m += 1) {
    const re = reFrames[m]!;
    const im = imFrames[m]!;
    const pArr = framePowers[m]!;
    const delayedPowers = m >= reverbDelay ? framePowers[m - reverbDelay]! : null;

    let frameRevSpeech = 0;
    if (hasNoiseReference && kappaRev > 0) {
      for (let k = 0; k <= HALF_FFT; k += 1) {
        const delayedEx = delayedPowers ? Math.max(0, delayedPowers[k]! - noisePsd[k]!) : 0;
        lambdaRev[k] = rhoRev * lambdaRev[k]! + (1 - rhoRev) * kappaRev * delayedEx;
        if (k >= minF0Bin && k <= maxSibilantBin) frameRevSpeech += lambdaRev[k]!;
      }
    }

    let hasDirectPitch = false;
    if (hasNoiseReference) {
      const f0 = estimatePitchF0Hz(pArr, voiceRefPowers[m]!, noiseSpeechFloor, binHz, minF0Bin, maxVoiceBin);
      if (f0 > 0 && speechBandPowers[m]! > 2.2 * frameRevSpeech + noiseSpeechFloor * 1.35) {
        hasDirectPitch = true;
        lastF0Hz = f0;
        tonalHoldFrames = 3;
      } else if (tonalHoldFrames > 0) {
        tonalHoldFrames -= 1;
      }
    }
    const activeF0 = hasDirectPitch || tonalHoldFrames > 0 ? lastF0Hz : 0;

    for (let k = 0; k <= HALF_FFT; k += 1) {
      let gain = 1;
      if (k === 0) gain = 0;
      else if (k <= rumbleCutoffBin) gain = 0.03;
      else if (k >= hissCutoffBin) gain = 0.06;
      else if (hasNoiseReference) {
        const prevP = k > 0 ? pArr[k - 1]! : pArr[k]!;
        const nextP = k < HALF_FFT ? pArr[k + 1]! : pArr[k]!;
        smoothS[k] = 0.8 * smoothS[k]! + 0.2 * (0.25 * prevP + 0.5 * pArr[k]! + 0.25 * nextP);
        minS[k] = Math.min(Math.max(1e-16, baseNoisePsd[k]! * 1.55), Math.min(minS[k]! * 1.0012, smoothS[k]!));

        let isHarmonicBin = false;
        if (activeF0 > 0 && k >= minF0Bin && k <= maxVoiceBin) {
          const freq = k * binHz;
          const h = Math.round(freq / activeF0);
          isHarmonicBin = h >= 1 && h <= 10 && Math.abs(freq - h * activeF0) <= 0.75 * binHz;
        }

        const effRev = isHarmonicBin ? lambdaRev[k]! * 0.25 : k >= minSibilantBin ? lambdaRev[k]! * 0.4 : lambdaRev[k]!;
        const totalInt = noisePsd[k]! + effRev + 1e-14;
        const gamma = pArr[k]! / totalInt;
        const xi = Math.max(0.025, 0.92 * (prevCleanPower[k]! / totalInt) + 0.08 * Math.max(gamma - 1, 0));
        const v = (xi / (1 + xi)) * gamma;
        const gH1 = Math.min(1, (xi / (1 + xi)) * Math.exp(0.5 * expIntegralE1(v)));

        const denomH0 = 1.66 * minS[k]! + effRev + 1e-16;
        const gammaMin = pArr[k]! / denomH0;
        const zeta = smoothS[k]! / denomH0;
        const q =
          gammaMin <= 1 && zeta < 1.67 ? 0.98 : gammaMin < 4.6 && zeta < 1.67 ? clamp((4.6 - gammaMin) / 3.6, 0.02, 0.98) : 0.02;

        let spp = 1 / (1 + (q / (1 - q)) * (1 + xi) * Math.exp(-Math.min(20, v)));
        if (isHarmonicBin) spp = Math.max(spp, hasDirectPitch ? 0.88 : 0.76);

        const alphaNoise = 0.88 + 0.12 * spp;
        noisePsd[k] = Math.min(Math.max(1e-16, baseNoisePsd[k]! * 2.4), alphaNoise * noisePsd[k]! + (1 - alphaNoise) * pArr[k]!);

        const gMin = k >= minSibilantBin && k <= maxSibilantBin ? 0.18 : k >= minF0Bin && k < minSibilantBin ? 0.095 : 0.045;
        gain = Math.pow(Math.max(gMin, gH1), spp) * Math.pow(gMin, 1 - spp);
        if (isHarmonicBin) gain = Math.max(gain, (hasDirectPitch ? 0.78 : 0.65) * prevGain[k]!);
      }

      prevGain[k] = gain;
      prevCleanPower[k] = gain * gain * pArr[k]!;
      re[k] = re[k]! * gain;
      im[k] = im[k]! * gain;
      if (k > 0 && k < HALF_FFT) {
        const mirror = FFT_SIZE - k;
        re[mirror] = re[mirror]! * gain;
        im[mirror] = im[mirror]! * gain;
      }
    }

    ifft512InPlace(re, im);
    const base = m * hop;
    for (let n = 0; n < FFT_SIZE; n += 1) outPadded[base + n] = outPadded[base + n]! + re[n]! * SINE_WINDOW_512[n]!;
  }

  const enhanced = new Float32Array(len);
  for (let i = 0; i < len; i += 1) enhanced[i] = outPadded[padLeft + i]!;
  return enhanced;
}

export function normalizeSpeechSamples(
  samples: Float32Array,
  options?: { enableDenoise?: boolean },
): Float32Array {
  if (samples.length === 0) return new Float32Array(0);
  let rawPeak = 0;
  let rawSumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i]!);
    if (abs > rawPeak) rawPeak = abs;
    rawSumSq += abs * abs;
  }
  if (Math.sqrt(rawSumSq / samples.length) < 0.0012 || rawPeak < 0.0025) return samples.slice();

  const cleaned = options?.enableDenoise === false ? samples : enhanceSpeechOmLsaDereverb(samples, 16_000);
  let peak = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const abs = Math.abs(cleaned[i]!);
    if (abs > peak) peak = abs;
  }
  if (peak < 0.001) return cleaned;

  const gain = clamp(0.82 / peak, 1.0, 14.0);
  const out = new Float32Array(cleaned.length);
  for (let i = 0; i < cleaned.length; i += 1) {
    const amplified = cleaned[i]! * gain;
    const abs = Math.abs(amplified);
    out[i] = abs <= 0.78 ? amplified : (amplified < 0 ? -1 : 1) * (0.78 + 0.18 * Math.tanh((abs - 0.78) / 0.18));
  }
  return out;
}

export interface StudioVoiceGraph {
  outputNode: AudioNode;
  processedStream: MediaStream | null;
  disconnectAll(): void;
}

function appendBiquad(
  audioCtx: AudioContext, prev: AudioNode, nodes: AudioNode[],
  type: BiquadFilterType, freq: number, q: number, gainDb?: number,
): AudioNode {
  const filter = audioCtx.createBiquadFilter();
  filter.type = type; filter.frequency.value = freq; filter.Q.value = q;
  if (gainDb !== undefined) filter.gain.value = gainDb;
  prev.connect(filter); nodes.push(filter);
  return filter;
}

export function buildStudioVoiceGraph(audioCtx: AudioContext, sourceNode: AudioNode): StudioVoiceGraph {
  const createdNodes: AudioNode[] = [];
  let tail = appendBiquad(audioCtx, sourceNode, createdNodes, 'highpass', 85, 0.707);
  if (typeof audioCtx.createBiquadFilter === 'function') {
    tail = appendBiquad(audioCtx, tail, createdNodes, 'lowpass', 7200, 0.707);
  }

  let processedStream: MediaStream | null = null;
  if (typeof audioCtx.createMediaStreamDestination === 'function') {
    try {
      const dest = audioCtx.createMediaStreamDestination();
      tail.connect(dest); processedStream = dest.stream; createdNodes.push(dest);
    } catch {
      processedStream = null;
    }
  }

  return {
    outputNode: tail,
    processedStream,
    disconnectAll() {
      for (const n of createdNodes) {
        try { n.disconnect(); } catch { /* ignore */ }
      }
    },
  };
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

export function slicePcmIntoOverlappingSpeechChunks(
  samples: Float32Array,
  inputSampleRate = 16_000,
): Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> {
  const samples16k = inputSampleRate === 16_000 ? samples : downsampleTo16kHz(samples, inputSampleRate);
  const chunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
  const vad = new VadChunkSegmenter({
    sampleRate: 16_000,
    cadence: 'balanced',
    onChunk: ({ samples: segSamples, startMs, endMs }) => {
      chunks.push({ wavBytes: encodePcm16Wav(normalizeSpeechSamples(segSamples), 16_000), startMs, endMs });
    },
  });

  let offset = 0;
  while (offset + 512 <= samples16k.length) {
    vad.pushFrame(samples16k.subarray(offset, offset + 512));
    offset += 512;
  }
  if (offset < samples16k.length) vad.pushFrame(samples16k.subarray(offset));
  vad.flushRemaining();
  return chunks;
}
