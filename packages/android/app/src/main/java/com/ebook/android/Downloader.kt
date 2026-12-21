package com.ebook.android

import android.os.Handler
import android.os.Looper
import com.google.gson.JsonObject
import java.io.File
import java.util.Locale
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class Downloader(
    private val db: EBookDb,
    private val filesDir: File,
    private val registry: SourceRegistry,
    private val httpClient: HttpClient,
    private val policyStore: PolicyStore,
) {
    private val executor: ExecutorService = Executors.newFixedThreadPool(2)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val active = AtomicInteger(0)
    private val libraryDir = File(filesDir, "library").apply { mkdirs() }

    init {
        db.markInterruptedDownloads()
    }

    fun enqueue(sourceId: String, bookId: String, format: String): DownloadRecord {
        val book = registry.getBook(sourceId, bookId) ?: registry.getBook(bookId)
            ?: throw SourceError("NOT_FOUND", "未找到该图书的搜索缓存，请重新搜索后再下载")
        val fmt = format.trim().lowercase(Locale.ROOT)
        if (fmt.isEmpty()) throw SourceError("NOT_CONFIGURED", "必须指定下载格式")
        val option = book.downloads.firstOrNull { it.format.equals(fmt, true) }
        val canResolve = registry.supportsDownloadResolver(book.sourceId)
        if (option == null && !canResolve) throw SourceError("NOT_FOUND", "该来源没有提供 $fmt 格式的下载")
        val activeRecord = db.listDownloads(200).firstOrNull {
            it.bookId == book.id && it.format.equals(fmt, true) && (it.status == "queued" || it.status == "running")
        }
        if (activeRecord != null) return activeRecord
        val directUrl = book.extra?.get("directUrl")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()?.takeIf { it.isNotBlank() }
        val now = System.currentTimeMillis()
        val record = DownloadRecord(
            id = newId("dl"),
            sourceId = book.sourceId,
            bookId = book.id,
            title = book.title,
            authors = book.authors,
            format = fmt,
            license = book.license.code,
            status = "queued",
            bytes = 0,
            totalBytes = option?.sizeBytes,
            error = null,
            filePath = null,
            libraryId = null,
            createdAt = now,
            updatedAt = now,
            directUrl = directUrl,
        )
        db.insertDownload(record)
        val sourceName = registry.sourceName(book.sourceId)
        executor.submit { run(record, book, sourceName) }
        return record
    }

    fun enqueueDirect(
        sourceId: String,
        format: String,
        rawUrl: String,
        bookId: String? = null,
        title: String? = null,
        authors: List<String> = emptyList(),
        filename: String? = null,
    ): DownloadRecord {
        val src = sourceId.trim()
        if (src.isEmpty()) throw SourceError("NOT_CONFIGURED", "必须指定下载来源")
        val manifest = registry.manifestFor(src)
        val fmt = format.trim().lowercase(Locale.ROOT)
        if (fmt.isEmpty()) throw SourceError("NOT_CONFIGURED", "必须指定下载格式")
        if (fmt == "html" || fmt == "htm") {
            throw SourceError("UNSUPPORTED", "该链接是网页格式，请直接在线阅读或保存原网页")
        }
        if (!FORMAT_EXT.containsKey(fmt)) throw SourceError("UNSUPPORTED", "暂不支持直接下载 $fmt 格式")
        val safe = UrlSafety.assertPublicHttpUrl(rawUrl.trim())
        val host = hostFromUrl(safe)
        if (!UrlSafety.isReadHostAllowed(host, manifest)) {
            throw SourceError("FORBIDDEN", "下载地址不属于该书源声明的站点域名，已阻止下载")
        }
        val directUrl = runCatching { java.net.URI(safe).toString() }.getOrDefault(safe)
        val fileName = filename?.trim().orEmpty()
        val sourceBookId = bookId?.trim()?.take(200).orEmpty()
        val canResolve = registry.supportsDownloadResolver(src)
        val useResolver = canResolve && sourceBookId.isNotEmpty()
        val finalBookId = if (useResolver) sourceBookId else "direct_${sha1Hex("$src|$fmt|$directUrl").take(16)}"
        val finalTitle = title?.trim().orEmpty()
            .ifBlank { if (fileName.isNotEmpty()) File(fileName).name else "" }
            .ifBlank { "未命名文档" }
        val finalAuthors = authors.map { cleanText(it) }.filter { it.isNotEmpty() }
        val book = buildDirectBook(
            bookId = finalBookId,
            sourceId = src,
            format = fmt,
            url = directUrl,
            title = finalTitle,
            authors = finalAuthors,
            filename = fileName,
            direct = !useResolver,
        )
        registry.rememberBook(book)
        return enqueue(src, finalBookId, fmt)
    }

    fun retry(id: String): DownloadRecord {
        val old = db.getDownload(id) ?: throw SourceError("NOT_FOUND", "未找到下载记录")
        if (old.status != "error") throw SourceError("UNSUPPORTED", "只有失败的下载可以重试")
        val directUrl = old.directUrl
        if (!directUrl.isNullOrBlank()) {
            val useResolver = registry.supportsDownloadResolver(old.sourceId) && !old.bookId.startsWith("direct_")
            val book = buildDirectBook(
                bookId = old.bookId,
                sourceId = old.sourceId,
                format = old.format,
                url = directUrl,
                title = old.title,
                authors = old.authors,
                filename = null,
                direct = !useResolver,
            )
            registry.rememberBook(book)
            return enqueue(old.sourceId, old.bookId, old.format)
        }
        return enqueue(old.sourceId, old.bookId, old.format)
    }

    fun log(): List<String> = registry.downloadLogs

    private fun run(record: DownloadRecord, book: Book, sourceName: String) {
        active.incrementAndGet()
        try {
            db.updateDownload(record.id, mapOf("status" to "running", "updated_at" to System.currentTimeMillis()))
            val fmt = record.format
            val option = book.downloads.firstOrNull { it.format.equals(fmt, true) }
            val extra = book.extra
            val directUrl = extra?.get("directUrl")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()?.takeIf { it.isNotBlank() }
                ?: record.directUrl.orEmpty()
            val directFilename = extra?.get("directFilename")?.takeIf { it.isJsonPrimitive }?.asStringOrNull().orEmpty()
            var url = ""
            var filenameHint = ""
            if (directUrl.isNotBlank()) {
                url = directUrl
                filenameHint = directFilename
            } else if (registry.supportsDownloadResolver(book.sourceId)) {
                val baseUrl = option?.url.orEmpty()
                val resolved = if (baseUrl.isNotBlank()) resolveDownloadUrl(httpClient, book.sourceId, fmt, baseUrl) else ""
                url = resolved.ifBlank { baseUrl }
                if (url.isBlank()) throw SourceError("NOT_FOUND", "该来源没有提供 $fmt 格式的下载")
            } else if (option != null) {
                url = option.url
            } else {
                throw SourceError("NOT_FOUND", "该来源没有提供 $fmt 格式的下载")
            }
            val ext = FORMAT_EXT[fmt] ?: fmt.replace(Regex("[^a-z0-9]"), "").ifBlank { "bin" }
            val rawName = if (filenameHint.isNotBlank()) File(filenameHint).name else "${book.title}.$ext"
            val filename = sanitizeDownloadFilename(rawName, ext)
            val dir = File(libraryDir, safeSegment(book.sourceId))
            dir.mkdirs()
            val dest = uniqueFile(dir, filename)
            var lastSave = 0L
            val size = httpClient.downloadStream(
                url = url,
                dest = dest,
                timeoutMs = policyStore.current.downloadTimeoutMs,
                maxBytes = 512L * 1024 * 1024,
                sourceId = record.sourceId,
            ) { written, total ->
                val now = System.currentTimeMillis()
                if (now - lastSave > 300) {
                    lastSave = now
                    mainHandler.post {
                        db.updateDownload(
                            record.id,
                            mapOf(
                                "bytes" to written,
                                "total_bytes" to total,
                                "file_path" to dest.absolutePath,
                                "updated_at" to System.currentTimeMillis(),
                            )
                        )
                    }
                }
            }
            if (size <= 0) throw SourceError("PARSE", "下载结果为空文件")
            val libraryId = newId("lib")
            val lib = LibraryRecord(
                id = libraryId,
                sourceId = record.sourceId,
                bookId = book.id,
                title = book.title,
                authors = book.authors,
                cover = registry.bookCover(record.sourceId, book.id) ?: book.cover,
                format = record.format,
                license = record.license,
                filePath = dest.absolutePath,
                size = size,
                progress = null,
                addedAt = System.currentTimeMillis(),
                updatedAt = System.currentTimeMillis(),
            )
            db.insertLibrary(lib)
            db.updateDownload(
                record.id,
                mapOf(
                    "status" to "done",
                    "bytes" to size,
                    "total_bytes" to size,
                    "file_path" to dest.absolutePath,
                    "library_id" to libraryId,
                    "error" to null,
                    "updated_at" to System.currentTimeMillis(),
                )
            )
            registry.addDownloadLog("《${book.title}》下载完成 ${humanBytes(size)}")
            if (sourceName.isNotBlank() && sourceName != book.sourceId) registry.addDownloadLog("来源：$sourceName")
        } catch (e: Throwable) {
            val msg = toSourceError(e).message
            db.updateDownload(
                record.id,
                mapOf("status" to "error", "error" to msg, "updated_at" to System.currentTimeMillis())
            )
            registry.addDownloadLog("《${book.title}》下载失败：$msg")
        } finally {
            active.decrementAndGet()
        }
    }

    fun shutdown() {
        executor.shutdownNow()
    }

    private fun buildDirectBook(
        bookId: String,
        sourceId: String,
        format: String,
        url: String,
        title: String,
        authors: List<String>,
        filename: String?,
        direct: Boolean,
    ): Book {
        val label = FORMAT_LABELS[format] ?: format.uppercase(Locale.ROOT)
        val license = License("open-access", "用户提供的直链下载（具体许可以原页面为准）")
        val extra = JsonObject()
        if (direct) {
            extra.addProperty("directUrl", url)
            if (!filename.isNullOrBlank()) extra.addProperty("directFilename", filename)
        }
        return Book(
            id = bookId,
            sourceId = sourceId,
            title = title,
            authors = authors,
            license = license,
            downloads = listOf(DownloadOption(format, url, null, label, license)),
            links = emptyList(),
            extra = if (extra.entrySet().isNotEmpty()) extra else null,
        )
    }

    private fun safeSegment(input: String): String =
        input.replace(Regex("[^a-zA-Z0-9_-]"), "_").ifBlank { "source" }

    private fun sanitizeDownloadFilename(input: String, fallbackExt: String): String {
        var name = input.replace(Regex("[\\u0000-\\u001f<>:\"/\\\\|?*]"), "_")
            .replace(Regex("\\s+"), " ")
            .trim()
        name = name.replace(Regex("^\\.+"), "").replace(Regex("[. ]+$"), "")
        if (name.isEmpty()) name = "download"
        val hasExt = name.substringAfterLast('.', "").isNotEmpty() && name.contains('.')
        if (!hasExt && fallbackExt.isNotEmpty()) name = "$name.$fallbackExt"
        if (name.length > 110) {
            val idx = name.lastIndexOf('.')
            if (idx > 0) {
                val e = name.substring(idx)
                name = name.substring(0, (110 - e.length).coerceAtLeast(1)) + e
            } else {
                name = name.take(110)
            }
        }
        return name
    }

    private fun uniqueFile(dir: File, filename: String): File {
        val base = File(dir, filename)
        if (!base.exists()) return base
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        for (i in 2 until 100) {
            val candidate = File(dir, "$stem ($i)$ext")
            if (!candidate.exists()) return candidate
        }
        return File(dir, "$stem-${System.currentTimeMillis()}$ext")
    }

    companion object {
        private val FORMAT_EXT = mapOf(
            "epub" to "epub",
            "pdf" to "pdf",
            "txt" to "txt",
            "text" to "txt",
            "html" to "html",
            "htm" to "html",
            "htmlz" to "zip",
            "mobi" to "mobi",
            "azw3" to "azw3",
            "kepub" to "kepub.epub",
            "epub-advanced" to "epub",
            "fb2" to "fb2",
            "djvu" to "djvu",
            "zip" to "zip",
            "rtf" to "rtf",
            "doc" to "doc",
            "docx" to "docx",
        )
    }
}
