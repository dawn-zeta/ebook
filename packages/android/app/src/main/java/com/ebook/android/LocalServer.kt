package com.ebook.android

import android.content.Intent
import android.net.Uri
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.concurrent.Executors
import java.util.zip.GZIPInputStream

class LocalServer(
    private val context: android.content.Context,
    private val assets: android.content.res.AssetManager,
    private val filesDir: File,
    private val registry: SourceRegistry,
    private val db: EBookDb,
    private val policyStore: PolicyStore,
    private val downloader: Downloader,
    private val backupManager: BackupManager,
    private val updateManager: UpdateManager,
) {
    private var server: ServerSocket? = null
    private val pool = Executors.newCachedThreadPool()

    @Volatile
    var port: Int = 0
        private set

    val baseUrl: String get() = "http://127.0.0.1:$port"

    fun start() {
        val s = ServerSocket()
        s.reuseAddress = true
        s.bind(InetSocketAddress(InetAddress.getByName("127.0.0.1"), 0), 64)
        server = s
        port = s.localPort
        Thread({
            while (!s.isClosed) {
                try {
                    val socket = s.accept()
                    pool.submit { handle(socket) }
                } catch (_: IOException) {
                    break
                }
            }
        }, "ebook-http-accept").apply { isDaemon = true; start() }
    }

    fun stop() {
        runCatching { server?.close() }
        server = null
        pool.shutdownNow()
    }

    private fun handle(socket: Socket) {
        socket.tcpNoDelay = true
        socket.use { raw ->
            try {
                raw.soTimeout = 120_000
                val input = BufferedInputStream(raw.getInputStream())
                val request = HttpRequest.parse(input) ?: return
                val output = raw.getOutputStream()
                routeAndWrite(request, output)
                output.flush()
            } catch (_: Exception) {
            } finally {
                runCatching { raw.shutdownOutput() }
            }
        }
    }

    private fun routeAndWrite(req: HttpRequest, out: OutputStream) {
        try {
            val path = req.path
            if (path.startsWith("/api/")) {
                routeApi(req, out)
            } else {
                writeAsset(req, out)
            }
        } catch (e: Exception) {
            val err = toSourceError(e)
            writeJson(
                out,
                errorHttpStatus(err.code),
                JsonObject().apply {
                    add("error", JsonObject().apply {
                        addProperty("code", err.code)
                        addProperty("message", err.message ?: "服务错误")
                    })
                },
            )
        }
    }

    private fun routeApi(req: HttpRequest, out: OutputStream) {
        val body = if (req.method == "POST" || req.method == "PUT") req.jsonBody() else JsonObject()
        val path = req.path
        val query = req.query

        when {
            path == "/api/health" && req.method == "GET" -> writeJson(out, 200, health())

            path == "/api/update/check" && req.method == "GET" ->
                writeJson(out, 200, obj("update", updateManager.check(query["force"] == "1" || query["force"] == "true")))

            path == "/api/update/download" && req.method == "GET" ->
                writeJson(out, 200, obj("download", updateManager.downloadState()))

            path == "/api/update/download" && req.method == "POST" ->
                writeJson(out, 200, obj("download", updateManager.startDownload()))

            path == "/api/update/install" && req.method == "POST" ->
                writeJson(out, 200, updateManager.install())

            path == "/api/system/open-external" && req.method == "POST" -> openExternal(body, out)

            path == "/api/sources" && req.method == "GET" -> writeJson(out, 200, JsonObject().apply {
                add("sources", registry.list().toJsonArray())
                add("browser", registry.browserStatus())
                add("activeWindow", JsonNull.INSTANCE)
                addProperty("seedAvailable", true)
            })

            path.endsWith("/definition") && path.startsWith("/api/sources/") && req.method == "GET" ->
                writeJson(out, 200, obj("source", registry.getSourceDefinition(sourceId(path, "definition"))))

            path == "/api/sources/validate" && req.method == "POST" ->
                writeJson(out, 200, registry.validateSourcePayload(body))

            path == "/api/sources/test" && req.method == "POST" ->
                writeJson(out, 200, registry.testSourcePayload(body, body.str("keyword")))

            path == "/api/sources/save" && req.method == "POST" -> {
                val originalId = body.str("originalId").trim().takeIf { it.isNotEmpty() }
                writeJson(out, 200, obj("source", registry.saveSource(originalId, body)))
            }

            path == "/api/sources/restore-builtin" && req.method == "POST" ->
                writeJson(out, 200, registry.restoreBuiltinSources())

            path.startsWith("/api/sources/") && req.method == "DELETE" ->
                writeJson(out, 200, registry.removeSource(decode(path.removePrefix("/api/sources/"))))

            path == "/api/custom-sources" && req.method == "GET" -> writeJson(out, 200, obj("sources", registry.customList().toJsonArray()))

            path.startsWith("/api/custom-sources/") && req.method == "GET" -> {
                val id = decode(path.removePrefix("/api/custom-sources/"))
                val def = registry.customDefinition(id)
                if (def == null) writeError(out, "自定义书源不存在", "NOT_FOUND", 404)
                else writeJson(out, 200, obj("source", def))
            }

            path == "/api/custom-sources/validate" && req.method == "POST" ->
                writeJson(out, 200, registry.validateCustom(body.obj("definition")))

            path == "/api/custom-sources/test" && req.method == "POST" -> {
                val definition = body.obj("definition")
                val keyword = cleanText(body.str("keyword"))
                if (keyword.isEmpty()) throw SourceError("PARSE", "请填写测试关键词")
                writeJson(out, 200, registry.testCustom(definition, keyword))
            }

            path == "/api/custom-sources" && req.method == "POST" -> {
                val definition = body.obj("definition")
                val originalId = body.get("originalId")?.asStringOrNull()
                writeJson(out, 200, obj("source", registry.saveCustom(definition, originalId)))
            }

            path.startsWith("/api/custom-sources/") && req.method == "DELETE" -> {
                registry.deleteCustom(decode(path.removePrefix("/api/custom-sources/")))
                writeJson(out, 200, obj("ok", true))
            }

            path.endsWith("/enable") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                registry.setEnabled(sourceId(path, "enable"), true)
                writeJson(out, 200, obj("ok", true))
            }

            path.endsWith("/disable") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                registry.setEnabled(sourceId(path, "disable"), false)
                writeJson(out, 200, obj("ok", true))
            }

            path.endsWith("/reload") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                registry.reload(sourceId(path, "reload"))
                writeJson(out, 200, obj("ok", true))
            }

            path.endsWith("/policy") && path.startsWith("/api/sources/") && req.method == "PUT" -> {
                if (!body.has("policy")) throw SourceError("NOT_CONFIGURED", "缺少 policy 字段（传 null 可恢复使用默认策略）")
                val id = sourceId(path, "policy")
                writeJson(out, 200, obj("source", registry.setSourcePolicy(id, body.get("policy"))))
            }

            path.endsWith("/verify-session") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.verifySession(sourceId(path, "verify-session")))

            path.endsWith("/cookie") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                val cookie = body.str("cookie").ifBlank { body.str("raw") }
                if (cookie.isBlank()) throw SourceError("PARSE", "请粘贴 Cookie")
                writeJson(out, 200, registry.importCookie(sourceId(path, "cookie"), cookie))
            }

            path.endsWith("/token") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                val token = body.str("token").ifBlank { body.str("value") }
                if (token.isBlank()) throw SourceError("PARSE", "请填写令牌")
                writeJson(out, 200, registry.importToken(sourceId(path, "token"), token))
            }

            path.endsWith("/login/complete") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.completeLogin(sourceId(path, "login/complete")))

            path.endsWith("/login/cancel") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.cancelLogin(sourceId(path, "login/cancel")))

            path.endsWith("/login") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.openLogin(sourceId(path, "login")))

            path.endsWith("/clear-session") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.clearSession(sourceId(path, "clear-session")))

            path.endsWith("/clear-cooldown") && path.startsWith("/api/sources/") && req.method == "POST" -> {
                registry.clearCooldown(sourceId(path, "clear-cooldown"))
                writeJson(out, 200, obj("ok", true))
            }

            path.endsWith("/open-reader") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.openReader(sourceId(path, "open-reader"), body.str("url")))

            path.endsWith("/online-read") && path.startsWith("/api/sources/") && req.method == "POST" ->
                writeJson(out, 200, registry.readOnline(sourceId(path, "online-read"), body.str("url")))

            path == "/api/browser/status" && req.method == "GET" -> writeJson(out, 200, obj("browser", registry.browserStatus()))

            path == "/api/browser/config" && req.method == "PUT" -> writeJson(out, 200, obj("browser", registry.updateBrowserConfig(body)))

            path == "/api/browser/refresh" && req.method == "POST" -> writeJson(out, 200, obj("browser", registry.refreshBrowser()))

            path == "/api/browser/close" && req.method == "POST" -> writeJson(out, 200, registry.closeBrowser())

            path == "/api/search" && req.method == "GET" -> writeJson(out, 200, searchJson(query))

            path == "/api/search/stream" && req.method == "GET" -> streamSearch(query, out)

            path == "/api/downloads" && req.method == "GET" -> writeJson(out, 200, JsonObject().apply {
                add("downloads", db.listDownloads().map { it.toJson() }.toJsonArray())
                add("logs", downloader.log().toLogArray())
            })

            path == "/api/downloads" && req.method == "POST" -> {
                val bookId = body.str("bookId").trim()
                val format = body.str("format").trim()
                val rawSourceId = body.str("sourceId").trim()
                val url = body.str("url").trim()
                var download: DownloadRecord? = null
                if (bookId.isNotEmpty()) {
                    val cached = registry.getBook(bookId)
                    if (cached != null) {
                        val fmt = format.trim().lowercase(Locale.ROOT)
                        val hasOption = cached.downloads.any { it.format.equals(fmt, true) }
                        val canResolve = registry.supportsDownloadResolver(cached.sourceId)
                        if (hasOption || canResolve || url.isBlank()) {
                            download = downloader.enqueue(cached.sourceId, bookId, format)
                        }
                    }
                }
                if (download == null && url.isNotBlank()) {
                    val sourceId = rawSourceId.ifBlank { registry.bookSourceId(bookId).orEmpty() }
                    val authors = body.get("authors")?.takeIf { it.isJsonArray }?.asJsonArray
                        ?.mapNotNull { it.asStringOrNull() } ?: emptyList()
                    download = downloader.enqueueDirect(
                        sourceId = sourceId,
                        format = format,
                        rawUrl = url,
                        bookId = bookId.takeIf { it.isNotEmpty() },
                        title = body.str("title").takeIf { it.isNotBlank() },
                        authors = authors,
                        filename = body.str("filename").takeIf { it.isNotBlank() },
                    )
                }
                if (download == null) {
                    val sourceId = rawSourceId.ifBlank { registry.bookSourceId(bookId).orEmpty() }
                    download = downloader.enqueue(sourceId, bookId, format)
                }
                writeJson(out, 202, obj("download", download.toJson()))
            }

            path.startsWith("/api/downloads/") && path.endsWith("/retry") && req.method == "POST" -> {
                val id = decode(path.removePrefix("/api/downloads/").removeSuffix("/retry"))
                writeJson(out, 200, obj("download", downloader.retry(id).toJson()))
            }

            path == "/api/library" && req.method == "GET" -> writeJson(out, 200, JsonObject().apply {
                add("items", db.listLibrary().map { it.toJson() }.toJsonArray())
                addProperty("downloadDir", File(filesDir, "library").absolutePath)
            })

            path.startsWith("/api/library/") && path.endsWith("/file") && req.method == "GET" -> {
                val id = decode(path.removePrefix("/api/library/").removeSuffix("/file"))
                libraryFile(id, req, out)
            }

            path.startsWith("/api/library/") && path.endsWith("/progress") && req.method == "PUT" -> {
                val id = decode(path.removePrefix("/api/library/").removeSuffix("/progress"))
                db.getLibrary(id) ?: throw SourceError("NOT_FOUND", "图书不存在", 404)
                db.updateLibrary(id, mapOf("progress" to body.toString(), "updated_at" to System.currentTimeMillis()))
                writeJson(out, 200, obj("progress", body))
            }

            path.startsWith("/api/library/") && req.method == "DELETE" -> {
                val id = decode(path.removePrefix("/api/library/"))
                db.deleteLibrary(id)
                writeJson(out, 200, obj("ok", true))
            }

            path == "/api/policy" && req.method == "GET" -> writeJson(out, 200, obj("policy", policyStore.current.toJson()))

            path == "/api/policy" && req.method == "PUT" -> {
                val updated = policyStore.update(body)
                registry.clearHttpCache()
                writeJson(out, 200, obj("policy", updated))
            }

            path == "/api/backup/export" && req.method == "POST" ->
                writeJson(out, 200, obj("backup", backupManager.export(body.str("password"), body.bool("includeSessions", false))))

            path == "/api/backup/file" && req.method == "GET" -> {
                val name = query["name"] ?: throw SourceError("PARSE", "缺少备份文件名")
                val file = backupManager.fileByName(name) ?: throw SourceError("NOT_FOUND", "备份文件不存在", 404)
                writeFile(req, out, file, guessMimeType(file.name), inline = false)
            }

            path == "/api/backup/import" && req.method == "POST" -> {
                val raw = body.str("backup")
                if (raw.isBlank()) throw SourceError("PARSE", "缺少备份内容")
                writeJson(out, 200, backupManager.import(raw, body.str("password")))
            }

            else -> writeError(out, "接口不存在: $path", "NOT_FOUND", 404)
        }
    }

    private fun health(): JsonObject = JsonObject().apply {
        addProperty("ok", true)
        addProperty("app", "ebook")
        addProperty("version", APP_VERSION)
        addProperty("platform", "android")
        addProperty("mobile", true)
        add("browser", registry.browserStatus())
        add("activeWindow", JsonNull.INSTANCE)
        addProperty("webBuilt", true)
    }

    private fun searchJson(query: Map<String, String>): JsonObject {
        val keyword = cleanText(query["q"])
        if (keyword.isEmpty()) throw SourceError("PARSE", "请输入搜索关键词")
        val page = query["page"]?.toIntOrNull() ?: 1
        val books = JsonArray()
        val sources = JsonArray()
        registry.searchStream(keyword, page, query["sources"]) { event ->
            if (event.str("type") == "source") {
                sources.add(event.get("status").asJsonObject)
                event.getAsJsonArray("books")?.forEach { books.add(it) }
            }
        }
        return JsonObject().apply {
            addProperty("keyword", keyword)
            addProperty("page", page)
            add("books", books)
            add("sources", sources)
        }
    }

    private fun streamSearch(query: Map<String, String>, out: OutputStream) {
        val keyword = cleanText(query["q"])
        if (keyword.isEmpty()) {
            writeError(out, "请输入搜索关键词", "PARSE", 400)
            return
        }
        val page = query["page"]?.toIntOrNull() ?: 1
        writeHead(out, 200, "application/x-ndjson; charset=utf-8", mapOf(
            "Cache-Control" to "no-cache, no-transform",
            "Connection" to "close",
            "X-Accel-Buffering" to "no",
        ), chunked = true)
        val gson = com.google.gson.Gson()
        var emittedStart = false
        var clientGone = false
        try {
            registry.searchStream(keyword, page, query["sources"]) { event ->
                if (!emittedStart && event.str("type") == "start") emittedStart = true
                writeChunk(out, gson.toJson(event) + "\n")
            }
        } catch (e: Exception) {
            clientGone = true
            runCatching {
                writeChunk(out, gson.toJson(JsonObject().apply {
                    addProperty("type", "source")
                    add("status", JsonObject().apply {
                        addProperty("sourceId", "local")
                        addProperty("name", "Android 本地服务")
                        addProperty("type", "plugin")
                        addProperty("category", "book")
                        addProperty("status", "error")
                        addProperty("count", 0)
                        addProperty("elapsedMs", 0)
                        addProperty("message", toSourceError(e).message)
                    })
                    add("books", JsonArray())
                }) + "\n")
            }
        }
        runCatching {
            if (!clientGone) {
                writeChunk(out, gson.toJson(JsonObject().apply { addProperty("type", "done") }) + "\n")
            }
            out.write("0\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
            out.flush()
        }
    }

    private fun writeChunk(out: OutputStream, text: String) {
        val bytes = text.toByteArray(StandardCharsets.UTF_8)
        if (bytes.isEmpty()) return
        out.write((Integer.toHexString(bytes.size) + "\r\n").toByteArray(StandardCharsets.US_ASCII))
        out.write(bytes)
        out.write("\r\n".toByteArray(StandardCharsets.US_ASCII))
        out.flush()
    }

    private fun openExternal(body: JsonObject, out: OutputStream) {
        val raw = body.str("url")
        if (raw.isBlank()) {
            writeError(out, "缺少外部链接", "PARSE", 400)
            return
        }
        val uri = try {
            Uri.parse(raw)
        } catch (_: Exception) {
            writeError(out, "外部链接无法解析", "URL_BLOCKED", 400)
            return
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "http" && scheme != "https") {
            writeError(out, "仅支持打开 http/https 链接", "URL_BLOCKED", 400)
            return
        }
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            writeJson(out, 200, JsonObject().apply {
                addProperty("opened", true)
                addProperty("message", "已请求系统浏览器打开外部链接")
            })
        } catch (e: Exception) {
            writeError(out, "无法打开外部链接：${e.message}", "NETWORK", 502)
        }
    }

    private fun writeAsset(req: HttpRequest, out: OutputStream) {
        val assetPath = normalizeAssetPath(req.path)
        if (assetPath == null) {
            writeError(out, "资源不存在", "NOT_FOUND", 404)
            return
        }
        val candidates = listOf(assetPath, "$assetPath/index.html")
        val chosen = candidates.firstOrNull { assetExists(it) }
        if (chosen != null) {
            writeAssetFile(req, out, chosen, guessMimeType(chosen))
        } else {
            val index = "web/index.html"
            if (assetExists(index)) {
                writeAssetFile(req, out, index, "text/html; charset=utf-8", noCache = true)
            } else {
                writeError(out, "前端资源未打包，请重新构建 web 后再打包 APK", "NOT_FOUND", 404)
            }
        }
    }

    private fun writeAssetFile(req: HttpRequest, out: OutputStream, assetPath: String, mime: String, noCache: Boolean = false) {
        val length = assetLength(assetPath)
        val headers = LinkedHashMap<String, String>()
        headers["Cache-Control"] = if (noCache || assetPath.endsWith(".html")) "no-cache" else "public, max-age=86400"
        writeHead(out, 200, mime, headers, length = length)
        if (req.method.uppercase() == "HEAD") return
        assets.open(assetPath).use { it.copyTo(out) }
    }

    private fun libraryFile(id: String, req: HttpRequest, out: OutputStream) {
        val record = db.getLibrary(id) ?: throw SourceError("NOT_FOUND", "图书不存在", 404)
        val file = File(record.filePath)
        if (!file.exists()) throw SourceError("NOT_FOUND", "文件不存在", 404)
        writeFile(req, out, file, guessMimeType(file.name), inline = true)
    }

    private fun writeFile(req: HttpRequest, out: OutputStream, file: File, mime: String, inline: Boolean) {
        val total = file.length()
        val range = req.headers["range"]?.let { parseRange(it, total) }
        val disposition = if (inline) "inline" else "attachment"
        val headers = LinkedHashMap<String, String>()
        headers["Accept-Ranges"] = "bytes"
        headers["Content-Disposition"] = "$disposition; filename=\"${escapeHeader(sanitizeFileName(file.name, "book"))}\""
        if (range == null) {
            writeHead(out, 200, mime, headers, length = total)
            if (req.method.uppercase() == "HEAD") return
            file.inputStream().use { it.copyTo(out) }
        } else {
            val (start, end) = range
            val length = end - start + 1
            headers["Content-Range"] = "bytes $start-$end/$total"
            writeHead(out, 206, mime, headers, length = length)
            if (req.method.uppercase() == "HEAD") return
            file.inputStream().use { input ->
                input.skip(start)
                var remaining = length
                val buf = ByteArray(64 * 1024)
                while (remaining > 0) {
                    val n = input.read(buf, 0, minOf(remaining, buf.size.toLong()).toInt())
                    if (n < 0) break
                    out.write(buf, 0, n)
                    remaining -= n
                }
            }
        }
    }

    private fun parseRange(raw: String, total: Long): Pair<Long, Long>? {
        val m = Regex("bytes=(\\d*)-(\\d*)").matchEntire(raw.trim()) ?: return null
        val startText = m.groupValues[1]
        val endText = m.groupValues[2]
        if (startText.isEmpty() && endText.isEmpty()) return null
        val start = startText.toLongOrNull() ?: total - endText.toLongOrNull().coerceSafe(total - 1)
        val end = endText.toLongOrNull() ?: (total - 1)
        if (start > end || start >= total) return null
        return start to minOf(end, total - 1)
    }

    private fun Long?.coerceSafe(max: Long): Long = this?.coerceIn(0L, max) ?: 0L

    private fun writeJson(out: OutputStream, status: Int, body: JsonObject) {
        val bytes = body.toString().toByteArray(StandardCharsets.UTF_8)
        writeHead(out, status, "application/json; charset=utf-8", linkedMapOf("Cache-Control" to "no-store"), length = bytes.size.toLong())
        out.write(bytes)
    }

    private fun writeError(out: OutputStream, message: String, code: String, status: Int, retryAfterMs: Long? = null) {
        writeJson(out, status, JsonObject().apply {
            add("error", JsonObject().apply {
                addProperty("code", code)
                addProperty("message", message)
            })
        })
    }

    private fun writeHead(
        out: OutputStream,
        status: Int,
        contentType: String,
        headers: Map<String, String>,
        length: Long? = null,
        chunked: Boolean = false,
    ) {
        val sb = StringBuilder()
        sb.append("HTTP/1.1 ").append(status).append(' ').append(httpReason(status)).append("\r\n")
        sb.append("Content-Type: ").append(contentType).append("\r\n")
        if (chunked) sb.append("Transfer-Encoding: chunked\r\n") else sb.append("Content-Length: ").append(length ?: 0L).append("\r\n")
        sb.append("Connection: close\r\n")
        headers.forEach { (k, v) -> if (k.lowercase(Locale.ROOT) != "content-length" && k.lowercase(Locale.ROOT) != "transfer-encoding") sb.append(k).append(": ").append(v).append("\r\n") }
        sb.append("\r\n")
        out.write(sb.toString().toByteArray(StandardCharsets.ISO_8859_1))
    }

    private fun httpReason(status: Int): String = when (status) {
        200 -> "OK"
        202 -> "Accepted"
        206 -> "Partial Content"
        400 -> "Bad Request"
        401 -> "Unauthorized"
        403 -> "Forbidden"
        404 -> "Not Found"
        405 -> "Method Not Allowed"
        408 -> "Request Timeout"
        413 -> "Payload Too Large"
        422 -> "Unprocessable Entity"
        429 -> "Too Many Requests"
        500 -> "Internal Server Error"
        502 -> "Bad Gateway"
        504 -> "Gateway Timeout"
        else -> "OK"
    }

    private fun normalizeAssetPath(rawPath: String): String? {
        val decoded = decode(rawPath)
        val rel = if (decoded == "/" || decoded.isEmpty()) "web/index.html" else decoded
        val clean = rel.replace('\\', '/').trimStart('/')
        if (clean.isEmpty() || clean.contains("..")) return null
        val assetPath = if (clean.startsWith("web/")) clean else "web/$clean"
        return assetPath
    }

    private fun assetExists(path: String): Boolean = runCatching {
        val parent = path.substringBeforeLast('/', "")
        val name = path.substringAfterLast('/')
        assets.list(parent)?.contains(name) == true
    }.getOrDefault(false)

    private fun assetLength(path: String): Long = runCatching {
        val fd = assets.openFd(path)
        try {
            fd.length
        } finally {
            runCatching { fd.close() }
        }
    }.getOrDefault(-1L)

    private fun sourceId(path: String, action: String): String {
        val tail = path.removePrefix("/api/sources/")
        val prefix = "/$action"
        val idPart = if (tail.endsWith(prefix)) tail.removeSuffix(prefix) else tail.substringBefore('/')
        return decode(idPart)
    }

    private fun escapeHeader(s: String): String = s.replace("\"", "\\\"").replace("\r", "").replace("\n", "")

    private fun obj(key: String, value: Any): JsonObject = JsonObject().apply {
        when (value) {
            is JsonElement -> add(key, value)
            is String -> addProperty(key, value)
            is Boolean -> addProperty(key, value)
            is Number -> addProperty(key, value)
            else -> addProperty(key, value.toString())
        }
    }

    private fun decode(s: String): String = URLDecoder.decode(s, StandardCharsets.UTF_8.name())

    private data class HttpRequest(
        val method: String,
        val path: String,
        val query: Map<String, String>,
        val headers: Map<String, String>,
        val body: ByteArray,
        val compressed: Boolean,
    ) {
        fun jsonBody(): JsonObject {
            if (body.isEmpty()) return JsonObject()
            val raw = body.decodeToString()
            if (raw.isBlank()) return JsonObject()
            return runCatching { JsonParser.parseString(raw).asJsonObject }.getOrElse {
                throw SourceError("PARSE", "请求 JSON 无法解析")
            }
        }

        companion object {
            fun parse(input: InputStream): HttpRequest? {
                val line = readHttpLine(input) ?: return null
                val parts = line.split(' ')
                if (parts.size < 2) return null
                val method = parts[0].uppercase()
                val target = parts[1]
                val headers = LinkedHashMap<String, String>()
                while (true) {
                    val h = readHttpLine(input) ?: break
                    if (h.isEmpty()) break
                    val idx = h.indexOf(':')
                    if (idx > 0) headers[h.substring(0, idx).lowercase(Locale.ROOT)] = h.substring(idx + 1).trim()
                }
                val uri = target.substringBefore('#')
                val rawPath = uri.substringBefore('?')
                val query = uri.substringAfter('?', "").split('&').mapNotNull {
                    if (it.isBlank()) return@mapNotNull null
                    val k = it.substringBefore('=').let { s -> URLDecoder.decode(s, StandardCharsets.UTF_8.name()) }
                    val v = it.substringAfter('=', "").let { s -> URLDecoder.decode(s, StandardCharsets.UTF_8.name()) }
                    k to v
                }.toMap()
                val length = headers["content-length"]?.toLongOrNull() ?: 0L
                if (length > 10L * 1024 * 1024) throw SourceError("PARSE", "请求体过大", 413)
                val chunked = headers["transfer-encoding"]?.contains("chunked", true) == true
                val body = when {
                    chunked -> readChunked(input)
                    length > 0 -> readExactly(input, length)
                    else -> ByteArray(0)
                }
                val finalBody = if (headers["content-encoding"]?.contains("gzip", true) == true && body.isNotEmpty()) {
                    GZIPInputStream(body.inputStream()).readBytes()
                } else {
                    body
                }
                return HttpRequest(method, normalizePath(rawPath), query, headers, finalBody, headers["content-encoding"]?.contains("gzip", true) == true)
            }

            private fun normalizePath(rawPath: String): String {
                val decoded = runCatching { URLDecoder.decode(rawPath, StandardCharsets.UTF_8.name()) }.getOrDefault(rawPath)
                return if (decoded.isEmpty()) "/" else decoded
            }
        }
    }

}

