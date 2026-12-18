package com.keyleaf.aipipeline

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Authenticator
import okhttp3.Call
import okhttp3.Callback
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.BufferedSink
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.SocketTimeoutException
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

enum class CloudErrorCode {
    INVALID_ENDPOINT,
    REDIRECT_BLOCKED,
    AUTH_REQUIRED,
    FORBIDDEN,
    INVALID_REQUEST,
    INVALID_LECTURE_ID,
    INVALID_AUDIO_FORMAT,
    AUDIO_TOO_LARGE,
    NOT_FOUND,
    SYNC_ITEM_LOCKED,
    SYNC_STALE_CHANGE,
    MODEL_NOT_ALLOWED,
    QUOTA_EXCEEDED,
    RATE_LIMITED,
    USER_SUSPENDED,
    SYNTHESIS_UNAVAILABLE,
    SYNTHESIS_AUDIO_UNSUPPORTED,
    RESPONSE_TOO_LARGE,
    NETWORK_UNREACHABLE,
    REQUEST_SLOW,
    SECURE_CONNECTION_FAILED,
    INTERNAL_ERROR,
}

class CloudBackboneException(
    val errorCode: CloudErrorCode,
    val userMessage: String,
    val httpStatus: Int? = null,
) : IOException(userMessage) {
    override fun toString(): String =
        "CloudBackboneException(errorCode=$errorCode, httpStatus=$httpStatus, userMessage=$userMessage)"
}

class CloudBackboneConfig(
    val baseUrl: String,
    val accessTokenProvider: () -> String,
    val allowInsecureLoopback: Boolean = false,
    val maxAudioUploadBytes: Long = DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
    val maxResponseBytes: Int = DEFAULT_MAX_RESPONSE_BYTES,
    val connectTimeoutMs: Long = DEFAULT_CONNECT_TIMEOUT_MS,
    val readTimeoutMs: Long = DEFAULT_READ_TIMEOUT_MS,
    val writeTimeoutMs: Long = DEFAULT_WRITE_TIMEOUT_MS,
    val callTimeoutMs: Long = DEFAULT_CALL_TIMEOUT_MS,
) {
    init {
        require(maxAudioUploadBytes > 0L) { "maxAudioUploadBytes must be positive" }
        require(maxResponseBytes > 0) { "maxResponseBytes must be positive" }
        require(connectTimeoutMs > 0L) { "connectTimeoutMs must be positive" }
        require(readTimeoutMs > 0L) { "readTimeoutMs must be positive" }
        require(writeTimeoutMs > 0L) { "writeTimeoutMs must be positive" }
        require(callTimeoutMs > 0L) { "callTimeoutMs must be positive" }
    }

    override fun toString(): String =
        "CloudBackboneConfig(baseUrl=$baseUrl, allowInsecureLoopback=$allowInsecureLoopback, " +
            "maxAudioUploadBytes=$maxAudioUploadBytes, accessToken=<redacted>)"

    companion object {
        const val DEFAULT_MAX_AUDIO_UPLOAD_BYTES: Long = 50L * 1024L * 1024L
        const val DEFAULT_MAX_RESPONSE_BYTES: Int = 4 * 1024 * 1024
        const val DEFAULT_CONNECT_TIMEOUT_MS: Long = 15_000L
        const val DEFAULT_READ_TIMEOUT_MS: Long = 45_000L
        const val DEFAULT_WRITE_TIMEOUT_MS: Long = 60_000L
        const val DEFAULT_CALL_TIMEOUT_MS: Long = 60_000L
    }
}

@Serializable
enum class CloudSyncActor {
    @SerialName("user")
    USER,

    @SerialName("ai_synthesis")
    AI_SYNTHESIS,

    @SerialName("system_rebalance")
    SYSTEM_REBALANCE,
}

@Serializable
enum class CloudSyncOpKind {
    @SerialName("upsert_course")
    UPSERT_COURSE,

    @SerialName("delete_course")
    DELETE_COURSE,

    @SerialName("upsert_lecture")
    UPSERT_LECTURE,

    @SerialName("delete_lecture")
    DELETE_LECTURE,

    @SerialName("insert_block")
    INSERT_BLOCK,

    @SerialName("update_block")
    UPDATE_BLOCK,

    @SerialName("retract_block")
    RETRACT_BLOCK,

    @SerialName("replace_block")
    REPLACE_BLOCK,

    @SerialName("delete_block")
    DELETE_BLOCK,

    @SerialName("user_edit_block")
    USER_EDIT_BLOCK,

    @SerialName("unlock_block")
    UNLOCK_BLOCK,

    @SerialName("update_preferences")
    UPDATE_PREFERENCES,

    @SerialName("rebalance_lecture_keys")
    REBALANCE_LECTURE_KEYS,
}

@Serializable
enum class CloudSyncOutcome {
    APPLIED,
    DUPLICATE,
    CONFLICT,
    NOT_FOUND,
    INVALID,
}

@Serializable
enum class CloudSyncConflictReason {
    USER_LOCKED,
    REVISION_MISMATCH,
    BLOCK_ALREADY_EXISTS,
    USER_ACTOR_REQUIRED,
    LECTURE_NOT_FOUND,
    BLOCK_NOT_FOUND,
    INVALID_SORT_KEY,
    INVALID_REPLACEMENT_ID,
    INVALID_PAYLOAD,
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class CloudSyncOpInput(
    val clientOpId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val lectureId: String? = null,
    val entityId: String,
    val opKind: CloudSyncOpKind,
    val actor: CloudSyncActor,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val baseRevision: Int? = null,
    val payload: JsonObject = buildJsonObject {},
)

@Serializable
data class CloudSyncOpResult(
    val clientOpId: String,
    val outcome: CloudSyncOutcome,
    val serverSeq: Long? = null,
    val revision: Int? = null,
    val conflictReason: CloudSyncConflictReason? = null,
    val needsRebalance: Boolean = false,
) {
    val isUserLockedConflict: Boolean
        get() = outcome == CloudSyncOutcome.CONFLICT && conflictReason == CloudSyncConflictReason.USER_LOCKED
}

@Serializable
data class CloudPushOpsResponse(
    val results: List<CloudSyncOpResult>,
    val shouldRebalanceLectureIds: List<String> = emptyList(),
    val httpStatus: Int = 200,
) {
    val userLockedConflicts: List<CloudSyncOpResult>
        get() = results.filter { it.isUserLockedConflict }

    val hasUserLockedConflict: Boolean
        get() = userLockedConflicts.isNotEmpty()
}

@Serializable
data class CloudSyncOpRecord(
    val serverSeq: Long,
    val userId: String = "",
    val clientOpId: String,
    val lectureId: String? = null,
    val entityType: String = "note_block",
    val entityId: String,
    val opKind: CloudSyncOpKind,
    val actor: CloudSyncActor,
    val baseRevision: Int? = null,
    val resultingRevision: Int? = null,
    val rebalanceEpoch: Int? = null,
    val payload: JsonObject = buildJsonObject {},
    val createdAt: Long = 0L,
)

@Serializable
data class CloudPullOpsResponse(
    val ops: List<CloudSyncOpRecord>,
    val latestSeq: Long,
    val hasMore: Boolean = false,
)

@Serializable
data class CloudRebalanceResponse(
    val lectureId: String,
    val rebalanceEpoch: Int,
    val serverSeq: Long,
    val updatedCount: Int,
    val keyMap: Map<String, String> = emptyMap(),
)

@Serializable
data class CloudAudioUploadResult(
    val lectureId: String,
    val sizeBytes: Long,
    val sha256Hex: String,
    val contentType: String = "audio/ogg",
    val hasOpusHead: Boolean = false,
)

@Serializable
enum class HostedSynthesisAction(val routeSegment: String) {
    @SerialName("chunk_synthesis")
    CHUNK_SYNTHESIS("chunk_synthesis"),

