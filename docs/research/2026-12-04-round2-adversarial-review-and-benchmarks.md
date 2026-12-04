# Round 2: Adversarial Scientific Peer Review, Cross-Module Failure-Mode Audit & Binding Engineering Contracts

**Date:** 2026-12-04  
**Author / Referee:** `@research-critic` (Adversarial Scientific Peer Reviewer & Architecture Referee)  
**Specs Cross-Examined:**
1. `docs/research/2026-12-04-round2-acoustic-papers-and-worklet-spec.md` (`@dsp-paper-scholar`)
2. `docs/research/2026-12-04-round2-streaming-nlp-and-coverage-spec.md` (`@nlp-stream-scholar`)

**Binding Consumers:**
- `@dsp-worklet-eng` — owns ONLY `pcAudioWorklet.ts` [NEW], `pcAudioDsp.ts`, `pcAudioEngine.ts`, `studioQuality.test.ts`
- `@stream-summary-eng` — owns ONLY `vite.config.ts`, `pcAiClient.ts`, `pcAiPipeline.ts`, `pcCoverageLedger.ts` [NEW], `pcLectureRefiner.ts`, `browserLiveAdapter.ts`, `liveStreamCoverage.test.ts` [NEW]
- `@release-verifier` — independent verification, post-implementation live `:8045` + OM-LSA benchmark append (§7.2), Playwright E2E, Android `:app:assembleDebug`, and Gitflow `v1.5.0`

---

## 1. Executive Verdict & Cross-Examination Summary

Both Round-2 specifications demonstrate high scientific rigor, grounded source inspection (`rnnoise`, `nara_wpe`, `DeepFilterNet`, `vad`, `whisper_streaming`, `WhisperLive`, `RealtimeSTT`), and live workstation benchmarking. However, adversarial mathematical simulation, data-flow tracing (`systematic-debugging`), and line-by-line cross-checking against existing Vitest (`liveBrowser.test.ts`, `studioQuality.test.ts`) and Playwright (`contract.spec.ts`, `pc-live-mode.spec.ts`) suites uncovered **9 real-world failure modes and regression traps** across the two specs.

Every finding below is **binding** and supersedes any conflicting detail in the individual scholar specs.

