package com.voicenote.audioplayback

internal class AsyncLooperPlayerEngine(
    var simulatedDurationMs: Long = 60_000L,
    private val mirrorCachedSnapshots: Boolean = false,
) : PlayerEngine {

    private var listener: PlayerEngine.Listener? = null
    private val queue = ArrayDeque<() -> Unit>()
    private val callbackGate = EngineCallbackGate()
    private var draining: Boolean = false

    private var state: EnginePlaybackState = EnginePlaybackState.IDLE
    private var positionMs: Long = 0L
    private var durationMs: Long = 0L
    private var playing: Boolean = false
    private var speed: Float = 1.0f

    var loadRequestCount: Int = 0
        private set
    var seekRequestCount: Int = 0
        private set
    var appliedSpeed: Float = 1.0f
        private set

    override fun setListener(listener: PlayerEngine.Listener?) {
        this.listener = listener
    }

    override fun loadAndPlay(audioPath: String, startMs: Long, speed: Float) {
        loadRequestCount += 1
        val safeStart = startMs.coerceAtLeast(0L)
        val gen = callbackGate.nextCommandGeneration()
        if (mirrorCachedSnapshots) {
            this.speed = speed
            this.state = EnginePlaybackState.BUFFERING
            this.positionMs = safeStart
            this.durationMs = 0L
            this.playing = true
        }
        postOrRun {
            if (!callbackGate.activateLooperGeneration(gen)) return@postOrRun
            this.speed = speed
            this.appliedSpeed = speed
            this.durationMs = simulatedDurationMs.coerceAtLeast(0L)
            this.positionMs = if (this.durationMs > 0L) safeStart.coerceIn(0L, this.durationMs) else 0L
            this.state = EnginePlaybackState.READY
            this.playing = true
            if (callbackGate.shouldDeliverCallback()) {
                listener?.onStateChanged(this.state, this.positionMs, this.durationMs)
            }
            if (callbackGate.shouldDeliverCallback()) {
                listener?.onIsPlayingChanged(this.playing, this.positionMs, this.durationMs)
            }
        }
    }

    override fun play() {
        val gen = callbackGate.currentCommandGeneration()
        if (mirrorCachedSnapshots) {
            playing = true
        }
        postOrRun {
            if (!callbackGate.isCurrentCommand(gen)) return@postOrRun
            if (state == EnginePlaybackState.IDLE) return@postOrRun
            playing = true
            if (callbackGate.shouldDeliverCallback()) {
                listener?.onIsPlayingChanged(true, positionMs, durationMs)
            }
        }
    }

    override fun pause() {
        val gen = callbackGate.currentCommandGeneration()
        if (mirrorCachedSnapshots) {
            playing = false
        }
        postOrRun {
            if (!callbackGate.isCurrentCommand(gen)) return@postOrRun
            playing = false
            if (callbackGate.shouldDeliverCallback()) {
                listener?.onIsPlayingChanged(false, positionMs, durationMs)
            }
        }
    }

    override fun stop() {
        val gen = callbackGate.nextCommandGeneration()
        if (mirrorCachedSnapshots) {
            playing = false
            state = EnginePlaybackState.IDLE
            positionMs = 0L
            durationMs = 0L
        }
        postOrRun {
            if (!callbackGate.deactivateLooperGeneration(gen)) return@postOrRun
            playing = false
            state = EnginePlaybackState.IDLE
            positionMs = 0L
            durationMs = 0L
        }
    }

    override fun seekTo(positionMs: Long) {
        seekRequestCount += 1
        val safePos = positionMs.coerceAtLeast(0L)
        val gen = callbackGate.currentCommandGeneration()
        if (mirrorCachedSnapshots) {
            this.positionMs = if (durationMs > 0L) safePos.coerceIn(0L, durationMs) else safePos
        }
        postOrRun {
            if (!callbackGate.isCurrentCommand(gen)) return@postOrRun
            this.positionMs = if (durationMs > 0L) safePos.coerceIn(0L, durationMs) else safePos
        }
    }

    override fun setPlaybackSpeed(speed: Float) {
        val gen = callbackGate.currentCommandGeneration()
        if (mirrorCachedSnapshots) {
            this.speed = speed
        }
        postOrRun {
            if (!callbackGate.isCurrentCommand(gen)) return@postOrRun
            this.speed = speed
            this.appliedSpeed = speed
        }
    }

    override fun currentPositionMs(): Long = positionMs

    override fun durationMs(): Long = durationMs

    override fun playbackState(): EnginePlaybackState = state

    override fun isPlaying(): Boolean = playing

    override fun release() {
        callbackGate.deactivateAll()
        listener = null
        postOrRun {
            playing = false
            state = EnginePlaybackState.IDLE
        }
    }

    fun emitQueuedLooperStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {
        if (!callbackGate.shouldDeliverCallback()) return
        this.state = state
        this.durationMs = durationMs.coerceAtLeast(0L)
        this.positionMs = if (this.durationMs > 0L) positionMs.coerceIn(0L, this.durationMs) else 0L
        listener?.onStateChanged(this.state, this.positionMs, this.durationMs)
    }

    fun emitQueuedLooperError(message: String) {
        if (!callbackGate.shouldDeliverCallback()) return
        this.state = EnginePlaybackState.IDLE
        this.positionMs = 0L
        this.durationMs = 0L
        this.playing = false
        listener?.onError(message)
    }

    fun drain() {
        draining = true
        try {
            while (queue.isNotEmpty()) {
                queue.removeFirst().invoke()
            }
        } finally {
            draining = false
        }
    }

    private fun postOrRun(action: () -> Unit) {
        if (draining) {
            action()
        } else {
            queue.addLast(action)
        }
    }
}
