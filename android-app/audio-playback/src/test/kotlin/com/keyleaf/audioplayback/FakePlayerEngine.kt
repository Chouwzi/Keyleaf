package com.keyleaf.audioplayback

internal class FakePlayerEngine : PlayerEngine {
    private var listener: PlayerEngine.Listener? = null
    private var state: EnginePlaybackState = EnginePlaybackState.IDLE
    private var positionMs: Long = 0L
    private var durationMs: Long = 0L
    private var playing: Boolean = false
    private var speed: Float = 1.0f

    var loadCount: Int = 0
        private set
    var seekCount: Int = 0
        private set
    var stopCount: Int = 0
        private set
    var releaseCount: Int = 0
        private set
    var lastLoadedPath: String? = null
        private set
    var lastStartMs: Long? = null
        private set
    var lastSeekMs: Long? = null
        private set
    var appliedSpeed: Float = 1.0f
        private set
    var lastMetadata: PlaybackMediaMetadata? = null
        private set
    var metadataUpdateCount: Int = 0
        private set

    var autoReadyOnLoad: Boolean = true
    var simulatedDurationMs: Long = 60_000L

    override fun setListener(listener: PlayerEngine.Listener?) {
        this.listener = listener
    }

    override fun loadAndPlay(audioPath: String, startMs: Long, speed: Float) {
        loadAndPlay(audioPath, startMs, speed, PlaybackMediaMetadata.DEFAULT)
    }

    override fun loadAndPlay(
        audioPath: String,
        startMs: Long,
        speed: Float,
        metadata: PlaybackMediaMetadata,
    ) {
        loadCount += 1
        lastLoadedPath = audioPath
        lastStartMs = startMs
        lastMetadata = metadata
        this.speed = speed
        this.appliedSpeed = speed
        positionMs = startMs.coerceAtLeast(0L)
        if (autoReadyOnLoad) {
            durationMs = simulatedDurationMs.coerceAtLeast(0L)
            if (durationMs > 0L) {
                positionMs = positionMs.coerceIn(0L, durationMs)
            } else {
                positionMs = 0L
            }
            state = EnginePlaybackState.READY
            playing = true
            listener?.onStateChanged(state, positionMs, durationMs)
            listener?.onIsPlayingChanged(true, positionMs, durationMs)
        } else {
            durationMs = 0L // mirrors C.TIME_UNSET normalization while buffering
            state = EnginePlaybackState.BUFFERING
            playing = false
            listener?.onStateChanged(state, positionMs, durationMs)
        }
    }

    override fun updateMetadata(metadata: PlaybackMediaMetadata) {
        metadataUpdateCount += 1
        lastMetadata = metadata
    }

    override fun play() {
        if (state == EnginePlaybackState.IDLE) return
        playing = true
        listener?.onIsPlayingChanged(true, positionMs, durationMs)
    }

    override fun pause() {
        playing = false
        listener?.onIsPlayingChanged(false, positionMs, durationMs)
    }

    override fun stop() {
        stopCount += 1
        playing = false
        state = EnginePlaybackState.IDLE
        positionMs = 0L
        durationMs = 0L
        listener?.onIsPlayingChanged(false, 0L, 0L)
        listener?.onStateChanged(EnginePlaybackState.IDLE, 0L, 0L)
    }

    override fun seekTo(positionMs: Long) {
        seekCount += 1
        lastSeekMs = positionMs
        this.positionMs = if (durationMs > 0L) {
            positionMs.coerceIn(0L, durationMs)
        } else {
            positionMs.coerceAtLeast(0L)
        }
    }

    override fun setPlaybackSpeed(speed: Float) {
        this.speed = speed
        this.appliedSpeed = speed
    }

    override fun currentPositionMs(): Long = positionMs

    override fun durationMs(): Long = durationMs

    override fun playbackState(): EnginePlaybackState = state

    override fun isPlaying(): Boolean = playing

    override fun release() {
        releaseCount += 1
        playing = false
        state = EnginePlaybackState.IDLE
        listener = null
    }

    fun emitReady(durationMs: Long) {
        this.durationMs = durationMs.coerceAtLeast(0L)
        this.positionMs = if (this.durationMs > 0L) this.positionMs.coerceIn(0L, this.durationMs) else 0L
        this.state = EnginePlaybackState.READY
        this.playing = true
        listener?.onStateChanged(EnginePlaybackState.READY, this.positionMs, this.durationMs)
        listener?.onIsPlayingChanged(true, this.positionMs, this.durationMs)
    }

    fun emitEnded() {
        this.state = EnginePlaybackState.ENDED
        this.playing = false
        this.positionMs = this.durationMs
        listener?.onIsPlayingChanged(false, this.positionMs, this.durationMs)
        listener?.onStateChanged(EnginePlaybackState.ENDED, this.positionMs, this.durationMs)
    }

    fun emitError(message: String) {
        this.playing = false
        this.state = EnginePlaybackState.IDLE
        this.positionMs = 0L
        this.durationMs = 0L
        listener?.onError(message)
    }

    fun emitExternalStop() {
        this.playing = false
        this.state = EnginePlaybackState.IDLE
        this.positionMs = 0L
        this.durationMs = 0L
        listener?.onIsPlayingChanged(false, 0L, 0L)
        listener?.onStateChanged(EnginePlaybackState.IDLE, 0L, 0L)
    }

    fun emitDisconnected() {
        this.playing = false
        this.state = EnginePlaybackState.IDLE
        this.positionMs = 0L
        this.durationMs = 0L
        listener?.onDisconnected()
        listener?.onStateChanged(EnginePlaybackState.IDLE, 0L, 0L)
    }

    fun advancePositionBy(deltaMs: Long) {
        val next = positionMs + deltaMs
        positionMs = if (durationMs > 0L) next.coerceIn(0L, durationMs) else next.coerceAtLeast(0L)
    }
}
