package com.voicenote.core.port

import com.voicenote.core.model.PlaybackProgress
import kotlinx.coroutines.flow.StateFlow

interface LecturePlayer {
    val progressFlow: StateFlow<PlaybackProgress>
    fun playAt(lectureId: String, audioPath: String, startMs: Long)
    fun togglePlayPause()
    fun seekTo(ms: Long)
    fun setPlaybackSpeed(speed: Float)
    fun stop()
}
