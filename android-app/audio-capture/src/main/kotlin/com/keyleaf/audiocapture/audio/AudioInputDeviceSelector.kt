package com.keyleaf.audiocapture.audio

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import com.keyleaf.core.model.CaptureProjection
import com.keyleaf.core.model.CaptureSourceKind
import com.keyleaf.core.model.CaptureSourceOption

enum class AudioInputTransport {
    BUILT_IN,
    BLE_HEADSET,
    BLUETOOTH_SCO,
    USB_HEADSET,
}

data class AudioInputDeviceDescriptor(
    val deviceId: Int,
    val transport: AudioInputTransport,
    val productName: String? = null,
    val isSource: Boolean = true,
)

data class SelectedAudioInput(
    val sourceOption: CaptureSourceOption,
    val deviceId: Int?,
    val transport: AudioInputTransport,
    val fellBackToBuiltIn: Boolean,
)

/**
 * Pure JVM-testable seam abstracting Android [AudioManager] input device enumeration
 * and runtime `BLUETOOTH_CONNECT` permission checks.
 */
interface AudioInputDeviceProvider {
    fun isBluetoothConnectPermissionGranted(): Boolean

    fun listConnectedInputDevices(): List<AudioInputDeviceDescriptor>

    fun sdkInt(): Int = Build.VERSION.SDK_INT
}

/**
 * Android [AudioManager]-backed implementation of [AudioInputDeviceProvider].
 * Always fails safely (returns empty external list) on missing permissions or OS errors.
 */
class AndroidAudioInputDeviceProvider(
    context: Context,
) : AudioInputDeviceProvider {

    private val appContext: Context = context.applicationContext
    private val audioManager: AudioManager? = appContext.getSystemService(AudioManager::class.java)

    override fun sdkInt(): Int = Build.VERSION.SDK_INT

    override fun isBluetoothConnectPermissionGranted(): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true
        }
        return runCatching {
            appContext.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) ==
                PackageManager.PERMISSION_GRANTED
        }.getOrDefault(false)
    }

    override fun listConnectedInputDevices(): List<AudioInputDeviceDescriptor> {
        val manager = audioManager ?: return emptyList()
        val canUseBluetooth = isBluetoothConnectPermissionGranted()
        return runCatching {
            manager.getDevices(AudioManager.GET_DEVICES_INPUTS)
                .mapNotNull { info ->
                    if (!info.isSource || info.id <= 0) return@mapNotNull null
                    val transport = mapDeviceTypeToTransport(
                        deviceType = info.type,
                        sdkInt = Build.VERSION.SDK_INT,
                        canUseBluetooth = canUseBluetooth,
                    ) ?: return@mapNotNull null
                    AudioInputDeviceDescriptor(
                        deviceId = info.id,
                        transport = transport,
                        productName = info.productName?.toString(),
                        isSource = info.isSource,
                    )
                }
        }.getOrElse { emptyList() }
    }

    internal fun findAndroidInputDevice(
        deviceId: Int,
        transport: AudioInputTransport,
    ): AudioDeviceInfo? {
        if (deviceId <= 0 || transport == AudioInputTransport.BUILT_IN) return null
        val manager = audioManager ?: return null
        val canUseBluetooth = isBluetoothConnectPermissionGranted()
        if (
            (transport == AudioInputTransport.BLE_HEADSET || transport == AudioInputTransport.BLUETOOTH_SCO) &&
            !canUseBluetooth
        ) {
            return null
        }
        return runCatching {
            manager.getDevices(AudioManager.GET_DEVICES_INPUTS).firstOrNull { info ->
                info.isSource &&
                    info.id == deviceId &&
                    mapDeviceTypeToTransport(
                        deviceType = info.type,
                        sdkInt = Build.VERSION.SDK_INT,
                        canUseBluetooth = canUseBluetooth,
                    ) == transport
            }
        }.getOrNull()
    }

    companion object {
        internal fun mapDeviceTypeToTransport(
            deviceType: Int,
            sdkInt: Int,
            canUseBluetooth: Boolean,
        ): AudioInputTransport? = when {
            deviceType == AudioDeviceInfo.TYPE_USB_HEADSET -> AudioInputTransport.USB_HEADSET
            deviceType == AudioDeviceInfo.TYPE_BLUETOOTH_SCO && canUseBluetooth ->
                AudioInputTransport.BLUETOOTH_SCO
            sdkInt >= Build.VERSION_CODES.S &&
                deviceType == AudioDeviceInfo.TYPE_BLE_HEADSET &&
                canUseBluetooth -> AudioInputTransport.BLE_HEADSET
            else -> null
        }
    }
}

