package com.voicenote.core.model

import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonClassDiscriminator

@Serializable
enum class ChunkStatus {
    PENDING,
    IN_FLIGHT,
    DONE,
    BOOKMARKED,
}

@Serializable
data class ChunkOutboxItem(
    val id: String,
    val lectureId: String,
    val seq: Long,
    val filePath: String,
    val startMs: Long,
    val endMs: Long,
    val overlapMs: Int = 0,
    val rawTranscript: String? = null,
    val retryCount: Int = 0,
    val lastError: String? = null,
    val status: ChunkStatus = ChunkStatus.PENDING,
    val createdAt: Long,
) {
    init {
        require(id.isNotBlank()) { "ChunkOutboxItem id must not be blank" }
        require(lectureId.isNotBlank()) { "ChunkOutboxItem lectureId must not be blank" }
        require(seq >= 0L) { "seq must be non-negative" }
        require(filePath.isNotBlank()) { "filePath must not be blank" }
        require(startMs >= 0L) { "startMs must be non-negative" }
        require(endMs >= startMs) { "endMs must be >= startMs" }
        require(overlapMs >= 0) { "overlapMs must be non-negative" }
        require(retryCount >= 0) { "retryCount must be non-negative" }
    }
}

@Serializable
data class ReplacementSpec(
    val tempId: String? = null,
    val type: BlockType,
    val contentMd: String,
    val codeLang: String? = null,
    val calloutKind: CalloutKind? = null,
    val audioStartMs: Long,
    val audioEndMs: Long,
    val targetStatus: BlockStatus = BlockStatus.STABLE,
) {
    init {
        require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
        require(audioEndMs >= audioStartMs) { "audioEndMs must be >= audioStartMs" }
    }
}

@OptIn(ExperimentalSerializationApi::class)
@JsonClassDiscriminator("op")
@Serializable
sealed interface SanitizedBlockMutation {
    @Serializable
    @SerialName("append_block")
    data class AppendBlock(
        val tempId: String? = null,
        val type: BlockType,
        val contentMd: String,
        val codeLang: String? = null,
        val calloutKind: CalloutKind? = null,
        val audioStartMs: Long,
        val audioEndMs: Long,
        val targetStatus: BlockStatus = BlockStatus.DRAFT,
    ) : SanitizedBlockMutation {
        init {
            require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
            require(audioEndMs >= audioStartMs) { "audioEndMs must be >= audioStartMs" }
        }
    }

    @Serializable
    @SerialName("insert_after")
    data class InsertAfter(
        val afterBlockId: String,
        val tempId: String? = null,
        val type: BlockType,
        val contentMd: String,
        val codeLang: String? = null,
        val calloutKind: CalloutKind? = null,
        val audioStartMs: Long,
        val audioEndMs: Long,
        val targetStatus: BlockStatus = BlockStatus.DRAFT,
    ) : SanitizedBlockMutation {
        init {
            require(afterBlockId.isNotBlank()) { "afterBlockId must not be blank" }
            require(audioStartMs >= 0L) { "audioStartMs must be non-negative" }
            require(audioEndMs >= audioStartMs) { "audioEndMs must be >= audioStartMs" }
        }
    }

    @Serializable
    @SerialName("append_lines")
    data class AppendLines(
        val targetBlockId: String,
        val appendedMd: String,
        val audioEndMs: Long,
    ) : SanitizedBlockMutation {
        init {
            require(targetBlockId.isNotBlank()) { "targetBlockId must not be blank" }
            require(audioEndMs >= 0L) { "audioEndMs must be non-negative" }
        }
    }

    @Serializable
    @SerialName("update_block")
    data class UpdateBlock(
        val targetBlockId: String,
        val type: BlockType? = null,
        val contentMd: String,
        val codeLang: String? = null,
        val calloutKind: CalloutKind? = null,
        val targetStatus: BlockStatus? = null,
    ) : SanitizedBlockMutation {
        init {
            require(targetBlockId.isNotBlank()) { "targetBlockId must not be blank" }
        }
    }

    @Serializable
    @SerialName("retract_block")
    data class RetractBlock(
        val targetBlockId: String,
        val reason: String? = null,
        val replacement: ReplacementSpec? = null,
    ) : SanitizedBlockMutation {
        init {
            require(targetBlockId.isNotBlank()) { "targetBlockId must not be blank" }
        }
    }
}

@Serializable
sealed interface BlockDelta {
    @Serializable
    @SerialName("insert")
    data class Insert(
        val block: NoteBlock,
        val afterBlockId: String? = null,
    ) : BlockDelta

    @Serializable
    @SerialName("update")
    data class Update(
        val block: NoteBlock,
    ) : BlockDelta

    @Serializable
    @SerialName("retract")
    data class Retract(
        val blockId: String,
        val reason: String? = null,
        val supersededBy: String? = null,
    ) : BlockDelta

    @Serializable
    @SerialName("replace")
    data class Replace(
        val retractedBlockId: String,
        val reason: String? = null,
        val replacement: NoteBlock,
    ) : BlockDelta
}

@Serializable
data class PatchCommitResult(
    val lectureId: String,
    val newRevision: Long,
    val deltas: List<BlockDelta>,
    val idMappings: Map<String, String> = emptyMap(),
    val skippedUserLockedIds: List<String> = emptyList(),
)

@Serializable
enum class CasCommitStatus {
    COMMITTED,
    ABORTED_CONFLICT,
}

@Serializable
data class CasCommitResult(
    val status: CasCommitStatus,
    val lectureId: String,
    val newRevision: Long? = null,
    val deltas: List<BlockDelta> = emptyList(),
    val conflictingBlockIds: List<String> = emptyList(),
)
