package com.keyleaf.audiocapture.audio

import com.keyleaf.core.model.CaptureSourceKind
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

        val bannedJargon = listOf(
            Regex("""\bVAD\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOpus\b""", RegexOption.IGNORE_CASE),
            Regex("""\bOgg\b""", RegexOption.IGNORE_CASE),
            Regex("""\bPCM\b""", RegexOption.IGNORE_CASE),
            Regex("""\bCodecs?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bkHz\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBuffers?\b""", RegexOption.IGNORE_CASE),
            Regex("""\bBLE\b""", RegexOption.IGNORE_CASE),
            Regex("""\bSCO\b""", RegexOption.IGNORE_CASE),
            Regex("""\bToken\b""", RegexOption.IGNORE_CASE),
            Regex("""\bJSON\b""", RegexOption.IGNORE_CASE),
            Regex("""\bChunk\b""", RegexOption.IGNORE_CASE),
        )
        for (source in sources) {
            assertTrue(source.label.isNotBlank())
            for (pattern in bannedJargon) {
                assertFalse(pattern.containsMatchIn(source.label), "Banned jargon $pattern in '${source.label}'")
            }
            assertFalse(
                source.label.codePoints().anyMatch { cp ->
                    cp in 0x1F300..0x1FAFF || cp in 0x2600..0x27BF || cp == 0xFE0F || cp == 0x200D
                },
                "Emoji found in label '${source.label}'",
            )
        }
    }
}
