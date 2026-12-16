package com.keyleaf.app.bridge

import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.EndpointHealth
import com.keyleaf.core.model.HostCapabilities
import com.keyleaf.core.model.HostDomain
import com.keyleaf.core.model.HostErrorCode
import com.keyleaf.core.model.HostIntentOp
import com.keyleaf.core.model.HostLinkCodec
import com.keyleaf.core.model.IntentReplyFrame
import com.keyleaf.core.model.IntentRequestFrame
import com.keyleaf.core.model.SecretUpdate
import com.keyleaf.core.model.StatePatchFrame
import com.keyleaf.core.model.StatePatchKind
import com.keyleaf.core.model.StudioPreferencesPatch
import com.keyleaf.core.model.VaultProjection
import com.keyleaf.core.model.VaultResetPayload
import com.keyleaf.core.model.VaultSetThemePayload
import com.keyleaf.core.model.VaultStatus
import com.keyleaf.core.model.VaultTestEndpointPayload
import com.keyleaf.core.model.VaultUpdateEndpointPayload
import com.keyleaf.core.port.AiCompletionPort
import com.keyleaf.core.port.SettingsRepository
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement

internal class VaultHostHandler(
    private val settingsRepository: SettingsRepository,
    private val aiPort: AiCompletionPort,
    private val sessionStateStore: SessionStateStore,
    private val platformActions: PlatformActions,
    private val emitter: HostBridgeEmitter,
    private val ioDispatcher: CoroutineDispatcher,
) {
    private val json = HostLinkCodec.strictJson

    suspend fun buildProjection(): VaultProjection {
        val stored = withContext(ioDispatcher) { settingsRepository.getSettings() }
        return stored.toVaultProjection(ANDROID_CAPABILITIES)
    }

    suspend fun emitVaultReset(settingsOverride: AppSettings? = null): VaultProjection {
        val projection = (settingsOverride ?: withContext(ioDispatcher) { settingsRepository.getSettings() })
            .toVaultProjection(ANDROID_CAPABILITIES)
        emitter.emitStatePatch(
            StatePatchFrame(
                kind = StatePatchKind.RESET,
                generation = emitter.nextGeneration(HostDomain.VAULT),
                domain = HostDomain.VAULT,
                patch = HostLinkCodec.encodeObject(projection),
            ),
        )
        return projection
    }

    suspend fun handle(request: IntentRequestFrame) {
        when (request.op) {
            HostIntentOp.VAULT_SET_THEME -> handleSetTheme(request)
            HostIntentOp.VAULT_UPDATE_PREFERENCES -> handleUpdatePreferences(request)
            HostIntentOp.VAULT_UPDATE_ENDPOINT -> handleUpdateEndpoint(request)
            HostIntentOp.VAULT_TEST_ENDPOINT -> handleTestEndpoint(request)
            HostIntentOp.VAULT_RESET -> handleReset(request)
            else -> emitter.emitReply(
                IntentReplyFrame.failure(
                    request.intentId,
                    HostErrorCode.VALIDATION_ERROR,
                    "Unsupported settings action.",
                ),
            )
        }
    }

    private suspend fun handleSetTheme(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<VaultSetThemePayload>(request.payload)
        val saved = withContext(ioDispatcher) {
            val current = settingsRepository.getSettings()
            settingsRepository.saveSettings(current.copy(theme = payload.theme))
            settingsRepository.getSettings()
        }
        sessionStateStore.lastTheme = payload.theme
        platformActions.onThemeChanged(payload.theme)
        emitVaultReset(saved)
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleUpdatePreferences(request: IntentRequestFrame) {
        val patch = json.decodeFromJsonElement<StudioPreferencesPatch>(request.payload)
        val saved = withContext(ioDispatcher) {
            val current = settingsRepository.getSettings()
            val nextPrefs = current.preferences.applyPatch(patch)
            settingsRepository.saveSettings(current.copy(preferences = nextPrefs))
            settingsRepository.getSettings()
        }
        emitVaultReset(saved)
        emitter.emitReply(IntentReplyFrame.success(request.intentId))
    }

    private suspend fun handleUpdateEndpoint(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<VaultUpdateEndpointPayload>(request.payload)
        val secrets = payload.writeOnlySecrets
        val attemptedSecretEdit = secrets != null && (
            secrets.apiKey != SecretUpdate.Preserve ||
                secrets.cfAccessClientSecret != SecretUpdate.Preserve
            )
        val saved = withContext(ioDispatcher) {
            val current = settingsRepository.getSettings()
            val merged = current.mergeEndpointUpdate(payload.config, secrets)
            val isFullCorruptedClear =
                current.vaultStatus == VaultStatus.CORRUPTED &&
                    secrets?.apiKey == SecretUpdate.Clear &&
                    secrets.cfAccessClientSecret == SecretUpdate.Clear
            if (isFullCorruptedClear) {
                settingsRepository.resetVault()
            }
            settingsRepository.saveSettings(merged)
            settingsRepository.getSettings()
        }
        emitVaultReset(saved)
        if (attemptedSecretEdit && saved.vaultStatus == VaultStatus.CORRUPTED) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.VAULT_CORRUPTED,
                    userMessage = VAULT_CORRUPTED_MESSAGE,
                ),
            )
        } else {
            emitter.emitReply(IntentReplyFrame.success(request.intentId))
        }
    }

    private suspend fun handleTestEndpoint(request: IntentRequestFrame) {
        val payload = json.decodeFromJsonElement<VaultTestEndpointPayload>(request.payload)
        val storedSettings = withContext(ioDispatcher) { settingsRepository.getSettings() }
        val targetSettings = if (payload.config != null || payload.writeOnlySecrets != null) {
            storedSettings.mergeEndpointUpdate(payload.config, payload.writeOnlySecrets)
        } else {
            storedSettings
        }

        val rawHealth = withContext(ioDispatcher) {
            runCatching { aiPort.testConnection(targetSettings) }.getOrElse {
                EndpointHealth(
                    ok = false,
                    latencyMs = 0L,
                    model = targetSettings.liveModel,
                    error = CONNECTION_FALLBACK_TEXT,
                )
            }
        }
        val cleanHealth = if (rawHealth.ok) {
            rawHealth.copy(error = null)
        } else {
            rawHealth.copy(error = sanitizeConnectionFailure(rawHealth.error))
        }
        emitter.emitReply(
            IntentReplyFrame.success(
                intentId = request.intentId,
                data = HostLinkCodec.encodeObject(cleanHealth),
            ),
        )
    }

    private suspend fun handleReset(request: IntentRequestFrame) {
        json.decodeFromJsonElement<VaultResetPayload>(request.payload)
        val resetSettings = withContext(ioDispatcher) {
            settingsRepository.resetVault()
        }
        emitVaultReset(resetSettings)
        if (resetSettings.vaultStatus == VaultStatus.CORRUPTED) {
            emitter.emitReply(
                IntentReplyFrame.failure(
                    intentId = request.intentId,
                    code = HostErrorCode.VAULT_CORRUPTED,
                    userMessage = VAULT_CORRUPTED_MESSAGE,
                ),
            )
        } else {
            emitter.emitReply(IntentReplyFrame.success(request.intentId))
        }
    }

    private fun sanitizeConnectionFailure(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        return if (trimmed in APPROVED_CONNECTION_FAILURES) trimmed else CONNECTION_FALLBACK_TEXT
    }

    companion object {
        val ANDROID_CAPABILITIES = HostCapabilities(
            cloudSync = false,
            byokMode = true,
            assistantAvailable = false,
        )

        const val VAULT_CORRUPTED_MESSAGE = "Saved access credentials need to be re-entered."
        private const val CONNECTION_FALLBACK_TEXT =
            "Could not reach server. Check the server address or Wi-Fi."

        private val APPROVED_CONNECTION_FAILURES = setOf(
            "Enter a valid server address.",
            "Enter a fast note mode name.",
            "Invalid access key.",
            "Enter a valid access key in Settings.",
            "Access denied. Check your access key.",
            "Access denied. Check your access key or private access settings.",
            "Selected note mode was not found on the server.",
            "Server is busy right now. Please try again shortly.",
            "Server had a temporary problem. Please try again.",
            "Server returned an unexpected response.",
            "Secure connection failed. Check your server address.",
            "Server took too long to respond.",
            CONNECTION_FALLBACK_TEXT,
        )
    }
}
