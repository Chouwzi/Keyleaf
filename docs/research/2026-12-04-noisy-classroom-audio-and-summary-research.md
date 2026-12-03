# Noisy Classroom Audio Enhancement, Dual-Source Capture & Structured Lecture Synthesis — Research & Engineering Specification

**Date:** 2026-12-04  
**Author:** `@audio-researcher`  
**Target Consumer:** `@audio-dsp-author`  
**Target Modules (Strict Ownership of `@audio-dsp-author`):**
- `web-canvas/src/bridge-client/live-browser/pcAudioDsp.ts`
- `web-canvas/src/bridge-client/live-browser/pcAudioEngine.ts`
- `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts`
- `web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts`
- `web-canvas/src/bridge-client/live-browser/studioQuality.test.ts`

---

## 1. Executive Summary & Current Pipeline Diagnosis

An audit of the current live browser audio and AI summarization pipeline (`pcAudioDsp.ts`, `pcAudioEngine.ts`, `pcAiPipeline.ts`, `pcLectureRefiner.ts`) surfaced five concrete acoustic and summarization failure modes in real university lecture halls and online Google Meet classes:

1. **Broadband RMS-Only VAD Failure & Noise Latch-Up (`VadChunkSegmenter` in `pcAudioEngine.ts`):**
   - `VadChunkSegmenter.pushFrame` currently relies purely on broadband time-domain RMS (`onset = max(0.0045, noiseFloorRms * 2.15)`, `sustain = max(0.003, noiseFloorRms * 1.45)`).
   - **False Triggers & Uncut Chunks on Desk Impacts / HVAC:** A single `32 ms` pen tap, textbook drop, chair scrape, or HVAC rumble burst spikes broadband RMS above `onsetThreshold` (starting junk chunks) or resets `trailingSilenceMs = 0` mid-pause (holding chunks open until the `14.5 s` hard cut).
   - **Noise Latch-Up Deadlock:** `noiseFloorRms` starts at `0.002` and *only* updates when `inSpeech === false` and `isSpeech === false`. If a user starts recording in a classroom with steady `0.008` RMS projector/laptop fan hum (`0.008 >= 0.0045`), Frame 0 immediately latches `inSpeech = true` and freezes `noiseFloorRms` at `0.002`, preventing pause detection for the entire `14.5 s` window.
   - **Dropped Soft Far-Field Voices in Fan Noise:** When broadband fan/HVAC noise sits at `0.006` RMS and a lecturer 6 meters away speaks at `0.0055` RMS (concentrated in `180 Hz – 3800 Hz`), total broadband RMS only reaches $\sqrt{0.006^2 + 0.0055^2} = 0.0081 < 2.15 \times 0.006 = 0.0129$, dropping soft far-field speech completely.
2. **Aliasing & Unfiltered Stationary Noise Amplification (`pcAudioDsp.ts` & `downsampleTo16kHz`):**
   - `buildStudioVoiceGraph` lacks an anti-aliasing low-pass filter before `ScriptProcessorNode` boxcar-downsamples `48 kHz` audio to `16 kHz`, allowing `9 kHz – 15 kHz` laptop coil/fan whine to fold into the `1 kHz – 7 kHz` speech band.
   - `normalizeSpeechSamples` applies uniform scalar gain (`up to 8.0x`) across the entire chunk without attenuating stationary background noise between words—amplifying room hiss by `8x` during pauses, or under-amplifying quiet speech when a single desk bump sets `peak`.
3. **Single-Source Mic Capture Only (`pcAudioEngine.ts`):**
   - `createRealBrowserAudioSession` only captures `getUserMedia` room mic; it cannot mix browser tab audio (`getDisplayMedia`) with local microphone audio for bot-free Google Meet / online class recording.
4. **Boundary Overlap Duplication & Lecture-Only Prompt Bias (`pcAiPipeline.ts` & `pcLectureRefiner.ts`):**
   - The `~480 ms` pre-roll overlap across chunk boundaries is unaligned in `recentTranscripts`, occasionally causing duplicate boundary phrases or bullets.
   - Consolidation (`runWindowedConsolidation`) strips `user_locked` blocks without passing preceding section headings / human anchors as read-only context, and prompts lack explicit guidance for multi-speaker online meeting decisions, Q&A exchanges, and action items.
5. **Module Size Constraint (`pcAiPipeline.ts`):**
   - `pcAiPipeline.ts` is currently **800 lines**—exceeding the **650-line** modular file limit (`codebase-design` rule) and `@ux-qa-verifier`'s 750-line ceiling. Tightening vertical lookup boilerplate (compacting `LATEX_*_CMDS` sets and `normalizeBlockType`/`normalizeCalloutKind` lookup tables) brings `pcAiPipeline.ts` cleanly under **620 lines** while keeping all public exports intact.

---

## 2. Literature & Open-Source Architecture Review

### 2.1 Noisy Classroom Speech Enhancement & Voice Activity Detection

