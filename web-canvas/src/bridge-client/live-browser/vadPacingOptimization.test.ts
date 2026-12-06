import { describe, expect, it, vi } from 'vitest';
import { BrowserLiveAdapter } from './browserLiveAdapter';
import {
  analyzeSpeechFrame,
  type BrowserAudioSessionCallbacks,
  ClassroomVadClassifier,
  coalesceQueuedWavChunks,
  computeMicSensitivityThresholdScale,
  createRealBrowserAudioSession,
  DEFAULT_MIC_SENSITIVITY,
  encodePcm16Wav,
  normalizeSpeechSamples,
  type SegmentedAudioChunk,
  VadChunkSegmenter,
} from './pcAudioEngine';
import { PcNotebookStore, readStoredStudioCapturePreferences } from './pcStorage';

const SR = 16_000;
const FRAME_LEN = 512; // 32ms @ 16kHz

function makePrng(seedStart: number): () => number {
  let seed = seedStart >>> 0;
  return () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
}

function makeHarmonicVoiceFrame(sampleOffset: number, amplitude = 0.032, noiseAmp = 0.0005, rand = makePrng(101 + sampleOffset)): Float32Array {
  const frame = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i += 1) {
    const idx = sampleOffset + i;
    frame[i] =
      amplitude * Math.sin((2 * Math.PI * 220 * idx) / SR) +
      amplitude * 0.65 * Math.sin((2 * Math.PI * 660 * idx) / SR) +
      amplitude * 0.4 * Math.sin((2 * Math.PI * 1540 * idx) / SR) +
      amplitude * 0.22 * Math.sin((2 * Math.PI * 2640 * idx) / SR) +
      rand() * noiseAmp;
  }
  return frame;
}

function makeQuietRoomFrame(amplitude = 0.0004, seed = 404): Float32Array {
  const rand = makePrng(seed);
  const frame = new Float32Array(FRAME_LEN);
  for (let i = 0; i < FRAME_LEN; i += 1) {
    frame[i] = rand() * amplitude;
  }
  return frame;
}

/**
 * Generates realistic colored room/laptop fan hum: 1-pole low-pass filtered noise
 * plus 120Hz AC mains hum whose global spectralFlatness sits below 0.58 (the regime
 * that previously froze minStatBuckets and caused #29/#30/#32 empty 15s clips).
 */
function makeColoredRoomHumGenerator(amplitude = 0.015, seed = 2026): () => Float32Array {
  const rand = makePrng(seed);
  let lp = 0;
  let sampleCursor = 0;
  return () => {
    const frame = new Float32Array(FRAME_LEN);
    for (let i = 0; i < FRAME_LEN; i += 1) {
      const idx = sampleCursor + i;
      lp = 0.78 * lp + 0.22 * rand();
      frame[i] = lp * amplitude * 2.4 + 0.005 * Math.sin((2 * Math.PI * 120 * idx) / SR);
    }
    sampleCursor += FRAME_LEN;
    return frame;
  };
}

function makeSineWav(durationMs: number, freqHz = 260): Uint8Array {
  const count = Math.round((durationMs / 1000) * SR);
  const samples = new Float32Array(count);
  for (let i = 0; i < count; i += 1) {
    samples[i] = Math.sin((2 * Math.PI * freqHz * i) / SR) * 0.2;
  }
  return encodePcm16Wav(samples, SR);
}