| ID | Domain | Defect / Regression Trap Caught in Peer Review | Binding Resolution |
| :--- | :--- | :--- | :--- |
| **C-DSP-1** | OM-LSA / IMCRA Long-Chunk Drift | `@dsp-paper-scholar` §4.3 seeds `minS[k] = 1.35 * meanQuietPower` and updates `minS[k] = min(1.004 * minS[k], smoothS[k])` unbounded. Over an `11.2 s` (`700`-hop) continuous lecture clause, $1.004^{700} = 16.35\times$ (`+12.1 dB`), inflating $B_{\min} S_{\min}$ to $36.6\times$ true noise and collapsing soft far-field fricative SPP from `0.114` to `0.030`. | Compute unbiased `baseNoisePsd[k]` (`1.0x` quiet-frame mean), seed `minS[k] = 0.65 * baseNoisePsd[k]`, slow drift to `1.0012` per hop **upper-bounded by `1.55 * baseNoisePsd[k]`**, cap `noisePsd[k] <= 2.4 * baseNoisePsd[k]`, and raise `G_MIN_SIBILANT = 0.12` across `2500–6500 Hz`. |
| **C-DSP-2** | Stack Overflow & Pure-Tone Bypass | `@dsp-paper-scholar` prototype used `Math.min(...Array.from(frameFlatness...))` (throws `RangeError: Maximum call stack size exceeded` on long offline `rebuildLectureFromSavedAudio` buffers) and must strictly bypass OM-LSA/IMCRA when `!hasNoiseReference`. | Compute `minFlat` via a `for` loop (zero spread calls). When `!hasNoiseReference`, force `gain = 1.0` across all `rumbleCutoffBin < k < hissCutoffBin` bins so pure `300 Hz`/`240 Hz` sine tests (`studioQuality.test.ts` L24, L67) pass with 0% attenuation. |
| **C-DSP-3** | Endpointing Test Invariants | Any unconditional/hard cut at `2.4–2.8 s` on Chunk 1 would break `liveBrowser.test.ts` L68 (`5.12 s` unbroken speech expects `0` chunks), L454 (`3.52 s`), and `studioQuality.test.ts` L428 (`4.16 s`). Also `studioQuality.test.ts` L59 asserts `overlapMs <= 650`. | Horizon 1 (`fastHorizonArmed`) cuts **strictly on a natural breath pause** (`chunkDurationMs >= 2400 && voicedSpeechMs >= 900 && trailingSilenceMs >= 320`). Hard cut stays at `12,500 ms`; `maxPreRollFrames = 20` (`640 ms <= 650 ms`). |
| **C-WRK-1** | Async Worklet `flush()` Tail Race | In `@dsp-paper-scholar` §6.1, `flush()` posts `{ type: 'flush' }` over async `MessagePort`. Calling `segmenter.flushRemaining()` synchronously in `session.stop()` runs *before* the worklet's final `<512`-sample remainder arrives on the main thread. | `AudioCaptureHandle.flush()` MUST return `Promise<void>`: worklet posts `{ type: 'frame', samples }` (if `fill > 0`) followed by `{ type: 'flushed' }`; main thread awaits `{ type: 'flushed' }` with a `35 ms` safety timeout before calling `segmenter.flushRemaining()`. |
| **C-WRK-2** | Duplicate Worklet Registration & Pull Clock | Calling `addModule` twice on the same `AudioContext` throws `NotSupportedError`; disconnecting `AudioWorkletNode` from `destination` stops Chromium's pull graph. | Guard `addModule` with `const registeredContexts = new WeakSet<BaseAudioContext>()` + `URL.revokeObjectURL` in `finally`, and always wire `voiceGraph.outputNode -> captureNode -> muteGain (0) -> audioCtx.destination`. |
| **C-WRK-3** | `SpeechRecognition` `tsc` & Webdriver Safety | Standard TypeScript DOM lib types `SpeechRecognition.start()` with `0` args (`TS2554` on `start(sharedTrack)`); running live OS/cloud `SpeechRecognition` inside Playwright (`navigator.webdriver === true`) risks non-deterministic external network/mic activity in `T5-05`/`T5-07`. | Define a local `SpeechRecognitionLike` interface with `start(track?: MediaStreamTrack): void`; auto-noop when `navigator.webdriver === true` unless `(globalThis as { __enableSpeechPreviewInWebdriver?: boolean }).__enableSpeechPreviewInWebdriver` is set; never call `onMicError` on any speech-preview error. |
| **C-SSE-1** | Proxy `try/catch` Double-Fetch Hazard | In `pcAiClient.ts` L91–109, wrapping SSE stream consumption or HTTP status checks inside the `/__ai_proxy` availability `try/catch` would swallow mid-stream or `4xx/5xx` errors and trigger a duplicate CORS-failing direct `fetch(targetUrl)`. | Only the `await this.fetchImpl('/__ai_proxy', ...)` connection attempt sits inside the proxy fallback `try/catch`. Once `proxyRes` resolves (`status !== 404 || x-voicenote-proxy === '1'`), status checks and SSE/JSON body parsing execute once outside that `try/catch`. |
| **C-NLP-1** | Consolidation `insert_after` Target ID Trap | `@nlp-stream-scholar` §4.3B enables `insert_after` during consolidation to recover missed standalone blocks, but `buildConsolidationSystemPrompt` exemplifies `target_id`. If the LLM puts the anchor ID in `target_id` instead of `after_id`, `sanitizeAiOps` L563 sees `afterId === undefined` and appends out-of-order at the bottom of the lecture! | In `parseAiPatchJson`, resolve `afterId = String(obj.after_id ?? obj.afterBlockId ?? (op === 'insert_after' ? obj.target_id : '') ?? '').trim() || undefined`. Validate `insert_after` anchor revisions in `runWindowedConsolidation` CAS. |
| **C-ARCH-1** | Double `applySanitizedOpsToBlocks` & Line Budgets | `pcAudioDsp.ts` (`635L`), `studioQuality.test.ts` (`632L`), `pcAiPipeline.ts` (`632L`), and `browserLiveAdapter.ts` (`633L`) are within `5–18` lines of the `< 640–650L` limit; `browserLiveAdapter.ts` L560 & L582 calls `applySanitizedOpsToBlocks` twice (generating random block IDs twice). | Resolve heading auto-title before calling `applySanitizedOpsToBlocks` **once** (saving ~15 lines and preserving monotonic revision parity), and compact verbose multi-line literals in `pcAiPipeline.ts`, `pcAudioDsp.ts`, and `studioQuality.test.ts`. |

---

## 2. Adversarial Acoustic DSP & Worklet Critique (`@dsp-worklet-eng`)

