package com.keyleaf.app.ui

import java.io.InputStream
import java.io.OutputStream
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class AudioImportCopyTest {
    @Test
    fun copiesMediaLargerThan500MbWithAFixedBuffer() = runTest {
        val sourceBytes = 570_000_000L
        val destination = CountingOutputStream()
        val copied = copyImportedMedia(CountingInputStream(sourceBytes), destination)
        assertEquals(sourceBytes, copied)
        assertEquals(sourceBytes, destination.bytes)
        assertTrue(destination.largestWrite <= 64 * 1024)
    }

    @Test
    fun stopsWritingWhenTheSizeLimitIsExceeded() = runTest {
        val destination = CountingOutputStream()
        val result = runCatching {
            copyImportedMedia(CountingInputStream(MAX_VIDEO_BYTES + 1), destination)
        }
        assertTrue(result.exceptionOrNull() is MediaImportException)
        assertTrue(destination.bytes in (MAX_VIDEO_BYTES - 64 * 1024)..MAX_VIDEO_BYTES)
    }

    @Test
    fun appliesThePdfAndWordOrAudioLimitsWhileStreaming() = runTest {
        val limits = mapOf(
            MAX_PDF_BYTES to "Choose a PDF up to 50 MB.",
            MAX_FILE_BYTES to "Choose a file up to 200 MB.",
        )
        for ((limit, message) in limits) {
            val valid = CountingOutputStream()
            assertEquals(limit, copyImportedMedia(CountingInputStream(limit), valid, limit))
            val oversized = CountingOutputStream()
            val result = runCatching {
                copyImportedMedia(CountingInputStream(limit + 1), oversized, limit)
            }
            assertEquals(message, (result.exceptionOrNull() as MediaImportException).userMessage)
            assertTrue(oversized.bytes <= limit)
        }
    }

    private class CountingInputStream(private var remaining: Long) : InputStream() {
        override fun read(): Int = error("Use buffered reads.")

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (remaining == 0L) return -1
            val count = minOf(length.toLong(), remaining).toInt()
            remaining -= count
            return count
        }
    }

    private class CountingOutputStream : OutputStream() {
        var bytes = 0L
        var largestWrite = 0

        override fun write(value: Int) = error("Use buffered writes.")

        override fun write(buffer: ByteArray, offset: Int, length: Int) {
            bytes += length
            largestWrite = maxOf(largestWrite, length)
        }
    }
}