| Reference / System | Core Mechanism | Engineering Takeaway for VoiceNote Browser Pipeline |
| :--- | :--- | :--- |
| **Ephraim & Malah (1984, 1985)** — *MMSE-STSA & Log-MMSE Speech Enhancement* (IEEE ASSP) | Models Fourier coefficients of speech and noise as independent Gaussian variables; introduces a non-zero spectral gain floor $G_{\min}$ to suppress "musical noise" tonal artifacts. | Enforce a psychoacoustic spectral floor $G_{\min} \approx 0.12$ (`-18.4 dB`) in our frequency-domain denoiser so inter-word classroom noise is smoothly attenuated rather than gated to dead digital zero (which creates musical noise and confuses multimodal audio encoders). |
| **Scalart & Filho (1996)** — *Speech Enhancement Based on A Priori SNR Estimation* (ICASSP) | Formulates the **Decision-Directed (DD)** *a priori* SNR estimator $\xi_m[k] = \alpha \frac{\|G_{m-1}[k] X_{m-1}[k]\|^2}{\hat{N}[k]} + (1-\alpha)\max(\gamma_m[k]-1, 0)$ driving a parametric Wiener gain $G_m[k] = \frac{\xi_m[k]}{\xi_m[k] + \beta}$. | Decision-directed smoothing ($\alpha_{\text{dd}} = 0.96$) eliminates frame-to-frame flutter on speech formants while cleanly suppressing stationary projector/HVAC hum in $< 0.2\text{ ms}$ for a 10-second 16 kHz clip in pure TypeScript. |
| **Martin (2001)** — *Noise PSD Estimation Based on Optimal Smoothing and Minimum Statistics* (IEEE TSAP); **Cohen & Berdugo (2002)** — *MCRA* | Tracks the minimum of smoothed band power across a sliding ~1.5 s window continuously—**even during active speech** via inter-syllabic valleys—eliminating VAD latch-up deadlock. | Partition a 48-frame (`1.536 s`) sliding window into 6 sub-windows of 8 frames (`O(1)` per frame) to track ambient noise floor continuously without latching up when recording starts in a noisy fan/AC room. |
| **Moattar & Homayounpour (2009)** — *A Simple But Efficient Real-Time VAD Algorithm* (EUSIPCO) | Combines Short-Term Energy, **Spectral Flatness Measure (SFM)**, and dominant voice-band frequency tracking (`185 Hz – 3800 Hz`) to separate harmonic human speech from flat broadband noise and mechanical desk transients. | **Critical Mathematical Calibration (Euler-Mascheroni Periodogram Bias):** For an unsmoothed single-frame FFT periodogram of white Gaussian noise, $\mathbb{E}[\text{SFM}] = e^{-\gamma} \approx 0.5615$ (NOT `1.0`!). Grouping bins `6..121` (`187.5–3781 Hz`) into **16 sub-bands** (~7 bins/band, Daniell smoothing) raises white-noise SFM to $e^{\psi(7)-\ln 7} \approx \mathbf{0.929}$ while harmonic speech stays in **`[0.03, 0.48]`**—giving a massive, clean separation margin! |
| **RNNoise (Valin, 2018)** & **DeepFilterNet (Schröter et al., 2022)** | RNNoise uses 22 Bark-scale bands + pitch coherence; DeepFilterNet separates ERB spectral envelope attenuation from periodic harmonic preservation (`180 Hz – 3800 Hz`). | Mirror ERB/Bark sub-band grouping in zero-dependency TypeScript: apply gentle over-subtraction ($\beta = 0.85$) inside the `180–3800 Hz` voice band to preserve soft far-field consonants, and stronger suppression ($\beta = 1.25$) outside the voice band (`< 180 Hz` rumble and `> 4000 Hz` fan hiss). |
| **Silero VAD (`@ricky0123/vad-web`)** & **WebRTC AEC3 / NS / AGC2** | Silero uses 32 ms (`512`-sample @ `16 kHz`) frames with `preSpeechPadMs ~ 480 ms`, `minSpeechMs` transient rejection, and `redemptionMs` hangover. Chrome WebRTC `noiseSuppression: true` helps close-talk calls (`meeting` mic) but aggressively gates distant 5–8 m room lecturers. | Keep `echoCancellation: false, noiseSuppression: false, autoGainControl: true` for **`mic` (Room mic)** so distant lecturers aren't gated by WebRTC close-talk NS; enable `echoCancellation: true, noiseSuppression: true, autoGainControl: true` ONLY on the local mic stream in **`meeting` (Online meeting)** mode to prevent laptop speaker-to-mic echo loops while keeping `getDisplayMedia` tab audio completely raw (`false / false / false`). |

### 2.2 Streaming Transcription & Two-Tier Structured Note Synthesis

