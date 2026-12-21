package com.ebook.android

import com.google.gson.JsonObject
import org.jsoup.Jsoup
import org.jsoup.nodes.Document
import org.jsoup.nodes.Element
import org.jsoup.nodes.Node
import org.jsoup.nodes.TextNode
import org.jsoup.safety.Safelist
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Locale

class OnlineReader(private val httpClient: HttpClient) {
    fun readStatic(sourceId: String, sourceName: String, requestedUrl: String, manifest: JsonObject): OnlineReadResult {
        val requested = requestedUrl.trim()
        if (requested.isEmpty()) throw SourceError("NOT_CONFIGURED", "缺少在线阅读地址")
        val safe = UrlSafety.assertPublicHttpUrl(requested)
        val host = hostFromUrl(safe)
        if (!UrlSafety.isReadHostAllowed(host, manifest)) {
            throw SourceError("URL_BLOCKED", "阅读地址不属于该书源声明的站点域名")
        }
        val timeout = manifest.int("onlineReadTimeoutMs", manifest.int("timeoutMs", 15000).coerceAtLeast(12000))
        val res = httpClient.fetch(url = safe, timeoutMs = timeout, sourceId = sourceId, maxBytes = 8L * 1024 * 1024)
        val contentType = res.headers["content-type"].orEmpty().lowercase(Locale.ROOT)
        if (res.status >= 400) {
            val msg = if (res.status == 401 || res.status == 403) "该页面需要登录或授权（HTTP ${res.status}）" else "页面返回 HTTP ${res.status}"
            throw SourceError(if (res.status == 401 || res.status == 403) "LOGIN_REQUIRED" else "HTTP", msg, res.status)
        }
        val preview = if (res.body.isNotEmpty()) String(res.body, 0, minOf(res.body.size, 256), StandardCharsets.UTF_8) else ""
        val trimmedPreview = preview.trimStart().lowercase(Locale.ROOT)
        val looksHtml = contentType.contains("html") || contentType.contains("xhtml") ||
            trimmedPreview.startsWith("<!doctype") || trimmedPreview.startsWith("<html")
        val looksPlain = contentType.contains("text/plain")
        if (!looksHtml && !looksPlain) {
            val label = contentType.ifBlank { "未知内容类型" }
            throw SourceError("PARSE", "该地址不是网页（$label），无法在应用内阅读")
        }
        if (looksPlain) return readPlain(sourceId, sourceName, requested, res)

        val rawHtml = res.text()
        val doc = Jsoup.parse(rawHtml, res.finalUrl)
        val baseEl = doc.selectFirst("base[href]")
        val effectiveBase = baseEl?.attr("href")?.let { resolveUrl(res.finalUrl, it) } ?: res.finalUrl
        val root = findRoot(doc) ?: doc.body() ?: throw SourceError("PARSE", "未能从该页面提取到可读正文")
        val title = pageTitle(doc, root)
        val plainText = cleanText(root.text())
        val loginRe = Regex("请先登录|请登录后|登录后查看|登录后阅读|请重新登录|扫码登录|login required|sign in to (read|continue|view)|please log in", RegexOption.IGNORE_CASE)
        if ((plainText.length < 600 && loginRe.containsMatchIn(plainText.take(4000))) ||
            (plainText.length < 120 && Regex("^(登录|登陆|sign\\s*in|log\\s*in|用户登录|扫码登录)", RegexOption.IGNORE_CASE).containsMatchIn(title))
        ) {
            throw SourceError("LOGIN_REQUIRED", "页面要求登录后才能阅读，请先打开官网登录")
        }
        val cleaned = cleanContent(root, effectiveBase)
        val sanitized = Jsoup.clean(cleaned, Safelist.none())
        val html = renderSanitized(cleaned)
        val textLength = Jsoup.parse(html).body()?.text()?.length ?: plainText.length
        val downloads = discoverDownloads(rawHtml, res.finalUrl, manifest)
        val hasMediaOrLinks = Regex("<(img|a)\\b", RegexOption.IGNORE_CASE).containsMatchIn(html)
        val usable = textLength >= 40 || (textLength >= 6 && hasMediaOrLinks) || downloads.isNotEmpty()
        if (!usable) {
            throw SourceError("UNSUPPORTED", "该页面正文需要脚本渲染或受登录保护，Android 离线版无法抓取")
        }
        val nav = findNavigation(doc, root)
        return OnlineReadResult(
            sourceId = sourceId,
            sourceName = sourceName,
            url = res.finalUrl,
            requestedUrl = requested,
            title = title,
            authors = pageAuthors(doc),
            siteName = doc.selectFirst("meta[property=og:site_name]")?.attr("content")?.takeIf { it.isNotBlank() } ?: doc.title(),
            html = html.ifBlank { sanitized },
            textLength = textLength,
            mode = "static",
            prevUrl = nav.prevUrl,
            nextUrl = nav.nextUrl,
            prevLabel = nav.prevLabel,
            nextLabel = nav.nextLabel,
            truncated = html.length > 900_000,
            downloads = downloads,
        )
    }

