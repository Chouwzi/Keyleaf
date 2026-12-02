package com.voicenote.audiocapture.ogg

import com.voicenote.audiocapture.opus.OpusFrameEncoder
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class OggOpusMuxerAndCoalescerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun runTool(vararg cmd: String): Pair<Int, String> {
        val pb = ProcessBuilder(*cmd)
        pb.redirectErrorStream(false)
        val proc = pb.start()
        val stdout = proc.inputStream.bufferedReader().readText()
        val stderr = proc.errorStream.bufferedReader().readText()
        val code = proc.waitFor()
        return code to (stdout + if (stderr.isNotBlank()) "\nSTDERR:$stderr" else "")
    }

    private fun generateRealOpusOgg(outFile: File, durationSec: Double, freqHz: Int): File {
        val (code, output) = runTool(
            "ffmpeg", "-y", "-v", "error",
            "-f", "lavfi", "-i", "sine=frequency=$freqHz:sample_rate=16000:duration=$durationSec",
            "-c:a", "libopus", "-b:a", "22k", "-application", "voip", "-frame_duration", "20",
            outFile.absolutePath,
        )
        assertEquals(0, code, "ffmpeg failed to generate fixture: $output")
        return outFile
    }

    private class CountingFakeOpusEncoder : OpusFrameEncoder {
        override val sampleRateHz: Int = 16000
        override val channels: Int = 1
        override val frameSizeSamples: Int = 320
        override val preSkipSamples48k: Int = 312
        var encodeCalls: Int = 0
            private set

        override fun encodeFrame(pcm16: ShortArray, offset: Int): ByteArray {
            encodeCalls++
            // Valid RFC 6716 20ms SILK WB single-frame packet header (TOC = 0x78 -> config 15: SILK WB 20ms, mono, c=0)
            return byteArrayOf(0x78.toByte(), (encodeCalls and 0xFF).toByte(), 0x11, 0x22)
        }

        override fun close() {}
    }

    @Test
    fun `OggCrc32 matches real ffmpeg generated Ogg page checksums`() {
        val sampleOgg = generateRealOpusOgg(tempFolder.newFile("crc_ref.ogg"), 0.2, 440)
        val bytes = sampleOgg.readBytes()
        // Parse page 0 length from header bytes 26..
        assertEquals('O'.code.toByte(), bytes[0])
        assertEquals('g'.code.toByte(), bytes[1])
        assertEquals('g'.code.toByte(), bytes[2])
        assertEquals('S'.code.toByte(), bytes[3])
        val nSegs = bytes[26].toInt() and 0xFF
        var bodyLen = 0
        for (i in 0 until nSegs) {
            bodyLen += bytes[27 + i].toInt() and 0xFF
        }
        val pageLen = 27 + nSegs + bodyLen
        val page = bytes.copyOfRange(0, pageLen)
        val expectedCrc = ByteBuffer.wrap(page, 22, 4).order(ByteOrder.LITTLE_ENDIAN).int
        page[22] = 0
        page[23] = 0
        page[24] = 0
        page[25] = 0
        val actualCrc = OggCrc32.compute(page, 0, page.size)
        assertEquals(expectedCrc, actualCrc)
    }

    @Test
    fun `OggOpusStreamWriter emits RFC 7845 headers 255-byte lacing EOS and exact granules`() {
        val out = ByteArrayOutputStream()
        val writer = OggOpusStreamWriter(out, serialNumber = 0x12345678, preSkipSamples48k = 312, inputSampleRateHz = 16000)
        // Packet 1: exact 255 bytes (requires [0xFF, 0x00] lacing)
        writer.writeAudioPacket(ByteArray(255) { 0x78.toByte() }, durationSamples48k = 960L)
        // Packet 2: 520 bytes (requires [0xFF, 0xFF, 10] lacing)
        writer.writeAudioPacket(ByteArray(520) { 0x78.toByte() }, durationSamples48k = 960L)
        // Packet 3: standard 20ms packet
        writer.writeAudioPacket(byteArrayOf(0x78.toByte(), 0x01, 0x02), durationSamples48k = 960L)
        writer.finish()

        val pages = OggPageReader.readAllPages(out.toByteArray())
        assertTrue(pages.size >= 3, "Expected at least BOS, OpusTags, and audio EOS pages")
        assertEquals(0x02, pages[0].headerType and 0x02, "Page 0 must carry BOS")
        assertEquals("OpusHead", String(pages[0].payload, 0, 8, Charsets.US_ASCII))
        assertEquals(19, pages[0].payload.size)
        val headBuf = ByteBuffer.wrap(pages[0].payload).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(1, headBuf.get(8).toInt() and 0xFF) // version
        assertEquals(1, headBuf.get(9).toInt() and 0xFF) // channels
        assertEquals(312.toShort(), headBuf.getShort(10)) // pre-skip
        assertEquals(16000, headBuf.getInt(12)) // input sample rate

        assertEquals("OpusTags", String(pages[1].payload, 0, 8, Charsets.US_ASCII))
        val last = pages.last()
        assertEquals(0x04, last.headerType and 0x04, "Final page must carry EOS")
        assertEquals(312L + 3L * 960L, last.granulePosition)
        pages.forEachIndexed { idx, p -> assertEquals(idx, p.pageSequenceNumber) }
    }

    @Test
    fun `DualSinkOpusRecorder encodes each 20ms frame once and writes master plus pre-roll and overlap chunks`() {
        val dir = tempFolder.newFolder("dual_sink")
        val encoder = CountingFakeOpusEncoder()
        var fsyncCount = 0
        val recorder = DualSinkOpusRecorder(
            outputDir = dir,
            encoder = encoder,
            onMasterSync = { fsyncCount++ },
        )

        // Feed 125 frames (2.5s = 40000 samples = 125 * 320 samples)
        val pcmFrame = ShortArray(320) { 100 }
        repeat(125) {
            recorder.writePcmFrame(pcmFrame, 0)
        }
        // Check fsync happened at least at start + 1.0s (50) + 2.0s (100)
        assertTrue(fsyncCount >= 3, "Expected >= 3 fsync calls over 2.5s, got $fsyncCount")

        // Emit chunk 0 covering [0 .. 1.0s] (0..16000 samples)
        val chunk0 = recorder.writeChunk(seq = 0L, startSample = 0L, endSample = 16000L)
        // Emit chunk 1 covering [0.5s .. 2.5s] (8000..40000 samples -> 500ms overlap)
        val chunk1 = recorder.writeChunk(seq = 1L, startSample = 8000L, endSample = 40000L)

        val summary = recorder.close(lectureId = "lec-1", segmentsEmitted = 2L)
        assertEquals(125, encoder.encodeCalls, "Each 20ms frame must be encoded exactly once!")
        assertTrue(chunk0.exists() && chunk0.length() > 40)
        assertTrue(chunk1.exists() && chunk1.length() > 40)
        assertTrue(File(summary.masterFilePath).exists())
        assertEquals(2500L, summary.totalDurationMs)

        // Verify chunk1 actually has 100 packets (2.0s = 100 * 20ms)
        val packets1 = OggOpusCoalescer.extractAudioPackets(chunk1)
        assertEquals(100, packets1.packets.size)
        // Verify master has all 125 packets
        val masterPackets = OggOpusCoalescer.extractAudioPackets(File(summary.masterFilePath))
        assertEquals(125, masterPackets.packets.size)
    }

    @Test
    fun `OggOpusCoalescer merges 5 real ffmpeg Opus chunks into one ffprobe and ffmpeg validated Ogg`() {
        val chunks = (0 until 5).map { idx ->
            generateRealOpusOgg(tempFolder.newFile("chunk_$idx.ogg"), durationSec = 0.6, freqHz = 300 + idx * 110)
        }
        val outFile = File(tempFolder.root, "coalesced.ogg")
        OggOpusCoalescer.coalesce(chunks, outFile)

        assertTrue(outFile.exists() && outFile.length() > 1000)

        // Validate with ffmpeg -v error -i coalesced.ogg -f null -
        val (ffmpegCode, ffmpegOut) = runTool("ffmpeg", "-v", "error", "-i", outFile.absolutePath, "-f", "null", "-")
        assertEquals(0, ffmpegCode, "ffmpeg validation failed: $ffmpegOut")
        assertTrue(ffmpegOut.isBlank(), "Expected zero ffmpeg stderr/stdout, got: $ffmpegOut")

        // Validate with ffprobe
        val (probeCode, probeOut) = runTool(
            "ffprobe", "-v", "error",
            "-show_entries", "stream=codec_name,sample_rate,channels:format=duration,probe_score",
            "-of", "default=noprint_wrappers=1",
            outFile.absolutePath,
        )
        assertEquals(0, probeCode, "ffprobe failed: $probeOut")
        assertTrue(probeOut.contains("codec_name=opus"), "Expected opus codec:\n$probeOut")
        assertTrue(probeOut.contains("sample_rate=48000"), "Expected 48000Hz:\n$probeOut")
        assertTrue(probeOut.contains("channels=1"), "Expected mono:\n$probeOut")
        assertTrue(probeOut.contains("probe_score=100"), "Expected probe_score=100:\n$probeOut")
        val durationLine = probeOut.lines().first { it.startsWith("duration=") }
        val duration = durationLine.substringAfter("duration=").toDouble()
        assertTrue(duration in 2.85..3.15, "Expected summed duration ~3.0s, got $duration ($probeOut)")
    }

    @Test
    fun `OggPageReader and Coalescer handle continuation pages reject corrupt CRC and inspect TOC durations`() {
        // Test TOC inspector across configs and frame counts
        assertEquals(480L, OpusTocInspector.packetDuration48k(byteArrayOf((14 shl 3).toByte()))) // 10ms c=0
        assertEquals(960L, OpusTocInspector.packetDuration48k(byteArrayOf((15 shl 3).toByte()))) // 20ms c=0
        assertEquals(1920L, OpusTocInspector.packetDuration48k(byteArrayOf(((15 shl 3) or 1).toByte()))) // 20ms c=1 (2 frames)
        assertEquals(2880L, OpusTocInspector.packetDuration48k(byteArrayOf(((15 shl 3) or 3).toByte(), 0x03))) // 20ms c=3 (3 frames)

        // Test multi-page continuation packet (> 65025 bytes) roundtrip
        val bigPacket = ByteArray(70_000) { idx -> if (idx == 0) 0x78.toByte() else (idx and 0x7F).toByte() }
        val chunkFile = tempFolder.newFile("big_cont.ogg")
        chunkFile.outputStream().use { fos ->
            val w = OggOpusStreamWriter(fos, serialNumber = 0x11223344, preSkipSamples48k = 312)
            w.writeAudioPacket(bigPacket, durationSamples48k = 960L)
            w.finish()
        }
        val pages = OggPageReader.readAllPages(chunkFile.readBytes())
        assertTrue(pages.any { (it.headerType and OggPageWriter.FLAG_CONTINUATION) != 0 }, "Expected continuation page")

        val merged = tempFolder.newFile("big_merged.ogg")
        OggOpusCoalescer.coalesce(listOf(chunkFile), merged)
        val extracted = OggOpusCoalescer.extractAudioPackets(merged)
        assertEquals(1, extracted.packets.size)
        assertTrue(bigPacket.contentEquals(extracted.packets.single()))

        // Corrupt CRC check
        val corrupted = tempFolder.newFile("corrupt.ogg")
        val raw = merged.readBytes()
        raw[raw.size - 1] = (raw[raw.size - 1].toInt() xor 0xFF).toByte()
        corrupted.writeBytes(raw)
        var crcFailed = false
        try {
            OggOpusCoalescer.extractAudioPackets(corrupted)
        } catch (_: IllegalArgumentException) {
            crcFailed = true
        }
        assertTrue(crcFailed, "Expected IllegalArgumentException on corrupt Ogg CRC32")
    }

    @Test
    fun `OggPageReader and Coalescer reject truncated continuation page and handle 255-segment page full-flush and 0-byte lacing`() {
        // 1. Truncated continuation page (first audio page ends with 0xFF lacing, continuation page missing)
        val bigPacket = ByteArray(70_000) { idx -> if (idx == 0) 0x78.toByte() else (idx and 0x7F).toByte() }
        val fullFile = tempFolder.newFile("full_cont.ogg")
        fullFile.outputStream().use { fos ->
            val w = OggOpusStreamWriter(fos, serialNumber = 0x55667788, preSkipSamples48k = 312)
            w.writeAudioPacket(bigPacket, durationSamples48k = 960L)
            w.finish()
        }
        val allPages = OggPageReader.readAllPages(fullFile.readBytes())
        assertTrue(allPages.size >= 4) // OpusHead, OpusTags, page2 (ends with 255), page3 (continuation)

        // Rebuild truncated Ogg containing OpusHead, OpusTags, and ONLY the first page of bigPacket (which ends with 255)
        val rawFull = fullFile.readBytes()
        var offsetAfterPage2 = 0
        for (pageIdx in 0..2) {
            val nSegs = rawFull[offsetAfterPage2 + 26].toInt() and 0xFF
            var bodyLen = 0
            for (i in 0 until nSegs) bodyLen += rawFull[offsetAfterPage2 + 27 + i].toInt() and 0xFF
            offsetAfterPage2 += 27 + nSegs + bodyLen
        }
        val truncatedContFile = tempFolder.newFile("truncated_cont.ogg")
        truncatedContFile.writeBytes(rawFull.copyOfRange(0, offsetAfterPage2))

        var truncatedRejected = false
        try {
            OggOpusCoalescer.extractAudioPackets(truncatedContFile)
        } catch (_: IllegalArgumentException) {
            truncatedRejected = true
        }
        assertTrue(truncatedRejected, "Expected IllegalArgumentException when Ogg ends mid-continuation-page without <255 terminator")

        // 2. Exact 255-segment page full-flush boundary & 0-byte packet lacing
        val boundaryOut = ByteArrayOutputStream()
        val pageWriter = OggPageWriter(boundaryOut, serialNumber = 0x22334455)
        // Write 255 packets of 4 bytes each -> fills page 0 to exact 255 segments without flushing until 256th packet
        repeat(255) { idx ->
            pageWriter.writePacket(byteArrayOf(0x78, idx.toByte(), 1, 2), granulePosition = (idx + 1) * 960L)
        }
        // Write 0-byte packet -> forces page 0 flush at exactly 255 segments, starts page 1 with [0x00] lacing
        pageWriter.writePacket(ByteArray(0), granulePosition = 256L * 960L, headerFlags = OggPageWriter.FLAG_EOS)

        val boundaryPages = OggPageReader.readAllPages(boundaryOut.toByteArray())
        assertEquals(2, boundaryPages.size)
        assertEquals(255, boundaryPages[0].lacingValues.size)
        assertEquals(1, boundaryPages[1].lacingValues.size)
        assertEquals(0, boundaryPages[1].lacingValues[0])
    }
}
