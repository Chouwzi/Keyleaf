package com.keyleaf.aipipeline

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.BlockStatus
import com.keyleaf.core.model.BlockType
import com.keyleaf.core.model.CalloutKind
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.model.NoteBlock
import com.keyleaf.core.port.AiCompletionPort
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.Base64
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class RoutingAiCompletionAdapterTest {

    private var server: TestLoopbackServer? = null
    private val json = Json { ignoreUnknownKeys = true }

    @AfterTest
    fun tearDown() {
        server?.stop()
        server = null
    }

    @Test
    fun delegatesAllCallsToByokAdapterWhenHostedModeIsFalse() = runTest {
        val byokCalls = CopyOnWriteArrayList<String>()
        val fakeByok = object : AiCompletionPort {
            override suspend fun completeAudioChunk(
                settings: AppSettings,
                systemPrompt: String,
                userContext: String,
                audioOggBytes: ByteArray,
            ): AiRawResponse {
                byokCalls.add("completeAudioChunk:${settings.liveModel}")
                return AiRawResponse("""{"verbatim_heard":"byok","ops":[]}""", settings.liveModel, 15L)
            }

            override suspend fun consolidateDrafts(
                settings: AppSettings,
                systemPrompt: String,
                draftsJson: String,
            ): AiRawResponse {
                byokCalls.add("consolidateDrafts:${settings.consolidatorModel}")
                return AiRawResponse("""{"ops":[]}""", settings.consolidatorModel, 25L)
            }

            override suspend fun testConnection(settings: AppSettings): EndpointHealth {
                byokCalls.add("testConnection:${settings.baseUrl}")
                return EndpointHealth(ok = true, latencyMs = 10L, model = settings.liveModel)
            }
        }

        val adapter = RoutingAiCompletionAdapter(
            isHostedMode = { false },
            hostedClient = null,
            byokAdapter = fakeByok,
        )
        val settings = AppSettings(
            baseUrl = "https://personal.example/v1",
            apiKey = "sk-personal",
            liveModel = "gemini-flash-lite-latest",
            consolidatorModel = "gemini-2.5-flash",
        )

        val health = adapter.testConnection(settings)
        assertTrue(health.ok)
        val chunk = adapter.completeAudioChunk(settings, "sys", "ctx", byteArrayOf(1, 2, 3))
        assertEquals("gemini-flash-lite-latest", chunk.model)
        val consolidated = adapter.consolidateDrafts(settings, "sys", "{}")
        assertEquals("gemini-2.5-flash", consolidated.model)

        assertEquals(
            listOf(
                "testConnection:https://personal.example/v1",
                "completeAudioChunk:gemini-flash-lite-latest",
                "consolidateDrafts:gemini-2.5-flash",
            ),
            byokCalls,
        )
    }

    @Test
    fun routesHostedModeToCloudBackboneWithNativeOggSelfHealAndParserParity() = runTest {
        val synthesisCalls = AtomicInteger(0)
        val modelCatalogCalls = AtomicInteger(0)
        val receivedPaths = CopyOnWriteArrayList<String>()
        val receivedModels = CopyOnWriteArrayList<String>()
        val healedCallbacks = CopyOnWriteArrayList<Pair<String, String>>()
        var receivedOggBytes: ByteArray? = null

        val srv = startServer { req ->
            receivedPaths.add(req.path)
            when (req.path) {
                "/v1/health" -> jsonResp(
                    200,
                    """{"ok":true,"service":"keyleaf-cloud-backbone","version":"1.5.0"}""",
                )
                "/v1/models" -> {
                    modelCatalogCalls.incrementAndGet()
                    jsonResp(200, buildCatalogJson(authenticated = true, serverModeAvailable = true))
                }
                "/v1/synthesis/chunk_synthesis" -> {
                    val body = json.parseToJsonElement(req.body.decodeToString()).jsonObject
                    val model = body["model"]?.jsonPrimitive?.content.orEmpty()
                    receivedModels.add(model)
                    body["audioOggBase64"]?.jsonPrimitive?.content?.let {
                        receivedOggBytes = Base64.getDecoder().decode(it)
                    }
                    if (synthesisCalls.incrementAndGet() == 1 && model == "retired-fast-mode") {
                        jsonResp(400, """{"error":{"code":"MODEL_DISABLED"}}""")
                    } else {
                        jsonResp(
                            200,
                            """
                            {
                              "action": "chunk_synthesis",
                              "lectureId": "lec_android_hosted",
                              "provider": "gemini",
                              "model": "gemini-flash-lite-latest",
                              "audioDeliveryMode": "ogg_passthrough",
                              "verbatimTranscript": "AVL trees keep balance factor in -1, 0, 1.",
                              "answerMd": null,
                              "citations": [],
                              "mutations": [
                                {
                                  "type": "insert",
                                  "afterBlockId": null,
                                  "block": {
                                    "id": "blk_h1",
                                    "type": "bullet",
                                    "contentMd": "AVL balance factor stays in [-1, 1].",
                                    "codeLang": null,
                                    "calloutKind": null,
                                    "audioStartMs": 0,
                                    "audioEndMs": 4500,
                                    "status": "draft"
                                  }
                                }
                              ],
                              "skippedLockedBlockIds": []
                            }
                            """.trimIndent(),
                        )
                    }
                }
                "/v1/synthesis/polish" -> {
                    val body = json.parseToJsonElement(req.body.decodeToString()).jsonObject
                    receivedModels.add(body["model"]?.jsonPrimitive?.content.orEmpty())
                    jsonResp(
                        200,
                        """
                        {
                          "action": "polish",
                          "lectureId": "lec_android_hosted",
                          "provider": "gemini",
                          "model": "gemini-flash-lite-latest",
                          "audioDeliveryMode": "text_only",
                          "verbatimTranscript": "",
                          "answerMd": null,
                          "citations": [],
                          "mutations": [
                            {
                              "type": "update",
                              "block": {
                                "id": "blk_h1",
                                "type": "bullet",
                                "contentMd": "AVL balance factor remains in {-1, 0, 1}.",
                                "codeLang": null,
                                "calloutKind": null,
                                "audioStartMs": 0,
                                "audioEndMs": 4500,
                                "status": "stable"
                              }
                            }
                          ],
                          "skippedLockedBlockIds": []
                        }
                        """.trimIndent(),
                    )
                }
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }

        val cloudClient = CloudBackboneClient(
            CloudBackboneConfig(
                baseUrl = "http://127.0.0.1:${srv.port}",
                accessTokenProvider = { "jwt-hosted-token" },
                allowInsecureLoopback = true,
            ),
        )
        val neverCalledByok = object : AiCompletionPort {
            override suspend fun completeAudioChunk(
                settings: AppSettings,
                systemPrompt: String,
                userContext: String,
                audioOggBytes: ByteArray,
            ): AiRawResponse = error("BYOK should not be called in hosted mode")

            override suspend fun consolidateDrafts(
                settings: AppSettings,
                systemPrompt: String,
                draftsJson: String,
            ): AiRawResponse = error("BYOK should not be called in hosted mode")

            override suspend fun testConnection(settings: AppSettings): EndpointHealth =
                error("BYOK should not be called in hosted mode")
        }

        val adapter = RoutingAiCompletionAdapter(
            isHostedMode = { true },
            hostedClient = cloudClient,
            byokAdapter = neverCalledByok,
            lectureIdProvider = { "lec_android_hosted" },
            onModelHealed = { slot, model -> healedCallbacks.add(slot to model) },
        )

        // 1. Hosted testConnection passes for enabled model and fails cleanly for unavailable model
        val okHealth = adapter.testConnection(AppSettings(liveModel = "gemini-flash-lite-latest"))
        assertTrue(okHealth.ok)
        assertEquals("gemini-flash-lite-latest", okHealth.model)

        val missingModelHealth = adapter.testConnection(AppSettings(liveModel = "retired-fast-mode"))
        assertFalse(missingModelHealth.ok)
        assertEquals(CloudBackboneClient.USER_MSG_MODEL_NOT_ALLOWED, missingModelHealth.error)

        val catalogCallsBeforeChunks = modelCatalogCalls.get()

        // 2. Hosted completeAudioChunk sends native OggS bytes directly and self-heals on MODEL_DISABLED
        val sampleOgg = byteArrayOf(0x4F, 0x67, 0x67, 0x53, 0x00, 0x02) + ByteArray(32) { 0x11 }
        val rawChunk = adapter.completeAudioChunk(
            settings = AppSettings(liveModel = "retired-fast-mode"),
            systemPrompt = "ignored",
            userContext = "recent context",
            audioOggBytes = sampleOgg,
        )
        assertEquals("gemini-flash-lite-latest", rawChunk.model)
        assertContentEquals(sampleOgg, receivedOggBytes)
        assertEquals(listOf("fast" to "gemini-flash-lite-latest"), healedCallbacks)
        assertEquals(catalogCallsBeforeChunks + 1, modelCatalogCalls.get())

        // 2b. Second chunk with the same retired model uses cached self-healed model directly (zero extra 400 / /v1/models)
        val rawChunk2 = adapter.completeAudioChunk(
            settings = AppSettings(liveModel = "retired-fast-mode"),
            systemPrompt = "ignored",
            userContext = "recent context",
            audioOggBytes = sampleOgg,
        )
        assertEquals("gemini-flash-lite-latest", rawChunk2.model)
        assertEquals(catalogCallsBeforeChunks + 1, modelCatalogCalls.get())

        // Verify JsonRepairParser parses the hosted response directly for LecturePatchPipeline
        val parsedChunk = JsonRepairParser().parsePatchResponse(rawChunk.rawContent)
        assertEquals("AVL trees keep balance factor in -1, 0, 1.", parsedChunk.verbatimHeard)
        assertEquals(1, parsedChunk.ops.size)
        assertEquals("append_block", parsedChunk.ops[0].op)
        assertEquals("AVL balance factor stays in [-1, 1].", parsedChunk.ops[0].contentMd)

        // 3. Hosted consolidateDrafts calls /v1/synthesis/polish and produces parseable update_block op
        val rawPolish = adapter.consolidateDrafts(
            settings = AppSettings(consolidatorModel = "gemini-flash-lite-latest"),
            systemPrompt = "ignored",
            draftsJson = """{"draft_blocks":[{"id":"blk_h1","type":"bullet","content_md":"Draft","status":"draft"}]}""",
        )
        val parsedPolish = JsonRepairParser().parsePatchResponse(rawPolish.rawContent)
        assertEquals(1, parsedPolish.ops.size)
        assertEquals("update_block", parsedPolish.ops[0].op)
        assertEquals("blk_h1", parsedPolish.ops[0].targetId)

        assertEquals(
            listOf(
                "retired-fast-mode",
                "gemini-flash-lite-latest",
                "gemini-flash-lite-latest",
                "gemini-flash-lite-latest",
            ),
            receivedModels,
        )
    }

    @Test
    fun failsTestConnectionWhenServerUnavailableOrUnauthenticatedAndPreservesUserLockedLiveContextBlocks() = runTest {
        var serverModeAvailable = false
        var authenticated = true
        val capturedSynthesisBodies = CopyOnWriteArrayList<kotlinx.serialization.json.JsonObject>()

        val srv = startServer { req ->
            when (req.path) {
                "/v1/health" -> jsonResp(
                    200,
                    """{"ok":true,"service":"keyleaf-cloud-backbone","version":"1.5.0"}""",
                )
                "/v1/models" -> jsonResp(
                    200,
                    buildCatalogJson(
                        authenticated = authenticated,
                        serverModeAvailable = serverModeAvailable,
                    ),
                )
                "/v1/synthesis/chunk_synthesis" -> {
                    val body = json.parseToJsonElement(req.body.decodeToString()).jsonObject
                    capturedSynthesisBodies.add(body)
                    jsonResp(
                        200,
                        """
                        {
                          "action": "chunk_synthesis",
                          "lectureId": "lec_ctx_parity",
                          "provider": "gemini",
                          "model": "gemini-flash-lite-latest",
                          "audioDeliveryMode": "ogg_passthrough",
                          "verbatimTranscript": "Next spoken detail.",
                          "answerMd": null,
                          "citations": [],
                          "mutations": [],
                          "skippedLockedBlockIds": ["blk_locked"]
                        }
                        """.trimIndent(),
                    )
                }
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }

        val authClient = CloudBackboneClient(
            CloudBackboneConfig(
                baseUrl = "http://127.0.0.1:${srv.port}",
                accessTokenProvider = { "jwt-android-auth" },
                allowInsecureLoopback = true,
            ),
        )
        val anonClient = CloudBackboneClient(
            CloudBackboneConfig(
                baseUrl = "http://127.0.0.1:${srv.port}",
                accessTokenProvider = { "" },
                allowInsecureLoopback = true,
            ),
        )
        val adapter = RoutingAiCompletionAdapter(
            isHostedMode = { true },
            hostedClient = authClient,
            byokAdapter = OkHttpAiAdapter(),
            lectureIdProvider = { "lec_ctx_parity" },
        )

        // F-03: serverModeAvailable=false -> SERVICE_UNAVAILABLE
        val maintenanceHealth = adapter.testConnection(AppSettings(liveModel = "gemini-flash-lite-latest"))
        assertFalse(maintenanceHealth.ok)
        assertEquals(CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE, maintenanceHealth.error)

        // F-03: authenticated=false -> AUTH_REQUIRED
        serverModeAvailable = true
        authenticated = false
        val expiredHealth = adapter.testConnection(AppSettings(liveModel = "gemini-flash-lite-latest"))
        assertFalse(expiredHealth.ok)
        assertEquals(CloudBackboneClient.USER_MSG_AUTH_REQUIRED, expiredHealth.error)

        // F-03: blank client token -> AUTH_REQUIRED even if server omits/sets authenticated
        authenticated = true
        val anonAdapter = RoutingAiCompletionAdapter(
            isHostedMode = { true },
            hostedClient = anonClient,
            byokAdapter = OkHttpAiAdapter(),
        )
        val anonHealth = anonAdapter.testConnection(AppSettings(liveModel = "gemini-flash-lite-latest"))
        assertFalse(anonHealth.ok)
        assertEquals(CloudBackboneClient.USER_MSG_AUTH_REQUIRED, anonHealth.error)

        // F-04: real ContextBuilder.buildLiveUserContext() containing a user_locked block preserves existingBlocks + clean transcriptHint
        val liveBlocks = listOf(
            NoteBlock(
                id = "blk_h1",
                lectureId = "lec_ctx_parity",
                sortKey = "a0",
                type = BlockType.H1,
                contentMd = "Graph Algorithms",
                audioStartMs = 0L,
                audioEndMs = 1_000L,
                status = BlockStatus.STABLE,
                updatedAt = 1_000L,
            ),
            NoteBlock(
                id = "blk_locked",
                lectureId = "lec_ctx_parity",
                sortKey = "a1",
                type = BlockType.PARAGRAPH,
                contentMd = "User hand-edited invariant\nSecond line preserved.",
                audioStartMs = 1_000L,
                audioEndMs = 2_000L,
                status = BlockStatus.USER_LOCKED,
                updatedAt = 2_000L,
            ),
            NoteBlock(
                id = "blk_code",
                lectureId = "lec_ctx_parity",
                sortKey = "a2",
                type = BlockType.CODE,
                contentMd = "fun bfs() {\n    queue.add(0)\n}",
                codeLang = "kotlin",
                audioStartMs = 2_000L,
                audioEndMs = 3_000L,
                status = BlockStatus.DRAFT,
                updatedAt = 3_000L,
            ),
            NoteBlock(
                id = "blk_warn",
                lectureId = "lec_ctx_parity",
                sortKey = "a3",
                type = BlockType.CALLOUT,
                contentMd = "Do not revisit visited nodes.",
                calloutKind = CalloutKind.WARNING,
                audioStartMs = 3_000L,
                audioEndMs = 4_000L,
                status = BlockStatus.DRAFT,
                updatedAt = 4_000L,
            ),
        )
        val builtCtx = ContextBuilder().buildLiveUserContext(
            blocks = liveBlocks,
            recentTranscripts = listOf("First spoken sentence.", "Second spoken sentence."),
            chunkStartMs = 0L,
            chunkEndMs = 5_000L,
        )
        val sampleOgg = byteArrayOf(0x4F, 0x67, 0x67, 0x53, 0x00, 0x02) + ByteArray(32) { 0x11 }
        adapter.completeAudioChunk(
            settings = AppSettings(liveModel = "gemini-flash-lite-latest"),
            systemPrompt = "ignored",
            userContext = builtCtx.userContext,
            audioOggBytes = sampleOgg,
        )

        assertEquals(1, capturedSynthesisBodies.size)
        val sentBody = capturedSynthesisBodies[0]
        val sentBlocks = sentBody["existingBlocks"]?.jsonArray.orEmpty()
        assertEquals(4, sentBlocks.size)
        val lockedJson = sentBlocks.first { it.jsonObject["id"]?.jsonPrimitive?.content == "blk_locked" }.jsonObject
        assertEquals("user_locked", lockedJson["status"]?.jsonPrimitive?.content)
        assertTrue(lockedJson["contentMd"]?.jsonPrimitive?.content.orEmpty().contains("Second line preserved."))
        val codeJson = sentBlocks.first { it.jsonObject["id"]?.jsonPrimitive?.content == "blk_code" }.jsonObject
        assertEquals("kotlin", codeJson["codeLang"]?.jsonPrimitive?.content)
        val warnJson = sentBlocks.first { it.jsonObject["id"]?.jsonPrimitive?.content == "blk_warn" }.jsonObject
        assertEquals("warning", warnJson["calloutKind"]?.jsonPrimitive?.content)
        val sentHint = sentBody["transcriptHint"]?.jsonPrimitive?.content.orEmpty()
        assertEquals("First spoken sentence.\nSecond spoken sentence.", sentHint)
        assertFalse(sentHint.contains("CLIP_WINDOW_MS"))
        assertFalse(sentHint.contains("RECENT_BLOCKS"))

        // F-04: explicit blocksProvider takes precedence when wired
        val injectedAdapter = RoutingAiCompletionAdapter(
            isHostedMode = { true },
            hostedClient = authClient,
            byokAdapter = OkHttpAiAdapter(),
            lectureIdProvider = { "lec_ctx_parity" },
            blocksProvider = {
                listOf(
                    HostedSynthesisContextBlock(
                        id = "blk_db_locked",
                        sortKey = "b0",
                        type = "paragraph",
                        contentMd = "From repository",
                        status = "user_locked",
                        revision = 7,
                    ),
                )
            },
        )
        injectedAdapter.completeAudioChunk(
            settings = AppSettings(liveModel = "gemini-flash-lite-latest"),
            systemPrompt = "ignored",
            userContext = builtCtx.userContext,
            audioOggBytes = sampleOgg,
        )
        val dbSentBlocks = capturedSynthesisBodies[1]["existingBlocks"]?.jsonArray.orEmpty()
        assertEquals(1, dbSentBlocks.size)
        assertEquals("blk_db_locked", dbSentBlocks[0].jsonObject["id"]?.jsonPrimitive?.content)
        assertEquals("user_locked", dbSentBlocks[0].jsonObject["status"]?.jsonPrimitive?.content)
    }

    private fun buildCatalogJson(
        authenticated: Boolean,
        serverModeAvailable: Boolean,
    ): String = """
        {
          "catalogVersion": 1,
          "updatedAt": 1765450000000,
          "defaultFastModel": "gemini-flash-lite-latest",
          "defaultDeepModel": "gemini-flash-lite-latest",
          "authenticated": $authenticated,
          "serverModeAvailable": $serverModeAvailable,
          "models": [
            {
              "id": "gemini-flash-lite-latest",
              "displayName": "Gemini Flash Lite",
              "provider": "gemini",
              "tier": "fast",
              "roles": ["fast", "deep"],
              "supportsAudio": true,
              "supportsNativeOgg": true,
              "supportsStreaming": true,
              "priority": 10,
              "isDefaultFast": true,
              "isDefaultDeep": true
            }
          ]
        }
    """.trimIndent()

    @Test
    fun surfacesPlainErrorWhenHostedClientIsNullOrThrowsCloudError() = runTest {
        val adapterWithoutClient = RoutingAiCompletionAdapter(
            isHostedMode = { true },
            hostedClient = null,
            byokAdapter = OkHttpAiAdapter(),
        )
        val health = adapterWithoutClient.testConnection(AppSettings())
        assertFalse(health.ok)
        assertEquals(CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE, health.error)

        val ex = assertFailsWith<AiAdapterException> {
            adapterWithoutClient.consolidateDrafts(AppSettings(), "sys", "{}")
        }
        assertEquals(CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE, ex.userMessage)
    }

    private fun startServer(handler: (Req) -> Resp): TestLoopbackServer {
        val srv = TestLoopbackServer(handler)
        srv.start()
        server = srv
        return srv
    }

    private fun jsonResp(status: Int, body: String): Resp = Resp(status, body.toByteArray(Charsets.UTF_8))

    private data class Req(val method: String, val path: String, val body: ByteArray)
    private data class Resp(val status: Int, val body: ByteArray)

    private class TestLoopbackServer(private val handler: (Req) -> Resp) {
        private val serverSocket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val executor = Executors.newCachedThreadPool()
        private val running = AtomicBoolean(true)
        val port: Int get() = serverSocket.localPort

        fun start() {
            executor.submit {
                while (running.get()) {
                    val socket = try {
                        serverSocket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    executor.submit { handleSocket(socket) }
                }
            }
        }

        fun stop() {
            running.set(false)
            runCatching { serverSocket.close() }
            executor.shutdownNow()
        }

        private fun handleSocket(socket: Socket) {
            socket.use { s ->
                s.soTimeout = 5_000
                val input = s.getInputStream()
                val requestLine = readLine(input) ?: return
                val parts = requestLine.split(" ")
                if (parts.size < 2) return
                val method = parts[0]
                val path = parts[1].substringBefore('?')
                var contentLength = 0
                while (true) {
                    val line = readLine(input) ?: break
                    if (line.isEmpty()) break
                    val idx = line.indexOf(':')
                    if (idx > 0 && line.substring(0, idx).equals("content-length", ignoreCase = true)) {
                        contentLength = line.substring(idx + 1).trim().toIntOrNull() ?: 0
                    }
                }
                val body = ByteArray(contentLength)
                var readTotal = 0
                while (readTotal < contentLength) {
                    val r = input.read(body, readTotal, contentLength - readTotal)
                    if (r < 0) break
                    readTotal += r
                }
                val resp = handler(Req(method, path, body))
                val out = s.getOutputStream()
                val header = buildString {
                    append("HTTP/1.1 ${resp.status} OK\r\n")
                    append("Content-Type: application/json; charset=utf-8\r\n")
                    append("Content-Length: ${resp.body.size}\r\n")
                    append("Connection: close\r\n\r\n")
                }
                out.write(header.toByteArray(Charsets.US_ASCII))
                out.write(resp.body)
                out.flush()
            }
        }

        private fun readLine(input: InputStream): String? {
            val out = ByteArrayOutputStream()
            var prev = -1
            while (true) {
                val b = input.read()
                if (b < 0) return if (out.size() == 0) null else out.toByteArray().toString(Charsets.US_ASCII)
                if (b == '\n'.code) {
                    val bytes = out.toByteArray()
                    val end = if (prev == '\r'.code && bytes.isNotEmpty()) bytes.size - 1 else bytes.size
                    return String(bytes, 0, end, Charsets.US_ASCII)
                }
                out.write(b)
                prev = b
            }
        }
    }
}
