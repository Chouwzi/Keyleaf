package com.keyleaf.core.model

import kotlinx.serialization.EncodeDefault
import kotlinx.serialization.ExperimentalSerializationApi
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
enum class VaultStatus {
    @SerialName("ok")
    OK,

    @SerialName("corrupted")
    CORRUPTED,
}

@OptIn(ExperimentalSerializationApi::class)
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
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val hasApiKey: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val hasCfAccess: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val vaultStatus: VaultStatus? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val clearApiKey: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val clearCfAccessSecret: Boolean? = null,
    @EncodeDefault(EncodeDefault.Mode.NEVER)
    val preferences: StudioPreferences = StudioPreferences(),
) {
    /**
     * Returns a wire-safe copy for HydrateState with zero raw secrets and explicit vault flags.
     */
    fun redactedForWeb(): AppSettings {
        val effectiveStatus = vaultStatus ?: VaultStatus.OK
        val corrupted = effectiveStatus == VaultStatus.CORRUPTED
        return copy(
            apiKey = "",
            cfAccessClientSecret = "",
            hasApiKey = !corrupted && apiKey.isNotBlank(),
            hasCfAccess = !corrupted && cfAccessClientSecret.isNotBlank(),
            vaultStatus = effectiveStatus,
            clearApiKey = null,
            clearCfAccessSecret = null,
        )
    }

    /**
     * Merges an incoming settings update from WebView against vaulted credentials:
     * - Non-blank incoming secret overwrites stored secret.
     * - Blank incoming secret with explicit clear flag clears stored secret.
     * - Blank incoming secret without clear flag preserves stored secret (unless vault is corrupted).
     */
    fun mergeIncoming(incoming: AppSettings): AppSettings {
        val currentCorrupted = vaultStatus == VaultStatus.CORRUPTED
        val nextApiKey = when {
            incoming.apiKey.isNotBlank() -> incoming.apiKey
            incoming.clearApiKey == true -> ""
            currentCorrupted -> ""
            else -> apiKey
        }
        val nextCfSecret = when {
            incoming.cfAccessClientSecret.isNotBlank() -> incoming.cfAccessClientSecret
            incoming.clearCfAccessSecret == true -> ""
            currentCorrupted -> ""
            else -> cfAccessClientSecret
        }
        val explicitlyModifiedSecret =
            incoming.apiKey.isNotBlank() ||
                incoming.cfAccessClientSecret.isNotBlank() ||
                incoming.clearApiKey == true ||
                incoming.clearCfAccessSecret == true
        val nextVaultStatus = if (currentCorrupted && !explicitlyModifiedSecret) {
            VaultStatus.CORRUPTED
        } else {
            VaultStatus.OK
        }
        return AppSettings(
            baseUrl = incoming.baseUrl,
            apiKey = nextApiKey,
            liveModel = incoming.liveModel,
            consolidatorModel = incoming.consolidatorModel,
            cfAccessClientId = incoming.cfAccessClientId,
            cfAccessClientSecret = nextCfSecret,
            theme = incoming.theme,
            thinkingEffortMode = incoming.thinkingEffortMode,
            customThinkingEffort = incoming.customThinkingEffort,
            hasApiKey = nextVaultStatus != VaultStatus.CORRUPTED && nextApiKey.isNotBlank(),
            hasCfAccess = nextVaultStatus != VaultStatus.CORRUPTED && nextCfSecret.isNotBlank(),
            vaultStatus = nextVaultStatus,
            clearApiKey = null,
            clearCfAccessSecret = null,
            preferences = preferences,
        )
    }

    fun toVaultProjection(capabilities: HostCapabilities = HostCapabilities()): VaultProjection {
        val effectiveStatus = vaultStatus ?: VaultStatus.OK
        val corrupted = effectiveStatus == VaultStatus.CORRUPTED
        return VaultProjection(
            theme = theme,
            endpoint = EndpointConfig(
                baseUrl = baseUrl,
                liveModel = liveModel,
                consolidatorModel = consolidatorModel,
                cfAccessClientId = cfAccessClientId,
                thinkingEffortMode = thinkingEffortMode,
                customThinkingEffort = customThinkingEffort,
            ),
            hasApiKey = !corrupted && apiKey.isNotBlank(),
            hasCfAccess = !corrupted && cfAccessClientSecret.isNotBlank(),
            vaultStatus = effectiveStatus,
            preferences = preferences,
            capabilities = capabilities,
        )
    }

    fun mergeEndpointUpdate(
        config: EndpointConfigPatch?,
        writeOnlySecrets: WriteOnlySecrets?,
    ): AppSettings {
        val currentCorrupted = vaultStatus == VaultStatus.CORRUPTED
        val apiUpdate = writeOnlySecrets?.apiKey ?: SecretUpdate.Preserve
        val cfUpdate = writeOnlySecrets?.cfAccessClientSecret ?: SecretUpdate.Preserve

        val nextApiKey = when (apiUpdate) {
            is SecretUpdate.Overwrite -> apiUpdate.value
            SecretUpdate.Clear -> ""
            SecretUpdate.Preserve -> if (currentCorrupted) "" else apiKey
        }
        val nextCfSecret = when (cfUpdate) {
            is SecretUpdate.Overwrite -> cfUpdate.value
            SecretUpdate.Clear -> ""
            SecretUpdate.Preserve -> if (currentCorrupted) "" else cfAccessClientSecret
        }
        val modifiedSecrets = apiUpdate != SecretUpdate.Preserve || cfUpdate != SecretUpdate.Preserve
        val nextVaultStatus = if (currentCorrupted && !modifiedSecrets) {
            VaultStatus.CORRUPTED
        } else {
            VaultStatus.OK
        }
        return AppSettings(
            baseUrl = config?.baseUrl ?: baseUrl,
            apiKey = nextApiKey,
            liveModel = config?.liveModel ?: liveModel,
            consolidatorModel = config?.consolidatorModel ?: consolidatorModel,
            cfAccessClientId = config?.cfAccessClientId ?: cfAccessClientId,
            thinkingEffortMode = config?.thinkingEffortMode ?: thinkingEffortMode,
            customThinkingEffort = config?.customThinkingEffort ?: customThinkingEffort,
            cfAccessClientSecret = nextCfSecret,
            theme = theme,
            hasApiKey = nextVaultStatus != VaultStatus.CORRUPTED && nextApiKey.isNotBlank(),
            hasCfAccess = nextVaultStatus != VaultStatus.CORRUPTED && nextCfSecret.isNotBlank(),
            vaultStatus = nextVaultStatus,
            clearApiKey = if (apiUpdate == SecretUpdate.Clear) true else null,
            clearCfAccessSecret = if (cfUpdate == SecretUpdate.Clear) true else null,
            preferences = preferences,
        )
    }

    override fun toString(): String {
        val maskedApiKey = if (apiKey.isBlank()) "" else "***"
        val maskedCfSecret = if (cfAccessClientSecret.isBlank()) "" else "***"
        return "AppSettings(baseUrl=$baseUrl, apiKey=$maskedApiKey, liveModel=$liveModel, " +
            "consolidatorModel=$consolidatorModel, cfAccessClientId=$cfAccessClientId, " +
            "cfAccessClientSecret=$maskedCfSecret, theme=$theme, hasApiKey=$hasApiKey, " +
            "hasCfAccess=$hasCfAccess, vaultStatus=$vaultStatus, " +
            "thinkingEffortMode=$thinkingEffortMode, customThinkingEffort=$customThinkingEffort)"
    }

    companion object {
        const val DEFAULT_BASE_URL = "http://127.0.0.1:8045/v1"
        const val DEFAULT_API_KEY = "sk-test"
        const val DEFAULT_LIVE_MODEL = "gemini-flash-lite-latest"
        const val DEFAULT_CONSOLIDATOR_MODEL = "gemini-flash-lite-latest"

        fun default(isDebugBuild: Boolean = true): AppSettings = if (isDebugBuild) {
            AppSettings(
                baseUrl = DEFAULT_BASE_URL,
                apiKey = DEFAULT_API_KEY,
            )
        } else {
            AppSettings(
                baseUrl = "",
                apiKey = "",
            )
        }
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
