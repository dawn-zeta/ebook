package com.ebook.android

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

class GutendexSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "gutendex")
    private val bookCache = LinkedHashMap<String, Book>()
    private val timeoutMs = manifest.int("timeoutMs", 15000)

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val encoded = URLEncoder.encode(keyword, StandardCharsets.UTF_8.name()).replace("+", "%20")
        val url = "https://gutendex.com/books/?search=$encoded&page=$page"
        val res = httpClient.fetch(url = url, timeoutMs = timeoutMs, sourceId = sourceId)
        if (res.status >= 400) throw SourceError("HTTP", "Gutendex 返回 HTTP ${res.status}", res.status)
        val root = try {
            JsonParser.parseString(res.body.toString(StandardCharsets.UTF_8)).asJsonObject
        } catch (_: Exception) {
            throw SourceError("PARSE", "Gutendex 返回内容不是有效 JSON（接口可能暂时不可用）")
        }
        val arr = root.get("results")?.takeIf { it.isJsonArray }?.asJsonArray ?: JsonArray()
        val books = arr.mapNotNull { item ->
            if (!item.isJsonObject) return@mapNotNull null
            runCatching { parseBook(item.asJsonObject) }.getOrNull()?.also { cacheBook(it) }
        }
        val count = root.get("count")?.asIntOrNull()
        return books to count
    }

    override fun getBook(bookId: String): Book? = synchronized(bookCache) { bookCache[bookId] }

    private fun cacheBook(book: Book) {
        synchronized(bookCache) {
            bookCache[book.id] = book
            while (bookCache.size > 800) bookCache.remove(bookCache.keys.first())
        }
    }

    private fun parseBook(obj: JsonObject): Book {
        val gid = obj.get("id")?.asStringOrNull() ?: throw SourceError("PARSE", "缺少 id")
        val title = cleanText(obj.get("title")?.asStringOrNull())
        if (title.isBlank()) throw SourceError("PARSE", "缺少 title")
        val authors = obj.get("authors")?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull {
            if (!it.isJsonObject) return@mapNotNull null
            cleanText(it.asJsonObject.get("name")?.asStringOrNull()).takeIf { n -> n.isNotEmpty() }
        }.orEmpty()
        val formats = obj.get("formats")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        val downloads = ArrayList<DownloadOption>()
        val license = License("public-domain", "Project Gutenberg 公版电子书")
        fun formatUrl(key: String): String = formats.get(key)?.takeIf { it.isJsonPrimitive }?.asStringOrNull().orEmpty().trim()
        formatUrl("application/epub+zip").takeIf { it.isNotBlank() }?.let { downloads.add(DownloadOption("epub", it, null, "EPUB", license)) }
        val txt = formatUrl("text/plain; charset=utf-8").ifBlank { formatUrl("text/plain") }
        txt.takeIf { it.isNotBlank() }?.let { downloads.add(DownloadOption("txt", it, null, "TXT", license)) }
        formatUrl("application/x-mobipocket-ebook").takeIf { it.isNotBlank() }?.let {
            downloads.add(DownloadOption("mobi", it, null, "MOBI", license))
        }
        val bookUrl = formatUrl("url").ifBlank { "https://www.gutenberg.org/ebooks/$gid" }
        val online = formatUrl("text/html").ifBlank { formatUrl("text/html; charset=utf-8") }
            .ifBlank { "https://www.gutenberg.org/ebooks/$gid.html.images" }
        val cover = formatUrl("image/jpeg").takeIf { it.isNotBlank() }
        val languages = obj.get("languages")?.takeIf { it.isJsonArray }?.asJsonArray
            ?.mapNotNull { it.asStringOrNull() }?.filter { it.isNotBlank() }?.joinToString(",")
            ?: obj.get("language")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()
        val summary = obj.get("summaries")?.takeIf { it.isJsonArray }?.asJsonArray
            ?.firstOrNull { it.isJsonPrimitive }?.asStringOrNull()
            ?.let { cleanText(it).take(600) }?.takeIf { it.isNotBlank() }
        val extra = obj.deepCopyAsObject().apply { addProperty("gutenbergId", gid) }
        return Book(
            id = "$sourceId:$gid",
            sourceId = sourceId,
            title = title,
            authors = authors,
            cover = cover,
            language = languages,
            description = summary,
            downloads = downloads,
            links = listOf(BookLink("Gutenberg 书目页", bookUrl)),
            onlineReadUrl = online,
            license = license,
            extra = extra,
        )
    }
}