    @SerialName("ask")
    ASK("ask"),

    @SerialName("polish")
    POLISH("polish"),

    @SerialName("rebuild")
    REBUILD("rebuild"),
}

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class HostedSynthesisContextBlock(
    val id: String,
    val sortKey: String,
    val type: String,
    val contentMd: String,
    val status: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val codeLang: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val calloutKind: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val audioStartMs: Long? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val audioEndMs: Long? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val revision: Int? = null,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
data class HostedAssistantRequest(
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val provider: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val model: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val audioOggBase64: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val transcriptHint: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val fullTranscript: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val question: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val courseGlossary: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val preferences: JsonObject? = null,
    val existingBlocks: List<HostedSynthesisContextBlock> = emptyList(),
)

@Serializable
data class HostedSynthesisCitation(
    val label: String,
    val blockId: String? = null,
    val audioStartMs: Long? = null,
)

@Serializable
data class HostedSynthesisResponse(
    val action: HostedSynthesisAction,
    val lectureId: String,
    val provider: String = "gemini",
    val model: String = "",
    val audioDeliveryMode: String = "text_only",
    val verbatimTranscript: String = "",
    val answerMd: String? = null,
    val citations: List<HostedSynthesisCitation> = emptyList(),
    val mutations: List<JsonObject> = emptyList(),
    val skippedLockedBlockIds: List<String> = emptyList(),
)

@Serializable
data class CloudServerModel(
    val id: String,
    val displayName: String,
    val provider: String = "gemini",
    val tier: String = "fast",
    val roles: List<String> = emptyList(),
    val supportsAudio: Boolean = true,
    val supportsNativeOgg: Boolean = true,
    val supportsStreaming: Boolean = true,
    val priority: Int = 100,
    val description: String? = null,
    val isDefaultFast: Boolean = false,
    val isDefaultDeep: Boolean = false,
)

@Serializable
data class CloudModelCatalog(
    val catalogVersion: Int = 1,
    val updatedAt: Long = 0L,
    val defaultFastModel: String = CloudBackboneClient.DEFAULT_MODEL_ID,
    val defaultDeepModel: String = CloudBackboneClient.DEFAULT_MODEL_ID,
    val models: List<CloudServerModel> = emptyList(),
    val authenticated: Boolean? = null,
    val serverModeAvailable: Boolean? = null,
    val serverModeReason: String? = null,
    val byokAllowed: Boolean? = null,
)

@Serializable
data class CloudHealthResult(
    val ok: Boolean,
    val service: String = "",
    val version: String = "",
    val latencyMs: Long = 0L,
)

@Serializable
private data class CloudServerModelWire(
    val id: String = "",
    val displayName: String = "",
    val provider: String = "gemini",
    val tier: String = "fast",
    val roles: List<String> = emptyList(),
    val supportsAudio: Boolean = true,
    val supportsNativeOgg: Boolean = true,
    val supportsStreaming: Boolean = true,
    val priority: Int = 100,
    val description: String? = null,
    val isDefaultFast: Boolean = false,
    val isDefaultDeep: Boolean = false,
    val enabled: Boolean = true,
)

@Serializable
private data class CloudModelCatalogWire(
    val catalogVersion: Int = 1,
    val updatedAt: Long = 0L,
    val defaultFastModel: String? = null,
    val defaultFastModelId: String? = null,
    val defaultDeepModel: String? = null,
    val defaultDeepModelId: String? = null,
    val models: List<CloudServerModelWire> = emptyList(),
    val authenticated: Boolean? = null,
    val serverModeAvailable: Boolean? = null,
    val serverModeReason: String? = null,
    val byokAllowed: Boolean? = null,
)

@Serializable
private data class CloudHealthWire(
    val ok: Boolean = false,
    val service: String = "",
    val version: String = "",
)

@Serializable
private data class PushOpsEnvelope(
    val ops: List<CloudSyncOpInput>,
)

@Serializable
private data class RebalanceRequestEnvelope(
    val lectureId: String,
)

@OptIn(ExperimentalSerializationApi::class)
@Serializable
private data class SynthesisRequestEnvelope(
    val lectureId: String,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val provider: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val model: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val audioOggBase64: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val transcriptHint: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val fullTranscript: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val question: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val courseGlossary: String? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val preferences: JsonObject? = null,
    val existingBlocks: List<HostedSynthesisContextBlock> = emptyList(),
)

@Serializable
private data class PushOpsWireResponse(
    val results: List<CloudSyncOpResult>,
    val shouldRebalanceLectureIds: List<String> = emptyList(),
)

/**
 * Hardened OkHttp 5 client for Keyleaf's Phase 1B Cloud Backbone (`cloud-backbone/worker/`):
 * - Enforces HTTPS-only except explicit loopback (`127.0.0.1` / `localhost` / `::1`) when opted-in
 * - Disables automatic redirects (`followRedirects(false)` / `followSslRedirects(false)`) and
 *   auto-authenticators (`Authenticator.NONE`) to prevent cross-scheme downgrades and Bearer leaks
 * - Enforces client-side + streaming-time `OggS` header validation, max size caps, and streaming
 *   uploads (zero whole-file OOM)
 * - Surfaces `user_locked` conflicts cleanly (both Worker 200 batch conflicts and HTTP 409 responses)
 * - Emits exclusively plain-language, jargon-free, emoji-free, secret-redacted error messages
 */
class CloudBackboneClient(
    private val config: CloudBackboneConfig,
    baseClient: OkHttpClient = OkHttpClient(),
) {
    private val baseHttpUrl: HttpUrl = validateAndNormalizeBaseUrl(
        rawUrl = config.baseUrl,
        allowInsecureLoopback = config.allowInsecureLoopback,
    )

    private val client: OkHttpClient = baseClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .authenticator(Authenticator.NONE)
        .proxyAuthenticator(Authenticator.NONE)
        .cache(null)
        .cookieJar(CookieJar.NO_COOKIES)
        .connectTimeout(config.connectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(config.readTimeoutMs, TimeUnit.MILLISECONDS)
        .writeTimeout(config.writeTimeoutMs, TimeUnit.MILLISECONDS)
        .callTimeout(config.callTimeoutMs, TimeUnit.MILLISECONDS)
        .build()

    private val json = Json {
        ignoreUnknownKeys = true
        encodeDefaults = true
    }

    suspend fun checkHealth(): CloudHealthResult {
        val startNs = System.nanoTime()
        val url = buildEndpointUrl("v1", "health")
        val result = executeOptionalAuth(
            url = url,
            method = "GET",
            requestBody = null,
            attachAuthIfPresent = false,
            maxResponseBytes = minOf(config.maxResponseBytes, MAX_HEALTH_RESPONSE_BYTES),
        )
        val latencyMs = ((System.nanoTime() - startNs) / 1_000_000L).coerceAtLeast(0L)
        if (result.code != 200) {
            throw mapHttpError(result.code, result.body)
        }
        val wire = runCatching {
            json.decodeFromString<CloudHealthWire>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
        return CloudHealthResult(
            ok = wire.ok,
            service = wire.service,
            version = wire.version,
            latencyMs = latencyMs,
        )
    }

    suspend fun listServerModels(): CloudModelCatalog {
        val url = buildEndpointUrl("v1", "models")
        val result = executeOptionalAuth(
            url = url,
            method = "GET",
            requestBody = null,
            attachAuthIfPresent = true,
            maxResponseBytes = minOf(config.maxResponseBytes, MAX_MODEL_CATALOG_RESPONSE_BYTES),
        )
        if (result.code != 200) {
            throw mapHttpError(result.code, result.body)
        }
        val wire = runCatching {
            json.decodeFromString<CloudModelCatalogWire>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
        return sanitizeModelCatalog(wire)
    }

    suspend fun pushOps(ops: List<CloudSyncOpInput>): CloudPushOpsResponse {
        if (ops.isEmpty() || ops.size > MAX_PUSH_BATCH_SIZE) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }
        for (op in ops) {
            validateClientOpInput(op)
        }

        val url = buildEndpointUrl("v1", "sync", "ops")
        val bodyJson = json.encodeToString(PushOpsEnvelope(ops))
        val result = executeAuthorized(
            url = url,
            method = "POST",
            requestBody = bodyJson.toRequestBody(JSON_MEDIA_TYPE),
        )

        if (result.code == 200) {
            val parsed = runCatching {
                json.decodeFromString<PushOpsWireResponse>(result.body)
            }.getOrElse {
                throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
            }
            return CloudPushOpsResponse(
                results = parsed.results,
                shouldRebalanceLectureIds = parsed.shouldRebalanceLectureIds,
                httpStatus = 200,
            )
        }

        if (result.code == 409) {
            return parseConflictPushResponse(result.body, ops)
        }

        throw mapHttpError(result.code, result.body)
    }

    suspend fun pullOps(sinceSeq: Long, limit: Int = DEFAULT_PULL_LIMIT): CloudPullOpsResponse {
        if (sinceSeq < 0L || limit !in 1..MAX_PULL_LIMIT) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }

        val url = buildEndpointUrl("v1", "sync", "ops")
            .newBuilder()
            .addQueryParameter("afterSeq", sinceSeq.toString())
            .addQueryParameter("limit", limit.toString())
            .build()

        val result = executeAuthorized(url = url, method = "GET", requestBody = null)
        if (result.code != 200) {
            throw mapHttpError(result.code, result.body)
        }

        return runCatching {
            json.decodeFromString<CloudPullOpsResponse>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
    }

    suspend fun rebalanceLecture(lectureId: String): CloudRebalanceResponse {
        val safeLectureId = validateEntityId(lectureId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
        val url = buildEndpointUrl("v1", "sync", "rebalance")
        val bodyJson = json.encodeToString(RebalanceRequestEnvelope(safeLectureId))
        val result = executeAuthorized(
            url = url,
            method = "POST",
            requestBody = bodyJson.toRequestBody(JSON_MEDIA_TYPE),
        )
        if (result.code != 200) {
            throw mapHttpError(result.code, result.body)
        }
        return runCatching {
            json.decodeFromString<CloudRebalanceResponse>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
    }

    suspend fun uploadLectureAudio(lectureId: String, oggFile: File): CloudAudioUploadResult {
        val safeLectureId = validateEntityId(lectureId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
        val validatedLength = validateOggFileBeforeUpload(oggFile, config.maxAudioUploadBytes)

        val url = buildEndpointUrl("v1", "audio", safeLectureId)
        val streamingBody = StreamingBoundedOggRequestBody(
            file = oggFile,
            expectedLength = validatedLength,
            maxBytes = config.maxAudioUploadBytes,
        )

        val result = executeAuthorized(
            url = url,
            method = "PUT",
            requestBody = streamingBody,
        )
        if (result.code !in setOf(200, 201)) {
            throw mapHttpError(result.code, result.body)
        }

        return runCatching {
            json.decodeFromString<CloudAudioUploadResult>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
    }

    suspend fun deleteLectureAudio(lectureId: String): Boolean {
        val safeLectureId = validateEntityId(lectureId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
        val url = buildEndpointUrl("v1", "audio", safeLectureId)
        val result = executeAuthorized(
            url = url,
            method = "DELETE",
            requestBody = null,
        )
        if (result.code == 404) {
            return false
        }
        if (result.code !in setOf(200, 204)) {
            throw mapHttpError(result.code, result.body)
        }
        return true
    }

    suspend fun runHostedAssistant(
        action: HostedSynthesisAction,
        lectureId: String,
        payload: HostedAssistantRequest,
    ): HostedSynthesisResponse {
        val safeLectureId = validateEntityId(lectureId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
        if (action == HostedSynthesisAction.ASK && payload.question.isNullOrBlank()) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_QUESTION_REQUIRED)
        }

        val url = buildEndpointUrl("v1", "synthesis", action.routeSegment)
        val envelope = SynthesisRequestEnvelope(
            lectureId = safeLectureId,
            provider = payload.provider,
            model = payload.model,
            audioOggBase64 = payload.audioOggBase64,
            transcriptHint = payload.transcriptHint,
            fullTranscript = payload.fullTranscript,
            question = payload.question,
            courseGlossary = payload.courseGlossary,
            preferences = payload.preferences,
            existingBlocks = payload.existingBlocks,
        )
        val bodyJson = json.encodeToString(envelope)
        if (bodyJson.toByteArray(Charsets.UTF_8).size > MAX_SYNTHESIS_REQUEST_BYTES) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_BODY_TOO_LARGE)
        }
        val result = executeAuthorized(
            url = url,
            method = "POST",
            requestBody = bodyJson.toRequestBody(JSON_MEDIA_TYPE),
        )
        if (result.code != 200) {
            throw mapHttpError(result.code, result.body)
        }

        return runCatching {
            json.decodeFromString<HostedSynthesisResponse>(result.body)
        }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, result.code)
        }
    }

    private fun parseConflictPushResponse(
        bodyText: String,
        requestedOps: List<CloudSyncOpInput>,
    ): CloudPushOpsResponse {
        val root = runCatching { json.parseToJsonElement(bodyText) as? JsonObject }.getOrNull()
        if (root != null && root["results"] is JsonArray) {
            val parsed = runCatching {
                json.decodeFromString<PushOpsWireResponse>(bodyText)
            }.getOrNull()
            if (parsed != null) {
                return CloudPushOpsResponse(
                    results = parsed.results,
                    shouldRebalanceLectureIds = parsed.shouldRebalanceLectureIds,
                    httpStatus = 409,
                )
            }
        }

        val errorObj = root?.get("error") as? JsonObject
        val rawCode = (
            errorObj?.get("conflictReason")
                ?: errorObj?.get("reason")
                ?: errorObj?.get("code")
                ?: root?.get("conflictReason")
                ?: root?.get("reason")
                ?: root?.get("code")
            )?.jsonPrimitive?.contentOrNull?.uppercase(Locale.ROOT).orEmpty()

        val reason = when (rawCode) {
            "USER_LOCKED", "SYNC_ITEM_LOCKED" -> CloudSyncConflictReason.USER_LOCKED
            "REVISION_MISMATCH", "SYNC_STALE_CHANGE" -> CloudSyncConflictReason.REVISION_MISMATCH
            "BLOCK_ALREADY_EXISTS" -> CloudSyncConflictReason.BLOCK_ALREADY_EXISTS
            "USER_ACTOR_REQUIRED" -> CloudSyncConflictReason.USER_ACTOR_REQUIRED
            else -> throw CloudBackboneException(
                errorCode = CloudErrorCode.SYNC_STALE_CHANGE,
                userMessage = USER_MSG_SYNC_STALE_CHANGE,
                httpStatus = 409,
            )
        }

        val targetClientOpId = (errorObj?.get("clientOpId") ?: root?.get("clientOpId"))
            ?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
        val reportedRevision = (errorObj?.get("revision") ?: root?.get("revision"))
            ?.jsonPrimitive?.intOrNull

        val matchingOps = when {
            targetClientOpId != null -> requestedOps.filter { it.clientOpId == targetClientOpId }
            requestedOps.size == 1 -> requestedOps
            else -> emptyList()
        }
        if (matchingOps.isEmpty()) {
            val code = if (reason == CloudSyncConflictReason.USER_LOCKED) {
                CloudErrorCode.SYNC_ITEM_LOCKED
            } else {
                CloudErrorCode.SYNC_STALE_CHANGE
            }
            val msg = if (reason == CloudSyncConflictReason.USER_LOCKED) {
                USER_MSG_SYNC_ITEM_LOCKED
            } else {
                USER_MSG_SYNC_STALE_CHANGE
            }
            throw CloudBackboneException(errorCode = code, userMessage = msg, httpStatus = 409)
        }

        val synthesized = matchingOps.map { op ->
            CloudSyncOpResult(
                clientOpId = op.clientOpId,
                outcome = CloudSyncOutcome.CONFLICT,
                serverSeq = null,
                revision = reportedRevision,
                conflictReason = reason,
                needsRebalance = false,
            )
        }

        return CloudPushOpsResponse(
            results = synthesized,
            shouldRebalanceLectureIds = emptyList(),
            httpStatus = 409,
        )
    }

    private suspend fun executeOptionalAuth(
        url: HttpUrl,
        method: String = "GET",
        requestBody: RequestBody? = null,
        attachAuthIfPresent: Boolean = true,
        maxResponseBytes: Int = config.maxResponseBytes,
    ): HttpWireResult {
        val optionalToken = if (attachAuthIfPresent) resolveOptionalAccessToken() else null
        val requestBuilder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
        if (optionalToken != null) {
            requestBuilder.header("Authorization", "Bearer $optionalToken")
        }

        when (method) {
            "GET" -> requestBuilder.get()
            "POST" -> requestBuilder.post(requestBody ?: ByteArray(0).toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> requestBuilder.put(requestBody ?: ByteArray(0).toRequestBody(OGG_MEDIA_TYPE))
            "DELETE" -> requestBuilder.delete()
            else -> error("Unsupported HTTP method: $method")
        }

        val call = client.newCall(requestBuilder.build())
        val response = try {
            awaitCall(call, maxResponseBytes)
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: CloudBackboneException) {
            throw e
        } catch (t: Throwable) {
            throw mapThrowableToSafeException(t)
        }

        if (response.code in 300..399) {
            throw CloudBackboneException(
                errorCode = CloudErrorCode.REDIRECT_BLOCKED,
                userMessage = USER_MSG_SECURE_CONNECTION_REQUIRED,
                httpStatus = response.code,
            )
        }

        return response
    }

    private suspend fun executeAuthorized(
        url: HttpUrl,
        method: String,
        requestBody: RequestBody?,
    ): HttpWireResult {
        val token = resolveValidatedAccessToken()
        val requestBuilder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .header("Authorization", "Bearer $token")

        when (method) {
            "GET" -> requestBuilder.get()
            "POST" -> requestBuilder.post(requestBody ?: ByteArray(0).toRequestBody(JSON_MEDIA_TYPE))
            "PUT" -> requestBuilder.put(requestBody ?: ByteArray(0).toRequestBody(OGG_MEDIA_TYPE))
            "DELETE" -> requestBuilder.delete()
            else -> error("Unsupported HTTP method: $method")
        }

        val call = client.newCall(requestBuilder.build())
        val response = try {
            awaitCall(call, config.maxResponseBytes)
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: CloudBackboneException) {
            throw e
        } catch (t: Throwable) {
            throw mapThrowableToSafeException(t)
        }

        if (response.code in 300..399) {
            throw CloudBackboneException(
                errorCode = CloudErrorCode.REDIRECT_BLOCKED,
                userMessage = USER_MSG_SECURE_CONNECTION_REQUIRED,
                httpStatus = response.code,
            )
        }

        return response
    }

    private suspend fun awaitCall(call: Call, maxResponseBytes: Int): HttpWireResult =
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
                            try {
                                val text = readBoundedBodyUtf8(res, maxResponseBytes)
                                if (cont.isActive) {
                                    cont.resume(HttpWireResult(res.code, text))
                                }
                            } catch (t: Throwable) {
                                if (cont.isActive) {
                                    cont.resumeWithException(t)
                                }
                            }
                        }
                    }
                },
            )
        }

