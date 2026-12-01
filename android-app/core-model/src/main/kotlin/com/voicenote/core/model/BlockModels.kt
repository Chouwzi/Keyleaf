package com.voicenote.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class BlockType(val wireName: String) {
    @SerialName("h1")
    H1("h1"),

    @SerialName("h2")
    H2("h2"),

    @SerialName("h3")
    H3("h3"),

    @SerialName("paragraph")
    PARAGRAPH("paragraph"),

    @SerialName("bullet")
    BULLET("bullet"),

    @SerialName("numbered")
    NUMBERED("numbered"),

    @SerialName("callout")
    CALLOUT("callout"),

    @SerialName("code")
    CODE("code"),

    @SerialName("math")
    MATH("math"),

    @SerialName("divider")
    DIVIDER("divider"),

    @SerialName("audio_bookmark")
    AUDIO_BOOKMARK("audio_bookmark");

    companion object {
        fun fromWire(value: String): BlockType =
            entries.firstOrNull { it.wireName == value }
                ?: throw IllegalArgumentException("Unknown BlockType: $value")
    }
}

@Serializable
enum class BlockStatus(val wireName: String) {
    @SerialName("draft")
    DRAFT("draft"),

    @SerialName("stable")
    STABLE("stable"),

    @SerialName("retracted")
    RETRACTED("retracted"),

    @SerialName("user_locked")
    USER_LOCKED("user_locked");

    companion object {
        fun fromWire(value: String): BlockStatus =
            entries.firstOrNull { it.wireName == value }
                ?: throw IllegalArgumentException("Unknown BlockStatus: $value")
    }
}

@Serializable
enum class CalloutKind(val wireName: String) {
    @SerialName("definition")
    DEFINITION("definition"),

    @SerialName("warning")
    WARNING("warning"),

    @SerialName("exam_tip")
    EXAM_TIP("exam_tip"),

    @SerialName("note")
    NOTE("note");

    companion object {
        fun fromWire(value: String): CalloutKind =
            entries.firstOrNull { it.wireName == value }
                ?: throw IllegalArgumentException("Unknown CalloutKind: $value")
    }
}

@Serializable
data class NoteBlock(
    val id: String,
    val lectureId: String,
    val sortKey: String,
    val type: BlockType,
    val contentMd: String,
    val codeLang: String? = null,
    val calloutKind: CalloutKind? = null,
    val audioStartMs: Long,
    val audioEndMs: Long,
    val status: BlockStatus = BlockStatus.DRAFT,
    val supersededBy: String? = null,
    val revision: Long = 1L,
    val updatedAt: Long,
) {
    init {
        require(id.isNotBlank()) { "NoteBlock id must not be blank" }
        require(lectureId.isNotBlank()) { "NoteBlock lectureId must not be blank" }
        require(sortKey.isNotBlank()) { "NoteBlock sortKey must not be blank" }
        require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
        require(audioEndMs >= audioStartMs) { "audioEndMs must be >= audioStartMs" }
        require(revision >= 1L) { "revision must be >= 1" }
    }
}

@Serializable
data class SearchHit(
    val blockId: String,
    val lectureId: String,
    val courseId: String,
    val lectureTitle: String,
    val courseTitle: String,
    val blockType: BlockType,
    val snippet: String,
    val audioStartMs: Long,
    val rank: Double,
) {
    init {
        require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
        require(rank.isFinite()) { "rank must be finite" }
    }
}
