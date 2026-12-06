package com.voicenote.app.bridge

import android.content.Context
import androidx.core.content.edit
import com.voicenote.core.model.AppTheme

interface KeyValueStorage {
    fun getString(key: String): String?
    fun putString(key: String, value: String?)
}

class SharedPrefsKeyValueStorage(context: Context) : KeyValueStorage {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun getString(key: String): String? = prefs.getString(key, null)

    override fun putString(key: String, value: String?) {
        prefs.edit {
            if (value == null) remove(key) else putString(key, value)
        }
    }

    companion object {
        private const val PREFS_NAME = "voicenote_session_state"
    }
}

class SessionStateStore(private val storage: KeyValueStorage) {

    var activeCourseId: String?
        get() = storage.getString(KEY_ACTIVE_COURSE_ID)
        set(value) = storage.putString(KEY_ACTIVE_COURSE_ID, value?.takeIf { it.isNotBlank() })

    var activeLectureId: String?
        get() = storage.getString(KEY_ACTIVE_LECTURE_ID)
        set(value) = storage.putString(KEY_ACTIVE_LECTURE_ID, value?.takeIf { it.isNotBlank() })

    var lastTheme: AppTheme
        get() = if (storage.getString(KEY_LAST_THEME) == THEME_DARK) {
            AppTheme.DARK
        } else {
            AppTheme.LIGHT
        }
        set(value) = storage.putString(
            KEY_LAST_THEME,
            if (value == AppTheme.DARK) THEME_DARK else THEME_LIGHT,
        )

    var lastAcknowledgedExitTimestampMs: Long
        get() = storage.getString(KEY_LAST_ACK_EXIT_TS)?.toLongOrNull()?.coerceAtLeast(0L) ?: 0L
        set(value) = storage.putString(KEY_LAST_ACK_EXIT_TS, value.coerceAtLeast(0L).toString())

    fun saveAnchor(lectureId: String, blockId: String?) {
        if (lectureId.isBlank()) return
        if (blockId.isNullOrBlank()) {
            clearAnchorIfMatches(lectureId)
        } else {
            storage.putString(KEY_ANCHOR_LECTURE_ID, lectureId)
            storage.putString(KEY_ANCHOR_BLOCK_ID, blockId)
        }
    }

    fun anchorForLecture(lectureId: String): String? {
        val savedLectureId = storage.getString(KEY_ANCHOR_LECTURE_ID) ?: return null
        if (savedLectureId != lectureId) return null
        return storage.getString(KEY_ANCHOR_BLOCK_ID)?.takeIf { it.isNotBlank() }
    }

    fun clearAnchorIfMatches(lectureId: String) {
        if (storage.getString(KEY_ANCHOR_LECTURE_ID) == lectureId) {
            storage.putString(KEY_ANCHOR_LECTURE_ID, null)
            storage.putString(KEY_ANCHOR_BLOCK_ID, null)
        }
    }

    companion object {
        private const val KEY_ACTIVE_COURSE_ID = "active_course_id"
        private const val KEY_ACTIVE_LECTURE_ID = "active_lecture_id"
        private const val KEY_ANCHOR_LECTURE_ID = "anchor_lecture_id"
        private const val KEY_ANCHOR_BLOCK_ID = "anchor_block_id"
        private const val KEY_LAST_THEME = "last_theme"
        private const val KEY_LAST_ACK_EXIT_TS = "last_ack_exit_timestamp_ms"
        private const val THEME_LIGHT = "light"
        private const val THEME_DARK = "dark"
    }
}
