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
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.Base64
import java.util.Locale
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
    val maxResponseBytes: Int = DEFAULT_MAX_RESPONSE_BYTES,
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
    ): AiRawResponse {
        val url = normalizeChatCompletionsUrl(settings.baseUrl)
            ?: throw AiAdapterException("Enter a valid server address.")
        val model = settings.liveModel.trim()
        if (model.isBlank()) {
            throw AiAdapterException("Enter a fast note mode name.")
        }

        val audioBase64 = Base64.getEncoder().encodeToString(audioOggBytes)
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
                                                        put("format", JsonPrimitive("ogg"))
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

        return executeChatCompletionWithFallback(
            url = url,
            settings = settings,
            model = model,
            timeoutMs = liveTimeoutMs.coerceAtLeast(1L),
            payloadBuilder = payloadBuilder,
        )
    }

    override suspend fun consolidateDrafts(
        settings: AppSettings,
        systemPrompt: String,
        draftsJson: String,
    ): AiRawResponse {
        val url = normalizeChatCompletionsUrl(settings.baseUrl)
            ?: throw AiAdapterException("Enter a valid server address.")
        val model = settings.consolidatorModel.trim()
        if (model.isBlank()) {
            throw AiAdapterException("Enter a deep summary mode name.")
        }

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
                                put("content", JsonPrimitive(draftsJson))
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
            val raw = executeChatCompletionWithFallback(
                url = url,
                settings = settings,
                model = model,
                timeoutMs = healthTimeoutMs.coerceAtLeast(1L),
                payloadBuilder = payloadBuilder,
            )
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

    private suspend fun executeChatCompletionWithFallback(
        url: HttpUrl,
        settings: AppSettings,
        model: String,
        timeoutMs: Long,
        payloadBuilder: (Boolean) -> String,
    ): AiRawResponse {
        val startNs = clock.nanoTime()
        val client = baseClient.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            .authenticator(Authenticator.NONE)
            .proxyAuthenticator(Authenticator.NONE)
            .cookieJar(CookieJar.NO_COOKIES)
            .cache(null)
            .callTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .readTimeout(timeoutMs, TimeUnit.MILLISECONDS)
            .build()

        val firstAttempt = executeSingleRequest(client, url, settings, payloadBuilder(true))
        // Track whether `response_format` had to be dropped so the later thinking
        // retry does not silently re-send a format the host already rejected.
        var wantsResponseFormat = true
        var finalResult = if (
            firstAttempt.code == 400 &&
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
        if (finalResult.code in 300..399) {
            throw AiAdapterException(
                userMessage = "A secure connection is required for the server address.",
                statusCode = finalResult.code,
            )
        }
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
    ): HttpResult {
        val requestBuilder = Request.Builder()
            .url(url)
            .post(jsonBody.toRequestBody(JSON_MEDIA_TYPE))
            .header("Accept", "application/json")

        val apiKey = settings.apiKey.trim()
        val cfId = settings.cfAccessClientId.trim()
        val cfSecret = settings.cfAccessClientSecret.trim()
        val hasCredentials = apiKey.isNotEmpty() || cfId.isNotEmpty() || cfSecret.isNotEmpty()
        if (
            hasCredentials &&
            url.scheme.equals("http", ignoreCase = true) &&
            !isLocalCleartextHost(url.host)
        ) {
            throw AiAdapterException("Use a secure server address before sending access credentials.")
        }
        if (apiKey.isNotEmpty()) {
            requestBuilder.header("Authorization", "Bearer $apiKey")
        }
        if (cfId.isNotEmpty()) {
            requestBuilder.header("CF-Access-Client-Id", cfId)
        }
        if (cfSecret.isNotEmpty()) {
            requestBuilder.header("CF-Access-Client-Secret", cfSecret)
        }

        val call = client.newCall(requestBuilder.build())
        return try {
            awaitCall(call)
        } catch (ce: CancellationException) {
            throw ce
        } catch (ae: AiAdapterException) {
            throw ae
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
                                readBoundedBodyUtf8(res, maxResponseBytes.coerceAtLeast(1))
                            } catch (t: Throwable) {
                                if (cont.isActive) {
                                    cont.resumeWithException(t)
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

    private fun readBoundedBodyUtf8(response: Response, maxBytes: Int): String {
        val body = response.body
        val declaredLen = body.contentLength()
        if (declaredLen > maxBytes.toLong()) {
            throw AiAdapterException(
                userMessage = "The reply from the server was too large.",
                statusCode = response.code,
            )
        }
        val out = ByteArrayOutputStream()
        val buf = ByteArray(STREAM_BUFFER_SIZE)
        var total = 0
        body.byteStream().use { input ->
            while (true) {
                val read = input.read(buf)
                if (read < 0) break
                total += read
                if (total > maxBytes) {
                    throw AiAdapterException(
                        userMessage = "The reply from the server was too large.",
                        statusCode = response.code,
                    )
                }
                out.write(buf, 0, read)
            }
        }
        return out.toByteArray().decodeToString()
    }

    internal fun normalizeChatCompletionsUrl(rawBaseUrl: String): HttpUrl? {
        val trimmed = rawBaseUrl.trim().trimEnd('/')
        if (
            trimmed.isBlank() ||
            trimmed.length > MAX_URL_LENGTH ||
            trimmed.contains('\\') ||
            trimmed.any { ch -> ch.code < 0x20 || ch.code == 0x7F }
        ) {
            return null
        }
        val target = when {
            trimmed.endsWith("/chat/completions") -> trimmed
            trimmed.endsWith("/v1beta/openai") -> "$trimmed/chat/completions"
            trimmed.endsWith("/v1") -> "$trimmed/chat/completions"
            else -> "$trimmed/v1/chat/completions"
        }
        val parsed = target.toHttpUrlOrNull() ?: return null
        if (parsed.scheme !in setOf("http", "https")) return null
        if (
            parsed.username.isNotEmpty() ||
            parsed.password.isNotEmpty() ||
            parsed.query != null ||
            parsed.fragment != null
        ) {
            return null
        }
        val host = parsed.host.trim().lowercase(Locale.ROOT).removePrefix("[").removeSuffix("]")
        if (host.isBlank() || isBlockedMetadataHost(host)) return null
        return parsed
    }

    private fun isLocalCleartextHost(rawHost: String): Boolean {
        val host = rawHost.trim().lowercase(Locale.ROOT).removePrefix("[").removeSuffix("]")
        return host in LOCAL_CLEARTEXT_HOSTS
    }

    private fun isBlockedMetadataHost(host: String): Boolean {
        if (host in BLOCKED_METADATA_HOSTS) return true
        if (BLOCKED_METADATA_SUFFIXES.any { suffix -> host.endsWith(suffix) }) return true
        if (host.startsWith("169.254.") || host.startsWith("fe80:")) return true
        return false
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
        const val DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
        private const val MAX_URL_LENGTH = 2048
        private const val STREAM_BUFFER_SIZE = 16 * 1024
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private val LOCAL_CLEARTEXT_HOSTS = setOf("127.0.0.1", "localhost", "::1", "10.0.2.2")
        private val BLOCKED_METADATA_HOSTS = setOf(
            "metadata",
            "metadata.google.internal",
            "metadata.goog",
            "instance-data",
            "instance-data.ec2.internal",
            "169.254.169.254",
            "169.254.170.2",
            "100.100.100.200",
            "192.0.0.192",
            "fd00:ec2::254",
        )
        private val BLOCKED_METADATA_SUFFIXES = listOf(
            ".metadata.google.internal",
            ".metadata.goog",
            ".ec2.internal",
            ".metadata.internal",
        )
    }
}
