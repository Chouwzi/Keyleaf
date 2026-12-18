package com.keyleaf.core.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class HostLinkContractTest {

    @Test
    fun endpointThinkingEffortSurvivesProjectionAndPartialUpdate() {
        val settings = AppSettings(thinkingEffortMode = ThinkingEffortMode.HIGH, customThinkingEffort = "xhigh")
        assertEquals(ThinkingEffortMode.HIGH, settings.toVaultProjection().endpoint.thinkingEffortMode)
        val updated = settings.mergeEndpointUpdate(EndpointConfigPatch(baseUrl = "https://example.com/v1"), null)
        assertEquals(ThinkingEffortMode.HIGH, updated.thinkingEffortMode)
        assertEquals("xhigh", updated.customThinkingEffort)
        assertFails { EndpointConfigPatch(customThinkingEffort = "x".repeat(49)) }
    }

    private val json = HostLinkCodec.strictJson

    private fun locateHostLinkGoldenFile(): File {
        var dir: File? = File(System.getProperty("user.dir")).canonicalFile
        while (dir != null) {
            val candidate = File(dir, "contracts/golden-vectors/host-link-v2.json")
            if (candidate.isFile) {
                return candidate
            }
            dir = dir.parentFile
        }
        error("Could not locate contracts/golden-vectors/host-link-v2.json from ${System.getProperty("user.dir")}")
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

    @Test
    fun roundTripsEveryValidFrameInHostLinkV2GoldenVectors() {
        val root = json.parseToJsonElement(locateHostLinkGoldenFile().readText()).jsonObject
        val validFrames = root.getValue("validFrames").jsonArray
        assertTrue(validFrames.size >= 12, "Expected at least 12 valid HostLink v2 vectors")

        val coveredFrames = mutableSetOf<String>()
        val coveredDomains = mutableSetOf<String>()

        for (entry in validFrames) {
            val obj = entry.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val frameType = obj.getValue("frameType").jsonPrimitive.content
            val domain = obj.getValue("domain").jsonPrimitive.content
            val rawFrameEl = obj.getValue("frame").jsonObject

            val decoded = HostLinkCodec.decodeAndValidate(rawFrameEl.toString())
            val reencodedRaw = HostLinkCodec.encodeFrame(decoded)
            val reencodedEl = json.parseToJsonElement(reencodedRaw)

            assertJsonSemanticallyEqual(rawFrameEl, reencodedEl, id)
            coveredFrames += frameType
            coveredDomains += domain
        }

        assertEquals(setOf("intent_req", "intent_res", "state_patch", "telemetry"), coveredFrames)
        assertEquals(setOf("notebook", "capture", "playback", "vault"), coveredDomains)
    }

    @Test
    fun rejectsEveryInvalidFrameInHostLinkV2GoldenVectors() {
        val root = json.parseToJsonElement(locateHostLinkGoldenFile().readText()).jsonObject
        val invalidFrames = root.getValue("invalidFrames").jsonArray
        assertTrue(invalidFrames.size >= 8, "Expected at least 8 invalid HostLink v2 vectors")

        for (entry in invalidFrames) {
            val obj = entry.jsonObject
            val id = obj.getValue("id").jsonPrimitive.content
            val reason = obj.getValue("reason").jsonPrimitive.content
            val rawFrame = obj.getValue("frame").toString()

            assertFails("Expected Kotlin HostLinkCodec to reject invalid vector '$id' ($reason)") {
                HostLinkCodec.decodeAndValidate(rawFrame)
            }
        }
    }

    @Test
    fun enforcesStudioPreferencesBoundsAndRedactedVaultProjection() {
        val defaults = StudioPreferences()
        assertEquals(NoteSummaryStyle.AUTO, defaults.summaryStyle)
        assertEquals("", defaults.customSummaryPrompt)
        assertEquals(FinalReviewDepth.THOROUGH, defaults.finalReviewDepth)
        assertEquals(CapturePace.BALANCED, defaults.capturePace)
        assertEquals(75, defaults.micSensitivity)
        assertTrue(defaults.noiseSuppression)
        assertTrue(defaults.autoRecordMeetings)
        assertFalse(defaults.saveLocalAudioBackup)

        assertFails { StudioPreferences(micSensitivity = -1) }
        assertFails { StudioPreferences(micSensitivity = 101) }
        assertFails { StudioPreferences(customSummaryPrompt = "x".repeat(601)) }

        val vaulted = AppSettings(
            baseUrl = "https://notes.example.com/v1",
            apiKey = "sk-super-secret",
            cfAccessClientId = "cf-id",
            cfAccessClientSecret = "cf-super-secret",
            theme = AppTheme.DARK,
            vaultStatus = VaultStatus.OK,
            preferences = defaults.copy(micSensitivity = 90, summaryStyle = NoteSummaryStyle.STUDY),
        )
        val projection = vaulted.toVaultProjection()
        val encoded = json.encodeToString(VaultProjection.serializer(), projection)
        assertFalse(encoded.contains("sk-super-secret"))
        assertFalse(encoded.contains("cf-super-secret"))
        assertFalse(encoded.contains("nativePlayback"))
        assertFalse(encoded.contains("backgroundCapture"))
        assertTrue(projection.hasApiKey)
        assertTrue(projection.hasCfAccess)
        assertEquals(HostCapabilities(cloudSync = false, byokMode = true, assistantAvailable = false), projection.capabilities)

        // Partial secret merge: omitted preserves, Clear clears, Overwrite replaces
        val partialMerged = vaulted.mergeEndpointUpdate(
            config = EndpointConfigPatch(baseUrl = "https://updated.example.com/v1"),
            writeOnlySecrets = WriteOnlySecrets(
                apiKey = SecretUpdate.Preserve,
                cfAccessClientSecret = SecretUpdate.Clear,
            ),
        )
        assertEquals("https://updated.example.com/v1", partialMerged.baseUrl)
        assertEquals("sk-super-secret", partialMerged.apiKey)
        assertEquals("", partialMerged.cfAccessClientSecret)
        assertEquals(true, partialMerged.hasApiKey)
        assertEquals(false, partialMerged.hasCfAccess)
        assertEquals(90, partialMerged.preferences.micSensitivity)
    }

    @Test
    fun rejectsFramesMissingSchemaRequiredFieldsDespiteKotlinDefaults() {
        val missingRequiredCases = listOf(
            "empty_notebook_reset" to """{"frame":"state_patch","kind":"reset","generation":1,"domain":"notebook","patch":{}}""",
            "empty_capture_reset" to """{"frame":"state_patch","kind":"reset","generation":1,"domain":"capture","patch":{}}""",
            "empty_playback_reset" to """{"frame":"state_patch","kind":"reset","generation":1,"domain":"playback","patch":{}}""",
            "empty_vault_reset" to """{"frame":"state_patch","kind":"reset","generation":1,"domain":"vault","patch":{}}""",
            "capture_telemetry_missing_lecture_id" to """{"frame":"telemetry","kind":"capture","payload":{"captureState":"RECORDING","elapsedMs":100,"rmsDb":-20,"pendingChunks":0,"isSilenced":false}}""",
            "playback_telemetry_missing_lecture_id" to """{"frame":"telemetry","kind":"playback","payload":{"positionMs":100,"durationMs":1000,"isPlaying":true,"speed":1.0}}""",
            "caption_telemetry_missing_lecture_id" to """{"frame":"telemetry","kind":"caption","payload":{"text":"hi","timestampMs":100,"source":"live_audio"}}""",
            "save_anchor_missing_block_id" to """{"frame":"intent_req","intentId":"op_anc","domain":"notebook","op":"notebook.saveAnchor","payload":{"lectureId":"l_1"}}""",
            "vault_delta_missing_nested_capability_key" to """{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"capabilities":{"cloudSync":false,"byokMode":true}}}""",
            "vault_delta_missing_nested_endpoint_key" to """{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"endpoint":{"baseUrl":"https://x.test/v1"}}}""",
            "vault_delta_missing_nested_preference_key" to """{"frame":"state_patch","kind":"delta","generation":1,"domain":"vault","patch":{"preferences":{"summaryStyle":"auto"}}}""",
            "notebook_delta_missing_refinement_key" to """{"frame":"state_patch","kind":"delta","generation":1,"domain":"notebook","patch":{"refinement":{"phase":"idle","label":"","progress":0}}}""",
        )
        for ((name, raw) in missingRequiredCases) {
            assertFails("Expected HostLinkCodec to reject '$name' for missing required fields") {
                HostLinkCodec.decodeAndValidate(raw)
            }
        }
    }
}