### 2.1 Why OM-LSA + Bounded IMCRA + Dereverb Wins (and Exact Parameter Calibration)
1. **Unvoiced Fricative Preservation (`s, x, th, ph, kh, sh` in `2.5–6.5 kHz`):**
   - Round-1's `enhanceSpeechWithWienerGate` (`pcAudioDsp.ts` L420–431) multiplied all bins `0..256` by a scalar `smoothedFrameGate = 0.08` whenever `180–3800 Hz` energy was low, amputating `92.7%` (`-22.8 dB`) of unvoiced sibilant onsets.
   - Removing `smoothedFrameGate` and replacing linear Wiener gain with Ephraim-Malah MMSE-LSA $G_{H_1}(k,\ell) = \min\!\big(1,\, \frac{\xi}{1+\xi}\exp(\frac{1}{2}E_1(v))\big)$ + Cohen-Berdugo OM-LSA $G(k,\ell) = G_{H_1}^{p(k,\ell)} G_{\min}^{1-p(k,\ell)}$ restores per-bin frequency selectivity.
   - **Binding Critic Calibration (`C-DSP-1`):**
     - Compute quiet-frame mean `baseNoisePsd[k] = quietSum[k] / count` (`1.0x`), initialize `noisePsd[k] = 1.25 * baseNoisePsd[k]`, `smoothS[k] = noisePsd[k]`, and `minS[k] = Math.max(1e-16, 0.65 * baseNoisePsd[k])` (since $B_{\min} = 1.66 \implies 1.66 \times 0.65 \approx 1.08$).
     - Update `minS[k]` with bounded drift:
       ```ts
       minS[k] = Math.min(
         Math.max(1e-16, baseNoisePsd[k]! * 1.55),
         Math.min(minS[k]! * 1.0012, smoothS[k]!),
       );
       ```
     - Bound adaptive `noisePsd[k]` upward creep during speech chunks:
       ```ts
       const alphaNoise = 0.88 + 0.12 * spp;
       noisePsd[k] = Math.min(
         Math.max(1e-16, baseNoisePsd[k]! * 2.4),
         alphaNoise * noisePsd[k]! + (1 - alphaNoise) * pArr[k]!,
       );
       ```
     - Tiered psychoacoustic spectral floor $G_{\min}(k)$:
       - `0.12` (`-18.4 dB`) in sibilant band `2500–6500 Hz` (`minSibilantBin..maxSibilantBin`)
       - `0.085` (`-21.4 dB`) in voiced band `110–2500 Hz` (`minF0Bin..minSibilantBin - 1`)
       - `0.045` (`-26.9 dB`) outside `110–6500 Hz` (with `gain = 0.0` at DC `k = 0`, `0.03` for `k <= rumbleCutoffBin` `85 Hz`, `0.06` for `k >= hissCutoffBin` `7000 Hz`).

2. **Vietnamese Six-Tone Pitch-Comb & Glottal Creak Protection ($F_0 \in [110, 420]\text{ Hz}$):**
   - `estimatePitchF0Bin` sweeps $f_0 \in [110, 420]\text{ Hz}$ (`6.25 Hz` step, up to $8$ harmonics $\le 3800\text{ Hz}$) and **requires** upper-harmonic power $\sum_{h \ge 2,\, h f_0 \ge 200\text{Hz}} P_h \ge 0.18 P_{\text{voice}}$ so `60 Hz + 110 Hz` projector/HVAC rumble never false-triggers pitch protection.
   - Keep `analyzeSpeechFrame`'s `minVoiceBin = Math.max(1, Math.ceil(180 / binHz))` **100% unchanged** so `studioQuality.test.ts` L377 (`hvacFeat.voiceBandRatio < 0.15`) passes without regression.
   - In `enhanceSpeechOmLsaDereverb`, `tonalHoldFrames = 3` (`48 ms`) bridges mid-vowel creaky glottal constriction in Vietnamese *thanh ngã* and terminal glottalization in *thanh nặng* / *thanh huyền* (`spp = Math.max(spp, hasActivePitch ? 0.88 : 0.72)` and `gain = Math.max(gain, 0.58 * prevGain[k])` on harmonics $h \in [1, 10]$ of `activeF0` across `110–3800 Hz`).

3. **Self-Calibrating Late-Reverberation Suppression (`D = 3` hops = `48 ms`):**
   - Early-reflection delay $D = 3$ hops (`48 ms`) preserves direct sound + Haas early reflections.
   - $\hat{\kappa}_{\text{rev}} \in [0, 0.28]$ is estimated from median syllable-offset decay ratios (`prevEx > 3 * noiseSpeechFloor && currEx < 0.55 * prevEx`, requiring `ratios.length >= 2`). On dry close-mic or synthetic unit-test signals (`studioQuality.test.ts`), $\hat{\kappa}_{\text{rev}} = 0$ automatically.

