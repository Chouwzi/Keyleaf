package com.keyleaf.audiocapture.audio

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioRecordingConfiguration
import android.media.MediaRecorder
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Handler
import android.os.HandlerThread

/**
 * Far-field classroom microphone capture adapter (F1):
 * - 16 kHz Mono PCM_16BIT using VOICE_RECOGNITION (fallback UNPROCESSED).
 * - 4 * getMinBufferSize internal ring buffer to absorb GC/scheduler jitter.
 * - Explicitly disables hardware AutomaticGainControl and NoiseSuppressor.
 * - Monitors AudioManager.AudioRecordingCallback for OS-level `isClientSilenced`.
 */
class AndroidMicSource(
    context: Context,
    override val sampleRateHz: Int = DEFAULT_SAMPLE_RATE_HZ,
    private val preferredSourceIdProvider: () -> String? = { AudioInputDeviceSelector.DEFAULT_SOURCE_ID },
) : AudioInputSource {

    private val audioManager = context.applicationContext.getSystemService(AudioManager::class.java)
    private val deviceProvider = AndroidAudioInputDeviceProvider(context.applicationContext)
    private val deviceSelector = AudioInputDeviceSelector(deviceProvider)
    private val bluetoothRouteController = BluetoothAudioRouteController(
        AndroidAudioCommunicationRoutePort(context.applicationContext, deviceProvider),
    )
    private var audioRecord: AudioRecord? = null
    private var agc: AutomaticGainControl? = null
    private var ns: NoiseSuppressor? = null
    private var callbackThread: HandlerThread? = null
    private var recordingCallback: AudioManager.AudioRecordingCallback? = null
    @Volatile
    private var lastSilencedState: Boolean = false
    @Volatile
    private var isPaused: Boolean = false
    @Volatile
    private var isStopped: Boolean = false

    @SuppressLint("MissingPermission")
    override fun start(onSilencedChanged: (Boolean) -> Unit) {
        stop()
        isStopped = false
        isPaused = false

        val minBufBytes = AudioRecord.getMinBufferSize(
            sampleRateHz,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        ).coerceAtLeast(3200)
        val bufferBytes = minBufBytes * 4

        val selected = deviceSelector.resolveSource(preferredSourceIdProvider())
        val isBluetoothTransport = selected.transport == AudioInputTransport.BLE_HEADSET ||
            selected.transport == AudioInputTransport.BLUETOOTH_SCO
        val bluetoothRouteOpened = if (isBluetoothTransport) {
            bluetoothRouteController.activateForSelection(selected)
        } else {
            false
        }

        try {
            val record = createAudioRecord(bufferBytes)
            applyPreferredInputDevice(record, selected, bluetoothRouteOpened)
            audioRecord = record

            val sessionId = record.audioSessionId
            disableHardwareEffects(sessionId)
            registerSilencedCallback(sessionId, onSilencedChanged)

            record.startRecording()
        } catch (t: Throwable) {
            stop()
            throw t
        }
    }

    override fun read(buffer: ShortArray, offset: Int, size: Int): Int {
        if (isStopped) return -1
        val record = audioRecord ?: return -1
        if (isPaused || record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            return 0
        }
        val readSamples = record.read(buffer, offset, size, AudioRecord.READ_BLOCKING)
        return when {
            readSamples > 0 -> readSamples
            readSamples == 0 -> 0
            // AudioRecord.stop() during pause() can unblock READ_BLOCKING with ERROR_INVALID_OPERATION/0
            isPaused && !isStopped -> 0
            else -> -1
        }
    }

    override fun pause() {
        isPaused = true
        runCatching {
            val record = audioRecord
            if (record != null && record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                record.stop()
            }
        }
    }

    override fun resume() {
        isPaused = false
        runCatching {
            val record = audioRecord
            if (record != null && !isStopped && record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
                record.startRecording()
            }
        }
    }

    override fun stop() {
        isStopped = true
        isPaused = false
        recordingCallback?.let { cb ->
            runCatching { audioManager?.unregisterAudioRecordingCallback(cb) }
        }
        recordingCallback = null

        callbackThread?.quitSafely()
        callbackThread = null

        runCatching { agc?.release() }
        agc = null
        runCatching { ns?.release() }
        ns = null

        audioRecord?.let { record ->
            runCatching {
                if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) {
                    record.stop()
                }
            }
            runCatching { record.release() }
        }
        audioRecord = null
        runCatching { bluetoothRouteController.deactivate() }
    }

    override fun close() {
        stop()
    }

    @SuppressLint("MissingPermission")
    private fun createAudioRecord(bufferBytes: Int): AudioRecord {
        val sources = intArrayOf(
            MediaRecorder.AudioSource.VOICE_RECOGNITION,
            MediaRecorder.AudioSource.UNPROCESSED,
        )
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sampleRateHz)
            .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
            .build()

        for (source in sources) {
            val candidate = runCatching {
                AudioRecord.Builder()
                    .setAudioSource(source)
                    .setAudioFormat(format)
                    .setBufferSizeInBytes(bufferBytes)
                    .build()
            }.getOrNull()

            if (candidate != null && candidate.state == AudioRecord.STATE_INITIALIZED) {
                return candidate
            }
            candidate?.release()
        }
        error("Unable to initialize AudioRecord with VOICE_RECOGNITION or UNPROCESSED at $sampleRateHz Hz")
    }

    private fun applyPreferredInputDevice(
        record: AudioRecord,
        selected: SelectedAudioInput,
        bluetoothRouteOpened: Boolean,
    ) {
        val targetDeviceId = selected.deviceId ?: return
        val isBluetoothTransport = selected.transport == AudioInputTransport.BLE_HEADSET ||
            selected.transport == AudioInputTransport.BLUETOOTH_SCO
        if (isBluetoothTransport && !bluetoothRouteOpened) {
            // Communication channel failed to open; stay cleanly on built-in mic
            return
        }
        val deviceInfo = deviceProvider.findAndroidInputDevice(targetDeviceId, selected.transport) ?: return
        runCatching { record.setPreferredDevice(deviceInfo) }
    }

    private fun disableHardwareEffects(sessionId: Int) {
        if (AutomaticGainControl.isAvailable()) {
            agc = runCatching {
                AutomaticGainControl.create(sessionId)?.apply { enabled = false }
            }.getOrNull()
        }
        if (NoiseSuppressor.isAvailable()) {
            ns = runCatching {
                NoiseSuppressor.create(sessionId)?.apply { enabled = false }
            }.getOrNull()
        }
    }

    private fun registerSilencedCallback(
        sessionId: Int,
        onSilencedChanged: (Boolean) -> Unit,
    ) {
        val manager = audioManager ?: return
        val thread = HandlerThread("Keyleaf-MicCallback").apply { start() }
        callbackThread = thread
        val handler = Handler(thread.looper)

        lastSilencedState = false
        val cb = object : AudioManager.AudioRecordingCallback() {
            override fun onRecordingConfigChanged(configs: List<AudioRecordingConfiguration>) {
                val mine = configs.firstOrNull { it.clientAudioSessionId == sessionId } ?: return
                val silenced = mine.isClientSilenced
                if (silenced != lastSilencedState) {
                    lastSilencedState = silenced
                    onSilencedChanged(silenced)
                }
            }
        }
        recordingCallback = cb
        manager.registerAudioRecordingCallback(cb, handler)
    }

    companion object {
        const val DEFAULT_SAMPLE_RATE_HZ: Int = 16000
    }
}