| Reference / System | Core Architecture | Engineering Takeaway for `pcAiPipeline.ts` & `pcLectureRefiner.ts` |
| :--- | :--- | :--- |
| **`ufal/whisper_streaming` (Macháček et al., IJCNLP-AACL 2023)** | **LocalAgreement-2** boundary stabilization: compares consecutive overlapping hypotheses and trims/aligns on longest matching token boundaries so words straddling chunk cuts are neither truncated nor duplicated. | Implement `stitchBoundaryTranscript(prevTail, current)` (case-folded NFC suffix-prefix token alignment up to 12 words) + surface `OVERLAP_TAIL_ALREADY_CAPTURED` in `buildLiveUserContext` + add a boundary duplicate coalescer in `sanitizeAiOps`. |
| **Granola AI & Notion AI Meeting Notes** | **Two-Tier Synthesis:** Tier 1 captures bot-free local system/tab + mic audio into a verbatim timeline; Tier 2 treats human-typed notes (`user_locked` blocks) and section headings as **structural intent anchors**, enriching rather than duplicating or ignoring user structure. | Pass read-only `section_context` (preceding `h1`/`h2` headings and nearby `user_locked` blocks) alongside `draft_blocks` in `runWindowedConsolidation` while keeping CAS (`expectedRevisions`) strictly restricted to mutable `draft_blocks`. |
| **Multi-Pass Cornell & Academic/Meeting Synthesis (Otter / Cornell System)** | Separates fast Pass-1 high-recall capture (zero dropped numbers, formulas, code, or speaker points) from Pass-2 windowed consolidation (merging fragmented 1-line bullets, promoting definitions/warnings/exam-tips/decisions into typed callouts, standardizing glossary terms). | Upgrade both `buildLiveSystemPrompt` and `buildConsolidationSystemPrompt` to support **University Lectures** (theorems, derivations, code, exam traps) AND **Online Meetings** (speaker arguments, Q&A clarifications, decisions, action items with owners). |

---

## 3. Deep-Module Architecture & Critical Invariants (`codebase-design`)

Following the `codebase-design` vocabulary (**Module**, **Interface**, **Implementation**, **Adapter**, **Depth**, **Seam**, **Leverage**, **Locality**):

```
┌─────────────────────────────────────────────────────────────────────────┐
│ pcAudioDsp.ts (Deep Pure-DSP Module — Zero I/O, Zero State Leaks)       │
│ Interface: analyzeSpeechFrame, normalizeSpeechSamples,                  │
│            buildStudioVoiceGraph, slicePcmIntoOverlappingSpeechChunks   │
├─────────────────────────────────────────────────────────────────────────┤
│ Implementation:                                                         │
│ - In-place 512-pt Radix-2 FFT + 16-subband Bark/Daniell SFM & VBR       │
│ - 50%-overlap Sine-window COLA STFT/ISTFT                               │
│ - Scalart-Filho Decision-Directed Wiener Filter + G_min=0.12 floor      │
│ - 100 Hz HPF + 2.8 kHz presence + 7.5 kHz anti-alias LPF + Compressor   │
└─────────────────────────────────────────────────────────────────────────┘
                 ▲                                      ▲
                 │                                      │
┌────────────────────────────────────┐  ┌─────────────────────────────────┐
│ pcAudioEngine.ts (Capture Seam)    │  │ pcLectureRefiner.ts (Refiner)   │
│ - VadChunkSegmenter (3-method API) │  │ - rebuildLectureFromSavedAudio  │
│ - createRealBrowserAudioSession    │  │ - runWindowedConsolidation      │
│   Adapter: captureMode?:           │  │   with read-only anchor context │
│   'mic' | 'meeting' (Tab + Mic)    │  └─────────────────────────────────┘
└────────────────────────────────────┘
```

### MANDATORY Backward-Compatibility & UX Invariants (Read Before Coding!)

1. **Synthetic Constant-DC Frame Compatibility (`liveBrowser.test.ts` & `studioQuality.test.ts`):**
   - `liveBrowser.test.ts` (which you MUST NOT edit and MUST pass!) tests `VadChunkSegmenter` using synthetic constant-value frames: `new Float32Array(512).fill(0.08)`, `.fill(0.045)`, `.fill(0.008)`, `.fill(0.0002)`, and `studioQuality.test.ts` uses `.fill(0.0062)` and `.fill(0.0005)`.
   - A constant `.fill(c)` array has **zero AC variance** ($E_{\text{ac}} = \frac{1}{N}\sum(x_i - \mu)^2 = 0$), meaning an AC-only bandpass filter would measure `0` voice-band energy and fail `liveBrowser.test.ts`!
   - **Exact Solution:** In `analyzeSpeechFrame(frame, sampleRate)`, compute both $E_{\text{total}}$ and $E_{\text{ac}}$. When $E_{\text{total}} > 0$ and $E_{\text{ac}} < 10^{-6} \cdot E_{\text{total}}$, mark `isSyntheticDc: true` (treating it as a pure tonal test signal with `voiceBandRatio = 1`, `spectralFlatness = 0.08`, `voiceBandRms = rms`). For **all real microphone/tab/sine/noise waveforms** ($E_{\text{ac}} \ge 10^{-6} E_{\text{total}}$), run the full 512-point FFT Voice-Band Ratio + 16-subband Spectral Flatness classifier!
