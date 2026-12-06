package com.keyleaf.core.port

import com.keyleaf.core.model.AiRawResponse
import com.keyleaf.core.model.AppSettings
import com.keyleaf.core.model.EndpointHealth

interface AiCompletionPort {
    suspend fun completeAudioChunk(
        settings: AppSettings,
        systemPrompt: String,
        userContext: String,
        audioOggBytes: ByteArray,
    ): AiRawResponse

    suspend fun consolidateDrafts(
        settings: AppSettings,
        systemPrompt: String,
        draftsJson: String,
    ): AiRawResponse

    suspend fun testConnection(settings: AppSettings): EndpointHealth
}