private fun readExactly(input: InputStream, length: Long): ByteArray {
    val out = ByteArrayOutputStream(length.coerceAtMost(1024 * 1024).toInt())
    var remaining = length
    val buf = ByteArray(64 * 1024)
    while (remaining > 0) {
        val n = input.read(buf, 0, minOf(remaining, buf.size.toLong()).toInt())
        if (n < 0) break
        out.write(buf, 0, n)
        remaining -= n
    }
    return out.toByteArray()
}

private fun readHttpLine(input: InputStream): String? {
    val out = ByteArrayOutputStream()
    var sawAny = false
    while (true) {
        val b = input.read()
        if (b < 0) return if (sawAny) String(out.toByteArray(), StandardCharsets.ISO_8859_1) else null
        sawAny = true
        if (b == '\n'.code) break
        if (b != '\r'.code) out.write(b)
        if (out.size() > 64 * 1024) break
    }
    return String(out.toByteArray(), StandardCharsets.ISO_8859_1)
}

private fun readChunked(input: InputStream): ByteArray {
    val out = ByteArrayOutputStream()
    val maxBytes = 10L * 1024 * 1024
    while (true) {
        val sizeLine = readHttpLine(input) ?: break
        val size = sizeLine.substringBefore(';').trim().toLongOrNull(16) ?: break
        if (size <= 0L) {
            while (true) {
                val trailer = readHttpLine(input) ?: break
                if (trailer.isEmpty()) break
            }
            break
        }
        if (out.size() + size > maxBytes) throw SourceError("PARSE", "请求体过大", 413)
        val chunk = readExactly(input, size)
        out.write(chunk)
        readHttpLine(input)
    }
    return out.toByteArray()
}

private fun List<JsonObject>.toJsonArray(): JsonArray = JsonArray().apply { this@toJsonArray.forEach { add(it) } }

private fun List<String>.toLogArray(): JsonArray = JsonArray().apply { this@toLogArray.forEach { add(it) } }