4. **Synthetic Unit-Test Signal Invariants (Zero-Regression Mandate):**
   - `.fill(c)` constant DC frames (`liveBrowser.test.ts` L61–62, L447–448; `studioQuality.test.ts` L35, L47–48): `acRms <= 1e-6` short-circuits both `analyzeSpeechFrame` (`isSyntheticDc: rms > 0`) and `enhanceSpeechOmLsaDereverb` (`return samples.slice()`).
   - Pure continuous sine waves (`studioQuality.test.ts` L24 `300 Hz`, L67 `240 Hz`; Playwright `T5-05` `260 Hz` & `T5-07` `240+480 Hz`): `hasNoiseReference` evaluates to `false`, leaving `110–6500 Hz` gains at `1.0` before `0.82` peak normalization.

---

## 3. Binding Interface Contracts Across Engineers

```mermaid
flowchart LR
  subgraph DSP["@dsp-worklet-eng Owned Modules"]
    W["pcAudioWorklet.ts<br/>attachAudioCaptureNode()<br/>startInstantSpeechPreview()"]
    E["pcAudioEngine.ts<br/>VadChunkSegmenter (2.4s / 640ms)<br/>BrowserAudioSessionCallbacks"]
    D["pcAudioDsp.ts<br/>OM-LSA + Bounded IMCRA<br/>LRSV Dereverb + Vi PitchComb"]
    W --> E
    D --> E
  end

  subgraph NLP["@stream-summary-eng Owned Modules"]
    V["vite.config.ts<br/>/__ai_proxy Zero-Buffer SSE"]
    C["pcAiClient.ts<br/>TextDecoder stream:true<br/>onPartialVerbatim"]
    P["pcAiPipeline.ts<br/>extractStreamingVerbatimHeard()<br/>640ms Overlap + CoD Prompt"]
    L["pcCoverageLedger.ts<br/>FactCoverageLedger"]
    R["pcLectureRefiner.ts<br/>Windowed Coverage Recovery"]
    A["browserLiveAdapter.ts<br/>3-Tier Caption Arbitration"]
    V --> C
    P --> C
    P --> L
    L --> R
    C --> A
    R --> A
  end

  E -- "onInterimSpeech?: (text: string) => void" --> A
```

### 3.1 Exact Shared Seam in `pcAudioEngine.ts` (Must Match Character-for-Character)
```ts
export type AudioCaptureMode = 'mic' | 'meeting';

export interface BrowserAudioSessionCallbacks {
  captureMode?: AudioCaptureMode;
  onLevel: (rmsDb: number, elapsedMs: number) => void;
  onSpeechChunk: (chunk: { wavBytes: Uint8Array; startMs: number; endMs: number }) => void;
  onIdleSilence: (silenceDurationMs: number) => void;
  onMicError: (message: string) => void;
  onInterimSpeech?: (text: string) => void;
}
```

### 3.2 Exact `pcAudioWorklet.ts` Contract (`@dsp-worklet-eng`, `< 220` lines)
```ts
export interface AudioCaptureHandle {
  readonly kind: 'worklet' | 'script-processor';
  readonly node: AudioNode;
  setPaused(paused: boolean): void;
  flush(): Promise<void>;
  disconnect(): void;
}

export interface InstantSpeechPreviewHandle {
  pause(): void;
  resume(): void;
  stop(): void;
}

export interface InstantSpeechPreviewOptions {
  captureMode: 'mic' | 'meeting';
  sharedTrack: MediaStreamTrack | null;
  onInterimSpeech?: (text: string) => void;
  lang?: string;
}

export function attachAudioCaptureNode(
  audioCtx: AudioContext,
  sourceNode: AudioNode,
  onFrame16k: (frame: Float32Array) => void,
): Promise<AudioCaptureHandle>;

export function startInstantSpeechPreview(
  options: InstantSpeechPreviewOptions,
): InstantSpeechPreviewHandle;
```
- **Worklet `flush()` Protocol (`C-WRK-1`):** On `msg.type === 'flush'`, the `AudioWorkletProcessor` flushes any `this.fill > 0` slice via `{ type: 'frame', samples: rem }` and immediately posts `{ type: 'flushed' }`. `flush()` resolves on `{ type: 'flushed' }` or after a `35 ms` `setTimeout` fallback so `session.stop()` in `pcAudioEngine.ts` awaits `await captureHandle.flush()` *before* `segmenter.flushRemaining()`.
- **Fallback Guarantee (`C-WRK-2`):** Any missing API or thrown rejection in `new Blob` / `URL.createObjectURL` / `audioCtx.audioWorklet.addModule` / `new AudioWorkletNode` falls back cleanly to `audioCtx.createScriptProcessor(4096, 1, 1)` (preserving 100% of `FakeAudioContext` tests in `studioQuality.test.ts` L218–240). Always call `URL.revokeObjectURL(url)` in `finally` and track `registeredContexts = new WeakSet<BaseAudioContext>()`.
- **Webdriver & Offline Speech Preview Safety (`C-WRK-3`):**
  - If `!options.onInterimSpeech`, or `navigator.webdriver === true` (unless `(globalThis as { __enableSpeechPreviewInWebdriver?: boolean }).__enableSpeechPreviewInWebdriver === true`), or `SpeechRecognition || webkitSpeechRecognition` is absent, return `{ pause() {}, resume() {}, stop() {} }`.
  - Try `recognition.start(options.sharedTrack)` when `sharedTrack?.readyState === 'live'`; if 1-arg `start` throws `TypeError`, fall back to 0-arg `recognition.start()` **only** when `options.captureMode === 'mic'`.
  - Permanently disable on `'not-allowed' | 'service-not-allowed' | 'audio-capture' | 'language-not-supported' | 'network'` or after `4` empty `onend` restarts; **never** invoke `onMicError`.

