package com.voicenote.audiocapture.vad

data class VadSegment(
    val startSample: Long,
    val endSample: Long,
    val overlapMs: Int,
    val isSilenceFlush: Boolean,
)

/**
 * Pure Kotlin state machine segmenting 32 ms (512-sample @ 16 kHz) Silero VAD frames (F3, G2).
 *
 * Rules:
 * - Onset p >= 0.45 with 250 ms circular pre-roll clamped >= previousCutSample.
 * - Hysteresis 0.30 <= p < 0.45 keeps SPEAKING without accumulating trailing silence.
 * - Release p < 0.30 accumulates trailing silence.
 * - 5.0 s minimum segment duration before adaptive pause triggers.
 * - 8.0 s .. 19.0 s adaptive pause threshold decaying linearly from 350 ms down to 180 ms.
 * - 20.0 s hard cap cuts at lowest-energy 32 ms frame in [19.0 s, 20.0 s] and opens next
 *   segment with 500 ms overlap (G2).
 * - 2.5 s whiteboard silence flush: emits with isSilenceFlush=true if voiced span >= 1.5 s,
 *   else discards noise burst.
 */
class VadSegmenter {
    private enum class State { IDLE, SPEAKING }

    private var state: State = State.IDLE
    private var totalSamples: Long = 0L
    private var previousCutSample: Long = 0L

    private var segmentStartSample: Long = 0L
    private var lastActiveFrameEndSample: Long = 0L
    private var activeVoicedMs: Long = 0L
    private var trailingSilenceMs: Long = 0L
    private var nextOverlapMs: Int = 0

    private var hasMinEnergyCandidate: Boolean = false
    private var minEnergyInWindow: Float = Float.POSITIVE_INFINITY
    private var minEnergyFrameEndSample: Long = 0L

    val isSpeechActive: Boolean
        get() = state == State.SPEAKING

    fun processFrame(prob: Float, rmsEnergy: Float): VadSegment? {
        val safeProb = if (prob.isNaN()) 0f else prob
        val frameStart = totalSamples
        val frameEnd = frameStart + FRAME_SAMPLES
        totalSamples = frameEnd

        if (state == State.IDLE) {
            if (safeProb >= ONSET_THRESHOLD) {
                state = State.SPEAKING
                segmentStartSample = maxOf(previousCutSample, frameStart - PRE_ROLL_SAMPLES)
                lastActiveFrameEndSample = frameEnd
                activeVoicedMs = FRAME_MS
                trailingSilenceMs = 0L
                nextOverlapMs = 0
                hasMinEnergyCandidate = false
                minEnergyInWindow = Float.POSITIVE_INFINITY
                minEnergyFrameEndSample = frameEnd
            }
            return null
        }

        // State.SPEAKING
        if (safeProb >= RELEASE_THRESHOLD) {
            lastActiveFrameEndSample = frameEnd
            activeVoicedMs += FRAME_MS
            trailingSilenceMs = 0L
        } else {
            trailingSilenceMs += FRAME_MS
        }

        val segAgeSamples = frameEnd - segmentStartSample
        if (segAgeSamples in ADAPTIVE_END_SAMPLES..HARD_CAP_SAMPLES) {
            if (rmsEnergy.isFinite() && (!hasMinEnergyCandidate || rmsEnergy < minEnergyInWindow)) {
                minEnergyInWindow = rmsEnergy
                minEnergyFrameEndSample = frameEnd
                hasMinEnergyCandidate = true
            }
        }

        // 1. 20.0s hard cap
        if (segAgeSamples >= HARD_CAP_SAMPLES) {
            val cutSample = if (hasMinEnergyCandidate) minEnergyFrameEndSample else frameEnd
            val emitted = VadSegment(
                startSample = segmentStartSample,
                endSample = cutSample,
                overlapMs = nextOverlapMs,
                isSilenceFlush = false,
            )
            previousCutSample = cutSample

            // Open next segment immediately with 500ms overlap
            val overlapStart = (cutSample - OVERLAP_SAMPLES).coerceAtLeast(0L)
            segmentStartSample = overlapStart
            nextOverlapMs = OVERLAP_MS
            lastActiveFrameEndSample = maxOf(cutSample, lastActiveFrameEndSample)
            val capturedAfterCutMs = ((frameEnd - cutSample) / SAMPLES_PER_MS).coerceAtLeast(0L)
            trailingSilenceMs = if (safeProb < RELEASE_THRESHOLD && lastActiveFrameEndSample <= cutSample) {
                capturedAfterCutMs
            } else {
                0L
            }
            activeVoicedMs = OVERLAP_MS.toLong() + if (safeProb >= RELEASE_THRESHOLD) capturedAfterCutMs else 0L
            hasMinEnergyCandidate = false
            minEnergyInWindow = Float.POSITIVE_INFINITY
            minEnergyFrameEndSample = frameEnd
            return emitted
        }

        // 2. 2.5s whiteboard silence flush
        if (trailingSilenceMs >= SILENCE_FLUSH_MS) {
            return if (activeVoicedMs >= MIN_FLUSH_VOICED_MS) {
                val endSample = minOf(frameEnd, lastActiveFrameEndSample + TAIL_PAD_SAMPLES)
                val emitted = VadSegment(
                    startSample = segmentStartSample,
                    endSample = endSample,
                    overlapMs = nextOverlapMs,
                    isSilenceFlush = true,
                )
                previousCutSample = endSample
                resetToIdle()
                emitted
            } else {
                // Short noise burst < 1.5s -> discard cleanly
                resetToIdle()
                null
            }
        }

        // 3. Adaptive pause cut (>= 5.0s segment duration)
        if (segAgeSamples >= MIN_SEGMENT_SAMPLES && trailingSilenceMs > 0L) {
            val thresholdMs = adaptivePauseThresholdMs(segAgeSamples)
            if (trailingSilenceMs >= thresholdMs) {
                val endSample = minOf(frameEnd, lastActiveFrameEndSample + TAIL_PAD_SAMPLES)
                val emitted = VadSegment(
                    startSample = segmentStartSample,
                    endSample = endSample,
                    overlapMs = nextOverlapMs,
                    isSilenceFlush = false,
                )
                previousCutSample = endSample
                resetToIdle()
                return emitted
            }
        }

        return null
    }

