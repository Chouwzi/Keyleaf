package com.voicenote.audiocapture.vad

import ai.onnxruntime.OnnxTensor
import ai.onnxruntime.OrtEnvironment
import ai.onnxruntime.OrtSession
import android.content.Context
import java.io.File
import java.nio.FloatBuffer
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Silero VAD v5 ONNX Runtime inference engine (`silero_vad.onnx` v5.1.2).
 * Prepends the 64-sample trailing context from the previous 512-sample frame
 * so `input` has shape `[1, 576]`, `state` has `[2, 1, 128]`, and `sr` is `int64(16000)`.
 */
class OnnxSileroVadEngine(
    modelBytes: ByteArray,
    private val sampleRateHz: Long = SAMPLE_RATE_HZ,
) : VadProbabilityEngine {

    private val env: OrtEnvironment = OrtEnvironment.getEnvironment()
    private val session: OrtSession
    private val srTensor: OnnxTensor
    private val closed = AtomicBoolean(false)

    private val context = FloatArray(CONTEXT_SAMPLES)
    private val state = FloatArray(STATE_SIZE)
    private val input576 = FloatArray(INPUT_SAMPLES)

    init {
        val opts = OrtSession.SessionOptions().apply {
            setIntraOpNumThreads(1)
            setInterOpNumThreads(1)
        }
        session = opts.use { env.createSession(modelBytes, it) }
        srTensor = OnnxTensor.createTensor(env, sampleRateHz)
    }

    override fun probability(frame512: FloatArray): Float {
        check(!closed.get()) { "OnnxSileroVadEngine is closed" }
        require(frame512.size == FRAME_SAMPLES) {
            "Expected $FRAME_SAMPLES samples per VAD frame, got ${frame512.size}"
        }

        // Prepend 64-sample context tail from previous frame -> [1, 576]
        context.copyInto(input576, destinationOffset = 0)
        frame512.copyInto(input576, destinationOffset = CONTEXT_SAMPLES)

        val inputTensor = OnnxTensor.createTensor(env, FloatBuffer.wrap(input576), INPUT_SHAPE)
        val stateTensor = OnnxTensor.createTensor(env, FloatBuffer.wrap(state), STATE_SHAPE)

        try {
            val inputs = mapOf(
                "input" to inputTensor,
                "state" to stateTensor,
                "sr" to srTensor,
            )
            session.run(inputs).use { results ->
                val outTensor = results.get(0) as OnnxTensor
                val nextStateTensor = results.get(1) as OnnxTensor
                val prob = clampVadProbability(outTensor.floatBuffer.get(0))
                nextStateTensor.floatBuffer.get(state)
                // Save last 64 samples of frame512 as next frame's context
                frame512.copyInto(
                    destination = context,
                    destinationOffset = 0,
                    startIndex = FRAME_SAMPLES - CONTEXT_SAMPLES,
                    endIndex = FRAME_SAMPLES,
                )
                return prob
            }
        } finally {
            inputTensor.close()
            stateTensor.close()
        }
    }

    override fun reset() {
        context.fill(0f)
        state.fill(0f)
    }

    override fun close() {
        if (closed.compareAndSet(false, true)) {
            runCatching { srTensor.close() }
            runCatching { session.close() }
        }
    }

    companion object {
        const val SAMPLE_RATE_HZ: Long = 16000L
        const val FRAME_SAMPLES: Int = 512
        const val CONTEXT_SAMPLES: Int = 64
        const val INPUT_SAMPLES: Int = CONTEXT_SAMPLES + FRAME_SAMPLES // 576
        const val STATE_SIZE: Int = 2 * 1 * 128

        private val INPUT_SHAPE = longArrayOf(1L, INPUT_SAMPLES.toLong())
        private val STATE_SHAPE = longArrayOf(2L, 1L, 128L)

        fun fromAssets(
            context: Context,
            assetName: String = "silero_vad.onnx",
        ): OnnxSileroVadEngine {
            val bytes = context.assets.open(assetName).use { it.readBytes() }
            return OnnxSileroVadEngine(bytes)
        }

        fun fromFile(modelFile: File): OnnxSileroVadEngine {
            return OnnxSileroVadEngine(modelFile.readBytes())
        }

        internal fun clampVadProbability(rawProb: Float): Float =
            if (rawProb.isNaN()) 0f else rawProb.coerceIn(0f, 1f)
    }
}
