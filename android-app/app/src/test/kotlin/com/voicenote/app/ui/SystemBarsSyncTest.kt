package com.voicenote.app.ui

import androidx.core.view.WindowInsetsCompat
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

class SystemBarsSyncTest {

    @Test
    fun insetTypesIncludesSystemBarsDisplayCutoutAndIme() {
        val types = SystemBarsSync.INSET_TYPES
        assertNotEquals(0, types and WindowInsetsCompat.Type.systemBars())
        assertNotEquals(0, types and WindowInsetsCompat.Type.displayCutout())
        assertNotEquals(0, types and WindowInsetsCompat.Type.ime())
        assertEquals(
            WindowInsetsCompat.Type.systemBars() or
                WindowInsetsCompat.Type.displayCutout() or
                WindowInsetsCompat.Type.ime(),
            types,
        )
    }
}
