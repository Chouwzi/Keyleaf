package com.voicenote.app.bridge

import com.voicenote.core.model.AppTheme
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class SessionStateStoreTest {

    @Test
    fun persistsActiveCourseAndLectureIds() {
        val storage = InMemoryKeyValueStorage()
        val store = SessionStateStore(storage)

        assertNull(store.activeCourseId)
        assertNull(store.activeLectureId)

        store.activeCourseId = "course_1"
        store.activeLectureId = "lec_2"

        val reloaded = SessionStateStore(storage)
        assertEquals("course_1", reloaded.activeCourseId)
        assertEquals("lec_2", reloaded.activeLectureId)
    }

    @Test
    fun savesAndClearsAnchorPerLectureWithIsolation() {
        val storage = InMemoryKeyValueStorage()
        val store = SessionStateStore(storage)

        store.saveAnchor("lec_1", "blk_42")
        assertEquals("blk_42", store.anchorForLecture("lec_1"))
        assertNull(store.anchorForLecture("lec_2"))

        store.saveAnchor("lec_1", null)
        assertNull(store.anchorForLecture("lec_1"))

        store.saveAnchor("lec_2", "blk_99")
        store.clearAnchorIfMatches("lec_1")
        assertEquals("blk_99", store.anchorForLecture("lec_2"))

        store.clearAnchorIfMatches("lec_2")
        assertNull(store.anchorForLecture("lec_2"))
    }

    @Test
    fun persistsLastThemeDefaultingToLight() {
        val storage = InMemoryKeyValueStorage()
        val store = SessionStateStore(storage)

        assertEquals(AppTheme.LIGHT, store.lastTheme)
        store.lastTheme = AppTheme.DARK

        val reloaded = SessionStateStore(storage)
        assertEquals(AppTheme.DARK, reloaded.lastTheme)

        reloaded.lastTheme = AppTheme.LIGHT
        assertEquals(AppTheme.LIGHT, SessionStateStore(storage).lastTheme)
    }

    private class InMemoryKeyValueStorage : KeyValueStorage {
        private val map = linkedMapOf<String, String>()
        override fun getString(key: String): String? = map[key]
        override fun putString(key: String, value: String?) {
            if (value == null) map.remove(key) else map[key] = value
        }
    }
}
