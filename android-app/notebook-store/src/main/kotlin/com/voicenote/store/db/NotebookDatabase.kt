package com.voicenote.store.db

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.sqlite.driver.bundled.BundledSQLiteDriver
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers

@Database(
    entities = [
        CourseEntity::class,
        LectureEntity::class,
        BlockEntity::class,
        ChunkOutboxEntity::class,
    ],
    version = 1,
    exportSchema = false,
)
abstract class NotebookDatabase : RoomDatabase() {
    internal abstract fun notebookDao(): NotebookDao

    companion object {
        fun openFile(
            context: Context,
            dbName: String = "voicenote.db",
            queryDispatcher: CoroutineDispatcher = Dispatchers.IO,
        ): NotebookDatabase =
            Room.databaseBuilder(
                context.applicationContext,
                NotebookDatabase::class.java,
                dbName,
            )
                .setDriver(BundledSQLiteDriver())
                .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                .addCallback(Fts5SchemaCallback())
                .setQueryCoroutineContext(queryDispatcher)
                .build()

        internal fun openInMemory(
            queryDispatcher: CoroutineDispatcher = Dispatchers.IO,
        ): NotebookDatabase =
            Room.inMemoryDatabaseBuilder(
                InMemoryPlaceholderContext.instance,
                NotebookDatabase::class.java,
            )
                .setDriver(BundledSQLiteDriver())
                .setJournalMode(JournalMode.WRITE_AHEAD_LOGGING)
                .addCallback(Fts5SchemaCallback())
                .setQueryCoroutineContext(queryDispatcher)
                .build()
    }
}

private class InMemoryPlaceholderContext : android.content.ContextWrapper(null) {
    override fun getApplicationContext(): Context = this
    companion object {
        val instance: Context = InMemoryPlaceholderContext()
    }
}
