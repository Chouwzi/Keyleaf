package com.keyleaf.store

import androidx.room.useWriterConnection
import com.keyleaf.core.model.BlockDelta
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.ReplacementSpec
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.store.db.NotebookDatabase
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.test.runTest
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LivePatchAndCasTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun commitLivePatchBatchSupportsAllMutationsTempIdsEmptyTranscriptAndTargetStatus() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("DSA", "#2563EB", "")
            val lec = repo.createLecture(course.id, "Trees", "/data/trees.ogg")

            val r1 = repo.commitLivePatchBatch(
                lectureId = lec.id,
                ops = listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "tmp_h1",
                        type = BlockType.H1,
                        contentMd = "Binary Trees",
                        audioStartMs = 0L,
                        audioEndMs = 1000L,
                        targetStatus = BlockStatus.USER_LOCKED,
                    ),
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = "tmp_h1",
                        tempId = "tmp_p1",
                        type = BlockType.PARAGRAPH,
                        contentMd = "First line",
                        audioStartMs = 1000L,
                        audioEndMs = 3000L,
                    ),
                    SanitizedBlockMutation.AppendLines(
                        targetBlockId = "tmp_p1",
                        appendedMd = "Second line",
                        audioEndMs = 2500L, // lower than existing 3000L -> must clamp to 3000L
                    ),
                ),
                rawTranscript = "",
            )

            assertEquals(1L, r1.newRevision)
            val h1Id = r1.idMappings.getValue("tmp_h1")
            val p1Id = r1.idMappings.getValue("tmp_p1")
            assertTrue(h1Id.isNotBlank())
            assertTrue(p1Id.isNotBlank())

            val snap1 = repo.getLectureSnapshot(lec.id)
            assertEquals(listOf(h1Id, p1Id), snap1.blocks.map { it.id })
            assertEquals(BlockStatus.USER_LOCKED, snap1.blocks[0].status)
            assertEquals("First line\nSecond line", snap1.blocks[1].contentMd)
            assertEquals(3000L, snap1.blocks[1].audioEndMs)

            // Now update and retract-with-replacement
            val r2 = repo.commitLivePatchBatch(
                lectureId = lec.id,
                ops = listOf(
                    SanitizedBlockMutation.UpdateBlock(
                        targetBlockId = p1Id,
                        contentMd = "Updated paragraph",
                        targetStatus = BlockStatus.STABLE,
                    ),
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = p1Id,
                        reason = "refined",
                        replacement = ReplacementSpec(
                            tempId = "tmp_rep",
                            type = BlockType.CALLOUT,
                            contentMd = "Each node has at most two children.",
                            audioStartMs = 1000L,
                            audioEndMs = 4000L,
                        ),
                    ),
                ),
                rawTranscript = "refined",
            )
            assertEquals(2L, r2.newRevision)
            val repId = r2.idMappings.getValue("tmp_rep")
            assertTrue(r2.deltas.any { it is BlockDelta.Replace && it.retractedBlockId == p1Id && it.replacement.id == repId })

            val snap2 = repo.getLectureSnapshot(lec.id)
            assertEquals(listOf(h1Id, repId), snap2.blocks.map { it.id })
            assertEquals(BlockType.CALLOUT, snap2.blocks[1].type)
        } finally {
            db.close()
        }
    }

    @Test
    fun resolvesSupersededByChainsDetectsCyclesAndFallsBackToTailOnMissingAnchor() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Math", "#2563EB", "")
            val lec = repo.createLecture(course.id, "Series", "/data/series.ogg")

            val b1Res = repo.commitLivePatchBatch(
                lec.id,
                listOf(SanitizedBlockMutation.AppendBlock(tempId = "t1", type = BlockType.PARAGRAPH, contentMd = "v1", audioStartMs = 0L, audioEndMs = 500L)),
                "v1",
            )
            val b1Id = b1Res.idMappings.getValue("t1")

            val b2Res = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = b1Id,
                        replacement = ReplacementSpec(tempId = "t2", type = BlockType.PARAGRAPH, contentMd = "v2", audioStartMs = 0L, audioEndMs = 600L),
                    ),
                ),
                "v2",
            )
            val b2Id = b2Res.idMappings.getValue("t2")

            val b3Res = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = b2Id,
                        replacement = ReplacementSpec(tempId = "t3", type = BlockType.PARAGRAPH, contentMd = "v3", audioStartMs = 0L, audioEndMs = 700L),
                    ),
                ),
                "v3",
            )
            val b3Id = b3Res.idMappings.getValue("t3")

            val projectionBlocks = repo.getLectureSnapshot(lec.id, includeReplacementHistory = true)
                .blocks.associateBy { it.id }
            assertEquals(b2Id, projectionBlocks.getValue(b1Id).supersededBy)
            assertEquals(b3Id, projectionBlocks.getValue(b2Id).supersededBy)
            assertEquals("", projectionBlocks.getValue(b1Id).contentMd)
            assertEquals("", projectionBlocks.getValue(b2Id).contentMd)
            assertEquals("v3", projectionBlocks.getValue(b3Id).contentMd)

            // Targeting b1 should follow b1 -> b2 -> b3
            val followRes = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = b1Id,
                        tempId = "t_after",
                        type = BlockType.PARAGRAPH,
                        contentMd = "after v3",
                        audioStartMs = 700L,
                        audioEndMs = 900L,
                    ),
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = "non_existent_anchor",
                        tempId = "t_fallback",
                        type = BlockType.PARAGRAPH,
                        contentMd = "tail fallback",
                        audioStartMs = 900L,
                        audioEndMs = 1000L,
                    ),
                ),
                "follow",
            )
            val afterId = followRes.idMappings.getValue("t_after")
            val fallbackId = followRes.idMappings.getValue("t_fallback")
            val fallbackDelta = followRes.deltas.filterIsInstance<BlockDelta.Insert>().first { it.block.id == fallbackId }
            assertNull(fallbackDelta.afterBlockId)

            val snap = repo.getLectureSnapshot(lec.id)
            assertEquals(listOf(b3Id, afterId, fallbackId), snap.blocks.map { it.id })
        } finally {
            db.close()
        }
    }

    @Test
    fun userLockedBlocksAreImmuneToAiMutationsAndUserEditDeleteUpdatesRevisionAndFts() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("AI", "#10B981", "")
            val lec = repo.createLecture(course.id, "Search", "/data/ai.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "a", type = BlockType.PARAGRAPH, contentMd = "draft a", audioStartMs = 0L, audioEndMs = 1000L),
                    SanitizedBlockMutation.AppendBlock(tempId = "b", type = BlockType.PARAGRAPH, contentMd = "draft b", audioStartMs = 1000L, audioEndMs = 2000L),
                ),
                "ab",
            )
            val idA = init.idMappings.getValue("a")
            val idB = init.idMappings.getValue("b")

            val edited = repo.applyUserEdit(lec.id, idA, BlockType.CALLOUT, "UserPinnedTerm", null)
            assertEquals(BlockStatus.USER_LOCKED, edited.status)
            assertEquals(BlockType.CALLOUT, edited.type)
            assertEquals(2L, edited.revision)
            assertEquals(1, repo.searchBlocks("UserPinnedTerm").size)

            val aiAttempt = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = idA, contentMd = "AI overwrite"),
                    SanitizedBlockMutation.AppendLines(targetBlockId = idA, appendedMd = "AI append", audioEndMs = 5000L),
                    SanitizedBlockMutation.RetractBlock(targetBlockId = idA, reason = "AI retract"),
                ),
                "ai",
            )
            assertTrue(idA in aiAttempt.skippedUserLockedIds)
            assertEquals("UserPinnedTerm", repo.getLectureSnapshot(lec.id).blocks.first { it.id == idA }.contentMd)

            repo.deleteUserBlock(lec.id, idB)
            val snap = repo.getLectureSnapshot(lec.id)
            assertEquals(listOf(idA), snap.blocks.map { it.id })
            assertTrue(repo.searchBlocks("draft b").isEmpty())
        } finally {
            db.close()
        }
    }

    @Test
    fun tryConsolidateWithCasCommitsOnMatchAndAbortsWithZeroWritesOnConflict() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("SE", "#EF4444", "")
            val lec = repo.createLecture(course.id, "Testing", "/data/se.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "b1", type = BlockType.PARAGRAPH, contentMd = "One", audioStartMs = 0L, audioEndMs = 1000L),
                    SanitizedBlockMutation.AppendBlock(tempId = "b2", type = BlockType.PARAGRAPH, contentMd = "Two", audioStartMs = 1000L, audioEndMs = 2000L),
                    SanitizedBlockMutation.AppendBlock(tempId = "b3", type = BlockType.PARAGRAPH, contentMd = "Three", audioStartMs = 2000L, audioEndMs = 3000L),
                ),
                "123",
            )
            val b1 = init.idMappings.getValue("b1")
            val b2 = init.idMappings.getValue("b2")
            val b3 = init.idMappings.getValue("b3")

            // User edits b2 -> bumps revision to 2 and sets USER_LOCKED
            repo.applyUserEdit(lec.id, b2, null, "User Two", null)

            // CAS with stale revision 1 for b2 must abort with zero writes
            val conflict = repo.tryConsolidateWithCas(
                lectureId = lec.id,
                expectedRevisions = mapOf(b1 to 1L, b2 to 1L),
                consolidatedOps = listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = b1, contentMd = "Should not write", targetStatus = BlockStatus.STABLE),
                ),
            )
            assertEquals(CasCommitStatus.ABORTED_CONFLICT, conflict.status)
            assertTrue(b2 in conflict.conflictingBlockIds)
            assertNull(conflict.newRevision)
            assertEquals("One", repo.getLectureSnapshot(lec.id).blocks.first { it.id == b1 }.contentMd)

            // Valid CAS on b1 & b3 succeeds
            val ok = repo.tryConsolidateWithCas(
                lectureId = lec.id,
                expectedRevisions = mapOf(b1 to 1L, b3 to 1L),
                consolidatedOps = listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = b1, contentMd = "Consolidated One", targetStatus = BlockStatus.STABLE),
                    SanitizedBlockMutation.RetractBlock(targetBlockId = b3, reason = "merged"),
                ),
            )
            assertEquals(CasCommitStatus.COMMITTED, ok.status)
            assertNotNull(ok.newRevision)
            val snap = repo.getLectureSnapshot(lec.id)
            assertEquals(listOf(b1, b2), snap.blocks.map { it.id })
            assertEquals(BlockStatus.STABLE, snap.blocks[0].status)
            assertEquals("Consolidated One", snap.blocks[0].contentMd)
        } finally {
            db.close()
        }
    }

    @Test
    fun repeatedInsertAfterSameAnchorRebalancesAndConcurrentWalWritersSerializeCleanly() = runTest {
        val dbDir = tempFolder.newFolder("concurrent_wal")
        val db = NotebookDatabase.openFile(TestDatabaseContext(dbDir), "concurrent.db")
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Concurrency", "#6366F1", "")
            val lec = repo.createLecture(course.id, "Locks", "/data/locks.ogg")

            val first = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "head", type = BlockType.H1, contentMd = "Head", audioStartMs = 0L, audioEndMs = 500L),
                    SanitizedBlockMutation.AppendBlock(tempId = "tail", type = BlockType.PARAGRAPH, contentMd = "Tail", audioStartMs = 500L, audioEndMs = 1000L),
                ),
                "head tail",
            )
            val headId = first.idMappings.getValue("head")
            val tailId = first.idMappings.getValue("tail")

            // Insert 180 times directly after headId in two batches to exceed MAX_KEY_LENGTH and force rebalance
            for (batchStart in listOf(0, 90)) {
                val ops = (batchStart until batchStart + 90).map { i ->
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = headId,
                        type = BlockType.PARAGRAPH,
                        contentMd = "Inserted #$i",
                        audioStartMs = 500L,
                        audioEndMs = 600L,
                    )
                }
                repo.commitLivePatchBatch(lec.id, ops, "batch $batchStart")
            }
            val afterRebalance = repo.getLectureSnapshot(lec.id).blocks
            assertEquals(182, afterRebalance.size)
            assertEquals(headId, afterRebalance.first().id)
            assertEquals(tailId, afterRebalance.last().id)
            assertEquals("Inserted #179", afterRebalance[1].contentMd)
            assertEquals("Inserted #0", afterRebalance[180].contentMd)

            // Concurrent writers on file-backed WAL DB
            val jobs = (1..8).map { worker ->
                async(Dispatchers.IO) {
                    repo.commitLivePatchBatch(
                        lec.id,
                        listOf(
                            SanitizedBlockMutation.AppendBlock(
                                type = BlockType.PARAGRAPH,
                                contentMd = "Worker $worker",
                                audioStartMs = 1000L,
                                audioEndMs = 1500L,
                            ),
                        ),
                        "w$worker",
                    )
                }
            }
            val results = jobs.awaitAll()
            assertEquals(8, results.map { it.newRevision }.distinct().size)
            assertEquals(190, repo.getLectureSnapshot(lec.id).blocks.size)
        } finally {
            db.close()
        }
    }

    @Test
    fun supersededByCycleDoesNotHangAndCasRejectsUnlistedUserLockedTarget() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Graph", "#2563EB", "")
            val lec = repo.createLecture(course.id, "Cycles", "/data/cycles.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "a", type = BlockType.PARAGRAPH, contentMd = "A", audioStartMs = 0L, audioEndMs = 500L),
                    SanitizedBlockMutation.AppendBlock(tempId = "b", type = BlockType.PARAGRAPH, contentMd = "B", audioStartMs = 500L, audioEndMs = 1000L),
                    SanitizedBlockMutation.AppendBlock(tempId = "c", type = BlockType.PARAGRAPH, contentMd = "C", audioStartMs = 1000L, audioEndMs = 1500L, targetStatus = BlockStatus.USER_LOCKED),
                ),
                "abc",
            )
            val aId = init.idMappings.getValue("a")
            val bId = init.idMappings.getValue("b")
            val cId = init.idMappings.getValue("c")

            // Inject a cycle a <-> b in retracted state
            db.useWriterConnection { transactor ->
                transactor.usePrepared("UPDATE blocks SET status = 'retracted', superseded_by = '$bId' WHERE id = '$aId'") { it.step() }
                transactor.usePrepared("UPDATE blocks SET status = 'retracted', superseded_by = '$aId' WHERE id = '$bId'") { it.step() }
            }

            // Should detect cycle immediately and fall back to tail append
            val afterCycle = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = aId,
                        tempId = "d",
                        type = BlockType.PARAGRAPH,
                        contentMd = "After cycle",
                        audioStartMs = 1500L,
                        audioEndMs = 2000L,
                    ),
                ),
                "d",
            )
            val dId = afterCycle.idMappings.getValue("d")
            assertEquals(listOf(cId, dId), repo.getLectureSnapshot(lec.id).blocks.map { it.id })

            // CAS targeting USER_LOCKED cId even though cId is omitted from expectedRevisions
            val casConflict = repo.tryConsolidateWithCas(
                lectureId = lec.id,
                expectedRevisions = mapOf(dId to afterCycle.newRevision),
                consolidatedOps = listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = cId, contentMd = "Overwrite locked"),
                ),
            )
            assertEquals(CasCommitStatus.ABORTED_CONFLICT, casConflict.status)
            assertTrue(cId in casConflict.conflictingBlockIds)
        } finally {
            db.close()
        }
    }

    @Test
    fun rebalanceEmitsUpdateDeltasSoApplyingDeltasToHydratedMapMatchesSnapshotExactly() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("DS", "#2563EB", "")
            val lec = repo.createLecture(course.id, "Rebalance", "/data/reb.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "head", type = BlockType.H1, contentMd = "Head", audioStartMs = 0L, audioEndMs = 500L),
                    SanitizedBlockMutation.AppendBlock(tempId = "tail", type = BlockType.PARAGRAPH, contentMd = "Tail", audioStartMs = 500L, audioEndMs = 1000L),
                ),
                "head tail",
            )
            val headId = init.idMappings.getValue("head")

            val hydratedMap = LinkedHashMap<String, com.keyleaf.core.model.NoteBlock>()
            for (b in repo.getLectureSnapshot(lec.id).blocks) {
                hydratedMap[b.id] = b
            }

            for (batchStart in listOf(0, 90, 180)) {
                val ops = (batchStart until batchStart + 90).map { i ->
                    SanitizedBlockMutation.InsertAfter(
                        afterBlockId = headId,
                        type = BlockType.PARAGRAPH,
                        contentMd = "Item #$i",
                        audioStartMs = 500L,
                        audioEndMs = 600L,
                    )
                }
                val result = repo.commitLivePatchBatch(lec.id, ops, "batch $batchStart")
                for (delta in result.deltas) {
                    when (delta) {
                        is BlockDelta.Insert -> hydratedMap[delta.block.id] = delta.block
                        is BlockDelta.Update -> hydratedMap[delta.block.id] = delta.block
                        is BlockDelta.Retract -> hydratedMap.remove(delta.blockId)
                        is BlockDelta.Replace -> {
                            hydratedMap.remove(delta.retractedBlockId)
                            hydratedMap[delta.replacement.id] = delta.replacement
                        }
                    }
                }
            }

            val snapshotBlocks = repo.getLectureSnapshot(lec.id).blocks
            val deltaSortedBlocks = hydratedMap.values.sortedWith(compareBy({ it.sortKey }, { it.id }))
            assertEquals(snapshotBlocks.map { it.id to it.sortKey }, deltaSortedBlocks.map { it.id to it.sortKey })
        } finally {
            db.close()
        }
    }

    @Test
    fun tryConsolidateWithCasAbortsOnEmptyExpectedRevisionsAndRetractedSupersededTarget() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("CAS", "#2563EB", "")
            val lec = repo.createLecture(course.id, "StrictCAS", "/data/cas.ogg")

            val r1 = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(tempId = "t1", type = BlockType.PARAGRAPH, contentMd = "Keep 1", audioStartMs = 0L, audioEndMs = 500L),
                    SanitizedBlockMutation.AppendBlock(tempId = "t2", type = BlockType.PARAGRAPH, contentMd = "Old 2", audioStartMs = 500L, audioEndMs = 1000L),
                ),
                "1 2",
            )
            val t1 = r1.idMappings.getValue("t1")
            val t2 = r1.idMappings.getValue("t2")

            val r2 = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.RetractBlock(
                        targetBlockId = t2,
                        replacement = ReplacementSpec(tempId = "t3", type = BlockType.PARAGRAPH, contentMd = "New 3", audioStartMs = 500L, audioEndMs = 1200L),
                    ),
                ),
                "3",
            )
            val t3 = r2.idMappings.getValue("t3")

            // Empty expectedRevisions must abort with zero DB writes
            val emptyCas = repo.tryConsolidateWithCas(
                lectureId = lec.id,
                expectedRevisions = emptyMap(),
                consolidatedOps = listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = t1, contentMd = "Mutated via empty CAS", targetStatus = BlockStatus.STABLE),
                ),
            )
            assertEquals(CasCommitStatus.ABORTED_CONFLICT, emptyCas.status)
            assertNull(emptyCas.newRevision)
            assertTrue(emptyCas.deltas.isEmpty())
            assertEquals("Keep 1", repo.getLectureSnapshot(lec.id).blocks.first { it.id == t1 }.contentMd)

            // Retracted target t2 (even with superseded_by -> t3) must NOT follow superseded_by and must abort with zero writes
            val retractedTargetCas = repo.tryConsolidateWithCas(
                lectureId = lec.id,
                expectedRevisions = mapOf(t3 to r2.newRevision),
                consolidatedOps = listOf(
                    SanitizedBlockMutation.UpdateBlock(targetBlockId = t2, contentMd = "Mutated through superseded_by", targetStatus = BlockStatus.STABLE),
                ),
            )
            assertEquals(CasCommitStatus.ABORTED_CONFLICT, retractedTargetCas.status)
            assertNull(retractedTargetCas.newRevision)
            assertTrue(t2 in retractedTargetCas.conflictingBlockIds)
            assertEquals("New 3", repo.getLectureSnapshot(lec.id).blocks.first { it.id == t3 }.contentMd)
        } finally {
            db.close()
        }
    }

    @Test
    fun updateBlockClearsStaleCodeLangAndCalloutKindOnBlockTypeChange() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Types", "#2563EB", "")
            val lec = repo.createLecture(course.id, "Metadata", "/data/meta.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "c1",
                        type = BlockType.CODE,
                        contentMd = "val x = 1",
                        codeLang = "kotlin",
                        audioStartMs = 0L,
                        audioEndMs = 500L,
                    ),
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "k1",
                        type = BlockType.CALLOUT,
                        contentMd = "Watch out",
                        calloutKind = com.keyleaf.core.model.CalloutKind.WARNING,
                        audioStartMs = 500L,
                        audioEndMs = 1000L,
                    ),
                ),
                "init",
            )
            val c1 = init.idMappings.getValue("c1")
            val k1 = init.idMappings.getValue("k1")

            repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.UpdateBlock(
                        targetBlockId = c1,
                        type = BlockType.PARAGRAPH,
                        contentMd = "Plain explanation",
                        codeLang = null,
                    ),
                    SanitizedBlockMutation.UpdateBlock(
                        targetBlockId = k1,
                        type = BlockType.PARAGRAPH,
                        contentMd = "Normal text",
                        calloutKind = null,
                    ),
                ),
                "convert",
            )

            val snap = repo.getLectureSnapshot(lec.id).blocks.associateBy { it.id }
            assertEquals(BlockType.PARAGRAPH, snap.getValue(c1).type)
            assertNull(snap.getValue(c1).codeLang)
            assertEquals(BlockType.PARAGRAPH, snap.getValue(k1).type)
            assertNull(snap.getValue(k1).calloutKind)
        } finally {
            db.close()
        }
    }

    @Test
    fun applyUserEditClearsCodeLangWhenPlainTextNormalizedAndPreservesWhenOmitted() = runTest {
        val db = NotebookDatabase.openInMemory()
        try {
            val repo = RoomNotebookRepository(db)
            val course = repo.createCourse("Systems", "#2563EB", "")
            val lec = repo.createLecture(course.id, "CodeEdit", "/data/codeedit.ogg")

            val init = repo.commitLivePatchBatch(
                lec.id,
                listOf(
                    SanitizedBlockMutation.AppendBlock(
                        tempId = "c1",
                        type = BlockType.CODE,
                        contentMd = "print(1)",
                        codeLang = "python",
                        audioStartMs = 0L,
                        audioEndMs = 500L,
                    ),
                ),
                "print(1)",
            )
            val c1 = init.idMappings.getValue("c1")

            // Omitting codeLang (null without clearCodeLang) preserves "python"
            val preserved = repo.applyUserEdit(lec.id, c1, BlockType.CODE, "print(2)", null)
            assertEquals("python", preserved.codeLang)

            // Passing "plaintext" clears codeLang to null
            val clearedByPlaintext = repo.applyUserEdit(lec.id, c1, BlockType.CODE, "plain snippet", "plaintext")
            assertNull(clearedByPlaintext.codeLang)
            assertNull(repo.getLectureSnapshot(lec.id).blocks.single().codeLang)

            // Restore python then clear explicitly with clearCodeLang = true
            val restored = repo.applyUserEdit(lec.id, c1, BlockType.CODE, "print(3)", "python")
            assertEquals("python", restored.codeLang)
            val clearedByFlag = repo.applyUserEdit(lec.id, c1, BlockType.CODE, "plain again", null, clearCodeLang = true)
            assertNull(clearedByFlag.codeLang)
            assertNull(repo.getLectureSnapshot(lec.id).blocks.single().codeLang)
        } finally {
            db.close()
        }
    }
}
