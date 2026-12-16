package com.keyleaf.aipipeline

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.model.ThinkingEffortMode
import com.keyleaf.core.port.AiCompletionPort
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.Call
import okhttp3.Callback
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

class AiAdapterException(
    val userMessage: String,
    val statusCode: Int? = null,
    cause: Throwable? = null,
) : IOException(userMessage, cause)

class OkHttpAiAdapter(
    private val baseClient: OkHttpClient = OkHttpClient(),
    private val clock: PipelineClock = SystemPipelineClock,
    val liveTimeoutMs: Long = DEFAULT_LIVE_TIMEOUT_MS,
    val consolidatorTimeoutMs: Long = DEFAULT_CONSOLIDATOR_TIMEOUT_MS,
    val healthTimeoutMs: Long = DEFAULT_HEALTH_TIMEOUT_MS,
) : AiCompletionPort {

    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    override suspend fun completeAudioChunk(
        settings: AppSettings,
        systemPrompt: String,
        userContext: String,
        audioOggBytes: ByteArray,
    ): AiRawResponse = completeSavedAudio(settings, systemPrompt, userContext, audioOggBytes, "audio/ogg")

    override suspend fun completeSavedAudio(
        settings: AppSettings,
        systemPrompt: String,
        userContext: String,
        audioBytes: ByteArray,
        mimeType: String,
    ): AiRawResponse {
        val model = settings.liveModel.trim()
        if (model.isBlank()) {
            throw AiAdapterException("Enter a fast note mode name.")
        }

        val audioBase64 = Base64.getEncoder().encodeToString(audioBytes)
        val gemini = geminiEndpoint(settings.baseUrl, model)
        if (gemini != null) {
            return executeGemini(gemini, settings, model, systemPrompt, userContext, liveTimeoutMs, audioBase64, mimeType)
        }

        val url = normalizeChatCompletionsUrl(settings.baseUrl)
            ?: throw AiAdapterException("Enter a valid server address.")
        val audioFormat = mimeType.removePrefix("audio/").let { if (it == "mpeg") "mp3" else it }
        val payloadBuilder: (Boolean) -> String = { includeResponseFormat ->
            buildJsonObject {
                put("model", JsonPrimitive(model))
                put("temperature", JsonPrimitive(0.2))
                putThinkingOptions(this, settings, model)
                if (includeResponseFormat) {
                    put("response_format", buildJsonObject { put("type", JsonPrimitive("json_object")) })
                }
                put(
                    "messages",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("role", JsonPrimitive("system"))
                                put("content", JsonPrimitive(systemPrompt))
                            }
                        )
                        add(
                            buildJsonObject {
                                put("role", JsonPrimitive("user"))
                                put(
                                    "content",
                                    buildJsonArray {
                                        add(
                                            buildJsonObject {
                                                put("type", JsonPrimitive("text"))
                                                put("text", JsonPrimitive(userContext))
                                            }
                                        )
                                        add(
                                            buildJsonObject {
                                                put("type", JsonPrimitive("input_audio"))
                                                put(
                                                    "input_audio",
                                                    buildJsonObject {
                                                        put("data", JsonPrimitive(audioBase64))
                                                        put("format", JsonPrimitive(audioFormat))
                                                    }
                                                )
                                            }
                                        )
                                    }
                                )
                            }
                        )
                    }
                )
            }.toString()
        }

        return try {
            executeChatCompletionWithFallback(
                url = url,
                settings = settings,
                model = model,
                timeoutMs = liveTimeoutMs.coerceAtLeast(1L),
                payloadBuilder = payloadBuilder,
            )
        } catch (error: AiAdapterException) {
            // The compatibility endpoint may reject formats accepted by Gemini's audio API.
            val fallback = if (error.statusCode in setOf(400, 415, 422) &&
                url.encodedPath.endsWith("/openai/chat/completions")
            ) geminiEndpoint(settings.baseUrl, model, fromCompatibilityUrl = true) else null
            if (fallback == null) throw error
            executeGemini(fallback, settings, model, systemPrompt, userContext, liveTimeoutMs, audioBase64, mimeType)
        }
    }

    override suspend fun consolidateDrafts(
        settings: AppSettings,
        systemPrompt: String,
        draftsJson: String,
    ): AiRawResponse = completeText(settings, systemPrompt, draftsJson, expectJson = true)

    override suspend fun completeDocumentSummary(
        settings: AppSettings,
        systemPrompt: String,
        documentText: String,
    ): AiRawResponse = completeText(settings, systemPrompt, documentText, expectJson = false)

    private suspend fun completeText(
        settings: AppSettings,
        systemPrompt: String,
        text: String,
        expectJson: Boolean,
    ): AiRawResponse {
        val model = settings.consolidatorModel.trim()
        if (model.isBlank()) {
            throw AiAdapterException("Enter a deep summary mode name.")
        }
        val gemini = geminiEndpoint(settings.baseUrl, model, fromCompatibilityUrl = !expectJson)
        if (gemini != null) {
            return executeGemini(
                gemini, settings, model, systemPrompt, text, consolidatorTimeoutMs, expectJson = expectJson,
            )
        }
        val url = normalizeChatCompletionsUrl(settings.baseUrl)
            ?: throw AiAdapterException("Enter a valid server address.")

        val payloadBuilder: (Boolean) -> String = { includeResponseFormat ->
            buildJsonObject {
                put("model", JsonPrimitive(model))
                put("temperature", JsonPrimitive(0.2))
                putThinkingOptions(this, settings, model)
                if (includeResponseFormat) {
                    put("response_format", buildJsonObject { put("type", JsonPrimitive("json_object")) })
                }
                put(
                    "messages",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("role", JsonPrimitive("system"))
                                put("content", JsonPrimitive(systemPrompt))
                            }
                        )
                        add(
                            buildJsonObject {
                                put("role", JsonPrimitive("user"))
                                put("content", JsonPrimitive(text))
                            }
                        )
                    }
                )
            }.toString()
        }

        return executeChatCompletionWithFallback(
            url = url,
            settings = settings,
            model = model,
            timeoutMs = consolidatorTimeoutMs.coerceAtLeast(1L),
            payloadBuilder = payloadBuilder,
            expectJson = expectJson,
        )
    }

    override suspend fun testConnection(settings: AppSettings): EndpointHealth {
        val startNs = clock.nanoTime()
        val url = normalizeChatCompletionsUrl(settings.baseUrl)
            ?: return EndpointHealth(
                ok = false,
                latencyMs = elapsedMs(startNs),
                model = settings.liveModel,
                error = "Enter a valid server address.",
            )
        val model = settings.liveModel.trim()
        val healthSettings = settings.copy(thinkingEffortMode = ThinkingEffortMode.MODEL_DEFAULT)
        if (model.isBlank()) {
            return EndpointHealth(
                ok = false,
                latencyMs = elapsedMs(startNs),
                model = settings.liveModel,
                error = "Enter a fast note mode name.",
            )
        }

        val payloadBuilder: (Boolean) -> String = { _ ->
            buildJsonObject {
                put("model", JsonPrimitive(model))
                putThinkingOptions(this, healthSettings, model)
                put(
                    "messages",
                    buildJsonArray {
                        add(
                            buildJsonObject {
                                put("role", JsonPrimitive("user"))
                                put("content", JsonPrimitive("Reply with only the word OK"))
                            }
                        )
                    }
                )
            }.toString()
        }

        return try {
            val gemini = geminiEndpoint(settings.baseUrl, model)
            val raw = if (gemini != null) {
                executeGemini(gemini, settings, model, "", "Reply with only the word OK.", healthTimeoutMs)
            } else {
                executeChatCompletionWithFallback(
                    url = url,
                    settings = settings,
                    model = model,
                    timeoutMs = healthTimeoutMs.coerceAtLeast(1L),
                    payloadBuilder = payloadBuilder,
                )
            }
            EndpointHealth(
                ok = true,
                latencyMs = raw.latencyMs.coerceAtLeast(0L),
                model = model,
                error = null,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: AiAdapterException) {
            EndpointHealth(
                ok = false,
                latencyMs = elapsedMs(startNs),
                model = model,
                error = e.userMessage,
            )
        } catch (t: Throwable) {
            EndpointHealth(
                ok = false,
                latencyMs = elapsedMs(startNs),
                model = model,
                error = mapThrowableToPlainMessage(t),
            )
        }
    }

    private fun geminiEndpoint(
        baseUrl: String,
        model: String,
        fromCompatibilityUrl: Boolean = false,
    ): HttpUrl? {
        val parsed = baseUrl.trim().toHttpUrlOrNull() ?: return null
        if (!parsed.isHttps || parsed.host != "generativelanguage.googleapis.com" || parsed.port != 443 ||
            parsed.username.isNotEmpty() || parsed.password.isNotEmpty() ||
            (!fromCompatibilityUrl && parsed.encodedPath.contains("/openai"))
        ) {
            return null
        }
        val version = if (parsed.pathSegments.firstOrNull() == "v1") "v1" else "v1beta"
        return HttpUrl.Builder()
            .scheme("https")
            .host(parsed.host)
            .addPathSegment(version)
            .addPathSegment("models")
            .addPathSegment("${model.removePrefix("models/")}:generateContent")
            .build()
    }

    private suspend fun executeGemini(
        url: HttpUrl,
        settings: AppSettings,
        model: String,
        systemPrompt: String,
        text: String,
        timeoutMs: Long,
        audioBase64: String? = null,
        mimeType: String = "audio/ogg",
        expectJson: Boolean = true,
    ): AiRawResponse {
        if (settings.apiKey.isBlank()) throw AiAdapterException("Enter a valid access key in Settings.")
        val startNs = clock.nanoTime()
        val body = buildJsonObject {
            if (systemPrompt.isNotBlank()) {
                put("systemInstruction", buildJsonObject {
                    put("parts", buildJsonArray { add(buildJsonObject { put("text", systemPrompt) }) })
                })
                if (expectJson) {
                    put("generationConfig", buildJsonObject { put("responseMimeType", "application/json") })
                }
            }
            put("contents", buildJsonArray {
                add(buildJsonObject {
                    put("role", "user")
                    put("parts", buildJsonArray {
                        add(buildJsonObject { put("text", text) })
                        if (audioBase64 != null) {
                            add(buildJsonObject {
                                put("inlineData", buildJsonObject {
                                    put("mimeType", mimeType)
                                    put("data", audioBase64)
                                })
                            })
                        }
                    })
                })
            })
        }
        val client = baseClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .callTimeout(timeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs.coerceAtLeast(1L), TimeUnit.MILLISECONDS)
            .build()
        val response = executeSingleRequest(client, url, settings, body.toString(), gemini = true)
        if (response.code !in 200..299) {
            val message = if (response.code == 400 && response.body.contains("API_KEY_INVALID")) {
                "Invalid access key."
            } else {
                mapHttpErrorToPlainMessage(response.code, settings)
            }
            throw AiAdapterException(message, response.code)
        }
        val content = runCatching {
            val root = json.parseToJsonElement(response.body).jsonObject
            val candidate = root["candidates"]?.jsonArray?.firstOrNull()?.jsonObject
            val parts = candidate?.get("content")?.jsonObject?.get("parts")?.jsonArray.orEmpty()
            parts.joinToString("") { part ->
                val item = part.jsonObject
                if (item["thought"]?.jsonPrimitive?.contentOrNull == "true") ""
                else item["text"]?.jsonPrimitive?.contentOrNull.orEmpty()
            }
        }.getOrNull()?.takeIf { it.isNotBlank() }
            ?: throw AiAdapterException("Server returned an unexpected response.")
        return AiRawResponse(rawContent = content, model = model, latencyMs = elapsedMs(startNs))
    }

    private suspend fun executeChatCompletionWithFallback(
        url: HttpUrl,
        settings: AppSettings,
        model: String,
        timeoutMs: Long,
        payloadBuilder: (Boolean) -> String,
        expectJson: Boolean = true,
    ): AiRawResponse {
        if (url.host == "generativelanguage.googleapis.com" && settings.apiKey.isBlank()) {
            throw AiAdapterException("Enter a valid access key in Settings.")
        }
        val startNs = clock.nanoTime()
        val client = baseClient.newBuilder()
            .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()

        val firstAttempt = executeSingleRequest(client, url, settings, payloadBuilder(expectJson))
        // Track whether `response_format` had to be dropped so the later thinking
        // retry does not silently re-send a format the host already rejected.
        var wantsResponseFormat = expectJson
        var finalResult = if (
            expectJson && firstAttempt.code == 400 &&
            firstAttempt.body.contains("response_format", ignoreCase = true)
        ) {
            wantsResponseFormat = false
            executeSingleRequest(client, url, settings, payloadBuilder(false))
        } else {
            firstAttempt
        }
        if (finalResult.code == 400 || finalResult.code == 422) {
            // Strip only the thinking options from the payload that just failed,
            // keeping whatever `response_format` state the previous attempt settled on.
            val base = payloadBuilder(wantsResponseFormat)
            val withoutThinking = removeThinkingOptions(base)
            if (withoutThinking != base) {
                finalResult = executeSingleRequest(client, url, settings, withoutThinking)
            }
        }

        val latencyMs = elapsedMs(startNs)
        if (finalResult.code !in 200..299) {
            throw AiAdapterException(
                userMessage = mapHttpErrorToPlainMessage(finalResult.code, settings),
                statusCode = finalResult.code,
            )
        }

        return parseCompletionResponse(
            bodyText = finalResult.body,
            requestedModel = model,
            latencyMs = latencyMs,
        )
    }

    private suspend fun executeSingleRequest(
        client: OkHttpClient,
        url: HttpUrl,
        settings: AppSettings,
        jsonBody: String,
        gemini: Boolean = false,
    ): HttpResult {
        val requestBuilder = Request.Builder()
            .url(url)
            .post(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")

        val apiKey = settings.apiKey.trim()
        if (gemini) {
            requestBuilder.header("x-goog-api-key", apiKey)
        } else {
            if (apiKey.isNotEmpty()) requestBuilder.header("Authorization", "Bearer $apiKey")
            val cfId = settings.cfAccessClientId.trim()
            if (cfId.isNotEmpty()) requestBuilder.header("CF-Access-Client-Id", cfId)
            val cfSecret = settings.cfAccessClientSecret.trim()
            if (cfSecret.isNotEmpty()) requestBuilder.header("CF-Access-Client-Secret", cfSecret)
        }

        val call = client.newCall(requestBuilder.build())
        return try {
            awaitCall(call)
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            throw AiAdapterException(
                userMessage = mapThrowableToPlainMessage(t),
                cause = t,
            )
        }
    }

    private suspend fun awaitCall(call: Call): HttpResult =
        suspendCancellableCoroutine { cont ->
            cont.invokeOnCancellation {
                call.cancel()
            }
            call.enqueue(
                object : Callback {
                    override fun onFailure(call: Call, e: IOException) {
                        if (cont.isActive) {
                            cont.resumeWithException(e)
                        }
                    }

                    override fun onResponse(call: Call, response: Response) {
                        response.use { res ->
                            val text = try {
                                res.body.string()
                            } catch (e: IOException) {
                                if (cont.isActive) {
                                    cont.resumeWithException(e)
                                }
                                return
                            }
                            if (cont.isActive) {
                                cont.resume(HttpResult(res.code, text))
                            }
                        }
                    }
                }
            )
        }

    internal fun putThinkingOptions(builder: JsonObjectBuilder, settings: AppSettings, model: String) {
        val level = when (settings.thinkingEffortMode) {
            ThinkingEffortMode.LOW -> "low"
            ThinkingEffortMode.MEDIUM -> "medium"
            ThinkingEffortMode.HIGH -> "high"
            ThinkingEffortMode.CUSTOM -> settings.customThinkingEffort.trim().take(48).takeIf { it.isNotEmpty() }
            else -> null
        } ?: return

        val isGeminiApi = settings.baseUrl.trim().toHttpUrlOrNull()?.host == "generativelanguage.googleapis.com"
        // Mirror `pcThinkingOptions.ts`: trim, lowercase and then drop a `models/` prefix so
        // `Models/gemini-2.5-flash` and `models/gemini-2.5-flash` select the same branch.
        val normalizedModel = model.trim().lowercase().removePrefix("models/")
        if (isGeminiApi) {
            if (normalizedModel.startsWith("gemini-2.5-", ignoreCase = true) && level.matches(Regex("-?\\d+"))) {
                val budget = level.toIntOrNull()?.takeIf { it in -1..24576 } ?: return
                builder.put(
                    "extra_body",
                    geminiThinkingExtraBody("thinking_budget", JsonPrimitive(budget)),
                )
                return
            }
            if (normalizedModel.startsWith("gemini-2.5-", ignoreCase = true)) {
                builder.put("reasoning_effort", JsonPrimitive(level))
                return
            }
            builder.put(
                "extra_body",
                geminiThinkingExtraBody("thinking_level", JsonPrimitive(level)),
            )
        } else {
            builder.put("reasoning_effort", JsonPrimitive(level))
        }
    }

    private fun geminiThinkingExtraBody(key: String, value: JsonPrimitive) = buildJsonObject {
        put(
            "google",
            buildJsonObject {
                put("thinking_config", buildJsonObject { put(key, value) })
            },
        )
    }

    private fun parseCompletionResponse(
        bodyText: String,
        requestedModel: String,
        latencyMs: Long,
    ): AiRawResponse {
        val root = runCatching { json.parseToJsonElement(bodyText).jsonObject }.getOrNull()
            ?: throw AiAdapterException("Server returned an unexpected response.")

        val choices = root["choices"] as? JsonArray
            ?: throw AiAdapterException("Server returned an unexpected response.")
        if (choices.isEmpty()) {
            throw AiAdapterException("Server returned an unexpected response.")
        }

        val firstChoice = choices[0] as? JsonObject
            ?: throw AiAdapterException("Server returned an unexpected response.")
        val message = firstChoice["message"] as? JsonObject
            ?: throw AiAdapterException("Server returned an unexpected response.")

        val contentEl = message["content"]
        val contentText = when (contentEl) {
            is JsonPrimitive -> contentEl.contentOrNull
            is JsonArray -> contentEl.joinToString("") { part ->
                (part as? JsonObject)?.get("text")?.jsonPrimitive?.contentOrNull.orEmpty()
            }
            else -> null
        }?.takeIf { it.isNotBlank() }
            ?: throw AiAdapterException("Server returned an unexpected response.")

        val usage = root["usage"] as? JsonObject
        val promptTokens = usage?.get("prompt_tokens")?.jsonPrimitive?.intOrNull
        val completionTokens = usage?.get("completion_tokens")?.jsonPrimitive?.intOrNull
        val completionDetails = usage?.get("completion_tokens_details") as? JsonObject
        val reasoningTokens = completionDetails?.get("reasoning_tokens")?.jsonPrimitive?.intOrNull
        val responseModel = root["model"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
            ?: requestedModel

        return AiRawResponse(
            rawContent = contentText,
            model = responseModel,
            latencyMs = latencyMs.coerceAtLeast(0L),
            promptTokens = promptTokens,
            completionTokens = completionTokens,
            reasoningTokens = reasoningTokens,
        )
    }

    internal fun normalizeChatCompletionsUrl(rawBaseUrl: String): HttpUrl? {
        val trimmed = rawBaseUrl.trim().trimEnd('/')
        if (trimmed.isBlank()) return null
        val target = when {
            trimmed.endsWith("/chat/completions") -> trimmed
            trimmed.endsWith("/v1") || trimmed.endsWith("/openai") -> "$trimmed/chat/completions"
            else -> "$trimmed/v1/chat/completions"
        }
        val parsed = target.toHttpUrlOrNull() ?: return null
        if (parsed.scheme !in setOf("http", "https")) return null
        if (parsed.host.isBlank()) return null
        return parsed
    }

    private fun removeThinkingOptions(raw: String): String {
        val body = runCatching { json.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return raw
        if ("reasoning_effort" !in body && "extra_body" !in body) return raw
        val result = buildJsonObject {
            body.forEach { (key, value) ->
                when (key) {
                    "reasoning_effort" -> Unit
                    "extra_body" -> {
                        val extra = value as? JsonObject ?: return@forEach
                        val google = extra["google"] as? JsonObject
                        val nextGoogle = google?.filterKeys { it != "thinking_config" }
                        val nextExtra = buildJsonObject {
                            extra.forEach { (extraKey, extraValue) ->
                                if (extraKey != "google") put(extraKey, extraValue)
                            }
                            if (!nextGoogle.isNullOrEmpty()) put("google", JsonObject(nextGoogle))
                        }
                        // Dropping the whole key matters: a provider that does not accept
                        // `extra_body` rejects it even when the object is empty, which is what
                        // the TypeScript `withoutThinkingOptions` avoids by deleting the key.
                        if (nextExtra.isNotEmpty()) put("extra_body", nextExtra)
                    }
                    else -> put(key, value)
                }
            }
        }
        return result.toString()
    }

    private fun elapsedMs(startNs: Long): Long =
        ((clock.nanoTime() - startNs) / 1_000_000L).coerceAtLeast(0L)

    private fun mapThrowableToPlainMessage(t: Throwable): String = when {
        t is SSLException || t.cause is SSLException -> "Secure connection failed. Check your server address."
        t is SocketTimeoutException -> "Server took too long to respond."
        t is IOException -> {
            if (t.message?.contains("timeout", ignoreCase = true) == true) {
                "Server took too long to respond."
            } else {
                "Could not reach server. Check the server address or Wi-Fi."
            }
        }
        else -> "Could not reach server. Check the server address or Wi-Fi."
    }

    private fun mapHttpErrorToPlainMessage(statusCode: Int, settings: AppSettings): String = when (statusCode) {
        401 -> "Invalid access key."
        403 -> if (settings.cfAccessClientId.isNotBlank() || settings.cfAccessClientSecret.isNotBlank()) {
            "Access denied. Check your access key or private access settings."
        } else {
            "Access denied. Check your access key."
        }
        404 -> "Selected note mode was not found on the server."
        429 -> "Server is busy right now. Please try again shortly."
        in 500..599 -> "Server had a temporary problem. Please try again."
        else -> "Server returned an unexpected response."
    }

    private data class HttpResult(
        val code: Int,
        val body: String,
    )

    companion object {
        const val DEFAULT_LIVE_TIMEOUT_MS = 60_000L
        const val DEFAULT_CONSOLIDATOR_TIMEOUT_MS = 120_000L
        const val DEFAULT_HEALTH_TIMEOUT_MS = 20_000L
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
    }
}
