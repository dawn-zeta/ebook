package com.ebook.android

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.net.HttpURLConnection
import java.net.URL

class UpdateManager(
    private val httpClient: HttpClient,
    private val repo: String = "dawn-zeta/ebook",
    private val currentVersion: String = APP_VERSION,
) {
    private var cache: JsonObject? = null
    private var cacheAt = 0L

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
            val pageUrl = release.get("html_url")?.asStringOrNull().orEmpty()
            JsonObject().apply {
                addProperty("repo", repo)
                addProperty("platform", "android")
                addProperty("currentVersion", currentVersion)
                addProperty("latestVersion", latest.ifBlank { currentVersion })
                addProperty("updateAvailable", compareVersion(latest, currentVersion) > 0)
                addProperty("hasRelease", !tag.isBlank())
                addProperty("releaseName", release.get("name")?.asStringOrNull().orEmpty())
                addProperty("releaseUrl", installer?.str("browser_download_url") ?: pageUrl)
                addProperty("releasePageUrl", pageUrl)
                addProperty("publishedAt", release.get("published_at")?.asStringOrNull().orEmpty())
                addProperty("notes", cleanText(release.get("body")?.asStringOrNull()))
                add("asset", if (installer == null) com.google.gson.JsonNull.INSTANCE else JsonObject().apply {
                    addProperty("name", installer.str("name"))
                    addProperty("downloadUrl", installer.str("browser_download_url"))
                    addProperty("size", installer.get("size")?.asLongOrNull() ?: 0L)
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
                add("asset", com.google.gson.JsonNull.INSTANCE)
                addProperty("checkedAt", now)
                addProperty("cached", false)
            }
        }
        cache = out
        cacheAt = now
        return out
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

const val APP_VERSION = "0.1.6"