    fun flush(): VadSegment? {
        if (state != State.SPEAKING) {
            return null
        }
        val emitted = if (activeVoicedMs >= MIN_FLUSH_VOICED_MS) {
            val endSample = minOf(totalSamples, lastActiveFrameEndSample + TAIL_PAD_SAMPLES)
                .coerceAtLeast(segmentStartSample)
            previousCutSample = endSample
            VadSegment(
                startSample = segmentStartSample,
                endSample = endSample,
                overlapMs = nextOverlapMs,
                isSilenceFlush = true,
            )
        } else {
            null
        }
        resetToIdle()
        return emitted
    }

    fun resetSession() {
        resetToIdle()
    }

    private fun resetToIdle() {
        state = State.IDLE
        activeVoicedMs = 0L
        trailingSilenceMs = 0L
        nextOverlapMs = 0
        hasMinEnergyCandidate = false
        minEnergyInWindow = Float.POSITIVE_INFINITY
        minEnergyFrameEndSample = 0L
    }

    private fun adaptivePauseThresholdMs(segAgeSamples: Long): Long {
        if (segAgeSamples <= ADAPTIVE_START_SAMPLES) return PAUSE_MAX_MS
        if (segAgeSamples >= ADAPTIVE_END_SAMPLES) return PAUSE_MIN_MS
        val fraction = (segAgeSamples - ADAPTIVE_START_SAMPLES).toDouble() /
            (ADAPTIVE_END_SAMPLES - ADAPTIVE_START_SAMPLES).toDouble()
        return (PAUSE_MAX_MS - fraction * (PAUSE_MAX_MS - PAUSE_MIN_MS)).toLong()
    }

    companion object {
        const val SAMPLE_RATE_HZ: Int = 16000
        const val SAMPLES_PER_MS: Int = 16
        const val FRAME_SAMPLES: Int = 512
        const val FRAME_MS: Long = 32L

        const val ONSET_THRESHOLD: Float = 0.45f
        const val RELEASE_THRESHOLD: Float = 0.30f

        const val PRE_ROLL_SAMPLES: Long = 250L * SAMPLES_PER_MS // 4000
        const val OVERLAP_MS: Int = 500
        const val OVERLAP_SAMPLES: Long = OVERLAP_MS * SAMPLES_PER_MS.toLong() // 8000

        const val MIN_SEGMENT_SAMPLES: Long = 5_000L * SAMPLES_PER_MS // 80,000
        const val ADAPTIVE_START_SAMPLES: Long = 8_000L * SAMPLES_PER_MS // 128,000
        const val ADAPTIVE_END_SAMPLES: Long = 19_000L * SAMPLES_PER_MS // 304,000
        const val HARD_CAP_SAMPLES: Long = 20_000L * SAMPLES_PER_MS // 320,000

        const val PAUSE_MAX_MS: Long = 350L
        const val PAUSE_MIN_MS: Long = 180L
        const val SILENCE_FLUSH_MS: Long = 2500L
        const val MIN_FLUSH_VOICED_MS: Long = 1500L
        const val TAIL_PAD_SAMPLES: Long = 160L * SAMPLES_PER_MS // 2560
    }
}
