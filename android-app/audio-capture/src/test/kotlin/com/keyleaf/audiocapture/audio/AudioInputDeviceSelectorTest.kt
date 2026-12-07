package com.keyleaf.audiocapture.audio

import android.media.AudioManager
import com.keyleaf.core.model.CaptureSourceKind
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.util.regex.Pattern
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AudioInputDeviceSelectorTest {

    private class FakeAudioInputDeviceProvider(
        var bluetoothGranted: Boolean = true,
        var apiLevel: Int = 34,
        var devices: List<AudioInputDeviceDescriptor> = emptyList(),
        var throwOnList: Boolean = false,
    ) : AudioInputDeviceProvider {
        override fun isBluetoothConnectPermissionGranted(): Boolean = bluetoothGranted

        override fun listConnectedInputDevices(): List<AudioInputDeviceDescriptor> {
            if (throwOnList) throw SecurityException("Missing BLUETOOTH_CONNECT")
            return devices
        }

        override fun sdkInt(): Int = apiLevel
    }

    @Test
    fun alwaysOffersBuiltInMicrophoneDefaultAndFallsBackWhenNoExternalDevicesConnected() {
        val provider = FakeAudioInputDeviceProvider(devices = emptyList())
        val selector = AudioInputDeviceSelector(provider)

        val sources = selector.listAvailableSources()
        assertEquals(1, sources.size)
        assertEquals("mic_default", sources[0].id)
        assertEquals("Built-in microphone", sources[0].label)
        assertEquals(CaptureSourceKind.MIC, sources[0].kind)

        val defaultSelection = selector.resolveSource(null)
        assertEquals("mic_default", defaultSelection.sourceOption.id)
        assertNull(defaultSelection.deviceId)
        assertEquals(AudioInputTransport.BUILT_IN, defaultSelection.transport)
        assertFalse(defaultSelection.fellBackToBuiltIn)

        val unknownSelection = selector.resolveSource("ble_9999")
        assertEquals("mic_default", unknownSelection.sourceOption.id)
        assertNull(unknownSelection.deviceId)
        assertEquals(AudioInputTransport.BUILT_IN, unknownSelection.transport)
        assertTrue(unknownSelection.fellBackToBuiltIn)
    }

    @Test
    fun enumeratesOptInBleScoAndUsbHeadsetsWithExpectedIdsAndResolvesSelection() {
        val provider = FakeAudioInputDeviceProvider(
            bluetoothGranted = true,
            apiLevel = 34,
            devices = listOf(
                AudioInputDeviceDescriptor(deviceId = 101, transport = AudioInputTransport.BLE_HEADSET, productName = "Pixel Buds Pro"),
                AudioInputDeviceDescriptor(deviceId = 202, transport = AudioInputTransport.BLUETOOTH_SCO, productName = "Sony WH-1000XM5"),
                AudioInputDeviceDescriptor(deviceId = 303, transport = AudioInputTransport.USB_HEADSET, productName = "Studio USB Headset"),
                // Non-source output device and invalid ID must be ignored
                AudioInputDeviceDescriptor(deviceId = 404, transport = AudioInputTransport.USB_HEADSET, productName = "Speaker", isSource = false),
                AudioInputDeviceDescriptor(deviceId = 0, transport = AudioInputTransport.BLE_HEADSET, productName = "Invalid"),
            ),
        )
        val selector = AudioInputDeviceSelector(provider)

        val sources = selector.listAvailableSources()
        assertEquals(listOf("mic_default", "ble_101", "sco_202", "usb_303"), sources.map { it.id })
        assertEquals(
            listOf("Built-in microphone", "Pixel Buds Pro", "Sony WH-1000XM5", "Studio USB Headset"),
            sources.map { it.label },
        )

        val ble = selector.resolveSource("ble_101")
        assertEquals(101, ble.deviceId)
        assertEquals(AudioInputTransport.BLE_HEADSET, ble.transport)
        assertFalse(ble.fellBackToBuiltIn)

        val sco = selector.resolveSource("sco_202")
        assertEquals(202, sco.deviceId)
        assertEquals(AudioInputTransport.BLUETOOTH_SCO, sco.transport)
        assertFalse(sco.fellBackToBuiltIn)

        val usb = selector.resolveSource("usb_303")
        assertEquals(303, usb.deviceId)
        assertEquals(AudioInputTransport.USB_HEADSET, usb.transport)
        assertFalse(usb.fellBackToBuiltIn)
    }

    @Test
    fun handlesMissingBluetoothConnectPermissionOnApi31PlusWithoutCrashingAndKeepsUsb() {
        val provider = FakeAudioInputDeviceProvider(
            bluetoothGranted = false,
            apiLevel = 34,
            devices = listOf(
                AudioInputDeviceDescriptor(deviceId = 11, transport = AudioInputTransport.BLE_HEADSET, productName = "AirPods"),
                AudioInputDeviceDescriptor(deviceId = 22, transport = AudioInputTransport.BLUETOOTH_SCO, productName = "HandsFree"),
                AudioInputDeviceDescriptor(deviceId = 33, transport = AudioInputTransport.USB_HEADSET, productName = "USB Mic"),
            ),
        )
        val selector = AudioInputDeviceSelector(provider)

        // BLE & SCO gated off when BLUETOOTH_CONNECT not granted; built-in & USB still work
        val sources = selector.listAvailableSources()
        assertEquals(listOf("mic_default", "usb_33"), sources.map { it.id })

        // Requesting BLE or SCO without permission falls back cleanly to mic_default
        val bleFallback = selector.resolveSource("ble_11")
        assertEquals("mic_default", bleFallback.sourceOption.id)
        assertNull(bleFallback.deviceId)
        assertTrue(bleFallback.fellBackToBuiltIn)

        val scoFallback = selector.resolveSource("sco_22")
        assertEquals("mic_default", scoFallback.sourceOption.id)
        assertTrue(scoFallback.fellBackToBuiltIn)

        // USB still resolves cleanly
        val usbSelected = selector.resolveSource("usb_33")
        assertEquals("usb_33", usbSelected.sourceOption.id)
        assertEquals(33, usbSelected.deviceId)
        assertFalse(usbSelected.fellBackToBuiltIn)

        // OS SecurityException during enumeration also falls back cleanly with zero crash
        provider.throwOnList = true
        assertEquals(listOf("mic_default"), selector.listAvailableSources().map { it.id })
        assertTrue(selector.resolveSource("usb_33").fellBackToBuiltIn)
    }

    @Test
    fun gatesBleHeadsetBehindApi31WhileAllowingScoOnApi29And30() {
        val provider = FakeAudioInputDeviceProvider(
            bluetoothGranted = false, // Pre-API 31 does not use runtime BLUETOOTH_CONNECT
            apiLevel = 30,
            devices = listOf(
                AudioInputDeviceDescriptor(deviceId = 10, transport = AudioInputTransport.BLE_HEADSET, productName = "LE Buds"),
                AudioInputDeviceDescriptor(deviceId = 20, transport = AudioInputTransport.BLUETOOTH_SCO, productName = "Classic Headset"),
            ),
        )
        val selector = AudioInputDeviceSelector(provider)

        assertEquals(listOf("mic_default", "sco_20"), selector.listAvailableSources().map { it.id })
        assertTrue(selector.resolveSource("ble_10").fellBackToBuiltIn)
        assertFalse(selector.resolveSource("sco_20").fellBackToBuiltIn)
    }

    @Test
    fun fallsBackToBuiltInCleanlyWhenSelectedHeadsetDisconnects() {
        val provider = FakeAudioInputDeviceProvider(
            bluetoothGranted = true,
            apiLevel = 35,
            devices = listOf(
                AudioInputDeviceDescriptor(deviceId = 77, transport = AudioInputTransport.BLE_HEADSET, productName = "Galaxy Buds"),
            ),
        )
        val selector = AudioInputDeviceSelector(provider)

        assertEquals(77, selector.resolveSource("ble_77").deviceId)
        assertFalse(selector.resolveSource("ble_77").fellBackToBuiltIn)

        // Headset disconnects
        provider.devices = emptyList()
        val afterDisconnect = selector.resolveSource("ble_77")
        assertEquals("mic_default", afterDisconnect.sourceOption.id)
        assertNull(afterDisconnect.deviceId)
        assertEquals(AudioInputTransport.BUILT_IN, afterDisconnect.transport)
        assertTrue(afterDisconnect.fellBackToBuiltIn)
    }

    @Test
    fun stripsEmojisAndRejectsBannedJargonInDeviceLabels() {
        val provider = FakeAudioInputDeviceProvider(
            bluetoothGranted = true,
            apiLevel = 35,
            devices = listOf(
                AudioInputDeviceDescriptor(deviceId = 1, transport = AudioInputTransport.BLE_HEADSET, productName = null),
                AudioInputDeviceDescriptor(deviceId = 2, transport = AudioInputTransport.BLUETOOTH_SCO, productName = "   "),
                AudioInputDeviceDescriptor(deviceId = 3, transport = AudioInputTransport.USB_HEADSET, productName = ""),
                AudioInputDeviceDescriptor(deviceId = 4, transport = AudioInputTransport.BLE_HEADSET, productName = "\uD83C\uDFA7 Studio Buds \uD83D\uDD25"),
                AudioInputDeviceDescriptor(deviceId = 5, transport = AudioInputTransport.BLUETOOTH_SCO, productName = "Opus PCM Codec Mic"),
                AudioInputDeviceDescriptor(deviceId = 6, transport = AudioInputTransport.USB_HEADSET, productName = "VAD Buffer 16 kHz"),
                AudioInputDeviceDescriptor(deviceId = 7, transport = AudioInputTransport.BLE_HEADSET, productName = "BLE SCO Device"),
                AudioInputDeviceDescriptor(deviceId = 8, transport = AudioInputTransport.USB_HEADSET, productName = "WebRTC Loopback Pipeline"),
                AudioInputDeviceDescriptor(deviceId = 9, transport = AudioInputTransport.BLE_HEADSET, productName = "WASM Worker Telemetry"),
            ),
        )
        val selector = AudioInputDeviceSelector(provider)
        val sources = selector.listAvailableSources()

        val labelById = sources.associate { it.id to it.label }
        assertEquals("Built-in microphone", labelById["mic_default"])
        assertEquals("Wireless headset", labelById["ble_1"])
        assertEquals("Bluetooth headset", labelById["sco_2"])
        assertEquals("USB headset", labelById["usb_3"])
        assertEquals("Studio Buds", labelById["ble_4"])
        assertEquals("Bluetooth headset", labelById["sco_5"])
        assertEquals("USB headset", labelById["usb_6"])
        assertEquals("Wireless headset", labelById["ble_7"])
        assertEquals("USB headset", labelById["usb_8"])
        assertEquals("Wireless headset", labelById["ble_9"])

        val canonicalUxFile = locateCanonicalUxRulesFile()
        assertTrue(canonicalUxFile.exists(), "Expected canonical ux-rules.json at ${canonicalUxFile.absolutePath}")
        val uxRoot = Json.parseToJsonElement(canonicalUxFile.readText(Charsets.UTF_8)).jsonObject
        val jargonEntries = uxRoot["bannedJargon"]!!.jsonArray
        assertTrue(jargonEntries.size >= 90, "Expected >= 90 canonical bannedJargon rules")
        val canonicalJargon = jargonEntries.map { entry ->
            val obj = entry.jsonObject
            val term = obj["term"]!!.jsonPrimitive.content
            val source = obj["source"]!!.jsonPrimitive.content
            val flags = if (obj["flags"]!!.jsonPrimitive.content.contains('i')) Pattern.CASE_INSENSITIVE else 0
            term to Pattern.compile(source, flags)
        } + listOf(
            "BLE" to Pattern.compile("""\bBLE\b""", Pattern.CASE_INSENSITIVE),
            "SCO" to Pattern.compile("""\bSCO\b""", Pattern.CASE_INSENSITIVE),
        )
        val emojiSource = uxRoot["bannedEmoji"]!!.jsonObject["source"]!!.jsonPrimitive.content
            .replace(Regex("""\\u\{([0-9A-Fa-f]+)\}""")) { "\\x{${it.groupValues[1]}}" }
        val canonicalEmoji = Pattern.compile(emojiSource)

        val allLabelsToCheck = sources.map { it.label } + listOf(
            AudioInputDeviceSelector.DEFAULT_SOURCE_LABEL,
            AudioInputDeviceSelector.FALLBACK_BLE_LABEL,
            AudioInputDeviceSelector.FALLBACK_SCO_LABEL,
            AudioInputDeviceSelector.FALLBACK_USB_LABEL,
        )
        for (label in allLabelsToCheck) {
            assertTrue(label.isNotBlank())
            for ((term, pattern) in canonicalJargon) {
                assertFalse(pattern.matcher(label).find(), "Banned jargon '$term' in '$label'")
            }
            assertFalse(canonicalEmoji.matcher(label).find(), "Banned emoji in label '$label'")
        }
    }

    @Test
    fun truncatesLongProductNameWithoutSplittingTrailingUtf16SurrogatePair() {
        // 47 ASCII chars + 1 supplementary CJK Extension B char (U+20000 = 2 UTF-16 code units, indices 47..48)
        val prefix47 = "A".repeat(47)
        val supplementary = "\uD840\uDC00"
        val raw = prefix47 + supplementary
        assertEquals(49, raw.length)

        val sanitized = AudioInputDeviceSelector.sanitizeProductName(raw)
        assertEquals(47, sanitized.length)
        assertEquals(prefix47, sanitized)
        assertFalse(Character.isHighSurrogate(sanitized.last()), "Truncated label must not end with unpaired high surrogate")
    }

    @Test
    fun bluetoothRouteControllerOpensCommunicationChannelOnApi31PlusAndTearsDownToModeNormal() {
        val events = mutableListOf<String>()
        var allowSetComm = true
        val port = object : AudioCommunicationRoutePort {
            override fun sdkInt(): Int = 34
            override fun setAudioMode(mode: Int) { events.add("mode:$mode") }
            override fun setCommunicationDevice(deviceId: Int, transport: AudioInputTransport): Boolean {
                events.add("setComm:$deviceId:$transport")
                return allowSetComm
            }
            override fun clearCommunicationDevice() { events.add("clearComm") }
            override fun startBluetoothSco() { events.add("startSco") }
            override fun stopBluetoothSco() { events.add("stopSco") }
        }
        val controller = BluetoothAudioRouteController(port)

        // Built-in & USB do NOT touch communication mode
        assertFalse(
            controller.activateForSelection(
                SelectedAudioInput(AudioInputDeviceSelector.BUILT_IN_SOURCE, null, AudioInputTransport.BUILT_IN, false),
            ),
        )
        assertFalse(
            controller.activateForSelection(
                SelectedAudioInput(
                    com.keyleaf.core.model.CaptureSourceOption("usb_5", "USB headset", CaptureSourceKind.MIC),
                    5,
                    AudioInputTransport.USB_HEADSET,
                    false,
                ),
            ),
        )
        assertTrue(events.isEmpty())

        // BLE headset activates MODE_IN_COMMUNICATION + setCommunicationDevice and tears down cleanly
        val bleSelected = SelectedAudioInput(
            com.keyleaf.core.model.CaptureSourceOption("ble_42", "Pixel Buds", CaptureSourceKind.MIC),
            42,
            AudioInputTransport.BLE_HEADSET,
            false,
        )
        assertTrue(controller.activateForSelection(bleSelected))
        assertTrue(controller.isBluetoothRouteActive)
        assertEquals(
            listOf("mode:${AudioManager.MODE_IN_COMMUNICATION}", "setComm:42:BLE_HEADSET"),
            events,
        )

        events.clear()
        controller.deactivate()
        assertFalse(controller.isBluetoothRouteActive)
        assertEquals(listOf("clearComm", "mode:${AudioManager.MODE_NORMAL}"), events)

        // Idempotent second deactivate is a safe no-op
        events.clear()
        controller.deactivate()
        assertTrue(events.isEmpty())

        // Failed setCommunicationDevice rolls back immediately to MODE_NORMAL
        allowSetComm = false
        assertFalse(controller.activateForSelection(bleSelected))
        assertFalse(controller.isBluetoothRouteActive)
        assertEquals(
            listOf(
                "mode:${AudioManager.MODE_IN_COMMUNICATION}",
                "setComm:42:BLE_HEADSET",
                "clearComm",
                "mode:${AudioManager.MODE_NORMAL}",
            ),
            events,
        )
    }

    @Test
    fun bluetoothRouteControllerUsesLegacyScoOnApi29And30AndRestoresModeNormal() {
        val events = mutableListOf<String>()
        val port = object : AudioCommunicationRoutePort {
            override fun sdkInt(): Int = 30
            override fun setAudioMode(mode: Int) { events.add("mode:$mode") }
            override fun setCommunicationDevice(deviceId: Int, transport: AudioInputTransport): Boolean {
                events.add("setComm:$deviceId")
                return true
            }
            override fun clearCommunicationDevice() { events.add("clearComm") }
            override fun startBluetoothSco() { events.add("startSco") }
            override fun stopBluetoothSco() { events.add("stopSco") }
        }
        val controller = BluetoothAudioRouteController(port)

        // BLE is rejected on API 30
        assertFalse(
            controller.activateForSelection(
                SelectedAudioInput(
                    com.keyleaf.core.model.CaptureSourceOption("ble_1", "Wireless headset", CaptureSourceKind.MIC),
                    1,
                    AudioInputTransport.BLE_HEADSET,
                    false,
                ),
            ),
        )
        assertTrue(events.isEmpty())

        // SCO activates MODE_IN_COMMUNICATION + startBluetoothSco and tears down via stopBluetoothSco + MODE_NORMAL
        val scoSelected = SelectedAudioInput(
            com.keyleaf.core.model.CaptureSourceOption("sco_7", "Bluetooth headset", CaptureSourceKind.MIC),
            7,
            AudioInputTransport.BLUETOOTH_SCO,
            false,
        )
        assertTrue(controller.activateForSelection(scoSelected))
        assertTrue(controller.isBluetoothRouteActive)
        assertEquals(listOf("mode:${AudioManager.MODE_IN_COMMUNICATION}", "startSco"), events)

        events.clear()
        controller.deactivate()
        assertFalse(controller.isBluetoothRouteActive)
        assertEquals(listOf("stopSco", "mode:${AudioManager.MODE_NORMAL}"), events)
    }

    private fun locateCanonicalUxRulesFile(): File {
        val cwd = File(System.getProperty("user.dir") ?: ".")
        val candidates = listOf(
            File(cwd, "../../contracts/lexicon/ux-rules.json"),
            File(cwd, "../contracts/lexicon/ux-rules.json"),
            File(cwd, "contracts/lexicon/ux-rules.json"),
        )
        return candidates.firstOrNull { it.exists() } ?: candidates.first()
    }
}
