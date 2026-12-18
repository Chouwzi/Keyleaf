package com.keyleaf.aipipeline

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Authenticator
import okhttp3.Cache
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.regex.Pattern
import kotlin.test.AfterTest
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class CloudBackboneClientTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private var server: LoopbackHttpServer? = null
    private val json = Json { ignoreUnknownKeys = true }

    @AfterTest
    fun tearDown() {
        server?.stop()
        server = null
    }

    @Test
    fun enforcesStrictUrlPolicyAndRejectsNonLoopbackCleartext() {
        // Default allowInsecureLoopback = false rejects all cleartext http://, including loopback
        for (url in listOf(
            "http://127.0.0.1:8787",
            "http://localhost:8787/v1",
            "http://[::1]:8787",
            "http://api.keyleaf.app",
            "http://10.0.2.2:8787",
            "ftp://api.keyleaf.app",
            "https://user:pass@api.keyleaf.app",
            "https://api.keyleaf.app?token=abc",
            "https://api.keyleaf.app#frag",
            "   ",
        )) {
            val ex = assertFailsWith<CloudBackboneException>("Expected rejection for $url") {
                CloudBackboneClient.validateAndNormalizeBaseUrl(url, allowInsecureLoopback = false)
            }
            assertEquals(CloudErrorCode.INVALID_ENDPOINT, ex.errorCode)
            assertPlainLanguageZeroJargon(ex.userMessage)
        }

        // Even with allowInsecureLoopback = true, non-loopback cleartext MUST fail closed
        for (url in listOf(
            "http://api.keyleaf.app",
            "http://10.0.2.2:8787",
            "http://127.0.0.2:8787",
            "http://0.0.0.0:8787",
            "http://localhost.evil.com:8787",
            "http://192.168.1.50:8787",
        )) {
            val ex = assertFailsWith<CloudBackboneException>("Expected rejection for $url") {
                CloudBackboneClient.validateAndNormalizeBaseUrl(url, allowInsecureLoopback = true)
            }
            assertEquals(CloudErrorCode.INVALID_ENDPOINT, ex.errorCode)
        }

        // Strict loopback hosts allowed when explicitly opted-in, and HTTPS allowed always
        assertEquals(
            "http://127.0.0.1:8787/",
            CloudBackboneClient.validateAndNormalizeBaseUrl("http://127.0.0.1:8787/v1/", allowInsecureLoopback = true).toString(),
        )
        assertEquals(
            "http://localhost:8787/",
            CloudBackboneClient.validateAndNormalizeBaseUrl("http://localhost:8787", allowInsecureLoopback = true).toString(),
        )
        assertEquals(
            "http://[::1]:8787/",
            CloudBackboneClient.validateAndNormalizeBaseUrl("http://[::1]:8787/v1", allowInsecureLoopback = true).toString(),
        )
        assertEquals(
            "https://api.keyleaf.app/",
            CloudBackboneClient.validateAndNormalizeBaseUrl("https://api.keyleaf.app/v1", allowInsecureLoopback = false).toString(),
        )
    }

    @Test
    fun blocksRedirectsWithoutForwardingAuthorizationHeader() = runTest {
        val secondaryHitCount = AtomicInteger(0)
        var serverPort = 0
        val srv = startServer { req ->
            when (req.path) {
                "/v1/sync/rebalance" -> HttpResp(
                    statusCode = 302,
                    body = ByteArray(0),
                    extraHeaders = mapOf("Location" to "http://127.0.0.1:$serverPort/steal"),
                )
                "/steal" -> {
                    secondaryHitCount.incrementAndGet()
                    jsonResp(200, """{"ok":true}""")
                }
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }
        serverPort = srv.port

        val client = createLoopbackClient(srv.port, token = "jwt-secret-should-not-follow")
        val ex = assertFailsWith<CloudBackboneException> {
            client.rebalanceLecture("lec_redirect_1")
        }
        assertEquals(CloudErrorCode.REDIRECT_BLOCKED, ex.errorCode)
        assertEquals(302, ex.httpStatus)
        assertEquals(0, secondaryHitCount.get(), "Redirect target must never be contacted")
        assertPlainLanguageZeroJargon(ex.userMessage)
    }

    @Test
    fun pushOpsAndPullOpsSendBearerHeaderEnforceIdempotencyAndSurfaceUserLockedConflicts() = runTest {
        val capturedAuth = CopyOnWriteArrayList<String>()
        val capturedQueries = CopyOnWriteArrayList<String>()
        val pushCallCount = AtomicInteger(0)

        val srv = startServer { req ->
            capturedAuth.add(req.headers["authorization"].orEmpty())

            when {
                req.method == "POST" && req.path == "/v1/sync/ops" -> {
                    val reqJson = json.parseToJsonElement(req.body.decodeToString()).jsonObject
                    val opsArray = reqJson["ops"]!!.jsonArray
                    val firstOpId = opsArray[0].jsonObject["clientOpId"]!!.jsonPrimitive.content
                    val attempt = pushCallCount.incrementAndGet()

                    when (attempt) {
                        1 -> {
                            // Standard Worker HTTP 200 response with 1 APPLIED + 1 CONFLICT(USER_LOCKED)
                            jsonResp(
                                200,
                                """
                                {
                                  "results": [
                                    {
                                      "clientOpId": "$firstOpId",
                                      "outcome": "APPLIED",
                                      "serverSeq": 11,
                                      "revision": 1,
                                      "conflictReason": null,
                                      "needsRebalance": false
                                    },
                                    {
                                      "clientOpId": "op-locked-1",
                                      "outcome": "CONFLICT",
                                      "serverSeq": null,
                                      "revision": 4,
                                      "conflictReason": "USER_LOCKED",
                                      "needsRebalance": false
                                    }
                                  ],
                                  "shouldRebalanceLectureIds": []
                                }
                                """.trimIndent(),
                            )
                        }
                        2 -> {
                            // Idempotent retry with same clientOpId returns DUPLICATE
                            jsonResp(
                                200,
                                """
                                {
                                  "results": [
                                    {
                                      "clientOpId": "$firstOpId",
                                      "outcome": "DUPLICATE",
                                      "serverSeq": 11,
                                      "revision": 1,
                                      "conflictReason": null,
                                      "needsRebalance": false
                                    }
                                  ],
                                  "shouldRebalanceLectureIds": []
                                }
                                """.trimIndent(),
                            )
                        }
                        3 -> {
                            // Direct HTTP 409 CONFLICT user_locked payload
                            jsonResp(
                                409,
                                """
                                {
                                  "error": {
                                    "code": "SYNC_ITEM_LOCKED",
                                    "conflictReason": "USER_LOCKED",
                                    "clientOpId": "$firstOpId",
                                    "revision": 7,
                                    "userMessage": "This note was edited by you and was kept unchanged."
                                  }
                                }
                                """.trimIndent(),
                            )
                        }
                        4 -> {
                            // Unrecognized non-JSON 409 from an upstream proxy must throw SYNC_STALE_CHANGE
                            HttpResp(409, "<html>Conflict</html>".toByteArray())
                        }
                        5 -> {
                            // Multi-op batch 409 WITHOUT clientOpId must NOT mark all ops USER_LOCKED
                            jsonResp(
                                409,
                                """{"error":{"code":"SYNC_ITEM_LOCKED","conflictReason":"USER_LOCKED"}}""",
                            )
                        }
                        6 -> {
                            // Multi-op batch 409 with MISMATCHED clientOpId must NOT mark unrelated ops USER_LOCKED
                            jsonResp(
                                409,
                                """{"error":{"code":"SYNC_ITEM_LOCKED","conflictReason":"USER_LOCKED","clientOpId":"op-unknown-999"}}""",
                            )
                        }
                        else -> {
                            // Multi-op batch 409 with EXACT matching clientOpId scopes result strictly to that op
                            jsonResp(
                                409,
                                """{"error":{"code":"SYNC_ITEM_LOCKED","conflictReason":"USER_LOCKED","clientOpId":"op-locked-1","revision":8}}""",
                            )
                        }
                    }
                }
                req.method == "GET" && req.path == "/v1/sync/ops" -> {
                    capturedQueries.add(req.query)
                    jsonResp(
                        200,
                        """
                        {
                          "ops": [
                            {
                              "serverSeq": 12,
                              "userId": "00000000-0000-4000-8000-000000000001",
                              "clientOpId": "op-remote-12",
                              "lectureId": "lec_1",
                              "entityType": "note_block",
                              "entityId": "blk_9",
                              "opKind": "user_edit_block",
                              "actor": "user",
                              "baseRevision": 1,
                              "resultingRevision": 2,
                              "rebalanceEpoch": null,
                              "payload": { "contentMd": "User locked note" },
                              "createdAt": 1700000000000
                            }
                          ],
                          "latestSeq": 12,
                          "hasMore": true
                        }
                        """.trimIndent(),
                    )
                }
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }

        val token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyLTEifQ.sig12345678"
        val client = createLoopbackClient(srv.port, token = token)

        val insertOp = CloudSyncOpInput(
            clientOpId = "op-insert-1",
            lectureId = "lec_1",
            entityId = "blk_1",
            opKind = CloudSyncOpKind.INSERT_BLOCK,
            actor = CloudSyncActor.USER,
            payload = buildJsonObject {
                put("sortKey", "V")
                put("type", "paragraph")
                put("contentMd", "Hello")
            },
        )
        val lockedAiOp = CloudSyncOpInput(
            clientOpId = "op-locked-1",
            lectureId = "lec_1",
            entityId = "blk_locked",
            opKind = CloudSyncOpKind.UPDATE_BLOCK,
            actor = CloudSyncActor.AI_SYNTHESIS,
            baseRevision = 4,
            payload = buildJsonObject { put("contentMd", "AI rewrite") },
        )

        // 1. Batch push with mixed APPLIED + USER_LOCKED conflict
        val push1 = client.pushOps(listOf(insertOp, lockedAiOp))
        assertEquals(200, push1.httpStatus)
        assertEquals(2, push1.results.size)
        assertEquals(CloudSyncOutcome.APPLIED, push1.results[0].outcome)
        assertEquals(11L, push1.results[0].serverSeq)
        assertTrue(push1.hasUserLockedConflict)
        assertEquals("op-locked-1", push1.userLockedConflicts.single().clientOpId)
        assertEquals(4, push1.userLockedConflicts.single().revision)

        // 2. Idempotent retry returns DUPLICATE
        val push2 = client.pushOps(listOf(insertOp))
        assertEquals(CloudSyncOutcome.DUPLICATE, push2.results.single().outcome)
        assertEquals(11L, push2.results.single().serverSeq)

        // 3. Direct HTTP 409 CONFLICT user_locked surfaces cleanly without throwing or overwriting
        val push409 = client.pushOps(listOf(lockedAiOp))
        assertEquals(409, push409.httpStatus)
        assertTrue(push409.hasUserLockedConflict)
        assertEquals(CloudSyncOutcome.CONFLICT, push409.results.single().outcome)
        assertEquals(CloudSyncConflictReason.USER_LOCKED, push409.results.single().conflictReason)
        assertEquals(7, push409.results.single().revision)

        // 3b. Client-side rejects padded/reserved clientOpId before hitting the wire
        for (badOpId in listOf("", " op-padded ", "rebalance:lec_1:1", "op\nbad")) {
            assertEquals(
                CloudErrorCode.INVALID_REQUEST,
                assertFailsWith<CloudBackboneException> {
                    client.pushOps(listOf(insertOp.copy(clientOpId = badOpId)))
                }.errorCode,
            )
        }

        // 3c. Unrecognized non-JSON HTTP 409 throws SYNC_STALE_CHANGE instead of misclassifying as USER_LOCKED
        val proxy409 = assertFailsWith<CloudBackboneException> {
            client.pushOps(listOf(insertOp))
        }
        assertEquals(CloudErrorCode.SYNC_STALE_CHANGE, proxy409.errorCode)
        assertEquals(409, proxy409.httpStatus)
        assertPlainLanguageZeroJargon(proxy409.userMessage)

        // 3d. Multi-op batch HTTP 409 with missing or mismatched clientOpId throws instead of dropping unrelated ops
        val batchMissingId409 = assertFailsWith<CloudBackboneException> {
            client.pushOps(listOf(insertOp, lockedAiOp))
        }
        assertEquals(CloudErrorCode.SYNC_ITEM_LOCKED, batchMissingId409.errorCode)
        assertEquals(409, batchMissingId409.httpStatus)
        assertPlainLanguageZeroJargon(batchMissingId409.userMessage)

        val batchMismatchId409 = assertFailsWith<CloudBackboneException> {
            client.pushOps(listOf(insertOp, lockedAiOp))
        }
        assertEquals(CloudErrorCode.SYNC_ITEM_LOCKED, batchMismatchId409.errorCode)
        assertEquals(409, batchMismatchId409.httpStatus)

        // 3e. Multi-op batch HTTP 409 with exact matching clientOpId scopes conflict strictly to that op only
        val batchScoped409 = client.pushOps(listOf(insertOp, lockedAiOp))
        assertEquals(409, batchScoped409.httpStatus)
        assertEquals(1, batchScoped409.results.size)
        assertEquals("op-locked-1", batchScoped409.results.single().clientOpId)
        assertEquals(8, batchScoped409.results.single().revision)
        assertTrue(batchScoped409.hasUserLockedConflict)

        // 4. pullOps query params and parsing
        val pulled = client.pullOps(sinceSeq = 11L, limit = 50)
        assertEquals(listOf("afterSeq=11&limit=50"), capturedQueries)
        assertEquals(12L, pulled.latestSeq)
        assertTrue(pulled.hasMore)
        assertEquals("op-remote-12", pulled.ops.single().clientOpId)
        assertEquals(CloudSyncOpKind.USER_EDIT_BLOCK, pulled.ops.single().opKind)

        // Every request carried the exact Authorization: Bearer header
        assertEquals(8, capturedAuth.size)
        assertTrue(capturedAuth.all { it == "Bearer $token" })
    }

    @Test
    fun rebalanceLectureParsesEpochSeqAndKeyMapAndRejectsTraversalIds() = runTest {
        val srv = startServer { req ->
            assertEquals("POST", req.method)
            assertEquals("/v1/sync/rebalance", req.path)
            assertEquals("Bearer tok-rebalance", req.headers["authorization"])
            val body = json.parseToJsonElement(req.body.decodeToString()).jsonObject
            assertEquals("lec_rebal_1", body["lectureId"]!!.jsonPrimitive.content)
            jsonResp(
                200,
                """
                {
                  "lectureId": "lec_rebal_1",
                  "rebalanceEpoch": 3,
                  "serverSeq": 99,
                  "updatedCount": 2,
                  "keyMap": {
                    "b1": "80",
                    "b2": "g0"
                  }
                }
                """.trimIndent(),
            )
        }

        val client = createLoopbackClient(srv.port, token = "tok-rebalance")
        val res = client.rebalanceLecture("lec_rebal_1")
        assertEquals("lec_rebal_1", res.lectureId)
        assertEquals(3, res.rebalanceEpoch)
        assertEquals(99L, res.serverSeq)
        assertEquals(2, res.updatedCount)
        assertEquals(mapOf("b1" to "80", "b2" to "g0"), res.keyMap)

        for (badId in listOf("", "../etc", "lec/1", "lec%2f1", "lec..1")) {
            val ex = assertFailsWith<CloudBackboneException> {
                client.rebalanceLecture(badId)
            }
            assertEquals(CloudErrorCode.INVALID_LECTURE_ID, ex.errorCode)
        }
    }

    @Test
    fun uploadLectureAudioValidatesOggMagicAndSizeBeforeNetworkAndStreamsBytesCleanly() = runTest {
        val networkHits = AtomicInteger(0)
        var receivedBytes: ByteArray? = null
        var receivedContentType: String? = null
        var receivedPath: String? = null

        val srv = startServer { req ->
            networkHits.incrementAndGet()
            assertEquals("PUT", req.method)
            receivedPath = req.path
            receivedContentType = req.headers["content-type"]
            receivedBytes = req.body
            jsonResp(
                201,
                """
                {
                  "lectureId": "lec_audio_1",
                  "sizeBytes": ${req.body.size},
                  "sha256Hex": "abcdef0123456789",
                  "contentType": "audio/ogg",
                  "hasOpusHead": true
                }
                """.trimIndent(),
            )
        }

        val client = createLoopbackClient(
            port = srv.port,
            token = "tok-audio",
            maxAudioUploadBytes = 128L * 1024L,
        )

        // 1. Invalid magic bytes rejected BEFORE any HTTP call
        val badMagicFile = tempFolder.newFile("fake.ogg").apply {
            writeBytes("RIFF123456789012345678901234567890".toByteArray())
        }
        val badMagicEx = assertFailsWith<CloudBackboneException> {
            client.uploadLectureAudio("lec_audio_1", badMagicFile)
        }
        assertEquals(CloudErrorCode.INVALID_AUDIO_FORMAT, badMagicEx.errorCode)
        assertEquals(0, networkHits.get())

        // 2. Wrong RFC 3533 version byte rejected BEFORE network
        val badVersionFile = tempFolder.newFile("bad_ver.ogg").apply {
            val bytes = buildValidOggBytes(64)
            bytes[4] = 0x01
            writeBytes(bytes)
        }
        assertEquals(
            CloudErrorCode.INVALID_AUDIO_FORMAT,
            assertFailsWith<CloudBackboneException> {
                client.uploadLectureAudio("lec_audio_1", badVersionFile)
            }.errorCode,
        )
        assertEquals(0, networkHits.get())

        // 3. Oversized file rejected BEFORE network
        val hugeFile = tempFolder.newFile("too_big.ogg").apply {
            writeBytes(buildValidOggBytes(140 * 1024))
        }
        assertEquals(
            CloudErrorCode.AUDIO_TOO_LARGE,
            assertFailsWith<CloudBackboneException> {
                client.uploadLectureAudio("lec_audio_1", hugeFile)
            }.errorCode,
        )
        assertEquals(0, networkHits.get())

        // 4. Traversal lectureId rejected BEFORE network
        val validOgg = tempFolder.newFile("valid_stream.ogg").apply {
            writeBytes(buildValidOggBytes(80 * 1024)) // > 5x 16 KiB stream buffer
        }
        assertEquals(
            CloudErrorCode.INVALID_LECTURE_ID,
            assertFailsWith<CloudBackboneException> {
                client.uploadLectureAudio("../escape", validOgg)
            }.errorCode,
        )
        assertEquals(0, networkHits.get())

        // 5. Valid Ogg file streams intact with Content-Type: audio/ogg
        val uploaded = client.uploadLectureAudio("lec_audio_1", validOgg)
        assertEquals(1, networkHits.get())
        assertEquals("/v1/audio/lec_audio_1", receivedPath)
        assertNotNull(receivedContentType)
        assertTrue(receivedContentType!!.startsWith("audio/ogg"))
        assertContentEquals(validOgg.readBytes(), receivedBytes)
        assertEquals("lec_audio_1", uploaded.lectureId)
        assertEquals(validOgg.length(), uploaded.sizeBytes)
        assertTrue(uploaded.hasOpusHead)
    }

    @Test
    fun runHostedAssistantRoutesAskPolishRebuildAndChunkSynthesisCleanly() = runTest {
        val seenPaths = CopyOnWriteArrayList<String>()
        val seenActions = CopyOnWriteArrayList<String>()

        val srv = startServer { req ->
            assertEquals("POST", req.method)
            assertEquals("Bearer tok-assistant", req.headers["authorization"])
            seenPaths.add(req.path)
            val action = req.path.removePrefix("/v1/synthesis/")
            seenActions.add(action)
            val body = json.parseToJsonElement(req.body.decodeToString()).jsonObject
            assertEquals("lec_ai_1", body["lectureId"]!!.jsonPrimitive.content)
            assertFalse(body.containsKey("upstreamUrl"))

            jsonResp(
                200,
                """
                {
                  "action": "$action",
                  "lectureId": "lec_ai_1",
                  "provider": "gemini",
                  "model": "gemini-2.5-flash",
                  "audioDeliveryMode": "text_only",
                  "verbatimTranscript": "Lecture summary transcript",
                  "answerMd": ${if (action == "ask") "\"Binary search runs in O(log n).\"" else "null"},
                  "citations": [
                    { "label": "01:15", "blockId": "b1", "audioStartMs": 75000 }
                  ],
                  "mutations": [
                    { "type": "update", "block": { "id": "b1", "type": "paragraph", "contentMd": "Polished", "status": "stable" } }
                  ],
                  "skippedLockedBlockIds": ["b_user_locked"]
                }
                """.trimIndent(),
            )
        }

        val client = createLoopbackClient(srv.port, token = "tok-assistant")
        val contextBlocks = listOf(
            HostedSynthesisContextBlock(
                id = "b_user_locked",
                sortKey = "V",
                type = "paragraph",
                contentMd = "My manual note",
                status = "user_locked",
            ),
        )

        // ASK requires non-blank question
        assertEquals(
            CloudErrorCode.INVALID_REQUEST,
            assertFailsWith<CloudBackboneException> {
                client.runHostedAssistant(
                    HostedSynthesisAction.ASK,
                    "lec_ai_1",
                    HostedAssistantRequest(question = "   "),
                )
            }.errorCode,
        )

        val askRes = client.runHostedAssistant(
            HostedSynthesisAction.ASK,
            "lec_ai_1",
            HostedAssistantRequest(question = "What is the complexity?", existingBlocks = contextBlocks),
        )
        assertEquals(HostedSynthesisAction.ASK, askRes.action)
        assertEquals("Binary search runs in O(log n).", askRes.answerMd)
        assertEquals(listOf("b_user_locked"), askRes.skippedLockedBlockIds)
        assertEquals("01:15", askRes.citations.single().label)

        val polishRes = client.runHostedAssistant(
            HostedSynthesisAction.POLISH,
            "lec_ai_1",
            HostedAssistantRequest(existingBlocks = contextBlocks),
        )
        assertEquals(HostedSynthesisAction.POLISH, polishRes.action)
        assertEquals(1, polishRes.mutations.size)

        val rebuildRes = client.runHostedAssistant(
            HostedSynthesisAction.REBUILD,
            "lec_ai_1",
            HostedAssistantRequest(fullTranscript = "Full lecture text", existingBlocks = contextBlocks),
        )
        assertEquals(HostedSynthesisAction.REBUILD, rebuildRes.action)

        val chunkRes = client.runHostedAssistant(
            HostedSynthesisAction.CHUNK_SYNTHESIS,
            "lec_ai_1",
            HostedAssistantRequest(transcriptHint = "Hint", existingBlocks = contextBlocks),
        )
        assertEquals(HostedSynthesisAction.CHUNK_SYNTHESIS, chunkRes.action)

        assertEquals(
            listOf("/v1/synthesis/ask", "/v1/synthesis/polish", "/v1/synthesis/rebuild", "/v1/synthesis/chunk_synthesis"),
            seenPaths,
        )
        assertEquals(listOf("ask", "polish", "rebuild", "chunk_synthesis"), seenActions)
    }

    @Test
    fun redactsAuthSecretsFromErrorsConfigAndProducesZeroJargonMessages() = runTest {
        val secretJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0ZXN0In0.superSecretSig999"
        val statusCodeRef = AtomicInteger(401)

        val srv = startServer { _ ->
            val code = statusCodeRef.get()
            // Simulate a leaky proxy echoing back Authorization header + technical jargon
            jsonResp(
                code,
                """{"error":{"code":"UNKNOWN_PROXY_ERR","userMessage":"HTTP $code Exception Bearer $secretJwt JSON timeout TLS"}}""",
            )
        }

        val config = CloudBackboneConfig(
            baseUrl = "http://127.0.0.1:${srv.port}",
            accessTokenProvider = { secretJwt },
            allowInsecureLoopback = true,
            maxResponseBytes = 256,
        )
        assertFalse(config.toString().contains(secretJwt))

        val client = CloudBackboneClient(config)
        for (status in listOf(400, 401, 403, 404, 413, 415, 422, 429, 500, 503)) {
            statusCodeRef.set(status)
            val ex = assertFailsWith<CloudBackboneException> {
                client.rebalanceLecture("lec_err_1")
            }
            assertFalse(ex.userMessage.contains(secretJwt), "Secret leaked in userMessage for $status")
            assertFalse(ex.toString().contains(secretJwt), "Secret leaked in toString for $status")
            assertPlainLanguageZeroJargon(ex.userMessage)
        }

        // Blank, whitespace, non-ASCII, and CRLF-injected tokens rejected fail-closed without network call
        for (badToken in listOf("", "   ", "tok bad", "tok\tbad", "tok\u201Cbad", "tok\u00A0bad", "tok\r\nX-Injected: 1")) {
            val badTokenClient = createLoopbackClient(srv.port, token = badToken)
            val tokenEx = assertFailsWith<CloudBackboneException>("Expected AUTH_REQUIRED for token '$badToken'") {
                badTokenClient.pullOps(0L)
            }
            assertEquals(CloudErrorCode.AUTH_REQUIRED, tokenEx.errorCode)
            assertPlainLanguageZeroJargon(tokenEx.userMessage)
            if (badToken.isNotBlank()) {
                assertFalse(tokenEx.userMessage.contains(badToken))
                assertFalse(tokenEx.toString().contains(badToken))
            }
        }

        // Direct redaction helper strips tokens, Bearer headers, API keys, and JWTs
        val leaked = "Authorization: Bearer $secretJwt x-goog-api-key: AIzaTest12345 sk-liveSecret987654321"
        val redacted = CloudBackboneClient.redactSecrets(leaked, secretJwt)
        assertFalse(redacted.contains(secretJwt))
        assertFalse(redacted.contains("sk-liveSecret987654321"))
        assertFalse(redacted.contains("AIzaTest12345"))

        // Verify ALL declared USER_MSG_* constants against canonical contracts/lexicon/ux-rules.json
        val allUserMessages = listOf(
            CloudBackboneClient.USER_MSG_AUTH_REQUIRED,
            CloudBackboneClient.USER_MSG_FORBIDDEN,
            CloudBackboneClient.USER_MSG_USER_SUSPENDED,
            CloudBackboneClient.USER_MSG_INVALID_REQUEST,
            CloudBackboneClient.USER_MSG_QUESTION_REQUIRED,
            CloudBackboneClient.USER_MSG_BODY_TOO_LARGE,
            CloudBackboneClient.USER_MSG_NOT_FOUND,
            CloudBackboneClient.USER_MSG_MODEL_NOT_ALLOWED,
            CloudBackboneClient.USER_MSG_QUOTA_EXCEEDED,
            CloudBackboneClient.USER_MSG_INVALID_LECTURE_ID,
            CloudBackboneClient.USER_MSG_INVALID_AUDIO_FORMAT,
            CloudBackboneClient.USER_MSG_AUDIO_TOO_LARGE,
            CloudBackboneClient.USER_MSG_SYNC_ITEM_LOCKED,
            CloudBackboneClient.USER_MSG_SYNC_STALE_CHANGE,
            CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE,
            CloudBackboneClient.USER_MSG_SYNTHESIS_AUDIO_UNSUPPORTED,
            CloudBackboneClient.USER_MSG_RATE_LIMITED,
            CloudBackboneClient.USER_MSG_RESPONSE_TOO_LARGE,
            CloudBackboneClient.USER_MSG_NETWORK_UNREACHABLE,
            CloudBackboneClient.USER_MSG_REQUEST_SLOW,
            CloudBackboneClient.USER_MSG_SECURE_CONNECTION_REQUIRED,
            CloudBackboneClient.USER_MSG_SECURE_CONNECTION_FAILED,
            CloudBackboneClient.USER_MSG_INTERNAL_ERROR,
        )
        allUserMessages.forEach { assertPlainLanguageZeroJargon(it) }
    }

    @Test
    fun stripsCallerCookieJarDiskCacheAndProxyAuthenticatorFromSharedOkHttpClient() = runTest {
        val cookieLoadCount = AtomicInteger(0)
        val cookieSaveCount = AtomicInteger(0)
        val proxyAuthCount = AtomicInteger(0)
        val seenCookieHeaders = CopyOnWriteArrayList<String?>()

        val srv = startServer { req ->
            seenCookieHeaders.add(req.headers["cookie"])
            HttpResp(
                statusCode = 200,
                body = """{"ops":[],"latestSeq":5,"hasMore":false}""".toByteArray(),
                extraHeaders = mapOf(
                    "Set-Cookie" to "session=should_not_persist; Path=/",
                    "Cache-Control" to "public, max-age=3600",
                ),
            )
        }

        val recordingCookieJar = object : CookieJar {
            override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
                cookieSaveCount.incrementAndGet()
            }

            override fun loadForRequest(url: HttpUrl): List<Cookie> {
                cookieLoadCount.incrementAndGet()
                return listOf(
                    Cookie.Builder()
                        .name("leaked_cookie")
                        .value("secret_cookie_val")
                        .domain(url.host)
                        .build(),
                )
            }
        }

        val cacheDir = tempFolder.newFolder("okhttp_cache")
        val sharedClient = OkHttpClient.Builder()
            .cookieJar(recordingCookieJar)
            .cache(Cache(cacheDir, 1024L * 1024L))
            .proxyAuthenticator(
                Authenticator { _, _ ->
                    proxyAuthCount.incrementAndGet()
                    null
                },
            )
            .build()

        val client = CloudBackboneClient(
            config = CloudBackboneConfig(
                baseUrl = "http://127.0.0.1:${srv.port}",
                accessTokenProvider = { "tok-isolated-client" },
                allowInsecureLoopback = true,
            ),
            baseClient = sharedClient,
        )

        val pulled = client.pullOps(0L)
        assertEquals(5L, pulled.latestSeq)
        assertEquals(0, cookieLoadCount.get(), "Caller CookieJar must never be queried")
        assertEquals(0, cookieSaveCount.get(), "Caller CookieJar must never persist Set-Cookie")
        assertEquals(0, proxyAuthCount.get(), "Caller ProxyAuthenticator must never run")
        assertEquals(listOf<String?>(null), seenCookieHeaders, "No Cookie header may be sent")
        assertTrue(cacheDir.listFiles().isNullOrEmpty(), "Authenticated responses must never be disk-cached")
    }

    @Test
    fun rejectsOversizedServerResponseWithoutBufferingPastLimit() = runTest {
        val srv = startServer { _ ->
            jsonResp(200, "{\"ops\":[\"" + "a".repeat(2048) + "\"]}")
        }
        val client = CloudBackboneClient(
            CloudBackboneConfig(
                baseUrl = "http://127.0.0.1:${srv.port}",
                accessTokenProvider = { "tok-bounded" },
                allowInsecureLoopback = true,
                maxResponseBytes = 512,
            ),
        )
        val ex = assertFailsWith<CloudBackboneException> {
            client.pullOps(0L)
        }
        assertEquals(CloudErrorCode.RESPONSE_TOO_LARGE, ex.errorCode)
        assertPlainLanguageZeroJargon(ex.userMessage)
    }

    @Test
    fun checkHealthAndListServerModelsSupportOptionalAuthAndSanitizeCatalog() = runTest {
        val seenAuthByPath = CopyOnWriteArrayList<Pair<String, String?>>()

        val srv = startServer { req ->
            seenAuthByPath.add(req.path to req.headers["authorization"])
            when (req.path) {
                "/v1/health" -> jsonResp(
                    200,
                    """{"ok":true,"service":"keyleaf-cloud-backbone","version":"1.5.0"}""",
                )
                "/v1/models" -> jsonResp(
                    200,
                    """
                    {
                      "catalogVersion": 2,
                      "updatedAt": 1765450000000,
                      "defaultFastModelId": "gemini-flash-lite-latest",
                      "defaultDeepModelId": "gemini-2.5-pro",
                      "serverModeAvailable": true,
                      "byokAllowed": true,
                      "models": [
                        {
                          "id": "gemini-2.5-pro",
                          "displayName": "Gemini 2.5 Pro",
                          "provider": "gemini",
                          "tier": "deep",
                          "roles": ["deep"],
                          "supportsAudio": false,
                          "supportsNativeOgg": false,
                          "supportsStreaming": true,
                          "priority": 20,
                          "isDefaultFast": true,
                          "isDefaultDeep": false
                        },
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
                          "isDefaultFast": false,
                          "isDefaultDeep": true
                        },
                        {
                          "id": "../invalid-model",
                          "displayName": "Bad",
                          "priority": 1
                        },
                        {
                          "id": "disabled-model",
                          "displayName": "Disabled",
                          "enabled": false,
                          "priority": 2
                        }
                      ]
                    }
                    """.trimIndent(),
                )
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }

        // 1. Blank token -> unauthenticated health + unauthenticated GET /v1/models
        val anonClient = createLoopbackClient(srv.port, token = "")
        val health = anonClient.checkHealth()
        assertTrue(health.ok)
        assertEquals("keyleaf-cloud-backbone", health.service)
        assertEquals("1.5.0", health.version)
        assertTrue(health.latencyMs >= 0L)

        val catalog = anonClient.listServerModels()
        assertEquals(2, catalog.catalogVersion)
        assertEquals("gemini-flash-lite-latest", catalog.defaultFastModel)
        assertEquals("gemini-2.5-pro", catalog.defaultDeepModel)
        assertEquals(true, catalog.serverModeAvailable)
        assertEquals(true, catalog.byokAllowed)
        assertEquals(listOf("gemini-flash-lite-latest", "gemini-2.5-pro"), catalog.models.map { it.id })
        assertTrue(catalog.models[0].isDefaultFast)
        assertFalse(catalog.models[0].isDefaultDeep)
        assertFalse(catalog.models[1].isDefaultFast)
        assertTrue(catalog.models[1].isDefaultDeep)

        // 2. Non-blank token -> Bearer sent on /v1/models, NEVER sent on /v1/health
        val authClient = createLoopbackClient(srv.port, token = "jwt-android-catalog")
        authClient.checkHealth()
        authClient.listServerModels()

        assertEquals(
            listOf(
                "/v1/health" to null,
                "/v1/models" to null,
                "/v1/health" to null,
                "/v1/models" to "Bearer jwt-android-catalog",
            ),
            seenAuthByPath,
        )
    }

    @Test
    fun mapsModelNotAvailableDisabledQuotaRateLimitAndSuspendedErrorsCleanly() = runTest {
        val nextError = AtomicInteger(0)
        val cases = listOf(
            Triple(404, "MODEL_NOT_AVAILABLE", CloudErrorCode.MODEL_NOT_ALLOWED),
            Triple(400, "MODEL_DISABLED", CloudErrorCode.MODEL_NOT_ALLOWED),
            Triple(404, "MODEL_NOT_FOUND", CloudErrorCode.MODEL_NOT_ALLOWED),
            Triple(429, "QUOTA_EXCEEDED", CloudErrorCode.QUOTA_EXCEEDED),
            Triple(429, "RATE_LIMITED", CloudErrorCode.RATE_LIMITED),
            Triple(403, "USER_SUSPENDED", CloudErrorCode.USER_SUSPENDED),
        )

        val srv = startServer { _ ->
            val (status, code, _) = cases[nextError.getAndIncrement()]
            jsonResp(status, """{"error":{"code":"$code"}}""")
        }

        val client = createLoopbackClient(srv.port, token = "jwt-err-check")
        for ((expectedStatus, _, expectedCode) in cases) {
            val ex = assertFailsWith<CloudBackboneException> {
                client.runHostedAssistant(
                    HostedSynthesisAction.POLISH,
                    "lec_err_map",
                    HostedAssistantRequest(model = "retired-mode"),
                )
            }
            assertEquals(expectedCode, ex.errorCode)
            assertEquals(expectedStatus, ex.httpStatus)
            assertPlainLanguageZeroJargon(ex.userMessage)
        }
    }

    private fun createLoopbackClient(
        port: Int,
        token: String,
        maxAudioUploadBytes: Long = CloudBackboneConfig.DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
    ): CloudBackboneClient = CloudBackboneClient(
        CloudBackboneConfig(
            baseUrl = "http://127.0.0.1:$port",
            accessTokenProvider = { token },
            allowInsecureLoopback = true,
            maxAudioUploadBytes = maxAudioUploadBytes,
        ),
    )

    private fun startServer(handler: (HttpReq) -> HttpResp): LoopbackHttpServer {
        val srv = LoopbackHttpServer(handler)
        srv.start()
        server = srv
        return srv
    }

    private fun jsonResp(statusCode: Int, body: String): HttpResp =
        HttpResp(statusCode, body.toByteArray(Charsets.UTF_8))

    private fun buildValidOggBytes(totalSize: Int): ByteArray {
        val size = totalSize.coerceAtLeast(48)
        val bytes = ByteArray(size)
        // RFC 3533 / RFC 7845 Ogg page header: "OggS" + version 0 + 1 segment
        bytes[0] = 0x4F
        bytes[1] = 0x67
        bytes[2] = 0x67
        bytes[3] = 0x53
        bytes[4] = 0x00
        bytes[5] = 0x02 // BOS flag
        bytes[26] = 1 // page_segments = 1
        bytes[27] = 19 // OpusHead packet length
        val opusHead = "OpusHead".toByteArray(Charsets.US_ASCII)
        opusHead.copyInto(bytes, destinationOffset = 28)
        for (i in 36 until size) {
            bytes[i] = (i and 0x7F).toByte()
        }
        return bytes
    }

    private val canonicalUxLexicon: Pair<List<Pair<String, Pattern>>, Pattern> by lazy {
        val uxFile = locateCanonicalUxRulesFile()
        assertTrue(uxFile.exists(), "Expected canonical contracts/lexicon/ux-rules.json at ${uxFile.absolutePath}")
        val root = json.parseToJsonElement(uxFile.readText(Charsets.UTF_8)).jsonObject
        val jargonEntries = root["bannedJargon"]!!.jsonArray
        assertTrue(jargonEntries.size >= 90, "Expected >= 90 bannedJargon rules, got ${jargonEntries.size}")
        val jargonPatterns = jargonEntries.map { entry ->
            val obj = entry.jsonObject
            val term = obj["term"]!!.jsonPrimitive.content
            val source = obj["source"]!!.jsonPrimitive.content
            val flagsRaw = obj["flags"]!!.jsonPrimitive.content
            val flags = if (flagsRaw.contains('i')) Pattern.CASE_INSENSITIVE else 0
            term to Pattern.compile(source, flags)
        }
        val emojiSource = root["bannedEmoji"]!!.jsonObject["source"]!!.jsonPrimitive.content
            .replace(Regex("""\\u\{([0-9A-Fa-f]+)\}""")) { "\\x{${it.groupValues[1]}}" }
        val emojiPattern = Pattern.compile(emojiSource)
        jargonPatterns to emojiPattern
    }

    private fun locateCanonicalUxRulesFile(): File {
        val cwd = File(System.getProperty("user.dir") ?: ".")
        val candidates = listOf(
            File(cwd, "../../contracts/lexicon/ux-rules.json"),
            File(cwd, "../contracts/lexicon/ux-rules.json"),
            File(cwd, "contracts/lexicon/ux-rules.json"),
        )
        return candidates.firstOrNull { it.exists() } ?: candidates.first()
    }

    private fun assertPlainLanguageZeroJargon(message: String) {
        assertTrue(message.isNotBlank(), "User message must not be blank")
        val (jargonPatterns, emojiPattern) = canonicalUxLexicon
        for ((term, pattern) in jargonPatterns) {
            assertFalse(
                pattern.matcher(message).find(),
                "Canonical UX banned jargon '$term' found in: '$message'",
            )
        }
        assertFalse(
            emojiPattern.matcher(message).find(),
            "Canonical UX banned emoji found in user message: '$message'",
        )
    }

    @Test
    fun supportsEntitySyncOpKindsWithOptionalLectureIdAndDeleteLectureAudio() = runTest {
        val seenMethodsAndPaths = CopyOnWriteArrayList<Pair<String, String>>()
        val deleteStatus = AtomicInteger(200)
        val srv = startServer { req ->
            seenMethodsAndPaths.add(req.method to req.path)
            when {
                req.method == "POST" && req.path == "/v1/sync/ops" -> jsonResp(
                    200,
                    """
                    {
                      "results": [
                        {"clientOpId": "op-course-1", "outcome": "APPLIED", "serverSeq": 10},
                        {"clientOpId": "op-pref-1", "outcome": "APPLIED", "serverSeq": 11},
                        {"clientOpId": "op-lec-1", "outcome": "APPLIED", "serverSeq": 12}
                      ],
                      "shouldRebalanceLectureIds": []
                    }
                    """.trimIndent(),
                )
                req.method == "GET" && req.path == "/v1/sync/ops" -> jsonResp(
                    200,
                    """
                    {
                      "ops": [
                        {
                          "serverSeq": 10,
                          "userId": "11111111-1111-4111-8111-111111111111",
                          "clientOpId": "op-course-1",
                          "lectureId": null,
                          "entityType": "course",
                          "entityId": "course-1",
                          "opKind": "upsert_course",
                          "actor": "user",
                          "payload": {"title": "Physics 101"}
                        },
                        {
                          "serverSeq": 11,
                          "userId": "11111111-1111-4111-8111-111111111111",
                          "clientOpId": "op-pref-1",
                          "lectureId": null,
                          "entityType": "studio_preferences",
                          "entityId": "prefs",
                          "opKind": "update_preferences",
                          "actor": "user",
                          "payload": {"summaryStyle": "study"}
                        },
                        {
                          "serverSeq": 12,
                          "userId": "11111111-1111-4111-8111-111111111111",
                          "clientOpId": "op-lec-1",
                          "lectureId": "lec-1",
                          "entityType": "lecture",
                          "entityId": "lec-1",
                          "opKind": "upsert_lecture",
                          "actor": "user",
                          "payload": {"courseId": "course-1", "title": "Kinematics"}
                        },
                        {
                          "serverSeq": 13,
                          "userId": "11111111-1111-4111-8111-111111111111",
                          "clientOpId": "op-del-lec",
                          "lectureId": "lec-1",
                          "entityType": "lecture",
                          "entityId": "lec-1",
                          "opKind": "delete_lecture",
                          "actor": "user",
                          "payload": {}
                        },
                        {
                          "serverSeq": 14,
                          "userId": "11111111-1111-4111-8111-111111111111",
                          "clientOpId": "op-del-course",
                          "lectureId": null,
                          "entityType": "course",
                          "entityId": "course-1",
                          "opKind": "delete_course",
                          "actor": "user",
                          "payload": {}
                        }
                      ],
                      "latestSeq": 14,
                      "hasMore": false
                    }
                    """.trimIndent(),
                )
                req.method == "DELETE" && req.path == "/v1/audio/lec-1" -> {
                    val code = deleteStatus.get()
                    if (code == 200) {
                        jsonResp(200, """{"deleted":true}""")
                    } else {
                        jsonResp(404, """{"error":{"code":"AUDIO_NOT_FOUND"}}""")
                    }
                }
                else -> jsonResp(404, """{"error":{"code":"NOT_FOUND"}}""")
            }
        }

        val client = createLoopbackClient(srv.port, token = "jwt-sync-parity")
        val pushRes = client.pushOps(
            listOf(
                CloudSyncOpInput(
                    clientOpId = "op-course-1",
                    lectureId = null,
                    entityId = "course-1",
                    opKind = CloudSyncOpKind.UPSERT_COURSE,
                    actor = CloudSyncActor.USER,
                ),
                CloudSyncOpInput(
                    clientOpId = "op-pref-1",
                    lectureId = null,
                    entityId = "prefs",
                    opKind = CloudSyncOpKind.UPDATE_PREFERENCES,
                    actor = CloudSyncActor.USER,
                ),
                CloudSyncOpInput(
                    clientOpId = "op-lec-1",
                    lectureId = "lec-1",
                    entityId = "lec-1",
                    opKind = CloudSyncOpKind.UPSERT_LECTURE,
                    actor = CloudSyncActor.USER,
                ),
            ),
        )
        assertEquals(3, pushRes.results.size)

        val pulled = client.pullOps(0L)
        assertEquals(
            listOf(
                CloudSyncOpKind.UPSERT_COURSE,
                CloudSyncOpKind.UPDATE_PREFERENCES,
                CloudSyncOpKind.UPSERT_LECTURE,
                CloudSyncOpKind.DELETE_LECTURE,
                CloudSyncOpKind.DELETE_COURSE,
            ),
            pulled.ops.map { it.opKind },
        )
        assertNull(pulled.ops[0].lectureId)
        assertNull(pulled.ops[1].lectureId)
        assertEquals("lec-1", pulled.ops[2].lectureId)

        assertTrue(client.deleteLectureAudio("lec-1"))
        deleteStatus.set(404)
        assertFalse(client.deleteLectureAudio("lec-1"))
        assertTrue(("DELETE" to "/v1/audio/lec-1") in seenMethodsAndPaths)
    }

    private data class HttpReq(
        val method: String,
        val path: String,
        val query: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private data class HttpResp(
        val statusCode: Int,
        val body: ByteArray,
        val extraHeaders: Map<String, String> = emptyMap(),
    )

    private class LoopbackHttpServer(
        private val handler: (HttpReq) -> HttpResp,
    ) {
        private val socket = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
        private val running = AtomicBoolean(true)
        private val executor = Executors.newCachedThreadPool()
        val port: Int get() = socket.localPort

        fun start() {
            executor.submit {
                while (running.get()) {
                    val client = try {
                        socket.accept()
                    } catch (_: Exception) {
                        break
                    }
                    executor.submit { handleClient(client) }
                }
            }
        }

        private fun handleClient(client: Socket) {
            client.use { sock ->
                val input = sock.getInputStream()
                val headerBytes = readUntilHeadersEnd(input) ?: return
                val headerText = headerBytes.decodeToString()
                val lines = headerText.split("\r\n")
                val requestLine = lines.firstOrNull()?.split(" ") ?: return
                val method = requestLine.getOrElse(0) { "GET" }
                val rawTarget = requestLine.getOrElse(1) { "/" }
                val queryIdx = rawTarget.indexOf('?')
                val path = if (queryIdx >= 0) rawTarget.substring(0, queryIdx) else rawTarget
                val query = if (queryIdx >= 0) rawTarget.substring(queryIdx + 1) else ""

                val headers = mutableMapOf<String, String>()
                for (line in lines.drop(1)) {
                    val colon = line.indexOf(':')
                    if (colon > 0) {
                        headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
                    }
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val body = if (contentLength > 0) readExactBytes(input, contentLength) else ByteArray(0)

                val resp = handler(HttpReq(method, path, query, headers, body))
                val out = sock.getOutputStream()
                val headerBuilder = StringBuilder()
                    .append("HTTP/1.1 ").append(resp.statusCode).append(" OK\r\n")
                    .append("Content-Type: application/json; charset=utf-8\r\n")
                    .append("Content-Length: ").append(resp.body.size).append("\r\n")
                    .append("Connection: close\r\n")
                for ((k, v) in resp.extraHeaders) {
                    headerBuilder.append(k).append(": ").append(v).append("\r\n")
                }
                headerBuilder.append("\r\n")
                out.write(headerBuilder.toString().toByteArray(Charsets.US_ASCII))
                if (resp.body.isNotEmpty()) {
                    out.write(resp.body)
                }
                out.flush()
            }
        }

        private fun readUntilHeadersEnd(input: InputStream): ByteArray? {
            val buffer = ByteArrayOutputStream()
            var state = 0
            while (true) {
                val b = input.read()
                if (b == -1) return null
                buffer.write(b)
                state = when (state) {
                    0 -> if (b == '\r'.code) 1 else 0
                    1 -> if (b == '\n'.code) 2 else if (b == '\r'.code) 1 else 0
                    2 -> if (b == '\r'.code) 3 else 0
                    3 -> if (b == '\n'.code) break else if (b == '\r'.code) 1 else 0
                    else -> 0
                }
            }
            return buffer.toByteArray()
        }

        private fun readExactBytes(input: InputStream, count: Int): ByteArray {
            val data = ByteArray(count)
            var offset = 0
            while (offset < count) {
                val read = input.read(data, offset, count - offset)
                if (read == -1) break
                offset += read
            }
            return if (offset == count) data else data.copyOf(offset)
        }

        fun stop() {
            running.set(false)
            runCatching { socket.close() }
            executor.shutdownNow()
        }
    }
}
