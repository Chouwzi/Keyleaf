package com.keyleaf.core.port

import com.keyleaf.core.model.PlaybackProgress
import kotlinx.coroutines.flow.StateFlow

interface LecturePlayer {
    val progressFlow: StateFlow<PlaybackProgress>
    fun playAt(lectureId: String, audioPath: String, startMs: Long)
    fun togglePlayPause()
    fun seekTo(ms: Long)
    fun setPlaybackSpeed(speed: Float)
    fun stop()
}