### 3.3 Exact SSE Proxy, Streaming Client & Coverage Contracts (`@stream-summary-eng`)
1. **`web-canvas/vite.config.ts` (`< 160` lines):**
   - When `upstream.headers.get('content-type')` matches `/text\/event-stream/i` and `upstream.body` exists, write status + `Content-Type` + `Cache-Control: no-cache, no-transform` + `X-Accel-Buffering: no` + `x-voicenote-proxy: 1`, call `res.flushHeaders()`, and pipe `for await (const chunk of upstream.body)` -> `res.write(chunk)` with `AbortController` cleanup on `req.on('close')`.
   - Keep `const text = await upstream.text(); ... res.end(text);` for all non-SSE responses (`application/json` mocks in `T5-05`/`T5-07`, `TestConnection`, `consolidateDrafts`, `askLectureQuestion`, HTTP errors).
2. **`pcAiClient.ts` (`< 480` lines) + `pcAiPipeline.ts` (`< 640` lines):**
   - `completeAudioChunk(settings, systemPrompt, userContext, wavBytes, onPartialVerbatim?: (text: string) => void)` sends `stream: true` and `Accept: 'text/event-stream, application/json'`.
   - **Proxy Isolation (`C-SSE-1`):** Only the network `fetchImpl('/__ai_proxy', ...)` call is wrapped in the proxy-availability `try/catch`; status validation (`400` retry without `response_format` / `stream`, `mapStatusToPlainError`) and body parsing happen outside that `try/catch`.
   - **UTF-8 & Reasoning Delta Safety:** Use `new TextDecoder('utf-8', { stream: true })` across `reader.read()` chunks; ignore `delta.reasoning_content` / `delta.thinking`; skip `data: [DONE]` and SSE comments; wrap per-line `JSON.parse` in `try/catch` (throwing plain error only if `chunkJson.error && !accumulatedContent`); extract progressive captions via `extractStreamingVerbatimHeard(accumulatedContent)` until `v.complete === true`; and support both buffered `data:` text and standard `application/json` responses seamlessly!
   - **Consolidation `insert_after` Fix (`C-NLP-1`):** In `parseAiPatchJson`, map `afterId` with fallback to `target_id` when `op === 'insert_after'`. In `runWindowedConsolidation`, allow `insert_after` in per-block CAS when its anchor ID in `expectedRevisions` is unchanged.
3. **`pcCoverageLedger.ts` (`< 260` lines) + `pcLectureRefiner.ts` (`< 380` lines) + `browserLiveAdapter.ts` (`< 645` lines):**
   - `FactCoverageLedger` deduplicates `640 ms` overlap via `stitchOverlappingTranscript`, aligns `[minStart - 1500, maxEnd + 1500]` (`<= 4,500` chars), and computes `potentiallyMissedFacts` (numbers, inequalities/formulas, Big-O bounds, code identifiers, proper nouns/owners not yet in active window blocks).
   - `BrowserLiveAdapter` arbitrates Tier-0 (`onInterimSpeech`, strictly ephemeral UI-only, suppressed while `Date.now() < sseCaptionLockUntilMs`) vs Tier-1 (`onPartialVerbatim`, sets `sseCaptionLockUntilMs = Date.now() + 1800`, overlap-trimmed against `lastChunkFinalTranscript`) vs Tier-2 (`FactCoverageLedger` + `runWindowedConsolidation`), clears ledger state on `DeleteLecture`/`DeleteCourse`, and calls `applySanitizedOpsToBlocks` **once** per `commitSanitizedOps` (`C-ARCH-1`).

