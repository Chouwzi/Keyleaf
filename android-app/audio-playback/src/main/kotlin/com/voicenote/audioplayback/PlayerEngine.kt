package com.voicenote.audioplayback

internal enum class EnginePlaybackState {
    IDLE,
    BUFFERING,
    READY,
    ENDED,
}

internal interface PlayerEngine {
    interface Listener {
        fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long)
        fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long)
        fun onError(userMessage: String)
    }

    fun setListener(listener: Listener?)
    fun loadAndPlay(audioPath: String, startMs: Long, speed: Float)
    fun play()
    fun pause()
    fun stop()
    fun seekTo(positionMs: Long)
    fun setPlaybackSpeed(speed: Float)
    fun currentPositionMs(): Long
    fun durationMs(): Long
    fun playbackState(): EnginePlaybackState
    fun isPlaying(): Boolean
    fun release()
}
