package com.voicenote.audiocapture.ogg

import com.voicenote.audiocapture.opus.OpusFrameEncoder
import com.voicenote.core.model.MasterAudioSummary
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream

/**
 * Single-pass Dual-Sink Ogg Opus recorder (F4):
 * - Encodes each 20 ms (320-sample) PCM16 frame exactly ONCE via [OpusFrameEncoder].
 * - Sink B: continuously writes `lecture_master.ogg` with flush + FileDescriptor.sync() every 1.0 s (50 frames).
 * - Sink A: slices encoded frames from [EncodedFrameRingBuffer] and atomically writes `chunk_<seq>.ogg`.
 */
internal class DualSinkOpusRecorder(
    private val outputDir: File,
    private val encoder: OpusFrameEncoder,
    private val syncIntervalFrames: Int = DEFAULT_SYNC_INTERVAL_FRAMES,
    private val onMasterSync: (() -> Unit)? = null,
) {
    private val masterFile = File(outputDir, MASTER_FILE_NAME)
    private val masterStream: FileOutputStream
    private val masterWriter: OggOpusStreamWriter
    private val ringBuffer = EncodedFrameRingBuffer()

    private var nextFrameIndex: Long = 0L
    private var framesSinceSync: Int = 0
    private var closed: Boolean = false

    val encodedSamples: Long
        get() = nextFrameIndex * encoder.frameSizeSamples.toLong()

    init {
        outputDir.mkdirs()
        masterStream = FileOutputStream(masterFile)
        masterWriter = OggOpusStreamWriter(
            output = masterStream,
            serialNumber = 0x564E4D31, // "VNM1"
            preSkipSamples48k = encoder.preSkipSamples48k,
            inputSampleRateHz = encoder.sampleRateHz,
            channels = encoder.channels,
        )
        syncMaster()
    }

    fun writePcmFrame(pcm16: ShortArray, offset: Int) {
        check(!closed) { "DualSinkOpusRecorder is closed" }
        val packet = encoder.encodeFrame(pcm16, offset)
        val idx = nextFrameIndex++
        val frameSize = encoder.frameSizeSamples.toLong()
        val encoded = EncodedOpusFrame(
            frameIndex = idx,
            startSample = idx * frameSize,
            endSample = (idx + 1L) * frameSize,
            packetBytes = packet,
        )
        ringBuffer.append(encoded)
        masterWriter.writeAudioPacket(packet, durationSamples48k = PACKET_DURATION_48K)

        framesSinceSync++
        if (framesSinceSync >= syncIntervalFrames) {
            masterWriter.flushBufferedPages()
            syncMaster()
            framesSinceSync = 0
        }
    }

    fun writeChunk(seq: Long, startSample: Long, endSample: Long): File {
        val frames = ringBuffer.sliceBySampleRange(startSample, endSample)
        val finalFile = File(outputDir, "chunk_${seq}.ogg")
        val tmpFile = File(outputDir, "chunk_${seq}.ogg.tmp")
        BufferedOutputStream(FileOutputStream(tmpFile)).use { bos ->
            val chunkWriter = OggOpusStreamWriter(
                output = bos,
                serialNumber = (0x564E4300 + (seq and 0xFFFFL)).toInt(),
                preSkipSamples48k = encoder.preSkipSamples48k,
                inputSampleRateHz = encoder.sampleRateHz,
                channels = encoder.channels,
            )
            for (frame in frames) {
                chunkWriter.writeAudioPacket(frame.packetBytes, durationSamples48k = PACKET_DURATION_48K)
            }
            chunkWriter.finish()
        }
        if (finalFile.exists()) {
            finalFile.delete()
        }
        check(tmpFile.renameTo(finalFile)) {
            "Failed to atomically rename ${tmpFile.absolutePath} -> ${finalFile.absolutePath}"
        }
        return finalFile
    }

    fun syncNow() {
        if (closed) return
        masterWriter.flushBufferedPages()
        syncMaster()
        framesSinceSync = 0
    }

    fun close(lectureId: String, segmentsEmitted: Long): MasterAudioSummary {
        if (!closed) {
            closed = true
            try {
                masterWriter.finish()
                syncMaster()
            } finally {
                runCatching { masterStream.close() }
                runCatching { encoder.close() }
                ringBuffer.clear()
            }
        }
        val durationMs = nextFrameIndex * FRAME_MS
        val totalBytes = if (masterFile.exists()) masterFile.length() else 0L
        return MasterAudioSummary(
            lectureId = lectureId,
            masterFilePath = masterFile.absolutePath,
            totalDurationMs = durationMs,
            totalBytes = totalBytes,
            segmentsEmitted = segmentsEmitted,
        )
    }

    private fun syncMaster() {
        masterStream.flush()
        runCatching { masterStream.fd.sync() }
        onMasterSync?.invoke()
    }

    companion object {
        const val MASTER_FILE_NAME: String = "lecture_master.ogg"
        const val FRAME_MS: Long = 20L
        const val PACKET_DURATION_48K: Long = 960L
        const val DEFAULT_SYNC_INTERVAL_FRAMES: Int = 50 // 1.0 s
    }
}
