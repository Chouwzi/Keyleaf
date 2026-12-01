package com.voicenote.store.db

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import androidx.room.PrimaryKey
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.ChunkOutboxItem
import com.voicenote.core.model.ChunkStatus
import com.voicenote.core.model.Course
import com.voicenote.core.model.Lecture
import com.voicenote.core.model.LectureStatus
import com.voicenote.core.model.NoteBlock

@Entity(tableName = "courses")
internal data class CourseEntity(
    @PrimaryKey val id: String,
    val title: String,
    @ColumnInfo(name = "color_hex") val colorHex: String,
    @ColumnInfo(name = "glossary_hint") val glossaryHint: String,
    @ColumnInfo(name = "created_at") val createdAt: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
) {
    fun toDomain(): Course = Course(
        id = id,
        title = title,
        colorHex = colorHex,
        glossaryHint = glossaryHint,
        createdAt = createdAt,
        updatedAt = updatedAt,
    )

    companion object {
        fun fromDomain(course: Course): CourseEntity = CourseEntity(
            id = course.id,
            title = course.title,
            colorHex = course.colorHex,
            glossaryHint = course.glossaryHint,
            createdAt = course.createdAt,
            updatedAt = course.updatedAt,
        )
    }
}

@Entity(
    tableName = "lectures",
    foreignKeys = [
        ForeignKey(
            entity = CourseEntity::class,
            parentColumns = ["id"],
            childColumns = ["course_id"],
            onDelete = ForeignKey.CASCADE,
        ),
    ],
    indices = [Index(value = ["course_id"])],
)
internal data class LectureEntity(
    @PrimaryKey val id: String,
    @ColumnInfo(name = "course_id") val courseId: String,
    val title: String,
    @ColumnInfo(name = "started_at") val startedAt: Long,
    @ColumnInfo(name = "ended_at") val endedAt: Long?,
    @ColumnInfo(name = "duration_ms") val durationMs: Long,
    @ColumnInfo(name = "audio_path") val audioPath: String,
    val status: String,
    @ColumnInfo(name = "latest_revision") val latestRevision: Long,
) {
    fun toDomain(): Lecture = Lecture(
        id = id,
        courseId = courseId,
        title = title,
        startedAt = startedAt,
        endedAt = endedAt,
        durationMs = durationMs,
        audioPath = audioPath,
        status = LectureStatus.valueOf(status),
    )
}

@Entity(
    tableName = "blocks",
    foreignKeys = [
        ForeignKey(
            entity = LectureEntity::class,
            parentColumns = ["id"],
            childColumns = ["lecture_id"],
            onDelete = ForeignKey.CASCADE,
        ),
    ],
    indices = [
        Index(value = ["lecture_id", "sort_key"]),
        Index(value = ["lecture_id", "status"]),
    ],
)
internal data class BlockEntity(
    @PrimaryKey val id: String,
    @ColumnInfo(name = "lecture_id") val lectureId: String,
    @ColumnInfo(name = "sort_key") val sortKey: String,
    val type: String,
    @ColumnInfo(name = "content_md") val contentMd: String,
    @ColumnInfo(name = "code_lang") val codeLang: String?,
    @ColumnInfo(name = "callout_kind") val calloutKind: String?,
    @ColumnInfo(name = "audio_start_ms") val audioStartMs: Long,
    @ColumnInfo(name = "audio_end_ms") val audioEndMs: Long,
    val status: String,
    @ColumnInfo(name = "superseded_by") val supersededBy: String?,
    val revision: Long,
    @ColumnInfo(name = "updated_at") val updatedAt: Long,
) {
    fun toDomain(): NoteBlock = NoteBlock(
        id = id,
        lectureId = lectureId,
        sortKey = sortKey,
        type = BlockType.fromWire(type),
        contentMd = contentMd,
        codeLang = codeLang,
        calloutKind = calloutKind?.let { CalloutKind.fromWire(it) },
        audioStartMs = audioStartMs,
        audioEndMs = audioEndMs,
        status = BlockStatus.fromWire(status),
        supersededBy = supersededBy,
        revision = revision,
        updatedAt = updatedAt,
    )
}

@Entity(
    tableName = "chunk_outbox",
    foreignKeys = [
        ForeignKey(
            entity = LectureEntity::class,
            parentColumns = ["id"],
            childColumns = ["lecture_id"],
            onDelete = ForeignKey.CASCADE,
        ),
    ],
    indices = [
        Index(value = ["lecture_id", "seq"], unique = true),
        Index(value = ["lecture_id", "status"]),
    ],
)
internal data class ChunkOutboxEntity(
    @PrimaryKey val id: String,
    @ColumnInfo(name = "lecture_id") val lectureId: String,
    val seq: Long,
    @ColumnInfo(name = "file_path") val filePath: String,
    @ColumnInfo(name = "start_ms") val startMs: Long,
    @ColumnInfo(name = "end_ms") val endMs: Long,
    @ColumnInfo(name = "overlap_ms") val overlapMs: Int,
    @ColumnInfo(name = "raw_transcript") val rawTranscript: String?,
    @ColumnInfo(name = "retry_count") val retryCount: Int,
    @ColumnInfo(name = "last_error") val lastError: String?,
    val status: String,
    @ColumnInfo(name = "created_at") val createdAt: Long,
) {
    fun toDomain(): ChunkOutboxItem = ChunkOutboxItem(
        id = id,
        lectureId = lectureId,
        seq = seq,
        filePath = filePath,
        startMs = startMs,
        endMs = endMs,
        overlapMs = overlapMs,
        rawTranscript = rawTranscript,
        retryCount = retryCount,
        lastError = lastError,
        status = ChunkStatus.valueOf(status),
        createdAt = createdAt,
    )
}
