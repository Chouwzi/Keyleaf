package com.voicenote.aipipeline

import kotlinx.coroutines.delay
import java.io.File
import java.util.concurrent.ThreadLocalRandom

fun interface OggCoalescer {
    suspend fun coalesce(chunkFiles: List<File>): ByteArray
}

interface PipelineClock {
    fun nowMs(): Long
    fun nanoTime(): Long
    suspend fun delayMs(ms: Long)
}

object SystemPipelineClock : PipelineClock {
    override fun nowMs(): Long = System.currentTimeMillis()
    override fun nanoTime(): Long = System.nanoTime()
    override suspend fun delayMs(ms: Long) {
        if (ms > 0L) {
            delay(ms)
        }
    }
}

fun interface JitterSource {
    /** Returns a relative jitter factor, e.g. in [-0.20, 0.20]. */
    fun nextJitterFactor(): Double
}

object DefaultJitterSource : JitterSource {
    override fun nextJitterFactor(): Double =
        ThreadLocalRandom.current().nextDouble(-0.20, 0.20)
}
