package com.keyleaf.app.ui

import android.media.MediaCodec.BUFFER_FLAG_KEY_FRAME
import android.media.MediaCodec.BufferInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.nio.ByteBuffer
import kotlin.coroutines.coroutineContext
import kotlinx.coroutines.ensureActive

internal class MediaAudioTrack private constructor(
    private val extractor: MediaExtractor,
    private val format: MediaFormat,
    private val container: Container,
) : AutoCloseable {
    private var buffer = ByteBuffer.allocateDirect(64 * 1024)
    val extension: String get() = container.extension
    val mimeType: String get() = container.mimeType
    val durationMs: Long? get() =
        format.getLong(MediaFormat.KEY_DURATION, 0L).takeIf { it > 0L }?.div(1_000L)
    val hasSample: Boolean get() = extractor.sampleSize > 0

    data class Interval(val startMs: Long, val endMs: Long)

    suspend fun writeNext(
        target: File,
        maxDurationUs: Long = Long.MAX_VALUE,
        maxPayloadBytes: Long = Long.MAX_VALUE,
        onPositionUs: (Long) -> Unit = {},
    ): Interval {
        if (container.outputFormat == null) {
            return target.outputStream().use { output ->
                writeSamples(maxDurationUs, maxPayloadBytes, onPositionUs) { bytes, _ ->
                    while (bytes.hasRemaining()) output.channel.write(bytes)
                }
            }
        }
        val muxer = MediaMuxer(target.absolutePath, container.outputFormat)
        try {
            val track = muxer.addTrack(format)
            muxer.start()
            val interval = writeSamples(maxDurationUs, maxPayloadBytes, onPositionUs) { bytes, info ->
                muxer.writeSampleData(track, bytes, info)
            }
            muxer.stop()
            return interval
        } finally {
            muxer.release()
        }
    }

    private suspend fun writeSamples(
        maxDurationUs: Long,
        maxPayloadBytes: Long,
        onPositionUs: (Long) -> Unit,
        write: (ByteBuffer, BufferInfo) -> Unit,
    ): Interval {
        val startUs = extractor.sampleTime
        val info = BufferInfo()
        var total = 0L
        var lastUs = startUs
        while (true) {
            coroutineContext.ensureActive()
            val size = extractor.sampleSize
            if (size <= 0) break
            val timeUs = extractor.sampleTime
            if (total > 0 && (timeUs - startUs >= maxDurationUs || total + size > maxPayloadBytes)) break
            if (size > MAX_AUDIO_SAMPLE_BYTES ||
                extractor.sampleFlags and (MediaExtractor.SAMPLE_FLAG_ENCRYPTED or MediaExtractor.SAMPLE_FLAG_PARTIAL_FRAME) != 0
            ) {
                throw MediaImportException("This audio track could not be read.")
            }
            if (size > buffer.capacity()) buffer = ByteBuffer.allocateDirect(size.toInt())
            buffer.clear()
            val count = extractor.readSampleData(buffer, 0)
            if (count <= 0) throw MediaImportException("This audio track could not be read.")
            buffer.position(0)
            buffer.limit(count)
            val flags = if (extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC != 0) {
                BUFFER_FLAG_KEY_FRAME
            } else {
                0
            }
            info.set(0, count, (timeUs - startUs).coerceAtLeast(0), flags)
            write(buffer, info)
            total += count
            lastUs = timeUs
            onPositionUs((timeUs - startUs).coerceAtLeast(0))
            extractor.advance()
        }
        if (total == 0L) throw MediaImportException("This file has no readable audio.")
        val nextUs = extractor.sampleTime
        val endUs = if (nextUs >= lastUs) nextUs else {
            maxOf(lastUs + 1, format.getLong(MediaFormat.KEY_DURATION, lastUs + 1))
        }
        val startMs = startUs.coerceAtLeast(0) / 1000
        return Interval(startMs, (endUs / 1000).coerceAtLeast(startMs + 1))
    }

    override fun close() {
        extractor.release()
    }

    private enum class Container(val extension: String, val mimeType: String, val outputFormat: Int?) {
        M4A("m4a", "audio/m4a", MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4),
        OGG("ogg", "audio/ogg", MediaMuxer.OutputFormat.MUXER_OUTPUT_OGG),
        WEBM("webm", "audio/webm", MediaMuxer.OutputFormat.MUXER_OUTPUT_WEBM),
        MP3("mp3", "audio/mpeg", null),
    }

    companion object {
        private const val MAX_AUDIO_SAMPLE_BYTES = 2_097_152L

        fun open(setSource: MediaExtractor.() -> Unit): MediaAudioTrack {
            val extractor = MediaExtractor()
            try {
                extractor.setSource()
                var hasAudio = false
                for (index in 0 until extractor.trackCount) {
                    val format = extractor.getTrackFormat(index)
                    val codec = format.getString(MediaFormat.KEY_MIME).orEmpty()
                    if (!codec.startsWith("audio/")) continue
                    hasAudio = true
                    val container = when (codec) {
                        MediaFormat.MIMETYPE_AUDIO_AAC,
                        MediaFormat.MIMETYPE_AUDIO_AMR_NB,
                        MediaFormat.MIMETYPE_AUDIO_AMR_WB -> Container.M4A
                        MediaFormat.MIMETYPE_AUDIO_OPUS -> Container.OGG
                        MediaFormat.MIMETYPE_AUDIO_VORBIS -> Container.WEBM
                        MediaFormat.MIMETYPE_AUDIO_MPEG -> Container.MP3
                        else -> continue
                    }
                    extractor.selectTrack(index)
                    return MediaAudioTrack(extractor, format, container)
                }
                throw MediaImportException(
                    if (hasAudio) "This video uses an unsupported audio format. Try an MP4 with AAC audio."
                    else "This file has no readable audio.",
                )
            } catch (error: Exception) {
                extractor.release()
                throw error
            }
        }
    }
}

internal class MediaImportException(val userMessage: String) : IllegalArgumentException(userMessage)
