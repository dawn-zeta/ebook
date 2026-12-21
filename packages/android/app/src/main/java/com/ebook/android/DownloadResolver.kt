package com.ebook.android

import org.jsoup.Jsoup
import java.util.Locale

fun resolveDownloadUrl(httpClient: HttpClient, sourceId: String, format: String, url: String): String {
    if (sourceId != "standard-ebooks") return url
    val res = httpClient.fetch(
        url = url,
        headers = mapOf("Accept" to "text/html,application/xhtml+xml,application/epub+zip;q=0.9,*/*;q=0.5"),
        timeoutMs = 20000,
        sourceId = sourceId,
        maxBytes = 2L * 1024 * 1024,
    )
    val ctype = res.headers["content-type"].orEmpty().lowercase(Locale.ROOT)
    val looksBinary = ctype.contains("epub") || ctype.contains("octet-stream") || ctype.contains("pdf") || ctype.contains("mobi")
    if (res.finalUrl.contains("download-token", true) && !ctype.contains("html") && !ctype.contains("xhtml")) {
        return res.finalUrl
    }
    if (res.status >= 400) throw SourceError("HTTP", "解析下载地址失败 HTTP ${res.status}", res.status)
    if (looksBinary && !res.finalUrl.contains("download-token", true)) return res.finalUrl
    val text = res.text()
    val tokenUrl = Regex("http-equiv=[\"']?refresh[\"']?[^>]*content=[\"'][^\"']*url=([^\"'\\s>]+)", RegexOption.IGNORE_CASE)
        .find(text)?.groupValues?.get(1)
        ?: Regex("url=([^\"'\\s>]+download-token=[^\"'\\s>]+)", RegexOption.IGNORE_CASE).find(text)?.groupValues?.get(1)
        ?: Regex("url\\s*=\\s*['\"]([^'\"]+)['\"]", RegexOption.IGNORE_CASE).find(text)?.groupValues?.get(1)
    if (!tokenUrl.isNullOrBlank()) {
        val cleaned = tokenUrl.replace("&amp;", "&")
        val next = resolveUrl(url, cleaned) ?: cleaned
        if (next.startsWith("http://", true) || next.startsWith("https://", true)) return next
    }
    val doc = Jsoup.parse(text, url)
    val anchor = doc.selectFirst("a[href*=download-token]")?.attr("href")?.takeIf { it.isNotBlank() }
    if (anchor != null) {
        val next = resolveUrl(url, anchor) ?: anchor
        if (next.startsWith("http://", true) || next.startsWith("https://", true)) return next
    }
    if (looksBinary || res.finalUrl.contains("download-token", true)) return res.finalUrl
    throw SourceError("PARSE", "未能从下载页解析下载链接（页面结构可能已变化）")
}
