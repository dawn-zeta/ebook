package com.ebook.android

import com.google.gson.Gson
import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.google.gson.JsonPrimitive
import com.jayway.jsonpath.Configuration
import com.jayway.jsonpath.JsonPath
import com.jayway.jsonpath.Option
import com.jayway.jsonpath.spi.json.GsonJsonProvider
import com.jayway.jsonpath.spi.mapper.GsonMappingProvider
import org.jsoup.Jsoup
import org.jsoup.nodes.Element
import java.nio.charset.StandardCharsets

private val ruleGson: Gson = GsonBuilder().serializeNulls().create()
private val jsonPathConf: Configuration = Configuration.builder()
    .jsonProvider(GsonJsonProvider())
    .mappingProvider(GsonMappingProvider())
    .options(Option.SUPPRESS_EXCEPTIONS)
    .build()

class RuleSource(
    override val manifest: JsonObject,
    private val spec: JsonObject,
    private val httpClient: HttpClient,
) : SourceRuntime {
    private val id = manifest.str("id")
    private val bookCache = LinkedHashMap<String, Book>()
    private val searchSpec = spec.get("search")?.asJsonObject ?: throw SourceError("PARSE", "书源缺少 search")
    private val fields = spec.get("fields")?.asJsonObject ?: JsonObject()
    private val templates = spec.get("templates")?.asJsonObject ?: JsonObject()
    private val downloads = spec.get("downloads")?.asJsonObject ?: JsonObject()
    private val license = License(
        spec.get("license")?.takeIf { it.isJsonPrimitive }?.asStringOrNull().orEmpty(),
        spec.get("licenseNote")?.takeIf { it.isJsonPrimitive }?.asStringOrNull().orEmpty(),
    )
    private val timeoutMs = manifest.int("timeoutMs", 15000)

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        val urlTpl = searchSpec.str("url").ifBlank { templates.str("search") }
        if (urlTpl.isBlank()) throw SourceError("PARSE", "书源缺少 search.url")
        val url = fill(urlTpl, keyword, page)
        val method = searchSpec.str("method", "GET").uppercase()
        val headers = mergedHeaders(searchSpec.get("headers")?.takeIf { it.isJsonObject }?.asJsonObject)
        val body = searchSpec.get("body")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()?.let { fill(it, keyword, page) }
        val mode = searchSpec.str("mode", guessMode(url)).lowercase()
        val res = httpClient.fetch(url = url, method = method, headers = headers, body = body, timeoutMs = timeoutMs, sourceId = id)
        if (res.status >= 400) throw SourceError("HTTP", "书源返回 HTTP ${res.status}", res.status)
        val text = res.body.toString(StandardCharsets.UTF_8)
        val items = if (mode == "json") jsonItems(text) else htmlItems(text)
        val pageSize = searchSpec.int("pageSize", items.size.coerceAtLeast(20))
        val totalExpr = searchSpec.get("total")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()
        val total = if (mode == "json" && !totalExpr.isNullOrBlank()) parseTotal(totalExpr, text) else null
        val books = items.mapNotNull { item ->
            runCatching {
                parseBook(item, mode)
            }.getOrNull()?.also { cacheBook(it) }
        }
        return books to (total ?: if (books.isEmpty() && page == 1) 0 else null)
    }

    override fun getBook(bookId: String): Book? = bookCache[bookId]

    private fun cacheBook(book: Book) {
        synchronized(bookCache) {
            bookCache[book.id] = book
            while (bookCache.size > 800) bookCache.remove(bookCache.keys.first())
        }
    }

    private fun mergedHeaders(extra: JsonObject?): Map<String, String> {
        val out = LinkedHashMap<String, String>()
        manifest.get("headers")?.takeIf { it.isJsonObject }?.asJsonObject?.entrySet()?.forEach {
            out[it.key] = it.value.asStringOrNull().orEmpty()
        }
        extra?.entrySet()?.forEach { out[it.key] = it.value.asStringOrNull().orEmpty() }
        return out
    }

    private fun fill(tpl: String, keyword: String, page: Int): String =
        tpl.replace(Regex("\\{\\{\\s*keyword\\s*\\}\\}"), java.net.URLEncoder.encode(keyword, "UTF-8"))
            .replace(Regex("\\{\\{\\s*page\\s*\\}\\}"), page.toString())

    private fun guessMode(url: String): String {
        val q = url.substringAfter('?', "").lowercase()
        val path = url.substringBefore('?').lowercase()
        if (q.contains("fmt=json") || q.contains("output=json") || q.contains("format=json")) return "json"
        if (path.endsWith(".json")) return "json"
        return "html"
    }

    private fun jsonItems(text: String): List<Any> {
        val root = JsonParser.parseString(text)
        val listExpr = searchSpec.str("list")
        val values = readJson(root, listExpr)
        val result = ArrayList<Any>()
        normalizeList(values, result)
        return result
    }

    private fun htmlItems(text: String): List<Element> {
        val doc = Jsoup.parse(text)
        val selector = searchSpec.str("list")
        return doc.select(selector)
    }

    private fun parseTotal(expr: String, text: String): Int? {
        val root = runCatching { JsonParser.parseString(text) }.getOrNull() ?: return null
        val values = ArrayList<Any>()
        normalizeList(readJson(root, expr), values)
        val value = values.firstOrNull()
        return value?.let { parseTotalValue(it) }
    }

    private fun parseBook(item: Any, mode: String): Book {
        val rawFields = rawFieldMap(item, mode)
        val title = cleanText(stringify(rawFields["title"]))
        if (title.isBlank()) throw SourceError("PARSE", "书籍缺少 title")
        val authors = firstList(item, fields, mode, "author", "authors", "creator", "creators")
            .map { cleanText(it) }.filter { it.isNotEmpty() }
        val coverRaw = cleanText(stringify(rawFields["cover"]))
        val coverTpl = templates.str("cover")
        val cover = if (coverTpl.isNotBlank()) {
            applyTemplate(coverTpl, rawFields, coverRaw).takeIf { isHttpUrl(it) }
        } else {
            coverRaw.takeIf { isHttpUrl(it) }
        }
        val description = cleanText(stringify(rawFields["description"]))
        val year = cleanText(stringify(rawFields["year"]))
        val language = cleanText(stringify(rawFields["language"]))
        val publisher = cleanText(stringify(rawFields["publisher"]))
        val onlineTpl = templates.str("reader")
        val directOnline = cleanText(stringify(rawFields["onlineReadUrl"])).takeIf { isHttpUrl(it) }
        val online = if (onlineTpl.isNotBlank()) {
            applyTemplate(onlineTpl, rawFields).takeIf { isHttpUrl(it) }
        } else directOnline
        val bookLicense = extractLicense(item, mode)
        val downloadsList = parseDownloads(rawFields, bookLicense)
        val links = parseLinks(item, mode, rawFields)
        val rawId = cleanText(stringify(rawFields["id"]))
        val urlForId = links.firstOrNull()?.url ?: online
        val fallbackId = rawId.ifBlank { null }
            ?: urlForId?.let { sha256Hex(it).take(20) }
            ?: sha256Hex(title + authors.joinToString()).take(20)
        return Book(
            id = fallbackId,
            sourceId = id,
            title = title,
            authors = authors,
            cover = cover,
            language = language,
            publisher = publisher,
            year = extractYear(year),
            description = description,
            license = bookLicense,
            downloads = downloadsList,
            links = links,
            onlineReadUrl = online,
        )
    }

    private fun rawFieldMap(item: Any, mode: String): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        fields.entrySet().forEach { (key, sel) ->
            val exprs = selectorList(sel)
            if (exprs.isEmpty()) return@forEach
            val value = if (mode == "json") {
                exprs.firstNotNullOfOrNull { expr ->
                    readJsonValues(item, expr).firstOrNull()
                }
            } else {
                extractFirst(item, exprs, mode, absolute = true)
            }
            if (!value.isNullOrBlank()) out[key] = value
        }
        return out
    }

    private fun parseLinks(item: Any, mode: String, rawFields: Map<String, Any?>): List<BookLink> {
        val links = ArrayList<BookLink>()
        val directTpl = templates.str("detail")
        if (directTpl.isNotBlank()) {
            val detail = applyTemplate(directTpl, rawFields)
            if (isHttpUrl(detail)) links.add(BookLink("来源页", detail))
        }
        val direct = firstTemplateUrl(item, fields, templates, "link", mode)
        if (!direct.isNullOrBlank()) links.add(BookLink("官网", direct))
        val linksObj = fields.get("links")?.takeIf { it.isJsonObject }?.asJsonObject
        if (linksObj != null) {
            for ((label, sel) in linksObj.entrySet()) {
                val exprs = selectorList(sel)
                for (expr in exprs) {
                    val href = extractFirst(item, listOf(expr), mode, absolute = true) ?: continue
                    links.add(BookLink(cleanText(label), href))
                }
            }
        }
        return links
    }

    private fun parseDownloads(rawFields: Map<String, Any?>, bookLicense: License): List<DownloadOption> {
        val out = ArrayList<DownloadOption>()
        for ((format, tplEl) in downloads.entrySet()) {
            val tpl = tplEl.asStringOrNull() ?: continue
            val url = applyTemplate(tpl, rawFields)
            if (!isHttpUrl(url)) continue
            val normalizedFormat = format.lowercase()
            out.add(DownloadOption(normalizedFormat, url, null, FORMAT_LABELS[normalizedFormat], bookLicense))
        }
        return out
    }

    private fun isHttpUrl(value: String): Boolean = Regex("^https?://", RegexOption.IGNORE_CASE).containsMatchIn(value.trim())

    private fun firstText(item: Any, fieldObj: JsonObject, key: String, mode: String): String =
        extractFirst(item, selectorList(fieldObj.get(key)), mode, absolute = key.contains("url", true)) ?: ""

    private fun firstTemplateUrl(item: Any, fieldObj: JsonObject, tplObj: JsonObject, key: String, mode: String): String? {
        val raw = extractFirst(item, selectorList(fieldObj.get(key)), mode, absolute = true) ?: return null
        val tpl = tplObj.str(key)
        return if (tpl.isBlank() || !tpl.contains("{value}")) raw else tpl.replace("{value}", raw)
    }

    private fun firstList(item: Any, fieldObj: JsonObject, mode: String, vararg keys: String): List<String> {
        for (key in keys) {
            val values = extractAll(item, selectorList(fieldObj.get(key)), mode, absolute = false)
            if (values.isNotEmpty()) return values
        }
        return emptyList()
    }

    private fun selectorList(raw: JsonElement?): List<String> {
        if (raw == null || raw is JsonNull) return emptyList()
        if (raw.isJsonPrimitive) return listOf(raw.asString)
        if (raw.isJsonArray) return raw.asJsonArray.mapNotNull { it.asStringOrNull() }
        if (raw.isJsonObject) return raw.asJsonObject.entrySet().mapNotNull { it.value.asStringOrNull() }
        return emptyList()
    }

    private fun extractFirst(item: Any, exprs: List<String>, mode: String, absolute: Boolean): String? =
        extractAll(item, exprs, mode, absolute).firstOrNull()

    private fun extractAll(item: Any, exprs: List<String>, mode: String, absolute: Boolean): List<String> {
        val out = ArrayList<String>()
        for (expr in exprs) {
            val vals = if (mode == "json") readJsonValues(item, expr) else readHtmlValues(item, expr)
            vals.forEach { v ->
                val clean = cleanText(v)
                if (clean.isNotEmpty()) out.add(if (absolute) fixUrl(clean) else clean)
            }
        }
        return out
    }

    private fun fixUrl(raw: String): String {
        val value = raw.trim()
        if (value.startsWith("//")) return "https:$value"
        if (Regex("^[a-z][a-z0-9+.-]*:", RegexOption.IGNORE_CASE).matches(value)) return value
        val searchUrl = searchSpec.str("url").replace(Regex("\\{\\{[^}]+\\}\\}"), "x")
        val base = manifest.str("homepage").takeIf { isHttpUrl(it) } ?: searchUrl
        if (base.isNotBlank()) return resolveUrl(base, value) ?: value
        return value
    }

    private fun applyTemplate(tpl: String, vars: Map<String, Any?>, value: String = ""): String {
        if (tpl.isBlank()) return ""
        val withValue = tpl.replace("{value}", value)
        return withValue.replace(Regex("\\{(\\w+)\\}")) { m ->
            val key = m.groupValues[1]
            when {
                key == "value" -> value
                else -> stringify(vars[key])
            }
        }.trim()
    }

    private fun extractLicense(item: Any, mode: String): License {
        val fieldObj = fields.get("license")?.takeIf { it.isJsonObject }?.asJsonObject
        val raw = fieldObj?.get("raw")?.let { extractFirst(item, selectorList(it), mode, absolute = false) } ?: ""
        val note = fieldObj?.get("note")?.let { extractFirst(item, selectorList(it), mode, absolute = false) } ?: ""
        val normalized = normalizeLicense(raw)
        val manifestLicense = manifest.str("license", license.code).ifBlank { license.code }
        val code = normalized ?: manifestLicense
        return License(code, note.ifBlank { manifest.str("licenseNote", license.note) })
    }

    private fun normalizeLicense(raw: String): String? {
        val t = raw.lowercase()
        return when {
            t.contains("public domain") || t == "pd" -> "public-domain"
            t.contains("open access") || t.contains("cc by") || t.contains("cc-by") || t.contains("creative commons") -> "open-access"
            t.contains("copyright") || t.contains("版权") -> "copyrighted"
            t.isBlank() -> null
            else -> null
        }
    }

    private fun normalizeList(value: Any?, out: MutableList<Any>) {
        when (value) {
            null, JsonNull.INSTANCE -> return
            is JsonArray -> value.forEach { if (it is JsonObject || it is JsonArray) normalizeList(it, out) else out.add(it) }
            is List<*> -> value.forEach { normalizeList(it, out) }
            else -> out.add(value)
        }
    }

    private fun readJson(root: JsonElement, expr: String): Any? {
        val path = normalizeJsonPath(expr) ?: return null
        return runCatching { JsonPath.using(jsonPathConf).parse(root).read<Any>(path) }.getOrNull()
    }

    private fun readJsonValues(item: Any, expr: String): List<String> {
        val path = normalizeJsonPath(expr) ?: return emptyList()
        val tree = ruleGson.toJsonTree(item)
        val raw = runCatching { JsonPath.using(jsonPathConf).parse(tree).read<Any>(path) }.getOrNull() ?: return emptyList()
        val values = ArrayList<Any>()
        normalizeList(raw, values)
        return values.map { stringify(it) }.filter { it.isNotEmpty() }
    }

    private fun readHtmlValues(item: Any, selector: String): List<String> {
        val el = item as? Element ?: return emptyList()
        val trimmed = selector.trim()
        val at = trimmed.lastIndexOf('@')
        if (at > 0) {
            val attr = trimmed.substring(at + 1).trim()
            if (Regex("^[a-zA-Z_][\\w:-]*$").matches(attr)) {
                val sel = trimmed.substring(0, at).trim()
                val target = if (sel.isBlank()) el else el.selectFirst(sel) ?: return emptyList()
                val value = target.attr(attr)
                return if (value.isBlank()) emptyList() else listOf(value)
            }
        }
        val attrMatch = Regex("^attr\\[(.+)\\]$").matchEntire(trimmed)
        if (attrMatch != null) {
            val attr = attrMatch.groupValues[1]
            return el.select("[$attr]").map { it.attr(attr) }.ifEmpty { listOf(el.attr(attr)) }
        }
        val textMatch = Regex("^text(?:\\(([^)]*)\\))?$").matchEntire(trimmed)
        if (textMatch != null) {
            val sel = textMatch.groupValues[1]
            return if (sel.isBlank()) listOf(el.text()) else el.select(sel).eachText()
        }
        val htmlMatch = Regex("^html(?:\\(([^)]*)\\))?$").matchEntire(trimmed)
        if (htmlMatch != null) {
            val sel = htmlMatch.groupValues[1]
            return if (sel.isBlank()) listOf(el.html()) else el.select(sel).eachText()
        }
        return el.select(trimmed).eachText().ifEmpty { listOf(el.selectFirst(trimmed)?.text().orEmpty()) }
    }

    private fun stringify(value: Any?): String = when (value) {
        null, JsonNull.INSTANCE -> ""
        is JsonPrimitive -> if (value.isString) value.asString else value.toString()
        is String -> value
        is Number -> if (value.toDouble() == value.toLong().toDouble()) value.toLong().toString() else value.toString()
        is Boolean -> value.toString()
        is JsonObject -> value.get("name")?.asStringOrNull() ?: value.get("label")?.asStringOrNull() ?: value.get("title")?.asStringOrNull() ?: value.toString()
        is JsonArray -> value.joinToString(" ") { stringify(it) }
        is Map<*, *> -> (value["name"] ?: value["label"] ?: value["title"] ?: "").toString()
        is List<*> -> value.joinToString(" ") { stringify(it) }
        else -> value.toString()
    }
}

private fun normalizeJsonPath(expr: String): String? {
    if (expr.isBlank()) return null
    if (expr.startsWith("$")) return expr
    if (expr.startsWith("@.")) return "$" + expr.substring(1)
    if (expr.startsWith("@")) return "$" + expr.substring(1)
    return "$.$expr"
}

private fun parseTotalValue(value: Any?): Int? {
    val text = when (value) {
        is Number -> value.toLong().toString()
        else -> value?.toString().orEmpty()
    }
    val digits = Regex("\\d+").find(text.replace(",", ""))?.value ?: return null
    return digits.toIntOrNull()
}
