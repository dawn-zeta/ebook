package com.ebook.android

import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import org.jsoup.Jsoup
import java.net.URLEncoder
import java.nio.charset.StandardCharsets

private fun encodeComponent(value: String): String =
    URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")

private fun isHttpUrlValue(value: String?): Boolean = value != null && Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(value.trim())

private fun htmlToPlain(raw: String): String = Jsoup.parse(raw).text()

private fun decodeXmlEntities(text: String): String {
    val named = mapOf(
        "nbsp" to " ",
        "lt" to "<",
        "gt" to ">",
        "quot" to "\"",
        "apos" to "'",
        "amp" to "&",
    )
    var out = Regex("&#x([0-9a-fA-F]+);").replace(text) { m ->
        val code = m.groupValues[1].toIntOrNull(16)
        if (code != null && Character.isValidCodePoint(code)) String(Character.toChars(code)) else m.value
    }
    out = Regex("&#(\\d+);").replace(out) { m ->
        val code = m.groupValues[1].toIntOrNull()
        if (code != null && Character.isValidCodePoint(code)) String(Character.toChars(code)) else m.value
    }
    return Regex("&([a-zA-Z]+);").replace(out) { m -> named[m.groupValues[1]] ?: m.value }
}

private fun JsonObject.arrOrEmpty(key: String): JsonArray =
    get(key)?.takeIf { it.isJsonArray }?.asJsonArray ?: JsonArray()

private fun JsonObject.objOrNull(key: String): JsonObject? =
    get(key)?.takeIf { it.isJsonObject }?.asJsonObject

private class CachedBooks {
    private val cache = LinkedHashMap<String, Book>()

    fun put(book: Book) {
        synchronized(cache) {
            cache[book.id] = book
            while (cache.size > 800) cache.remove(cache.keys.first())
        }
    }

    fun get(id: String): Book? = synchronized(cache) { cache[id] }
}

class ArxivSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "arxiv")
    private val timeoutMs = manifest.int("timeoutMs", 20000)
    private val cache = CachedBooks()

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val limit = 20
        val start = (page - 1) * limit
        val url = "https://export.arxiv.org/api/query?search_query=${buildQuery(keyword)}&start=$start&max_results=$limit&sortBy=relevance&sortOrder=descending"
        val res = httpClient.fetch(
            url = url,
            headers = mapOf("Accept" to "application/atom+xml"),
            timeoutMs = minOf(timeoutMs, 18000).coerceAtLeast(5000),
            sourceId = sourceId,
        )
        if (res.status >= 400) throw SourceError("HTTP", "arXiv 返回 HTTP ${res.status}", res.status)
        val body = res.text()
        if (!Regex("<feed[\\s>]", RegexOption.IGNORE_CASE).containsMatchIn(body)) {
            throw SourceError("PARSE", "arXiv 返回内容不是有效的 Atom 响应（接口可能暂时不可用）")
        }
        val total = Regex("<opensearch:totalResults[^>]*>(\\d+)</opensearch:totalResults>", RegexOption.IGNORE_CASE)
            .find(body)?.groupValues?.get(1)?.toIntOrNull()
        val books = ArrayList<Book>()
        Regex("<entry>([\\s\\S]*?)</entry>").findAll(body).forEach { entry ->
            val block = entry.groupValues[1]
            val rawId = cleanText(decodeXmlEntities(tagValue(block, "id").replace(Regex("<[^>]+>"), " ")))
            val title = cleanText(decodeXmlEntities(tagValue(block, "title").replace(Regex("<[^>]+>"), " ")))
            if (rawId.isBlank() || title.isBlank()) return@forEach
            val absId = Regex("/abs/([^/?#]+)").find(rawId)?.groupValues?.get(1)
                ?: rawId.replace(Regex("^https?://[^/]+/"), "")
            val absUrl = "https://arxiv.org/abs/$absId"
            var pdfUrl = ""
            Regex("<link\\b[^>]*?/?>").findAll(block).forEach { linkMatch ->
                if (pdfUrl.isNotBlank()) return@forEach
                val tag = linkMatch.value
                val href = decodeXmlEntities(attrValue(tag, "href"))
                val type = attrValue(tag, "type")
                val linkTitle = attrValue(tag, "title")
                if (Regex("pdf", RegexOption.IGNORE_CASE).containsMatchIn(linkTitle) || Regex("application/pdf", RegexOption.IGNORE_CASE).containsMatchIn(type)) {
                    pdfUrl = href.replace(Regex("^http://", RegexOption.IGNORE_CASE), "https://")
                }
            }
            if (pdfUrl.isBlank()) pdfUrl = "https://arxiv.org/pdf/$absId"
            val authors = ArrayList<String>()
            Regex("<author>([\\s\\S]*?)</author>").findAll(block).forEach { author ->
                val name = cleanText(decodeXmlEntities(tagValue(author.groupValues[1], "name").replace(Regex("<[^>]+>"), " ")))
                if (name.isNotBlank()) authors.add(name)
            }
            val published = cleanText(decodeXmlEntities(tagValue(block, "published").replace(Regex("<[^>]+>"), " ")))
            val summary = cleanText(decodeXmlEntities(tagValue(block, "summary").replace(Regex("<[^>]+>"), " ")))
            val primaryCat = Regex("<arxiv:primary_category[^>]*term=\"([^\"]+)\"").find(block)?.groupValues?.get(1).orEmpty()
            val license = License("open-access", "arXiv 公开预印本（许可因论文而异，以 arXiv 页面为准）")
            val extra = JsonObject().apply {
                addProperty("arxivId", absId)
                addProperty("primaryCategory", primaryCat)
            }
            val book = Book(
                id = "$sourceId:$absId",
                sourceId = sourceId,
                title = title,
                authors = authors,
                year = published.take(4).takeIf { Regex("^\\d{4}$").matches(it) },
                description = summary.take(1200).takeIf { it.isNotBlank() },
                license = license,
                downloads = listOf(DownloadOption("pdf", pdfUrl, null, "PDF", license)),
                links = listOf(BookLink("arXiv 摘要页", absUrl)),
                onlineReadUrl = absUrl,
                extra = extra,
            )
            cache.put(book)
            books.add(book)
        }
        return books to total
    }

    override fun getBook(bookId: String): Book? = cache.get(bookId)

    private fun buildQuery(keyword: String): String {
        val terms = keyword.split(Regex("\\s+"))
            .map { it.replace(Regex("[\"'()\\[\\]:]"), "").trim() }
            .filter { it.isNotEmpty() }
        if (terms.isEmpty()) return "all:${encodeComponent(keyword)}"
        return terms.joinToString("+AND+") { "all:${encodeComponent(it)}" }
    }

    private fun tagValue(block: String, name: String): String {
        val m = Regex("<$name[^>]*>([\\s\\S]*?)</$name>", RegexOption.IGNORE_CASE).find(block) ?: return ""
        return m.groupValues[1]
    }

    private fun attrValue(tag: String, name: String): String {
        val m = Regex("(?:^|\\s)$name=\"([^\"]*)\"").find(tag) ?: return ""
        return m.groupValues[1]
    }
}

class DoajSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "doaj")
    private val timeoutMs = manifest.int("timeoutMs", 15000)
    private val cache = CachedBooks()

    private data class DoajLink(val type: String, val url: String, val contentType: String)

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val limit = 20
        val url = "https://doaj.org/api/search/articles/${encodeComponent(keyword)}?page=$page&pageSize=$limit"
        val res = httpClient.fetch(
            url = url,
            headers = mapOf("Accept" to "application/json"),
            timeoutMs = timeoutMs,
            sourceId = sourceId,
        )
        if (res.status >= 400) throw SourceError("HTTP", "DOAJ 返回 HTTP ${res.status}", res.status)
        val data = try {
            JsonParser.parseString(res.text()).asJsonObject
        } catch (_: Exception) {
            throw SourceError("PARSE", "DOAJ 返回内容不是有效 JSON（接口可能暂时不可用）")
        }
        val results = data.arrOrEmpty("results")
        val books = ArrayList<Book>()
        results.forEach { itemEl ->
            if (!itemEl.isJsonObject) return@forEach
            val item = itemEl.asJsonObject
            val bib = item.objOrNull("bibjson") ?: return@forEach
            val title = cleanText(bib.str("title"))
            if (title.isBlank()) return@forEach
            val identifiers = bib.arrOrEmpty("identifier")
            val doi = identifiers.firstOrNull {
                it.isJsonObject && it.asJsonObject.str("type").equals("doi", true) && it.asJsonObject.str("id").trim().isNotEmpty()
            }?.asJsonObject?.str("id")?.trim().orEmpty()
            val itemId = item.str("id").trim()
            val id = doi.ifBlank { itemId }
            if (id.isBlank()) return@forEach
            val authors = bib.arrOrEmpty("author").mapNotNull { a ->
                if (!a.isJsonObject) null else cleanText(a.asJsonObject.str("name")).takeIf { it.isNotEmpty() }
            }
            val rawLinks = bib.arrOrEmpty("link").mapNotNull { l ->
                if (!l.isJsonObject) return@mapNotNull null
                val o = l.asJsonObject
                val linkUrl = o.str("url").trim()
                if (!isHttpUrlValue(linkUrl)) null else DoajLink(o.str("type"), linkUrl, o.str("content_type"))
            }
            val downloads = ArrayList<DownloadOption>()
            val seen = HashSet<String>()
            val license = License("open-access", "DOAJ 开放获取期刊论文（多为 CC 协议，具体以论文页面为准）")
            for (l in rawLinks) {
                if (!seen.add(l.url)) continue
                if (isPdfLink(l)) {
                    downloads.add(DownloadOption("pdf", l.url, null, "PDF", license))
                } else if (isEpubLink(l)) {
                    downloads.add(DownloadOption("epub", l.url, null, "EPUB", license))
                }
            }
            val doiUrl = if (doi.isNotBlank()) "https://doi.org/$doi" else ""
            val recordUrl = "https://doaj.org/article/${itemId.ifBlank { id }}"
            val fulltext = rawLinks.firstOrNull { it.type.equals("fulltext", true) } ?: rawLinks.firstOrNull()
            val readableLinks = rawLinks.filter { !isPdfLink(it) && !isEpubLink(it) && !isXmlLink(it) }
            val readPage = readableLinks.firstOrNull { it.type.equals("fulltext", true) }
                ?: readableLinks.firstOrNull { doiUrl.isBlank() || it.url != doiUrl }
            val links = ArrayList<BookLink>()
            if (fulltext != null && fulltext.url != doiUrl && !isXmlLink(fulltext)) links.add(BookLink("全文页面", fulltext.url))
            if (doiUrl.isNotBlank()) links.add(BookLink("DOI", doiUrl))
            links.add(BookLink("DOAJ 记录", recordUrl))
            val onlineReadUrl = readPage?.url ?: doiUrl.ifBlank { recordUrl }
            val journal = bib.objOrNull("journal") ?: JsonObject()
            val journalTitle = cleanText(journal.str("title"))
            val abstractText = cleanText(bib.str("abstract"))
            val year = cleanText(bib.str("year"))
            val extra = JsonObject().apply {
                addProperty("doi", doi)
                addProperty("journal", journalTitle)
                addProperty("volume", journal.str("volume"))
                addProperty("issue", journal.str("number"))
            }
            val desc = listOf(if (journalTitle.isNotBlank()) "【$journalTitle】" else "", abstractText)
                .filter { it.isNotBlank() }.joinToString(" ").take(1200)
            val book = Book(
                id = "$sourceId:$id",
                sourceId = sourceId,
                title = title,
                authors = authors,
                year = year.take(4).takeIf { Regex("^\\d{4}").containsMatchIn(year) },
                description = desc.takeIf { it.isNotBlank() },
                license = license,
                downloads = downloads,
                links = links,
                onlineReadUrl = onlineReadUrl,
                extra = extra,
            )
            cache.put(book)
            books.add(book)
        }
        val total = data.get("total")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()
        return books to total
    }

    override fun getBook(bookId: String): Book? = cache.get(bookId)

    private fun urlParts(rawUrl: String): Pair<String, String> {
        val noHash = rawUrl.substringBefore('#')
        val qIndex = noHash.indexOf('?')
        val beforeQuery = if (qIndex >= 0) noHash.substring(0, qIndex) else noHash
        val query = if (qIndex >= 0) noHash.substring(qIndex + 1) else ""
        return beforeQuery.replace(Regex("^https?://[^/]*", RegexOption.IGNORE_CASE), "").lowercase() to query.lowercase()
    }

    private fun isPdfLink(link: DoajLink): Boolean {
        if (!isHttpUrlValue(link.url)) return false
        if (Regex("pdf", RegexOption.IGNORE_CASE).containsMatchIn(link.contentType)) return true
        val (pathname, query) = urlParts(link.url)
        if (Regex("\\.pdf$").containsMatchIn(pathname)) return true
        if (Regex("(^|/)(pdf|pdfs)(/|$)").containsMatchIn(pathname)) return true
        return Regex("(^|&)(type|format|output|mode|download)=(pdf|printable)(&|$)").containsMatchIn(query)
    }

    private fun isEpubLink(link: DoajLink): Boolean {
        if (!isHttpUrlValue(link.url)) return false
        if (Regex("epub", RegexOption.IGNORE_CASE).containsMatchIn(link.contentType)) return true
        val (pathname, query) = urlParts(link.url)
        if (Regex("\\.epub$").containsMatchIn(pathname)) return true
        return Regex("(^|&)(type|format)=(epub)(&|$)").containsMatchIn(query)
    }

    private fun isXmlLink(link: DoajLink): Boolean {
        if (!isHttpUrlValue(link.url)) return false
        if (Regex("xml", RegexOption.IGNORE_CASE).containsMatchIn(link.contentType)) return true
        val (pathname, query) = urlParts(link.url)
        if (Regex("(^|/)(xml|jats)(/|$)").containsMatchIn(pathname)) return true
        return Regex("(^|&)(type|format)=(xml|jats)(&|$)").containsMatchIn(query)
    }
}

class OpenAlexSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "openalex")
    private val timeoutMs = manifest.int("timeoutMs", 15000)
    private val cache = CachedBooks()

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val limit = 20
        val select = listOf(
            "id",
            "display_name",
            "publication_year",
            "authorships",
            "best_oa_location",
            "primary_location",
            "open_access",
            "doi",
            "type",
            "abstract_inverted_index",
        ).joinToString(",")
        val url = "https://api.openalex.org/works?search=${encodeComponent(keyword)}&page=$page&per-page=$limit&select=$select"
        val res = httpClient.fetch(
            url = url,
            headers = mapOf("Accept" to "application/json"),
            timeoutMs = timeoutMs,
            sourceId = sourceId,
        )
        if (res.status >= 400) throw SourceError("HTTP", "OpenAlex 返回 HTTP ${res.status}", res.status)
        val data = try {
            JsonParser.parseString(res.text()).asJsonObject
        } catch (_: Exception) {
            throw SourceError("PARSE", "OpenAlex 返回内容不是有效 JSON（接口可能暂时不可用）")
        }
        val items = data.arrOrEmpty("results")
        val books = ArrayList<Book>()
        items.forEach { wEl ->
            if (!wEl.isJsonObject) return@forEach
            val w = wEl.asJsonObject
            val workId = w.str("id").trim()
            if (!isHttpUrlValue(workId)) return@forEach
            val title = w.str("display_name").trim()
            if (title.isBlank()) return@forEach
            val shortId = workId.replace(Regex("^https?://openalex\\.org/"), "")
            val authors = w.arrOrEmpty("authorships").mapNotNull { a ->
                if (!a.isJsonObject) null else cleanText(a.asJsonObject.objOrNull("author")?.str("display_name").orEmpty()).takeIf { it.isNotEmpty() }
            }
            val best = w.objOrNull("best_oa_location")
            val primary = w.objOrNull("primary_location")
            val openAccess = w.objOrNull("open_access") ?: JsonObject()
            val venue = cleanText(primary?.objOrNull("source")?.str("display_name") ?: best?.objOrNull("source")?.str("display_name") ?: "").let {
                if (it.isNotBlank()) it else cleanText(best?.objOrNull("source")?.str("display_name").orEmpty())
            }
            val doi = w.str("doi").trim()
            val bestLanding = httpOrEmpty(best?.str("landing_page_url"))
            val primaryLanding = httpOrEmpty(primary?.str("landing_page_url"))
            val landing = bestLanding.ifBlank { primaryLanding }.ifBlank { httpOrEmpty(doi) }.ifBlank { workId }
            val bestPdf = httpOrEmpty(best?.str("pdf_url"))
            val primaryPdf = httpOrEmpty(primary?.str("pdf_url"))
            val oaUrl = httpOrEmpty(openAccess.str("oa_url"))
            val pdf = listOf(bestPdf, primaryPdf, oaUrl).firstOrNull { candidate ->
                candidate.isNotBlank() && (candidate == bestPdf || candidate == primaryPdf || looksLikePdfUrl(candidate))
            }.orEmpty()
            val isOa = openAccess.bool("is_oa")
            val oaStatus = openAccess.str("oa_status")
            val license = if (isOa) {
                License("open-access", "开放获取论文（${oaStatus.ifBlank { "oa" }}）")
            } else {
                License("metadata-only", "非开放获取文献：仅提供元数据与官网/DOI 入口")
            }
            val downloads = if (pdf.isNotBlank()) listOf(DownloadOption("pdf", pdf, null, "PDF", license)) else emptyList()
            val links = ArrayList<BookLink>()
            links.add(BookLink("论文页面", landing))
            if (isHttpUrlValue(doi) && doi != landing) links.add(BookLink("DOI", doi))
            links.add(BookLink("OpenAlex 记录", workId))
            val abstractText = buildAbstract(w.objOrNull("abstract_inverted_index"))
            val typeLabel = w.str("type", "work").replace("-", " ")
            val prefix = listOf(venue, typeLabel).filter { it.isNotBlank() }.joinToString(" · ")
            val desc = listOf(if (prefix.isNotBlank()) "【$prefix】" else "", abstractText)
                .filter { it.isNotBlank() }.joinToString(" ").take(1200)
            val year = w.get("publication_year")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.toString()
            val extra = JsonObject().apply {
                addProperty("openAlexId", shortId)
                addProperty("type", w.str("type"))
                addProperty("venue", venue)
                addProperty("oaStatus", oaStatus)
            }
            val book = Book(
                id = "$sourceId:$shortId",
                sourceId = sourceId,
                title = title,
                authors = authors,
                year = year,
                description = desc.takeIf { it.isNotBlank() },
                license = license,
                downloads = downloads,
                links = links,
                onlineReadUrl = landing,
                extra = extra,
            )
            cache.put(book)
            books.add(book)
        }
        val total = data.objOrNull("meta")?.get("count")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()
        return books to total
    }

    override fun getBook(bookId: String): Book? = cache.get(bookId)

    private fun httpOrEmpty(value: String?): String = value?.trim()?.takeIf { isHttpUrlValue(it) }.orEmpty()

    private fun looksLikePdfUrl(value: String): Boolean {
        if (!isHttpUrlValue(value)) return false
        val noHash = value.substringBefore('#')
        val qIndex = noHash.indexOf('?')
        val beforeQuery = if (qIndex >= 0) noHash.substring(0, qIndex) else noHash
        val query = if (qIndex >= 0) noHash.substring(qIndex + 1) else ""
        val pathname = beforeQuery.replace(Regex("^https?://[^/]*", RegexOption.IGNORE_CASE), "").lowercase()
        if (Regex("\\.pdf$").containsMatchIn(pathname)) return true
        if (Regex("(^|/)(pdf|pdfs)(/|$)").containsMatchIn(pathname)) return true
        return Regex("(^|&)(type|format|output|mode|download)=(pdf|printable)(&|$)", RegexOption.IGNORE_CASE).containsMatchIn(query)
    }

    private fun buildAbstract(inv: JsonObject?): String {
        if (inv == null) return ""
        val positions = ArrayList<Pair<Int, String>>()
        inv.entrySet().forEach { (word, listEl) ->
            if (listEl.isJsonArray) {
                listEl.asJsonArray.forEach { posEl ->
                    posEl.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.let { positions.add(it to word) }
                }
            }
        }
        if (positions.isEmpty()) return ""
        positions.sortBy { it.first }
        return positions.joinToString(" ") { it.second }.replace(Regex("\\s+"), " ").trim()
    }
}

class OpenStaxSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "openstax")
    private val timeoutMs = manifest.int("timeoutMs", 15000)
    private val cache = CachedBooks()

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val limit = 20
        val offset = (page - 1) * limit
        val fields = listOf(
            "title",
            "authors",
            "description",
            "cover_url",
            "publish_date",
            "license_name",
            "license_version",
            "pdf_url",
            "webview_rex_link",
        ).joinToString(",")
        val url = "https://openstax.org/apps/cms/api/v2/pages/?type=books.Book&fields=$fields&limit=$limit&offset=$offset&search=${encodeComponent(keyword)}"
        val res = httpClient.fetch(
            url = url,
            headers = mapOf("Accept" to "application/json"),
            timeoutMs = timeoutMs,
            sourceId = sourceId,
        )
        if (res.status >= 400) throw SourceError("HTTP", "OpenStax 返回 HTTP ${res.status}", res.status)
        val data = try {
            JsonParser.parseString(res.text()).asJsonObject
        } catch (_: Exception) {
            throw SourceError("PARSE", "OpenStax 返回内容不是有效 JSON（接口可能暂时不可用）")
        }
        val items = data.arrOrEmpty("items")
        val books = ArrayList<Book>()
        items.forEach { bEl ->
            if (!bEl.isJsonObject) return@forEach
            val b = bEl.asJsonObject
            val meta = b.objOrNull("meta") ?: JsonObject()
            val slug = meta.str("slug").trim()
            val title = b.str("title").trim()
            if (slug.isBlank() || title.isBlank()) return@forEach
            val authors = b.arrOrEmpty("authors").mapNotNull { a ->
                if (!a.isJsonObject) null else cleanText(a.asJsonObject.objOrNull("value")?.str("name").orEmpty()).takeIf { it.isNotEmpty() }
            }
            val htmlUrl = meta.str("html_url").trim()
            val detailUrl = if (isHttpUrlValue(htmlUrl)) htmlUrl else "https://openstax.org/details/books/$slug"
            val webview = b.str("webview_rex_link").trim()
            val readerUrl = if (isHttpUrlValue(webview)) webview else detailUrl
            val pdfUrl = b.str("pdf_url").trim()
            val licenseName = listOf(b.str("license_name"), b.str("license_version")).filter { it.isNotBlank() }.joinToString(" ")
            val license = License(
                "open-access",
                if (licenseName.isNotBlank()) "OpenStax 开放获取教材（$licenseName）" else "OpenStax 开放获取教材（具体许可以官网为准）",
            )
            val downloads = if (isHttpUrlValue(pdfUrl)) listOf(DownloadOption("pdf", pdfUrl, null, "PDF", license)) else emptyList()
            val cover = b.str("cover_url").trim().takeIf { isHttpUrlValue(it) }
            val publishDate = b.str("publish_date")
            val desc = htmlToPlain(b.str("description")).take(600).takeIf { it.isNotBlank() }
            val extra = JsonObject().apply { addProperty("slug", slug) }
            val book = Book(
                id = "$sourceId:$slug",
                sourceId = sourceId,
                title = title,
                authors = authors,
                cover = cover,
                year = publishDate.take(4).takeIf { Regex("^\\d{4}$").matches(it) },
                description = desc,
                license = license,
                downloads = downloads,
                links = listOf(BookLink("OpenStax 书目页", detailUrl)),
                onlineReadUrl = readerUrl,
                extra = extra,
            )
            cache.put(book)
            books.add(book)
        }
        val total = data.objOrNull("meta")?.get("total_count")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()
        return books to total
    }

    override fun getBook(bookId: String): Book? = cache.get(bookId)
}

class WikisourceSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val sourceId = manifest.str("id", "wikisource")
    private val timeoutMs = manifest.int("timeoutMs", 15000)
    private val cache = CachedBooks()

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val limit = 20
        val offset = (page - 1) * limit
        val url = "https://zh.wikisource.org/w/api.php?action=query&list=search&srsearch=${encodeComponent(keyword)}&srnamespace=0&srlimit=$limit&sroffset=$offset&format=json&formatversion=2"
        val res = httpClient.fetch(
            url = url,
            headers = mapOf("Accept" to "application/json"),
            timeoutMs = timeoutMs,
            sourceId = sourceId,
        )
        if (res.status >= 400) throw SourceError("HTTP", "维基文库返回 HTTP ${res.status}", res.status)
        val data = try {
            JsonParser.parseString(res.text()).asJsonObject
        } catch (_: Exception) {
            throw SourceError("PARSE", "维基文库返回内容不是有效 JSON（接口可能暂时不可用）")
        }
        val query = data.objOrNull("query") ?: JsonObject()
        val hits = query.arrOrEmpty("search")
        val books = ArrayList<Book>()
        hits.forEach { hEl ->
            if (!hEl.isJsonObject) return@forEach
            val h = hEl.asJsonObject
            val title = h.str("title").trim()
            if (title.isBlank()) return@forEach
            val link = pageUrl(title)
            val pageId = h.get("pageid")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()
            val license = License("open-access", "维基文库公版与自由许可文献（页面内容通常以 CC BY-SA 协议发布，具体以官网为准）")
            val extra = JsonObject().apply {
                addProperty("pageId", pageId ?: title)
                h.get("wordcount")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.let { addProperty("wordCount", it) }
            }
            val snippet = htmlToPlain(h.str("snippet")).take(300).takeIf { it.isNotBlank() }
            val book = Book(
                id = "$sourceId:${pageId ?: title}",
                sourceId = sourceId,
                title = title,
                authors = emptyList(),
                description = snippet,
                license = license,
                downloads = listOf(DownloadOption("epub", epubUrl(title), null, "EPUB", license)),
                links = listOf(BookLink("维基文库页面", link)),
                onlineReadUrl = link,
                extra = extra,
            )
            cache.put(book)
            books.add(book)
        }
        val total = query.objOrNull("searchinfo")?.get("totalhits")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()
        return books to total
    }

    override fun getBook(bookId: String): Book? = cache.get(bookId)

    private fun epubUrl(title: String): String =
        "https://ws-export.wmcloud.org/?lang=zh&format=epub&page=${encodeComponent(title)}"

    private fun pageUrl(title: String): String {
        val path = title.replace(" ", "_").split("/").joinToString("/") { encodeComponent(it) }
        return "https://zh.wikisource.org/wiki/$path"
    }
}
