package com.voicenote.core.model

import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class SerializationContractTest {

    private val json = Json {
        encodeDefaults = true
        ignoreUnknownKeys = false
    }

    @Test
    fun blockStatusAndThemeSerializeWithExpectedWireNames() {
        val block = NoteBlock(
            id = "b_1",
            lectureId = "l_1",
            sortKey = "a0",
            type = BlockType.CALLOUT,
            contentMd = "Binary search runs in O(log n).",
            calloutKind = CalloutKind.EXAM_TIP,
            audioStartMs = 12000L,
            audioEndMs = 18000L,
            status = BlockStatus.USER_LOCKED,
            revision = 2L,
            updatedAt = 2000L,
        )
        val encodedBlock = json.encodeToString(block)
        assertTrue(encodedBlock.contains("\"type\":\"callout\""))
        assertTrue(encodedBlock.contains("\"calloutKind\":\"exam_tip\""))
        assertTrue(encodedBlock.contains("\"status\":\"user_locked\""))
        assertEquals(block, json.decodeFromString<NoteBlock>(encodedBlock))

        val settings = AppSettings(theme = AppTheme.DARK)
        val encodedSettings = json.encodeToString(settings)
        assertTrue(encodedSettings.contains("\"theme\":\"dark\""))
        assertEquals(settings, json.decodeFromString<AppSettings>(encodedSettings))
    }

    @Test
    fun sanitizedBlockMutationAllVariantsRoundTrip() {
        val mutations: List<SanitizedBlockMutation> = listOf(
            SanitizedBlockMutation.AppendBlock(
                tempId = "tmp_1",
                type = BlockType.H2,
                contentMd = "AVL Trees",
                audioStartMs = 0L,
                audioEndMs = 4000L,
                targetStatus = BlockStatus.DRAFT,
            ),
            SanitizedBlockMutation.InsertAfter(
                afterBlockId = "b_1",
                tempId = "tmp_2",
                type = BlockType.CODE,
                contentMd = "std::vector<int> v;",
                codeLang = "cpp",
                audioStartMs = 4000L,
                audioEndMs = 9000L,
                targetStatus = BlockStatus.STABLE,
            ),
            SanitizedBlockMutation.AppendLines(
                targetBlockId = "b_2",
                appendedMd = "v.push_back(42);",
                audioEndMs = 11000L,
            ),
            SanitizedBlockMutation.UpdateBlock(
                targetBlockId = "b_1",
                type = BlockType.H2,
                contentMd = "Balanced AVL Trees",
                targetStatus = BlockStatus.STABLE,
            ),
            SanitizedBlockMutation.RetractBlock(
                targetBlockId = "b_3",
                reason = "Lecturer corrected time complexity",
                replacement = ReplacementSpec(
                    tempId = "tmp_3",
                    type = BlockType.MATH,
                    contentMd = "O(n \\log n)",
                    audioStartMs = 11000L,
                    audioEndMs = 15000L,
                    targetStatus = BlockStatus.STABLE,
                ),
            ),
        )

        val encoded = json.encodeToString(mutations)
        assertTrue(encoded.contains("\"op\":\"append_block\""))
        assertTrue(encoded.contains("\"type\":\"h2\""))
        val decoded = json.decodeFromString<List<SanitizedBlockMutation>>(encoded)
        assertEquals(mutations, decoded)
    }

    @Test
    fun blockDeltaAndCommitResultsRoundTrip() {
        val blockA = NoteBlock(
            id = "b_10",
            lectureId = "l_1",
            sortKey = "a0",
            type = BlockType.PARAGRAPH,
            contentMd = "Initial paragraph",
            audioStartMs = 1000L,
            audioEndMs = 4000L,
            status = BlockStatus.DRAFT,
            updatedAt = 5000L,
        )
        val blockB = blockA.copy(
            id = "b_11",
            sortKey = "a1",
            contentMd = "Corrected paragraph",
            status = BlockStatus.STABLE,
            revision = 2L,
        )
        val deltas: List<BlockDelta> = listOf(
            BlockDelta.Insert(block = blockA, afterBlockId = null),
            BlockDelta.Update(block = blockB),
            BlockDelta.Retract(blockId = "b_9", reason = "Misspoken", supersededBy = "b_11"),
            BlockDelta.Replace(retractedBlockId = "b_10", reason = "Consolidated", replacement = blockB),
        )
        val patchResult = PatchCommitResult(
            lectureId = "l_1",
            newRevision = 5L,
            deltas = deltas,
            idMappings = mapOf("tmp_1" to "b_10"),
            skippedUserLockedIds = listOf("b_locked"),
        )
        val encodedPatch = json.encodeToString(patchResult)
        assertEquals(patchResult, json.decodeFromString<PatchCommitResult>(encodedPatch))

        val casResult = CasCommitResult(
            status = CasCommitStatus.ABORTED_CONFLICT,
            lectureId = "l_1",
            conflictingBlockIds = listOf("b_10"),
        )
        val encodedCas = json.encodeToString(casResult)
        assertEquals(casResult, json.decodeFromString<CasCommitResult>(encodedCas))
    }

    @Test
    fun bridgeEnvelopeAndHydrateStatePayloadRoundTrip() {
        val course = Course(
            id = "c_1",
            title = "Data Structures",
            colorHex = "#2563EB",
            glossaryHint = "BST, AVL, Big-O",
            createdAt = 100L,
            updatedAt = 200L,
        )
        val lecture = Lecture(
            id = "l_1",
            courseId = "c_1",
            title = "Lecture 1",
            startedAt = 1000L,
            durationMs = 5000L,
            audioPath = "/files/l_1.ogg",
            status = LectureStatus.RECORDING,
        )
        val hydrate = HydrateStatePayload(
            courses = listOf(course),
            activeCourseId = "c_1",
            lectures = listOf(lecture),
            activeLectureId = "l_1",
            blocks = emptyList(),
            revision = 3L,
            theme = AppTheme.LIGHT,
            settings = AppSettings(),
            audioStatus = AudioStatusPayload(
                lectureId = "l_1",
                captureState = CaptureState.RECORDING,
                elapsedMs = 5000L,
                rmsDb = -18.5f,
                pendingChunks = 1,
                isSilenced = false,
            ),
            permissions = PermissionStatus(
                microphoneGranted = true,
                notificationsGranted = true,
                batteryUnrestricted = false,
            ),
        )
        val envelope = BridgeEnvelope(
            type = BridgeMessageType.HYDRATE_STATE,
            requestId = "req_1",
            payload = json.encodeToJsonElement(hydrate).jsonObject,
        )
        val encoded = json.encodeToString(envelope)
        val decoded = json.decodeFromString<BridgeEnvelope>(encoded)
        assertEquals(envelope, decoded)
        assertEquals(hydrate, json.decodeFromJsonElement(HydrateStatePayload.serializer(), decoded.payload))
    }
}