    private fun readPlain(sourceId: String, sourceName: String, requested: String, res: FetchResult): OnlineReadResult {
        val clean = res.text().replace("\r\n", "\n")
        val truncated = clean.length > 700_000
        val slice = if (truncated) clean.take(700_000) else clean
        val firstLine = clean.split('\n').firstOrNull { it.isNotBlank() }?.let { cleanText(it).take(120) }.orEmpty()
        val site = hostFromUrl(res.finalUrl).removePrefix("www.").ifBlank { null }
        return OnlineReadResult(
            sourceId = sourceId,
            sourceName = sourceName,
            url = res.finalUrl,
            requestedUrl = requested,
            title = firstLine.ifBlank { "纯文本页面" },
            authors = null,
            siteName = site,
            html = "<article><pre>${escape(slice)}</pre></article>",
            textLength = cleanText(clean).length,
            mode = "static",
            prevUrl = null,
            nextUrl = null,
            prevLabel = null,
            nextLabel = null,
            truncated = truncated,
        )
    }

    private fun findRoot(doc: Document): Element? {
        val selectors = listOf(
            "main",
            "article",
            "[role=main]",
            "#main",
            "#content",
            ".content",
            "#chapter",
            ".chapter",
            ".chapter-content",
            "#chapter-content",
            ".read-content",
            "#read-content",
            ".reader-content",
            ".article-content",
            ".post-content",
            ".entry-content",
            ".book-content",
            "#book-content",
            ".booktext",
            "#booktext",
            ".txt-content",
            ".detail-content",
            ".book-detail",
            ".bookinfo",
            "#toc",
            ".toc",
            "#main-content",
            ".main-content",
            ".section",
            "section",
        )
        var root: Element? = null
        var bestScore = 0.0
        for (sel in selectors) {
            val candidates = runCatching { doc.select(sel) }.getOrNull() ?: continue
            val semantic = if (sel == "main" || sel == "article" || sel == "[role=main]") 1.12 else 1.0
            candidates.take(6).forEach { el ->
                val len = cleanText(el.text()).length
                val score = len * semantic
                if (score > bestScore) {
                    bestScore = score
                    root = el
                }
            }
        }
        if (root != null && bestScore >= 40) return root
        val scores = LinkedHashMap<Element, Double>()
        doc.select("p, pre, blockquote, td, li").forEach { el ->
            val len = cleanText(el.text()).length
            if (len < 20) return@forEach
            var cur: Element? = el
            for (depth in 0 until 3) {
                val parent = cur?.parent() ?: break
                val tag = parent.tagName().lowercase(Locale.ROOT)
                if (tag == "html" || tag == "body") break
                scores[parent] = (scores[parent] ?: 0.0) + len / (depth + 1)
                cur = parent
            }
        }
        var top: Element? = null
        var topScore = 0.0
        scores.forEach { (el, sc) ->
            val tag = el.tagName().lowercase(Locale.ROOT)
            val bonus = if (tag == "article" || tag == "main") 1.15 else 1.0
            if (sc * bonus > topScore) {
                topScore = sc * bonus
                top = el
            }
        }
        if (top != null && cleanText(top!!.text()).length >= 120) return top
        return root ?: doc.body()
    }

