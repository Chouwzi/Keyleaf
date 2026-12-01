package com.voicenote.core.model

import kotlinx.serialization.Serializable

@Serializable
enum class CaptureState {
    IDLE,
    RECORDING,
    PAUSED,
}

@Serializable
data class AudioTelemetry(
    val lectureId: String,
    val captureState: CaptureState,
    val elapsedMs: Long,
    val rmsDb: Float,
    val isSpeechActive: Boolean,
    val isSilenced: Boolean,
)

@Serializable
data class SegmentReadyEvent(
    val lectureId: String,
    val seq: Long,
    val filePath: String,
    val startMs: Long,
    val endMs: Long,
    val overlapMs: Int,
    val byteSize: Long,
    val isSilenceFlush: Boolean = false,
) {
    init {
        require(seq >= 0L) { "seq must be non-negative" }
        require(startMs >= 0L) { "startMs must be non-negative" }
        require(endMs >= startMs) { "endMs must be >= startMs" }
        require(overlapMs in 0..500) { "overlapMs must be in 0..500" }
        require(byteSize >= 0L) { "byteSize must be non-negative" }
    }
}

@Serializable
data class MasterAudioSummary(
    val lectureId: String,
    val masterFilePath: String,
    val totalDurationMs: Long,
    val totalBytes: Long,
    val segmentsEmitted: Long,
)

@Serializable
data class PlaybackProgress(
    val lectureId: String? = null,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val isPlaying: Boolean = false,
    val speed: Float = 1.0f,
) {
    init {
        require(positionMs >= 0L) { "positionMs must be non-negative" }
        require(durationMs >= 0L) { "durationMs must be non-negative" }
        require(speed > 0f) { "speed must be positive" }
    }
}
