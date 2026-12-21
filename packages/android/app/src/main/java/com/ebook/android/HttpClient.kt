package com.ebook.android

import com.google.gson.JsonObject
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.URI
import java.nio.charset.StandardCharsets
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

data class FetchResult(
    val status: Int,
    val headers: Map<String, String>,
    val body: ByteArray,
    val finalUrl: String,
) {
    val ok: Boolean get() = status in 200..399
    fun text(): String = body.toString(guessCharset(headers["content-type"]))
}

private fun guessCharset(contentType: String?): java.nio.charset.Charset {
    val m = Regex("charset=([\\w:-]+)", RegexOption.IGNORE_CASE).find(contentType ?: "")
    return runCatching { java.nio.charset.Charset.forName(m?.groupValues?.get(1)?.trim('"') ?: "UTF-8") }
        .getOrDefault(StandardCharsets.UTF_8)
}

class HttpClient(
    private val filesDir: File,
    private val policyStore: PolicyStore,
) {
    private val sessions = SessionStore(filesDir)
    private val cooldowns = ConcurrentHashMap<String, Long>()
    private val hitCounts = ConcurrentHashMap<String, MutableList<Long>>()
    private val hostLastAt = ConcurrentHashMap<String, AtomicLong>()
    private val requestCache = Collections.synchronizedMap(object : LinkedHashMap<String, Pair<Long, FetchResult>>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Pair<Long, FetchResult>>?): Boolean = size > 80
    })
    private val sourceLogListeners = Collections.synchronizedList(mutableListOf<(String, String) -> Unit>())
    private val downloadLogListeners = Collections.synchronizedList(mutableListOf<(String) -> Unit>())
    private val rateLimits = ConcurrentHashMap<String, Double>()

    fun onSourceLog(listener: (String, String) -> Unit) {
        sourceLogListeners.add(listener)
    }

    fun onDownloadLog(listener: (String) -> Unit) {
        downloadLogListeners.add(listener)
    }

    private fun log(sourceId: String, message: String) {
        sourceLogListeners.forEach { runCatching { it(sourceId, message) } }
    }

    private fun logDownload(message: String) {
        downloadLogListeners.forEach { runCatching { it(message) } }
    }

    fun fetch(
        url: String,
        method: String = "GET",
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
        timeoutMs: Int? = null,
        sourceId: String? = null,
        maxBytes: Long = 12L * 1024 * 1024,
    ): FetchResult {
        val policy = policyStore.effectiveFor(sourceId)
        val target = UrlSafety.assertPublicHttpUrl(url)
        val host = hostFromUrl(target)
        val src = sourceId ?: host
        ensureCooldown(src)
        val overrideRps = sourceId?.let { policyStore.sourceOverrideRps(it) }
        val overrideUserAgent = sourceId?.let { policyStore.sourceOverrideUserAgent(it) }
        val overrideTimeoutMs = sourceId?.let { policyStore.sourceOverrideTimeoutMs(it) }
        rateLimit(src, host, policy.defaultRps, overrideRps)

        val cacheKey = if (method.equals("GET", true)) "GET $src|$target ${headers.entries.sortedBy { it.key }.joinToString("|")}" else null
        if (cacheKey != null && policy.cacheTtlMs > 0) {
            val hit = requestCache[cacheKey]
            if (hit != null && System.currentTimeMillis() - hit.first < policy.cacheTtlMs) {
                log(src, "缓存命中 ${hit.second.status} $target")
                return hit.second
            }
        }

        val effectiveTimeoutMs = overrideTimeoutMs ?: timeoutMs ?: policy.requestTimeoutMs
        var attempts = 0
        var lastError: Throwable? = null
        while (attempts <= policy.maxRetries) {
            attempts += 1
            try {
                val res = perform(src, target, method, headers, body, effectiveTimeoutMs, maxBytes, policy, overrideUserAgent)
                if (res.status == 429) {
                    val retry = retryAfterMs(res.headers)
                    setCooldown(src, retry.coerceAtLeast(30_000))
                    log(src, "触发限流 429，冷却 ${formatDuration(retry)}")
                    throw SourceError("RATE_LIMITED", "请求频率受限，稍后重试", 429, retry)
                }
                if (res.status >= 500 && attempts <= policy.maxRetries) {
                    log(src, "HTTP ${res.status}，第 $attempts 次重试")
                    Thread.sleep(400L * attempts)
                    continue
                }
                if (cacheKey != null && res.status in 200..299) requestCache[cacheKey] = System.currentTimeMillis() to res
                detectRisk(src, res)
                return res
            } catch (e: SourceError) {
                throw e
            } catch (e: Exception) {
                lastError = e
                if (attempts > policy.maxRetries) break
                log(src, "请求异常 ${e.javaClass.simpleName}，第 $attempts 次重试")
                Thread.sleep(400L * attempts)
            }
        }
        throw toSourceError(lastError ?: Exception("请求失败"))
    }

    private fun perform(
        src: String,
        target: String,
        method: String,
        headers: Map<String, String>,
        body: String?,
        timeoutMs: Int,
        maxBytes: Long,
        policy: Policy,
        overrideUserAgent: String?,
    ): FetchResult {
        var current = target
        var redirectCount = 0
        val allHeaders = LinkedHashMap<String, String>()
        defaultHeaders(policy).forEach { (k, v) -> putHeader(allHeaders, k, v) }
        headers.forEach { (k, v) -> putHeader(allHeaders, k, v) }
        if (overrideUserAgent != null) putHeader(allHeaders, "User-Agent", overrideUserAgent)
        var lastOrigin = originOf(target)

        while (true) {
            val uri = URI(current)
            val conn = openConnection(uri, policy) as HttpURLConnection
            conn.requestMethod = method.uppercase()
            conn.connectTimeout = timeoutMs
            conn.readTimeout = timeoutMs
            conn.instanceFollowRedirects = false
            conn.useCaches = false
            allHeaders.entries.forEach { (k, v) -> if (v.isNotEmpty()) conn.setRequestProperty(k, v) }
            val cookieHeader = sessions.cookieHeader(uri.host)
            if (cookieHeader.isNotBlank() && !hasHeader(allHeaders, "Cookie")) conn.setRequestProperty("Cookie", cookieHeader)
            val token = sessions.authHeaderValue(src)
            if (token.isNotBlank() && !hasHeader(allHeaders, "Authorization")) conn.setRequestProperty("Authorization", token)

            if (!body.isNullOrEmpty() && method.uppercase() != "GET") {
                conn.doOutput = true
                conn.outputStream.use { it.write(body.toByteArray(StandardCharsets.UTF_8)) }
            }

            val status = runCatching { conn.responseCode }.getOrElse { e ->
                conn.disconnect()
                throw toSourceError(e)
            }
            val respHeaders = lowerHeaders(conn.headerFields)
            consumeCookies(uri.host, respHeaders)
            val location = respHeaders["location"]
            if (status in 300..399 && !location.isNullOrBlank()) {
                if (redirectCount >= 5) {
                    conn.disconnect()
                    throw SourceError("HTTP", "重定向次数过多", status)
                }
                redirectCount += 1
                val next = resolveUrl(current, location) ?: throw SourceError("HTTP", "非法重定向地址", status)
                UrlSafety.assertPublicHttpUrl(next)
                val nextOrigin = originOf(next)
                if (nextOrigin != lastOrigin) {
                    removeHeader(allHeaders, "Cookie")
                    removeHeader(allHeaders, "Authorization")
                    removeHeader(allHeaders, "Referer")
                    lastOrigin = nextOrigin
                }
                conn.disconnect()
                current = next
                continue
            }

            val stream = if (status >= 400) conn.errorStream ?: conn.inputStream else conn.inputStream
            val bytes = stream?.use { readLimited(it, maxBytes) } ?: ByteArray(0)
            conn.disconnect()
            return FetchResult(status, respHeaders, bytes, current)
        }
    }

    private fun defaultHeaders(policy: Policy): Map<String, String> {
        return linkedMapOf(
            "User-Agent" to policy.userAgent,
            "Accept" to "application/json,text/html;q=0.9,text/plain;q=0.8,*/*;q=0.5",
            "Accept-Language" to "zh-CN,zh;q=0.9,en;q=0.7",
        )
    }

    private fun putHeader(headers: MutableMap<String, String>, name: String, value: String) {
        removeHeader(headers, name)
        headers[name] = value
    }

    private fun removeHeader(headers: MutableMap<String, String>, name: String) {
        val keys = headers.keys.iterator()
        while (keys.hasNext()) {
            if (keys.next().equals(name, ignoreCase = true)) keys.remove()
        }
    }

    private fun hasHeader(headers: Map<String, String>, name: String): Boolean =
        headers.keys.any { it.equals(name, ignoreCase = true) }

    private fun openConnection(uri: URI, policy: Policy): java.net.URLConnection {
        val proxy = policy.proxy.trim()
        if (proxy.isEmpty()) return uri.toURL().openConnection()
        val parsed = parseProxy(proxy) ?: return uri.toURL().openConnection()
        return uri.toURL().openConnection(parsed)
    }

    private fun parseProxy(raw: String): Proxy? {
        return try {
            val uri = URI(raw)
            val type = when (uri.scheme?.lowercase()) {
                "socks", "socks5", "socks5h" -> Proxy.Type.SOCKS
                "http", "https" -> Proxy.Type.HTTP
                else -> return null
            }
            Proxy(type, InetSocketAddress(uri.host, if (uri.port > 0) uri.port else 1080))
        } catch (_: Exception) {
            null
        }
    }

    private fun lowerHeaders(fields: Map<String, List<String>>): Map<String, String> =
        fields.entries.mapNotNull { (k, v) -> k?.let { it.lowercase() to v.orEmpty().joinToString(", ") } }.toMap()

    private fun consumeCookies(host: String, headers: Map<String, String>) {
        val raw = headers["set-cookie"] ?: return
        sessions.storeSetCookie(host, raw)
    }

    private fun detectRisk(src: String, res: FetchResult) {
        if (res.status in 400..499) {
            val text = String(res.body, StandardCharsets.UTF_8)
            val lower = text.lowercase()
            if (listOf("captcha", "验证码", "robot", "验证", "安全检测").any { lower.contains(it) }) {
                log(src, "响应疑似出现验证/风控，请打开官网确认")
            }
            if (res.status == 401 || res.status == 403) {
                log(src, "HTTP ${res.status}：可能需要登录、授权不足或访问受限")
            }
        }
    }

    private fun retryAfterMs(headers: Map<String, String>): Long {
        val raw = headers["retry-after"] ?: return 60_000
        val seconds = raw.trim().toLongOrNull()
        return if (seconds != null) seconds * 1000 else 60_000
    }

    private fun ensureCooldown(src: String) {
        val until = cooldowns[src] ?: return
        val now = System.currentTimeMillis()
        if (now < until) {
            throw SourceError("RATE_LIMITED", "书源冷却中，请稍后重试", 429, until - now)
        }
        cooldowns.remove(src)
    }

    fun setCooldown(src: String, ms: Long) {
        cooldowns[src] = System.currentTimeMillis() + ms
    }

    fun clearCooldown(src: String) {
        cooldowns.remove(src)
    }

    fun cooldown(src: String): Pair<Boolean, Long?> {
        val until = cooldowns[src] ?: return false to null
        val now = System.currentTimeMillis()
        return if (until > now) true to (until - now) else false to null
    }

    private fun rateLimit(src: String, host: String, fallbackRps: Double, overrideRps: Double?) {
        val rps = overrideRps?.takeIf { it > 0 } ?: manifestRps(src).takeIf { it > 0 } ?: fallbackRps
        if (rps <= 0) return
        val minInterval = (1000.0 / rps).toLong().coerceAtLeast(1)
        val last = hostLastAt.computeIfAbsent(host) { AtomicLong(0) }
        val now = System.currentTimeMillis()
        val prev = last.getAndSet(now)
        val wait = prev + minInterval - now
        if (wait > 0) Thread.sleep(wait)
    }

    private fun manifestRps(src: String): Double = rateLimits[src] ?: 0.0

    fun setRateLimit(src: String, rps: Double) {
        rateLimits[src] = rps
    }

    fun clearCache(sourceId: String? = null) {
        synchronized(requestCache) {
            if (sourceId == null) {
                requestCache.clear()
            } else {
                val prefix = "GET $sourceId|"
                val keys = requestCache.keys.iterator()
                while (keys.hasNext()) {
                    if (keys.next().startsWith(prefix)) keys.remove()
                }
            }
        }
    }

    fun importCookies(src: String, host: String, raw: String): Int = sessions.importCookieHeader(src, host, raw)
    fun importCookiesJson(src: String, json: String): Int = sessions.importCookieJson(src, json)
    fun setToken(src: String, value: String) = sessions.setToken(src, value)
    fun clearSession(src: String) = sessions.clear(src)
    fun cookieCount(src: String) = sessions.cookieCount(src)
    fun hasToken(src: String) = sessions.hasToken(src)
    fun cookieHeaderFor(host: String) = sessions.cookieHeader(host)
    fun snapshotSessions(): Map<String, JsonObject> = sessions.snapshot()
    fun restoreSessions(snapshot: Map<String, JsonObject>) = sessions.restore(snapshot)

    fun downloadStream(
        url: String,
        dest: File,
        timeoutMs: Int? = null,
        maxBytes: Long = 512L * 1024 * 1024,
        sourceId: String? = null,
        onProgress: (Long, Long?) -> Unit,
    ): Long {
        val target = UrlSafety.assertPublicHttpUrl(url)
        val policy = policyStore.effectiveFor(sourceId)
        val conn = openConnection(URI(target), policy) as HttpURLConnection
        conn.requestMethod = "GET"
        conn.connectTimeout = timeoutMs ?: policy.downloadTimeoutMs
        conn.readTimeout = timeoutMs ?: policy.downloadTimeoutMs
        conn.instanceFollowRedirects = true
        conn.setRequestProperty("User-Agent", policy.userAgent)
        conn.setRequestProperty("Accept", "*/*")
        val host = hostFromUrl(target)
        val cookie = sessions.cookieHeader(host)
        if (cookie.isNotBlank()) conn.setRequestProperty("Cookie", cookie)
        val token = sourceId?.let { sessions.authHeaderValue(it) }.orEmpty()
        if (token.isNotBlank()) conn.setRequestProperty("Authorization", token)
        val status = runCatching { conn.responseCode }.getOrElse {
            conn.disconnect()
            throw toSourceError(it)
        }
        if (status >= 400) {
            conn.disconnect()
            throw SourceError("HTTP", "下载失败 HTTP $status", status)
        }
        dest.parentFile?.mkdirs()
        val tmp = File(dest.parentFile, "${dest.name}.part")
        val total = conn.contentLengthLong.takeIf { it > 0 }
        var written = 0L
        conn.inputStream.use { input ->
            tmp.outputStream().use { output ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    written += n
                    if (written > maxBytes) {
                        runCatching { tmp.delete() }
                        conn.disconnect()
                        throw SourceError("HTTP", "文件超过大小限制")
                    }
                    output.write(buf, 0, n)
                    if (written % (256 * 1024) < buf.size || total != null && written == total) {
                        onProgress(written, total)
                    }
                }
            }
        }
        conn.disconnect()
        if (dest.exists()) dest.delete()
        tmp.renameTo(dest)
        onProgress(written, total)
        logDownload("下载完成 ${dest.name} ${humanBytes(written)}")
        return written
    }

    fun close() {}
}

fun readLimited(stream: InputStream, maxBytes: Long): ByteArray {
    val out = java.io.ByteArrayOutputStream(minOf(maxBytes, 1L shl 20).toInt())
    val buf = ByteArray(64 * 1024)
    var total = 0L
    while (true) {
        val n = stream.read(buf)
        if (n < 0) break
        total += n
        if (total > maxBytes) throw SourceError("HTTP", "响应体超过限制")
        out.write(buf, 0, n)
    }
    return out.toByteArray()
}
