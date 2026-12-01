package com.voicenote.store.db

import androidx.room.RoomDatabase
import androidx.sqlite.SQLiteConnection
import androidx.sqlite.execSQL

internal class Fts5SchemaCallback : RoomDatabase.Callback() {
    override fun onCreate(connection: SQLiteConnection) {
        connection.execSQL("PRAGMA foreign_keys = ON")
        connection.execSQL(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS blocks_fts USING fts5(
                block_id UNINDEXED,
                lecture_id UNINDEXED,
                content_raw,
                content_folded,
                tokenize = 'unicode61 remove_diacritics 2 tokenchars ''_:#+-'''
            )
            """.trimIndent(),
        )
        connection.execSQL(
            """
            CREATE TRIGGER IF NOT EXISTS blocks_fts_ai AFTER INSERT ON blocks
            WHEN new.status != 'retracted'
            BEGIN
                INSERT INTO blocks_fts(block_id, lecture_id, content_raw, content_folded)
                VALUES (
                    new.id,
                    new.lecture_id,
                    new.content_md,
                    replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
                );
            END
            """.trimIndent(),
        )
        connection.execSQL(
            """
            CREATE TRIGGER IF NOT EXISTS blocks_fts_au AFTER UPDATE ON blocks
            BEGIN
                DELETE FROM blocks_fts WHERE block_id = old.id;
                INSERT INTO blocks_fts(block_id, lecture_id, content_raw, content_folded)
                SELECT
                    new.id,
                    new.lecture_id,
                    new.content_md,
                    replace(replace(new.content_md, 'đ', 'd'), 'Đ', 'D')
                WHERE new.status != 'retracted';
            END
            """.trimIndent(),
        )
        connection.execSQL(
            """
            CREATE TRIGGER IF NOT EXISTS blocks_fts_ad AFTER DELETE ON blocks
            BEGIN
                DELETE FROM blocks_fts WHERE block_id = old.id;
            END
            """.trimIndent(),
        )
    }

    override fun onOpen(connection: SQLiteConnection) {
        connection.execSQL("PRAGMA foreign_keys = ON")
    }
}
