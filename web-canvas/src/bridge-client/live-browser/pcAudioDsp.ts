import { downsampleTo16kHz, encodePcm16Wav, VadChunkSegmenter } from './pcAudioEngine';

const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE >> 1;

const BIT_REV_512 = new Uint16Array(FFT_SIZE);
const COS_TABLE_512 = new Float64Array(HALF_FFT);
const SIN_TABLE_512 = new Float64Array(HALF_FFT);
const SINE_WINDOW_512 = new Float64Array(FFT_SIZE);

for (let i = 0; i < FFT_SIZE; i += 1) {
  let rev = 0;
  let x = i;
  for (let b = 0; b < 9; b += 1) {
    rev = (rev << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV_512[i] = rev;
  SINE_WINDOW_512[i] = Math.sin((Math.PI * (i + 0.5)) / FFT_SIZE);
}

for (let k = 0; k < HALF_FFT; k += 1) {
  const angle = (2 * Math.PI * k) / FFT_SIZE;
  COS_TABLE_512[k] = Math.cos(angle);
  SIN_TABLE_512[k] = Math.sin(angle);
}

function fft512InPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    const j = BIT_REV_512[i]!;
    if (j > i) {
      const tr = re[i]!;
      const ti = im[i]!;
      re[i] = re[j]!;
      im[i] = im[j]!;
      re[j] = tr;
      im[j] = ti;
    }
  }

  for (let len = 2; len <= FFT_SIZE; len <<= 1) {
    const half = len >> 1;
    const step = FFT_SIZE / len;
    for (let i = 0; i < FFT_SIZE; i += len) {
      for (let j = 0; j < half; j += 1) {
        const tw = j * step;
        const wr = COS_TABLE_512[tw]!;
        const wi = -SIN_TABLE_512[tw]!;
        const oddIdx = i + j + half;
        const evenIdx = i + j;
        const tr = wr * re[oddIdx]! - wi * im[oddIdx]!;
        const ti = wr * im[oddIdx]! + wi * re[oddIdx]!;
        re[oddIdx] = re[evenIdx]! - tr;
        im[oddIdx] = im[evenIdx]! - ti;
        re[evenIdx] = re[evenIdx]! + tr;
        im[evenIdx] = im[evenIdx]! + ti;
      }
    }
  }
}

function ifft512InPlace(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < FFT_SIZE; i += 1) {
    im[i] = -im[i]!;
  }
  fft512InPlace(re, im);
  const invN = 1 / FFT_SIZE;
  for (let i = 0; i < FFT_SIZE; i += 1) {
    re[i] = re[i]! * invN;
    im[i] = -im[i]! * invN;
  }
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

