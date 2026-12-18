package com.keyleaf.audioplayback

import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class Media3PlayerEngineTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private class ManualLooperScheduler : LooperScheduler {
        private val queue = ArrayDeque<() -> Unit>()
        var onLooper: Boolean = false

        override fun isOnLooperThread(): Boolean = onLooper

        override fun post(action: () -> Unit) {
            queue.addLast(action)
        }

        fun drain() {
            val previous = onLooper
            onLooper = true
            try {
                while (queue.isNotEmpty()) {
                    queue.removeFirst().invoke()
                }
            } finally {
                onLooper = previous
            }
        }
    }

    private class RecordingBackend(val name: String) : PlaybackBackend {
        val events = mutableListOf<String>()
        var callbacks: PlaybackBackend.Callbacks? = null
            private set
        var attachCount: Int = 0
            private set
        var detachCount: Int = 0
            private set
        var releaseCount: Int = 0
            private set
        var loadCount: Int = 0
            private set
        var stopCount: Int = 0
            private set
        var lastMetadata: PlaybackMediaMetadata? = null
            private set
        var state: EnginePlaybackState = EnginePlaybackState.IDLE
        var playing: Boolean = false
        var posMs: Long = 0L
        var durMs: Long = 0L
        var speed: Float = 1.0f

        override fun attachListener(callbacks: PlaybackBackend.Callbacks) {
            attachCount += 1
            this.callbacks = callbacks
            events.add("$name:attach")
        }

        override fun detachListener() {
            if (callbacks != null) {
                detachCount += 1
                callbacks = null
                events.add("$name:detach")
            }
        }

        override fun setMediaItemAndPreparePlay(
            audioPath: String,
            startMs: Long,
            speed: Float,
            metadata: PlaybackMediaMetadata,
        ) {
            loadCount += 1
            lastMetadata = metadata
            this.posMs = startMs
            this.speed = speed
            this.state = EnginePlaybackState.BUFFERING
            this.playing = true
            events.add("$name:load($audioPath,$startMs,$speed,${metadata.title}|${metadata.artist})")
        }

        override fun updateMediaMetadata(metadata: PlaybackMediaMetadata) {
            lastMetadata = metadata
            events.add("$name:meta(${metadata.title}|${metadata.artist})")
        }

        override fun play() {
            playing = true
            events.add("$name:play")
        }

        override fun pause() {
            playing = false
            events.add("$name:pause")
        }

        override fun stopAndClear() {
            stopCount += 1
            playing = false
            state = EnginePlaybackState.IDLE
            posMs = 0L
            durMs = 0L
            events.add("$name:stop")
        }

        override fun seekTo(positionMs: Long) {
            posMs = positionMs
            events.add("$name:seek($positionMs)")
        }

        override fun setPlaybackSpeed(speed: Float) {
            this.speed = speed
            events.add("$name:speed($speed)")
        }

        override fun currentPositionMs(): Long = posMs
        override fun durationMs(): Long = durMs
        override fun playbackState(): EnginePlaybackState = state
        override fun isPlaying(): Boolean = playing

        override fun release() {
            releaseCount += 1
            events.add("$name:release")
        }
    }

    private class PendingConnection(
        val onConnected: (PlaybackBackend) -> Unit,
        val onFailure: (Throwable) -> Unit,
        val onDisconnected: () -> Unit,
        val eventLog: MutableList<String>,
        val index: Int,
    ) {
        var futureReleaseCount: Int = 0
            private set

        val handle = ControllerFutureHandle {
            futureReleaseCount += 1
            eventLog.add("future#$index:release")
        }
    }

    private class FakeBackendConnector(
        private val throwOnConnect: Boolean = false,
        private val failSynchronouslyOnConnect: Boolean = false,
    ) : PlaybackBackendConnector {
        val eventLog = mutableListOf<String>()
        val connections = mutableListOf<PendingConnection>()
        val fallbacks = mutableListOf<RecordingBackend>()
        var failFallbackCreation: Boolean = false

        override fun connectMediaController(
            onConnected: (PlaybackBackend) -> Unit,
            onFailure: (Throwable) -> Unit,
            onDisconnected: () -> Unit,
        ): ControllerFutureHandle {
            if (throwOnConnect) {
                throw SecurityException("Service binding rejected")
            }
            val index = connections.size + 1
            val pending = PendingConnection(onConnected, onFailure, onDisconnected, eventLog, index)
            connections.add(pending)
            if (failSynchronouslyOnConnect) {
                onFailure(IllegalStateException("Immediate connect failure"))
            }
            return pending.handle
        }

        override fun createLocalFallback(): PlaybackBackend {
            if (failFallbackCreation) {
                throw IllegalStateException("Fallback ExoPlayer unavailable")
            }
            val fallback = RecordingBackend("exo#${fallbacks.size + 1}")
            fallbacks.add(fallback)
            eventLog.add("fallback:created#${fallbacks.size}")
            return fallback
        }
    }

    @Test
    fun sanitizesMetadataStringsStripsEmojisControlAndBidiAndPreservesSurrogatePairs() {
        assertEquals(
            PlaybackMediaMetadata(title = "Lecture", artist = "Keyleaf"),
            PlaybackMediaMetadata.create(null, null),
        )
        assertEquals(
            PlaybackMediaMetadata(title = "Lecture", artist = "Keyleaf"),
            PlaybackMediaMetadata.create("   \t\n ", "\uD83D\uDD25\uD83C\uDFA7\uFE0F"),
        )
        assertEquals(
            PlaybackMediaMetadata(title = "Lecture", artist = "Keyleaf"),
            PlaybackMediaMetadata.create("\u0000\u0007\u200B\u202E", "\u2060\uFEFF\u007F"),
        )
        assertEquals(
            PlaybackMediaMetadata(title = "Week 2: Linear Maps", artist = "Linear Algebra"),
            PlaybackMediaMetadata.create(
                "  Week 2:\r\n\tLinear\u200B Maps \uD83C\uDF3F ",
                "\u202ALinear   Algebra\u202C \u26A1",
            ),
        )

        // 119 ASCII chars + 1 supplementary UTF-16 surrogate pair (U+20000) -> truncates cleanly to 119
        val prefix = "L".repeat(PlaybackMediaMetadata.MAX_FIELD_LENGTH - 1)
        val truncated = PlaybackMediaMetadata.sanitizeField(prefix + "\uD840\uDC00", "Lecture")
        assertEquals(PlaybackMediaMetadata.MAX_FIELD_LENGTH - 1, truncated.length)
        assertFalse(Character.isHighSurrogate(truncated.last()))
    }

    @Test
    fun queuesCommandsBeforeAsyncControllerConnectsAndReplaysInOrder() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        val listenerEvents = mutableListOf<String>()
        engine.setListener(
            object : PlayerEngine.Listener {
                override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {
                    listenerEvents.add("state:$state:$positionMs/$durationMs")
                }

                override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {
                    listenerEvents.add("playing:$isPlaying:$positionMs/$durationMs")
                }

                override fun onError(userMessage: String) {
                    listenerEvents.add("error:$userMessage")
                }
            },
        )
        scheduler.drain()
        assertEquals(1, connector.connections.size)

        val meta = PlaybackMediaMetadata.create("Recursion", "CS 101")
        engine.loadAndPlay("/files/lectures/a.ogg", 1_000L, 1.0f, meta)
        engine.updateMetadata(PlaybackMediaMetadata.create("Tail Recursion", "CS 101"))
        engine.seekTo(5_000L)
        engine.setPlaybackSpeed(1.5f)
        engine.pause()
        engine.play()
        scheduler.drain()

        // Not connected yet, so optimistic cached state is exposed without fallback creation
        assertTrue(connector.fallbacks.isEmpty())
        assertEquals(EnginePlaybackState.BUFFERING, engine.playbackState())
        assertEquals(5_000L, engine.currentPositionMs())
        assertTrue(engine.isPlaying())

        // Complete MediaController async binding
        val controller = RecordingBackend("ctrl")
        connector.connections.single().onConnected(controller)
        scheduler.drain()

        assertEquals(
            listOf(
                "ctrl:attach",
                "ctrl:load(/files/lectures/a.ogg,1000,1.0,Recursion|CS 101)",
                "ctrl:meta(Tail Recursion|CS 101)",
                "ctrl:seek(5000)",
                "ctrl:speed(1.5)",
                "ctrl:pause",
                "ctrl:play",
            ),
            controller.events,
        )

        // External pause from lock screen / Bluetooth headset flows through when generation is active
        controller.state = EnginePlaybackState.READY
        controller.durMs = 60_000L
        controller.posMs = 5_400L
        controller.playing = false
        controller.callbacks?.onIsPlayingChanged(false)
        assertEquals(listOf("playing:false:5400/60000"), listenerEvents)

        // release() detaches Player.Listener and calls MediaController.releaseFuture exactly once
        controller.events.clear()
        engine.release()
        engine.release() // idempotent second call
        scheduler.drain()

        assertEquals(1, controller.detachCount)
        assertEquals(0, controller.releaseCount) // MediaController.releaseFuture owns release
        assertEquals(1, connector.connections.single().futureReleaseCount)
        assertNull(controller.callbacks)
    }

    @Test
    fun supersedesStaleGenerationCommandsAndCancelsPendingLoadOnStop() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        val errors = mutableListOf<String>()
        engine.setListener(
            object : PlayerEngine.Listener {
                override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {}
                override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {}
                override fun onError(userMessage: String) { errors.add(userMessage) }
            },
        )
        scheduler.drain()

        // Queue load A + seek, then supersede with load B before connect
        engine.loadAndPlay("/files/lectures/a.ogg", 500L, 1.0f, PlaybackMediaMetadata("A", "Course"))
        engine.seekTo(2_000L)
        engine.loadAndPlay("/files/lectures/b.ogg", 3_000L, 1.25f, PlaybackMediaMetadata("B", "Course"))
        scheduler.drain()

        // Now cancel with stop() before connect finishes
        engine.stop()
        scheduler.drain()

        val controller = RecordingBackend("ctrl")
        connector.connections.single().onConnected(controller)
        scheduler.drain()

        assertEquals(0, controller.loadCount, "Pending loads must be canceled when stop() runs before connect")
        assertEquals(1, controller.stopCount)
        assertEquals(EnginePlaybackState.IDLE, engine.playbackState())
        assertFalse(engine.isPlaying())

        // Stale callbacks after stop are dropped by EngineCallbackGate
        controller.callbacks?.onPlayerError()
        assertTrue(errors.isEmpty())

        // Next load supersedes stop cleanly
        engine.loadAndPlay("/files/lectures/c.ogg", 400L, 1.0f, PlaybackMediaMetadata("C", "Course"))
        scheduler.drain()
        assertEquals(1, controller.loadCount)
        assertEquals(PlaybackMediaMetadata("C", "Course"), controller.lastMetadata)

        // Queue off-looper stop ahead of stale callback on looper -> gate drops callback immediately
        engine.stop()
        controller.callbacks?.onPlayerError()
        assertTrue(errors.isEmpty())
        scheduler.drain()
    }

    @Test
    fun releaseBeforeConnectCancelsCommandsReleasesFutureOnceAndNeverBuildsFallback() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        scheduler.drain()

        engine.loadAndPlay("/files/lectures/a.ogg", 100L, 1.0f)
        engine.seekTo(900L)
        scheduler.drain()

        engine.release()
        scheduler.drain()

        val conn = connector.connections.single()
        assertEquals(1, conn.futureReleaseCount)

        // Late onConnected after release must NOT replay pending commands or attach listener
        val lateController = RecordingBackend("late")
        conn.onConnected(lateController)
        scheduler.drain()
        assertEquals(0, lateController.attachCount)
        assertEquals(0, lateController.loadCount)

        // Late onFailure after release must NOT construct a leaked fallback ExoPlayer
        conn.onFailure(IllegalStateException("Cancelled"))
        scheduler.drain()
        assertTrue(connector.fallbacks.isEmpty())
    }

    @Test
    fun fallsBackToLocalExoPlayerOnAsyncConnectFailureAndReleasesCleanly() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        scheduler.drain()

        val meta = PlaybackMediaMetadata.create("Paging", "Operating Systems")
        engine.loadAndPlay("/files/lectures/os.ogg", 2_500L, 1.2f, meta)
        engine.seekTo(7_000L)
        scheduler.drain()

        connector.connections.single().onFailure(RuntimeException("Bind failed"))
        scheduler.drain()

        assertEquals(1, connector.connections.single().futureReleaseCount)
        assertEquals(1, connector.fallbacks.size)
        val fallback = connector.fallbacks.single()
        assertEquals(
            listOf(
                "exo#1:attach",
                "exo#1:load(/files/lectures/os.ogg,2500,1.2,Paging|Operating Systems)",
                "exo#1:seek(7000)",
            ),
            fallback.events,
        )

        engine.release()
        scheduler.drain()
        assertEquals(1, fallback.detachCount)
        assertEquals(1, fallback.releaseCount)
        assertEquals(
            listOf("exo#1:detach", "exo#1:release"),
            fallback.events.takeLast(2),
        )
    }

    @Test
    fun fallsBackOnSynchronousConnectThrowAndSynchronousFailureCallback() {
        // 1. Synchronous SecurityException thrown by connectMediaController
        val scheduler1 = ManualLooperScheduler()
        val throwingConnector = FakeBackendConnector(throwOnConnect = true)
        val engine1 = Media3PlayerEngine(scheduler1, throwingConnector)
        engine1.loadAndPlay("/files/lectures/s1.ogg", 0L, 1.0f)
        scheduler1.drain()

        assertEquals(1, throwingConnector.fallbacks.size)
        assertEquals(1, throwingConnector.fallbacks.single().loadCount)
        engine1.release()
        scheduler1.drain()
        assertEquals(1, throwingConnector.fallbacks.single().releaseCount)

        // 2. Synchronous onFailure callback before connectMediaController returns handle
        val scheduler2 = ManualLooperScheduler()
        val syncFailConnector = FakeBackendConnector(failSynchronouslyOnConnect = true)
        val engine2 = Media3PlayerEngine(scheduler2, syncFailConnector)
        scheduler2.drain()

        assertEquals(1, syncFailConnector.connections.single().futureReleaseCount)
        assertEquals(1, syncFailConnector.fallbacks.size)
        engine2.release()
        scheduler2.drain()
        assertEquals(1, syncFailConnector.fallbacks.single().releaseCount)
    }

    @Test
    fun reportsUnavailableErrorWhenBothControllerAndLocalFallbackFail() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector().apply { failFallbackCreation = true }
        val engine = Media3PlayerEngine(scheduler, connector)
        val errors = mutableListOf<String>()
        engine.setListener(
            object : PlayerEngine.Listener {
                override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {}
                override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {}
                override fun onError(userMessage: String) { errors.add(userMessage) }
            },
        )
        scheduler.drain()

        engine.loadAndPlay("/files/lectures/broken.ogg", 0L, 1.0f)
        scheduler.drain()
        connector.connections.single().onFailure(RuntimeException("No service"))
        scheduler.drain()

        assertEquals(listOf(Media3LecturePlayer.ERROR_UNAVAILABLE), errors)
        assertEquals(EnginePlaybackState.IDLE, engine.playbackState())
        assertFalse(engine.isPlaying())
    }

    @Test
    fun cleansUpOnUnexpectedDisconnectAndReconnectsOnNextLoad() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        val states = mutableListOf<EnginePlaybackState>()
        engine.setListener(
            object : PlayerEngine.Listener {
                override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {
                    states.add(state)
                }

                override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {}
                override fun onError(userMessage: String) {}
            },
        )
        scheduler.drain()

        val firstCtrl = RecordingBackend("ctrl#1")
        connector.connections[0].onConnected(firstCtrl)
        engine.loadAndPlay("/files/lectures/one.ogg", 0L, 1.0f)
        scheduler.drain()
        assertEquals(1, firstCtrl.loadCount)

        // OS stops background service -> onDisconnected fires
        connector.connections[0].onDisconnected()
        scheduler.drain()
        assertEquals(1, firstCtrl.detachCount)
        assertEquals(1, connector.connections[0].futureReleaseCount)
        assertEquals(EnginePlaybackState.IDLE, engine.playbackState())
        assertFalse(engine.isPlaying())
        assertEquals(listOf(EnginePlaybackState.IDLE), states)
        // Does NOT spin-reconnect while idle
        assertEquals(1, connector.connections.size)

        // Next loadAndPlay initiates a fresh MediaController binding and replays cleanly
        engine.loadAndPlay("/files/lectures/two.ogg", 1_500L, 1.0f, PlaybackMediaMetadata("Two", "Math"))
        scheduler.drain()
        assertEquals(2, connector.connections.size)

        val secondCtrl = RecordingBackend("ctrl#2")
        connector.connections[1].onConnected(secondCtrl)
        scheduler.drain()
        assertEquals(1, secondCtrl.loadCount)
        assertEquals(PlaybackMediaMetadata("Two", "Math"), secondCtrl.lastMetadata)

        engine.release()
        scheduler.drain()
        assertEquals(1, secondCtrl.detachCount)
        assertEquals(1, connector.connections[1].futureReleaseCount)
    }

    @Test
    fun preConnectDisconnectClearsPendingCommandsNotifiesListenerAndPreventsStuckPlaySeek() {
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        var disconnectCount = 0
        val states = mutableListOf<EnginePlaybackState>()
        engine.setListener(
            object : PlayerEngine.Listener {
                override fun onStateChanged(state: EnginePlaybackState, positionMs: Long, durationMs: Long) {
                    states.add(state)
                }
                override fun onIsPlayingChanged(isPlaying: Boolean, positionMs: Long, durationMs: Long) {}
                override fun onError(userMessage: String) {}
                override fun onDisconnected() { disconnectCount += 1 }
            },
        )
        scheduler.drain()

        // Queue loadAndPlay while MediaController is still connecting, then disconnect pre-connect
        engine.loadAndPlay("/files/lectures/pending.ogg", 2_000L, 1.0f, PlaybackMediaMetadata("Pending", "CS"))
        engine.seekTo(4_000L)
        scheduler.drain()

        connector.connections[0].onDisconnected()
        scheduler.drain()

        assertEquals(1, disconnectCount)
        assertEquals(listOf(EnginePlaybackState.IDLE), states)
        assertEquals(1, connector.connections[0].futureReleaseCount)
        assertFalse(engine.isPlaying())
        assertEquals(0L, engine.currentPositionMs())
        assertEquals(EnginePlaybackState.IDLE, engine.playbackState())

        // Calling play()/seekTo() while disconnected must NOT leave cachedIsPlaying=true or stale position
        engine.seekTo(9_000L)
        engine.play()
        assertFalse(engine.isPlaying())
        assertEquals(0L, engine.currentPositionMs())
        scheduler.drain()
        assertFalse(engine.isPlaying())
        assertEquals(0L, engine.currentPositionMs())

        // Next loadAndPlay opens a fresh connection and must NOT replay the old orphaned pending.ogg command
        engine.loadAndPlay("/files/lectures/fresh.ogg", 500L, 1.0f, PlaybackMediaMetadata("Fresh", "CS"))
        scheduler.drain()
        assertEquals(2, connector.connections.size)
        val secondCtrl = RecordingBackend("ctrl#2")
        connector.connections[1].onConnected(secondCtrl)
        scheduler.drain()
        assertEquals(
            listOf(
                "ctrl#2:attach",
                "ctrl#2:load(/files/lectures/fresh.ogg,500,1.0,Fresh|CS)",
            ),
            secondCtrl.events,
        )
    }

    @Test
    fun media3LecturePlayerReplaysSameLectureAfterConnectedAndPreConnectDisconnect() = runTest {
        val file = tempFolder.newFile("same_lecture.ogg").apply { writeBytes(byteArrayOf(1, 2, 3, 4)) }
        val scheduler = ManualLooperScheduler()
        val connector = FakeBackendConnector()
        val engine = Media3PlayerEngine(scheduler, connector)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)
        scheduler.drain()

        // 1. Pre-connect disconnect while awaitingLoad == true clears state cleanly
        player.playAt("lec_1", file.absolutePath, 1_000L, "Intro", "Bio 101")
        scheduler.drain()
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_1", player.progressFlow.value.lectureId)

        connector.connections[0].onDisconnected()
        scheduler.drain()
        assertFalse(player.progressFlow.value.isPlaying)
        assertNull(player.progressFlow.value.lectureId)
        assertEquals(0L, player.progressFlow.value.positionMs)

        // 2. Replay same lecture -> binds connection #2 and reaches READY
        player.playAt("lec_1", file.absolutePath, 5_000L, "Intro", "Bio 101")
        scheduler.drain()
        assertEquals(2, connector.connections.size)
        val ctrl2 = RecordingBackend("ctrl#2")
        connector.connections[1].onConnected(ctrl2)
        scheduler.drain()
        ctrl2.state = EnginePlaybackState.READY
        ctrl2.durMs = 60_000L
        ctrl2.posMs = 4_920L
        ctrl2.playing = true
        ctrl2.callbacks?.onPlaybackStateChanged()
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_1", player.progressFlow.value.lectureId)
        assertEquals(4_920L, player.progressFlow.value.positionMs)

        // 3. Connected disconnect -> clears state; replaying same lecture reconnects via connection #3 (no deadlock!)
        connector.connections[1].onDisconnected()
        scheduler.drain()
        assertFalse(player.progressFlow.value.isPlaying)
        assertNull(player.progressFlow.value.lectureId)
        assertEquals(0L, player.progressFlow.value.positionMs)

        player.playAt("lec_1", file.absolutePath, 8_000L, "Intro", "Bio 101")
        scheduler.drain()
        assertEquals(3, connector.connections.size)
        val ctrl3 = RecordingBackend("ctrl#3")
        connector.connections[2].onConnected(ctrl3)
        scheduler.drain()
        assertEquals(1, ctrl3.loadCount)
        assertEquals(PlaybackMediaMetadata("Intro", "Bio 101"), ctrl3.lastMetadata)

        player.release()
        scheduler.drain()
    }
}
