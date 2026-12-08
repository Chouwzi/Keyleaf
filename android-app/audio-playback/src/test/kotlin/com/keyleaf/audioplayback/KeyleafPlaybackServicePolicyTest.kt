package com.keyleaf.audioplayback

import android.app.PendingIntent
import android.content.Intent
import androidx.media3.common.C
import androidx.media3.common.Player
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertTrue

class KeyleafPlaybackServicePolicyTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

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

        // Strict file:// path containment inside app filesDir / cacheDir
        val filesDir = tempFolder.newFolder("files")
        val cacheDir = tempFolder.newFolder("cache")
        val siblingEvilDir = tempFolder.newFolder("files_evil")
        val lectureFile = File(filesDir, "lectures/lec1.ogg").apply { parentFile?.mkdirs(); writeBytes(byteArrayOf(1)) }
        val cachedFile = File(cacheDir, "chunk.ogg").apply { writeBytes(byteArrayOf(1)) }
        val siblingFile = File(siblingEvilDir, "steal.ogg").apply { writeBytes(byteArrayOf(1)) }
        val allowedRoots = listOf(filesDir, cacheDir)

        assertTrue(PlaybackSessionPolicy.isAllowedMediaUri("file", lectureFile.absolutePath, allowedRoots))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUri("file", cachedFile.absolutePath, allowedRoots))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUri("https", "/v1/audio/lec1", allowedRoots))
        assertTrue(PlaybackSessionPolicy.isAllowedMediaUri("content", "/media/1", allowedRoots))

        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("file", siblingFile.absolutePath, allowedRoots))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("file", "${filesDir.absolutePath}/lectures/../../etc/passwd", allowedRoots))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("file", filesDir.absolutePath, allowedRoots))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("file", "${lectureFile.absolutePath}\u0000.ogg", allowedRoots))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("file", "", allowedRoots))
        assertFalse(PlaybackSessionPolicy.isAllowedMediaUri("http", "http://evil.example/a.ogg", allowedRoots))
    }

    @Test
    fun appManifestDeclaresMediaPlaybackServiceWithPlayCompliantPermissions() {
        val manifestFile = locateAppManifest()
        assertTrue(manifestFile.exists(), "Expected AndroidManifest.xml at ${manifestFile.absolutePath}")
        val xml = manifestFile.readText(Charsets.UTF_8)

        // Play Vitals compliance: zero WAKE_LOCK or REQUEST_IGNORE_BATTERY_OPTIMIZATIONS
        assertFalse(xml.contains("android.permission.REQUEST_IGNORE_BATTERY_OPTIMIZATIONS"))
        assertFalse(xml.contains("android.permission.WAKE_LOCK"))

        // Required foreground media playback + Bluetooth audio permissions
        assertTrue(
            xml.contains("android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK"),
            "AndroidManifest.xml must declare FOREGROUND_SERVICE_MEDIA_PLAYBACK",
        )
        assertTrue(
            xml.contains("android.permission.MODIFY_AUDIO_SETTINGS"),
            "AndroidManifest.xml must declare MODIFY_AUDIO_SETTINGS for Bluetooth communication routing",
        )
        assertTrue(
            xml.contains("android.permission.BLUETOOTH_CONNECT"),
            "AndroidManifest.xml must declare BLUETOOTH_CONNECT for API 31+ opt-in headset capture",
        )
        assertTrue(
            xml.contains("android.permission.BLUETOOTH") && xml.contains("maxSdkVersion=\"30\""),
            "AndroidManifest.xml must declare legacy BLUETOOTH permission capped at maxSdkVersion=30",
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

    @Test
    fun sessionActivityPendingIntentUsesImmutableFlagsAndValidatesExplicitComponent() {
        val flags = PlaybackSessionPolicy.sessionActivityPendingIntentFlags()
        assertTrue(
            (flags and PendingIntent.FLAG_IMMUTABLE) != 0,
            "Session activity PendingIntent must set FLAG_IMMUTABLE",
        )
        assertTrue(
            (flags and PendingIntent.FLAG_UPDATE_CURRENT) != 0,
            "Session activity PendingIntent must set FLAG_UPDATE_CURRENT",
        )
        assertEquals(
            0,
            flags and PendingIntent.FLAG_MUTABLE,
            "Session activity PendingIntent must NEVER set FLAG_MUTABLE",
        )
        assertEquals(
            Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP,
            PlaybackSessionPolicy.SESSION_ACTIVITY_INTENT_FLAGS,
        )

        // Valid explicit component inside our own package
        assertTrue(
            PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = "com.keyleaf.app",
                componentClass = "com.keyleaf.app.MainActivity",
                expectedPackage = "com.keyleaf.app",
            ),
        )
        // Reject implicit (null/blank component), cross-package hijacking, or blank expected package
        assertFalse(
            PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = null,
                componentClass = null,
                expectedPackage = "com.keyleaf.app",
            ),
        )
        assertFalse(
            PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = "com.keyleaf.app",
                componentClass = "   ",
                expectedPackage = "com.keyleaf.app",
            ),
        )
        assertFalse(
            PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = "com.evil.other",
                componentClass = "com.evil.other.FakeActivity",
                expectedPackage = "com.keyleaf.app",
            ),
        )
        assertFalse(
            PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = "com.keyleaf.app",
                componentClass = "com.keyleaf.app.MainActivity",
                expectedPackage = "",
            ),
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
