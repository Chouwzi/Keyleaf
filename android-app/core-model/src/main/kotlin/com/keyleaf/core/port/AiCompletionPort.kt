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

    suspend fun completeSavedAudio(
        settings: AppSettings,
        systemPrompt: String,
        userContext: String,
        audioBytes: ByteArray,
        mimeType: String,
    ): AiRawResponse {
        require(mimeType == "audio/ogg")
        return completeAudioChunk(settings, systemPrompt, userContext, audioBytes)
    }

    suspend fun consolidateDrafts(
        settings: AppSettings,
        systemPrompt: String,
        draftsJson: String,
    ): AiRawResponse

    suspend fun completeDocumentSummary(
        settings: AppSettings,
        systemPrompt: String,
        documentText: String,
    ): AiRawResponse = consolidateDrafts(settings, systemPrompt, documentText)

    suspend fun testConnection(settings: AppSettings): EndpointHealth
}
