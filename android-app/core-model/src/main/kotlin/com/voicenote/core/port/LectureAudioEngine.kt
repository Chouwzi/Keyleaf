package com.voicenote.core.port

import com.voicenote.core.model.AudioTelemetry
import com.voicenote.core.model.MasterAudioSummary
import com.voicenote.core.model.SegmentReadyEvent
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