---

## 4. Strict Guardrails & Line-Budget Audit Table

| File Path | Owner | Current Lines | Hard Ceiling | Mandatory Guardrails |
| :--- | :--- | ---: | ---: | :--- |
| `web-canvas/src/bridge-client/types.ts` | **LOCKED (NOBODY)** | 583 | **0 edits** | Exact `8` KotlinToWeb + `23` WebToKotlin parity (`contract.spec.ts` L510–517). |
| `web-canvas/src/bridge-client/live-browser/pcAudioWorklet.ts` | `@dsp-worklet-eng` | NEW | `< 220` | `0` emojis, `0` banned jargon (`ux-rules.ts`), Blob URL revoked in `finally`. |
| `web-canvas/src/bridge-client/live-browser/pcAudioDsp.ts` | `@dsp-worklet-eng` | 635 | `< 640` | Replace `enhanceSpeechWithWienerGate` in-place; zero `Math.min(...arr)` spread. |
| `web-canvas/src/bridge-client/live-browser/pcAudioEngine.ts` | `@dsp-worklet-eng` | 611 | `< 640` | `maxPreRollFrames = 20` (`640ms <= 650ms`); plain-English `onMicError` strings only. |
| `web-canvas/src/bridge-client/live-browser/studioQuality.test.ts` | `@dsp-worklet-eng` | 632 | `< 650` | Compact verbose mock setup first (~60 lines), keep all existing assertions + add T1–T4. |
| `web-canvas/vite.config.ts` | `@stream-summary-eng` | 107 | `< 160` | Zero-buffer `text/event-stream` pipe + untouched `application/json` branch. |
| `web-canvas/src/bridge-client/live-browser/pcAiClient.ts` | `@stream-summary-eng` | 297 | `< 480` | `TextDecoder('utf-8', { stream: true })`; plain-English error messages (`ux-rules.ts`). |
| `web-canvas/src/bridge-client/live-browser/pcAiPipeline.ts` | `@stream-summary-eng` | 632 | `< 640` | Keep `'conversational'`, `'action item'`, `'decision'`; NEVER `'non-lecture chatter'`. |
| `web-canvas/src/bridge-client/live-browser/pcCoverageLedger.ts` | `@stream-summary-eng` | NEW | `< 260` | Deep 4-method `FactCoverageLedger` module. |
| `web-canvas/src/bridge-client/live-browser/pcLectureRefiner.ts` | `@stream-summary-eng` | 273 | `< 380` | Keep `'action item'`; pass `transcript_window` + `potentially_missed_facts`. |
| `web-canvas/src/bridge-client/live-browser/browserLiveAdapter.ts` | `@stream-summary-eng` | 633 | `< 645` | Single `applySanitizedOpsToBlocks` call in `commitSanitizedOps`; `< 645` lines. |
| `web-canvas/src/bridge-client/live-browser/liveStreamCoverage.test.ts` | `@stream-summary-eng` | NEW | `< 500` | Split Vietnamese UTF-8 SSE bytes, LaTeX escapes, ledger recall, 3-tier captions. |

---

## 5. Prompt & UX Lexicon Checklist (Zero-Violation Enforcement)

1. **`buildLiveSystemPrompt` Mandatory Substrings (`liveBrowser.test.ts` L354–355, `studioQuality.test.ts` L551–554):**
   - MUST contain: `'conversational'`, `'action item'`, `'decision'`
   - MUST NOT contain: `'non-lecture chatter'`
2. **`buildConsolidationSystemPrompt` Mandatory Substring (`studioQuality.test.ts` L555):**
   - MUST contain: `'action item'`
3. **`BANNED_JARGON_RULES` & `BANNED_EMOJI_REGEX` (`tests/e2e/fixtures/lexicon/ux-rules.ts`):**
   - User-visible error/toast strings in `pcAudioEngine.ts`, `pcAiClient.ts`, `pcLectureRefiner.ts`, and `browserLiveAdapter.ts` MUST contain **zero** emojis and **zero** banned terms (`VAD`, `PCM`, `Chunk`, `Segment`, `Buffer`, `Queue`, `Token`, `TTFT`, `Prompt`, `Model`, `JSON`, `Schema`, `Payload`, `Endpoint`, `API Key`, `Latency`, `Timeout`, `HTTP 500`, `401`, `Room`, `Bridge`, `Draft`, `Stable`, `Markdown`, `LaTeX`, `KaTeX`).

