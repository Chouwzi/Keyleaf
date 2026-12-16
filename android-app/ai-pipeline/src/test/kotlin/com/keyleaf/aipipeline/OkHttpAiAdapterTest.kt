package com.keyleaf.aipipeline

import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.ThinkingEffortMode
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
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
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class OkHttpAiAdapterTest {
    private var server: LocalHttpServer? = null

    @AfterTest
    fun tearDown() {
        server?.stop()
        server = null
    }

    @Test
    fun retriesUnsupportedOggViaGeminiAudioEndpointWithTheSameModel() = runTest {
        val paths = CopyOnWriteArrayList<String>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            paths.add(request.url.encodedPath)
            val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            if (request.url.encodedPath.endsWith("/chat/completions")) {
                assertEquals("Bearer fixture-key", request.header("Authorization"))
                val buffer = Buffer()
                assertNotNull(request.body).writeTo(buffer)
                val body = Json.parseToJsonElement(buffer.readUtf8()).jsonObject
                assertEquals("gemini-flash-lite-latest", body.getValue("model").jsonPrimitive.content)
                response.code(415).message("Unsupported Media Type")
                    .body("Unsupported audio format.".toResponseBody()).build()
            } else {
                assertEquals("fixture-key", request.header("x-goog-api-key"))
                assertNull(request.header("Authorization"))
                val buffer = Buffer()
                assertNotNull(request.body).writeTo(buffer)
                val body = Json.parseToJsonElement(buffer.readUtf8()).jsonObject
                val inlineAudio = body.getValue("contents").jsonArray.single().jsonObject
                    .getValue("parts").jsonArray[1].jsonObject.getValue("inlineData").jsonObject
                assertEquals("audio/ogg", inlineAudio.getValue("mimeType").jsonPrimitive.content)
                assertEquals("T2dnUw==", inlineAudio.getValue("data").jsonPrimitive.content)
                response.code(200).message("OK")
                    .body("""{"candidates":[{"content":{"parts":[{"text":"hidden","thought":true},{"text":"summary"}]}}]}"""
                        .toResponseBody("application/json".toMediaType()))
                    .build()
            }
        }.build()

        val result = OkHttpAiAdapter(client).completeAudioChunk(
            AppSettings(
                baseUrl = "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
                apiKey = "fixture-key",
                liveModel = "gemini-flash-lite-latest",
            ),
            "system",
            "summarize the recording",
            "OggS".encodeToByteArray(),
        )
        assertEquals("summary", result.rawContent)
        assertEquals(listOf(
            "/v1beta/openai/chat/completions",
            "/v1beta/models/gemini-flash-lite-latest:generateContent",
        ), paths)
    }

    @Test
    fun normalizesAllBaseUrlVariantsAndSendsExpectedAudioPayloadAndHeaders() = runTest {
        val capturedPaths = CopyOnWriteArrayList<String>()
        val capturedBodies = CopyOnWriteArrayList<String>()
        val capturedHeaders = CopyOnWriteArrayList<Map<String, String>>()

        val httpServer = startServer { req ->
            capturedPaths.add(req.path)
            capturedHeaders.add(req.headers)
            capturedBodies.add(req.body.decodeToString())

            val resp = """
                {
                  "id": "chatcmpl-1",
                  "model": "gemini-4-hydrogen-low",
                  "choices": [{"index": 0, "message": {"role": "assistant", "content": "{\"verbatim_heard\":\"hello\",\"no_lecture_content\":false,\"ops\":[]}"}, "finish_reason": "stop"}],
                  "usage": {
                    "prompt_tokens": 120,
                    "completion_tokens": 250,
                    "completion_tokens_details": {"reasoning_tokens": 195}
                  }
                }
            """.trimIndent().toByteArray()
            HttpResp(200, resp)
        }
        val port = httpServer.port
        val adapter = OkHttpAiAdapter()
        val oggBytes = byteArrayOf(0x4F, 0x67, 0x67, 0x53, 1, 2, 3, 4)

        val variants = listOf(
            "http://127.0.0.1:$port" to "/v1/chat/completions",
            "http://127.0.0.1:$port/" to "/v1/chat/completions",
            "http://127.0.0.1:$port/v1" to "/v1/chat/completions",
            "http://127.0.0.1:$port/v1/" to "/v1/chat/completions",
            "http://127.0.0.1:$port/proxy/v1" to "/proxy/v1/chat/completions",
            "http://127.0.0.1:$port/proxy/v1/" to "/proxy/v1/chat/completions",
            "http://127.0.0.1:$port/custom/v1/chat/completions" to "/custom/v1/chat/completions",
        )

        for ((url, expectedPath) in variants) {
            val res = adapter.completeAudioChunk(
                settings = AppSettings(baseUrl = url, apiKey = "secret-123"),
                systemPrompt = "sys",
                userContext = "ctx",
                audioOggBytes = oggBytes,
            )
            assertEquals(expectedPath, capturedPaths.last())
            assertEquals(195, res.reasoningTokens)
            assertEquals(120, res.promptTokens)
            assertEquals(250, res.completionTokens)
            assertTrue(res.latencyMs >= 0L)
        }

        // Verify blank CF Access headers are omitted on first call
        val firstHeaders = capturedHeaders.first()
        assertEquals("Bearer secret-123", firstHeaders["authorization"])
        assertFalse(firstHeaders.containsKey("cf-access-client-id"))
        assertFalse(firstHeaders.containsKey("cf-access-client-secret"))

        // Verify CF Access headers are attached when non-blank
        adapter.completeAudioChunk(
            settings = AppSettings(
                baseUrl = "http://127.0.0.1:$port/v1",
                apiKey = "secret-123",
                cfAccessClientId = "cf-id",
                cfAccessClientSecret = "cf-sec",
            ),
            systemPrompt = "sys",
            userContext = "ctx",
            audioOggBytes = oggBytes,
        )
        val cfHeaders = capturedHeaders.last()
        assertEquals("cf-id", cfHeaders["cf-access-client-id"])
        assertEquals("cf-sec", cfHeaders["cf-access-client-secret"])

        // Verify JSON body shape: max_tokens omitted (or >= 4096), input_audio base64 ogg, response_format
        val jsonBody = Json.parseToJsonElement(capturedBodies.last()).jsonObject
        val maxTokens = jsonBody["max_tokens"]?.jsonPrimitive?.content?.toIntOrNull()
        assertTrue(maxTokens == null || maxTokens >= 4096, "max_tokens must be omitted or >= 4096, was $maxTokens")
        assertEquals("json_object", jsonBody["response_format"]?.jsonObject?.get("type")?.jsonPrimitive?.content)

        val userMsg = jsonBody["messages"]!!.jsonArray[1].jsonObject
        val contentParts = userMsg["content"]!!.jsonArray
        val audioPart = contentParts[1].jsonObject["input_audio"]!!.jsonObject
        assertEquals("ogg", audioPart["format"]!!.jsonPrimitive.content)
        assertEquals(Base64.getEncoder().encodeToString(oggBytes), audioPart["data"]!!.jsonPrimitive.content)
    }

    @Test
    fun fallsBackOnceWithoutResponseFormatOnHttp400MentioningResponseFormat() = runTest {
        val callCount = AtomicInteger(0)
        val seenHasResponseFormat = CopyOnWriteArrayList<Boolean>()

        val httpServer = startServer { req ->
            val bodyJson = Json.parseToJsonElement(req.body.decodeToString()).jsonObject
            seenHasResponseFormat.add(bodyJson.containsKey("response_format"))
            val attempt = callCount.incrementAndGet()
            if (attempt == 1) {
                HttpResp(400, """{"error":{"message":"Unsupported parameter: response_format"}}""".toByteArray())
            } else {
                HttpResp(200, """{"model":"m","choices":[{"message":{"content":"{\"ops\":[]}"}}]}""".toByteArray())
            }
        }

        val adapter = OkHttpAiAdapter()
        val settings = AppSettings(baseUrl = "http://127.0.0.1:${httpServer.port}/v1")
        val res = adapter.consolidateDrafts(settings, "sys", "{\"draft_blocks\":[]}")

        assertEquals("{\"ops\":[]}", res.rawContent)
        assertEquals(listOf(true, false), seenHasResponseFormat)
    }

    @Test
    fun addsSelectedThinkingEffortForOpenAiCompatibleProviders() = runTest {
        val capturedBodies = CopyOnWriteArrayList<String>()
        val httpServer = startServer { req ->
            capturedBodies.add(req.body.decodeToString())
            HttpResp(
                200,
                """{"model":"m","choices":[{"message":{"content":"{\"ops\":[]}"}}]}""".toByteArray(),
            )
        }
        val adapter = OkHttpAiAdapter()
        adapter.consolidateDrafts(
            settings = AppSettings(
                baseUrl = "http://127.0.0.1:${httpServer.port}/v1",
                thinkingEffortMode = ThinkingEffortMode.CUSTOM,
                customThinkingEffort = "xhigh",
            ),
            systemPrompt = "sys",
            draftsJson = "{}",
        )

        val payload = Json.parseToJsonElement(capturedBodies.single()).jsonObject
        assertEquals("xhigh", payload["reasoning_effort"]?.jsonPrimitive?.content)
    }

    @Test
    fun retriesWithoutThinkingOnUnsupportedParametersAndNormalizesGeminiOpenAiUrl() = runTest {
        val bodies = CopyOnWriteArrayList<String>()
        val attempt = AtomicInteger()
        val httpServer = startServer { req ->
            bodies.add(req.body.decodeToString())
            if (attempt.incrementAndGet() == 1) {
                HttpResp(422, "unsupported reasoning_effort".toByteArray())
            } else {
                HttpResp(200, """{"choices":[{"message":{"content":"{\"ops\":[]}"}}]}""".toByteArray())
            }
        }
        val adapter = OkHttpAiAdapter()
        val normalized = adapter.normalizeChatCompletionsUrl(" https://generativelanguage.googleapis.com/v1beta/openai/")
        assertEquals("/v1beta/openai/chat/completions", normalized?.encodedPath)

        adapter.consolidateDrafts(
            settings = AppSettings(
                baseUrl = "http://127.0.0.1:${httpServer.port}/v1",
                thinkingEffortMode = ThinkingEffortMode.HIGH,
            ),
            systemPrompt = "sys",
            draftsJson = "{}",
        )
        assertEquals(2, bodies.size)
        assertTrue(bodies.first().contains("reasoning_effort"))
        assertFalse(bodies.last().contains("reasoning_effort"))
    }

    @Test
    fun emitsGeminiThinkingLevelAndDynamicBudgetForGeminiModelVariants() {
        val adapter = OkHttpAiAdapter()
        val geminiBase = "https://generativelanguage.googleapis.com/v1beta/openai"
        val level = buildJsonObject {
            adapter.putThinkingOptions(
                this,
                AppSettings(baseUrl = geminiBase, thinkingEffortMode = ThinkingEffortMode.HIGH),
                "gemini-3.8-flash",
            )
        }
        assertEquals(
            "high",
            level["extra_body"]!!.jsonObject["google"]!!.jsonObject["thinking_config"]!!.jsonObject["thinking_level"]!!.jsonPrimitive.content,
        )

        val budget = buildJsonObject {
            adapter.putThinkingOptions(
                this,
                AppSettings(
                    baseUrl = geminiBase,
                    thinkingEffortMode = ThinkingEffortMode.CUSTOM,
                    customThinkingEffort = "-1",
                ),
                "models/gemini-2.5-flash",
            )
        }
        assertEquals(
            -1,
            budget["extra_body"]!!.jsonObject["google"]!!.jsonObject["thinking_config"]!!.jsonObject["thinking_budget"]!!.jsonPrimitive.content.toInt(),
        )
        assertEquals(
            "/v1beta/openai/chat/completions",
            adapter.normalizeChatCompletionsUrl(" $geminiBase/")?.encodedPath,
        )
    }

    @Test
    fun verifiesDefaultTimeoutsMeetSpecMinimums() {
        val adapter = OkHttpAiAdapter()
        assertTrue(adapter.liveTimeoutMs >= 45_000L)
        assertTrue(adapter.consolidatorTimeoutMs >= 90_000L)
        assertTrue(adapter.healthTimeoutMs >= 15_000L)
    }

    @Test
    fun mapsSslExceptionToZeroJargonMessage() = runTest {
        val nonTlsServer = startRawServer { socket ->
            socket.getInputStream().read()
            socket.getOutputStream().write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK".toByteArray(Charsets.US_ASCII))
            socket.getOutputStream().flush()
        }
        val adapter = OkHttpAiAdapter(healthTimeoutMs = 2_000L)
        val health = adapter.testConnection(
            AppSettings(baseUrl = "https://127.0.0.1:${nonTlsServer.port}/v1")
        )
        assertFalse(health.ok)
        val err = assertNotNull(health.error)
        assertEquals("Secure connection failed. Check your server address.", err)
        val banned = listOf("ssl", "tls", "exception", "certificate", "http")
        for (term in banned) {
            assertFalse(err.lowercase().contains(term), "Error '$err' must not contain '$term'")
        }
    }

    @Test
    fun testConnectionUsesPostChatCompletionsClampsLatencyAndProducesZeroJargonErrors() = runTest {
        val methodsSeen = CopyOnWriteArrayList<String>()
        val pathsSeen = CopyOnWriteArrayList<String>()
        val statusToReturn = AtomicInteger(200)
        val delayMs = AtomicInteger(0)
        val bodyOverride = CopyOnWriteArrayList<String>()
        val requestBodies = CopyOnWriteArrayList<String>()

        val httpServer = startServer { req ->
            requestBodies.add(req.body.decodeToString())
            methodsSeen.add(req.method)
            pathsSeen.add(req.path)
            val sleep = delayMs.get()
            if (sleep > 0) Thread.sleep(sleep.toLong())
            val code = statusToReturn.get()
            val body = if (bodyOverride.isNotEmpty()) {
                bodyOverride.last().toByteArray()
            } else if (code == 200) {
                """{"choices":[{"message":{"content":"{\"ok\":true}"}}]}""".toByteArray()
            } else {
                """{"error":{"message":"err $code"}}""".toByteArray()
            }
            HttpResp(code, body)
        }
        val baseUrl = "http://127.0.0.1:${httpServer.port}/v1"
        val adapter = OkHttpAiAdapter(healthTimeoutMs = 250L)

        // Success
        val okHealth = adapter.testConnection(
            AppSettings(baseUrl = baseUrl, thinkingEffortMode = ThinkingEffortMode.HIGH),
        )
        assertTrue(okHealth.ok)
        assertNull(okHealth.error)
        assertTrue(okHealth.latencyMs >= 0L)
        assertEquals(listOf("POST"), methodsSeen)
        assertEquals(listOf("/v1/chat/completions"), pathsSeen)
        assertFalse(requestBodies.first().contains("reasoning_effort"))

        // Error scenarios
        val errors = mutableListOf<String>()

        errors += assertNotNull(adapter.testConnection(AppSettings(baseUrl = "not-a-url")).error)
        errors += assertNotNull(adapter.testConnection(AppSettings(baseUrl = baseUrl, liveModel = "   ")).error)

        for (code in listOf(401, 403, 404, 429, 500)) {
            statusToReturn.set(code)
            val h = adapter.testConnection(AppSettings(baseUrl = baseUrl))
            assertFalse(h.ok)
            assertTrue(h.latencyMs >= 0L)
            errors += assertNotNull(h.error)
        }

        // Empty/unexpected JSON body
        statusToReturn.set(200)
        bodyOverride.add("{}")
        val badBody = adapter.testConnection(AppSettings(baseUrl = baseUrl))
        assertFalse(badBody.ok)
        errors += assertNotNull(badBody.error)
        bodyOverride.clear()

        // Timeout
        delayMs.set(500)
        val timeoutHealth = adapter.testConnection(AppSettings(baseUrl = baseUrl))
        assertFalse(timeoutHealth.ok)
        errors += assertNotNull(timeoutHealth.error)
        delayMs.set(0)

        // Unreachable closed port
        val freePort = ServerSocket(0).use { it.localPort }
        val refused = adapter.testConnection(AppSettings(baseUrl = "http://127.0.0.1:$freePort/v1"))
        assertFalse(refused.ok)
        errors += assertNotNull(refused.error)

        val bannedJargon = listOf(
            "http", "401", "403", "404", "429", "500", "json", "timeout", "exception",
            "tls", "ssl", "certificate", "base url", "api key", "token", "latency",
            "endpoint", "cloudflare", "payload", "schema", "vad", "fts5", "chunk", "outbox", "cas", "opus",
        )
        for (err in errors) {
            assertTrue(err.isNotBlank())
            val lower = err.lowercase()
            for (banned in bannedJargon) {
                assertFalse(lower.contains(banned), "Error '$err' contains banned jargon '$banned'")
            }
            assertFalse(
                err.codePoints().anyMatch { cp -> cp in 0x1F300..0x1FAFF || cp in 0x2600..0x27BF },
                "Error '$err' contains emoji",
            )
        }
    }

    private fun startServer(handler: (HttpReq) -> HttpResp): LocalHttpServer {
        val srv = LocalHttpServer(handler)
        srv.start()
        server = srv
        return srv
    }

    private fun startRawServer(rawHandler: (Socket) -> Unit): LocalHttpServer {
        val srv = LocalHttpServer(handler = { HttpResp(500, ByteArray(0)) }, rawHandler = rawHandler)
        srv.start()
        server = srv
        return srv
    }

    private data class HttpReq(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val body: ByteArray,
    )

    private data class HttpResp(
        val statusCode: Int,
        val body: ByteArray,
    )

    private class LocalHttpServer(
        private val handler: (HttpReq) -> HttpResp,
        private val rawHandler: ((Socket) -> Unit)? = null,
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
                if (rawHandler != null) {
                    rawHandler.invoke(sock)
                    return
                }
                val input = sock.getInputStream()
                val headerBytes = readUntilHeadersEnd(input) ?: return
                val headerText = headerBytes.decodeToString()
                val lines = headerText.split("\r\n")
                val requestLine = lines.firstOrNull()?.split(" ") ?: return
                val method = requestLine.getOrElse(0) { "GET" }
                val path = requestLine.getOrElse(1) { "/" }
                val headers = mutableMapOf<String, String>()
                for (line in lines.drop(1)) {
                    val colon = line.indexOf(':')
                    if (colon > 0) {
                        headers[line.substring(0, colon).trim().lowercase()] = line.substring(colon + 1).trim()
                    }
                }
                val contentLength = headers["content-length"]?.toIntOrNull() ?: 0
                val body = if (contentLength > 0) readExactBytes(input, contentLength) else ByteArray(0)

                val resp = handler(HttpReq(method, path, headers, body))
                val out = sock.getOutputStream()
                val statusHeader = "HTTP/1.1 ${resp.statusCode} OK\r\n" +
                    "Content-Type: application/json\r\n" +
                    "Content-Length: ${resp.body.size}\r\n" +
                    "Connection: close\r\n\r\n"
                out.write(statusHeader.toByteArray(Charsets.US_ASCII))
                out.write(resp.body)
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
