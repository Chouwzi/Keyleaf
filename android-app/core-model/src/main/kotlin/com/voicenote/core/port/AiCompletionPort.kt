package com.voicenote.core.port

import com.voicenote.core.model.AiRawResponse
import com.voicenote.core.model.AppSettings
import com.voicenote.core.model.EndpointHealth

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
