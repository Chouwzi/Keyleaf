package com.voicenote.app.ui

import android.view.View
import android.view.Window
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.graphics.toColorInt
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.voicenote.core.model.AppTheme

object SystemBarsSync {
    private val LIGHT_CHROME_BG = "#F8F9FB".toColorInt()
    private val DARK_CHROME_BG = "#101217".toColorInt()

    fun syncNightMode(theme: AppTheme) {
        val targetMode = if (theme == AppTheme.LIGHT) {
            AppCompatDelegate.MODE_NIGHT_NO
        } else {
            AppCompatDelegate.MODE_NIGHT_YES
        }
        if (AppCompatDelegate.getDefaultNightMode() != targetMode) {
            AppCompatDelegate.setDefaultNightMode(targetMode)
        }
    }

    fun applyTheme(window: Window, rootView: View, theme: AppTheme) {
        syncNightMode(theme)
        val isLight = theme == AppTheme.LIGHT
        val chromeColor = if (isLight) LIGHT_CHROME_BG else DARK_CHROME_BG

        rootView.setBackgroundColor(chromeColor)
        @Suppress("DEPRECATION")
        run {
            window.statusBarColor = chromeColor
            window.navigationBarColor = chromeColor
        }

        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = isLight
            isAppearanceLightNavigationBars = isLight
        }
    }
}
