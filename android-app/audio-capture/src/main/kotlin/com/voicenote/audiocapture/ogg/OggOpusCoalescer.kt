package com.voicenote.audiocapture.ogg

import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

data class ExtractedOggOpusStream(
    val channels: Int,
    val preSkipSamples48k: Int,
    val inputSampleRateHz: Int,
    val packets: List<ByteArray>,
)

/**
 * RFC 7845 Ogg Opus stream coalescer (G7).
 * Parses each input `.ogg` chunk's Ogg pages, extracts raw Opus packet frames
 * (handling multi-packet pages, >255-byte lacing, and continuation pages),
 * and re-muxes them into a single valid RFC 7845 `.ogg` file atomically.
 */
object OggOpusCoalescer {

    fun coalesce(chunks: List<File>, outFile: File) {
        require(chunks.isNotEmpty()) { "Cannot coalesce an empty chunk list" }
        outFile.parentFile?.mkdirs()

        var channels = 1
        var preSkip = 312
        var inputRate = 16000
        val allPackets = ArrayList<ByteArray>()

        chunks.forEachIndexed { idx, file ->
            val extracted = extractAudioPackets(file)
            if (idx == 0) {
                channels = extracted.channels
                preSkip = extracted.preSkipSamples48k
                inputRate = extracted.inputSampleRateHz
            } else {
                require(extracted.channels == channels) {
                    "Channel count mismatch in ${file.name}: expected $channels, got ${extracted.channels}"
                }
            }
            allPackets.addAll(extracted.packets)
        }

        val tmpFile = File(outFile.parentFile, "${outFile.name}.tmp")
        BufferedOutputStream(FileOutputStream(tmpFile)).use { bos ->
            val writer = OggOpusStreamWriter(
                output = bos,
                serialNumber = 0x434F414C, // "COAL"
                preSkipSamples48k = preSkip,
                inputSampleRateHz = inputRate,
                channels = channels,
            )
            for (packet in allPackets) {
                val dur48k = OpusTocInspector.packetDuration48k(packet)
                writer.writeAudioPacket(packet, durationSamples48k = dur48k)
            }
            writer.finish()
        }

        if (outFile.exists()) {
            outFile.delete()
        }
        check(tmpFile.renameTo(outFile)) {
            "Failed to atomically move ${tmpFile.absolutePath} -> ${outFile.absolutePath}"
        }
    }

    fun extractAudioPackets(oggFile: File): ExtractedOggOpusStream {
        require(oggFile.exists() && oggFile.isFile) { "Ogg file not found: ${oggFile.absolutePath}" }
        val pages = OggPageReader.readAllPages(oggFile.readBytes())
        require(pages.size >= 2) { "Ogg Opus stream must contain at least OpusHead and OpusTags pages" }

        val rawPackets = ArrayList<ByteArray>()
        val packetBuf = ByteArrayOutputStream()
        var packetOpen = false
        for (page in pages) {
            var payloadOffset = 0
            for (segLen in page.lacingValues) {
                if (segLen > 0) {
                    packetBuf.write(page.payload, payloadOffset, segLen)
                    payloadOffset += segLen
                }
                if (segLen < 255) {
                    rawPackets.add(packetBuf.toByteArray())
                    packetBuf.reset()
                    packetOpen = false
                } else {
                    packetOpen = true
                }
            }
        }
        require(!packetOpen && packetBuf.size() == 0) {
            "Truncated Ogg packet without <255 lacing terminator in ${oggFile.name}"
        }

        require(rawPackets.size >= 2) { "Missing OpusHead / OpusTags packets in ${oggFile.name}" }
        val head = rawPackets[0]
        require(head.size >= 19 && String(head, 0, 8, Charsets.US_ASCII) == "OpusHead") {
            "Packet 0 is not OpusHead in ${oggFile.name}"
        }
        val headBuf = ByteBuffer.wrap(head).order(ByteOrder.LITTLE_ENDIAN)
        val channels = head[9].toInt() and 0xFF
        val preSkip = headBuf.getShort(10).toInt() and 0xFFFF
        val inputRate = headBuf.getInt(12)

        val tags = rawPackets[1]
        require(tags.size >= 8 && String(tags, 0, 8, Charsets.US_ASCII) == "OpusTags") {
            "Packet 1 is not OpusTags in ${oggFile.name}"
        }

        val audioPackets = if (rawPackets.size > 2) rawPackets.subList(2, rawPackets.size) else emptyList()
        return ExtractedOggOpusStream(
            channels = channels,
            preSkipSamples48k = preSkip,
            inputSampleRateHz = inputRate,
            packets = audioPackets,
        )
    }
}
