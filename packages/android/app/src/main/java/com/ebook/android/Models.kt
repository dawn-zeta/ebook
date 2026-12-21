package com.ebook.android

import com.google.gson.JsonArray
import com.google.gson.JsonObject

fun stringListJson(values: List<String>): JsonArray = JsonArray().apply { values.forEach { add(it) } }

val LICENSE_LABELS = mapOf(
    "public-domain" to "公版",
    "open-access" to "开放获取",
    "metadata-only" to "仅书目",
    "external" to "外部资源",
    "copyrighted" to "版权作品",
)

val FORMAT_LABELS = mapOf(
    "epub" to "EPUB",
    "pdf" to "PDF",
    "txt" to "TXT",
    "html" to "HTML",
    "htmlz" to "HTMLZIP",
    "mobi" to "MOBI",
    "azw3" to "AZW3",
    "kepub" to "KEPUB",
    "epub-advanced" to "EPUB 精排",
    "fb2" to "FB2",
    "djvu" to "DJVU",
    "zip" to "ZIP",
    "rtf" to "RTF",
    "doc" to "DOC",
    "docx" to "DOCX",
)

enum class SearchStatus {
    OK, EMPTY, SKIPPED, LOGIN_REQUIRED, TIMEOUT, COOLDOWN, ERROR;

    fun wire(): String = when (this) {
        OK -> "ok"
        EMPTY -> "empty"
        SKIPPED -> "skipped"
        LOGIN_REQUIRED -> "login-required"
        TIMEOUT -> "timeout"
        COOLDOWN -> "cooldown"
        ERROR -> "error"
    }
}

data class License(
    val code: String = "external",
    val note: String = "",
) {
    fun label(): String = LICENSE_LABELS[code] ?: code
}

data class DownloadOption(
    val format: String,
    val url: String,
    val sizeBytes: Long? = null,
    val label: String? = null,
    val license: License = License(),
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("format", format)
        addProperty("url", url)
        sizeBytes?.let { addProperty("sizeBytes", it) }
        addProperty("label", label ?: FORMAT_LABELS[format] ?: format)
        addProperty("license", license.code)
        addProperty("licenseNote", license.note)
    }
}

data class BookLink(
    val label: String,
    val url: String,
    val kind: String = "web",
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("label", label)
        addProperty("url", url)
        addProperty("kind", kind)
    }
}

data class Book(
    val id: String,
    val sourceId: String,
    val title: String,
    val authors: List<String>,
    val cover: String? = null,
    val language: String? = null,
    val publisher: String? = null,
    val year: String? = null,
    val description: String? = null,
    val license: License = License(),
    val downloads: List<DownloadOption> = emptyList(),
    val links: List<BookLink> = emptyList(),
    val onlineReadUrl: String? = null,
    val portal: Boolean = false,
    val extra: JsonObject? = null,
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("id", id)
        addProperty("sourceId", sourceId)
        addProperty("title", title)
        add("authors", stringListJson(authors))
        cover?.let { addProperty("cover", it) }
        language?.let { addProperty("language", it) }
        publisher?.let { addProperty("publisher", it) }
        year?.let { addProperty("year", it) }
        description?.let { addProperty("description", it) }
        addProperty("license", license.code)
        addProperty("licenseNote", license.note)
        addProperty("licenseLabel", license.label())
        add("downloads", com.google.gson.JsonArray().apply { downloads.forEach { add(it.toJson()) } })
        add("links", com.google.gson.JsonArray().apply { links.forEach { add(it.toJson()) } })
        onlineReadUrl?.let { addProperty("onlineReadUrl", it) }
        addProperty("portal", portal)
        extra?.let { add("extra", it) }
    }
}

fun emptyBook(sourceId: String, title: String, authors: List<String>, license: License): Book =
    Book(id = "empty-$sourceId", sourceId = sourceId, title = title, authors = authors, license = license)

data class SourceSearchStatus(
    val sourceId: String,
    val name: String,
    val status: SearchStatus,
    val count: Int = 0,
    val total: Int? = null,
    val elapsedMs: Long = 0,
    val message: String? = null,
    val retryAfterMs: Long? = null,
    val category: String = "book",
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("sourceId", sourceId)
        addProperty("name", name)
        addProperty("category", category)
        addProperty("status", status.wire())
        addProperty("count", count)
        total?.let { addProperty("total", it) }
        addProperty("elapsedMs", elapsedMs)
        message?.let { addProperty("message", it) }
        retryAfterMs?.let { addProperty("retryAfterMs", it) }
    }
}