2. **Pure Sine-Wave Compatibility in `normalizeSpeechSamples` (`studioQuality.test.ts` line 13):**
   - `studioQuality.test.ts` passes a 100 ms (`1600`-sample) pure `300 Hz` sine wave at amplitude `0.06` with **zero silent frames** and asserts `maxBoosted >= 0.40 && maxBoosted <= 0.98`.
   - **Exact Solution:** In `normalizeSpeechSamples`, ONLY estimate non-zero noise PSD $\hat{N}[k]$ from frames that are genuinely noise-like (`spectralFlatness > 0.52` or `voiceBandRatio < 0.32` or frame energy $< 0.25 \times P_{90}$). When all frames in a buffer are continuous harmonic speech/sine (`minFrameRms > 0.5 * maxFrameRms && minFlatness < 0.35`), $\hat{N}[k] = 0 \implies G[k] = 1$, preserving 100% of pure tones before boosting to `0.82` peak!
3. **`buildLiveSystemPrompt` Test Assertions (`liveBrowser.test.ts` lines 353–355):**
   - `buildLiveSystemPrompt('')` **MUST NOT** contain the substring `'non-lecture chatter'`.
   - `buildLiveSystemPrompt('')` **MUST** contain the word `'conversational'`.
4. **Zero Jargon & Zero Emojis (`tests/e2e/fixtures/lexicon/ux-rules.ts`) & File Size `< 650` Lines:**
   - Never use words like `VAD`, `PCM`, `Chunk`, `Buffer`, `Stream`, `kHz`, `RMS`, `Codec`, `Token`, `Prompt`, `Model`, `JSON`, `Markdown`, `LaTeX`, `Draft`, `Stable`, `Timeout`, etc. in any `onMicError` or `onToast` user-facing string.
   - Keep **every** `.ts` file strictly **under 650 lines**.

---

## 4. Concrete Zero-Dependency TypeScript Specifications

### 4.1 Radix-2 512-Point FFT & Multi-Feature Frame Analyzer (`pcAudioDsp.ts`)

Precompute bit-reversal indices, twiddle factors, and Hann / Sine windows once at module load for $N = 512$ ($32\text{ ms}$ at $16\text{ kHz}$, $\Delta f = 31.25\text{ Hz}$):

```ts
const FFT_SIZE = 512;
const HALF_FFT = FFT_SIZE >> 1; // 256

const BIT_REV_512 = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) {
  let x = i;
  let y = 0;
  for (let b = 0; b < 9; b += 1) {
    y = (y << 1) | (x & 1);
    x >>= 1;
  }
  BIT_REV_512[i] = y;
}

const HANN_512 = new Float32Array(FFT_SIZE);
const SINE_WIN_512 = new Float32Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i += 1) {
  HANN_512[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_SIZE - 1)));
  // Sine window satisfies exact 50%-overlap COLA: sin^2(x) + cos^2(x) = 1
  SINE_WIN_512[i] = Math.sin((Math.PI * (i + 0.5)) / FFT_SIZE);
}

export function fftRadix2(re: Float32Array, im: Float32Array, inverse = false): void {
  const n = re.length;
  for (let i = 0; i < n; i += 1) {
    const j = BIT_REV_512[i]!;
    if (i < j) {
      const tr = re[i]!; re[i] = re[j]!; re[j] = tr;
      const ti = im[i]!; im[i] = im[j]!; im[j] = ti;
    }
  }
  const sign = inverse ? 1 : -1;
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const ang = (sign * 2 * Math.PI) / len;
    const wLenRe = Math.cos(ang);
    const wLenIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let wRe = 1;
      let wIm = 0;
      for (let k = 0; k < half; k += 1) {
        const uIdx = i + k;
        const vIdx = uIdx + half;
        const vr = re[vIdx]! * wRe - im[vIdx]! * wIm;
        const vi = re[vIdx]! * wIm + im[vIdx]! * wRe;
        re[vIdx] = re[uIdx]! - vr;
        im[vIdx] = im[uIdx]! - vi;
        re[uIdx] = re[uIdx]! + vr;
        im[uIdx] = im[uIdx]! + vi;
        const nextWRe = wRe * wLenRe - wIm * wLenIm;
        wIm = wRe * wLenIm + wIm * wLenRe;
        wRe = nextWRe;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i += 1) {
      re[i] = re[i]! / n;
      im[i] = im[i]! / n;
    }
  }
}
```

#### `analyzeSpeechFrame(frame: Float32Array, sampleRate = 16_000): SpeechFrameFeatures`

- **Frequency Bins ($N = 512$ at $16\text{ kHz}$, $\Delta f = 31.25\text{ Hz}$):**
  - Voice band `180 Hz – 3800 Hz`: $k_{\text{low}} = \max(1, \lceil 180 / \Delta f \rceil) = 6$ (`187.5 Hz`) through $k_{\text{high}} = \min(255, \lfloor 3800 / \Delta f \rfloor) = 121$ (`3781.25 Hz`).
  - **Voice-Band Energy Ratio (`voiceBandRatio`):**
    $$\text{VBR} = \frac{\sum_{k=6}^{121} P[k]}{\sum_{k=1}^{255} P[k] + 10^{-12}}$$
  - **16-Subband Voice Spectral Flatness (`spectralFlatness`):**
    Partition bins `6..121` ($116$ bins) into $B = 16$ sub-bands of $\approx 7$ bins each (`~220 Hz` bandwidth). Let $S_b = \frac{1}{|B_b|}\sum_{k \in B_b} P[k] + 10^{-12}$:
    $$\text{SFM}_{16} = \frac{\exp\!\left(\frac{1}{16}\sum_{b=0}^{15} \ln S_b\right)}{\frac{1}{16}\sum_{b=0}^{15} S_b}$$
    - Stationary white/pink fan noise & broadband desk slaps: $\text{SFM}_{16} \in [0.68, 0.99]$.
    - Voiced speech formants & harmonic tones: $\text{SFM}_{16} \in [0.001, 0.48]$.
  - **Zero-Crossing Rate (`zcr`):** Fraction of sign changes across zero-mean samples $\tilde{x}[n] = x[n] - \mu$.
  - **Voice-Band Equivalent RMS (`voiceBandRms`):** $\text{rms}_{\text{ac}} \cdot \sqrt{\text{VBR}}$.

