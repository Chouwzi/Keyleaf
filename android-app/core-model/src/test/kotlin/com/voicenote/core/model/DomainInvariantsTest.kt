package com.voicenote.core.model

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class DomainInvariantsTest {

    @Test
    fun courseRejectsBlankIdTitleOrColor() {
        assertFailsWith<IllegalArgumentException> {
            Course(
                id = "",
                title = "Algorithms",
                colorHex = "#2563EB",
                createdAt = 100L,
                updatedAt = 100L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            Course(
                id = "c_1",
                title = "   ",
                colorHex = "#2563EB",
                createdAt = 100L,
                updatedAt = 100L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            Course(
                id = "c_1",
                title = "Algorithms",
                colorHex = "",
                createdAt = 100L,
                updatedAt = 100L,
            )
        }
    }

    @Test
    fun lectureRejectsNegativeDurationOrEndedBeforeStarted() {
        assertFailsWith<IllegalArgumentException> {
            Lecture(
                id = "l_1",
                courseId = "c_1",
                title = "Lecture 1",
                startedAt = 1000L,
                endedAt = null,
                durationMs = -1L,
                audioPath = "/data/lecture.ogg",
                status = LectureStatus.RECORDING,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            Lecture(
                id = "l_1",
                courseId = "c_1",
                title = "Lecture 1",
                startedAt = 1000L,
                endedAt = 999L,
                durationMs = 0L,
                audioPath = "/data/lecture.ogg",
                status = LectureStatus.COMPLETED,
            )
        }
    }

    @Test
    fun lectureSnapshotRejectsNegativeRevisionOrPendingCount() {
        val lecture = Lecture(
            id = "l_1",
            courseId = "c_1",
            title = "Lecture 1",
            startedAt = 1000L,
            audioPath = "/data/lecture.ogg",
            status = LectureStatus.RECORDING,
        )
        assertFailsWith<IllegalArgumentException> {
            LectureSnapshot(lecture = lecture, blocks = emptyList(), latestRevision = -1L, pendingOutboxCount = 0)
        }
        assertFailsWith<IllegalArgumentException> {
            LectureSnapshot(lecture = lecture, blocks = emptyList(), latestRevision = 0L, pendingOutboxCount = -1)
        }
    }

    @Test
    fun noteBlockRejectsInvalidIdsAudioRangeOrRevision() {
        assertFailsWith<IllegalArgumentException> {
            NoteBlock(
                id = "",
                lectureId = "l_1",
                sortKey = "a0",
                type = BlockType.PARAGRAPH,
                contentMd = "hello",
                audioStartMs = 0L,
                audioEndMs = 1000L,
                updatedAt = 1000L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            NoteBlock(
                id = "b_1",
                lectureId = "l_1",
                sortKey = " ",
                type = BlockType.PARAGRAPH,
                contentMd = "hello",
                audioStartMs = 0L,
                audioEndMs = 1000L,
                updatedAt = 1000L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            NoteBlock(
                id = "b_1",
                lectureId = "l_1",
                sortKey = "a0",
                type = BlockType.PARAGRAPH,
                contentMd = "hello",
                audioStartMs = 500L,
                audioEndMs = 400L,
                updatedAt = 1000L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            NoteBlock(
                id = "b_1",
                lectureId = "l_1",
                sortKey = "a0",
                type = BlockType.PARAGRAPH,
                contentMd = "hello",
                audioStartMs = 0L,
                audioEndMs = 1000L,
                revision = 0L,
                updatedAt = 1000L,
            )
        }
    }

    @Test
    fun segmentReadyEventRejectsInvalidOverlapOrRange() {
        assertFailsWith<IllegalArgumentException> {
            SegmentReadyEvent(
                lectureId = "l_1",
                seq = 0L,
                filePath = "/tmp/chunk_0.ogg",
                startMs = 0L,
                endMs = 5000L,
                overlapMs = 501,
                byteSize = 1024L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            SegmentReadyEvent(
                lectureId = "l_1",
                seq = 0L,
                filePath = "/tmp/chunk_0.ogg",
                startMs = 5000L,
                endMs = 4000L,
                overlapMs = 0,
                byteSize = 1024L,
            )
        }
    }

    @Test
    fun chunkOutboxItemRejectsNegativeSeqRetryOrOverlap() {
        assertFailsWith<IllegalArgumentException> {
            ChunkOutboxItem(
                id = "ch_1",
                lectureId = "l_1",
                seq = -1L,
                filePath = "/data/chunk_0.ogg",
                startMs = 0L,
                endMs = 1000L,
                createdAt = 1000L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ChunkOutboxItem(
                id = "ch_1",
                lectureId = "l_1",
                seq = 0L,
                filePath = "/data/chunk_0.ogg",
                startMs = 0L,
                endMs = 1000L,
                retryCount = -1,
                createdAt = 1000L,
            )
        }
        assertFailsWith<IllegalArgumentException> {
            ChunkOutboxItem(
                id = "ch_1",
                lectureId = "l_1",
                seq = 0L,
                filePath = "/data/chunk_0.ogg",
                startMs = 0L,
                endMs = 1000L,
                overlapMs = -5,
                createdAt = 1000L,
            )
        }
    }

    @Test
    fun playbackProgressRejectsNonPositiveSpeedOrNegativePositions() {
        assertFailsWith<IllegalArgumentException> {
            PlaybackProgress(positionMs = -1L, durationMs = 1000L, speed = 1.0f)
        }
        assertFailsWith<IllegalArgumentException> {
            PlaybackProgress(positionMs = 0L, durationMs = -10L, speed = 1.0f)
        }
        assertFailsWith<IllegalArgumentException> {
            PlaybackProgress(positionMs = 0L, durationMs = 1000L, speed = 0f)
        }
    }

    @Test
    fun appSettingsToStringMasksSecrets() {
        val settings = AppSettings(
            baseUrl = "https://notes.example.com/v1",
            apiKey = "super-secret-api-key",
            liveModel = "gemini-4-hydrogen-low",
            consolidatorModel = "gemini-4-hydrogen-medium",
            cfAccessClientId = "cf-client-id-123",
            cfAccessClientSecret = "cf-secret-xyz",
            theme = AppTheme.DARK,
        )
        val rendered = settings.toString()
        assertFalse(rendered.contains("super-secret-api-key"))
        assertFalse(rendered.contains("cf-secret-xyz"))
        assertTrue(rendered.contains("***"))
        assertTrue(rendered.contains("https://notes.example.com/v1"))
    }

    @Test
    fun wireEnumsRoundTripAndRejectUnknownValues() {
        for (type in BlockType.entries) {
            assertEquals(type, BlockType.fromWire(type.wireName))
        }
        assertFailsWith<IllegalArgumentException> { BlockType.fromWire("unknown_type") }

        for (status in BlockStatus.entries) {
            assertEquals(status, BlockStatus.fromWire(status.wireName))
        }
        assertFailsWith<IllegalArgumentException> { BlockStatus.fromWire("unknown_status") }

        for (kind in CalloutKind.entries) {
            assertEquals(kind, CalloutKind.fromWire(kind.wireName))
        }
        assertFailsWith<IllegalArgumentException> { CalloutKind.fromWire("unknown_kind") }
    }
}