data class BrowserAvailability(
    val available: Boolean = false,
    val message: String = "Android 离线版不依赖本地 Chromium 浏览器",
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("available", available)
        addProperty("message", message)
        add("candidates", com.google.gson.JsonArray())
        add("warnings", com.google.gson.JsonArray())
    }
}

data class DownloadRecord(
    val id: String,
    val sourceId: String,
    val bookId: String,
    val title: String,
    val authors: List<String>,
    val format: String,
    val license: String,
    var status: String,
    var bytes: Long,
    var totalBytes: Long?,
    var error: String?,
    var filePath: String?,
    var libraryId: String?,
    val createdAt: Long,
    var updatedAt: Long,
    val directUrl: String? = null,
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("id", id)
        addProperty("sourceId", sourceId)
        addProperty("bookId", bookId)
        addProperty("title", title)
        add("authors", stringListJson(authors))
        addProperty("format", format)
        addProperty("license", license)
        addProperty("status", status)
        addProperty("bytes", bytes)
        totalBytes?.let { addProperty("totalBytes", it) } ?: add("totalBytes", com.google.gson.JsonNull.INSTANCE)
        error?.let { addProperty("error", it) } ?: add("error", com.google.gson.JsonNull.INSTANCE)
        filePath?.let { addProperty("filePath", it) } ?: add("filePath", com.google.gson.JsonNull.INSTANCE)
        libraryId?.let { addProperty("libraryId", it) } ?: add("libraryId", com.google.gson.JsonNull.INSTANCE)
        directUrl?.let { addProperty("directUrl", it) }
        addProperty("createdAt", createdAt)
        addProperty("updatedAt", updatedAt)
    }
}

data class LibraryRecord(
    val id: String,
    val sourceId: String,
    val bookId: String,
    val title: String,
    val authors: List<String>,
    val cover: String?,
    val format: String,
    val license: String,
    val filePath: String,
    val size: Long,
    var progress: JsonObject?,
    val addedAt: Long,
    var updatedAt: Long,
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("id", id)
        addProperty("sourceId", sourceId)
        addProperty("bookId", bookId)
        addProperty("title", title)
        add("authors", stringListJson(authors))
        cover?.let { addProperty("cover", it) } ?: add("cover", com.google.gson.JsonNull.INSTANCE)
        addProperty("format", format)
        addProperty("license", license)
        addProperty("filePath", filePath)
        addProperty("size", size)
        progress?.let { add("progress", it) } ?: add("progress", com.google.gson.JsonNull.INSTANCE)
        addProperty("addedAt", addedAt)
        addProperty("updatedAt", updatedAt)
    }
}

data class ReaderProgress(
    val mode: String,
    val value: Double,
    val location: String?,
    val label: String?,
    val updatedAt: Long,
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("mode", mode)
        addProperty("value", value)
        location?.let { addProperty("location", it) } ?: add("location", com.google.gson.JsonNull.INSTANCE)
        label?.let { addProperty("label", it) } ?: add("label", com.google.gson.JsonNull.INSTANCE)
        addProperty("updatedAt", updatedAt)
    }
}

data class OnlineReadResult(
    val sourceId: String,
    val sourceName: String,
    val url: String,
    val requestedUrl: String,
    val title: String,
    val authors: String?,
    val siteName: String?,
    val html: String,
    val textLength: Int,
    val mode: String,
    val prevUrl: String?,
    val nextUrl: String?,
    val prevLabel: String?,
    val nextLabel: String?,
    val truncated: Boolean,
    val downloads: List<DownloadOption> = emptyList(),
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("sourceId", sourceId)
        addProperty("sourceName", sourceName)
        addProperty("url", url)
        addProperty("requestedUrl", requestedUrl)
        addProperty("title", title)
        authors?.let { addProperty("authors", it) }
        siteName?.let { addProperty("siteName", it) }
        addProperty("html", html)
        addProperty("textLength", textLength)
        addProperty("mode", mode)
        prevUrl?.let { addProperty("prevUrl", it) }
        nextUrl?.let { addProperty("nextUrl", it) }
        prevLabel?.let { addProperty("prevLabel", it) }
        nextLabel?.let { addProperty("nextLabel", it) }
        if (downloads.isNotEmpty()) {
            add("downloads", com.google.gson.JsonArray().apply { downloads.forEach { add(it.toJson()) } })
        }
        addProperty("truncated", truncated)
        addProperty("fetchedAt", System.currentTimeMillis())
    }
}