/**
 * Opt-in capture input source selector supporting built-in microphone (`mic_default`),
 * Bluetooth LE Audio headsets (`ble_<id>`, API 31+), Bluetooth SCO headsets (`sco_<id>`),
 * and USB headsets (`usb_<id>`).
 *
 * Guarantees:
 * - `mic_default` ("Built-in microphone") is always offered as the primary fallback.
 * - Missing `BLUETOOTH_CONNECT` permission (API 31+), disconnected headsets, or unknown IDs
 *   never crash and always fall back cleanly to `mic_default`.
 * - All labels are plain-language, emoji-free, and free of banned internal jargon.
 */
class AudioInputDeviceSelector(
    private val provider: AudioInputDeviceProvider,
) {
    constructor(context: Context) : this(AndroidAudioInputDeviceProvider(context.applicationContext))

    fun listAvailableSources(): List<CaptureSourceOption> {
        val sources = mutableListOf(BUILT_IN_SOURCE)
        val seenIds = linkedSetOf(DEFAULT_SOURCE_ID)

        for (device in permittedConnectedExternalDevices()) {
            val sourceId = formatSourceId(device.transport, device.deviceId) ?: continue
            if (seenIds.add(sourceId)) {
                sources.add(
                    CaptureSourceOption(
                        id = sourceId,
                        label = formatSafeLabel(device.transport, device.productName),
                        kind = CaptureSourceKind.MIC,
                    ),
                )
            }
        }
        return sources
    }

    fun resolveSource(requestedSourceId: String?): SelectedAudioInput {
        val trimmed = requestedSourceId?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed == DEFAULT_SOURCE_ID) {
            return SelectedAudioInput(
                sourceOption = BUILT_IN_SOURCE,
                deviceId = null,
                transport = AudioInputTransport.BUILT_IN,
                fellBackToBuiltIn = false,
            )
        }

        val match = permittedConnectedExternalDevices().firstOrNull { device ->
            formatSourceId(device.transport, device.deviceId) == trimmed
        }
        if (match != null) {
            return SelectedAudioInput(
                sourceOption = CaptureSourceOption(
                    id = trimmed,
                    label = formatSafeLabel(match.transport, match.productName),
                    kind = CaptureSourceKind.MIC,
                ),
                deviceId = match.deviceId,
                transport = match.transport,
                fellBackToBuiltIn = false,
            )
        }

        return SelectedAudioInput(
            sourceOption = BUILT_IN_SOURCE,
            deviceId = null,
            transport = AudioInputTransport.BUILT_IN,
            fellBackToBuiltIn = true,
        )
    }

    private fun permittedConnectedExternalDevices(): List<AudioInputDeviceDescriptor> {
        val sdkInt = runCatching { provider.sdkInt() }.getOrDefault(Build.VERSION_CODES.Q)
        val canUseBluetooth = sdkInt < API_31_S ||
            runCatching { provider.isBluetoothConnectPermissionGranted() }.getOrDefault(false)
        val rawDevices = runCatching { provider.listConnectedInputDevices() }.getOrElse { emptyList() }

        return rawDevices.filter { device ->
            if (!device.isSource || device.deviceId <= 0) {
                false
            } else {
                when (device.transport) {
                    AudioInputTransport.BUILT_IN -> false
                    AudioInputTransport.USB_HEADSET -> true
                    AudioInputTransport.BLUETOOTH_SCO -> canUseBluetooth
                    AudioInputTransport.BLE_HEADSET -> sdkInt >= API_31_S && canUseBluetooth
                }
            }
        }
    }

    companion object {
        const val DEFAULT_SOURCE_ID: String = CaptureProjection.DEFAULT_MIC_SOURCE_ID
        const val DEFAULT_SOURCE_LABEL: String = "Built-in microphone"
        const val BLE_PREFIX: String = "ble_"
        const val SCO_PREFIX: String = "sco_"
        const val USB_PREFIX: String = "usb_"

        const val FALLBACK_BLE_LABEL: String = "Wireless headset"
        const val FALLBACK_SCO_LABEL: String = "Bluetooth headset"
        const val FALLBACK_USB_LABEL: String = "USB headset"

        private const val API_31_S: Int = 31
        private const val MAX_LABEL_LENGTH: Int = 48

        val BUILT_IN_SOURCE: CaptureSourceOption = CaptureSourceOption(
            id = DEFAULT_SOURCE_ID,
            label = DEFAULT_SOURCE_LABEL,
            kind = CaptureSourceKind.MIC,
        )

        private val BANNED_LABEL_TERMS: List<Regex> = listOf(
            Regex("""\bVAD\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSilero\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOpus\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOgg\b""", RegexOption.IGNORE_CASE),
            Regex("""\bPCM\b""", RegexOption.IGNORE_CASE),
            Regex("""\bCodecs?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBitrate\b""", RegexOption.IGNORE_CASE),
            Regex("""\bkHz\b""", RegexOption.IGNORE_CASE),
            Regex("""\bdBFS\b""", RegexOption.IGNORE_CASE),
            Regex("""\bRMS\b""", RegexOption.IGNORE_CASE),
            Regex("""\bHPF\b""", RegexOption.IGNORE_CASE),
            Regex("""\bAGC\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBuffers?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bMuxer\b""", RegexOption.IGNORE_CASE),
            Regex("""\bChunks?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSegments?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOutbox\b""", RegexOption.IGNORE_CASE),
            Regex("""\bTokens?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBearer\b""", RegexOption.IGNORE_CASE),
            Regex("""\bAPI\s+Key\b""", RegexOption.IGNORE_CASE),
            Regex("""\bEndpoints?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bJSON\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSchema\b""", RegexOption.IGNORE_CASE),
            Regex("""\bPayloads?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bExceptions?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bTimeouts?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bTLS\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSSL\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBridge\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSQLite\b""", RegexOption.IGNORE_CASE),
            Regex("""\bFTS5\b""", RegexOption.IGNORE_CASE),
            Regex("""\bLoopback\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWebRTC\b""", RegexOption.IGNORE_CASE),
            Regex("""\bPipeline\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWorker\b""", RegexOption.IGNORE_CASE),
            Regex("""\bDaemon\b""", RegexOption.IGNORE_CASE),
            Regex("""\bTelemetry\b""", RegexOption.IGNORE_CASE),
            Regex("""\bFallback\b""", RegexOption.IGNORE_CASE),
            Regex("""\bLatency\b""", RegexOption.IGNORE_CASE),
            Regex("""\bRPC\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWebSocket\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSubframe\b""", RegexOption.IGNORE_CASE),
            Regex("""\bWASM\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBLE\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSCO\b""", RegexOption.IGNORE_CASE),
        )

        fun formatSourceId(transport: AudioInputTransport, deviceId: Int): String? {
            if (deviceId <= 0) return null
            return when (transport) {
                AudioInputTransport.BUILT_IN -> DEFAULT_SOURCE_ID
                AudioInputTransport.BLE_HEADSET -> "$BLE_PREFIX$deviceId"
                AudioInputTransport.BLUETOOTH_SCO -> "$SCO_PREFIX$deviceId"
                AudioInputTransport.USB_HEADSET -> "$USB_PREFIX$deviceId"
            }
        }

        fun formatSafeLabel(transport: AudioInputTransport, rawProductName: String?): String {
            val fallback = when (transport) {
                AudioInputTransport.BUILT_IN -> DEFAULT_SOURCE_LABEL
                AudioInputTransport.BLE_HEADSET -> FALLBACK_BLE_LABEL
                AudioInputTransport.BLUETOOTH_SCO -> FALLBACK_SCO_LABEL
                AudioInputTransport.USB_HEADSET -> FALLBACK_USB_LABEL
            }
            if (transport == AudioInputTransport.BUILT_IN) {
                return DEFAULT_SOURCE_LABEL
            }
            val cleaned = sanitizeProductName(rawProductName)
            if (cleaned.isEmpty()) {
                return fallback
            }
            if (BANNED_LABEL_TERMS.any { it.containsMatchIn(cleaned) }) {
                return fallback
            }
            return cleaned
        }

        internal fun sanitizeProductName(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            val sb = StringBuilder(raw.length)
            var index = 0
            while (index < raw.length) {
                val cp = raw.codePointAt(index)
                index += Character.charCount(cp)
                if (isDisallowedCodePoint(cp)) {
                    continue
                }
                if (Character.isWhitespace(cp)) {
                    sb.append(' ')
                } else {
                    sb.appendCodePoint(cp)
                }
            }
            val collapsed = sb.toString().trim().replace(Regex("""\s+"""), " ")
            if (collapsed.length <= MAX_LABEL_LENGTH) {
                return collapsed
            }
            var end = MAX_LABEL_LENGTH
            if (end > 0 && Character.isHighSurrogate(collapsed[end - 1])) {
                end -= 1
            }
            return collapsed.substring(0, end).trim()
        }

        private fun isDisallowedCodePoint(cp: Int): Boolean =
            cp < 0x20 ||
                cp == 0x7F ||
                cp == 0xFE0E ||
                cp == 0xFE0F ||
                cp == 0x200D ||
                cp in 0x200B..0x200F ||
                cp in 0x202A..0x202E ||
                cp in 0x2060..0x206F ||
                cp in 0x2300..0x23FF ||
                cp in 0x2600..0x27BF ||
                cp in 0x2B00..0x2BFF ||
                cp == 0x2139 ||
                cp == 0x25B6 ||
                cp == 0x2193 ||
                cp == 0x2570 ||
                cp in 0x1F1E6..0x1F1FF ||
                cp in 0x1F300..0x1FAFF ||
                cp in 0xE0000..0xE007F
    }
}