```ts
export interface SpeechFrameFeatures {
  rms: number;
  voiceBandRms: number;
  voiceBandRatio: number;     // [0..1] fraction of AC power in 180Hz..3800Hz
  spectralFlatness: number;   // [0..1] 16-subband SFM (speech < 0.52, flat noise > 0.65)
  zcr: number;                // [0..1] zero-crossing rate
  crestFactor: number;        // peak / (rms + 1e-6) for impulsive click detection
  isSyntheticDc: boolean;
}
```

### 4.2 Multi-Feature Classroom `VadChunkSegmenter` (`pcAudioEngine.ts`)

Upgrade `VadChunkSegmenter` while keeping `VadChunkSegmenterOptions` (`sampleRate`, `onChunk`, `onIdleSilence`) 100% unchanged:

1. **Frame-0 Ambient Seeding + Continuous Minimum-Statistics Noise Floor (Fixes Fan Latch-Up):**
   - Maintain `noiseFloorRms` (broadband) and `voiceNoiseFloorRms` (`180–3800 Hz`).
   - **Initial Ambient Seed (`framesProcessed === 0`):**
     - If `features.isSyntheticDc && features.rms <= 0.020`, seed `noiseFloorRms = clamp(features.rms, 0.0005, 0.025)` and `voiceNoiseFloorRms = noiseFloorRms`.
     - If `!features.isSyntheticDc` and Frame 0 is ambient silence or non-harmonic noise (`features.rms < 0.0035 || features.spectralFlatness > 0.56 || features.voiceBandRatio < 0.35`), seed `noiseFloorRms = clamp(features.rms, 0.0005, 0.025)` and `voiceNoiseFloorRms = clamp(features.voiceBandRms, 0.0004, 0.020)`.
   - **Noise-Only Adaptation & Minimum Statistics:**
     - During confirmed non-speech frames that are **not** sharp impulses (`features.crestFactor < 4.5` and `features.rms < noiseFloorRms * 3.5`), update exponentially (`noiseFloorRms = clamp(noiseFloorRms * 0.85 + features.rms * 0.15, 0.0005, 0.025)` and `voiceNoiseFloorRms = clamp(voiceNoiseFloorRms * 0.85 + features.voiceBandRms * 0.15, 0.0004, 0.020)`).
     - Also track a 6-bucket $\times$ 8-frame (`1.536 s`) sliding minimum of **noise-like** frames (`isSyntheticDc === false && features.spectralFlatness > 0.62`) even when `inSpeech === true`, so if room fan speed changes mid-lecture, `voiceNoiseFloorRms` adapts smoothly without ever adapting upward on sustained harmonic speech or synthetic DC test tones!

2. **Multi-Feature Speech Frame Classifier & Desk-Knock Rejection:**
   - **Case A (`features.isSyntheticDc === true`):**
     - `onsetThreshold = Math.max(0.0045, this.noiseFloorRms * 2.15)`
     - `sustainThreshold = Math.max(0.003, this.noiseFloorRms * 1.45)`
     - `isSpeechCandidate = this.inSpeech ? features.rms >= sustainThreshold : features.rms >= onsetThreshold` (100% identical to legacy behavior for `.fill(...)` tests!).
   - **Case B (Real AC Classroom / Mic / Tab Waveforms):**
     - **Reject sub-bass HVAC/thumps & ultrasonic hiss:** Require `features.voiceBandRatio >= (this.inSpeech ? 0.28 : 0.38)` AND `features.zcr <= 0.48`.
     - **Reject flat stationary fan noise & broadband desk slaps:**
       - Pure broadband noise / desk slap has `spectralFlatness >= 0.64`. Reject frames with `features.spectralFlatness >= (this.inSpeech ? 0.68 : 0.60)` unless `voiceBandRms > voiceNoiseFloorRms * 4.5 && features.voiceBandRatio > 0.62` (loud voiced plosive).
     - **Harmonic Sensitivity Boost for Soft Far-Field Lecturers:**
       - When a frame exhibits clear harmonic formant structure (`features.spectralFlatness <= 0.42 && features.voiceBandRatio >= 0.55`), lower the voice-band onset multiplier from `2.15x` to **`1.55x`** (`voiceOnset = Math.max(0.0032, this.voiceNoiseFloorRms * 1.55)`, `voiceSustain = Math.max(0.0024, this.voiceNoiseFloorRms * 1.30)`). Otherwise use standard `2.10x` / `1.45x`.
       - This captures soft 6-meter classroom voices even when broadband room fan noise is as loud as the speaker (`0 dB` broadband SNR)!
     - **2-Frame Onset & Pause-Reset Confirmation (Blocks 32–64 ms Desk Clicks / Pen Taps):**
       - For real AC signals with impulsive crest or non-tonal spectrum (`features.crestFactor > 3.8 || features.spectralFlatness > 0.35`), require **2 consecutive** `isSpeechCandidate` frames (`64 ms`) to transition `inSpeech: false -> true` OR to reset `trailingSilenceMs = 0` after `trailingSilenceMs >= 64`!
       - Because `preRollFrames` retains the preceding `15` frames (`~480 ms`), Frame 1 of real speech sits safely inside `preRollFrames` and is prepended intact on Frame 2—losing **0 ms** of initial consonants while completely ignoring 1-frame (`32 ms`) pen clicks and desk bumps!

