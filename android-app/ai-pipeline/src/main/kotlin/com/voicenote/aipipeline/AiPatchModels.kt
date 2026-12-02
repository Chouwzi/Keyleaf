package com.voicenote.aipipeline

import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.CalloutKind
import com.voicenote.core.model.CasCommitResult
import com.voicenote.core.model.CasCommitStatus
import com.voicenote.core.model.PatchCommitResult
import com.voicenote.core.model.ReplacementSpec
import com.voicenote.core.model.SanitizedBlockMutation

data class AiReplacementDto(
    val tempId: String? = null,
    val type: BlockType,
    val contentMd: String,
    val codeLang: String? = null,
    val calloutKind: CalloutKind? = null,
    val audioStartMs: Long? = null,
    val audioEndMs: Long? = null,
    val targetStatus: BlockStatus = BlockStatus.STABLE,
)

data class AiOpDto(
    val op: String,
    val tempId: String? = null,
    val targetId: String? = null,
    val afterId: String? = null,
    val type: BlockType? = null,
    val contentMd: String? = null,
    val appendedMd: String? = null,
    val codeLang: String? = null,
    val calloutKind: CalloutKind? = null,
    val audioStartMs: Long? = null,
    val audioEndMs: Long? = null,
    val targetStatus: BlockStatus? = null,
    val reason: String? = null,
    val replacement: AiReplacementDto? = null,
)

data class AiPatchResponse(
    val verbatimHeard: String = "",
    val noLectureContent: Boolean = false,
    val ops: List<AiOpDto> = emptyList(),
) {
    fun toSanitizedMutations(
        defaultStartMs: Long,
        defaultEndMs: Long,
        defaultStatus: BlockStatus = BlockStatus.DRAFT,
    ): List<SanitizedBlockMutation> {
        val safeDefaultStart = defaultStartMs.coerceAtLeast(0L)
        val safeDefaultEnd = defaultEndMs.coerceAtLeast(safeDefaultStart)
        return ops.mapNotNull { dto ->
            val startMs = (dto.audioStartMs ?: safeDefaultStart).coerceAtLeast(0L)
            val endMs = (dto.audioEndMs ?: safeDefaultEnd).coerceAtLeast(startMs)
            when (dto.op) {
                "append_block" -> SanitizedBlockMutation.AppendBlock(
                    tempId = dto.tempId?.takeIf { it.isNotBlank() },
                    type = dto.type ?: BlockType.PARAGRAPH,
                    contentMd = dto.contentMd.orEmpty(),
                    codeLang = dto.codeLang?.takeIf { it.isNotBlank() },
                    calloutKind = dto.calloutKind,
                    audioStartMs = startMs,
                    audioEndMs = endMs,
                    targetStatus = dto.targetStatus ?: defaultStatus,
                )

                "insert_after" -> {
                    val afterId = dto.afterId?.takeIf { it.isNotBlank() }
                    if (afterId == null) {
                        SanitizedBlockMutation.AppendBlock(
                            tempId = dto.tempId?.takeIf { it.isNotBlank() },
                            type = dto.type ?: BlockType.PARAGRAPH,
                            contentMd = dto.contentMd.orEmpty(),
                            codeLang = dto.codeLang?.takeIf { it.isNotBlank() },
                            calloutKind = dto.calloutKind,
                            audioStartMs = startMs,
                            audioEndMs = endMs,
                            targetStatus = dto.targetStatus ?: defaultStatus,
                        )
                    } else {
                        SanitizedBlockMutation.InsertAfter(
                            afterBlockId = afterId,
                            tempId = dto.tempId?.takeIf { it.isNotBlank() },
                            type = dto.type ?: BlockType.PARAGRAPH,
                            contentMd = dto.contentMd.orEmpty(),
                            codeLang = dto.codeLang?.takeIf { it.isNotBlank() },
                            calloutKind = dto.calloutKind,
                            audioStartMs = startMs,
                            audioEndMs = endMs,
                            targetStatus = dto.targetStatus ?: defaultStatus,
                        )
                    }
                }

                "append_lines" -> {
                    val targetId = dto.targetId?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val appended = dto.appendedMd ?: dto.contentMd ?: return@mapNotNull null
                    SanitizedBlockMutation.AppendLines(
                        targetBlockId = targetId,
                        appendedMd = appended,
                        audioEndMs = endMs,
                    )
                }

                "update_block" -> {
                    val targetId = dto.targetId?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    SanitizedBlockMutation.UpdateBlock(
                        targetBlockId = targetId,
                        type = dto.type,
                        contentMd = dto.contentMd.orEmpty(),
                        codeLang = dto.codeLang?.takeIf { it.isNotBlank() },
                        calloutKind = dto.calloutKind,
                        targetStatus = dto.targetStatus,
                    )
                }

                "retract_block" -> {
                    val targetId = dto.targetId?.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    val replacementSpec = dto.replacement?.let { rep ->
                        val repStart = (rep.audioStartMs ?: startMs).coerceAtLeast(0L)
                        val repEnd = (rep.audioEndMs ?: endMs).coerceAtLeast(repStart)
                        ReplacementSpec(
                            tempId = rep.tempId?.takeIf { it.isNotBlank() },
                            type = rep.type,
                            contentMd = rep.contentMd,
                            codeLang = rep.codeLang?.takeIf { it.isNotBlank() },
                            calloutKind = rep.calloutKind,
                            audioStartMs = repStart,
                            audioEndMs = repEnd,
                            targetStatus = rep.targetStatus,
                        )
                    }
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = targetId,
                        reason = dto.reason?.takeIf { it.isNotBlank() },
                        replacement = replacementSpec,
                    )
                }

                else -> null
            }
        }
    }
}

enum class SyncState {
    IDLE,
    SYNCING,
    OFFLINE,
    ERROR,
}

data class DrainResult(
    val processedChunks: Int,
    val ackedChunkIds: List<String>,
    val bookmarkedChunkIds: List<String>,
    val skippedOrDeferredCount: Int,
    val committedRevision: Long?,
)

data class ConsolidationResult(
    val committed: Boolean,
    val status: CasCommitStatus?,
    val draftCountConsidered: Int,
    val newRevision: Long? = null,
)

sealed interface PipelineEvent {
    data class TranscriptUpdated(
        val lectureId: String,
        val text: String,
        val timestampMs: Long,
    ) : PipelineEvent

    data class PatchCommitted(
        val lectureId: String,
        val result: PatchCommitResult,
    ) : PipelineEvent

    data class ConsolidationCommitted(
        val lectureId: String,
        val result: CasCommitResult,
    ) : PipelineEvent

    data class ChunkBookmarked(
        val lectureId: String,
        val chunkId: String,
        val startMs: Long,
        val endMs: Long,
    ) : PipelineEvent

    data class SyncStateChanged(
        val lectureId: String,
        val state: SyncState,
        val pendingCount: Int,
    ) : PipelineEvent
}