/**
 * JVM-testable seam abstracting Android [AudioManager] communication mode and Bluetooth
 * SCO/BLE voice-link lifecycle (`setCommunicationDevice` on API 31+ / `startBluetoothSco` on API 29-30).
 */
interface AudioCommunicationRoutePort {
    fun sdkInt(): Int = Build.VERSION.SDK_INT
    fun setAudioMode(mode: Int)
    fun setCommunicationDevice(deviceId: Int, transport: AudioInputTransport): Boolean
    fun clearCommunicationDevice()
    fun startBluetoothSco()
    fun stopBluetoothSco()
}

class AndroidAudioCommunicationRoutePort(
    context: Context,
    private val deviceProvider: AndroidAudioInputDeviceProvider,
) : AudioCommunicationRoutePort {

    private val audioManager: AudioManager? =
        context.applicationContext.getSystemService(AudioManager::class.java)

    override fun sdkInt(): Int = Build.VERSION.SDK_INT

    override fun setAudioMode(mode: Int) {
        val manager = audioManager ?: return
        runCatching { manager.mode = mode }
    }

    override fun setCommunicationDevice(deviceId: Int, transport: AudioInputTransport): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return false
        if (!deviceProvider.isBluetoothConnectPermissionGranted()) return false
        val manager = audioManager ?: return false
        val targetType = when (transport) {
            AudioInputTransport.BLE_HEADSET -> AudioDeviceInfo.TYPE_BLE_HEADSET
            AudioInputTransport.BLUETOOTH_SCO -> AudioDeviceInfo.TYPE_BLUETOOTH_SCO
            else -> return false
        }
        val inputDevice = deviceProvider.findAndroidInputDevice(deviceId, transport)
        val inputName = inputDevice?.productName?.toString()
        val commDevice = runCatching {
            val available = manager.availableCommunicationDevices.filter { it.type == targetType }
            available.firstOrNull { it.id == deviceId }
                ?: inputName?.let { name -> available.firstOrNull { it.productName?.toString() == name } }
                ?: available.firstOrNull()
        }.getOrNull() ?: return false
        return runCatching { manager.setCommunicationDevice(commDevice) }.getOrDefault(false)
    }

    override fun clearCommunicationDevice() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return
        val manager = audioManager ?: return
        runCatching { manager.clearCommunicationDevice() }
    }

    @Suppress("DEPRECATION")
    override fun startBluetoothSco() {
        val manager = audioManager ?: return
        manager.startBluetoothSco()
        manager.isBluetoothScoOn = true
    }

    @Suppress("DEPRECATION")
    override fun stopBluetoothSco() {
        val manager = audioManager ?: return
        runCatching { manager.isBluetoothScoOn = false }
        runCatching { manager.stopBluetoothSco() }
    }
}

