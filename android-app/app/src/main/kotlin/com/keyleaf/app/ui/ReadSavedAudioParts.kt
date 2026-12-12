package com.keyleaf.app.ui

import com.keyleaf.aipipeline.AiAdapterException
import com.keyleaf.aipipeline.SavedAudioPart
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

internal suspend fun readSavedAudioParts(
    audio: File,
    cacheDir: File,
    consume: suspend (SavedAudioPart) -> Unit,
) = withContext(Dispatchers.IO) {
    val track = try {
        MediaAudioTrack.open { setDataSource(audio.absolutePath) }
    } catch (_: MediaImportException) {
        throw AiAdapterException("This long recording uses an audio format that cannot be split for notes.")
    }
    track.use {
        while (track.hasSample) {
            val part = File.createTempFile("keyleaf-notes-", "." + track.extension, cacheDir)
            try {
                val interval = track.writeNext(part, maxDurationUs = 180_000_000, maxPayloadBytes = 5_000_000)
                consume(SavedAudioPart(part, track.mimeType, interval.startMs, interval.endMs))
            } finally {
                part.delete()
            }
        }
    }
}