export function analyzeSpeechFrame(
  frame: Float32Array,
  sampleRate = 16_000,
): SpeechFrameFeatures {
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
  for (let i = 0; i < copyLen; i += 1) {
    re[i] = (frame[i]! - mean) * SINE_WINDOW_512[i]!;
  }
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
    if (k >= minVoiceBin && k <= maxVoiceBin) {
      voicePower += p;
    } else if (k > maxVoiceBin) {
      highPower += p;
    }
  }

  const voiceBandRatio = totalPower > 1e-16 ? voicePower / totalPower : 0;
  const aboveRumblePower = voicePower + highPower;
  const voiceToHighRatio = aboveRumblePower > 1e-16 ? voicePower / aboveRumblePower : 0;
  const voiceBandRms = acRms * Math.sqrt(voiceBandRatio);

  // 16-subband Daniell-smoothed Wiener spectral flatness across 180Hz-3800Hz
  const numSubbands = 16;
  const voiceSpan = Math.max(1, maxVoiceBin - minVoiceBin + 1);
  let bandArithSum = 0;
  let bandLogSum = 0;
  for (let b = 0; b < numSubbands; b += 1) {
    const startK = minVoiceBin + Math.floor((b * voiceSpan) / numSubbands);
    const endK = Math.max(
      startK,
      minVoiceBin + Math.floor(((b + 1) * voiceSpan) / numSubbands) - 1,
    );
    let subSum = 0;
    for (let j = startK; j <= endK; j += 1) {
      subSum += powers[j]!;
    }
    const subMean = subSum / (endK - startK + 1);
    bandArithSum += subMean;
    bandLogSum += Math.log(subMean + 1e-18);
  }

  let spectralFlatness = 1;
  if (bandArithSum > 1e-16) {
    const arithMean = bandArithSum / numSubbands;
    const geomMean = Math.exp(bandLogSum / numSubbands);
    spectralFlatness = Math.min(1, geomMean / arithMean);
  }

  return {
    rms,
    acRms,
    voiceBandRms,
    voiceBandRatio,
    voiceToHighRatio,
    zeroCrossingRate,
    spectralFlatness,
    crestFactor,
    isSyntheticDc: false,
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
        this.noiseFloorRms = Math.max(0.0005, Math.min(0.025, features.rms));
        this.voiceNoiseFloorRms = this.noiseFloorRms;
      } else if (
        !features.isSyntheticDc &&
        (features.voiceBandRms < 0.0035 || features.spectralFlatness > 0.56)
      ) {
        this.noiseFloorRms = Math.max(0.0005, Math.min(0.025, features.rms));
        this.voiceNoiseFloorRms = Math.max(0.0004, Math.min(0.02, features.voiceBandRms));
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
          this.voiceNoiseFloorRms = Math.max(
            0.0004,
            Math.min(0.02, this.voiceNoiseFloorRms * 0.7 + slidingMin * 1.25 * 0.3),
          );
        }
      }
    }

    let rawSpeechCandidate = false;
    let isSpeech = false;

    if (features.isSyntheticDc) {
      const onset = Math.max(0.0045, this.noiseFloorRms * 2.15);
      const sustain = Math.max(0.003, this.noiseFloorRms * 1.45);
      rawSpeechCandidate = inSpeech ? features.rms >= sustain : features.rms >= onset;
      isSpeech = rawSpeechCandidate;
    } else {
      const hasVoice =
        features.voiceToHighRatio >= (inSpeech ? 0.28 : 0.36) && features.zeroCrossingRate <= 0.48;
      const isFlatNoise = features.spectralFlatness >= (inSpeech ? 0.64 : 0.56);
      const isImpulse = features.crestFactor >= 4.2 && features.spectralFlatness >= 0.45;
      const isHarmonic = features.spectralFlatness <= 0.44 && features.voiceToHighRatio >= 0.5;
      const onset = isHarmonic
        ? Math.max(0.0032, this.voiceNoiseFloorRms * 1.55)
        : Math.max(0.0045, this.voiceNoiseFloorRms * 2.1);
      const sustain = isHarmonic
        ? Math.max(0.0024, this.voiceNoiseFloorRms * 1.3)
        : Math.max(0.0032, this.voiceNoiseFloorRms * 1.45);
      const passesEnergy = inSpeech ? features.voiceBandRms >= sustain : features.voiceBandRms >= onset;

      rawSpeechCandidate = hasVoice && !isFlatNoise && !isImpulse && passesEnergy;
      this.consecutiveSpeechFrames = rawSpeechCandidate ? this.consecutiveSpeechFrames + 1 : 0;
      isSpeech =
        !inSpeech || trailingSilenceMs >= 60
          ? this.consecutiveSpeechFrames >= 2
          : rawSpeechCandidate;
    }

    if (!inSpeech && !isSpeech && !rawSpeechCandidate && features.crestFactor < 4.2) {
      const aRms = features.rms < this.noiseFloorRms ? 0.25 : 0.15;
      this.noiseFloorRms = Math.max(
        0.0005,
        Math.min(0.025, this.noiseFloorRms * (1 - aRms) + features.rms * aRms),
      );
      const aVoice = features.voiceBandRms < this.voiceNoiseFloorRms ? 0.25 : 0.15;
      this.voiceNoiseFloorRms = Math.max(
        0.0004,
        Math.min(0.02, this.voiceNoiseFloorRms * (1 - aVoice) + features.voiceBandRms * aVoice),
      );
    }

    return { isSpeech, rawSpeechCandidate, features };
  }
}