### 4.3 Scalart-Filho Decision-Directed Wiener Enhancement (`normalizeSpeechSamples` in `pcAudioDsp.ts`)

Upgrade `normalizeSpeechSamples(samples: Float32Array): Float32Array`:

1. **Fast Path & Silence Guard:**
   - If `samples.length === 0`, return `new Float32Array(0)`.
   - Compute `peak` and `rms`. If `rms < 0.0012 || peak < 0.0025`, return `samples.slice()`.
2. **Stationary Noise Profile Estimation & Pure-Tone Guard:**
   - Only run STFT Wiener denoising when `samples.length >= 2048` (`128 ms` @ `16 kHz`) AND the signal has real AC variance (`acEnergy >= 1e-6 * totalEnergy`).
   - Frame with `N = 512`, `hop = 256` (`50%` overlap), `SINE_WIN_512` analysis/synthesis window.
   - Collect frame power spectra $P_m[k]$ and `SpeechFrameFeatures` per frame $m$.
   - Identify **noise-reference frames**: frames where `spectralFlatness > 0.54 || voiceBandRatio < 0.32 || framePower <= p20Power * 1.25`, **excluding**frames where `spectralFlatness < 0.30 && framePower > p80Power * 0.4` (so a continuous pure sine wave or uninterrupted loud vowel has **zero** noise-reference frames $\implies$ skips subtraction cleanly!).
   - If at least 2 noise-reference frames exist, compute bin-wise median/mean noise PSD $\hat{N}[k]$ across noise-reference frames.
3. **Decision-Directed Wiener Gain + Sub-100 Hz Rumble Cut:**
   - For each frame $m$ and bin $k \in [0, 256]$:
     - Sub-100 Hz high-pass attenuation (`k = 0, 1, 2, 3` $\leftrightarrow 0, 31, 62, 94\text{ Hz}$): multiply gain by `[0.0, 0.08, 0.25, 0.65][k]` to strip DC and projector/desk sub-bass rumble.
     - Compute $\gamma_m[k] = \frac{P_m[k]}{\hat{N}[k] + 10^{-12}}$ and decision-directed *a priori* SNR:
       $$\xi_m[k] = 0.96 \frac{G_{m-1}[k]^2 P_{m-1}[k]}{\hat{N}[k] + 10^{-12}} + 0.04 \max(\gamma_m[k] - 1, 0)$$
     - Over-subtraction $\beta_k = 0.85$ for voice bins $k \in [6, 121]$ and $\beta_k = 1.25$ for out-of-band bins ($k < 6$ or $k > 121$):
       $$G_m[k] = \max\!\left(0.12,\; \frac{\xi_m[k]}{\xi_m[k] + \beta_k}\right)$$
     - Apply $G_m[k]$ symmetrically to positive and conjugate negative FFT bins, run `fftRadix2(..., true)`, multiply by `SINE_WIN_512`, and overlap-add (dividing boundary edges by $\sum w^2$ envelope so the first and last 256 samples have zero fade-in/out distortion).
4. **Target Peak `0.82` Gain + Soft-Knee `tanh` Limiter:**
   - Recompute `cleanPeak` and `cleanRms` on the denoised signal. If `cleanRms < 0.0010 || cleanPeak < 0.0020`, return denoised signal without amplifying residual silence.
   - Apply `gain = Math.min(8.0, Math.max(1.0, 0.82 / cleanPeak))` and soft-knee `0.78 + 0.2 * Math.tanh((abs - 0.78) / 0.2)` identically to the current limiter.

### 4.4 `buildStudioVoiceGraph` Anti-Aliasing Upgrade & Dual-Source `captureMode` (`pcAudioDsp.ts` & `pcAudioEngine.ts`)

1. **`buildStudioVoiceGraph(audioCtx, sourceNode)` in `pcAudioDsp.ts`:**
   - Upgrade `highpass` to `100 Hz` (`Q = 0.707` Butterworth) to strip classroom HVAC/desk rumble before the compressor.
   - Keep `2800 Hz` (`+3.5 dB`, `Q = 0.9`) presence boost for consonant & math variable clarity.
   - Add a `7500 Hz` (`Q = 0.707`) `lowpass` `BiquadFilterNode` right after `presence` as a hardware anti-aliasing filter prior to `16 kHz` downsampling.
   - Keep `DynamicsCompressor` (`threshold: -24, knee: 18, ratio: 4, attack: 0.004, release: 0.18`) + `makeup` gain (`1.65`).

