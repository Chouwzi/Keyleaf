package com.keyleaf.audioplayback

import androidx.media3.common.C
import androidx.media3.common.Player
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class KeyleafPlaybackServicePolicyTest {

    @Test
    fun configuresSpeechMediaAudioFocusAndBecomingNoisyHandling() {
        assertTrue(PlaybackSessionPolicy.HANDLE_AUDIO_FOCUS)
        assertTrue(PlaybackSessionPolicy.HANDLE_AUDIO_BECOMING_NOISY)
        assertEquals(C.USAGE_MEDIA, PlaybackSessionPolicy.AUDIO_USAGE)
        assertEquals(C.AUDIO_CONTENT_TYPE_SPEECH, PlaybackSessionPolicy.AUDIO_CONTENT_TYPE)

        val attrs = PlaybackSessionPolicy.buildAudioAttributes()
        assertEquals(C.USAGE_MEDIA, attrs.usage)
        assertEquals(C.AUDIO_CONTENT_TYPE_SPEECH, attrs.contentType)
    }

    @Test
    fun onTaskRemovedStopsWhenNotActivelyPlayingAndContinuesWhenPlaying() {
        // Active background playback -> keep service alive
        assertFalse(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = true,
                mediaItemCount = 1,
                playbackState = Player.STATE_READY,
            ),
        )
        assertFalse(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = true,
                mediaItemCount = 1,
                playbackState = Player.STATE_BUFFERING,
            ),
        )

        // Paused, idle, ended, or empty timeline -> stop cleanly
        assertTrue(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = false,
                mediaItemCount = 1,
                playbackState = Player.STATE_READY,
            ),
        )
        assertTrue(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = true,
                mediaItemCount = 0,
                playbackState = Player.STATE_READY,
            ),
        )
        assertTrue(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = true,
                mediaItemCount = 1,
                playbackState = Player.STATE_ENDED,
            ),
        )
        assertTrue(
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = true,
                mediaItemCount = 1,
                playbackState = Player.STATE_IDLE,
            ),
        )
    }

    @Test
    fun enforcesLeastPrivilegeMediaControllerAccessPolicy() {
        assertEquals(
            ControllerAccessTier.SELF_FULL,
            PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = "com.keyleaf.app",
                controllerUid = 10250,
                isSystemTrusted = false,
                appPackage = "com.keyleaf.app",
                appUid = 10250,
            ),
        )

        // Spoofed package name with wrong UID must NOT receive SELF_FULL
        assertEquals(
            ControllerAccessTier.REJECTED,
            PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = "com.keyleaf.app",
                controllerUid = 10999,
                isSystemTrusted = false,
                appPackage = "com.keyleaf.app",
                appUid = 10250,
            ),
        )

        // Trusted SystemUI / Bluetooth controller gets transport-only commands (NO media-item injection!)
        assertEquals(
            ControllerAccessTier.TRUSTED_TRANSPORT_ONLY,
            PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = "com.android.systemui",
                controllerUid = 1000,
                isSystemTrusted = true,
                appPackage = "com.keyleaf.app",
                appUid = 10250,
            ),
        )

        val externalCommands = PlaybackSessionPolicy.TRUSTED_EXTERNAL_COMMAND_IDS
        assertTrue(Player.COMMAND_PLAY_PAUSE in externalCommands)
        assertTrue(Player.COMMAND_STOP in externalCommands)
        assertTrue(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM in externalCommands)
        assertFalse(Player.COMMAND_SET_MEDIA_ITEM in externalCommands)
        assertFalse(Player.COMMAND_CHANGE_MEDIA_ITEMS in externalCommands)

        // Arbitrary untrusted third-party app is rejected fail-closed
        assertEquals(
            ControllerAccessTier.REJECTED,
            PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = "com.untrusted.thirdparty",
                controllerUid = 10888,
                isSystemTrusted = false,
                appPackage = "com.keyleaf.app",
                appUid = 10250,
            ),
        )

        // Allowed MediaItem URI schemes block cleartext http, javascript, data, and null
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUriScheme("file"))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUriScheme("content"))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUriScheme("https"))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUriScheme("HTTPS"))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUriScheme("http"))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUriScheme("javascript"))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUriScheme("data"))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUriScheme(null))
    }

    @Test
    fun appManifestDeclaresMediaPlaybackServiceWithPlayCompliantPermissions() {
        val manifestFile = locateAppManifest()
        assertTrue(manifestFile.exists(), "Expected AndroidManifest.xml at ${manifestFile.absolutePath}")
        val xml = manifestFile.readText(Charsets.UTF_8)

        // Play Vitals compliance: zero WAKE_LOCK or REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
        assertFalse(xml.contains("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"))
        assertFalse(xml.contains("android.permission.WAKE_LOCK"))

        // Required foreground media playback permission
        assertTrue(
            xml.contains("android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK"),
            "AndroidManifest.xml must declare FOREGROUND_SERVICE_MEDIA_PLAYBACK",
        )

        // Parse XML structurally to verify <service> attributes & intent-filter
        val factory = DocumentBuilderFactory.newInstance().apply {
            isNamespaceAware = true
        }
        val doc = factory.newDocumentBuilder().parse(manifestFile)
        val services = doc.getElementsByTagName("service")
        var playbackService: org.w3c.dom.Element? = null
        for (i in 0 until services.length) {
            val el = services.item(i) as? org.w3c.dom.Element ?: continue
            val name = el.getAttributeNS(ANDROID_NS, "name")
            if (name == "com.keyleaf.audioplayback.KeyleafPlaybackService") {
                playbackService = el
                break
            }
        }
        assertNotNull(playbackService, "KeyleafPlaybackService must be declared in AndroidManifest.xml")
        assertEquals("mediaPlayback", playbackService.getAttributeNS(ANDROID_NS, "foregroundServiceType"))
        assertEquals("true", playbackService.getAttributeNS(ANDROID_NS, "exported"))

        val actions = playbackService.getElementsByTagName("action")
        var hasMediaSessionAction = false
        for (i in 0 until actions.length) {
            val actionEl = actions.item(i) as? org.w3c.dom.Element ?: continue
            if (actionEl.getAttributeNS(ANDROID_NS, "name") == "androidx.media3.session.MediaSessionService") {
                hasMediaSessionAction = true
                break
            }
        }
        assertTrue(
            hasMediaSessionAction,
            "KeyleafPlaybackService must declare androidx.media3.session.MediaSessionService intent-filter",
        )
    }

    private fun locateAppManifest(): File {
        val cwd = File(System.getProperty("user.dir") ?: ".")
        val candidates = listOf(
            File(cwd, "../app/src/main/AndroidManifest.xml"),
            File(cwd, "app/src/main/AndroidManifest.xml"),
            File(cwd, "android-app/app/src/main/AndroidManifest.xml"),
        )
        return candidates.firstOrNull { it.exists() } ?: candidates.first()
    }

    companion object {
        private const val ANDROID_NS = "http://schemas.android.com/apk/res/android"
    }
}