---

## 6. Execution Sequence for Engineers

1. **Both `@dsp-worklet-eng` and `@stream-summary-eng` execute in parallel** on strictly disjoint file sets (zero overlapping files!).
2. **`@dsp-worklet-eng`:** Land `onInterimSpeech?: (text: string) => void` on `BrowserAudioSessionCallbacks` in `pcAudioEngine.ts` early, drive RED $\to$ GREEN TDD in `studioQuality.test.ts`, run `. .\scripts\env-setup.ps1; bun run --cwd web-canvas typecheck` and `bun run --cwd web-canvas test src/bridge-client/live-browser/studioQuality.test.ts src/bridge-client/live-browser/liveBrowser.test.ts`, verify line counts `< 650`, and post `@stream-summary-eng @release-verifier [done]`.
3. **`@stream-summary-eng`:** Implement SSE proxy + `PcAiClient` + `extractStreamingVerbatimHeard` + `FactCoverageLedger` + `pcLectureRefiner` + `BrowserLiveAdapter`, drive RED $\to$ GREEN TDD in `liveStreamCoverage.test.ts`, verify full `bun run --cwd web-canvas typecheck` and `bun run --cwd web-canvas test` once `@dsp-worklet-eng`'s `onInterimSpeech` signature is saved, verify line counts `< 650` and `0` diff on `types.ts`, and post `@release-verifier [done]`.

---

## 7. Empirical Benchmark Ledger

### 7.1 Pre-Implementation Scholar & Referee Verified Baselines (`2026-12-04`)

| Benchmark Dimension | Baseline (Round 1) | Round-2 Calibrated Result | Delta / Verification Note |
| :--- | :---: | :---: | :--- |
| **$E_1(v)$ Closed-Form Max Rel. Error** ($v \in [10^{-4}, 15]$) | N/A (Linear Wiener) | **`1.499e-7`** | A&S 5.1.53 + $\frac{e^{-v}}{v}$ 5.1.56 (`8`-digit match at $v=1$) |
| **Unvoiced Fricative Onset Ratio** (`s, x, th, ph` `3.2–5.4 kHz`) | `0.009` (`-22.8 dB` wiped) | **`0.070` (`0.177` on 12s tail)** | **`+17.8 dB` (`7.8x`)** onset preservation; `3.8x` higher 12s tail SPP via bounded `minS` |
| **Vietnamese *Thanh Ngã* Glottal Creak Ratio** (`116 Hz` dip) | `0.271` (reverb-smeared) | **`0.228`** (clean = `0.200`) | Within `1.1 dB` of clean contour via `48 ms` harmonic comb hangover |
| **Classroom Late-Reverb Tail (`RT60 = 0.55 s`, `> 48 ms`)** | `0.065` | **`0.043`** | **`-13.5 dB`** late-echo tail suppression; `0.0` on dry `300 Hz` sine (`0.0638`) |
| **Noisy Classroom Speech SNR** (`binary_search_clean_16k.wav` + `+5 dB` babble + reverb) | `12.98 dB` input | **`28.72 dB` output** | **`+15.74 dB` SNR gain** in `22.38 ms` (`0.32%` real-time factor) |
| **Live `:8045/v1` `16 kHz` WAV Caption TTFT** (`gemini-4-hydrogen-low`) | `4,052 ms` (`stream: false`) | **`2,412–2,657 ms` (`stream: true`)** | **`-34.4%` to `-40.5%`** warm WAV (`-62.4%` vs cold OGG; `<300 ms` with Tier-0 preview) |
| **Omitted Fact Recall in Consolidation** (`gemini-4-hydrogen-medium`, 7 facts) | `0 / 7` (`0.0%`, `7,376 ms`) | **`7 / 7` (`100.0%`, `8,314 ms`)** | Recovers `left <= right`, `2^31 - 1`, `>> 1`, `O(1)` space, `Minh`, `100000`, `17:00 thứ Sáu` |

### 7.2 Post-Implementation Independent Verification Run (`@release-verifier`, Final `v1.5.0` Code)

Executed independently on `2026-12-04` against the landed production modules (`pcAudioDsp.ts`, `pcAudioEngine.ts`, `pcAudioWorklet.ts`, `pcAiClient.ts`, `pcAiPipeline.ts`, `pcCoverageLedger.ts`, `pcLectureRefiner.ts`) and live `http://127.0.0.1:8045/v1` (`gemini-4-hydrogen-low` + `gemini-4-hydrogen-medium`), comparing `v1.4.0` (`main` @ `14e633a`) vs `v1.5.0`:

