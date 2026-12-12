package com.keyleaf.core.model

import java.io.File
import java.lang.reflect.Modifier
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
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

        val settings = AppSettings(
            theme = AppTheme.DARK,
            thinkingEffortMode = ThinkingEffortMode.CUSTOM,
            customThinkingEffort = "xhigh",
        )
        val encodedSettings = json.encodeToString(settings)
        assertTrue(encodedSettings.contains("\"theme\":\"dark\""))
        assertTrue(encodedSettings.contains("\"thinkingEffortMode\":\"custom\""))
        assertTrue(encodedSettings.contains("\"customThinkingEffort\":\"xhigh\""))
        assertEquals(settings, json.decodeFromString<AppSettings>(encodedSettings))

        // Release defaults must never ship hardcoded loopback URL or sk-test key
        val releaseDefaults = AppSettings.default(isDebugBuild = false)
        assertEquals("", releaseDefaults.baseUrl)
        assertEquals("", releaseDefaults.apiKey)
        assertEquals("gemini-flash-lite-latest", releaseDefaults.liveModel)
        assertEquals("gemini-flash-lite-latest", releaseDefaults.consolidatorModel)
        val debugDefaults = AppSettings.default(isDebugBuild = true)
        assertEquals(AppSettings.DEFAULT_BASE_URL, debugDefaults.baseUrl)
        assertEquals(AppSettings.DEFAULT_API_KEY, debugDefaults.apiKey)
        assertEquals("gemini-flash-lite-latest", debugDefaults.liveModel)
        assertEquals("gemini-flash-lite-latest", debugDefaults.consolidatorModel)

        // Redaction strips raw secrets while emitting accurate boolean + vaultStatus flags
        val vaulted = AppSettings(
            baseUrl = "https://notes.example.com/v1",
            apiKey = "sk-live-secret",
            cfAccessClientId = "cf-id",
            cfAccessClientSecret = "cf-live-secret",
            theme = AppTheme.DARK,
            vaultStatus = VaultStatus.OK,
        )
        val redacted = vaulted.redactedForWeb()
        assertEquals("", redacted.apiKey)
        assertEquals("", redacted.cfAccessClientSecret)
        assertEquals(true, redacted.hasApiKey)
        assertEquals(true, redacted.hasCfAccess)
        assertEquals(VaultStatus.OK, redacted.vaultStatus)
        val encodedRedacted = json.encodeToString(redacted)
        assertTrue(!encodedRedacted.contains("sk-live-secret"))
        assertTrue(!encodedRedacted.contains("cf-live-secret"))
        assertTrue(encodedRedacted.contains("\"hasApiKey\":true"))
        assertTrue(encodedRedacted.contains("\"vaultStatus\":\"ok\""))
        assertTrue(!encodedRedacted.contains("clearApiKey"))
        assertEquals(redacted, json.decodeFromString<AppSettings>(encodedRedacted))

        // Partial-secret merge preserves vaulted secrets when blank, clears when clear*==true, overwrites when non-blank
        val kept = vaulted.mergeIncoming(
            AppSettings(
                baseUrl = "https://updated.example.com/v1",
                apiKey = "",
                cfAccessClientId = "cf-id-2",
                cfAccessClientSecret = "",
                theme = AppTheme.LIGHT,
            ),
        )
        assertEquals("sk-live-secret", kept.apiKey)
        assertEquals("cf-live-secret", kept.cfAccessClientSecret)
        assertEquals("https://updated.example.com/v1", kept.baseUrl)

        val clearedOne = vaulted.mergeIncoming(
            AppSettings(
                baseUrl = vaulted.baseUrl,
                apiKey = "",
                cfAccessClientSecret = "",
                clearApiKey = true,
            ),
        )
        assertEquals("", clearedOne.apiKey)
        assertEquals("cf-live-secret", clearedOne.cfAccessClientSecret)
        assertEquals(false, clearedOne.hasApiKey)
        assertEquals(true, clearedOne.hasCfAccess)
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

    private fun locateGoldenVectorsFile(): File {
        var dir: File? = File(System.getProperty("user.dir")).canonicalFile
        while (dir != null) {
            val candidate = File(dir, "contracts/golden-vectors/bridge-roundtrip.json")
            if (candidate.isFile) {
                return candidate
            }
            dir = dir.parentFile
        }
        error("Could not locate contracts/golden-vectors/bridge-roundtrip.json from ${System.getProperty("user.dir")}")
    }

    private fun assertJsonSemanticallyEqual(expected: JsonElement, actual: JsonElement, path: String = "$") {
        when {
            expected is JsonNull && actual is JsonNull -> return
            expected is JsonObject && actual is JsonObject -> {
                assertEquals(expected.keys, actual.keys, "JSON object keys mismatch at $path")
                for (key in expected.keys) {
                    assertJsonSemanticallyEqual(
                        expected.getValue(key),
                        actual.getValue(key),
                        "$path.$key",
                    )
                }
            }
            expected is JsonArray && actual is JsonArray -> {
                assertEquals(expected.size, actual.size, "JSON array size mismatch at $path")
                for (i in expected.indices) {
                    assertJsonSemanticallyEqual(expected[i], actual[i], "$path[$i]")
                }
            }
            expected is JsonPrimitive && actual is JsonPrimitive -> {
                if (expected.isString || actual.isString) {
                    assertEquals(expected.isString, actual.isString, "JSON string/non-string mismatch at $path")
                    assertEquals(expected.content, actual.content, "JSON string mismatch at $path")
                } else {
                    val expNum = expected.doubleOrNull
                    val actNum = actual.doubleOrNull
                    if (expNum != null && actNum != null) {
                        assertTrue(
                            abs(expNum - actNum) <= 1e-6,
                            "JSON numeric mismatch at $path: expected=$expNum actual=$actNum",
                        )
                    } else {
                        assertEquals(expected.content, actual.content, "JSON primitive mismatch at $path")
                    }
                }
            }
            else -> assertEquals(expected, actual, "JSON type mismatch at $path")
        }
    }

    private fun decodeAndReencodeTypedPayload(modelName: String, payload: JsonObject): JsonElement =
        when (modelName) {
            "HydrateStatePayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(HydrateStatePayload.serializer(), payload))
            "ApplyPatchOpsPayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(ApplyPatchOpsPayload.serializer(), payload))
            "LiveTranscriptPayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(LiveTranscriptPayload.serializer(), payload))
            "AudioStatusPayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(AudioStatusPayload.serializer(), payload))
            "PlaybackProgress" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(PlaybackProgress.serializer(), payload))
            "SearchResultsPayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(SearchResultsPayload.serializer(), payload))
            "EndpointHealth" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(EndpointHealth.serializer(), payload))
            "ExportResultPayload" ->
                json.encodeToJsonElement(json.decodeFromJsonElement(ExportResultPayload.serializer(), payload))
            else -> error("Unsupported golden vector payloadModel: $modelName")
        }

    @Test
    fun goldenBridgeRoundTripVectorsMatchKotlinSerialization() {
        val root = json.parseToJsonElement(locateGoldenVectorsFile().readText()).jsonObject
        val registries = root.getValue("registries").jsonObject

        // 1. Verify BridgeMessageType constants match canonical 8 + 23 registries without source scraping
        val ktConstValues = BridgeMessageType::class.java.declaredFields
            .filter { Modifier.isStatic(it.modifiers) && it.type == String::class.java }
            .map { it.get(null) as String }
            .toSet()
        val expectedKotlinTypes = registries.getValue("kotlinMessageTypes").jsonArray.map { it.jsonPrimitive.content }
        val expectedWebTypes = registries.getValue("webMessageTypes").jsonArray.map { it.jsonPrimitive.content }
        assertEquals(8, expectedKotlinTypes.size)
        assertEquals(23, expectedWebTypes.size)
        assertEquals((expectedKotlinTypes + expectedWebTypes).toSet(), ktConstValues)

        // 2. Verify all enum wire names match canonical registries
        assertEquals(
            registries.getValue("blockTypes").jsonArray.map { it.jsonPrimitive.content },
            BlockType.entries.map { it.wireName },
        )
        assertEquals(
            registries.getValue("blockStatuses").jsonArray.map { it.jsonPrimitive.content },
            BlockStatus.entries.map { it.wireName },
        )
        assertEquals(
            registries.getValue("calloutKinds").jsonArray.map { it.jsonPrimitive.content },
            CalloutKind.entries.map { it.wireName },
        )
        assertEquals(
            registries.getValue("lectureStatuses").jsonArray.map { it.jsonPrimitive.content },
            LectureStatus.entries.map { it.name },
        )
        assertEquals(
            registries.getValue("captureStates").jsonArray.map { it.jsonPrimitive.content },
            CaptureState.entries.map { it.name },
        )
        assertEquals(
            registries.getValue("appThemes").jsonArray.map { it.jsonPrimitive.content },
            AppTheme.entries.map { json.encodeToString(it).trim('"') },
        )
        assertEquals(
            registries.getValue("thinkingEffortModes").jsonArray.map { it.jsonPrimitive.content },
            ThinkingEffortMode.entries.map { json.encodeToString(it).trim('"') },
        )
        assertEquals(
            registries.getValue("exportModes").jsonArray.map { it.jsonPrimitive.content },
            ExportMode.entries.map { json.encodeToString(it).trim('"') },
        )

        // 3. Round-trip every Kotlin->Web golden envelope through BridgeEnvelope + typed payload serializer
        val kotlinVectors = root.getValue("kotlinToWeb").jsonArray
        assertTrue(kotlinVectors.size >= 8, "Expected at least 8 Kotlin->Web golden vectors")
        val coveredTypes = mutableSetOf<String>()
        for (item in kotlinVectors) {
            val obj = item.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val payloadModel = obj.getValue("payloadModel").jsonPrimitive.content
            val rawEnvelope = obj.getValue("envelope").jsonObject

            val decodedEnv = json.decodeFromJsonElement(BridgeEnvelope.serializer(), rawEnvelope)
            val reencodedEnv = json.decodeFromString<BridgeEnvelope>(json.encodeToString(decodedEnv))
            assertEquals(decodedEnv, reencodedEnv, "BridgeEnvelope round-trip failed for $id")

            val reencodedPayload = decodeAndReencodeTypedPayload(payloadModel, decodedEnv.payload)
            assertJsonSemanticallyEqual(decodedEnv.payload, reencodedPayload, "$id.payload")
            coveredTypes += decodedEnv.type
        }
        assertEquals(expectedKotlinTypes.toSet(), coveredTypes)

        // 4. Verify Web->Kotlin golden envelopes deserialize cleanly and match registry
        val webVectors = root.getValue("webToKotlin").jsonArray
        assertTrue(webVectors.size >= 8, "Expected at least 8 Web->Kotlin golden vectors")
        for (item in webVectors) {
            val obj = item.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val decodedEnv = json.decodeFromJsonElement(BridgeEnvelope.serializer(), obj.getValue("envelope"))
            assertTrue(decodedEnv.type in expectedWebTypes, "Unknown Web->Kotlin type in $id: ${decodedEnv.type}")
            assertEquals(decodedEnv, json.decodeFromString<BridgeEnvelope>(json.encodeToString(decodedEnv)))
        }

        // 5. Round-trip all 5 SanitizedBlockMutation variants
        val rawMutations = root.getValue("sanitizedMutations").jsonArray
        assertEquals(5, rawMutations.size)
        val decodedMutations = json.decodeFromString<List<SanitizedBlockMutation>>(rawMutations.toString())
        val reencodedMutations = json.encodeToJsonElement(decodedMutations)
        assertJsonSemanticallyEqual(rawMutations, reencodedMutations, "sanitizedMutations")

        // 6. Verify malformed/invalid golden vectors fail strict Kotlin deserialization/invariants
        val invalidVectors = root.getValue("invalidKotlinToWeb").jsonArray
        var kotlinNegativeChecks = 0
        for (item in invalidVectors) {
            val obj = item.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val payloadModel = obj["kotlinPayloadModel"]?.jsonPrimitive?.contentOrNull ?: continue
            val envelope = json.decodeFromJsonElement(BridgeEnvelope.serializer(), obj.getValue("envelope"))
            assertFails("Expected Kotlin serializer/invariant to reject invalid vector $id") {
                decodeAndReencodeTypedPayload(payloadModel, envelope.payload)
            }
            kotlinNegativeChecks += 1
        }
        assertTrue(kotlinNegativeChecks >= 5, "Expected >= 5 Kotlin negative contract checks")
    }
}
