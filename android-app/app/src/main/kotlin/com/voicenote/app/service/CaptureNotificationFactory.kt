package com.voicenote.app.service

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.ForegroundInfo
import com.voicenote.app.MainActivity
import com.voicenote.app.R
import com.voicenote.app.ui.PermissionHelper
import com.voicenote.core.model.CaptureState

data class CaptureNotificationSpec(
    val title: String,
    val contentText: String,
    val primaryActionLabel: String?,
    val secondaryActionLabel: String?,
)

object CaptureNotificationCopy {
    const val CHANNEL_RECORDING_NAME = "Lecture Recording"
    const val CHANNEL_SYNC_NAME = "Note Updates"
    const val SYNC_TITLE = "Lecture Notes"
    const val SYNC_TEXT = "Finishing notes..."
    const val OEM_RECOVERY_TITLE = "Recording paused unexpectedly"
    const val OEM_RECOVERY_TEXT = "Tap to keep recording active while the screen is off."

    fun formatElapsed(elapsedMs: Long): String {
        val totalSeconds = (elapsedMs.coerceAtLeast(0L) / 1_000L)
        val hours = totalSeconds / 3_600L
        val minutes = (totalSeconds % 3_600L) / 60L
        val seconds = totalSeconds % 60L
        return if (hours > 0L) {
            "%02d:%02d:%02d".format(hours, minutes, seconds)
        } else {
            "%02d:%02d".format(minutes, seconds)
        }
    }

    fun buildSpec(
        courseName: String,
        captureState: CaptureState,
        elapsedMs: Long,
        isSilenced: Boolean,
    ): CaptureNotificationSpec {
        val safeCourse = courseName.trim().ifBlank { "Lecture" }
        return when {
            isSilenced -> CaptureNotificationSpec(
                title = "Paused: $safeCourse",
                contentText = "Microphone paused by another app. Return to app to resume.",
                primaryActionLabel = "Resume",
                secondaryActionLabel = "End",
            )
            captureState == CaptureState.RECORDING -> CaptureNotificationSpec(
                title = "Recording: $safeCourse",
                contentText = "Listening \u00B7 ${formatElapsed(elapsedMs)}",
                primaryActionLabel = "Pause",
                secondaryActionLabel = "End",
            )
            captureState == CaptureState.PAUSED -> CaptureNotificationSpec(
                title = "Paused: $safeCourse",
                contentText = "Tap to return to your notes",
                primaryActionLabel = "Resume",
                secondaryActionLabel = "End",
            )
            else -> CaptureNotificationSpec(
                title = SYNC_TITLE,
                contentText = SYNC_TEXT,
                primaryActionLabel = null,
                secondaryActionLabel = null,
            )
        }
    }
}

object CaptureNotificationFactory {
    const val RECORDING_CHANNEL_ID = "voicenote_recording_channel"
    const val SYNC_CHANNEL_ID = "voicenote_sync_channel"
    const val CAPTURE_NOTIFICATION_ID = 1001
    const val SYNC_NOTIFICATION_ID = 1002
    const val OEM_RECOVERY_NOTIFICATION_ID = 1003

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(RECORDING_CHANNEL_ID) == null) {
            val channel = NotificationChannel(
                RECORDING_CHANNEL_ID,
                CaptureNotificationCopy.CHANNEL_RECORDING_NAME,
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        }
        if (manager.getNotificationChannel(SYNC_CHANNEL_ID) == null) {
            val channel = NotificationChannel(
                SYNC_CHANNEL_ID,
                CaptureNotificationCopy.CHANNEL_SYNC_NAME,
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setShowBadge(false)
            }
            manager.createNotificationChannel(channel)
        }
    }

    fun buildCaptureNotification(
        context: Context,
        courseName: String,
        captureState: CaptureState,
        elapsedMs: Long,
        isSilenced: Boolean,
    ): Notification {
        ensureChannels(context)
        val spec = CaptureNotificationCopy.buildSpec(courseName, captureState, elapsedMs, isSilenced)
        val openAppIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPendingIntent = PendingIntent.getActivity(
            context,
            10,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val builder = NotificationCompat.Builder(context, RECORDING_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_lecture)
            .setContentTitle(spec.title)
            .setContentText(spec.contentText)
            .setContentIntent(contentPendingIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)

        val primaryLabel = spec.primaryActionLabel
        if (primaryLabel != null) {
            val primaryActionConst = if (captureState == CaptureState.RECORDING && !isSilenced) {
                LectureCaptureService.ACTION_PAUSE
            } else {
                LectureCaptureService.ACTION_RESUME
            }
            builder.addAction(
                0,
                primaryLabel,
                serviceActionPendingIntent(context, primaryActionConst, 20),
            )
        }
        val secondaryLabel = spec.secondaryActionLabel
        if (secondaryLabel != null) {
            builder.addAction(
                0,
                secondaryLabel,
                serviceActionPendingIntent(context, LectureCaptureService.ACTION_STOP, 30),
            )
        }

        return builder.build()
    }

    internal fun syncForegroundServiceType(sdkInt: Int = Build.VERSION.SDK_INT): Int =
        if (sdkInt >= Build.VERSION_CODES.Q) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        } else {
            0
        }

    fun buildSyncForegroundInfo(context: Context): ForegroundInfo {
        ensureChannels(context)
        val notification = NotificationCompat.Builder(context, SYNC_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_lecture)
            .setContentTitle(CaptureNotificationCopy.SYNC_TITLE)
            .setContentText(CaptureNotificationCopy.SYNC_TEXT)
            .setOngoing(true)
            .setSilent(true)
            .build()
        val serviceType = syncForegroundServiceType()
        return if (serviceType != 0) {
            ForegroundInfo(SYNC_NOTIFICATION_ID, notification, serviceType)
        } else {
            ForegroundInfo(SYNC_NOTIFICATION_ID, notification)
        }
    }

    fun postOemRecoveryNotification(context: Context) {
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            return
        }
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        ensureChannels(context)
        val settingsIntent = PermissionHelper.buildBatterySettingsIntent().apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK
        }
        val contentPendingIntent = PendingIntent.getActivity(
            context,
            40,
            settingsIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, SYNC_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_lecture)
            .setContentTitle(CaptureNotificationCopy.OEM_RECOVERY_TITLE)
            .setContentText(CaptureNotificationCopy.OEM_RECOVERY_TEXT)
            .setContentIntent(contentPendingIntent)
            .setAutoCancel(true)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .build()
        manager.notify(OEM_RECOVERY_NOTIFICATION_ID, notification)
    }

    private fun serviceActionPendingIntent(
        context: Context,
        actionConst: String,
        requestCode: Int,
    ): PendingIntent {
        val intent = Intent(context, LectureCaptureService::class.java).apply {
            action = actionConst
        }
        return PendingIntent.getService(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
