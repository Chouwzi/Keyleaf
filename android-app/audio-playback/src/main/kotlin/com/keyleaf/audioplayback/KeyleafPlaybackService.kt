package com.keyleaf.audioplayback

import android.app.PendingIntent
import android.content.Intent
import android.os.Process
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommands
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import java.io.File
import java.util.Locale

enum class ControllerAccessTier {
    SELF_FULL,
    TRUSTED_TRANSPORT_ONLY,
    REJECTED,
}

/**
 * Pure JVM-testable lifecycle, audio-focus, and controller-access policy for [KeyleafPlaybackService].
 */
object PlaybackSessionPolicy {
    const val SESSION_ID: String = "keyleaf_lecture_playback"
    const val SESSION_ACTIVITY_REQUEST_CODE: Int = 1004
    const val SESSION_ACTIVITY_INTENT_FLAGS: Int =
        Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
    const val AUDIO_USAGE: Int = C.USAGE_MEDIA
    const val AUDIO_CONTENT_TYPE: Int = C.AUDIO_CONTENT_TYPE_SPEECH
    const val HANDLE_AUDIO_FOCUS: Boolean = true
    const val HANDLE_AUDIO_BECOMING_NOISY: Boolean = true

    /**
     * Explicit, immutable [PendingIntent] flags for reopening the app from the media notification
     * or lock screen (`FLAG_UPDATE_CURRENT or FLAG_IMMUTABLE`; never `FLAG_MUTABLE`).
     */
    fun sessionActivityPendingIntentFlags(): Int =
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE

    /**
     * Validates that a resolved launch intent names an explicit component belonging to this app.
     */
    fun isValidExplicitLaunchComponent(
        componentPackage: String?,
        componentClass: String?,
        expectedPackage: String,
    ): Boolean =
        expectedPackage.isNotBlank() &&
            componentPackage == expectedPackage &&
            !componentClass.isNullOrBlank()

    fun buildAudioAttributes(): AudioAttributes = AudioAttributes.Builder()
        .setUsage(AUDIO_USAGE)
        .setContentType(AUDIO_CONTENT_TYPE)
        .build()

    /**
     * Stops background playback service when the app task is swiped away and no lecture is
     * actively playing, while keeping active background listening alive.
     */
    fun shouldStopOnTaskRemoved(
        playWhenReady: Boolean,
        mediaItemCount: Int,
        playbackState: Int,
    ): Boolean {
        if (!playWhenReady || mediaItemCount <= 0) {
            return true
        }
        return playbackState == Player.STATE_IDLE || playbackState == Player.STATE_ENDED
    }

    /**
     * Enforces least-privilege access on the exported MediaSessionService:
     * - Same app UID + package receives full playback commands.
     * - Trusted system controllers (SystemUI notification shade, lockscreen, Bluetooth AVRCP)
     *   receive read-only metadata and transport controls only (never set/change media items).
     * - Untrusted third-party apps are rejected fail-closed.
     */
    fun classifyControllerAccess(
        controllerPackage: String,
        controllerUid: Int,
        isSystemTrusted: Boolean,
        appPackage: String,
        appUid: Int,
    ): ControllerAccessTier {
        if (
            appPackage.isNotEmpty() &&
            controllerPackage == appPackage &&
            controllerUid == appUid
        ) {
            return ControllerAccessTier.SELF_FULL
        }
        if (isSystemTrusted) {
            return ControllerAccessTier.TRUSTED_TRANSPORT_ONLY
        }
        return ControllerAccessTier.REJECTED
    }

    val TRUSTED_EXTERNAL_COMMAND_IDS: Set<Int> = setOf(
        Player.COMMAND_PLAY_PAUSE,
        Player.COMMAND_STOP,
        Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM,
        Player.COMMAND_SEEK_BACK,
        Player.COMMAND_SEEK_FORWARD,
        Player.COMMAND_GET_CURRENT_MEDIA_ITEM,
        Player.COMMAND_GET_METADATA,
        Player.COMMAND_GET_TIMELINE,
    )

    val ALLOWED_MEDIA_URI_SCHEMES: Set<String> = setOf("file", "content", "https")

    fun isAllowedMediaUriScheme(scheme: String?): Boolean {
        if (scheme == null) return false
        return scheme.trim().lowercase(Locale.ROOT) in ALLOWED_MEDIA_URI_SCHEMES
    }

    /**
     * Enforces URI scheme allowlist AND strict canonical path containment within app-owned
     * directories (`filesDir` / `cacheDir`) for `file://` URIs, rejecting `..` traversal,
     * null bytes, and sibling-prefix escapes.
     */
    fun isAllowedMediaUri(
        scheme: String?,
        rawPath: String?,
        allowedRootDirs: List<File>,
    ): Boolean {
        if (!isAllowedMediaUriScheme(scheme)) return false
        val normalizedScheme = scheme!!.trim().lowercase(Locale.ROOT)
        if (normalizedScheme != "file") {
            return true
        }
        if (rawPath.isNullOrBlank() || rawPath.contains('\u0000')) {
            return false
        }
        val segments = rawPath.split('/', '\\')
        if (segments.any { it == ".." }) {
            return false
        }
        val canonicalTarget = runCatching { File(rawPath).canonicalFile }.getOrNull() ?: return false
        val targetPath = canonicalTarget.path
        return allowedRootDirs.any { root ->
            val canonicalRoot = runCatching { root.canonicalFile }.getOrNull() ?: return@any false
            val rootPrefix = if (canonicalRoot.path.endsWith(File.separator)) {
                canonicalRoot.path
            } else {
                canonicalRoot.path + File.separator
            }
            targetPath.startsWith(rootPrefix)
        }
    }

