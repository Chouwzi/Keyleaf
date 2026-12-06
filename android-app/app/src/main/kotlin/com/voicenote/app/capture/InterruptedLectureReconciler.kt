package com.voicenote.app.capture

import android.annotation.SuppressLint
import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import com.voicenote.app.bridge.SessionStateStore
import com.voicenote.app.worker.OutboxDrainScheduler
import com.voicenote.core.model.AbnormalTerminationInfo
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.CancellationException

data class AbnormalProcessExit(
    val timestampMs: Long,
    val reasonCode: Int,
    val description: String,
)

data class ReconciliationReport(
    val reconciledLectureIds: List<String>,
    val enqueuedOutboxDrain: Boolean,
    val shouldShowOemRecoveryGuidance: Boolean,
    val abnormalTermination: AbnormalTerminationInfo? = null,
)

fun interface AbnormalExitProvider {
    fun latestAbnormalExit(): AbnormalProcessExit?
}

class AndroidAbnormalExitProvider(
    private val context: Context,
) : AbnormalExitProvider {

    override fun latestAbnormalExit(): AbnormalProcessExit? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
            return null
        }
        val activityManager = context.getSystemService(ActivityManager::class.java) ?: return null
        val reasons = runCatching {
            activityManager.getHistoricalProcessExitReasons(context.packageName, 0, MAX_EXIT_REASONS)
        }.getOrNull().orEmpty()

        val latest = reasons
            .asSequence()
            .filter { info -> isAbnormalBackgroundKillReason(info.reason) }
            .maxByOrNull { info -> info.timestamp }
            ?: return null

        return AbnormalProcessExit(
            timestampMs = latest.timestamp,
            reasonCode = latest.reason,
            description = latest.description.orEmpty(),
        )
    }

    companion object {
        private const val MAX_EXIT_REASONS = 5

        @SuppressLint("InlinedApi")
        internal fun isAbnormalBackgroundKillReason(reasonCode: Int): Boolean =
            when (reasonCode) {
                ApplicationExitInfo.REASON_LOW_MEMORY,
                ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE,
                ApplicationExitInfo.REASON_ANR,
                ApplicationExitInfo.REASON_CRASH,
                ApplicationExitInfo.REASON_FREEZER,
                ApplicationExitInfo.REASON_OTHER,
                -> true
                else -> false
            }
    }
}

class InterruptedLectureReconciler(
    private val repository: NotebookRepository,
    private val isActivelyCapturing: (String) -> Boolean,
    private val outboxDrainScheduler: OutboxDrainScheduler,
    private val sessionStateStore: SessionStateStore,
    private val abnormalExitProvider: AbnormalExitProvider,
    private val reconcileBeforeTimestampMs: Long = Long.MAX_VALUE,
) {

    suspend fun reconcile(): ReconciliationReport {
        val reconciledIds = mutableListOf<String>()
        var needsOutboxDrain = false

        val courses = repository.listCourses()
        for (course in courses) {
            val lectures = repository.listLectures(course.id)
            for (lecture in lectures) {
                val isInterruptedStatus = lecture.status == LectureStatus.RECORDING ||
                    lecture.status == LectureStatus.PAUSED
                if (
                    !isInterruptedStatus ||
                    isActivelyCapturing(lecture.id) ||
                    lecture.startedAt >= reconcileBeforeTimestampMs
                ) {
                    continue
                }

                val pendingChunks = repository.listPendingChunks(lecture.id)
                val recoveredDurationMs = maxOf(
                    lecture.durationMs,
                    pendingChunks.maxOfOrNull { it.endMs } ?: 0L,
                )
                repository.updateLectureStatus(
                    lectureId = lecture.id,
                    status = LectureStatus.COMPLETED,
                    durationMs = recoveredDurationMs,
                )
                reconciledIds.add(lecture.id)

                if (pendingChunks.isNotEmpty()) {
                    needsOutboxDrain = true
                } else if (!needsOutboxDrain) {
                    val hasDrafts = runCatching {
                        repository.getLectureSnapshot(lecture.id)
                            .blocks
                            .any { it.status == BlockStatus.DRAFT }
                    }.getOrElse { t ->
                        if (t is CancellationException) throw t
                        false
                    }
                    if (hasDrafts) {
                        needsOutboxDrain = true
                    }
                }
            }
        }

        if (needsOutboxDrain) {
            outboxDrainScheduler.enqueueDrain()
        }

        var shouldShowOemRecovery = false
        var abnormalTermination: AbnormalTerminationInfo? = null
        if (reconciledIds.isNotEmpty()) {
            val abnormalExit = runCatching { abnormalExitProvider.latestAbnormalExit() }.getOrNull()
            if (abnormalExit != null && abnormalExit.timestampMs > sessionStateStore.lastAcknowledgedExitTimestampMs) {
                sessionStateStore.lastAcknowledgedExitTimestampMs = abnormalExit.timestampMs
                shouldShowOemRecovery = true
                abnormalTermination = AbnormalTerminationInfo(
                    occurredAtMs = abnormalExit.timestampMs.coerceAtLeast(0L),
                    lectureId = reconciledIds.lastOrNull(),
                    reason = "Interrupted in background",
                    oemGuidanceAvailable = true,
                )
            }
        }

        return ReconciliationReport(
            reconciledLectureIds = reconciledIds,
            enqueuedOutboxDrain = needsOutboxDrain,
            shouldShowOemRecoveryGuidance = shouldShowOemRecovery,
            abnormalTermination = abnormalTermination,
        )
    }
}