    private fun cleanContent(root: Element, baseUrl: String): String {
        val clone = root.clone()
        clone.select("script,style,noscript,template,iframe,frame,frameset,object,embed,applet,canvas,svg,math,form,dialog,button,input,select,option,textarea").remove()
        val rootTag = clone.tagName().lowercase(Locale.ROOT)
        if (rootTag == "body" || rootTag == "html") {
            clone.children().filter { it.tagName().lowercase(Locale.ROOT) in setOf("header", "footer", "nav", "aside") }.forEach { it.remove() }
        }
        clone.select("[aria-hidden=true],[hidden]").remove()
        val noiseTokenRe = Regex("^(site[-_]?)?(header|footer|topbar|navbar|nav|menu|sidebar|side[-_]?bar|breadcrumbs?|crumb|cookie[-_]?(banner|notice|consent|bar)?|advert(isement)?|ads?|ad[-_]?(banner|box|slot)|share|social|related|recommend(ed)?|comments?|comment[-_]?list|reply|login[-_]?(bar|box|modal)|popup|modal|newsletter|subscribe|toolbar|pagination|pager|tag[-_]?list)$", RegexOption.IGNORE_CASE)
        clone.select("[class], [id]").forEach { el ->
            val tokens = ArrayList<String>()
            tokens.addAll(el.classNames())
            if (el.id().isNotBlank()) tokens.add(el.id())
            if (el !== clone && tokens.any { noiseTokenRe.matches(it) }) el.remove()
        }
        clone.select("[style]").forEach { el ->
            val style = el.attr("style").lowercase(Locale.ROOT)
            if (style.contains("display:none") || style.contains("display: none") || style.contains("visibility:hidden") || style.contains("visibility: hidden")) el.remove()
        }
        clone.allElements.forEach { el ->
            val attrs = el.attributes().asList()
            attrs.forEach { attr ->
                val key = attr.key.lowercase(Locale.ROOT)
                if (key.startsWith("on") || key == "style" || key == "class" || key == "id") el.removeAttr(attr.key)
            }
        }
        clone.select("a[href]").forEach { a ->
            val abs = resolveUrl(baseUrl, a.attr("href"))
            if (abs != null) a.attr("href", abs) else a.removeAttr("href")
        }
        clone.select("img").forEach { img ->
            val raw = listOf("data-src", "data-original", "data-lazy-src", "data-lazy", "data-url", "src")
                .map { img.attr(it).trim() }
                .firstOrNull { it.isNotEmpty() }
            if (raw != null) {
                val abs = resolveUrl(baseUrl, raw)
                if (abs != null) img.attr("src", abs) else img.removeAttr("src")
            }
        }
        clone.select("[src]").forEach { el ->
            if (el.tagName().lowercase(Locale.ROOT) != "img") {
                val abs = resolveUrl(baseUrl, el.attr("src"))
                if (abs != null) el.attr("src", abs)
            }
        }
        return clone.html()
    }

    private fun renderSanitized(fragment: String): String {
        val doc = Jsoup.parseBodyFragment(fragment)
        doc.outputSettings().prettyPrint(false)
        val root = doc.body() ?: return ""
        val sb = StringBuilder()
        renderNode(root, sb)
        return sb.toString().ifBlank { root.html() }
    }