#### A. Acoustic DSP & Reverberant Classroom Speech Enhancement (`16 kHz` Mono PCM)

| Acoustic Metric (`binary_search_clean.wav` + Classroom Noise/Reverb) | Clean / Input Ref | `v1.4.0` Linear Wiener | `v1.5.0` OM-LSA + Bounded IMCRA + LRSV | Measured Gain / Verdict |
| :--- | :---: | :---: | :---: | :--- |
| **Diffuse Classroom Babble + `60 Hz` HVAC + `RT60 = 0.55 s` (`+5.0 dB` mix, `7.03 s`)** | `12.98 dB` active/pause | `31.48 dB` (over-gated) | **`28.15 dB`** (`21.21 ms`, `0.30%` RTF) | **`+15.18 dB` SNR gain** with zero musical noise or sibilant clipping |
| **Extreme 6-Talker Harmonic Speech-Babble + `RT60 = 0.55 s` (`+5.0 dB` mix, `8.43 s`)** | `5.99 dB` active/pause | `31.48 dB` (clips weak onsets) | **`11.27 dB`** (`54.23 ms`, `0.64%` RTF) | **`+5.27 dB` SNR gain** under non-stationary multi-talker speech |
| **Unvoiced Sibilant Onset Ratio** (`3.2–5.4 kHz` `s, x, th, ph` vs vowel RMS) | `0.124` (clean) | `0.009` (`-22.8 dB` wiped) | **`0.064`** | **`7.1x` (`+17.0 dB`)** stronger fricative preservation vs `v1.4.0` |
| **Vietnamese *Thanh Ngã* Glottal Creak Contour** (`116 Hz` mid-vowel dip) | `0.200` (clean) | `0.271` (reverb-smeared) | **`0.176`** | Within **`1.1 dB`** of clean tonal contour (`48 ms` pitch-comb hold) |
| **Late-Reverberation Tail Ratio** (`> 48 ms` post-offset, `RT60 = 0.55 s`) | `0.203` (noisy input) | `0.065` | **`0.035`** | **`-15.3 dB`** echo suppression vs noisy tail (`46.2%` lower than `v1.4.0`) |

#### B. Live `:8045/v1` End-to-End SSE Streaming vs Buffered Inference & Zero-Omission Recall

| Condition / Pipeline Stage | Buffered `stream: false` | `v1.5.0` SSE 1st `verbatim_heard` | `v1.5.0` SSE Full Patch | Fact Recall & End-to-End Impact |
| :--- | :---: | :---: | :---: | :--- |
| **Clean Anechoic (`binary_search_clean.wav`, `gemini-4-hydrogen-low`)** | `3,583 ms` | **`3,368 ms`** (`3,323 ms` 1st chunk) | `3,788 ms` | **`5 / 5` (`100%`)** verbatim & combined recall; caption arrives `420 ms` (`-11.1%`) before full `ops` |
| **Noisy Classroom `+5 dB` Raw (`babble + 0.55 s reverb`, `gemini-4-hydrogen-low`)** | `3,115 ms` | `3,502 ms` | `3,852 ms` | **`5 / 5` (`100%`)** recall (`"O of log n"` literal phrasing); caption `350 ms` ahead of full `ops` |
| **Noisy Classroom `+5 dB` + `v1.5.0` OM-LSA + Dereverb (`gemini-4-hydrogen-low`)** | `3,472 ms` | **`3,068 ms`** | **`3,499 ms`** | **`5 / 5` (`100%`)** recall (clean `"O(log n)"`); **`-11.6%` (`-404 ms`)** faster than buffered & **`-434 ms`** faster caption TTFT than raw noisy |
| **End-to-End First-Note / Caption Horizon** (`VadChunkSegmenter` + SSE) | `~8,272 ms` (`4.8 s` + `3.47 s`) | **`~5,468 ms`** (`2.4 s` + `3.07 s`) | `~5,899 ms` | **`-33.9%` (`-2,804 ms`)** faster verified AI first caption (`< 300 ms` with Tier-0 `SpeechRecognition` preview) |
| **Windowed Consolidation Omitted-Fact Audit** (`gemini-4-hydrogen-medium`, 7 facts) | `0 / 7` (`0.0%`, `4,677 ms` draft-only) | — | **`7 / 7` (`100.0%`, `12,445 ms`)** | `FactCoverageLedger` + `runWindowedConsolidation` recovered all 7 omitted facts (`left <= right`, `2^31 - 1`, `>> 1`, `O(1)` space, `Minh`, `100000`, `17:00 thứ Sáu`) |