function enhanceSpeechWithWienerGate(samples: Float32Array, sampleRate = 16_000): Float32Array {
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
  if (Math.sqrt(acSq / len) <= 1e-6) {
    return samples.slice();
  }

  const hop = HALF_FFT;
  const padLeft = hop;
  const paddedLen = padLeft + len + FFT_SIZE;
  const numFrames = Math.floor((paddedLen - FFT_SIZE) / hop) + 1;
  const padded = new Float32Array(paddedLen);
  for (let i = 0; i < len; i += 1) {
    padded[padLeft + i] = samples[i]! - mean;
  }

  const binHz = sampleRate / FFT_SIZE;
  const rumbleCutoffBin = Math.max(1, Math.floor(85 / binHz));
  const minVoiceBin = Math.max(rumbleCutoffBin + 1, Math.ceil(180 / binHz));
  const maxVoiceBin = Math.min(HALF_FFT - 1, Math.floor(3800 / binHz));
  const hissCutoffBin = Math.min(HALF_FFT, Math.ceil(7000 / binHz));

  const reFrames: Float64Array[] = new Array(numFrames);
  const imFrames: Float64Array[] = new Array(numFrames);
  const framePowers: Float64Array[] = new Array(numFrames);
  const voicePowers = new Float64Array(numFrames);

  for (let m = 0; m < numFrames; m += 1) {
    const re = new Float64Array(FFT_SIZE);
    const im = new Float64Array(FFT_SIZE);
    const base = m * hop;
    for (let n = 0; n < FFT_SIZE; n += 1) {
      re[n] = padded[base + n]! * SINE_WINDOW_512[n]!;
    }
    fft512InPlace(re, im);
    reFrames[m] = re;
    imFrames[m] = im;

    const pArr = new Float64Array(HALF_FFT + 1);
    let vp = 0;
    for (let k = 0; k <= HALF_FFT; k += 1) {
      const p = re[k]! * re[k]! + im[k]! * im[k]!;
      pArr[k] = p;
      if (k >= minVoiceBin && k <= maxVoiceBin) {
        vp += p;
      }
    }
    framePowers[m] = pArr;
    voicePowers[m] = vp;
  }

  // Estimate stationary classroom noise spectrum from genuine quiet/inter-word frames
  const interiorStart = 1;
  const interiorEnd = Math.max(interiorStart + 1, numFrames - 2);
  const sortedVoice: number[] = [];
  for (let m = interiorStart; m < interiorEnd; m += 1) {
    sortedVoice.push(voicePowers[m]!);
  }
  sortedVoice.sort((a, b) => a - b);

  const p20 = sortedVoice[Math.floor(sortedVoice.length * 0.2)] ?? 0;
  const p90 = sortedVoice[Math.floor(sortedVoice.length * 0.9)] ?? 0;
  const hasNoiseReference = p90 > 1e-12 && p20 < p90 * 0.45;

  const noiseProfile = new Float64Array(HALF_FFT + 1);
  let noiseVoiceFloor = 0;
  if (hasNoiseReference) {
    const threshold = Math.max(p20 * 2.2, p90 * 0.22);
    let count = 0;
    for (let m = interiorStart; m < interiorEnd; m += 1) {
      if (voicePowers[m]! <= threshold) {
        const pArr = framePowers[m]!;
        for (let k = 0; k <= HALF_FFT; k += 1) {
          noiseProfile[k] = noiseProfile[k]! + pArr[k]!;
        }
        noiseVoiceFloor += voicePowers[m]!;
        count += 1;
      }
    }
    if (count > 0) {
      const oversubtract = 1.8 / count;
      for (let k = 0; k <= HALF_FFT; k += 1) {
        noiseProfile[k] = noiseProfile[k]! * oversubtract;
      }
      noiseVoiceFloor /= count;
    }
  }

  const outPadded = new Float64Array(paddedLen);
  const prevCleanPower = new Float64Array(HALF_FFT + 1);
  let smoothedFrameGate = 1;

  for (let m = 0; m < numFrames; m += 1) {
    const re = reFrames[m]!;
    const im = imFrames[m]!;
    const pArr = framePowers[m]!;

    let targetFrameGate = 1;
    if (hasNoiseReference && noiseVoiceFloor > 1e-14) {
      const frameSnr = voicePowers[m]! / noiseVoiceFloor;
      if (frameSnr <= 1.8) {
        targetFrameGate = 0.08;
      } else if (frameSnr < 4.8) {
        targetFrameGate = 0.08 + ((frameSnr - 1.8) / 3.0) * 0.92;
      }
    }
    smoothedFrameGate =
      targetFrameGate > smoothedFrameGate
        ? smoothedFrameGate * 0.3 + targetFrameGate * 0.7
        : smoothedFrameGate * 0.55 + targetFrameGate * 0.45;

    for (let k = 0; k <= HALF_FFT; k += 1) {
      let gain = 1;
      if (k <= rumbleCutoffBin) {
        gain = 0.03;
      } else if (k >= hissCutoffBin) {
        gain = 0.1;
      } else if (hasNoiseReference) {
        const nk = noiseProfile[k]! + 1e-14;
        const postSnr = Math.max(0, pArr[k]! / nk - 1);
        const priorSnr = 0.6 * (prevCleanPower[k]! / nk) + 0.4 * postSnr;
        const wiener = priorSnr / (priorSnr + 1);
        gain = Math.max(0.08, wiener) * smoothedFrameGate;
      }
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
    for (let n = 0; n < FFT_SIZE; n += 1) {
      outPadded[base + n] = outPadded[base + n]! + re[n]! * SINE_WINDOW_512[n]!;
    }
  }

  const enhanced = new Float32Array(len);
  for (let i = 0; i < len; i += 1) {
    enhanced[i] = outPadded[padLeft + i]!;
  }
  return enhanced;
}

export function normalizeSpeechSamples(samples: Float32Array): Float32Array {
  if (samples.length === 0) return new Float32Array(0);

  let rawPeak = 0;
  let rawSumSq = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const abs = Math.abs(samples[i]!);
    if (abs > rawPeak) rawPeak = abs;
    rawSumSq += abs * abs;
  }
  const rawRms = Math.sqrt(rawSumSq / samples.length);

  // Do not amplify near-zero background hiss or digital silence
  if (rawRms < 0.0012 || rawPeak < 0.0025) {
    return samples.slice();
  }

  const cleaned = enhanceSpeechWithWienerGate(samples, 16_000);
  let peak = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const abs = Math.abs(cleaned[i]!);
    if (abs > peak) peak = abs;
  }
  if (peak < 0.001) {
    return cleaned;
  }

  const targetPeak = 0.82;
  const gain = Math.min(14.0, Math.max(1.0, targetPeak / peak));
  const out = new Float32Array(cleaned.length);

  for (let i = 0; i < cleaned.length; i += 1) {
    const amplified = cleaned[i]! * gain;
    const abs = Math.abs(amplified);
    if (abs <= 0.78) {
      out[i] = amplified;
    } else {
      const sign = amplified < 0 ? -1 : 1;
      out[i] = sign * (0.78 + 0.18 * Math.tanh((abs - 0.78) / 0.18));
    }
  }
  return out;
}

