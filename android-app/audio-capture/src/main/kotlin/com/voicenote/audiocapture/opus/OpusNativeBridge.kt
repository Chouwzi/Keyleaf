package com.voicenote.audiocapture.opus

internal object OpusNativeBridge {
    private val loaded: Boolean by lazy {
        System.loadLibrary("voicenote_opus")
        true
    }

    fun ensureLoaded() {
        check(loaded) { "Failed to load voicenote_opus native library" }
    }

    external fun nativeCreate(
        sampleRate: Int,
        channels: Int,
        bitrateBps: Int,
        complexity: Int,
    ): Long

    external fun nativeGetPreSkip48k(handle: Long): Int

    external fun nativeEncodeFrame(
        handle: Long,
        pcm16: ShortArray,
        offset: Int,
        frameSize: Int,
        outPacket: ByteArray,
    ): Int

    external fun nativeDestroy(handle: Long)
}
