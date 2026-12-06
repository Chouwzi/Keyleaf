package com.voicenote.core.model

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class AppTheme {
    @SerialName("light")
    LIGHT,

    @SerialName("dark")
    DARK,
}

@Serializable
enum class ThinkingEffortMode {
    @SerialName("model-default") MODEL_DEFAULT,
    @SerialName("low") LOW,
    @SerialName("medium") MEDIUM,
    @SerialName("high") HIGH,
    @SerialName("custom") CUSTOM,
}

@Serializable
data class AppSettings(
    val baseUrl: String = DEFAULT_BASE_URL,
    val apiKey: String = DEFAULT_API_KEY,
    val liveModel: String = DEFAULT_LIVE_MODEL,
    val consolidatorModel: String = DEFAULT_CONSOLIDATOR_MODEL,
    val cfAccessClientId: String = "",
    val cfAccessClientSecret: String = "",
    val theme: AppTheme = AppTheme.LIGHT,
    val thinkingEffortMode: ThinkingEffortMode = ThinkingEffortMode.MODEL_DEFAULT,
    val customThinkingEffort: String = "",
) {
    override fun toString(): String {
        val maskedApiKey = if (apiKey.isBlank()) "" else "***"
        val maskedCfSecret = if (cfAccessClientSecret.isBlank()) "" else "***"
        return "AppSettings(baseUrl=$baseUrl, apiKey=$maskedApiKey, liveModel=$liveModel, " +
            "consolidatorModel=$consolidatorModel, cfAccessClientId=$cfAccessClientId, " +
            "cfAccessClientSecret=$maskedCfSecret, theme=$theme, " +
            "thinkingEffortMode=$thinkingEffortMode, customThinkingEffort=$customThinkingEffort)"
    }

    companion object {
        const val DEFAULT_BASE_URL = "http://127.0.0.1:8045/v1"
        const val DEFAULT_API_KEY = "sk-test"
        const val DEFAULT_LIVE_MODEL = "gemini-4-hydrogen-low"
        const val DEFAULT_CONSOLIDATOR_MODEL = "gemini-4-hydrogen-medium"
    }
}

@Serializable
data class EndpointHealth(
    val ok: Boolean,
    val latencyMs: Long,
    val model: String,
    val error: String? = null,
)

@Serializable
data class AiRawResponse(
    val rawContent: String,
    val model: String,
    val latencyMs: Long,
    val promptTokens: Int? = null,
    val completionTokens: Int? = null,
    val reasoningTokens: Int? = null,
)