export interface StudioVoiceGraph {
  outputNode: AudioNode;
  processedStream: MediaStream | null;
  disconnectAll(): void;
}

export function buildStudioVoiceGraph(
  audioCtx: AudioContext,
  sourceNode: AudioNode,
): StudioVoiceGraph {
  const createdNodes: AudioNode[] = [];

  const highpass = audioCtx.createBiquadFilter();
  highpass.type = 'highpass';
  highpass.frequency.value = 100;
  highpass.Q.value = 0.707;
  sourceNode.connect(highpass);
  createdNodes.push(highpass);

  let tail: AudioNode = highpass;

  if (typeof audioCtx.createBiquadFilter === 'function') {
    const presence = audioCtx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 2800;
    presence.Q.value = 0.9;
    presence.gain.value = 3.5;
    tail.connect(presence);
    tail = presence;
    createdNodes.push(presence);

    // Hardware anti-aliasing & ultrasonic fan hiss filter prior to 16 kHz downsampling
    const lowpass = audioCtx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.value = 7500;
    lowpass.Q.value = 0.707;
    tail.connect(lowpass);
    tail = lowpass;
    createdNodes.push(lowpass);
  }

  // Level-stabilize distant lecturer vs close speaker
  if (typeof audioCtx.createDynamicsCompressor === 'function') {
    const comp = audioCtx.createDynamicsCompressor();
    comp.threshold.value = -24;
    comp.knee.value = 18;
    comp.ratio.value = 4;
    comp.attack.value = 0.004;
    comp.release.value = 0.18;
    tail.connect(comp);
    tail = comp;
    createdNodes.push(comp);
  }

  if (typeof audioCtx.createGain === 'function') {
    const makeup = audioCtx.createGain();
    makeup.gain.value = 1.65;
    tail.connect(makeup);
    tail = makeup;
    createdNodes.push(makeup);
  }

  let processedStream: MediaStream | null = null;
  if (typeof audioCtx.createMediaStreamDestination === 'function') {
    try {
      const dest = audioCtx.createMediaStreamDestination();
      tail.connect(dest);
      processedStream = dest.stream;
      createdNodes.push(dest);
    } catch {
      processedStream = null;
    }
  }

  return {
    outputNode: tail,
    processedStream,
    disconnectAll() {
      for (const n of createdNodes) {
        try {
          n.disconnect();
        } catch {
          // Ignore
        }
      }
    },
  };
}

export function slicePcmIntoOverlappingSpeechChunks(
  samples: Float32Array,
  inputSampleRate = 16_000,
): Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> {
  const samples16k =
    inputSampleRate === 16_000 ? samples : downsampleTo16kHz(samples, inputSampleRate);
  const chunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];

  const vad = new VadChunkSegmenter({
    sampleRate: 16_000,
    onChunk: ({ samples: segSamples, startMs, endMs }) => {
      const normalized = normalizeSpeechSamples(segSamples);
      chunks.push({
        wavBytes: encodePcm16Wav(normalized, 16_000),
        startMs,
        endMs,
      });
    },
  });

  let offset = 0;
  while (offset + 512 <= samples16k.length) {
    vad.pushFrame(samples16k.subarray(offset, offset + 512));
    offset += 512;
  }
  if (offset < samples16k.length) {
    vad.pushFrame(samples16k.subarray(offset));
  }
  vad.flushRemaining();

  return chunks;
}