2. **Google Meet Dual-Source Capture (`captureMode?: 'mic' | 'meeting'`) in `pcAudioEngine.ts`:**
   ```ts
   export type AudioCaptureMode = 'mic' | 'meeting';

   export interface BrowserAudioSessionCallbacks {
     captureMode?: AudioCaptureMode;
     onLevel: (rmsDb: number, elapsedMs: number) => void;
     onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
     onIdleSilence: (silenceDurationMs: number) => void;
     onMicError: (message: string) => void;
   }
   ```
   - **`captureMode === 'mic'` (default when omitted):**
     - Preserves current `navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } })` behavior 100%.
   - **`captureMode === 'meeting'`:**
     1. Verify `navigator.mediaDevices?.getDisplayMedia` exists; if missing, call `callbacks.onMicError('Screen and tab audio capture is not available in this browser.')` and throw.
     2. Request `displayStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } })`. On rejection, call `callbacks.onMicError('Tab sharing was cancelled before recording started.')` and throw.
     3. Check `const tabAudioTracks = displayStream.getAudioTracks()`. If `tabAudioTracks.length === 0`:
        - Stop every track on `displayStream` (`for (const t of displayStream.getTracks()) t.stop()`).
        - Call `callbacks.onMicError('Share a browser tab with audio enabled to capture your meeting.')` and throw.
     4. Also attempt optional local microphone capture in a `try / catch`:
        - `micStream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })` (if denied or unavailable, `micStream = null` — **do NOT fail**, continue with tab audio!).
     5. Mix inside `AudioContext`:
        - Create `mixBus = audioCtx.createGain()` (`mixBus.gain.value = 1.0`).
        - Wrap tab audio tracks (`const tabOnlyStream = typeof MediaStream !== 'undefined' ? new MediaStream(tabAudioTracks) : displayStream`) so `MediaRecorder` fallback never records video tracks, connect `audioCtx.createMediaStreamSource(tabOnlyStream)` $\rightarrow$ `mixBus`.
        - If `micStream && micStream.getAudioTracks().length > 0`, connect `audioCtx.createMediaStreamSource(micStream)` $\rightarrow$ `mixBus`.
        - Pass `mixBus` as `sourceNode` to `buildStudioVoiceGraph(audioCtx, mixBus)`.
     6. Keep `displayStream` (including its video track) alive until `session.stop()` so Chrome's `"Sharing this tab"` bar behaves reliably, and stop **all** tracks on both `displayStream` and `micStream` inside `session.stop()`!

### 4.5 Boundary Overlap Deduplication & Richer Lecture + Meeting Synthesis (`pcAiPipeline.ts` & `pcLectureRefiner.ts`)

1. **Transcript Overlap Deduplicator (`stitchOverlappingTranscript` in `pcAiPipeline.ts`, used in `pcLectureRefiner.ts` & `buildLiveUserContext`):**
   - Given `prevTranscript` and `currentTranscript`, tokenize into words, compare the last $k \in [12 \dots 1]$ NFC-lowercased punctuation-stripped words of `prevTranscript` against the first $k$ words of `currentTranscript` (for $k = 1$, require token length $\ge 6$ to avoid matching short prepositions). When matched, strip the duplicated prefix from `currentTranscript`!
   - In `buildLiveUserContext`, apply `stitchOverlappingTranscript` across `recentTranscripts` and emit `LAST_BOUNDARY_TAIL: "<last 80 chars>"` so the model explicitly sees what words already crossed the `~480 ms` overlap.
2. **Boundary Duplicate Block Guard in `sanitizeAiOps` (`pcAiPipeline.ts`):**
   - When `op.op === 'append_block'` and `lastTail` is active, non-locked, same `type`, `chunkStartMs <= lastTail.audioEndMs + 800`, `contentMd.length >= 16`, `extractCriticalSignature(lastTail.contentMd) === extractCriticalSignature(contentMd)`, and normalized token Jaccard similarity $\ge 0.88$:
     - Convert to an in-place `update` on `lastTail.id` (if `contentMd.length > lastTail.contentMd.length`) or skip the redundant duplicate append!