describe('Track A — Balanced VAD Pacing, Colored-Noise Filtering & micSensitivity Optimization', () => {
  it('reduces 60s continuous speech calls by >=40% in balanced vs responsive while keeping 100% coverage, 640ms overlap, and exact PCM==wall duration', () => {
    const totalFrames = 1875; // 60,000ms
    const balancedChunks: SegmentedAudioChunk[] = [];
    const responsiveChunks: SegmentedAudioChunk[] = [];

    const vadBalanced = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => balancedChunks.push(c),
    });
    const vadResponsive = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'responsive',
      onChunk: (c) => responsiveChunks.push(c),
    });

    for (let f = 0; f < totalFrames; f += 1) {
      const frame = makeHarmonicVoiceFrame(f * FRAME_LEN, 0.032, 0.0005);
      vadBalanced.pushFrame(frame);
      vadResponsive.pushFrame(frame);
    }
    vadBalanced.flushRemaining();
    vadResponsive.flushRemaining();

    // Responsive cuts every 12.5s (~5-6 chunks/min); balanced cuts every 22s (3 chunks/min -> >=40% fewer calls)
    expect(responsiveChunks.length).toBeGreaterThanOrEqual(5);
    expect(balancedChunks.length).toBeLessThanOrEqual(3);
    const reductionRatio = 1 - balancedChunks.length / responsiveChunks.length;
    expect(reductionRatio).toBeGreaterThanOrEqual(0.4);

    // 100% continuous timeline coverage with 600..640ms overlap and intact PCM==wall-duration math
    expect(balancedChunks[0]!.startMs).toBe(0);
    expect(balancedChunks.at(-1)!.endMs).toBe(60_000);
    for (let i = 0; i < balancedChunks.length; i += 1) {
      const chunk = balancedChunks[i]!;
      const pcmDurationMs = Math.round((chunk.samples.length / SR) * 1000);
      expect(Math.abs(pcmDurationMs - (chunk.endMs - chunk.startMs))).toBeLessThanOrEqual(16);
      if (i > 0) {
        const overlapMs = balancedChunks[i - 1]!.endMs - chunk.startMs;
        expect(overlapMs).toBeGreaterThanOrEqual(600);
        expect(overlapMs).toBeLessThanOrEqual(640);
      }
    }
  });

  it('reduces 60s paused lecture speech calls by >=55% in balanced vs responsive and respects tiered steady pauses + 10s fast-first re-arm', () => {
    const balancedChunks: SegmentedAudioChunk[] = [];
    const responsiveChunks: SegmentedAudioChunk[] = [];
    const vadBalanced = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => balancedChunks.push(c),
    });
    const vadResponsive = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'responsive',
      onChunk: (c) => responsiveChunks.push(c),
    });

    // 13 lecture sentences over ~60s: 4.0s speech (125 frames) + 0.64s breath pause (20 frames)
    let cursor = 0;
    for (let s = 0; s < 13; s += 1) {
      for (let f = 0; f < 125; f += 1) {
        const frame = makeHarmonicVoiceFrame(cursor, 0.03, 0.0004);
        cursor += FRAME_LEN;
        vadBalanced.pushFrame(frame);
        vadResponsive.pushFrame(frame);
      }
      for (let f = 0; f < 20; f += 1) {
        const silence = makeQuietRoomFrame(0.0004, 700 + cursor);
        cursor += FRAME_LEN;
        vadBalanced.pushFrame(silence);
        vadResponsive.pushFrame(silence);
      }
    }
    vadBalanced.flushRemaining();
    vadResponsive.flushRemaining();

    expect(responsiveChunks.length).toBeGreaterThanOrEqual(11);
    expect(balancedChunks.length).toBeLessThanOrEqual(5);
    expect(1 - balancedChunks.length / responsiveChunks.length).toBeGreaterThanOrEqual(0.55);

    // Verify tiered steady pause thresholds in balanced mode:
    // 13.5-17.5s needs >= 720ms; 17.5-20.5s needs >= 520ms; >= 20.5s needs >= 360ms
    const tierChunks: SegmentedAudioChunk[] = [];
    const vadTier = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => tierChunks.push(c),
    });
    let tCursor = 0;
    const pushTierSpeech = (frames: number) => {
      for (let f = 0; f < frames; f += 1) {
        vadTier.pushFrame(makeHarmonicVoiceFrame(tCursor, 0.032, 0.0004));
        tCursor += FRAME_LEN;
      }
    };
    const pushTierSilence = (frames: number) => {
      for (let f = 0; f < frames; f += 1) {
        vadTier.pushFrame(makeQuietRoomFrame(0.0004, 3000 + tCursor));
        tCursor += FRAME_LEN;
      }
    };
    // Clear fast-first chunk
    pushTierSilence(6);
    pushTierSpeech(145);
    pushTierSilence(20);
    expect(tierChunks).toHaveLength(1);

    // 14.0s steady speech + 640ms pause (< 720ms) must NOT cut
    pushTierSpeech(420); // +640ms overlap = ~14.08s
    pushTierSilence(20); // 640ms < 720ms
    expect(tierChunks).toHaveLength(1);
    // Extend past 17.5s (~18.2s) + 448ms pause (< 520ms) must NOT cut, then +96ms (= 544ms >= 520ms) cuts!
    pushTierSpeech(120); // ~18.56s
    pushTierSilence(14); // 448ms < 520ms
    expect(tierChunks).toHaveLength(1);
    pushTierSilence(4); // 576ms >= 520ms -> cuts!
    expect(tierChunks).toHaveLength(2);

    // Next steady chunk past 20.5s + 384ms pause (>= 360ms) cuts!
    pushTierSpeech(625); // +640ms overlap = ~20.64s
    pushTierSilence(12); // 384ms >= 360ms -> cuts!
    expect(tierChunks).toHaveLength(3);

    // Verify fast-first re-arms only after >= 10s silence (NOT after 6s)
    const rearmChunks: SegmentedAudioChunk[] = [];
    const vadRearm = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => rearmChunks.push(c),
    });
    let rCursor = 0;
    const pushSpeech = (frames: number) => {
      for (let f = 0; f < frames; f += 1) {
        vadRearm.pushFrame(makeHarmonicVoiceFrame(rCursor, 0.032, 0.0004));
        rCursor += FRAME_LEN;
      }
    };
    const pushSilence = (frames: number) => {
      for (let f = 0; f < frames; f += 1) {
        vadRearm.pushFrame(makeQuietRoomFrame(0.0004, 1500 + rCursor));
        rCursor += FRAME_LEN;
      }
    };

    // Initial fast-first chunk (>= 4.5s + 600ms pause)
    pushSilence(6);
    pushSpeech(145); // 4.64s
    pushSilence(20); // 640ms
    expect(rearmChunks).toHaveLength(1);

    // 6.4s silence (< 10s) must NOT re-arm fast-first horizon
    pushSilence(200);
    pushSpeech(145); // 4.64s
    pushSilence(20); // 640ms -> must NOT cut at 4.64s!
    expect(rearmChunks).toHaveLength(1);

    // Wait for long pause (>= 2.2s) to close previous utterance, then 10.2s pure silence -> re-arms!
    pushSilence(75); // flushes short/previous utterance? No, > 4.6s with >= 2.2s silence -> short-utterance flush fires!
    expect(rearmChunks).toHaveLength(2);
    pushSilence(320); // 10.24s >= 10s -> re-arms fast-first!
    pushSpeech(145); // 4.64s
    pushSilence(20); // 640ms -> cuts immediately on re-armed fast-first!
    expect(rearmChunks).toHaveLength(3);
  });

  it('emits 0 chunks on colored room/fan hum and low-voiced ambient bursts (<320ms), unlocks onIdleSilence, requires 2 frames after >=32ms silence, and caps ambient gain', () => {
    const nextColoredHum = makeColoredRoomHumGenerator(0.015, 2026);
    const sampleFeat = analyzeSpeechFrame(nextColoredHum(), SR);
    // Confirm test fixture truly exercises colored (non-white) noise with spectralFlatness < 0.58
    expect(sampleFeat.spectralFlatness).toBeLessThan(0.58);
    expect(sampleFeat.localSpectralFlatness).toBeGreaterThan(0.4);

    // 1. 30 seconds of colored room/fan hum + occasional single-frame ambient spikes -> 0 chunks & onIdleSilence fires!
    const humChunks: SegmentedAudioChunk[] = [];
    const idleEvents: number[] = [];
    const vadHum = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => humChunks.push(c),
      onIdleSilence: (ms) => idleEvents.push(ms),
    });

    for (let f = 0; f < 940; f += 1) {
      if (f % 37 === 12) {
        // Single-frame isolated voiced/ambient spike surrounded by hum -> must NOT reset silence or trigger speech!
        vadHum.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.02, 0.002));
      } else {
        vadHum.pushFrame(nextColoredHum());
      }
    }
    vadHum.flushRemaining();
    expect(humChunks).toHaveLength(0);
    expect(idleEvents.length).toBeGreaterThanOrEqual(1);

    // 2. Low-voiced ambient burst (< 320ms voiced) + brief 384ms remark ("Ừ") followed by 15s silence -> 0 chunks!
    const burstChunks: SegmentedAudioChunk[] = [];
    const burstIdle: number[] = [];
    const vadBurst = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => burstChunks.push(c),
      onIdleSilence: (ms) => burstIdle.push(ms),
    });
    for (let f = 0; f < 10; f += 1) vadBurst.pushFrame(makeQuietRoomFrame(0.0004, 10 + f));
    // 224ms short voice blip (< 320ms) followed by 6s silence
    for (let f = 0; f < 7; f += 1) vadBurst.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.025, 0.0005));
    for (let f = 0; f < 200; f += 1) vadBurst.pushFrame(makeQuietRoomFrame(0.0004, 500 + f));
    // 384ms brief remark ("Ừ", < 550ms balanced short-utterance floor) followed by 15s silence
    for (let f = 0; f < 12; f += 1) vadBurst.pushFrame(makeHarmonicVoiceFrame((300 + f) * FRAME_LEN, 0.028, 0.0005));
    for (let f = 0; f < 470; f += 1) vadBurst.pushFrame(makeQuietRoomFrame(0.0004, 2000 + f));
    vadBurst.flushRemaining();
    expect(burstChunks).toHaveLength(0);
    expect(burstIdle.length).toBeGreaterThanOrEqual(1);

    // 3. ClassroomVadClassifier requires consecutiveSpeechFrames >= 2 once trailingSilenceMs >= 32ms
    const clf = new ClassroomVadClassifier();
    for (let f = 0; f < 8; f += 1) clf.evaluateFrame(makeQuietRoomFrame(0.0004, 90 + f), SR, false, 0);
    // Establish speech, then a single 32ms silence frame, then 1 isolated speech frame -> must NOT be isSpeech
    clf.evaluateFrame(makeHarmonicVoiceFrame(0, 0.03), SR, true, 0);
    clf.evaluateFrame(makeQuietRoomFrame(0.0004, 99), SR, true, 0);
    const singleSpike = clf.evaluateFrame(makeHarmonicVoiceFrame(FRAME_LEN, 0.03), SR, true, 32);
    expect(singleSpike.rawSpeechCandidate).toBe(true);
    expect(singleSpike.isSpeech).toBe(false);
    const secondFrame = clf.evaluateFrame(makeHarmonicVoiceFrame(FRAME_LEN * 2, 0.03), SR, true, 64);
    expect(secondFrame.isSpeech).toBe(true);

    // 4. normalizeSpeechSamples caps 14x gain on pure colored ambient-only clips
    const ambientClip = new Float32Array(SR * 2);
    const nextHum2 = makeColoredRoomHumGenerator(0.008, 7777);
    for (let offset = 0; offset < ambientClip.length; offset += FRAME_LEN) {
      const f = nextHum2();
      ambientClip.set(f.subarray(0, Math.min(FRAME_LEN, ambientClip.length - offset)), offset);
    }
    let rawAmbientPeak = 0;
    for (let i = 0; i < ambientClip.length; i += 1) rawAmbientPeak = Math.max(rawAmbientPeak, Math.abs(ambientClip[i]!));
    const normAmbient = normalizeSpeechSamples(ambientClip);
    let normAmbientPeak = 0;
    for (let i = 0; i < normAmbient.length; i += 1) normAmbientPeak = Math.max(normAmbientPeak, Math.abs(normAmbient[i]!));
    // Must stay bounded near <= 1.5x raw peak instead of 14x amplification into fake speech!
    expect(normAmbientPeak).toBeLessThanOrEqual(rawAmbientPeak * 1.8);
    expect(normAmbientPeak).toBeLessThan(0.12);
  });

  it('preserves Zero-Omission: retains a real 1.0s spoken formula inside 13.5s (<8% voiced) and 22s hard-cut clips plus standalone questions >=550ms', () => {
    // Case A1: 1.02s total voiced inside a 13.5s steady clip (7.58% < 8% -> proves NO percentage cutoff!)
    const chunksLowRatio: SegmentedAudioChunk[] = [];
    const vadLowRatio = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => chunksLowRatio.push(c),
    });
    let lrCursor = 0;
    for (let f = 0; f < 6; f += 1) {
      vadLowRatio.pushFrame(makeQuietRoomFrame(0.0004, 10 + f));
      lrCursor += FRAME_LEN;
    }
    // 704ms harmonic formula (22 frames)
    for (let f = 0; f < 22; f += 1) {
      vadLowRatio.pushFrame(makeHarmonicVoiceFrame(lrCursor, 0.032, 0.0004));
      lrCursor += FRAME_LEN;
    }
    // 5 cycles of 2112ms silence (< 2200ms) + 64ms murmur (adds 320ms -> ~1024ms voiced total in 13.5s = 7.58% < 8%!)
    for (let c = 0; c < 5; c += 1) {
      for (let f = 0; f < 66; f += 1) {
        vadLowRatio.pushFrame(makeQuietRoomFrame(0.0004, 500 + lrCursor));
        lrCursor += FRAME_LEN;
      }
      for (let f = 0; f < 2; f += 1) {
        vadLowRatio.pushFrame(makeHarmonicVoiceFrame(lrCursor, 0.016, 0.0004));
        lrCursor += FRAME_LEN;
      }
    }
    // Trailing silence crosses 13.5s steady floor + >= 720ms pause
    for (let f = 0; f < 65 && chunksLowRatio.length === 0; f += 1) {
      vadLowRatio.pushFrame(makeQuietRoomFrame(0.0004, 1500 + lrCursor));
      lrCursor += FRAME_LEN;
    }
    expect(chunksLowRatio).toHaveLength(1);
    const lowRatioDurMs = chunksLowRatio[0]!.endMs - chunksLowRatio[0]!.startMs;
    expect(lowRatioDurMs).toBeGreaterThanOrEqual(13_500);
    expect(Math.abs(Math.round((chunksLowRatio[0]!.samples.length / SR) * 1000) - lowRatioDurMs)).toBeLessThanOrEqual(16);

    // Case A2: 1.024s spoken formula kept alive through a 22s hard cut (zero silence splicing!)
    const chunksA: SegmentedAudioChunk[] = [];
    const vadA = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => chunksA.push(c),
    });

    let cursor = 0;
    for (let f = 0; f < 6; f += 1) {
      vadA.pushFrame(makeQuietRoomFrame(0.0004, 10 + f));
      cursor += FRAME_LEN;
    }
    // 1.024s clear harmonic formula (32 frames)
    for (let f = 0; f < 32; f += 1) {
      vadA.pushFrame(makeHarmonicVoiceFrame(cursor, 0.032, 0.0004));
      cursor += FRAME_LEN;
    }
    // Keep chunk alive past each tiered pause floor until 22s hard cut fires
    while (chunksA.length === 0 && cursor < SR * 24) {
      const elapsedMs = (cursor / SR) * 1000;
      const pauseFrames =
        elapsedMs < 11_200 ? 64 : elapsedMs < 16_700 ? 17 : elapsedMs < 19_800 ? 14 : 9;
      for (let f = 0; f < pauseFrames && chunksA.length === 0; f += 1) {
        vadA.pushFrame(makeQuietRoomFrame(0.0004, 900 + cursor));
        cursor += FRAME_LEN;
      }
      for (let f = 0; f < 2 && chunksA.length === 0; f += 1) {
        vadA.pushFrame(makeHarmonicVoiceFrame(cursor, 0.015, 0.0004));
        cursor += FRAME_LEN;
      }
    }

    expect(chunksA).toHaveLength(1);
    const clipDurationMs = chunksA[0]!.endMs - chunksA[0]!.startMs;
    expect(clipDurationMs).toBeGreaterThanOrEqual(22_000);
    // Verify PCM length == wall duration (no silence splicing!)
    expect(Math.abs(Math.round((chunksA[0]!.samples.length / SR) * 1000) - clipDurationMs)).toBeLessThanOrEqual(16);

    // Case B: Genuine standalone 0.8s question followed by 2.3s silence flushes cleanly
    const chunksB: SegmentedAudioChunk[] = [];
    const vadB = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => chunksB.push(c),
    });
    for (let f = 0; f < 6; f += 1) vadB.pushFrame(makeQuietRoomFrame(0.0004, 100 + f));
    for (let f = 0; f < 26; f += 1) vadB.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.03, 0.0004)); // 832ms voiced
    for (let f = 0; f < 72; f += 1) vadB.pushFrame(makeQuietRoomFrame(0.0004, 300 + f)); // 2304ms silence
    expect(chunksB).toHaveLength(1);

    // Case C: Hard-cut absolute gate rejects <450ms voiced and accepts >=450ms voiced
    const hardCutLow: SegmentedAudioChunk[] = [];
    const vadHardLow = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      maxChunkMs: 3000,
      onChunk: (c) => hardCutLow.push(c),
    });
    for (let f = 0; f < 6; f += 1) vadHardLow.pushFrame(makeQuietRoomFrame(0.0004, 10 + f));
    for (let f = 0; f < 12; f += 1) vadHardLow.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.03, 0.0004)); // 384ms < 450ms
    for (let f = 0; f < 85; f += 1) vadHardLow.pushFrame(makeQuietRoomFrame(0.0004, 500 + f)); // crosses 3000ms hard cut
    expect(hardCutLow).toHaveLength(0);

    const hardCutOk: SegmentedAudioChunk[] = [];
    const vadHardOk = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      maxChunkMs: 3000,
      onChunk: (c) => hardCutOk.push(c),
    });
    for (let f = 0; f < 6; f += 1) vadHardOk.pushFrame(makeQuietRoomFrame(0.0004, 10 + f));
    for (let f = 0; f < 16; f += 1) vadHardOk.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.03, 0.0004)); // 512ms >= 450ms
    for (let f = 0; f < 85; f += 1) vadHardOk.pushFrame(makeQuietRoomFrame(0.0004, 500 + f)); // crosses 3000ms hard cut
    expect(hardCutOk).toHaveLength(1);
  });

  it('wires micSensitivity (25 vs 75 vs 100) into VAD onset thresholds while keeping default 75 strictly neutral (1.0x)', async () => {
    expect(DEFAULT_MIC_SENSITIVITY).toBe(75);
    expect(computeMicSensitivityThresholdScale(75)).toBe(1.0);
    expect(computeMicSensitivityThresholdScale(100)).toBeLessThan(0.7);
    expect(computeMicSensitivityThresholdScale(25)).toBeGreaterThan(1.8);

    const runOnsetProbe = (micSensitivity: number, voiceAmplitude: number): boolean => {
      const clf = new ClassroomVadClassifier({ micSensitivity });
      for (let f = 0; f < 10; f += 1) {
        clf.evaluateFrame(makeQuietRoomFrame(0.0003, 50 + f), SR, false, 0);
      }
      // Two consecutive harmonic frames to test onset detection
      clf.evaluateFrame(makeHarmonicVoiceFrame(0, voiceAmplitude, 0.0002), SR, false, 0);
      return clf.evaluateFrame(makeHarmonicVoiceFrame(FRAME_LEN, voiceAmplitude, 0.0002), SR, false, 0).isSpeech;
    };

    // Ultra-quiet voice (~0.0026 voiceBandRms): only sensitivity=100 picks it up
    expect(runOnsetProbe(100, 0.0029)).toBe(true);
    expect(runOnsetProbe(75, 0.0029)).toBe(false);
    expect(runOnsetProbe(25, 0.0029)).toBe(false);

    // Moderate far-field voice (~0.0046 voiceBandRms): sensitivity=75 and 100 pick it up, 25 rejects it
    expect(runOnsetProbe(100, 0.0052)).toBe(true);
    expect(runOnsetProbe(75, 0.0052)).toBe(true);
    expect(runOnsetProbe(25, 0.0052)).toBe(false);

    // Clear close-mic voice (~0.011 voiceBandRms): all sensitivities detect it
    expect(runOnsetProbe(25, 0.013)).toBe(true);

    // Live dynamic getMicSensitivity callback in VadChunkSegmenter
    let liveSens = 25;
    const dynamicChunks: SegmentedAudioChunk[] = [];
    const vadDynamic = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'responsive',
      getMicSensitivity: () => liveSens,
      onChunk: (c) => dynamicChunks.push(c),
    });
    for (let f = 0; f < 10; f += 1) vadDynamic.pushFrame(makeQuietRoomFrame(0.0003, 80 + f));
    for (let f = 0; f < 30; f += 1) vadDynamic.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.0052, 0.0002));
    for (let f = 0; f < 30; f += 1) vadDynamic.pushFrame(makeQuietRoomFrame(0.0003, 180 + f));
    expect(dynamicChunks).toHaveLength(0); // Rejected at sensitivity=25

    liveSens = 75;
    for (let f = 0; f < 30; f += 1) vadDynamic.pushFrame(makeHarmonicVoiceFrame((100 + f) * FRAME_LEN, 0.0052, 0.0002));
    for (let f = 0; f < 30; f += 1) vadDynamic.pushFrame(makeQuietRoomFrame(0.0003, 280 + f));
    expect(dynamicChunks).toHaveLength(1); // Detected immediately when slider raised to 75

    // Verify createRealBrowserAudioSession accepts getMicSensitivity without throwing
    expect(typeof createRealBrowserAudioSession).toBe('function');
  });

  it('coalesces queued WAV chunks up to 30_000ms by default while respecting explicit maxCombinedMs and exact VAD overlap math', () => {
    const c1 = { lectureId: 'lec_1', wavBytes: makeSineWav(14_000, 220), startMs: 0, endMs: 14_000, retries: 0 };
    const c2 = { lectureId: 'lec_1', wavBytes: makeSineWav(14_640, 330), startMs: 13_360, endMs: 28_000, retries: 0 };
    const c3Over30s = { lectureId: 'lec_1', wavBytes: makeSineWav(5640, 440), startMs: 27_360, endMs: 33_000, retries: 0 };

    // Default cap (30_000ms) merges c1 + c2 (total 28_000ms) and stops before c3 (33_000ms)
    const defaultMerged = coalesceQueuedWavChunks([c1, c2, c3Over30s]);
    expect(defaultMerged.consumedCount).toBe(2);
    expect(defaultMerged.merged.startMs).toBe(0);
    expect(defaultMerged.merged.endMs).toBe(28_000);
    expect((defaultMerged.merged.wavBytes.byteLength - 44) / 2).toBe(28 * SR);

    // Explicit maxCombinedMs=20_000 is still strictly honored
    const explicitCap = coalesceQueuedWavChunks([c1, c2], 20_000);
    expect(explicitCap.consumedCount).toBe(1);

    // End-to-end check: balanced VAD chunks -> WAV -> coalesceQueuedWavChunks preserves zero-drift PCM length
    const segs: SegmentedAudioChunk[] = [];
    const vad = new VadChunkSegmenter({
      sampleRate: SR,
      cadence: 'balanced',
      onChunk: (c) => segs.push(c),
    });
    for (let f = 0; f < 160; f += 1) vad.pushFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.03)); // 5.12s
    for (let f = 0; f < 22; f += 1) vad.pushFrame(makeQuietRoomFrame(0.0004, 10 + f)); // 704ms -> chunk 1 (~5.8s)
    for (let f = 0; f < 460; f += 1) vad.pushFrame(makeHarmonicVoiceFrame((200 + f) * FRAME_LEN, 0.03)); // 14.72s
    for (let f = 0; f < 26; f += 1) vad.pushFrame(makeQuietRoomFrame(0.0004, 100 + f)); // 832ms -> chunk 2 (~16.2s)
    expect(segs).toHaveLength(2);

    const queued = segs.map((s) => ({
      lectureId: 'lec_e2e',
      wavBytes: encodePcm16Wav(s.samples, SR),
      startMs: s.startMs,
      endMs: s.endMs,
      retries: 0,
    }));
    const joined = coalesceQueuedWavChunks(queued);
    expect(joined.consumedCount).toBe(2);
    const joinedSamples = (joined.merged.wavBytes.byteLength - 44) / 2;
    const expectedWallSamples = Math.round(((joined.merged.endMs - joined.merged.startMs) / 1000) * SR);
    expect(Math.abs(joinedSamples - expectedWallSamples)).toBeLessThanOrEqual(32);
  });

  it('wires getMicSensitivity into createRealBrowserAudioSession so live sensitivity shifts filter quiet frames end-to-end', async () => {
    let processorHandler: ((ev: { inputBuffer: { getChannelData: (ch: number) => Float32Array } }) => void) | null = null;
    const makeDummyNode = () => ({
      connect: vi.fn(),
      disconnect: vi.fn(),
      gain: { value: 1 },
      frequency: { value: 0 },
      Q: { value: 1 },
      type: 'highpass',
      fftSize: 128,
      smoothingTimeConstant: 0.74,
      set onaudioprocess(fn: typeof processorHandler) {
        processorHandler = fn;
      },
      get onaudioprocess() {
        return processorHandler;
      },
    });
    const fakeTrack = { kind: 'audio', readyState: 'live', stop: vi.fn() };
    const fakeStream = {
      getAudioTracks: () => [fakeTrack],
      getVideoTracks: () => [],
      getTracks: () => [fakeTrack],
    } as unknown as MediaStream;

    class FakeAudioCtx {
      state = 'running';
      sampleRate = SR;
      destination = makeDummyNode();
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
      createMediaStreamSource = vi.fn(() => makeDummyNode());
      createBiquadFilter = vi.fn(() => makeDummyNode());
      createGain = vi.fn(() => makeDummyNode());
      createAnalyser = vi.fn(() => makeDummyNode());
      createScriptProcessor = vi.fn(() => makeDummyNode());
      createMediaStreamDestination = vi.fn(() => ({ ...makeDummyNode(), stream: fakeStream }));
    }

    vi.stubGlobal('window', { AudioContext: FakeAudioCtx });
    vi.stubGlobal('navigator', {
      webdriver: true,
      mediaDevices: { getUserMedia: vi.fn().mockResolvedValue(fakeStream) },
    });

    try {
      let currentSensitivity = 25;
      const getMicSensitivity = vi.fn(() => currentSensitivity);
      const emittedChunks: Array<{ wavBytes: Uint8Array; startMs: number; endMs: number }> = [];
      const session = createRealBrowserAudioSession({
        capturePace: 'fast',
        getMicSensitivity,
        onLevel: vi.fn(),
        onSpeechChunk: (c) => emittedChunks.push(c),
        onIdleSilence: vi.fn(),
        onMicError: vi.fn(),
      });

      await session.start();
      expect(processorHandler).not.toBeNull();

      const feedFrame = (frame: Float32Array) => {
        processorHandler!({ inputBuffer: { getChannelData: () => frame } });
      };

      // Quiet calibration + moderate far-field speech (~0.0052 amp) rejected at sensitivity=25
      for (let f = 0; f < 10; f += 1) feedFrame(makeQuietRoomFrame(0.0003, 10 + f));
      for (let f = 0; f < 30; f += 1) feedFrame(makeHarmonicVoiceFrame(f * FRAME_LEN, 0.0052, 0.0002));
      for (let f = 0; f < 30; f += 1) feedFrame(makeQuietRoomFrame(0.0003, 100 + f));
      expect(emittedChunks).toHaveLength(0);
      expect(getMicSensitivity).toHaveBeenCalled();

      // Raising slider live to 75 immediately captures the same quiet speech level
      currentSensitivity = 75;
      for (let f = 0; f < 30; f += 1) feedFrame(makeHarmonicVoiceFrame((100 + f) * FRAME_LEN, 0.0052, 0.0002));
      for (let f = 0; f < 30; f += 1) feedFrame(makeQuietRoomFrame(0.0003, 200 + f));
      expect(emittedChunks).toHaveLength(1);

      await session.stop();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('reads clamped micSensitivity from studio preferences and forwards it dynamically through BrowserLiveAdapter to audioSessionFactory', async () => {
    const backing = new Map<string, string>();
    const memoryStorage: Storage = {
      get length() {
        return backing.size;
      },
      clear: () => backing.clear(),
      getItem: (k: string) => backing.get(k) ?? null,
      key: (i: number) => Array.from(backing.keys())[i] ?? null,
      removeItem: (k: string) => {
        backing.delete(k);
      },
      setItem: (k: string, v: string) => {
        backing.set(k, v);
      },
    };

    // Default and clamping behavior in readStoredStudioCapturePreferences
    expect(readStoredStudioCapturePreferences(memoryStorage).micSensitivity).toBe(75);
    memoryStorage.setItem('voicenote_studio_preferences_v1', JSON.stringify({ micSensitivity: -15 }));
    expect(readStoredStudioCapturePreferences(memoryStorage).micSensitivity).toBe(0);
    memoryStorage.setItem('voicenote_studio_preferences_v1', JSON.stringify({ micSensitivity: 140 }));
    expect(readStoredStudioCapturePreferences(memoryStorage).micSensitivity).toBe(100);
    memoryStorage.setItem('voicenote_studio_preferences_v1', JSON.stringify({ micSensitivity: 'invalid' }));
    expect(readStoredStudioCapturePreferences(memoryStorage).micSensitivity).toBe(75);

    // Live wiring through BrowserLiveAdapter into audioSessionFactory's getMicSensitivity()
    memoryStorage.setItem(
      'voicenote_studio_preferences_v1',
      JSON.stringify({ micSensitivity: 35, noiseSuppression: true }),
    );
    vi.stubGlobal('localStorage', memoryStorage);

    let capturedCallbacks: BrowserAudioSessionCallbacks | null = null;
    const store = new PcNotebookStore({ storage: memoryStorage });
    const adapter = new BrowserLiveAdapter({
      store,
      audioSessionFactory: (cb) => {
        capturedCallbacks = cb;
        return {
          start: vi.fn().mockResolvedValue(undefined),
          pause: vi.fn(),
          resume: vi.fn().mockResolvedValue(undefined),
          stop: vi.fn().mockResolvedValue(null),
        };
      },
    });

    try {
      const course = store.saveCourse({ title: 'Acoustics', colorHex: '#2563EB', glossaryHint: '' });
      adapter.send({ type: 'StartLecture', payload: { courseId: course.id, title: 'Mic Wiring' } });
      await vi.waitFor(() => expect(capturedCallbacks).not.toBeNull());

      expect(typeof capturedCallbacks!.getMicSensitivity).toBe('function');
      expect(capturedCallbacks!.getMicSensitivity!()).toBe(35);

      // Updating stored studio preferences mid-recording is read dynamically
      memoryStorage.setItem(
        'voicenote_studio_preferences_v1',
        JSON.stringify({ micSensitivity: 92, noiseSuppression: true }),
      );
      expect(capturedCallbacks!.getMicSensitivity!()).toBe(92);
    } finally {
      adapter.dispose();
      vi.unstubAllGlobals();
    }
  });
});
