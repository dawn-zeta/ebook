package com.ebook.android

import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File

class EBookDb(context: Context, filesDir: File) : SQLiteOpenHelper(context, File(filesDir, "ebook.sqlite").absolutePath, null, 2) {
    override fun onConfigure(db: SQLiteDatabase) {
        super.onConfigure(db)
        db.setForeignKeyConstraintsEnabled(true)
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS downloads (
              id TEXT PRIMARY KEY,
              source_id TEXT NOT NULL,
              book_id TEXT NOT NULL,
              title TEXT NOT NULL,
              authors TEXT NOT NULL DEFAULT '[]',
              format TEXT NOT NULL,
              license TEXT NOT NULL DEFAULT '',
              status TEXT NOT NULL,
              bytes INTEGER NOT NULL DEFAULT 0,
              total_bytes INTEGER,
              error TEXT,
              file_path TEXT,
              library_id TEXT,
              direct_url TEXT,
              created_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_downloads_created ON downloads(created_at DESC)")
        db.execSQL(
            """
            CREATE TABLE IF NOT EXISTS library (
              id TEXT PRIMARY KEY,
              source_id TEXT NOT NULL,
              book_id TEXT NOT NULL,
              title TEXT NOT NULL,
              authors TEXT NOT NULL DEFAULT '[]',
              cover TEXT,
              format TEXT NOT NULL,
              license TEXT,
              file_path TEXT NOT NULL,
              size INTEGER NOT NULL DEFAULT 0,
              progress TEXT,
              added_at INTEGER NOT NULL,
              updated_at INTEGER NOT NULL
            );
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_library_added ON library(added_at DESC)")
        db.execSQL("CREATE INDEX IF NOT EXISTS idx_library_book ON library(source_id, book_id)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        onCreate(db)
        if (oldVersion < 2) {
            runCatching { db.execSQL("ALTER TABLE downloads ADD COLUMN direct_url TEXT") }
        }
    }

    fun insertDownload(d: DownloadRecord) {
        writableDatabase.insert("downloads", null, contentValuesOf(
            "id" to d.id,
            "source_id" to d.sourceId,
            "book_id" to d.bookId,
            "title" to d.title,
            "authors" to stringListJson(d.authors).toString(),
            "format" to d.format,
            "license" to d.license,
            "status" to d.status,
            "bytes" to d.bytes,
            "total_bytes" to d.totalBytes,
            "error" to d.error,
            "file_path" to d.filePath,
            "library_id" to d.libraryId,
            "direct_url" to d.directUrl,
            "created_at" to d.createdAt,
            "updated_at" to d.updatedAt,
        ))
    }

    fun updateDownload(id: String, patch: Map<String, Any?>) {
        val values = contentValuesOf(*patch.entries.map { it.key to it.value }.toTypedArray())
        writableDatabase.update("downloads", values, "id=?", arrayOf(id))
    }

    fun markInterruptedDownloads(): Int {
        val values = ContentValues()
        values.put("status", "error")
        values.put("error", "应用停止导致下载中断，请重新下载")
        values.put("updated_at", System.currentTimeMillis())
        return writableDatabase.update("downloads", values, "status IN ('queued','running')", null)
    }

    fun listDownloads(limit: Int = 100): List<DownloadRecord> {
        val out = ArrayList<DownloadRecord>()
        readableDatabase.rawQuery(
            """
            SELECT id, source_id, book_id, title, authors, format, license, status, bytes, total_bytes, error, file_path, library_id, direct_url, created_at, updated_at
            FROM downloads ORDER BY created_at DESC LIMIT ?
            """.trimIndent(),
            arrayOf(limit.toString())
        ).use { c -> while (c.moveToNext()) out.add(readDownload(c)) }
        return out
    }

    fun getDownload(id: String): DownloadRecord? =
        readableDatabase.rawQuery(
            """
            SELECT id, source_id, book_id, title, authors, format, license, status, bytes, total_bytes, error, file_path, library_id, direct_url, created_at, updated_at
            FROM downloads WHERE id=?
            """.trimIndent(),
            arrayOf(id)
        ).use { c -> if (c.moveToFirst()) readDownload(c) else null }

    fun insertLibrary(r: LibraryRecord) {
        writableDatabase.insertWithOnConflict("library", null, contentValuesOf(
            "id" to r.id,
            "source_id" to r.sourceId,
            "book_id" to r.bookId,
            "title" to r.title,
            "authors" to stringListJson(r.authors).toString(),
            "cover" to r.cover,
            "format" to r.format,
            "license" to r.license,
            "file_path" to r.filePath,
            "size" to r.size,
            "progress" to r.progress?.toString(),
            "added_at" to r.addedAt,
            "updated_at" to r.updatedAt,
        ), SQLiteDatabase.CONFLICT_REPLACE)
    }

    fun updateLibrary(id: String, patch: Map<String, Any?>) {
        val values = contentValuesOf(*patch.entries.map { it.key to it.value }.toTypedArray())
        writableDatabase.update("library", values, "id=?", arrayOf(id))
    }

    fun listLibrary(): List<LibraryRecord> {
        val out = ArrayList<LibraryRecord>()
        readableDatabase.rawQuery(
            """
            SELECT id, source_id, book_id, title, authors, cover, format, license, file_path, size, progress, added_at, updated_at
            FROM library ORDER BY added_at DESC
            """.trimIndent(),
            null
        ).use { c -> while (c.moveToNext()) out.add(readLibrary(c)) }
        return out
    }

    fun getLibrary(id: String): LibraryRecord? =
        readableDatabase.rawQuery(
            """
            SELECT id, source_id, book_id, title, authors, cover, format, license, file_path, size, progress, added_at, updated_at
            FROM library WHERE id=?
            """.trimIndent(),
            arrayOf(id)
        ).use { c -> if (c.moveToFirst()) readLibrary(c) else null }

    fun findLibraryByBook(sourceId: String, bookId: String): LibraryRecord? =
        readableDatabase.rawQuery(
            """
            SELECT id, source_id, book_id, title, authors, cover, format, license, file_path, size, progress, added_at, updated_at
            FROM library WHERE source_id=? AND book_id=? LIMIT 1
            """.trimIndent(),
            arrayOf(sourceId, bookId)
        ).use { c -> if (c.moveToFirst()) readLibrary(c) else null }

    fun deleteLibrary(id: String) {
        val row = getLibrary(id)
        if (row != null) runCatching { File(row.filePath).delete() }
        writableDatabase.delete("library", "id=?", arrayOf(id))
    }

    private fun readDownload(c: Cursor): DownloadRecord = DownloadRecord(
        id = c.getString(0),
        sourceId = c.getString(1),
        bookId = c.getString(2),
        title = c.getString(3),
        authors = parseStringArray(c.getString(4)),
        format = c.getString(5),
        license = c.getString(6),
        status = c.getString(7),
        bytes = c.getLong(8),
        totalBytes = if (c.isNull(9)) null else c.getLong(9),
        error = c.getString(10),
        filePath = c.getString(11),
        libraryId = c.getString(12),
        createdAt = c.getLong(14),
        updatedAt = c.getLong(15),
        directUrl = if (c.isNull(13)) null else c.getString(13),
    )

    private fun readLibrary(c: Cursor): LibraryRecord = LibraryRecord(
        id = c.getString(0),
        sourceId = c.getString(1),
        bookId = c.getString(2),
        title = c.getString(3),
        authors = parseStringArray(c.getString(4)),
        cover = c.getString(5),
        format = c.getString(6),
        license = c.getString(7),
        filePath = c.getString(8),
        size = c.getLong(9),
        progress = c.getString(10)?.let { runCatching { JsonParser.parseString(it).asJsonObject }.getOrNull() },
        addedAt = c.getLong(11),
        updatedAt = c.getLong(12),
    )
}

fun contentValuesOf(vararg pairs: Pair<String, Any?>): ContentValues {
    val values = ContentValues()
    pairs.forEach { (k, v) ->
        when (v) {
            null -> values.putNull(k)
            is String -> values.put(k, v)
            is Int -> values.put(k, v)
            is Long -> values.put(k, v)
            is Double -> values.put(k, v)
            is Boolean -> values.put(k, if (v) 1 else 0)
            else -> values.put(k, v.toString())
        }
    }
    return values
}

fun parseStringArray(raw: String?): List<String> = runCatching {
    val arr = JsonParser.parseString(raw ?: "[]").asJsonArray
    arr.mapNotNull { it.asStringOrNull() }
}.getOrDefault(emptyList())