    private val allowedTags = setOf("h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "pre", "code", "strong", "em", "i", "b", "u", "s", "sub", "sup", "small", "ul", "ol", "li", "figure", "figcaption", "img", "a", "span", "table", "thead", "tbody", "tr", "th", "td")

    private fun renderNode(node: Node, out: StringBuilder) {
        if (node is TextNode) {
            val text = node.text().replace(Regex("[\\x00-\\x08\\x0B\\x0C\\x0E-\\x1F]"), "")
            if (text.isNotBlank()) out.append(escape(text))
            return
        }
        if (node !is Element) {
            node.childNodes().forEach { renderNode(it, out) }
            return
        }
        val tag = node.tagName().lowercase(Locale.ROOT)
        if (tag !in allowedTags) {
            node.childNodes().forEach { renderNode(it, out) }
            return
        }
        out.append('<').append(tag)
        if (tag == "img") {
            val src = node.attr("src")
            if (src.isNotBlank()) out.append(" src=\"").append(escapeAttr(src)).append('"')
            val alt = node.attr("alt")
            if (alt.isNotBlank()) out.append(" alt=\"").append(escapeAttr(alt)).append('"')
            out.append(" />")
            return
        }
        if (tag == "a") {
            val href = node.attr("href")
            if (href.isNotBlank()) out.append(" href=\"").append(escapeAttr(href)).append("\" rel=\"noopener noreferrer\"")
        }
        out.append('>')
        node.childNodes().forEach { renderNode(it, out) }
        out.append("</").append(tag).append('>')
    }

    private fun escape(s: String): String = s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    private fun escapeAttr(s: String): String = s.replace("&", "&amp;").replace("\"", "&quot;").replace("<", "&lt;").replace(">", "&gt;")

    private fun pageTitle(doc: Document, root: Element): String {
        val heading = root.selectFirst("h1,h2")?.text() ?: ""
        val og = doc.selectFirst("meta[property=og:title]")?.attr("content") ?: ""
        val candidates = listOf(doc.title(), og, heading)
        val raw = candidates.firstOrNull { cleanText(it).isNotEmpty() } ?: "在线阅读"
        return cleanText(raw).ifBlank { "在线阅读" }.take(240)
    }

    private fun pageAuthors(doc: Document): String? {
        val meta = doc.select("meta[name=author], meta[property=article:author]").eachAttr("content").map { cleanText(it) }.filter { it.isNotEmpty() }
        val text = doc.select(".author, .byline, .book-author, .article-author, [rel=author], [itemprop=author]").eachText().map { cleanText(it) }.filter { it.isNotEmpty() }
        return (meta + text).distinct().joinToString("、").takeIf { it.isNotEmpty() }
    }

    private data class Nav(val prevUrl: String?, val nextUrl: String?, val prevLabel: String?, val nextLabel: String?)

    private fun findNavigation(doc: Document, root: Element): Nav {
        val candidates = ArrayList<Pair<String, String>>()
        root.select("a[rel=prev]").forEach { candidates.add("prev" to it.attr("abs:href")) }
        root.select("a[rel=next]").forEach { candidates.add("next" to it.attr("abs:href")) }
        doc.select("a[rel=prev]").forEach { candidates.add("prev" to it.attr("abs:href")) }
        doc.select("a[rel=next]").forEach { candidates.add("next" to it.attr("abs:href")) }
        val prevRe = Regex("(上一章|上一页|上一页：|上一节|prev|previous|older|back)", RegexOption.IGNORE_CASE)
        val nextRe = Regex("(下一章|下一页|下一节|next|newer|forward)", RegexOption.IGNORE_CASE)
        doc.select("a[href]").forEach { a ->
            val href = a.attr("abs:href")
            if (href.isBlank() || href.startsWith("javascript:", true) || href.startsWith("#")) return@forEach
            val label = cleanText(a.text() + " " + a.attr("title") + " " + a.attr("aria-label") + " " + a.className() + " " + a.id())
            if (label.length > 80) return@forEach
            if (prevRe.containsMatchIn(label)) candidates.add("prev" to href)
            if (nextRe.containsMatchIn(label)) candidates.add("next" to href)
        }
        val prev = candidates.lastOrNull { it.first == "prev" && it.second.isNotBlank() }?.second
        val next = candidates.firstOrNull { it.first == "next" && it.second.isNotBlank() }?.second
        return Nav(prev, next, if (prev != null) "上一章" else null, if (next != null) "下一章" else null)
    }

    private fun discoverDownloads(rawHtml: String, baseUrl: String, manifest: JsonObject): List<DownloadOption> {
        val doc = Jsoup.parse(rawHtml, baseUrl)
        val baseHref = doc.selectFirst("base[href]")?.attr("href")?.let { resolveUrl(baseUrl, it) } ?: baseUrl
        val found = ArrayList<DownloadOption>()
        val seen = HashSet<String>()
        val license = License("open-access", "页面发现的可下载文件（具体许可以原页面为准）")

        fun add(rawUrl: String?, hint: String = "") {
            if (found.size >= 4) return
            val raw = rawUrl?.trim().orEmpty()
            if (raw.isEmpty() || raw.startsWith("#")) return
            if (Regex("^(javascript|data|vbscript|file|blob|mailto|tel):", RegexOption.IGNORE_CASE).containsMatchIn(raw)) return
            val url = resolveUrl(baseHref, raw) ?: return
            val format = downloadFormatFromUrl(url, hint)
            if (format.isEmpty()) return
            if (found.any { it.format == format }) return
            val uri = runCatching { URI(url) }.getOrNull() ?: return
            val scheme = uri.scheme?.lowercase(Locale.ROOT)
            if (scheme != "http" && scheme != "https") return
            if (!uri.userInfo.isNullOrBlank()) return
            val host = uri.host?.lowercase(Locale.ROOT) ?: return
            if (!UrlSafety.isReadHostAllowed(host, manifest)) return
            val key = "$format|$url"
            if (!seen.add(key)) return
            found.add(DownloadOption(format, url, null, if (format == "pdf") "PDF" else "EPUB", license))
        }

        val metaNames = setOf("citation_pdf_url", "eprints.document_url", "bepress_citation_pdf_url")
        doc.select("meta").forEach { meta ->
            val name = meta.attr("name").lowercase(Locale.ROOT)
            val prop = meta.attr("property").lowercase(Locale.ROOT)
            if (name in metaNames || prop == "og:pdf") {
                val content = meta.attr("content").trim()
                if (content.isNotEmpty()) add(content, "pdf")
            }
        }
        doc.select("link[rel=alternate][type]").forEach { link ->
            val type = link.attr("type").lowercase(Locale.ROOT)
            if (type.contains("pdf") || type.contains("epub")) add(link.attr("href"), type)
        }
        doc.select("a[href]").forEach { a ->
            if (found.size >= 4) return@forEach
            val href = a.attr("href").trim()
            if (href.isEmpty() || href.startsWith("#")) return@forEach
            val url = resolveUrl(baseHref, href) ?: return@forEach
            val extFormat = downloadFormatFromUrl(url)
            if (extFormat.isNotEmpty()) {
                add(url, extFormat)
                return@forEach
            }
            val text = cleanText(a.text())
            val textFormat = when {
                Regex("(^|[^a-z])pdf([^a-z]|$)", RegexOption.IGNORE_CASE).containsMatchIn(text) -> "pdf"
                Regex("(^|[^a-z])epub([^a-z]|$)", RegexOption.IGNORE_CASE).containsMatchIn(text) -> "epub"
                else -> ""
            }
            if (textFormat.isNotEmpty() && Regex("(download|fulltext|full-text|/pdf/|content)", RegexOption.IGNORE_CASE).containsMatchIn(url)) {
                add(url, textFormat)
            }
        }
        return found
    }

    private fun downloadFormatFromUrl(rawUrl: String, hint: String = ""): String {
        val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return ""
        val pathname = runCatching { URLDecoder.decode(uri.rawPath ?: "", StandardCharsets.UTF_8.name()).lowercase(Locale.ROOT) }.getOrDefault((uri.rawPath ?: "").lowercase(Locale.ROOT))
        val query = (uri.rawQuery ?: "").lowercase(Locale.ROOT)
        if (Regex("\\.pdf$").containsMatchIn(pathname)) return "pdf"
        if (Regex("\\.epub$").containsMatchIn(pathname)) return "epub"
        if (Regex("(^|&)(type|format|download)=(pdf|printable)(&|$)").containsMatchIn(query)) return "pdf"
        if (Regex("(^|&)(type|format|download)=epub(&|$)").containsMatchIn(query)) return "epub"
        val h = hint.lowercase(Locale.ROOT)
        if (h.contains("application/pdf") || Regex("(^|[^a-z])pdf([^a-z]|$)").containsMatchIn(h)) return "pdf"
        if (h.contains("application/epub") || Regex("(^|[^a-z])epub([^a-z]|$)").containsMatchIn(h)) return "epub"
        return ""
    }
}