/**
 * Coordinates Android Bluetooth SCO / LE Audio communication channel setup and guaranteed
 * teardown back to [AudioManager.MODE_NORMAL].
 */
class BluetoothAudioRouteController(
    private val port: AudioCommunicationRoutePort,
) {
    private val routeLock = Any()
    private var activeBluetoothTransport: AudioInputTransport? = null

    val isBluetoothRouteActive: Boolean
        get() = synchronized(routeLock) { activeBluetoothTransport != null }

    fun activateForSelection(selected: SelectedAudioInput): Boolean = synchronized(routeLock) {
        if (activeBluetoothTransport != null) {
            deactivateLocked()
        }
        val deviceId = selected.deviceId ?: return@synchronized false
        val transport = selected.transport
        if (transport != AudioInputTransport.BLE_HEADSET && transport != AudioInputTransport.BLUETOOTH_SCO) {
            return@synchronized false
        }

        val sdk = runCatching { port.sdkInt() }.getOrDefault(Build.VERSION.SDK_INT)
        if (sdk < API_31_S && transport == AudioInputTransport.BLE_HEADSET) {
            return@synchronized false
        }

        val modeSet = runCatching {
            port.setAudioMode(AudioManager.MODE_IN_COMMUNICATION)
            true
        }.getOrDefault(false)
        if (!modeSet) {
            return@synchronized false
        }

        val activated = if (sdk >= API_31_S) {
            runCatching { port.setCommunicationDevice(deviceId, transport) }.getOrDefault(false)
        } else {
            runCatching {
                port.startBluetoothSco()
                true
            }.getOrDefault(false)
        }

        if (!activated) {
            if (sdk >= API_31_S) {
                runCatching { port.clearCommunicationDevice() }
            } else {
                runCatching { port.stopBluetoothSco() }
            }
            runCatching { port.setAudioMode(AudioManager.MODE_NORMAL) }
            return@synchronized false
        }

        activeBluetoothTransport = transport
        true
    }

    fun deactivate() = synchronized(routeLock) {
        if (activeBluetoothTransport == null) return@synchronized
        deactivateLocked()
    }

    private fun deactivateLocked() {
        activeBluetoothTransport = null
        val sdk = runCatching { port.sdkInt() }.getOrDefault(Build.VERSION.SDK_INT)
        if (sdk >= API_31_S) {
            runCatching { port.clearCommunicationDevice() }
        } else {
            runCatching { port.stopBluetoothSco() }
        }
        runCatching { port.setAudioMode(AudioManager.MODE_NORMAL) }
    }

    companion object {
        private const val API_31_S: Int = 31
    }
}
