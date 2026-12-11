package com.keyleaf.aipipeline

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.port.AiCompletionPort
import kotlinx.coroutines.CancellationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.Base64

/**
 * Clean `AiCompletionPort` router keeping `OkHttpAiAdapter` isolated for Free Personal Service (BYOK)
 * while routing Keyleaf Server hosted mode to `CloudBackboneClient` using native RFC 7845 `OggS`
 * bytes directly (zero transcode) and self-healing once on disabled/retired server models.
 */
class RoutingAiCompletionAdapter(
    private val isHostedMode: () -> Boolean,
    private val hostedClient: CloudBackboneClient?,
    private val byokAdapter: AiCompletionPort,
    private val clock: PipelineClock = SystemPipelineClock,
    private val lectureIdProvider: () -> String = { DEFAULT_HOSTED_LECTURE_ID },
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
        if (!isHostedMode()) {
            return byokAdapter.completeAudioChunk(settings, systemPrompt, userContext, audioOggBytes)
        }
        val client = hostedClient
            ?: throw AiAdapterException(CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE)

        val startNs = clock.nanoTime()
        val requestedModel = settings.liveModel.trim().ifBlank { null }
        val audioOggBase64 = Base64.getEncoder().encodeToString(audioOggBytes)
        val lectureId = resolveSafeLectureId()

        val response = runHostedWithModelSelfHeal(
            client = client,
            action = HostedSynthesisAction.CHUNK_SYNTHESIS,
            lectureId = lectureId,
            slot = ModelSlot.FAST,
            initialRequest = HostedAssistantRequest(
                model = requestedModel,
                audioOggBase64 = audioOggBase64,
                transcriptHint = userContext.takeIf { it.isNotBlank() },
                existingBlocks = extractContextBlocks(userContext),
            ),
        )

        return toAiRawResponse(
            response = response,
            fallbackModel = requestedModel ?: CloudBackboneClient.DEFAULT_MODEL_ID,
            latencyMs = elapsedMs(startNs),
        )
    }

    override suspend fun consolidateDrafts(
        settings: AppSettings,
        systemPrompt: String,
        draftsJson: String,
    ): AiRawResponse {
        if (!isHostedMode()) {
            return byokAdapter.consolidateDrafts(settings, systemPrompt, draftsJson)
        }
        val client = hostedClient
            ?: throw AiAdapterException(CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE)

        val startNs = clock.nanoTime()
        val requestedModel = settings.consolidatorModel.trim().ifBlank { null }
        val lectureId = resolveSafeLectureId()

        val response = runHostedWithModelSelfHeal(
            client = client,
            action = HostedSynthesisAction.POLISH,
            lectureId = lectureId,
            slot = ModelSlot.DEEP,
            initialRequest = HostedAssistantRequest(
                model = requestedModel,
                transcriptHint = extractTranscriptHintFromDraftsJson(draftsJson),
                existingBlocks = extractContextBlocks(draftsJson),
            ),
        )

        return toAiRawResponse(
            response = response,
            fallbackModel = requestedModel ?: CloudBackboneClient.DEFAULT_MODEL_ID,
            latencyMs = elapsedMs(startNs),
        )
    }

    override suspend fun testConnection(settings: AppSettings): EndpointHealth {
        if (!isHostedMode()) {
            return byokAdapter.testConnection(settings)
        }
        val startNs = clock.nanoTime()
        val requestedModel = settings.liveModel.trim().ifBlank { CloudBackboneClient.DEFAULT_MODEL_ID }
        val client = hostedClient ?: return EndpointHealth(
            ok = false,
            latencyMs = elapsedMs(startNs),
            model = requestedModel,
            error = CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE,
        )

        return try {
            val health = client.checkHealth()
            val catalog = client.listServerModels()
            val targetModel = settings.liveModel.trim().ifBlank { catalog.defaultFastModel }
            val totalLatencyMs = maxOf(elapsedMs(startNs), health.latencyMs)

            if (!health.ok) {
                return EndpointHealth(
                    ok = false,
                    latencyMs = totalLatencyMs,
                    model = targetModel,
                    error = CloudBackboneClient.USER_MSG_SYNTHESIS_UNAVAILABLE,
                )
            }
            if (catalog.models.isNotEmpty() && catalog.models.none { it.id == targetModel }) {
                return EndpointHealth(
                    ok = false,
                    latencyMs = totalLatencyMs,
                    model = targetModel,
                    error = CloudBackboneClient.USER_MSG_MODEL_NOT_ALLOWED,
                )
            }
            EndpointHealth(
                ok = true,
                latencyMs = totalLatencyMs,
                model = targetModel,
                error = null,
            )
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: CloudBackboneException) {
            EndpointHealth(
                ok = false,
                latencyMs = elapsedMs(startNs),
                model = requestedModel,
                error = e.userMessage,
            )
        }
    }

    private suspend fun runHostedWithModelSelfHeal(
        client: CloudBackboneClient,
        action: HostedSynthesisAction,
        lectureId: String,
        slot: ModelSlot,
        initialRequest: HostedAssistantRequest,
    ): HostedSynthesisResponse {
        return try {
            client.runHostedAssistant(action, lectureId, initialRequest)
        } catch (ce: CancellationException) {
            throw ce
        } catch (e: CloudBackboneException) {
            if (e.errorCode == CloudErrorCode.MODEL_NOT_ALLOWED) {
                try {
                    val catalog = client.listServerModels()
                    val defaultModel = when (slot) {
                        ModelSlot.FAST -> catalog.defaultFastModel
                        ModelSlot.DEEP -> catalog.defaultDeepModel
                    }
                    if (defaultModel.isNotBlank() && defaultModel != initialRequest.model) {
                        return client.runHostedAssistant(
                            action,
                            lectureId,
                            initialRequest.copy(model = defaultModel),
                        )
                    }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (retryErr: CloudBackboneException) {
                    throw AiAdapterException(
                        userMessage = retryErr.userMessage,
                        statusCode = retryErr.httpStatus,
                        cause = retryErr,
                    )
                }
            }
            throw AiAdapterException(
                userMessage = e.userMessage,
                statusCode = e.httpStatus,
                cause = e,
            )
        }
    }

    private fun toAiRawResponse(
        response: HostedSynthesisResponse,
        fallbackModel: String,
        latencyMs: Long,
    ): AiRawResponse {
        val opsJson = buildJsonArray {
            for (mutation in response.mutations) {
                convertMutationToAiOpJson(mutation)?.let { add(it) }
            }
        }
        val noLectureContent = response.verbatimTranscript.isBlank() && opsJson.isEmpty()
        val rawContent = buildJsonObject {
            put("verbatim_heard", JsonPrimitive(response.verbatimTranscript))
            put("no_lecture_content", JsonPrimitive(noLectureContent))
            put("ops", opsJson)
        }.toString()

        return AiRawResponse(
            rawContent = rawContent,
            model = response.model.ifBlank { fallbackModel },
            latencyMs = latencyMs.coerceAtLeast(0L),
        )
    }

    private fun convertMutationToAiOpJson(mutation: JsonObject): JsonObject? {
        return when (mutation["type"]?.jsonPrimitive?.contentOrNull) {
            "insert" -> {
                val block = mutation["block"] as? JsonObject ?: return null
                val afterBlockId = mutation["afterBlockId"]?.jsonPrimitive?.contentOrNull
                buildJsonObject {
                    put("op", JsonPrimitive(if (afterBlockId.isNullOrBlank()) "append_block" else "insert_after"))
                    if (!afterBlockId.isNullOrBlank()) {
                        put("after_id", JsonPrimitive(afterBlockId))
                    }
                    copyBlockFields(block, this)
                }
            }

            "update" -> {
                val block = mutation["block"] as? JsonObject ?: return null
                val blockId = block["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    ?: return null
                buildJsonObject {
                    put("op", JsonPrimitive("update_block"))
                    put("target_id", JsonPrimitive(blockId))
                    copyBlockFields(block, this)
                }
            }

            "retract" -> {
                val blockId = mutation["blockId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                    ?: return null
                buildJsonObject {
                    put("op", JsonPrimitive("retract_block"))
                    put("target_id", JsonPrimitive(blockId))
                    mutation["reason"]?.jsonPrimitive?.contentOrNull?.let {
                        put("reason", JsonPrimitive(it))
                    }
                }
            }

            "replace" -> {
                val retractedId = mutation["retractedBlockId"]?.jsonPrimitive?.contentOrNull
                    ?.takeIf { it.isNotBlank() } ?: return null
                val replacement = mutation["replacement"] as? JsonObject ?: return null
                buildJsonObject {
                    put("op", JsonPrimitive("retract_block"))
                    put("target_id", JsonPrimitive(retractedId))
                    mutation["reason"]?.jsonPrimitive?.contentOrNull?.let {
                        put("reason", JsonPrimitive(it))
                    }
                    put(
                        "replacement",
                        buildJsonObject {
                            copyBlockFields(replacement, this)
                        },
                    )
                }
            }

            else -> null
        }
    }

    private fun copyBlockFields(
        block: JsonObject,
        builder: kotlinx.serialization.json.JsonObjectBuilder,
    ) {
        block["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let {
            builder.put("temp_id", JsonPrimitive(it))
        }
        block["type"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let {
            builder.put("type", JsonPrimitive(it))
        }
        block["contentMd"]?.jsonPrimitive?.contentOrNull?.let {
            builder.put("content_md", JsonPrimitive(it))
        }
        block["codeLang"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let {
            builder.put("code_lang", JsonPrimitive(it))
        }
        block["calloutKind"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }?.let {
            builder.put("callout_kind", JsonPrimitive(it))
        }
        block["audioStartMs"]?.jsonPrimitive?.longOrNull?.let {
            builder.put("audio_start_ms", JsonPrimitive(it))
        }
        block["audioEndMs"]?.jsonPrimitive?.longOrNull?.let {
            builder.put("audio_end_ms", JsonPrimitive(it))
        }
        block["status"]?.jsonPrimitive?.contentOrNull?.takeIf { it == "draft" || it == "stable" }?.let {
            builder.put("target_status", JsonPrimitive(it))
        }
    }

    private fun extractContextBlocks(rawText: String): List<HostedSynthesisContextBlock> {
        val root = runCatching { json.parseToJsonElement(rawText) as? JsonObject }.getOrNull()
            ?: return emptyList()
        val array = (root["draft_blocks"] as? JsonArray)
            ?: (root["existing_blocks"] as? JsonArray)
            ?: (root["blocks"] as? JsonArray)
            ?: return emptyList()
        return array.mapIndexedNotNull { idx, element ->
            val obj = element as? JsonObject ?: return@mapIndexedNotNull null
            val id = obj["id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: return@mapIndexedNotNull null
            val contentMd = (obj["content_md"] ?: obj["contentMd"])?.jsonPrimitive?.contentOrNull
                ?: return@mapIndexedNotNull null
            HostedSynthesisContextBlock(
                id = id,
                sortKey = (obj["sort_key"] ?: obj["sortKey"])?.jsonPrimitive?.contentOrNull
                    ?.takeIf { it.isNotBlank() } ?: "a$idx",
                type = obj["type"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: "paragraph",
                contentMd = contentMd,
                status = obj["status"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: "draft",
                codeLang = (obj["code_lang"] ?: obj["codeLang"])?.jsonPrimitive?.contentOrNull,
                calloutKind = (obj["callout_kind"] ?: obj["calloutKind"])?.jsonPrimitive?.contentOrNull,
                audioStartMs = (obj["audio_start_ms"] ?: obj["audioStartMs"])?.jsonPrimitive?.longOrNull,
                audioEndMs = (obj["audio_end_ms"] ?: obj["audioEndMs"])?.jsonPrimitive?.longOrNull,
                revision = obj["revision"]?.jsonPrimitive?.intOrNull,
            )
        }
    }

    private fun extractTranscriptHintFromDraftsJson(draftsJson: String): String? {
        val root = runCatching { json.parseToJsonElement(draftsJson) as? JsonObject }.getOrNull()
            ?: return draftsJson.takeIf { it.isNotBlank() }
        val window = root["transcript_window"] as? JsonArray ?: return null
        val lines = window.mapNotNull { el ->
            (el as? JsonObject)?.get("verbatim_heard")?.jsonPrimitive?.contentOrNull?.trim()
                ?.takeIf { it.isNotEmpty() }
        }
        return lines.joinToString("\n").takeIf { it.isNotBlank() }
    }

    private fun resolveSafeLectureId(): String {
        val candidate = lectureIdProvider().trim()
        return if (SAFE_LECTURE_ID_REGEX.matches(candidate)) {
            candidate
        } else {
            DEFAULT_HOSTED_LECTURE_ID
        }
    }

    private fun elapsedMs(startNs: Long): Long =
        ((clock.nanoTime() - startNs) / 1_000_000L).coerceAtLeast(0L)

    private enum class ModelSlot {
        FAST,
        DEEP,
    }

    companion object {
        const val DEFAULT_HOSTED_LECTURE_ID: String = "lec_hosted_active"
        private val SAFE_LECTURE_ID_REGEX: Regex = Regex("""^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$""")
    }
}
