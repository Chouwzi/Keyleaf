package com.keyleaf.aipipeline

import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CasCommitStatus
import com.keyleaf.core.model.SanitizedBlockMutation
import com.keyleaf.core.testutil.FakeSettingsRepository
import com.keyleaf.core.testutil.InMemoryNotebookRepository
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assume
import java.util.concurrent.TimeUnit
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class LiveAiEndpointIntegrationTest {
    private val adapter = OkHttpAiAdapter()
    private val liveModelOverride = System.getProperty("liveAiModel")
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: System.getenv("KEYLEAF_LIVE_AI_MODEL")?.trim()?.takeIf { it.isNotEmpty() }
    private val settings = if (liveModelOverride != null) {
        AppSettings(liveModel = liveModelOverride, consolidatorModel = liveModelOverride)
    } else {
        AppSettings()
    }

    @BeforeTest
    fun checkLiveServerReachable() {
        val required = System.getProperty("liveAiRequired")?.toBoolean() ?: false
        val probeClient = OkHttpClient.Builder()
            .connectTimeout(1500, TimeUnit.MILLISECONDS)
            .readTimeout(1500, TimeUnit.MILLISECONDS)
            .build()
        val advertisedModels: Set<String>? = runCatching {
            val req = Request.Builder().url("http://127.0.0.1:8045/v1/models").get().build()
            probeClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) return@use null
                val body = res.body?.string().orEmpty()
                runCatching {
                    Json.parseToJsonElement(body)
                        .jsonObject["data"]
                        ?.jsonArray
                        ?.mapNotNull { it.jsonObject["id"]?.jsonPrimitive?.content }
                        ?.toSet()
                        ?: emptySet()
                }.getOrDefault(emptySet())
            }
        }.getOrNull()
        val reachable = advertisedModels != null

        if (required) {
            assertTrue(reachable, "Live AI endpoint http://127.0.0.1:8045/v1 must be reachable when -DliveAiRequired=true")
        } else {
            Assume.assumeTrue("Live AI endpoint http://127.0.0.1:8045/v1 is not reachable", reachable)
            if (advertisedModels != null && advertisedModels.isNotEmpty() && settings.liveModel !in advertisedModels) {
                Assume.assumeTrue(
                    "Live AI endpoint http://127.0.0.1:8045/v1 does not advertise model '${settings.liveModel}'",
                    false,
                )
            }
        }
    }

    @Test
    fun liveTestConnectionSucceedsAndInvalidModelFailsWithZeroJargon() = runBlocking {
        val okHealth = adapter.testConnection(settings)
        assertTrue(okHealth.ok, "Expected live endpoint health ok, got error: ${okHealth.error}")
        assertTrue(okHealth.latencyMs >= 0L)
        assertNull(okHealth.error)

        val badModel = adapter.testConnection(settings.copy(liveModel = "nonexistent-model-xyz"))
        assertFalse(badModel.ok)
        val err = assertNotNull(badModel.error)
        assertTrue(err.isNotBlank())
        assertFalse(err.lowercase().contains("http"))
        assertFalse(err.lowercase().contains("404"))
        assertFalse(err.lowercase().contains("json"))
    }

    @Test
    fun liveAudioChunkTranscriptionProducesStructuredOpsFromOggFixture() = runBlocking {
        val oggBytes = javaClass.getResourceAsStream("/fixtures/lecture_sample.ogg")
            ?.use { it.readBytes() }
        assertNotNull(oggBytes, "Missing /fixtures/lecture_sample.ogg test resource")
        assertTrue(oggBytes.size > 1000)

        val contextBuilder = ContextBuilder()
        val parser = JsonRepairParser()
        val gatekeeper = AntiFlickerGatekeeper()

        val sysPrompt = contextBuilder.buildLiveSystemPrompt("BST, Binary Search Tree, O(log n)")
        val ctx = contextBuilder.buildLiveUserContext(emptyList(), emptyList(), 0L, 4775L)

        val raw = adapter.completeAudioChunk(
            settings = settings,
            systemPrompt = sysPrompt,
            userContext = ctx.userContext,
            audioOggBytes = oggBytes,
        )
        assertTrue(raw.latencyMs >= 0L)
        assertTrue(raw.rawContent.isNotBlank())

        val parsed = parser.parsePatchResponse(raw.rawContent)
        assertFalse(parsed.noLectureContent)
        assertTrue(
            parsed.verbatimHeard.lowercase().contains("binary search"),
            "Expected verbatimHeard to contain 'binary search', got: '${parsed.verbatimHeard}'",
        )

        val mutations = parsed.toSanitizedMutations(0L, 4775L)
        val sanitized = gatekeeper.sanitize(mutations, emptyList(), ctx.openConstructTargetId)
        assertTrue(sanitized.isNotEmpty(), "Expected >= 1 mutation from live model, raw=${raw.rawContent}")
    }

    @Test
    fun liveConsolidationWithMediumModelCommitsViaCas() = runBlocking {
        val repo = InMemoryNotebookRepository()
        val course = repo.createCourse("Algorithms", "#2563EB", "Binary Search Tree, O(log n)")
        val lecture = repo.createLecture(course.id, "BST Lecture", "master.ogg")

        repo.commitLivePatchBatch(
            lecture.id,
            listOf(
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.PARAGRAPH,
                    contentMd = "Binary search tree is a tree data structure where left child is smaller than parent.",
                    audioStartMs = 0L,
                    audioEndMs = 5000L,
                ),
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.PARAGRAPH,
                    contentMd = "Right child is greater than parent node.",
                    audioStartMs = 5000L,
                    audioEndMs = 9000L,
                ),
                SanitizedBlockMutation.AppendBlock(
                    type = BlockType.PARAGRAPH,
                    contentMd = "Average lookup time complexity is O of log n.",
                    audioStartMs = 9000L,
                    audioEndMs = 13_000L,
                ),
            ),
            "Binary search tree...",
        )

        val settingsRepo = FakeSettingsRepository(settings)

        val pipeline = LecturePatchPipeline(
            repository = repo,
            settingsRepository = settingsRepo,
            aiPort = adapter,
            oggCoalescer = { ByteArray(0) },
        )

        val result = pipeline.onSilenceDetected(lecture.id, 6_000L)
        assertTrue(result.committed, "Expected live consolidation CAS commit, got $result")
        assertEquals(CasCommitStatus.COMMITTED, result.status)
        val blocks = repo.getLectureSnapshot(lecture.id).blocks
        assertTrue(blocks.isNotEmpty())
        assertTrue(blocks.any { it.status == BlockStatus.STABLE })
    }
}
