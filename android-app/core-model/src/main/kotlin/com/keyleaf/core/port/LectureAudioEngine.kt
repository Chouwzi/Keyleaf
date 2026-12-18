package com.keyleaf.core.port

import com.keyleaf.core.model.AudioTelemetry
import com.keyleaf.core.model.MasterAudioSummary
import com.keyleaf.core.model.SegmentReadyEvent
import java.io.File

interface LectureAudioEngine {
    fun startCapture(
        lectureId: String,
        outputDir: File,
        onSegmentReady: (SegmentReadyEvent) -> Unit,
        onTelemetry: (AudioTelemetry) -> Unit,
        onSilencedChanged: (Boolean) -> Unit,
    )

    suspend fun pauseCapture()
    suspend fun resumeCapture()
    suspend fun stopCapture(): MasterAudioSummary
}
