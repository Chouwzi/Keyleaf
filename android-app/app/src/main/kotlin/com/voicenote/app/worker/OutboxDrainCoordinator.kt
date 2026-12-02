package com.voicenote.app.worker

import com.voicenote.aipipeline.LecturePatchPipeline
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.port.NotebookRepository
import kotlinx.coroutines.CancellationException

enum class DrainOutcome {
    SUCCESS,
    RETRY,
}

fun interface OutboxDrainScheduler {
    fun enqueueDrain()
}

class OutboxDrainCoordinator(
    private val repository: NotebookRepository,
    private val pipeline: LecturePatchPipeline,
    private val isActivelyCapturing: (String) -> Boolean = { false },
) {
    suspend fun drainAllPending(): DrainOutcome {
        val courses = repository.listCourses()
        val nonActiveLectures = courses.flatMap { course ->
            repository.listLectures(course.id)
        }.filter { lecture ->
            !isActivelyCapturing(lecture.id)
        }

        for (lecture in nonActiveLectures) {
            try {
                val hasPending = repository.listPendingChunks(lecture.id).isNotEmpty()
                if (hasPending) {
                    if (lecture.status == LectureStatus.COMPLETED) {
                        pipeline.finalizeLecture(lecture.id)
                    } else {
                        pipeline.drainOutboxOnce(lecture.id)
                    }
                } else if (lecture.status == LectureStatus.COMPLETED) {
                    val snapshot = repository.getLectureSnapshot(lecture.id)
                    if (snapshot.blocks.any { it.status == BlockStatus.DRAFT }) {
                        pipeline.finalizeLecture(lecture.id)
                    }
                }
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Throwable) {
                // Retry on next WorkManager pass if any pending items remain
            }
        }

        val hasRemaining = nonActiveLectures.any { lecture ->
            repository.listPendingChunks(lecture.id).isNotEmpty() ||
                (lecture.status == LectureStatus.COMPLETED &&
                    runCatching {
                        repository.getLectureSnapshot(lecture.id).blocks.any { it.status == BlockStatus.DRAFT }
                    }.getOrElse { t ->
                        if (t is CancellationException) throw t
                        false
                    })
        }
        return if (hasRemaining) DrainOutcome.RETRY else DrainOutcome.SUCCESS
    }
}