    private fun readBoundedBodyUtf8(response: Response, maxBytes: Int): String {
        val body = response.body
        val declaredLen = body.contentLength()
        if (declaredLen > maxBytes.toLong()) {
            throw CloudBackboneException(
                errorCode = CloudErrorCode.RESPONSE_TOO_LARGE,
                userMessage = USER_MSG_RESPONSE_TOO_LARGE,
                httpStatus = response.code,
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
                    throw CloudBackboneException(
                        errorCode = CloudErrorCode.RESPONSE_TOO_LARGE,
                        userMessage = USER_MSG_RESPONSE_TOO_LARGE,
                        httpStatus = response.code,
                    )
                }
                out.write(buf, 0, read)
            }
        }
        return out.toByteArray().decodeToString()
    }

    fun hasConfiguredAccessToken(): Boolean =
        runCatching { resolveOptionalAccessToken() != null }.getOrDefault(false)

    private fun resolveOptionalAccessToken(): String? {
        val raw = runCatching { config.accessTokenProvider() }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED)
        }
        val token = raw.trim()
        if (token.isEmpty()) {
            return null
        }
        if (token.any { ch -> ch.code !in 0x21..0x7E }) {
            throw CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED)
        }
        return token
    }

    private fun resolveValidatedAccessToken(): String {
        val raw = runCatching { config.accessTokenProvider() }.getOrElse {
            throw CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED)
        }
        val token = raw.trim()
        if (token.isEmpty() || token.any { ch -> ch.code !in 0x21..0x7E }) {
            throw CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED)
        }
        return token
    }

    private fun buildEndpointUrl(vararg segments: String): HttpUrl {
        val builder = baseHttpUrl.newBuilder()
        for (segment in segments) {
            builder.addPathSegment(segment)
        }
        return builder.build()
    }

    private fun validateClientOpInput(op: CloudSyncOpInput) {
        val opId = op.clientOpId
        if (
            opId.isEmpty() ||
            opId != opId.trim() ||
            opId.length > MAX_CLIENT_OP_ID_LENGTH ||
            opId.startsWith(RESERVED_REBALANCE_OP_PREFIX) ||
            containsControlChar(opId)
        ) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }
        val isEntityOnly = op.opKind in ENTITY_ONLY_OP_KINDS
        if (isEntityOnly) {
            val lecId = op.lectureId
            if (!lecId.isNullOrEmpty()) {
                validateEntityId(lecId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
            }
            if (op.actor != CloudSyncActor.USER) {
                throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
            }
        } else {
            val lecId = op.lectureId ?: throw CloudBackboneException(
                CloudErrorCode.INVALID_LECTURE_ID,
                USER_MSG_INVALID_LECTURE_ID,
            )
            validateEntityId(lecId, CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID)
        }
        validateEntityId(op.entityId, CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        if (op.opKind == CloudSyncOpKind.REBALANCE_LECTURE_KEYS) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }
        if (op.actor == CloudSyncActor.SYSTEM_REBALANCE) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }
        val baseRev = op.baseRevision
        if (baseRev != null && baseRev < 0) {
            throw CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST)
        }
    }

    private fun sanitizeModelCatalog(wire: CloudModelCatalogWire): CloudModelCatalog {
        val seenIds = HashSet<String>()
        val validModels = ArrayList<CloudServerModel>()
        for (entry in wire.models) {
            if (!entry.enabled) continue
            val id = entry.id.trim()
            val displayName = entry.displayName.trim()
            if (!MODEL_ID_REGEX.matches(id) || displayName.isEmpty() || !seenIds.add(id)) {
                continue
            }
            val normalizedTier = when (entry.tier.trim().lowercase(Locale.ROOT)) {
                "fast", "balanced", "deep" -> entry.tier.trim().lowercase(Locale.ROOT)
                else -> "fast"
            }
            val normalizedRoles = entry.roles
                .map { it.trim().lowercase(Locale.ROOT) }
                .filter { it == "fast" || it == "deep" }
                .distinct()
                .ifEmpty {
                    buildList {
                        if (entry.supportsAudio || normalizedTier == "fast" || entry.isDefaultFast) {
                            add("fast")
                        }
                        add("deep")
                    }
                }
            validModels.add(
                CloudServerModel(
                    id = id,
                    displayName = displayName,
                    provider = entry.provider.trim().lowercase(Locale.ROOT).ifEmpty { "gemini" },
                    tier = normalizedTier,
                    roles = normalizedRoles,
                    supportsAudio = entry.supportsAudio,
                    supportsNativeOgg = entry.supportsNativeOgg,
                    supportsStreaming = entry.supportsStreaming,
                    priority = entry.priority,
                    description = entry.description?.trim()?.takeIf { it.isNotEmpty() },
                    isDefaultFast = entry.isDefaultFast,
                    isDefaultDeep = entry.isDefaultDeep,
                ),
            )
        }

        val sorted = validModels.sortedWith(compareBy<CloudServerModel>({ it.priority }, { it.id }))
        val rawDefaultFast = (wire.defaultFastModel ?: wire.defaultFastModelId)?.trim().orEmpty()
        val rawDefaultDeep = (wire.defaultDeepModel ?: wire.defaultDeepModelId)?.trim().orEmpty()

        val fallbackFast = sorted.firstOrNull { it.isDefaultFast }?.id
            ?: sorted.firstOrNull { "fast" in it.roles && it.supportsAudio }?.id
            ?: sorted.firstOrNull()?.id
            ?: DEFAULT_MODEL_ID
        val fallbackDeep = sorted.firstOrNull { it.isDefaultDeep }?.id
            ?: sorted.firstOrNull { "deep" in it.roles }?.id
            ?: sorted.firstOrNull()?.id
            ?: DEFAULT_MODEL_ID

        val resolvedFast = if (
            rawDefaultFast.isNotEmpty() &&
            MODEL_ID_REGEX.matches(rawDefaultFast) &&
            (sorted.isEmpty() || rawDefaultFast in seenIds)
        ) {
            rawDefaultFast
        } else {
            fallbackFast
        }
        val resolvedDeep = if (
            rawDefaultDeep.isNotEmpty() &&
            MODEL_ID_REGEX.matches(rawDefaultDeep) &&
            (sorted.isEmpty() || rawDefaultDeep in seenIds)
        ) {
            rawDefaultDeep
        } else {
            fallbackDeep
        }

        val markedModels = sorted.map { model ->
            model.copy(
                isDefaultFast = model.id == resolvedFast,
                isDefaultDeep = model.id == resolvedDeep,
            )
        }

        return CloudModelCatalog(
            catalogVersion = wire.catalogVersion.coerceAtLeast(1),
            updatedAt = wire.updatedAt.coerceAtLeast(0L),
            defaultFastModel = resolvedFast,
            defaultDeepModel = resolvedDeep,
            models = markedModels,
            authenticated = wire.authenticated,
            serverModeAvailable = wire.serverModeAvailable,
            serverModeReason = wire.serverModeReason,
            byokAllowed = wire.byokAllowed,
        )
    }

    private fun mapHttpError(statusCode: Int, responseBody: String): CloudBackboneException {
        val serverCode = parseServerErrorCode(responseBody)
        return when (serverCode) {
            "AUTH_REQUIRED" -> CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED, statusCode)
            "USER_SUSPENDED" ->
                CloudBackboneException(CloudErrorCode.USER_SUSPENDED, USER_MSG_USER_SUSPENDED, statusCode)
            "FORBIDDEN", "ORIGIN_NOT_ALLOWED" ->
                CloudBackboneException(CloudErrorCode.FORBIDDEN, USER_MSG_FORBIDDEN, statusCode)
            "MODEL_NOT_FOUND", "MODEL_DISABLED", "MODEL_NOT_AVAILABLE", "MODEL_NOT_ALLOWED" ->
                CloudBackboneException(CloudErrorCode.MODEL_NOT_ALLOWED, USER_MSG_MODEL_NOT_ALLOWED, statusCode)
            "QUOTA_EXCEEDED" ->
                CloudBackboneException(CloudErrorCode.QUOTA_EXCEEDED, USER_MSG_QUOTA_EXCEEDED, statusCode)
            "RATE_LIMITED" ->
                CloudBackboneException(CloudErrorCode.RATE_LIMITED, USER_MSG_RATE_LIMITED, statusCode)
            "INVALID_LECTURE_ID" ->
                CloudBackboneException(CloudErrorCode.INVALID_LECTURE_ID, USER_MSG_INVALID_LECTURE_ID, statusCode)
            "INVALID_AUDIO_FORMAT" ->
                CloudBackboneException(CloudErrorCode.INVALID_AUDIO_FORMAT, USER_MSG_INVALID_AUDIO_FORMAT, statusCode)
            "AUDIO_TOO_LARGE" ->
                CloudBackboneException(CloudErrorCode.AUDIO_TOO_LARGE, USER_MSG_AUDIO_TOO_LARGE, statusCode)
            "BODY_TOO_LARGE" ->
                CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_BODY_TOO_LARGE, statusCode)
            "NOT_FOUND", "AUDIO_NOT_FOUND" ->
                CloudBackboneException(CloudErrorCode.NOT_FOUND, USER_MSG_NOT_FOUND, statusCode)
            "SYNC_ITEM_LOCKED", "USER_LOCKED" ->
                CloudBackboneException(CloudErrorCode.SYNC_ITEM_LOCKED, USER_MSG_SYNC_ITEM_LOCKED, statusCode)
            "SYNC_STALE_CHANGE", "REVISION_MISMATCH" ->
                CloudBackboneException(CloudErrorCode.SYNC_STALE_CHANGE, USER_MSG_SYNC_STALE_CHANGE, statusCode)
            "SYNTHESIS_AUDIO_UNSUPPORTED" ->
                CloudBackboneException(
                    CloudErrorCode.SYNTHESIS_AUDIO_UNSUPPORTED,
                    USER_MSG_SYNTHESIS_AUDIO_UNSUPPORTED,
                    statusCode,
                )
            "SYNTHESIS_UNAVAILABLE", "UPSTREAM_HOST_BLOCKED" ->
                CloudBackboneException(CloudErrorCode.SYNTHESIS_UNAVAILABLE, USER_MSG_SYNTHESIS_UNAVAILABLE, statusCode)
            "INVALID_REQUEST", "METHOD_NOT_ALLOWED", "SYNC_ORDER_INVALID", "AUDIO_RANGE_INVALID" ->
                CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST, statusCode)
            else -> mapStatusFallback(statusCode)
        }
    }

    private fun mapStatusFallback(statusCode: Int): CloudBackboneException = when (statusCode) {
        400 -> CloudBackboneException(CloudErrorCode.INVALID_REQUEST, USER_MSG_INVALID_REQUEST, statusCode)
        401 -> CloudBackboneException(CloudErrorCode.AUTH_REQUIRED, USER_MSG_AUTH_REQUIRED, statusCode)
        403 -> CloudBackboneException(CloudErrorCode.FORBIDDEN, USER_MSG_FORBIDDEN, statusCode)
        404 -> CloudBackboneException(CloudErrorCode.NOT_FOUND, USER_MSG_NOT_FOUND, statusCode)
        409 -> CloudBackboneException(CloudErrorCode.SYNC_STALE_CHANGE, USER_MSG_SYNC_STALE_CHANGE, statusCode)
        413 -> CloudBackboneException(CloudErrorCode.AUDIO_TOO_LARGE, USER_MSG_AUDIO_TOO_LARGE, statusCode)
        415 -> CloudBackboneException(CloudErrorCode.INVALID_AUDIO_FORMAT, USER_MSG_INVALID_AUDIO_FORMAT, statusCode)
        422 -> CloudBackboneException(
            CloudErrorCode.SYNTHESIS_AUDIO_UNSUPPORTED,
            USER_MSG_SYNTHESIS_AUDIO_UNSUPPORTED,
            statusCode,
        )
        429 -> CloudBackboneException(CloudErrorCode.RATE_LIMITED, USER_MSG_RATE_LIMITED, statusCode)
        in 500..599 -> CloudBackboneException(
            CloudErrorCode.SYNTHESIS_UNAVAILABLE,
            USER_MSG_SYNTHESIS_UNAVAILABLE,
            statusCode,
        )
        else -> CloudBackboneException(CloudErrorCode.INTERNAL_ERROR, USER_MSG_INTERNAL_ERROR, statusCode)
    }

    private fun parseServerErrorCode(bodyText: String): String? {
        if (bodyText.isBlank()) return null
        val root = runCatching { json.parseToJsonElement(bodyText) as? JsonObject }.getOrNull() ?: return null
        val errorObj = root["error"] as? JsonObject
        return (errorObj?.get("code") ?: root["code"])?.jsonPrimitive?.contentOrNull?.trim()?.uppercase(Locale.ROOT)
    }

    private fun mapThrowableToSafeException(t: Throwable): CloudBackboneException = when {
        t is SSLException || t.cause is SSLException -> CloudBackboneException(
            errorCode = CloudErrorCode.SECURE_CONNECTION_FAILED,
            userMessage = USER_MSG_SECURE_CONNECTION_FAILED,
        )
        t is SocketTimeoutException || (t is IOException && t.message?.contains("timeout", ignoreCase = true) == true) ->
            CloudBackboneException(
                errorCode = CloudErrorCode.REQUEST_SLOW,
                userMessage = USER_MSG_REQUEST_SLOW,
            )
        t is AudioUploadSizeExceededException -> CloudBackboneException(
            errorCode = CloudErrorCode.AUDIO_TOO_LARGE,
            userMessage = USER_MSG_AUDIO_TOO_LARGE,
        )
        t is AudioUploadFormatChangedException -> CloudBackboneException(
            errorCode = CloudErrorCode.INVALID_AUDIO_FORMAT,
            userMessage = USER_MSG_INVALID_AUDIO_FORMAT,
        )
        else -> CloudBackboneException(
            errorCode = CloudErrorCode.NETWORK_UNREACHABLE,
            userMessage = USER_MSG_NETWORK_UNREACHABLE,
        )
    }

    private data class HttpWireResult(
        val code: Int,
        val body: String,
    )

    private class AudioUploadSizeExceededException : IOException("Recording exceeded maximum upload size")

    private class AudioUploadFormatChangedException : IOException("Recording header invalid during upload")

    private class StreamingBoundedOggRequestBody(
        private val file: File,
        private val expectedLength: Long,
        private val maxBytes: Long,
    ) : RequestBody() {
        override fun contentType(): MediaType = OGG_MEDIA_TYPE

        override fun contentLength(): Long = expectedLength

        override fun writeTo(sink: BufferedSink) {
            val buffer = ByteArray(STREAM_BUFFER_SIZE)
            val headerProbe = ByteArray(MIN_OGG_PAGE_HEADER_BYTES)
            var headerFilled = 0
            var headerVerified = false
            var totalWritten = 0L
            FileInputStream(file).use { input ->
                while (true) {
                    val read = input.read(buffer)
                    if (read < 0) break
                    if (!headerVerified) {
                        val take = minOf(MIN_OGG_PAGE_HEADER_BYTES - headerFilled, read)
                        buffer.copyInto(headerProbe, destinationOffset = headerFilled, startIndex = 0, endIndex = take)
                        headerFilled += take
                        if (headerFilled >= MIN_OGG_PAGE_HEADER_BYTES) {
                            if (!hasValidOggMagicHeader(headerProbe, headerFilled, expectedLength)) {
                                throw AudioUploadFormatChangedException()
                            }
                            headerVerified = true
                            sink.write(headerProbe, 0, headerFilled)
                            totalWritten += headerFilled.toLong()
                            val remainder = read - take
                            if (remainder > 0) {
                                totalWritten += remainder.toLong()
                                if (totalWritten > maxBytes || totalWritten > expectedLength) {
                                    throw AudioUploadSizeExceededException()
                                }
                                sink.write(buffer, take, remainder)
                            }
                        }
                    } else {
                        totalWritten += read.toLong()
                        if (totalWritten > maxBytes || totalWritten > expectedLength) {
                            throw AudioUploadSizeExceededException()
                        }
                        sink.write(buffer, 0, read)
                    }
                }
            }
            if (!headerVerified) {
                throw AudioUploadFormatChangedException()
            }
            if (totalWritten != expectedLength) {
                throw IOException("File size changed during upload")
            }
        }
    }

    companion object {
        const val DEFAULT_MODEL_ID: String = "gemini-flash-lite-latest"
        const val MIN_OGG_PAGE_HEADER_BYTES: Int = 28
        const val MAX_PUSH_BATCH_SIZE: Int = 100
        const val DEFAULT_PULL_LIMIT: Int = 100
        const val MAX_PULL_LIMIT: Int = 500
        const val MAX_MODEL_CATALOG_RESPONSE_BYTES: Int = 256 * 1024
        private const val MAX_HEALTH_RESPONSE_BYTES: Int = 64 * 1024
        private const val MAX_URL_LENGTH: Int = 2048
        private const val MAX_CLIENT_OP_ID_LENGTH: Int = 128
        private const val MAX_SYNTHESIS_REQUEST_BYTES: Int = 8 * 1024 * 1024
        private const val MAX_HEADER_PEEK_BYTES: Int = 320
        private const val STREAM_BUFFER_SIZE: Int = 16 * 1024
        private const val RESERVED_REBALANCE_OP_PREFIX: String = "rebalance:"

        private val JSON_MEDIA_TYPE: MediaType = "application/json; charset=utf-8".toMediaType()
        private val OGG_MEDIA_TYPE: MediaType = "audio/ogg".toMediaType()
        private val ENTITY_ID_REGEX: Regex = Regex("""^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$""")
        private val MODEL_ID_REGEX: Regex = Regex("""^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$""")
        private val OGG_MAGIC: ByteArray = byteArrayOf(0x4F, 0x67, 0x67, 0x53) // "OggS"
        private val STRICT_LOOPBACK_HOSTS: Set<String> = setOf("127.0.0.1", "localhost", "::1")
        private val ENTITY_ONLY_OP_KINDS: Set<CloudSyncOpKind> = setOf(
            CloudSyncOpKind.UPSERT_COURSE,
            CloudSyncOpKind.DELETE_COURSE,
            CloudSyncOpKind.UPDATE_PREFERENCES,
        )

        // Plain-language, jargon-free, emoji-free user messages verified against contracts/lexicon/ux-rules.json
        const val USER_MSG_AUTH_REQUIRED = "Please sign in again to continue."
        const val USER_MSG_FORBIDDEN = "You do not have access to this lecture."
        const val USER_MSG_USER_SUSPENDED = "This account is currently paused. Contact support for help."
        const val USER_MSG_INVALID_REQUEST = "The request could not be processed. Please try again."
        const val USER_MSG_QUESTION_REQUIRED = "Enter a question to continue."
        const val USER_MSG_BODY_TOO_LARGE = "The request is too large to process."
        const val USER_MSG_NOT_FOUND = "The requested item was not found."
        const val USER_MSG_MODEL_NOT_ALLOWED = "Selected note mode was not found on the server."
        const val USER_MSG_QUOTA_EXCEEDED = "Usage limit reached for this note mode. Switch modes or try again later."
        const val USER_MSG_INVALID_LECTURE_ID = "This lecture identifier is not valid."
        const val USER_MSG_INVALID_AUDIO_FORMAT = "This recording file could not be read. Please record again."
        const val USER_MSG_AUDIO_TOO_LARGE = "This recording is too large to upload."
        const val USER_MSG_SYNC_ITEM_LOCKED = "This note was edited by you and was kept unchanged."
        const val USER_MSG_SYNC_STALE_CHANGE = "A newer version of this note is already saved. Please refresh and try again."
        const val USER_MSG_SYNTHESIS_UNAVAILABLE = "The note service is temporarily unavailable. Please try again shortly."
        const val USER_MSG_SYNTHESIS_AUDIO_UNSUPPORTED = "This note service requires a different recording format."
        const val USER_MSG_RATE_LIMITED = "The note service is busy right now. Please try again shortly."
        const val USER_MSG_RESPONSE_TOO_LARGE = "The reply from the note service was too large."
        const val USER_MSG_NETWORK_UNREACHABLE = "Could not reach the note service. Check your internet connection."
        const val USER_MSG_REQUEST_SLOW = "The note service took too long to respond. Please try again."
        const val USER_MSG_SECURE_CONNECTION_REQUIRED = "A secure connection is required for the note service."
        const val USER_MSG_SECURE_CONNECTION_FAILED = "Could not establish a secure connection to the note service."
        const val USER_MSG_INTERNAL_ERROR = "Something went wrong. Please try again shortly."

        private val SECRET_REDACTION_PATTERNS: List<Regex> = listOf(
            Regex("""(?i)authorization\s*:\s*[^\r\n,;]+"""),
            Regex("""(?i)bearer\s+[A-Za-z0-9._~+/=-]+"""),
            Regex("""(?i)(?:x-goog-api-key|cf-access-client-secret|api[_-]?key)\s*[:=]\s*[^\s,;]+"""),
            Regex("""\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"""),
            Regex("""\bsk-[A-Za-z0-9_-]{8,}\b"""),
        )

        fun validateAndNormalizeBaseUrl(
            rawUrl: String,
            allowInsecureLoopback: Boolean,
        ): HttpUrl {
            val trimmed = rawUrl.trim()
            if (
                trimmed.isEmpty() ||
                trimmed.length > MAX_URL_LENGTH ||
                trimmed.contains('\\') ||
                containsControlChar(trimmed)
            ) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_ENDPOINT,
                    USER_MSG_SECURE_CONNECTION_REQUIRED,
                )
            }

            val parsed = trimmed.toHttpUrlOrNull()
                ?: throw CloudBackboneException(
                    CloudErrorCode.INVALID_ENDPOINT,
                    USER_MSG_SECURE_CONNECTION_REQUIRED,
                )

            if (
                parsed.username.isNotEmpty() ||
                parsed.password.isNotEmpty() ||
                parsed.query != null ||
                parsed.fragment != null
            ) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_ENDPOINT,
                    USER_MSG_SECURE_CONNECTION_REQUIRED,
                )
            }

            val scheme = parsed.scheme.lowercase(Locale.ROOT)
            val host = parsed.host.lowercase(Locale.ROOT)
            val schemeAllowed = when (scheme) {
                "https" -> host.isNotEmpty()
                "http" -> allowInsecureLoopback && isStrictlyLoopbackHost(host)
                else -> false
            }
            if (!schemeAllowed) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_ENDPOINT,
                    USER_MSG_SECURE_CONNECTION_REQUIRED,
                )
            }

            val nonEmptySegments = parsed.pathSegments.filter { it.isNotEmpty() }
            val normalizedSegments = if (nonEmptySegments.lastOrNull() == "v1") {
                nonEmptySegments.dropLast(1)
            } else {
                nonEmptySegments
            }

            val normalizedBuilder = HttpUrl.Builder()
                .scheme(scheme)
                .host(host)
                .port(parsed.port)
            for (seg in normalizedSegments) {
                normalizedBuilder.addPathSegment(seg)
            }
            return normalizedBuilder.build()
        }

        fun isStrictlyLoopbackHost(rawHost: String): Boolean {
            val normalized = rawHost.trim().lowercase(Locale.ROOT).removePrefix("[").removeSuffix("]")
            return normalized in STRICT_LOOPBACK_HOSTS
        }

        fun validateOggFileBeforeUpload(
            oggFile: File,
            maxBytes: Long = CloudBackboneConfig.DEFAULT_MAX_AUDIO_UPLOAD_BYTES,
        ): Long {
            if (!oggFile.exists() || !oggFile.isFile || !oggFile.canRead()) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_AUDIO_FORMAT,
                    USER_MSG_INVALID_AUDIO_FORMAT,
                )
            }
            val fileLength = oggFile.length()
            if (fileLength > maxBytes) {
                throw CloudBackboneException(
                    CloudErrorCode.AUDIO_TOO_LARGE,
                    USER_MSG_AUDIO_TOO_LARGE,
                )
            }
            if (fileLength < MIN_OGG_PAGE_HEADER_BYTES.toLong()) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_AUDIO_FORMAT,
                    USER_MSG_INVALID_AUDIO_FORMAT,
                )
            }

            val peekLength = minOf(fileLength, MAX_HEADER_PEEK_BYTES.toLong()).toInt()
            val headerBytes = ByteArray(peekLength)
            val bytesRead = runCatching {
                FileInputStream(oggFile).use { input ->
                    var offset = 0
                    while (offset < peekLength) {
                        val read = input.read(headerBytes, offset, peekLength - offset)
                        if (read < 0) break
                        offset += read
                    }
                    offset
                }
            }.getOrElse {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_AUDIO_FORMAT,
                    USER_MSG_INVALID_AUDIO_FORMAT,
                )
            }

            if (!hasValidOggMagicHeader(headerBytes, bytesRead, fileLength)) {
                throw CloudBackboneException(
                    CloudErrorCode.INVALID_AUDIO_FORMAT,
                    USER_MSG_INVALID_AUDIO_FORMAT,
                )
            }
            return fileLength
        }

        fun hasValidOggMagicHeader(
            headerBytes: ByteArray,
            validLength: Int = headerBytes.size,
            totalFileBytes: Long = validLength.toLong(),
        ): Boolean {
            if (validLength < MIN_OGG_PAGE_HEADER_BYTES || totalFileBytes < MIN_OGG_PAGE_HEADER_BYTES.toLong()) {
                return false
            }
            for (i in OGG_MAGIC.indices) {
                if (headerBytes[i] != OGG_MAGIC[i]) {
                    return false
                }
            }
            // RFC 3533 §6: stream_structure_version MUST be 0
            if (headerBytes[4] != 0x00.toByte()) {
                return false
            }
            val pageSegments = headerBytes[26].toInt() and 0xFF
            val payloadOffset = 27 + pageSegments
            return totalFileBytes >= payloadOffset.toLong()
        }

        fun redactSecrets(raw: String, activeToken: String? = null): String {
            var sanitized = raw
            val trimmedToken = activeToken?.trim().orEmpty()
            if (trimmedToken.isNotEmpty()) {
                sanitized = sanitized.replace(trimmedToken, "[redacted]")
            }
            for (pattern in SECRET_REDACTION_PATTERNS) {
                sanitized = pattern.replace(sanitized, "[redacted]")
            }
            return sanitized
        }

        private fun validateEntityId(
            rawId: String,
            errorCode: CloudErrorCode,
            userMessage: String,
        ): String {
            if (
                rawId.isEmpty() ||
                rawId.length > 128 ||
                rawId.contains("..") ||
                rawId.contains('/') ||
                rawId.contains('\\') ||
                rawId.contains('%') ||
                !ENTITY_ID_REGEX.matches(rawId)
            ) {
                throw CloudBackboneException(errorCode, userMessage)
            }
            return rawId
        }

        private fun containsControlChar(value: String): Boolean =
            value.any { ch -> ch.code < 0x20 || ch.code == 0x7F }
    }
}
