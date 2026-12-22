package com.ebook.android

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.security.MessageDigest
import java.util.Locale

class UpdateManager(
    private val context: Context,
    private val httpClient: HttpClient,
    private val repo: String = "dawn-zeta/ebook",
    private val currentVersion: String = APP_VERSION,
) {
    private var cache: JsonObject? = null
    private var cacheAt = 0L
    private val lock = Any()
    private val updatesDir: File = File(context.filesDir, "updates")
    private var downloadThread: Thread? = null
    private var downloadedFile: File? = null
    private var state = DownloadState()

    private data class DownloadState(
        var status: String = "idle",
        var version: String = "",
        var assetName: String = "",
        var bytes: Long = 0L,
        var totalBytes: Long? = null,
        var percent: Int = 0,
        var error: String? = null,
        var updatedAt: Long = System.currentTimeMillis(),
        var downloadedAt: Long? = null,
        var expectedSize: Long? = null,
        var expectedSha256: String = "",
    )

    fun check(force: Boolean): JsonObject {
        val now = System.currentTimeMillis()
        if (!force && cache != null && now - cacheAt < 10 * 60_000) {
            return cache!!.deepCopyAsObject().apply { addProperty("cached", true) }
        }
        val out = try {
            val res = httpClient.fetch("https://api.github.com/repos/$repo/releases/latest", timeoutMs = 12000, maxBytes = 2L * 1024 * 1024)
            if (res.status !in 200..299) throw SourceError("HTTP", "GitHub 返回 HTTP ${res.status}", res.status)
            val release = JsonParser.parseString(res.text()).asJsonObject
            val tag = release.get("tag_name")?.asStringOrNull().orEmpty()
            val latest = tag.removePrefix("v")
            val assets = release.get("assets")?.asJsonArray ?: com.google.gson.JsonArray()
            val installers = assets.filter { it.isJsonObject }.map { it.asJsonObject }
            val installer = installers.firstOrNull {
                val name = it.str("name")
                name.endsWith(".apk", true) && !name.contains("debug", true)
            } ?: installers.firstOrNull { it.str("name").endsWith(".apk", true) }
            val pageUrl = release.get("html_url")?.asStringOrNull().orEmpty().ifBlank { "https://github.com/$repo/releases" }
            JsonObject().apply {
                addProperty("repo", repo)
                addProperty("platform", "android")
                addProperty("currentVersion", currentVersion)
                addProperty("latestVersion", latest.ifBlank { currentVersion })
                addProperty("updateAvailable", compareVersion(latest, currentVersion) > 0)
                addProperty("hasRelease", !tag.isBlank())
                addProperty("releaseName", release.get("name")?.asStringOrNull().orEmpty())
                addProperty("releaseUrl", pageUrl)
                addProperty("releasePageUrl", pageUrl)
                addProperty("publishedAt", release.get("published_at")?.asStringOrNull().orEmpty())
                addProperty("notes", cleanText(release.get("body")?.asStringOrNull()))
                add("asset", if (installer == null) JsonNull.INSTANCE else JsonObject().apply {
                    addProperty("name", installer.str("name"))
                    addProperty("downloadUrl", installer.str("browser_download_url"))
                    addProperty("size", installer.get("size")?.asLongOrNull() ?: 0L)
                    val digest = installer.get("digest")?.asStringOrNull().orEmpty().trim()
                    val sha256 = Regex("^sha256:([0-9a-fA-F]{64})$").find(digest)?.groupValues?.get(1)?.lowercase(Locale.ROOT).orEmpty()
                    if (sha256.isBlank()) add("sha256", JsonNull.INSTANCE) else addProperty("sha256", sha256)
                })
                addProperty("checkedAt", now)
                addProperty("cached", false)
            }
        } catch (e: Exception) {
            JsonObject().apply {
                addProperty("repo", repo)
                addProperty("platform", "android")
                addProperty("currentVersion", currentVersion)
                addProperty("latestVersion", currentVersion)
                addProperty("updateAvailable", false)
                addProperty("hasRelease", false)
                addProperty("releaseName", "")
                addProperty("releaseUrl", "")
                addProperty("releasePageUrl", "https://github.com/$repo/releases")
                addProperty("publishedAt", "")
                addProperty("notes", "检查更新失败：${toSourceError(e).message}")
                add("asset", JsonNull.INSTANCE)
                addProperty("checkedAt", now)
                addProperty("cached", false)
            }
        }
        cache = out
        cacheAt = now
        return out
    }

    fun downloadState(): JsonObject = synchronized(lock) { stateJsonLocked() }

    fun startDownload(): JsonObject {
        val info = check(false)
        if (info.get("hasRelease")?.asBooleanOrNull() != true) {
            val notes = info.str("notes")
            throw SourceError("NETWORK", if (notes.startsWith("检查更新失败")) notes else "仓库还没有发布任何版本")
        }
        val asset = info.get("asset")?.takeIf { it.isJsonObject }?.asJsonObject
            ?: throw SourceError("PARSE", "该发布暂未附带可用的 Android 安装包")
        val displayName = asset.get("name")?.asStringOrNull().orEmpty().trim()
        val url = asset.get("downloadUrl")?.asStringOrNull().orEmpty().trim()
        val version = info.get("latestVersion")?.asStringOrNull().orEmpty()
        if (displayName.isBlank() || url.isBlank()) {
            throw SourceError("PARSE", "该发布暂未附带可用的 Android 安装包")
        }
        val safeName = displayName.replace(Regex("[^A-Za-z0-9._-]"), "_")
        if (!safeName.endsWith(".apk", ignoreCase = true)) {
            throw SourceError("PARSE", "安装包文件名无效")
        }
        val expectedSize = asset.get("size")?.asLongOrNull()?.takeIf { it > 0 }
        val expectedSha256 = asset.get("sha256")?.asStringOrNull().orEmpty().trim().lowercase(Locale.ROOT)
        val dest = File(updatesDir, safeName)
        synchronized(lock) {
            if (downloadThread?.isAlive == true) return stateJsonLocked()
            state = DownloadState(
                status = "downloading",
                version = version,
                assetName = displayName,
                totalBytes = expectedSize,
                expectedSize = expectedSize,
                expectedSha256 = expectedSha256,
                updatedAt = System.currentTimeMillis(),
            )
            downloadedFile = dest
            val thread = Thread({ runDownload(dest, url, expectedSize, expectedSha256, version, displayName) }, "ebook-update-download")
            thread.isDaemon = true
            downloadThread = thread
            thread.start()
            return stateJsonLocked()
        }
    }

    private fun runDownload(
        dest: File,
        url: String,
        expectedSize: Long?,
        expectedSha256: String,
        version: String,
        displayName: String,
    ) {
        try {
            if (dest.exists()) {
                val length = dest.length()
                if (expectedSize == null || length == expectedSize) {
                    updateState {
                        it.status = "verifying"
                        it.bytes = length
                        it.totalBytes = expectedSize ?: length
                        it.percent = 100
                    }
                    val hash = sha256File(dest)
                    if (expectedSha256.isBlank() || hash.equals(expectedSha256, ignoreCase = true)) {
                        updateState {
                            it.status = "done"
                            it.bytes = length
                            it.totalBytes = length
                            it.percent = 100
                            it.error = null
                            it.downloadedAt = System.currentTimeMillis()
                        }
                        return
                    }
                }
                dest.delete()
            }
            updatesDir.mkdirs()
            updateState {
                it.status = "downloading"
                it.version = version
                it.assetName = displayName
                it.bytes = 0L
                it.totalBytes = expectedSize
                it.percent = 0
                it.error = null
                it.downloadedAt = null
            }
            var lastReport = 0L
            val written = httpClient.downloadStream(
                url = url,
                dest = dest,
                timeoutMs = 5 * 60 * 1000,
                maxBytes = 512L * 1024 * 1024,
                sourceId = null,
                onProgress = { received, total ->
                    val now = System.currentTimeMillis()
                    if (received == 0L || now - lastReport >= 200L) {
                        lastReport = now
                        val effectiveTotal = total ?: expectedSize
                        updateState {
                            it.status = "downloading"
                            it.bytes = received
                            it.totalBytes = effectiveTotal
                            it.percent = percentOf(received, effectiveTotal)
                        }
                    }
                },
            )
            if (expectedSize != null && written != expectedSize) {
                dest.delete()
                throw SourceError("PARSE", "安装包大小与发布信息不一致（预期 $expectedSize 字节，实际 $written 字节）")
            }
            updateState {
                it.status = "verifying"
                it.bytes = written
                it.totalBytes = expectedSize ?: written
                it.percent = 100
            }
            val hash = sha256File(dest)
            if (expectedSha256.isNotBlank() && !hash.equals(expectedSha256, ignoreCase = true)) {
                dest.delete()
                throw SourceError("PARSE", "安装包 SHA-256 校验失败，请重新下载")
            }
            updateState {
                it.status = "done"
                it.bytes = written
                it.totalBytes = written
                it.percent = 100
                it.error = null
                it.downloadedAt = System.currentTimeMillis()
            }
        } catch (e: Exception) {
            runCatching { File(dest.parentFile, dest.name + ".part").delete() }
            val err = toSourceError(e)
            updateState {
                it.status = "error"
                it.error = "下载安装包失败：${err.message}"
            }
        } finally {
            synchronized(lock) { downloadThread = null }
        }
    }

    fun install(): JsonObject {
        val file: File
        synchronized(lock) {
            val dest = downloadedFile
            if (state.status != "done" || state.version.isBlank() || dest == null || !dest.isFile) {
                throw SourceError("PARSE", "请先下载并校验安装包")
            }
            val invalid = (state.expectedSize != null && dest.length() != state.expectedSize) ||
                (state.expectedSha256.isNotBlank() && !sha256File(dest).equals(state.expectedSha256, ignoreCase = true))
            if (invalid) {
                runCatching { dest.delete() }
                state.status = "error"
                state.error = "安装包文件校验失败，请重新下载"
                state.downloadedAt = null
                state.updatedAt = System.currentTimeMillis()
                throw SourceError("PARSE", "安装包文件校验失败，请重新下载")
            }
            file = dest
        }
        if (!context.packageManager.canRequestPackageInstalls()) {
            val settingsIntent = Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${context.packageName}"),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            try {
                context.startActivity(settingsIntent)
            } catch (e: Exception) {
                throw SourceError("UNSUPPORTED", "无法打开安装权限设置：${e.message}")
            }
            return JsonObject().apply {
                addProperty("installing", false)
                addProperty("needsPermission", true)
                addProperty("message", "请在系统设置中允许 EBook 安装未知应用，然后返回本页重新点击安装")
            }
        }
        val uri = Uri.Builder()
            .scheme("content")
            .authority("${context.packageName}.updates")
            .appendPath(file.name)
            .build()
        val installIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            clipData = ClipData.newRawUri("EBook 安装包", uri)
        }
        try {
            context.startActivity(installIntent)
        } catch (e: Exception) {
            throw SourceError("UNSUPPORTED", "无法调起系统安装界面：${e.message}")
        }
        return JsonObject().apply {
            addProperty("installing", true)
            addProperty("needsPermission", false)
            addProperty("message", "已调起系统安装界面，请按提示完成安装；安装完成后重新打开 EBook 即可")
        }
    }

    private fun updateState(block: (DownloadState) -> Unit) {
        synchronized(lock) {
            block(state)
            state.updatedAt = System.currentTimeMillis()
        }
    }

    private fun stateJsonLocked(): JsonObject = JsonObject().apply {
        addProperty("platform", "android")
        addProperty("status", state.status)
        addProperty("version", state.version)
        addProperty("assetName", state.assetName)
        addProperty("bytes", state.bytes)
        if (state.totalBytes != null) addProperty("totalBytes", state.totalBytes) else add("totalBytes", JsonNull.INSTANCE)
        addProperty("percent", state.percent)
        if (state.error != null) addProperty("error", state.error) else add("error", JsonNull.INSTANCE)
        addProperty("updatedAt", state.updatedAt)
        if (state.downloadedAt != null) addProperty("downloadedAt", state.downloadedAt) else add("downloadedAt", JsonNull.INSTANCE)
    }

    private fun percentOf(bytes: Long, total: Long?): Int {
        if (total == null || total <= 0L) return 0
        return ((bytes.toDouble() / total.toDouble()) * 100.0).toInt().coerceIn(0, 100)
    }

    private fun sha256File(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { String.format(Locale.ROOT, "%02x", it) }
    }

    private fun compareVersion(a: String, b: String): Int {
        val pa = a.split('.', '-').map { it.toIntOrNull() ?: 0 }
        val pb = b.split('.', '-').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val x = pa.getOrElse(i) { 0 }
            val y = pb.getOrElse(i) { 0 }
            if (x != y) return x - y
        }
        return 0
    }
}

const val APP_VERSION = "0.1.5"
