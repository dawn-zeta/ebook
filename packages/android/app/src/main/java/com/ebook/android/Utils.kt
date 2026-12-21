package com.ebook.android

import java.io.File
import java.io.InputStream
import java.net.URI
import java.net.URLConnection
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import java.util.regex.Pattern

private val HEX = "0123456789abcdef".toCharArray()
private val uuidCounter = AtomicLong(0)

fun newId(prefix: String): String {
    val time = System.currentTimeMillis().toString(16)
    val seq = uuidCounter.incrementAndGet().toString(16)
    val random = UUID.randomUUID().toString().replace("-", "").take(12)
    return "$prefix-$time-$seq-$random"
}

fun sha256Hex(input: String): String =
    java.security.MessageDigest.getInstance("SHA-256").digest(input.toByteArray(StandardCharsets.UTF_8))
        .joinToString("") { String.format("%02x", it) }

fun sha1Hex(input: String): String =
    java.security.MessageDigest.getInstance("SHA-1").digest(input.toByteArray(StandardCharsets.UTF_8))
        .joinToString("") { String.format("%02x", it) }

fun normalizeBaseUrl(raw: String): String {
    val trimmed = raw.trim().trimEnd('/')
    if (trimmed.isEmpty()) return ""
    val withScheme = if (trimmed.contains("://")) trimmed else "https://$trimmed"
    val uri = URI(withScheme)
    val scheme = uri.scheme?.lowercase() ?: "https"
    val host = uri.host ?: return withScheme
    val port = if (uri.port > 0 && !isDefaultPort(scheme, uri.port)) ":${uri.port}" else ""
    return "$scheme://$host.toLowerCase()$port"
}

private fun isDefaultPort(scheme: String, port: Int): Boolean =
    (scheme == "http" && port == 80) || (scheme == "https" && port == 443)

fun hostFromUrl(url: String): String = URI(url).host.orEmpty().lowercase()

fun originOf(url: String): String {
    val uri = URI(url)
    val scheme = uri.scheme.orEmpty().lowercase()
    val host = uri.host.orEmpty().lowercase()
    val port = if (uri.port > 0 && !isDefaultPort(scheme, uri.port)) ":${uri.port}" else ""
    return "$scheme://$host$port"
}

fun sameOrigin(a: String, b: String): Boolean = runCatching { originOf(a) == originOf(b) }.getOrDefault(false)

fun resolveUrl(base: String, href: String): String? = runCatching { URI(base).resolve(href.replace(" ", "%20")).toString() }.getOrNull()

fun cleanText(s: String?): String = s?.replace(Regex("\\s+"), " ")?.trim().orEmpty()

fun parseKeywords(raw: String?): List<String> {
    if (raw.isNullOrBlank()) return emptyList()
    return raw.split(',', '，').map { cleanText(it) }.filter { it.isNotEmpty() }
}

fun guessMimeType(path: String): String {
    val byName = URLConnection.guessContentTypeFromName(path)
    if (!byName.isNullOrBlank()) return byName
    val lower = path.lowercase()
    return when {
        lower.endsWith(".epub") -> "application/epub+zip"
        lower.endsWith(".pdf") -> "application/pdf"
        lower.endsWith(".txt") || lower.endsWith(".text") -> "text/plain; charset=utf-8"
        lower.endsWith(".htm") || lower.endsWith(".html") -> "text/html; charset=utf-8"
        lower.endsWith(".htmlz") -> "application/zip"
        lower.endsWith(".mobi") -> "application/x-mobipocket-ebook"
        lower.endsWith(".azw3") -> "application/vnd.amazon.ebook"
        lower.endsWith(".kepub") || lower.endsWith(".kepub.epub") -> "application/epub+zip"
        lower.endsWith(".fb2") -> "application/x-fictionbook+xml"
        lower.endsWith(".djvu") -> "image/vnd.djvu"
        lower.endsWith(".zip") -> "application/zip"
        lower.endsWith(".rtf") -> "application/rtf"
        lower.endsWith(".doc") -> "application/msword"
        lower.endsWith(".docx") -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        lower.endsWith(".png") -> "image/png"
        lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
        lower.endsWith(".gif") -> "image/gif"
        lower.endsWith(".webp") -> "image/webp"
        lower.endsWith(".svg") -> "image/svg+xml"
        lower.endsWith(".css") -> "text/css; charset=utf-8"
        lower.endsWith(".js") -> "text/javascript; charset=utf-8"
        lower.endsWith(".json") -> "application/json; charset=utf-8"
        lower.endsWith(".wasm") -> "application/wasm"
        else -> "application/octet-stream"
    }
}

fun sanitizeFileName(name: String, fallback: String): String {
    val cleaned = name.replace(Regex("[\\\\/:*?\"<>|\\x00-\\x1F]"), "_")
        .replace(Regex("\\s+"), " ")
        .trim()
        .trimEnd('.')
        .take(180)
    return cleaned.ifBlank { fallback }
}

fun readResourceText(assets: android.content.res.AssetManager, path: String): String =
    assets.open(path).use { it.readBytes().toString(StandardCharsets.UTF_8) }

fun readStreamText(stream: InputStream): String = stream.readBytes().toString(StandardCharsets.UTF_8)

fun safeWriteFile(file: File, content: String) {
    file.parentFile?.mkdirs()
    val tmp = File(file.parentFile, "${file.name}.tmp")
    tmp.writeText(content, StandardCharsets.UTF_8)
    if (file.exists()) file.delete()
    tmp.renameTo(file)
}

fun safeAppendLine(file: File, line: String) {
    file.parentFile?.mkdirs()
    file.appendText(line + "\n", StandardCharsets.UTF_8)
}

fun humanBytes(n: Long): String {
    if (n < 1024) return "$n B"
    val units = listOf("KB", "MB", "GB", "TB")
    var value = n / 1024.0
    var idx = 0
    while (value >= 1024 && idx < units.size - 1) {
        value /= 1024.0
        idx += 1
    }
    return String.format("%.1f %s", value, units[idx])
}

fun formatDuration(ms: Long): String {
    if (ms <= 0) return "0秒"
    val s = (ms / 1000).toInt()
    val h = s / 3600
    val m = (s % 3600) / 60
    val sec = s % 60
    return buildString {
        if (h > 0) append("${h}小时")
        if (m > 0) append("${m}分")
        if (h == 0 && sec > 0) append("${sec}秒")
    }.ifBlank { "不到1秒" }
}

fun formatTime(ts: Long): String {
    val d = java.util.Date(ts)
    val fmt = java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.CHINA)
    return fmt.format(d)
}

fun parseDateToMillis(value: Any?): Long? {
    val text = cleanText(value?.toString())
    if (text.isEmpty()) return null
    val formats = listOf("yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd HH:mm:ss", "yyyy-MM-dd", "yyyy/MM/dd", "yyyy")
    for (fmt in formats) {
        runCatching {
            val f = java.text.SimpleDateFormat(fmt, java.util.Locale.US)
            f.isLenient = true
            return f.parse(text)?.time ?: continue
        }
    }
    return null
}

fun extractYear(raw: String?): String? {
    val text = raw ?: return null
    val matcher = Pattern.compile("(1[5-9]\\d{2}|20\\d{2}|21\\d{2})").matcher(text)
    return if (matcher.find()) matcher.group() else null
}
