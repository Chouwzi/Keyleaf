package com.voicenote.app.capture

import android.app.ApplicationExitInfo
import com.voicenote.app.bridge.KeyValueStorage
import com.voicenote.app.bridge.SessionStateStore
import com.voicenote.app.service.CaptureNotificationCopy
import com.voicenote.core.testutil.InMemoryNotebookRepository
import com.voicenote.app.worker.OutboxDrainScheduler
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.test.runTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class InterruptedLectureReconcilerTest {

    @Test
    fun reconcilesStaleRecordingAndPausedLecturesAndSchedulesDrainWhenChunksPending() = runTest {
        val repository = InMemoryNotebookRepository()
        val course = repository.createCourse("Operating Systems", "#2563EB", "")

        val staleRecording = repository.createLecture(course.id, "Lecture 1", "/tmp/l1/master.ogg")
        repository.enqueueAudioChunk(
            lectureId = staleRecording.id,
            seq = 0L,
            filePath = "/tmp/l1/chunk_0.ogg",
            startMs = 0L,
            endMs = 12_500L,
            overlapMs = 0,
        )

        val stalePaused = repository.createLecture(course.id, "Lecture 2", "/tmp/l2/master.ogg")
        repository.updateLectureStatus(stalePaused.id, LectureStatus.PAUSED, 45_000L)

        val activeRecording = repository.createLecture(course.id, "Lecture 3", "/tmp/l3/master.ogg")

        val alreadyCompleted = repository.createLecture(course.id, "Lecture 4", "/tmp/l4/master.ogg")
        repository.updateLectureStatus(alreadyCompleted.id, LectureStatus.COMPLETED, 90_000L)

        var drainInvocations = 0
        val reconciler = InterruptedLectureReconciler(
            repository = repository,
            isActivelyCapturing = { lectureId -> lectureId == activeRecording.id },
            outboxDrainScheduler = OutboxDrainScheduler { drainInvocations += 1 },
            sessionStateStore = SessionStateStore(InMemoryKeyValueStorage()),
            abnormalExitProvider = AbnormalExitProvider { null },
        )

        val report = reconciler.reconcile()

        assertEquals(
            setOf(staleRecording.id, stalePaused.id),
            report.reconciledLectureIds.toSet(),
        )
        assertTrue(report.enqueuedOutboxDrain)
        assertFalse(report.shouldShowOemRecoveryGuidance)
        assertEquals(1, drainInvocations)

        assertEquals(LectureStatus.COMPLETED, repository.getLectureSnapshot(staleRecording.id).lecture.status)
        assertEquals(12_500L, repository.getLectureSnapshot(staleRecording.id).lecture.durationMs)
        assertEquals(LectureStatus.COMPLETED, repository.getLectureSnapshot(stalePaused.id).lecture.status)
        assertEquals(45_000L, repository.getLectureSnapshot(stalePaused.id).lecture.durationMs)
        assertEquals(LectureStatus.RECORDING, repository.getLectureSnapshot(activeRecording.id).lecture.status)
        assertEquals(LectureStatus.COMPLETED, repository.getLectureSnapshot(alreadyCompleted.id).lecture.status)
    }

    @Test
    fun triggersOemRecoveryOnceOnlyWhenBothStaleLectureAndNewAbnormalExitExist() = runTest {
        val repository = InMemoryNotebookRepository()
        val course = repository.createCourse("Compilers", "#10B981", "")
        val staleLecture = repository.createLecture(course.id, "Lecture 1", "/tmp/c1/master.ogg")

        val storage = InMemoryKeyValueStorage()
        val sessionStateStore = SessionStateStore(storage)
        assertEquals(0L, sessionStateStore.lastAcknowledgedExitTimestampMs)

        val abnormalExit = AbnormalProcessExit(
            timestampMs = 5_000L,
            reasonCode = ApplicationExitInfo.REASON_LOW_MEMORY,
            description = "lmkd kill",
        )
        val reconciler = InterruptedLectureReconciler(
            repository = repository,
            isActivelyCapturing = { false },
            outboxDrainScheduler = OutboxDrainScheduler {},
            sessionStateStore = sessionStateStore,
            abnormalExitProvider = AbnormalExitProvider { abnormalExit },
        )

        val firstReport = reconciler.reconcile()
        assertEquals(listOf(staleLecture.id), firstReport.reconciledLectureIds)
        assertTrue(firstReport.shouldShowOemRecoveryGuidance)
        assertEquals(5_000L, sessionStateStore.lastAcknowledgedExitTimestampMs)

        // Seed another stale lecture, but keep the same already-acknowledged exit timestamp
        val secondStaleLecture = repository.createLecture(course.id, "Lecture 2", "/tmp/c2/master.ogg")
        val secondReport = reconciler.reconcile()
        assertEquals(listOf(secondStaleLecture.id), secondReport.reconciledLectureIds)
        assertFalse(secondReport.shouldShowOemRecoveryGuidance)
        assertEquals(5_000L, sessionStateStore.lastAcknowledgedExitTimestampMs)
    }

    @Test
    fun doesNotTriggerOemRecoveryWhenNoStaleLectureWasInterrupted() = runTest {
        val repository = InMemoryNotebookRepository()
        val course = repository.createCourse("Algorithms", "#F59E0B", "")
        val completed = repository.createLecture(course.id, "Lecture 1", "/tmp/a1/master.ogg")
        repository.updateLectureStatus(completed.id, LectureStatus.COMPLETED, 30_000L)

        val sessionStateStore = SessionStateStore(InMemoryKeyValueStorage())
        val reconciler = InterruptedLectureReconciler(
            repository = repository,
            isActivelyCapturing = { false },
            outboxDrainScheduler = OutboxDrainScheduler {},
            sessionStateStore = sessionStateStore,
            abnormalExitProvider = AbnormalExitProvider {
                AbnormalProcessExit(
                    timestampMs = 9_000L,
                    reasonCode = ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE,
                    description = "background battery restriction",
                )
            },
        )

        val report = reconciler.reconcile()
        assertTrue(report.reconciledLectureIds.isEmpty())
        assertFalse(report.enqueuedOutboxDrain)
        assertFalse(report.shouldShowOemRecoveryGuidance)
        assertEquals(0L, sessionStateStore.lastAcknowledgedExitTimestampMs)
    }

    @Test
    fun skipsLecturesStartedAtOrAfterProcessStartEvenWhenNotYetMarkedActive() = runTest {
        val delegate = InMemoryNotebookRepository()
        val course = delegate.createCourse("Distributed Systems", "#6366F1", "")
        val priorProcessLecture = delegate.createLecture(course.id, "Prior Lecture", "/tmp/p1/master.ogg")
        val exactBoundaryLecture = delegate.createLecture(course.id, "Boundary Lecture", "/tmp/p2/master.ogg")
        val currentProcessLecture = delegate.createLecture(course.id, "Current Lecture", "/tmp/p3/master.ogg")

        val startedAtOverrides = mapOf(
            priorProcessLecture.id to 500L,
            exactBoundaryLecture.id to 1_000L,
            currentProcessLecture.id to 1_500L,
        )
        val repository = object : NotebookRepository by delegate {
            override suspend fun listLectures(courseId: String): List<Lecture> =
                delegate.listLectures(courseId).map { lecture ->
                    startedAtOverrides[lecture.id]?.let { ts -> lecture.copy(startedAt = ts) } ?: lecture
                }
        }

        val reconciler = InterruptedLectureReconciler(
            repository = repository,
            isActivelyCapturing = { false },
            outboxDrainScheduler = OutboxDrainScheduler {},
            sessionStateStore = SessionStateStore(InMemoryKeyValueStorage()),
            abnormalExitProvider = AbnormalExitProvider { null },
            reconcileBeforeTimestampMs = 1_000L,
        )

        val report = reconciler.reconcile()

        assertEquals(listOf(priorProcessLecture.id), report.reconciledLectureIds)
        assertEquals(LectureStatus.COMPLETED, delegate.getLectureSnapshot(priorProcessLecture.id).lecture.status)
        assertEquals(LectureStatus.RECORDING, delegate.getLectureSnapshot(exactBoundaryLecture.id).lecture.status)
        assertEquals(LectureStatus.RECORDING, delegate.getLectureSnapshot(currentProcessLecture.id).lecture.status)
    }

    @Test
    fun classifiesAbnormalBackgroundKillReasonsAndUsesCleanUserFacingCopy() {
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_LOW_MEMORY))
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE))
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_ANR))
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_CRASH))
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_FREEZER))
        assertTrue(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_OTHER))
        assertFalse(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_EXIT_SELF))
        assertFalse(AndroidAbnormalExitProvider.isAbnormalBackgroundKillReason(ApplicationExitInfo.REASON_USER_REQUESTED))

        val bannedTerms = listOf(
            Regex("""\bVAD\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSQLite\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOutbox\b""", RegexOption.IGNORE_CASE),
            Regex("""\bRoom\b""", RegexOption.IGNORE_CASE),
            Regex("""\bNDK\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOpus\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWorkManager\b""", RegexOption.IGNORE_CASE),
            Regex("""\bCAS\b""", RegexOption.IGNORE_CASE),
            Regex("""\bTipTap\b""", RegexOption.IGNORE_CASE),
            Regex("""\bProseMirror\b""", RegexOption.IGNORE_CASE),
            Regex("""[\uD83C-\uDBFF\uDC00-\uDFFF]"""),
        )
        listOf(
            CaptureNotificationCopy.OEM_RECOVERY_TITLE,
            CaptureNotificationCopy.OEM_RECOVERY_TEXT,
        ).forEach { copy ->
            assertTrue(copy.isNotBlank())
            for (pattern in bannedTerms) {
                assertFalse(pattern.containsMatchIn(copy), "Forbidden token $pattern found in: $copy")
            }
        }
    }

    private class InMemoryKeyValueStorage : KeyValueStorage {
        private val map = linkedMapOf<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
    }
}
