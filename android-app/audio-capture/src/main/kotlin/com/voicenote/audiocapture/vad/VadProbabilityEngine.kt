package com.voicenote.audiocapture.vad

/**
 * Seam for frame-level speech probability inference (512 samples = 32 ms @ 16 kHz).
 */
interface VadProbabilityEngine : AutoCloseable {
    fun probability(frame512: FloatArray): Float
    fun reset()
}
