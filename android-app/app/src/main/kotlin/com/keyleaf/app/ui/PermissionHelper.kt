package com.keyleaf.app.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import android.view.ContextThemeWrapper
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.keyleaf.app.bridge.PermissionKind
import com.keyleaf.core.model.AppTheme
import com.keyleaf.core.model.PermissionStatus

class PermissionHelper(
    private val activity: AppCompatActivity,
    private val currentThemeProvider: () -> AppTheme = { AppTheme.LIGHT },
    private val onPermissionsUpdated: () -> Unit,
) {
    private val singlePermissionLauncher = activity.registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) {
        onPermissionsUpdated()
    }

    private val multiPermissionLauncher = activity.registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) {
        onPermissionsUpdated()
    }

    private val settingsActivityLauncher = activity.registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) {
        onPermissionsUpdated()
    }

    fun currentStatus(): PermissionStatus {
        val micGranted = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.RECORD_AUDIO,
        ) == PackageManager.PERMISSION_GRANTED

        val notificationsGranted = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            NotificationManagerCompat.from(activity).areNotificationsEnabled()
        }

        val powerManager = activity.getSystemService(PowerManager::class.java)
        val batteryUnrestricted =
            powerManager?.isIgnoringBatteryOptimizations(activity.packageName) ?: true

        return PermissionStatus(
            microphoneGranted = micGranted,
            notificationsGranted = notificationsGranted,
            batteryUnrestricted = batteryUnrestricted,
        )
    }

    fun isBluetoothConnectGranted(): Boolean {
        if (!requiresBluetoothConnectPermission(Build.VERSION.SDK_INT)) {
            return true
        }
        return runCatching {
            ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.BLUETOOTH_CONNECT,
            ) == PackageManager.PERMISSION_GRANTED
        }.getOrDefault(false)
    }

    fun request(kind: PermissionKind) {
        when (kind) {
            PermissionKind.MICROPHONE -> requestMicrophone()
            PermissionKind.NOTIFICATIONS -> requestNotifications()
            PermissionKind.BATTERY -> requestUnrestrictedBattery()
            PermissionKind.BLUETOOTH_CONNECT -> requestBluetoothConnect()
            PermissionKind.ALL -> requestAllMissing()
        }
    }

    private fun requestMicrophone() {
        requestMicrophoneAndMissingNotifications()
    }

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (
                ContextCompat.checkSelfPermission(
                    activity,
                    Manifest.permission.POST_NOTIFICATIONS,
                ) == PackageManager.PERMISSION_GRANTED
            ) {
                onPermissionsUpdated()
            } else {
                singlePermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        } else {
            onPermissionsUpdated()
        }
    }

    private fun requestUnrestrictedBattery() {
        launchSafeSettings(buildBatterySettingsIntent())
    }

    private fun requestBluetoothConnect() {
        if (!requiresBluetoothConnectPermission(Build.VERSION.SDK_INT) || isBluetoothConnectGranted()) {
            onPermissionsUpdated()
            return
        }
        if (ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.BLUETOOTH_CONNECT)) {
            if (activity.isFinishing || activity.isDestroyed) {
                return
            }
            val dialogTheme = if (currentThemeProvider() == AppTheme.DARK) {
                androidx.appcompat.R.style.Theme_AppCompat_Dialog_Alert
            } else {
                androidx.appcompat.R.style.Theme_AppCompat_Light_Dialog_Alert
            }
            AlertDialog.Builder(ContextThemeWrapper(activity, dialogTheme))
                .setTitle(BLUETOOTH_RATIONALE_TITLE)
                .setMessage(BLUETOOTH_RATIONALE_MESSAGE)
                .setPositiveButton(BLUETOOTH_RATIONALE_ALLOW) { _, _ ->
                    singlePermissionLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
                }
                .setNegativeButton(BLUETOOTH_RATIONALE_DECLINE) { _, _ ->
                    onPermissionsUpdated()
                }
                .setOnCancelListener {
                    onPermissionsUpdated()
                }
                .show()
        } else {
            singlePermissionLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
        }
    }

    private fun requestAllMissing() {
        requestMicrophoneAndMissingNotifications()
    }

    private fun requestMicrophoneAndMissingNotifications() {
        val needed = mutableListOf<String>()
        val micMissing = ContextCompat.checkSelfPermission(
            activity,
            Manifest.permission.RECORD_AUDIO,
        ) != PackageManager.PERMISSION_GRANTED
        if (micMissing) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(
                activity,
                Manifest.permission.POST_NOTIFICATIONS,
            ) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isEmpty()) {
            onPermissionsUpdated()
            return
        }
        if (micMissing && ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.RECORD_AUDIO)) {
            val dialogTheme = if (currentThemeProvider() == AppTheme.DARK) {
                androidx.appcompat.R.style.Theme_AppCompat_Dialog_Alert
            } else {
                androidx.appcompat.R.style.Theme_AppCompat_Light_Dialog_Alert
            }
            AlertDialog.Builder(ContextThemeWrapper(activity, dialogTheme))
                .setTitle("Microphone access needed")
                .setMessage("Allow microphone access so Keyleaf can listen to your lecture.")
                .setPositiveButton("Allow") { _, _ ->
                    launchNeededPermissions(needed)
                }
                .setNegativeButton("Later", null)
                .show()
        } else {
            launchNeededPermissions(needed)
        }
    }

    private fun launchNeededPermissions(needed: List<String>) {
        if (needed.size == 1) {
            singlePermissionLauncher.launch(needed.first())
        } else {
            multiPermissionLauncher.launch(needed.toTypedArray())
        }
    }

    private fun launchSafeSettings(intent: Intent): Boolean {
        return runCatching {
            settingsActivityLauncher.launch(intent)
            true
        }.getOrDefault(false)
    }

    companion object {
        internal const val BLUETOOTH_RATIONALE_TITLE = "Bluetooth access needed"
        internal const val BLUETOOTH_RATIONALE_MESSAGE =
            "Allow Bluetooth access so Keyleaf can use your wireless headset microphone."
        internal const val BLUETOOTH_RATIONALE_ALLOW = "Allow"
        internal const val BLUETOOTH_RATIONALE_DECLINE = "Use phone mic"

        internal fun requiresBluetoothConnectPermission(sdkInt: Int): Boolean =
            sdkInt >= Build.VERSION_CODES.S

        internal fun batterySettingsAction(): String =
            Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS

        internal fun buildBatterySettingsIntent(): Intent =
            Intent(batterySettingsAction())
    }
}
