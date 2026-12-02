package com.voicenote.store.logic

import com.voicenote.core.model.BlockDelta
import com.voicenote.core.model.BlockStatus
import com.voicenote.core.model.BlockType
import com.voicenote.core.model.SanitizedBlockMutation
import com.voicenote.store.db.BlockEntity

internal class PatchApplier(
    private val lectureId: String,
    initialBlocks: List<BlockEntity>,
    private val newRevision: Long,
    private val nowMs: Long,
    private val idGenerator: () -> String,
) {
    private val blocksById = LinkedHashMap<String, BlockEntity>(initialBlocks.size).apply {
        for (block in initialBlocks) {
            put(block.id, block)
        }
    }

    private val activeBlocks = initialBlocks
        .filter { it.status != BlockStatus.RETRACTED.wireName }
        .sortedWith(compareBy<BlockEntity> { it.sortKey }.thenBy { it.id })
        .toMutableList()

    private val dirtyIds = LinkedHashSet<String>()
    private val idMappings = LinkedHashMap<String, String>()
    private val deltas = mutableListOf<BlockDelta>()
    private val skippedUserLockedIds = LinkedHashSet<String>()

    data class ExecutionOutput(
        val blocksToUpsert: List<BlockEntity>,
        val deltas: List<BlockDelta>,
        val idMappings: Map<String, String>,
        val skippedUserLockedIds: List<String>,
    )

    fun findCasConflicts(
        expectedRevisions: Map<String, Long>,
        consolidatedOps: List<SanitizedBlockMutation>,
    ): List<String> {
        val conflicts = LinkedHashSet<String>()
        for ((blockId, expectedRev) in expectedRevisions) {
            val block = blocksById[blockId]
            if (block == null ||
                block.status == BlockStatus.RETRACTED.wireName ||
                block.status == BlockStatus.USER_LOCKED.wireName ||
                block.revision != expectedRev
            ) {
                conflicts.add(blockId)
            }
        }
        val batchTempIds = HashSet<String>()
        for (op in consolidatedOps) {
            when (op) {
                is SanitizedBlockMutation.AppendBlock -> op.tempId?.let(batchTempIds::add)
                is SanitizedBlockMutation.InsertAfter -> op.tempId?.let(batchTempIds::add)
                is SanitizedBlockMutation.RetractBlock -> op.replacement?.tempId?.let(batchTempIds::add)
                is SanitizedBlockMutation.AppendLines,
                is SanitizedBlockMutation.UpdateBlock -> Unit
            }
            val targetId = when (op) {
                is SanitizedBlockMutation.AppendLines -> op.targetBlockId
                is SanitizedBlockMutation.UpdateBlock -> op.targetBlockId
                is SanitizedBlockMutation.RetractBlock -> op.targetBlockId
                is SanitizedBlockMutation.AppendBlock,
                is SanitizedBlockMutation.InsertAfter -> null
            } ?: continue
            if (targetId in batchTempIds) continue
            val block = blocksById[targetId]
            if (block == null ||
                block.status == BlockStatus.RETRACTED.wireName ||
                block.status == BlockStatus.USER_LOCKED.wireName
            ) {
                conflicts.add(targetId)
            }
        }
        return conflicts.toList()
    }

    fun applyAll(ops: List<SanitizedBlockMutation>): ExecutionOutput {
        for (op in ops) {
            when (op) {
                is SanitizedBlockMutation.AppendBlock -> applyAppend(op)
                is SanitizedBlockMutation.InsertAfter -> applyInsertAfter(op)
                is SanitizedBlockMutation.AppendLines -> applyAppendLines(op)
                is SanitizedBlockMutation.UpdateBlock -> applyUpdate(op)
                is SanitizedBlockMutation.RetractBlock -> applyRetract(op)
            }
        }
        val toUpsert = dirtyIds.mapNotNull { blocksById[it] }
        return ExecutionOutput(
            blocksToUpsert = toUpsert,
            deltas = deltas.toList(),
            idMappings = idMappings.toMap(),
            skippedUserLockedIds = skippedUserLockedIds.toList(),
        )
    }

    private fun applyAppend(op: SanitizedBlockMutation.AppendBlock) {
        val newId = generateNonBlankId()
        op.tempId?.let { idMappings[it] = newId }
        val sortKey = allocateSortKey(insertIndex = activeBlocks.size)
        val entity = BlockEntity(
            id = newId,
            lectureId = lectureId,
            sortKey = sortKey,
            type = op.type.wireName,
            contentMd = op.contentMd,
            codeLang = op.codeLang,
            calloutKind = op.calloutKind?.wireName,
            audioStartMs = op.audioStartMs.coerceAtLeast(0L),
            audioEndMs = maxOf(op.audioStartMs.coerceAtLeast(0L), op.audioEndMs),
            status = op.targetStatus.wireName,
            supersededBy = null,
            revision = newRevision,
            updatedAt = nowMs,
        )
        blocksById[newId] = entity
        activeBlocks.add(entity)
        dirtyIds.add(newId)
        deltas.add(BlockDelta.Insert(block = entity.toDomain(), afterBlockId = null))
    }

    private fun applyInsertAfter(op: SanitizedBlockMutation.InsertAfter) {
        val newId = generateNonBlankId()
        op.tempId?.let { idMappings[it] = newId }
        val resolvedAnchorId = resolveBlockId(op.afterBlockId)
        val anchorIdx = if (resolvedAnchorId != null) {
            activeBlocks.indexOfFirst { it.id == resolvedAnchorId }
        } else {
            -1
        }
        val insertIdx = if (anchorIdx >= 0) anchorIdx + 1 else activeBlocks.size
        val deltaAfterId = if (anchorIdx >= 0) activeBlocks[anchorIdx].id else null
        val sortKey = allocateSortKey(insertIndex = insertIdx)

        val entity = BlockEntity(
            id = newId,
            lectureId = lectureId,
            sortKey = sortKey,
            type = op.type.wireName,
            contentMd = op.contentMd,
            codeLang = op.codeLang,
            calloutKind = op.calloutKind?.wireName,
            audioStartMs = op.audioStartMs.coerceAtLeast(0L),
            audioEndMs = maxOf(op.audioStartMs.coerceAtLeast(0L), op.audioEndMs),
            status = op.targetStatus.wireName,
            supersededBy = null,
            revision = newRevision,
            updatedAt = nowMs,
        )
        blocksById[newId] = entity
        activeBlocks.add(insertIdx, entity)
        dirtyIds.add(newId)
        deltas.add(BlockDelta.Insert(block = entity.toDomain(), afterBlockId = deltaAfterId))
    }

    private fun applyAppendLines(op: SanitizedBlockMutation.AppendLines) {
        val targetId = resolveBlockId(op.targetBlockId) ?: return
        val existing = blocksById[targetId] ?: return
        if (existing.status == BlockStatus.RETRACTED.wireName) return
        if (existing.status == BlockStatus.USER_LOCKED.wireName) {
            skippedUserLockedIds.add(existing.id)
            return
        }

        val mergedContent = when {
            existing.contentMd.isEmpty() -> op.appendedMd
            op.appendedMd.isEmpty() -> existing.contentMd
            else -> "${existing.contentMd}\n${op.appendedMd}"
        }
        val clampedEndMs = maxOf(existing.audioEndMs, op.audioEndMs)
        val updated = existing.copy(
            contentMd = mergedContent,
            audioEndMs = clampedEndMs,
            revision = newRevision,
            updatedAt = nowMs,
        )
        replaceActiveBlock(updated)
        deltas.add(BlockDelta.Update(block = updated.toDomain()))
    }

    private fun applyUpdate(op: SanitizedBlockMutation.UpdateBlock) {
        val targetId = resolveBlockId(op.targetBlockId) ?: return
        val existing = blocksById[targetId] ?: return
        if (existing.status == BlockStatus.RETRACTED.wireName) return
        if (existing.status == BlockStatus.USER_LOCKED.wireName) {
            skippedUserLockedIds.add(existing.id)
            return
        }

        val resolvedType = op.type ?: BlockType.fromWire(existing.type)
        val typeChanged = resolvedType.wireName != existing.type
        val resolvedCodeLang = if (typeChanged) {
            if (resolvedType == BlockType.CODE) op.codeLang else null
        } else {
            if (resolvedType == BlockType.CODE) (op.codeLang ?: existing.codeLang) else null
        }
        val resolvedCalloutKind = if (typeChanged) {
            if (resolvedType == BlockType.CALLOUT) op.calloutKind?.wireName else null
        } else {
            if (resolvedType == BlockType.CALLOUT) (op.calloutKind?.wireName ?: existing.calloutKind) else null
        }
        val updated = existing.copy(
            type = resolvedType.wireName,
            contentMd = op.contentMd,
            codeLang = resolvedCodeLang,
            calloutKind = resolvedCalloutKind,
            status = op.targetStatus?.wireName ?: existing.status,
            revision = newRevision,
            updatedAt = nowMs,
        )
        replaceActiveBlock(updated)
        deltas.add(BlockDelta.Update(block = updated.toDomain()))
    }

    private fun applyRetract(op: SanitizedBlockMutation.RetractBlock) {
        val targetId = resolveBlockId(op.targetBlockId) ?: return
        val existing = blocksById[targetId] ?: return
        if (existing.status == BlockStatus.RETRACTED.wireName) return
        if (existing.status == BlockStatus.USER_LOCKED.wireName) {
            skippedUserLockedIds.add(existing.id)
            return
        }

        val spec = op.replacement
        if (spec != null) {
            val repId = generateNonBlankId()
            spec.tempId?.let { idMappings[it] = repId }
            val replacementEntity = BlockEntity(
                id = repId,
                lectureId = lectureId,
                sortKey = existing.sortKey,
                type = spec.type.wireName,
                contentMd = spec.contentMd,
                codeLang = spec.codeLang,
                calloutKind = spec.calloutKind?.wireName,
                audioStartMs = spec.audioStartMs.coerceAtLeast(0L),
                audioEndMs = maxOf(spec.audioStartMs.coerceAtLeast(0L), spec.audioEndMs),
                status = spec.targetStatus.wireName,
                supersededBy = null,
                revision = newRevision,
                updatedAt = nowMs,
            )
            val retractedEntity = existing.copy(
                status = BlockStatus.RETRACTED.wireName,
                supersededBy = repId,
                revision = newRevision,
                updatedAt = nowMs,
            )
            blocksById[existing.id] = retractedEntity
            blocksById[repId] = replacementEntity
            dirtyIds.add(existing.id)
            dirtyIds.add(repId)

            val activeIdx = activeBlocks.indexOfFirst { it.id == existing.id }
            if (activeIdx >= 0) {
                activeBlocks[activeIdx] = replacementEntity
            } else {
                activeBlocks.add(replacementEntity)
                activeBlocks.sortWith(compareBy<BlockEntity> { it.sortKey }.thenBy { it.id })
            }
            deltas.add(
                BlockDelta.Replace(
                    retractedBlockId = existing.id,
                    reason = op.reason,
                    replacement = replacementEntity.toDomain(),
                ),
            )
        } else {
            val retractedEntity = existing.copy(
                status = BlockStatus.RETRACTED.wireName,
                supersededBy = null,
                revision = newRevision,
                updatedAt = nowMs,
            )
            blocksById[existing.id] = retractedEntity
            dirtyIds.add(existing.id)
            activeBlocks.removeAll { it.id == existing.id }
            deltas.add(
                BlockDelta.Retract(
                    blockId = existing.id,
                    reason = op.reason,
                    supersededBy = null,
                ),
            )
        }
    }

    private fun replaceActiveBlock(updated: BlockEntity) {
        blocksById[updated.id] = updated
        dirtyIds.add(updated.id)
        val idx = activeBlocks.indexOfFirst { it.id == updated.id }
        if (idx >= 0) {
            activeBlocks[idx] = updated
        }
    }

    private fun resolveBlockId(rawId: String): String? {
        val mapped = idMappings[rawId] ?: rawId
        var current = blocksById[mapped] ?: return null
        val visited = HashSet<String>()
        while (current.status == BlockStatus.RETRACTED.wireName && !current.supersededBy.isNullOrBlank()) {
            if (!visited.add(current.id)) {
                return null // cycle detected
            }
            val nextId = current.supersededBy ?: break
            current = blocksById[nextId] ?: return null
        }
        return current.id
    }

    private fun allocateSortKey(insertIndex: Int): String {
        val leftKey = if (insertIndex > 0) activeBlocks[insertIndex - 1].sortKey else null
        val rightKey = if (insertIndex < activeBlocks.size) activeBlocks[insertIndex].sortKey else null
        FractionalIndex.between(leftKey, rightKey)?.let { return it }

        // Precision threshold reached: rebalance all active blocks plus 1 slot for the new block
        val newKeys = FractionalIndex.rebalance(activeBlocks.size + 1)
        for (i in activeBlocks.indices) {
            val targetKeyIndex = if (i < insertIndex) i else i + 1
            val current = activeBlocks[i]
            if (current.sortKey != newKeys[targetKeyIndex]) {
                val rebalanced = current.copy(sortKey = newKeys[targetKeyIndex])
                activeBlocks[i] = rebalanced
                blocksById[rebalanced.id] = rebalanced
                dirtyIds.add(rebalanced.id)
                emitOrUpdateRebalancedDelta(rebalanced)
            }
        }
        return newKeys[insertIndex]
    }

    private fun emitOrUpdateRebalancedDelta(rebalanced: BlockEntity) {
        val domainBlock = rebalanced.toDomain()
        for (idx in deltas.indices.reversed()) {
            when (val existingDelta = deltas[idx]) {
                is BlockDelta.Insert -> if (existingDelta.block.id == rebalanced.id) {
                    deltas[idx] = existingDelta.copy(block = domainBlock)
                    return
                }
                is BlockDelta.Update -> if (existingDelta.block.id == rebalanced.id) {
                    deltas[idx] = existingDelta.copy(block = domainBlock)
                    return
                }
                is BlockDelta.Replace -> if (existingDelta.replacement.id == rebalanced.id) {
                    deltas[idx] = existingDelta.copy(replacement = domainBlock)
                    return
                }
                is BlockDelta.Retract -> Unit
            }
        }
        deltas.add(BlockDelta.Update(block = domainBlock))
    }

    private fun generateNonBlankId(): String {
        val generated = idGenerator()
        require(generated.isNotBlank()) { "idGenerator produced blank id" }
        return generated
    }
}