    fun trustedExternalPlayerCommands(): Player.Commands {
        val builder = Player.Commands.Builder()
        for (command in TRUSTED_EXTERNAL_COMMAND_IDS) {
            builder.add(command)
        }
        return builder.build()
    }
}

/**
 * Background Media3 [MediaSessionService] for lecture audio playback.
 * Configured with speech/media audio focus, automatic pause on audio becoming noisy (headphone
 * unplug), least-privilege controller gating, and leak-free teardown.
 */
class KeyleafPlaybackService : MediaSessionService() {

    private var mediaSession: MediaSession? = null

    private val sessionCallback = object : MediaSession.Callback {
        @OptIn(UnstableApi::class)
        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
        ): MediaSession.ConnectionResult {
            val isSystemTrusted = controller.isTrusted || session.isMediaNotificationController(controller)
            val tier = PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = controller.packageName,
                controllerUid = controller.uid,
                isSystemTrusted = isSystemTrusted,
                appPackage = packageName,
                appUid = Process.myUid(),
            )
            return when (tier) {
                ControllerAccessTier.SELF_FULL ->
                    MediaSession.ConnectionResult.accept(
                        SessionCommands.EMPTY,
                        MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS,
                    )
                ControllerAccessTier.TRUSTED_TRANSPORT_ONLY ->
                    MediaSession.ConnectionResult.accept(
                        SessionCommands.EMPTY,
                        PlaybackSessionPolicy.trustedExternalPlayerCommands(),
                    )
                ControllerAccessTier.REJECTED ->
                    MediaSession.ConnectionResult.reject()
            }
        }

        override fun onAddMediaItems(
            mediaSession: MediaSession,
            controller: MediaSession.ControllerInfo,
            mediaItems: MutableList<MediaItem>,
        ): ListenableFuture<MutableList<MediaItem>> {
            val tier = PlaybackSessionPolicy.classifyControllerAccess(
                controllerPackage = controller.packageName,
                controllerUid = controller.uid,
                isSystemTrusted = false,
                appPackage = packageName,
                appUid = Process.myUid(),
            )
            if (tier != ControllerAccessTier.SELF_FULL) {
                return Futures.immediateFailedFuture(SecurityException("Media mutation requires self controller"))
            }
            val allowedRoots = listOfNotNull(filesDir, cacheDir)
            val safeItems = mediaItems.filter { item ->
                val uri = item.localConfiguration?.uri ?: return@filter false
                PlaybackSessionPolicy.isAllowedMediaUri(uri.scheme, uri.path, allowedRoots)
            }.toMutableList()
            return Futures.immediateFuture(safeItems)
        }
    }

    override fun onCreate() {
        super.onCreate()
        val player = ExoPlayer.Builder(applicationContext)
            .setAudioAttributes(
                PlaybackSessionPolicy.buildAudioAttributes(),
                PlaybackSessionPolicy.HANDLE_AUDIO_FOCUS,
            )
            .setHandleAudioBecomingNoisy(PlaybackSessionPolicy.HANDLE_AUDIO_BECOMING_NOISY)
            .build()

        mediaSession = try {
            val builder = MediaSession.Builder(this, player)
                .setId(PlaybackSessionPolicy.SESSION_ID)
                .setCallback(sessionCallback)
            buildSessionActivityPendingIntent()?.let { pendingIntent ->
                builder.setSessionActivity(pendingIntent)
            }
            builder.build()
        } catch (t: Throwable) {
            runCatching { player.release() }
            throw t
        }
    }

    private fun buildSessionActivityPendingIntent(): PendingIntent? {
        val launchIntent = runCatching {
            packageManager.getLaunchIntentForPackage(packageName)
        }.getOrNull() ?: return null
        val component = launchIntent.component
        if (
            !PlaybackSessionPolicy.isValidExplicitLaunchComponent(
                componentPackage = component?.packageName,
                componentClass = component?.className,
                expectedPackage = packageName,
            )
        ) {
            return null
        }
        launchIntent.addFlags(PlaybackSessionPolicy.SESSION_ACTIVITY_INTENT_FLAGS)
        return runCatching {
            PendingIntent.getActivity(
                this,
                PlaybackSessionPolicy.SESSION_ACTIVITY_REQUEST_CODE,
                launchIntent,
                PlaybackSessionPolicy.sessionActivityPendingIntentFlags(),
            )
        }.getOrNull()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    override fun onTaskRemoved(rootIntent: Intent?) {
        val player = mediaSession?.player
        if (
            player == null ||
            PlaybackSessionPolicy.shouldStopOnTaskRemoved(
                playWhenReady = player.playWhenReady,
                mediaItemCount = player.mediaItemCount,
                playbackState = player.playbackState,
            )
        ) {
            pauseAllPlayersAndStopSelf()
        }
    }

    override fun onDestroy() {
        val session = mediaSession
        mediaSession = null
        if (session != null) {
            runCatching { session.player.release() }
            runCatching { session.release() }
        }
        super.onDestroy()
    }
}