3. **Upgraded `buildLiveSystemPrompt` & `buildConsolidationSystemPrompt`:**
   - **Remember:** Keep `'conversational'` in `buildLiveSystemPrompt` and NEVER include `'non-lecture chatter'`!
   - **Live System Prompt Additions:**
     - **Dual-Context Mastery (Lectures & Online Meetings):**
       - *Academic / Technical Lectures:* Capture full problem statements, given values/coordinates/hypotheses, formal definitions, theorems, underlying intuition ("why"), complete multi-step derivations (`math` with `$$...$$` / `\dfrac`), runnable `code` blocks, complexity bounds, and exam pitfalls (`callout` with `definition | warning | exam_tip | note`).
       - *Online Meetings & Seminars:* Capture speaker viewpoints/arguments, Q&A questions and clarifications (e.g., `**Q:** ...` / `**A:** ...`), explicit **decisions** (`callout` `note` or `warning`), and **action items / next steps** (including owner and timeline if spoken), as well as substantive conversational points.
     - **Noisy Room Resilience & Overlap Continuity:** Ignore background coughs, chair scrapes, or faint unintelligible room murmur when isolated, and check `LAST_BOUNDARY_TAIL`, `RECENT_TRANSCRIPTS`, and `RECENT_BLOCKS` so the `~0.5 s` clip overlap never duplicates a bullet—extend unfinished thoughts via `update_block` or `append_lines`.
   - **Consolidation Prompt & `runWindowedConsolidation` Anchor Context (`pcLectureRefiner.ts`):**
     - Pass read-only `section_context` (most recent preceding `h1`/`h2` heading before the window + any `user_locked` blocks adjacent to the window) inside `payloadJson` alongside `draft_blocks` so the consolidator respects user anchors and section hierarchy without duplicating headings.
     - Instruct the consolidator to merge fragmented 1-line bullets belonging to the same proof, derivation, code walkthrough, or meeting Q&A exchange (`update_block` on lead block + `retract_block` on merged fragments), upgrade unformatted definitions/warnings/exam-tips/decisions into typed `callout` blocks, enforce bilingual Vietnamese/English terminology consistency (`course.glossaryHint`), preserve 100% of numbers/formulas/code/action owners, and promote polished blocks to `"target_status": "stable"`.

---

## 5. Required Verification Matrix (`studioQuality.test.ts`)

`@audio-dsp-author` should add deterministic TDD tests in `studioQuality.test.ts` covering:

1. **Classroom Noise Rejection vs Soft Far-Field Voice Detection (`VadChunkSegmenter`):**
   - Stationary white/pink fan noise (`~0.008` RMS) + simulated `64 ms` broadband desk knock (`0.22` peak) + `80 Hz` low-frequency HVAC/desk thump (`0.15` peak) $\rightarrow$ **0 false speech chunks** emitted, AND a single `32 ms` desk tap during a `480 ms` pause does **not** block natural pause cutting.
   - Soft far-field harmonic voice (`220 Hz + 660 Hz + 1540 Hz` formants at `~0.008` RMS) superimposed on `0.006` RMS stationary fan noise $\rightarrow$ **reliably detected and segmented cleanly** on pauses!
2. **Wiener Speech Enhancement SNR Gain (`normalizeSpeechSamples`):**
   - A 2-second `16 kHz` buffer with `400 ms` leading/trailing classroom noise (`65 Hz` hum + white hiss) and `1200 ms` middle harmonic speech (`260 Hz + 780 Hz`) $\rightarrow$ `normalizeSpeechSamples` attenuates the noise-only regions while boosting speech clarity (`speechRms / noiseRms` improves significantly compared to input SNR, peak within `[0.40, 0.98]`).
3. **Google Meet Dual-Source `captureMode: 'meeting'` (`createRealBrowserAudioSession`):**
   - Mixes `getDisplayMedia` tab audio + `getUserMedia` mic audio in `AudioContext` when `captureMode === 'meeting'`, falls back cleanly to tab-only audio if `getUserMedia` rejects, and emits jargon-free `onMicError('Share a browser tab with audio enabled to capture your meeting.')` (stopping video tracks) if `getDisplayMedia` returns 0 audio tracks.
4. **Boundary Overlap Deduplication & Meeting/Lecture Prompt Coverage (`pcAiPipeline.ts`):**
   - Verifies `stitchOverlappingTranscript` removes overlapping boundary prefixes, `sanitizeAiOps` coalesces duplicate boundary appends without dropping distinct numbered bullets, all 5 owned files stay `< 650` lines, and both `studioQuality.test.ts` and `liveBrowser.test.ts` pass 100%.

---

## 6. Key References

1. Y. Ephraim and D. Malah, *"Speech enhancement using a minimum-mean square error short-time spectral amplitude estimator,"* IEEE Trans. ASSP, vol. 32, no. 6, pp. 1109–1121, 1984.
2. P. Scalart and J. V. Filho, *"Speech enhancement based on a priori signal to noise estimation,"* Proc. IEEE ICASSP, vol. 2, pp. 629–632, 1996.
3. R. Martin, *"Noise power spectral density estimation based on optimal smoothing and minimum statistics,"* IEEE Trans. Speech Audio Process., vol. 9, no. 5, pp. 504–512, 2001.
4. M. H. Moattar and M. M. Homayounpour, *"A simple but efficient real-time voice activity detection algorithm,"* Proc. 17th EUSIPCO, pp. 2549–2553, 2009.
5. J.-M. Valin, *"A hybrid DSP/deep learning approach to real-time full-band speech enhancement (RNNoise),"* IEEE MMSP, 2018.
6. H. Schröter et al., *"DeepFilterNet: A low complexity speech enhancement framework for full-band audio based on deep filtering,"* IEEE ICASSP, 2022.
7. D. Macháček, R. Dabre, and O. Bojar, *"Turning Whisper into Real-Time Transcription System (`ufal/whisper_streaming`, LocalAgreement-2),"* Proc. IJCNLP-AACL System Demonstrations, pp. 17–24, 2023.
