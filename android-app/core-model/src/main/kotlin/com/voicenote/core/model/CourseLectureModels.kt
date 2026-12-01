package com.voicenote.core.model

import kotlinx.serialization.Serializable

@Serializable
data class Course(
    val id: String,
    val title: String,
    val colorHex: String,
    val glossaryHint: String = "",
    val createdAt: Long,
    val updatedAt: Long,
) {
    init {
        require(id.isNotBlank()) { "Course id must not be blank" }
        require(title.isNotBlank()) { "Course title must not be blank" }
        require(colorHex.isNotBlank()) { "Course colorHex must not be blank" }
    }
}

@Serializable
enum class LectureStatus {
    RECORDING,
    PAUSED,
    COMPLETED,
}

@Serializable
data class Lecture(
    val id: String,
    val courseId: String,
    val title: String,
    val startedAt: Long,
    val endedAt: Long? = null,
    val durationMs: Long = 0L,
    val audioPath: String,
    val status: LectureStatus,
) {
    init {
        require(id.isNotBlank()) { "Lecture id must not be blank" }
        require(courseId.isNotBlank()) { "Lecture courseId must not be blank" }
        require(title.isNotBlank()) { "Lecture title must not be blank" }
        require(durationMs >= 0L) { "Lecture durationMs must be non-negative" }
        require(endedAt == null || endedAt >= startedAt) {
            "Lecture endedAt must not precede startedAt"
        }
    }
}

@Serializable
data class LectureSnapshot(
    val lecture: Lecture,
    val blocks: List<NoteBlock>,
    val latestRevision: Long,
    val pendingOutboxCount: Int,
) {
    init {
        require(latestRevision >= 0L) { "latestRevision must be non-negative" }
        require(pendingOutboxCount >= 0) { "pendingOutboxCount must be non-negative" }
    }
}
