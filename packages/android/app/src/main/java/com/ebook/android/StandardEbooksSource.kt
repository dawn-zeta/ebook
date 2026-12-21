package com.ebook.android

import com.google.gson.JsonObject
import org.jsoup.Jsoup
import java.net.URI
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

class StandardEbooksSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "standard-ebooks")
    private val bookCache = LinkedHashMap<String, Book>()
    private val timeoutMs = manifest.int("timeoutMs", 20000)

    override val supportsDownloadResolver: Boolean get() = true

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val encoded = URLEncoder.encode(keyword, StandardCharsets.UTF_8.name()).replace("+", "%20")
        val url = "https://standardebooks.org/ebooks?page=$page&query=$encoded"
        val res = httpClient.fetch(url = url, timeoutMs = timeoutMs, sourceId = sourceId)
        if (res.status >= 400) throw SourceError("HTTP", "Standard Ebooks 返回 HTTP ${res.status}", res.status)
        val text = res.text()
        val doc = Jsoup.parse(text, "https://standardebooks.org/")
        val items = doc.select("li[typeof=schema:Book]")
        val errors = ArrayList<String>()
        val books = items.mapNotNull { li ->
            runCatching { parseBook(li) }
                .onFailure { errors.add(it.message ?: it.javaClass.simpleName) }
                .getOrNull()?.also { cacheBook(it) }
        }
        if (books.isEmpty() && errors.isNotEmpty()) throw SourceError("PARSE", "Standard Ebooks 解析失败：${errors.first()}")
        val total = liTotal(doc)
        return books to total
    }

    override fun getBook(bookId: String): Book? = synchronized(bookCache) { bookCache[bookId] }

    private fun cacheBook(book: Book) {
        synchronized(bookCache) {
            bookCache[book.id] = book
            while (bookCache.size > 800) bookCache.remove(bookCache.keys.first())
        }
    }

    private fun liTotal(doc: org.jsoup.nodes.Document): Int? {
        val text = doc.selectFirst(".results-pagination, .count, meta[property=\"schema:numItems\"]")?.attr("content")
            ?: doc.selectFirst(".results")?.text()
        return Regex("\\b(\\d{2,})\\b").find(text ?: "")?.groupValues?.get(1)?.toIntOrNull()
    }

    private fun parseBook(el: org.jsoup.nodes.Element): Book {
        val about = el.attr("about")
        val href = el.selectFirst("a[href]")?.attr("href").orEmpty()
        val rawPath = about.ifBlank { href }
        if (rawPath.isBlank()) throw SourceError("PARSE", "缺少书籍路径")
        val path = normalizePath(rawPath)
        val title = cleanText(
            (el.selectFirst(".title [property='schema:name']")
                ?: el.selectFirst("p.title a span")
                ?: el.selectFirst("[property='schema:name']")
                ?: el.selectFirst(".title, h3")
                ?: el.selectFirst("p a")
                ?: el.selectFirst("a"))?.text(),
        )
        if (title.isBlank()) throw SourceError("PARSE", "缺少标题")
        val authors = el.select("p.author [property='schema:name'], .author [property='schema:name'], [property=author] .name, [rel=author] .name, .author")
            .eachText().map { cleanText(it) }.filter { it.isNotEmpty() }.distinct()
        val cover = el.selectFirst("img[src]")?.attr("abs:src")?.takeIf { it.isNotBlank() }
        val description = cleanText(el.selectFirst("[property=description], .description")?.text()).takeIf { it.isNotBlank() }
        val slug = path.removePrefix("/ebooks/").trim('/').replace('/', '_')
        if (slug.isBlank()) throw SourceError("PARSE", "缺少书籍 slug")
        val bookUrl = "https://standardebooks.org$path"
        val baseDownload = "$bookUrl/downloads/$slug"
        val online = "$bookUrl/text"
        val license = License("public-domain", "Standard Ebooks 公版精排电子书")
        val downloads = listOf(
            DownloadOption("epub", "$baseDownload.epub", null, "EPUB", license),
            DownloadOption("azw3", "$baseDownload.azw3", null, "AZW3", license),
            DownloadOption("kepub", "$baseDownload.kepub.epub", null, "KEPUB", license),
            DownloadOption("epub-advanced", "${baseDownload}_advanced.epub", null, "EPUB 精排", license),
        )
        return Book(
            id = "$sourceId:$slug",
            sourceId = sourceId,
            title = title,
            authors = authors,
            cover = cover,
            description = description,
            language = "eng",
            license = license,
            downloads = downloads,
            links = listOf(BookLink("官网", bookUrl)),
            onlineReadUrl = online,
            extra = JsonObject().apply {
                addProperty("path", path)
                addProperty("slug", slug)
                addProperty("about", about)
            },
        )
    }

    private fun normalizePath(raw: String): String {
        val value = raw.trim()
        if (value.startsWith("http://") || value.startsWith("https://")) {
            val p = runCatching { URI(value).path }.getOrNull() ?: return "/"
            return if (p.startsWith("/")) p.trimEnd('/') else "/$p".trimEnd('/')
        }
        return if (value.startsWith("/")) value.trimEnd('/') else "/$value".trimEnd('/')
    }
}
