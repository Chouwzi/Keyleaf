package com.keyleaf.audioplayback

import com.keyleaf.core.model.PlaybackProgress
import com.keyleaf.core.port.LecturePlayer
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

@OptIn(ExperimentalCoroutinesApi::class)
class Media3LecturePlayerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun createAudioFile(name: String = "lecture_master.ogg", bytes: ByteArray = byteArrayOf(1, 2, 3, 4)): File {
        val file = tempFolder.newFile(name)
        file.writeBytes(bytes)
        return file
    }

    private fun createPlayer(
        testScope: TestScope,
        engine: FakePlayerEngine = FakePlayerEngine(),
    ): Pair<Media3LecturePlayer, FakePlayerEngine> {
        val player = Media3LecturePlayer(
            engine = engine,
            scope = testScope.backgroundScope,
            pollIntervalMs = Media3LecturePlayer.DEFAULT_POLL_INTERVAL_MS,
        )
        return player to engine
    }

    @Test
    fun initialStateIsIdleZeroedAndErrorFree() = runTest {
        val (player, _) = createPlayer(this)
        assertEquals(
            PlaybackProgress(
                lectureId = null,
                positionMs = 0L,
                durationMs = 0L,
                isPlaying = false,
                speed = 1.0f,
            ),
            player.progressFlow.value,
        )
        assertNull(player.errorFlow.value)
    }

    @Test
    fun playAtApplies80msPreRollAndEmitsPlayingProgress() = runTest {
        val audioFile = createAudioFile()
        val (player, engine) = createPlayer(this)
        engine.simulatedDurationMs = 120_000L

        player.playAt("lec_1", audioFile.absolutePath, 5_000L)
        runCurrent()

        assertEquals(1, engine.loadCount)
        assertEquals(4_920L, engine.lastStartMs)
        assertEquals("lec_1", player.progressFlow.value.lectureId)
        assertEquals(4_920L, player.progressFlow.value.positionMs)
        assertEquals(120_000L, player.progressFlow.value.durationMs)
        assertTrue(player.progressFlow.value.isPlaying)
        assertNull(player.errorFlow.value)
    }

    @Test
    fun playAtClampsPreRollToZeroWhenStartMsUnder80msOrNegative() = runTest {
        val fileA = createAudioFile("a.ogg")
        val fileB = createAudioFile("b.ogg")
        val (player, engine) = createPlayer(this)

        player.playAt("lec_a", fileA.absolutePath, 50L)
        assertEquals(0L, engine.lastStartMs)
        assertEquals(0L, player.progressFlow.value.positionMs)

        player.playAt("lec_b", fileB.absolutePath, -200L)
        assertEquals(0L, engine.lastStartMs)
        assertEquals(0L, player.progressFlow.value.positionMs)
    }

    @Test
    fun playAtClampsPositionToDurationOnceReady() = runTest {
        val audioFile = createAudioFile()
        val engine = FakePlayerEngine().apply {
            autoReadyOnLoad = false
        }
        val (player, _) = createPlayer(this, engine)

        player.playAt("lec_1", audioFile.absolutePath, 90_000L)
        assertEquals(0L, player.progressFlow.value.durationMs)

        engine.emitReady(durationMs = 60_000L)
        assertEquals(60_000L, player.progressFlow.value.durationMs)
        assertEquals(60_000L, player.progressFlow.value.positionMs)
        assertTrue(player.progressFlow.value.isPlaying)
    }

    @Test
    fun playAtSameFileSeeksWithoutReloadingWhileDifferentFileReloads() = runTest {
        val fileA = createAudioFile("a.ogg")
        val fileB = createAudioFile("b.ogg")
        val (player, engine) = createPlayer(this)

        player.playAt("lec_a", fileA.absolutePath, 10_000L)
        assertEquals(1, engine.loadCount)
        assertEquals(9_920L, player.progressFlow.value.positionMs)

        player.playAt("lec_a", fileA.absolutePath, 25_000L)
        assertEquals(1, engine.loadCount)
        assertEquals(1, engine.seekCount)
        assertEquals(24_920L, engine.lastSeekMs)
        assertEquals(24_920L, player.progressFlow.value.positionMs)

        player.playAt("lec_b", fileB.absolutePath, 3_000L)
        assertEquals(2, engine.loadCount)
        assertEquals(fileB.absolutePath, engine.lastLoadedPath)
        assertEquals(2_920L, player.progressFlow.value.positionMs)
    }

    @Test
    fun playAtInvalidFilesEmitZeroJargonErrorAndDoNotLoadEngine() = runTest {
        val emptyFile = tempFolder.newFile("empty.ogg")
        val directory = tempFolder.newFolder("audio_dir")
        val missingFile = File(tempFolder.root, "does_not_exist.ogg")
        val (player, engine) = createPlayer(this)

        for (badPath in listOf("", "   ", missingFile.absolutePath, directory.absolutePath, emptyFile.absolutePath)) {
            player.playAt("lec_bad", badPath, 1_000L)
            assertEquals(0, engine.loadCount)
            assertFalse(player.progressFlow.value.isPlaying)
            assertEquals(0L, player.progressFlow.value.positionMs)
            assertEquals(0L, player.progressFlow.value.durationMs)
            val err = player.errorFlow.value
            assertNotNull(err)
            assertEquals("Audio file unavailable", err.message)
        }
    }

    @Test
    fun engineErrorStopsPlaybackClearsActiveFileAndRecoversOnNextValidPlayAt() = runTest {
        val validFile = createAudioFile()
        val (player, engine) = createPlayer(this)

        player.playAt("lec_1", validFile.absolutePath, 5_000L)
        assertTrue(player.progressFlow.value.isPlaying)

        engine.emitError("Audio file unavailable")
        assertFalse(player.progressFlow.value.isPlaying)
        assertEquals(0L, player.progressFlow.value.positionMs)
        assertEquals(0L, player.progressFlow.value.durationMs)
        assertEquals("Audio file unavailable", player.errorFlow.value?.message)

        // Same path after error must reload cleanly and clear errorFlow
        player.playAt("lec_1", validFile.absolutePath, 2_000L)
        assertEquals(2, engine.loadCount)
        assertNull(player.errorFlow.value)
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals(1_920L, player.progressFlow.value.positionMs)
    }

    @Test
    fun seekToClampsBoundsHandlesZeroDurationAndDefersDuringBuffering() = runTest {
        val audioFile = createAudioFile()
        val engine = FakePlayerEngine().apply { autoReadyOnLoad = false }
        val (player, _) = createPlayer(this, engine)

        player.playAt("lec_1", audioFile.absolutePath, 1_000L)
        // Buffering: durationMs == 0L (TIME_UNSET normalized)
        player.seekTo(12_000L)
        assertEquals(0L, player.progressFlow.value.durationMs)
        assertEquals(0L, player.progressFlow.value.positionMs)

        engine.emitReady(durationMs = 60_000L)
        assertEquals(12_000L, player.progressFlow.value.positionMs)

        player.seekTo(-500L)
        assertEquals(0L, player.progressFlow.value.positionMs)

        player.seekTo(999_999L)
        assertEquals(60_000L, player.progressFlow.value.positionMs)
    }

    @Test
    fun setPlaybackSpeedClampsBoundsIgnoresNonFiniteAndPersistsAcrossPlayAt() = runTest {
        val fileA = createAudioFile("a.ogg")
        val fileB = createAudioFile("b.ogg")
        val (player, engine) = createPlayer(this)

        player.playAt("lec_a", fileA.absolutePath, 1_000L)

        player.setPlaybackSpeed(1.5f)
        assertEquals(1.5f, player.progressFlow.value.speed)
        assertEquals(1.5f, engine.appliedSpeed)

        player.setPlaybackSpeed(0.1f)
        assertEquals(0.5f, player.progressFlow.value.speed)

        player.setPlaybackSpeed(5.0f)
        assertEquals(2.5f, player.progressFlow.value.speed)

        player.setPlaybackSpeed(Float.NaN)
        assertEquals(2.5f, player.progressFlow.value.speed)

        player.setPlaybackSpeed(Float.POSITIVE_INFINITY)
        assertEquals(2.5f, player.progressFlow.value.speed)

        player.setPlaybackSpeed(Float.NEGATIVE_INFINITY)
        assertEquals(2.5f, player.progressFlow.value.speed)

        player.playAt("lec_b", fileB.absolutePath, 2_000L)
        assertEquals(2.5f, player.progressFlow.value.speed)
        assertEquals(2.5f, engine.appliedSpeed)
    }

    @Test
    fun togglePlayPauseTransitionsIdlePlayingPausedAndRewindsOnEnded() = runTest {
        val audioFile = createAudioFile()
        val (player, engine) = createPlayer(this)

        // IDLE -> remains false
        player.togglePlayPause()
        assertFalse(player.progressFlow.value.isPlaying)

        // Playing -> Paused
        player.playAt("lec_1", audioFile.absolutePath, 5_000L)
        assertTrue(player.progressFlow.value.isPlaying)
        player.togglePlayPause()
        assertFalse(player.progressFlow.value.isPlaying)

        // Paused -> Playing
        player.togglePlayPause()
        assertTrue(player.progressFlow.value.isPlaying)

        // Ended -> rewind to 0 and play
        engine.emitEnded()
        assertFalse(player.progressFlow.value.isPlaying)
        player.togglePlayPause()
        assertEquals(0L, player.progressFlow.value.positionMs)
        assertTrue(player.progressFlow.value.isPlaying)
    }

    @Test
    fun progressTickerPollsEvery200msOnlyWhilePlaying() = runTest(StandardTestDispatcher()) {
        val audioFile = createAudioFile()
        val (player, engine) = createPlayer(this)

        player.playAt("lec_1", audioFile.absolutePath, 1_000L)
        runCurrent()
        assertEquals(920L, player.progressFlow.value.positionMs)

        engine.advancePositionBy(200L)
        advanceTimeBy(200L)
        runCurrent()
        assertEquals(1_120L, player.progressFlow.value.positionMs)

        // Pause stops polling
        player.togglePlayPause()
        runCurrent()
        engine.advancePositionBy(5_000L)
        advanceTimeBy(10_000L)
        runCurrent()
        assertEquals(1_120L, player.progressFlow.value.positionMs)
    }

    @Test
    fun stopResetsProgressAndReleaseMakesSubsequentCallsSafeNoOps() = runTest {
        val audioFile = createAudioFile()
        val (player, engine) = createPlayer(this)

        player.playAt("lec_1", audioFile.absolutePath, 5_000L)
        assertEquals("lec_1", player.progressFlow.value.lectureId)

        player.stop()
        assertEquals(
            PlaybackProgress(
                lectureId = null,
                positionMs = 0L,
                durationMs = 0L,
                isPlaying = false,
                speed = 1.0f,
            ),
            player.progressFlow.value,
        )
        assertNull(player.errorFlow.value)

        player.release()
        assertEquals(1, engine.releaseCount)

        // Safe no-ops after release
        player.playAt("lec_1", audioFile.absolutePath, 1_000L)
        player.togglePlayPause()
        player.seekTo(500L)
        player.setPlaybackSpeed(1.5f)
        player.stop()
        assertEquals(1, engine.loadCount)
    }

    @Test
    fun playAtThroughLecturePlayerPortPopulatesLectureId() = runTest {
        val audioFile = createAudioFile("lec42.ogg")
        val (player, _) = createPlayer(testScope = this)
        val port: LecturePlayer = player

        port.playAt("lec_42", audioFile.absolutePath, 1_000L)
        assertEquals("lec_42", port.progressFlow.value.lectureId)
    }

    @Test
    fun playAtMissingFileReplacesPreviousLectureIdWithTargetLectureId() = runTest {
        val validFile = createAudioFile("valid_a.ogg")
        val missingFile = File(tempFolder.root, "missing_b.ogg")
        val player = Media3LecturePlayer(
            engine = FakePlayerEngine(),
            scope = backgroundScope,
            pollIntervalMs = Media3LecturePlayer.DEFAULT_POLL_INTERVAL_MS,
        )

        player.playAt("lec_A", validFile.absolutePath, 5_000L)
        assertEquals("lec_A", player.progressFlow.value.lectureId)

        player.playAt("lec_B", missingFile.absolutePath, 1_000L)
        assertEquals("lec_B", player.progressFlow.value.lectureId)
        assertFalse(player.progressFlow.value.isPlaying)
        assertEquals("Audio file unavailable", player.errorFlow.value?.message)
    }

    @Test
    fun asyncLooperPlayAtBeforeDrainEmitsIsPlayingTrue() = runTest {
        val fileA = createAudioFile("async_play.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_async", fileA.absolutePath, 5_000L)
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_async", player.progressFlow.value.lectureId)

        engine.drain()
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals(4_920L, player.progressFlow.value.positionMs)
        assertEquals(60_000L, player.progressFlow.value.durationMs)
    }

    @Test
    fun asyncLooperRapidPlayAtSameFileBeforeDrainIssuesSingleLoadAndPlay() = runTest {
        val fileA = createAudioFile("async_rapid.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_1", fileA.absolutePath, 5_000L)
        player.playAt("lec_1", fileA.absolutePath, 15_000L)

        assertEquals(1, engine.loadRequestCount)
        assertTrue(player.progressFlow.value.isPlaying)

        engine.drain()
        assertEquals(1, engine.loadRequestCount)
        assertEquals(14_920L, engine.currentPositionMs())
        assertEquals(14_920L, player.progressFlow.value.positionMs)
        assertTrue(player.progressFlow.value.isPlaying)
    }

    @Test
    fun asyncLooperPlayAtThenImmediateSeekToBeforeDrainResolvesTargetPositionOnReady() = runTest {
        val fileA = createAudioFile("async_seek.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_1", fileA.absolutePath, 1_000L)
        player.seekTo(20_000L)

        engine.drain()
        assertEquals(20_000L, engine.currentPositionMs())
        assertEquals(20_000L, player.progressFlow.value.positionMs)
    }

    @Test
    fun asyncLooperPlayAtThenImmediateSetPlaybackSpeedBeforeDrainAppliesSpeedOnReady() = runTest {
        val fileA = createAudioFile("async_speed.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_1", fileA.absolutePath, 1_000L)
        player.setPlaybackSpeed(1.5f)
        assertEquals(1.5f, player.progressFlow.value.speed)

        engine.drain()
        assertEquals(1.5f, engine.appliedSpeed)
        assertEquals(1.5f, player.progressFlow.value.speed)
    }

    @Test
    fun asyncLooperPlayAtThenImmediateTogglePlayPauseBeforeDrainPausesOnReady() = runTest {
        val fileA = createAudioFile("async_pause.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_1", fileA.absolutePath, 1_000L)
        player.togglePlayPause()
        assertFalse(player.progressFlow.value.isPlaying)

        engine.drain()
        assertFalse(engine.isPlaying())
        assertFalse(player.progressFlow.value.isPlaying)
    }

    @Test
    fun staleEngineCallbacksAfterStopDoNotResurrectPlaybackOrProgress() = runTest(StandardTestDispatcher()) {
        val fileA = createAudioFile("stale_stop.ogg")
        var capturedListener: PlayerEngine.Listener? = null
        val engine = object : PlayerEngine {
            private var playing = false
            private var state = EnginePlaybackState.IDLE
            private var pos = 0L
            private var dur = 0L

            override fun setListener(listener: PlayerEngine.Listener?) {
                capturedListener = listener
            }

            override fun loadAndPlay(audioPath: String, startMs: Long, speed: Float) {
                state = EnginePlaybackState.READY
                playing = true
                dur = 60_000L
                pos = startMs.coerceIn(0L, dur)
                capturedListener?.onStateChanged(state, pos, dur)
                capturedListener?.onIsPlayingChanged(true, pos, dur)
            }

            override fun play() { playing = true }
            override fun pause() { playing = false }
            override fun stop() {
                // Simulate async ExoPlayer: stop() is posted to looper, so state isn't cleared yet
            }
            override fun seekTo(positionMs: Long) { pos = positionMs }
            override fun setPlaybackSpeed(speed: Float) {}
            override fun currentPositionMs(): Long = pos
            override fun durationMs(): Long = dur
            override fun playbackState(): EnginePlaybackState = state
            override fun isPlaying(): Boolean = playing
            override fun release() {}
        }
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_A", fileA.absolutePath, 5_000L)
        assertTrue(player.progressFlow.value.isPlaying)

        player.stop()
        assertFalse(player.progressFlow.value.isPlaying)
        assertNull(player.progressFlow.value.lectureId)

        // Simulate stale queued Main-Looper callbacks arriving ahead of stop() runnable
        capturedListener?.onStateChanged(EnginePlaybackState.READY, 5_200L, 60_000L)
        capturedListener?.onIsPlayingChanged(true, 5_400L, 60_000L)
        capturedListener?.onError("Audio file unavailable")

        assertFalse(player.progressFlow.value.isPlaying)
        assertEquals(0L, player.progressFlow.value.positionMs)
        assertEquals(0L, player.progressFlow.value.durationMs)
        assertNull(player.progressFlow.value.lectureId)
        assertNull(player.errorFlow.value)

        advanceTimeBy(500L)
        runCurrent()
        assertFalse(player.progressFlow.value.isPlaying)
        assertEquals(0L, player.progressFlow.value.positionMs)
    }

    @Test
    fun asyncLooperTogglePlayPauseResumeFromReadyPausedEmitsIsPlayingTrueBeforeDrain() = runTest(StandardTestDispatcher()) {
        val fileA = createAudioFile("async_resume.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_1", fileA.absolutePath, 5_000L)
        engine.drain()
        assertTrue(player.progressFlow.value.isPlaying)

        player.togglePlayPause()
        engine.drain()
        assertFalse(player.progressFlow.value.isPlaying)

        // Resume from READY + paused before looper drain must immediately emit isPlaying = true
        player.togglePlayPause()
        assertTrue(player.progressFlow.value.isPlaying)

        engine.drain()
        assertTrue(player.progressFlow.value.isPlaying)
        engine.seekTo(12_000L)
        engine.drain()
        advanceTimeBy(Media3LecturePlayer.DEFAULT_POLL_INTERVAL_MS)
        runCurrent()
        assertEquals(12_000L, player.progressFlow.value.positionMs)
    }

    @Test
    fun asyncLooperGatedEngineDropsStaleFileACallbacksDuringSwitchToFileB() = runTest(StandardTestDispatcher()) {
        val fileA = createAudioFile("switch_a.ogg")
        val fileB = createAudioFile("switch_b.ogg")
        val engine = AsyncLooperPlayerEngine(simulatedDurationMs = 60_000L, mirrorCachedSnapshots = true)
        val player = Media3LecturePlayer(engine = engine, scope = backgroundScope)

        player.playAt("lec_A", fileA.absolutePath, 5_000L)
        engine.drain()
        assertEquals("lec_A", player.progressFlow.value.lectureId)

        // Switch to fileB off-looper; queued fileA callbacks arrive on looper before fileB runnable
        engine.simulatedDurationMs = 90_000L
        player.playAt("lec_B", fileB.absolutePath, 10_000L)
        engine.emitQueuedLooperStateChanged(EnginePlaybackState.READY, 5_200L, 60_000L)
        engine.emitQueuedLooperStateChanged(EnginePlaybackState.ENDED, 60_000L, 60_000L)
        engine.emitQueuedLooperError(Media3LecturePlayer.ERROR_UNAVAILABLE)

        // Stale fileA error/ended must not poison lec_B
        assertNull(player.errorFlow.value)
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_B", player.progressFlow.value.lectureId)

        engine.drain()
        assertNull(player.errorFlow.value)
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_B", player.progressFlow.value.lectureId)
        assertEquals(9_920L, player.progressFlow.value.positionMs)
        assertEquals(90_000L, player.progressFlow.value.durationMs)
    }

    @Test
    fun forwardsSanitizedMetadataFallsBackToDefaultsAndUpdatesWithoutReloading() = runTest {
        val fileA = createAudioFile("meta_a.ogg")
        val fileB = createAudioFile("meta_b.ogg")
        val (player, engine) = createPlayer(this)

        // 5-arg overload sanitizes emojis/newlines and forwards clean title + artist
        player.playAt(
            lectureId = "lec_a",
            audioPath = fileA.absolutePath,
            startMs = 2_000L,
            lectureTitle = "  Week 4:\nBalanced Trees \uD83C\uDF3F ",
            courseTitle = "Data Structures \uD83D\uDD25",
        )
        assertEquals(1, engine.loadCount)
        assertEquals(
            PlaybackMediaMetadata(title = "Week 4: Balanced Trees", artist = "Data Structures"),
            engine.lastMetadata,
        )

        // Plain 3-arg LecturePlayer seek on the same file preserves existing metadata
        val port: LecturePlayer = player
        port.playAt("lec_a", fileA.absolutePath, 10_000L)
        assertEquals(1, engine.loadCount)
        assertEquals(0, engine.metadataUpdateCount)
        assertEquals("Week 4: Balanced Trees", engine.lastMetadata?.title)

        // 5-arg call on same file with updated title updates metadata without reloading
        player.playAt(
            lectureId = "lec_a",
            audioPath = fileA.absolutePath,
            startMs = 15_000L,
            lectureTitle = "AVL Rotations",
            courseTitle = null,
        )
        assertEquals(1, engine.loadCount)
        assertEquals(1, engine.metadataUpdateCount)
        assertEquals(
            PlaybackMediaMetadata(title = "AVL Rotations", artist = "Keyleaf"),
            engine.lastMetadata,
        )

        // stop() resets metadata; next 3-arg playAt uses clean defaults ("Lecture" / "Keyleaf")
        player.stop()
        port.playAt("lec_b", fileB.absolutePath, 500L)
        assertEquals(2, engine.loadCount)
        assertEquals(PlaybackMediaMetadata.DEFAULT, engine.lastMetadata)

        // setMediaMetadata live-updates an active track without leaking onto next 3-arg playAt switch (M3)
        player.setMediaMetadata("Graphs & Shortest Paths", "Algorithms")
        assertEquals(2, engine.metadataUpdateCount)
        assertEquals(
            PlaybackMediaMetadata(title = "Graphs & Shortest Paths", artist = "Algorithms"),
            engine.lastMetadata,
        )
        port.playAt("lec_a", fileA.absolutePath, 100L)
        assertEquals(3, engine.loadCount)
        assertEquals(PlaybackMediaMetadata.DEFAULT, engine.lastMetadata)

        // When stopped (no active track), setMediaMetadata applies to the next 3-arg playAt and is then consumed
        player.stop()
        player.setMediaMetadata("Dynamic Programming", "Algorithms")
        port.playAt("lec_b", fileB.absolutePath, 100L)
        assertEquals(4, engine.loadCount)
        assertEquals(
            PlaybackMediaMetadata(title = "Dynamic Programming", artist = "Algorithms"),
            engine.lastMetadata,
        )
        player.stop()
        player.setMediaMetadata("   ", "\uD83C\uDFA7")
        port.playAt("lec_a", fileA.absolutePath, 100L)
        assertEquals(
            PlaybackMediaMetadata(title = "Lecture", artist = "Keyleaf"),
            engine.lastMetadata,
        )
    }

    @Test
    fun externalStopAndDisconnectClearSessionSoSameLectureReloadsCleanly() = runTest {
        val fileA = createAudioFile("reconnect_a.ogg")
        val engine = FakePlayerEngine()
        val (player, _) = createPlayer(this, engine)

        // 1. External COMMAND_STOP transitions READY -> IDLE: clears lectureId & active file so same lecture reloads
        player.playAt("lec_a", fileA.absolutePath, 5_000L, "Trees", "CS 201")
        assertEquals(1, engine.loadCount)
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_a", player.progressFlow.value.lectureId)

        engine.emitExternalStop()
        assertFalse(player.progressFlow.value.isPlaying)
        assertNull(player.progressFlow.value.lectureId)
        assertEquals(0L, player.progressFlow.value.positionMs)

        player.playAt("lec_a", fileA.absolutePath, 3_000L, "Trees", "CS 201")
        assertEquals(2, engine.loadCount, "Same lecture must reload via loadAndPlay after external stop")
        assertTrue(player.progressFlow.value.isPlaying)
        assertEquals("lec_a", player.progressFlow.value.lectureId)

        // 2. Disconnect while awaitingLoad == true clears awaitingLoad and resets isPlaying = false
        val bufferingEngine = FakePlayerEngine().apply { autoReadyOnLoad = false }
        val (bufferingPlayer, _) = createPlayer(this, bufferingEngine)
        bufferingPlayer.playAt("lec_a", fileA.absolutePath, 1_000L, "Trees", "CS 201")
        assertTrue(bufferingPlayer.progressFlow.value.isPlaying)
        assertEquals(1, bufferingEngine.loadCount)

        bufferingEngine.emitDisconnected()
        assertFalse(bufferingPlayer.progressFlow.value.isPlaying)
        assertNull(bufferingPlayer.progressFlow.value.lectureId)
        assertEquals(0L, bufferingPlayer.progressFlow.value.positionMs)

        // Replaying the same lecture reloads cleanly
        bufferingPlayer.playAt("lec_a", fileA.absolutePath, 2_000L, "Trees", "CS 201")
        assertEquals(2, bufferingEngine.loadCount)
        assertTrue(bufferingPlayer.progressFlow.value.isPlaying)
    }
}
