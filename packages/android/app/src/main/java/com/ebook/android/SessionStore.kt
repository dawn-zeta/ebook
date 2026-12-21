package com.ebook.android

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File

private data class CookieEntry(
    var name: String,
    var value: String,
    var domain: String,
    var path: String = "/",
    var expiresAt: Long? = null,
    var secure: Boolean = false,
    var httpOnly: Boolean = false,
)

class SessionStore(filesDir: File) {
    private val dir = File(filesDir, "sessions").apply { mkdirs() }

    @Volatile private var cookies: MutableMap<String, MutableList<CookieEntry>> = load()

    fun cookieHeader(host: String): String {
        val now = System.currentTimeMillis()
        val normalized = host.lowercase()
        val selected = mutableMapOf<String, CookieEntry>()
        cookies.values.flatten().forEach { c ->
            if (c.expiresAt?.let { it < now } == true) return@forEach
            if (!domainMatches(normalized, c.domain)) return@forEach
            val existing = selected[c.name]
            if (existing == null || c.path.length > existing.path.length || c.expiresAt == null) selected[c.name] = c
        }
        return selected.entries.joinToString("; ") { "${it.key}=${it.value.value}" }
    }

    fun storeSetCookie(host: String, rawSetCookie: String) {
        val parsed = parseSetCookie(rawSetCookie, host) ?: return
        val key = parsed.domain
        val list = cookies.getOrPut(key) { ArrayList() }
        val existing = list.indexOfFirst { it.name == parsed.name && it.path == parsed.path }
        if (parsed.value.isBlank() || parsed.expiresAt?.let { it < System.currentTimeMillis() } == true) {
            if (existing >= 0) list.removeAt(existing)
        } else if (existing >= 0) {
            list[existing] = parsed
        } else {
            list.add(parsed)
        }
        persist()
    }

    fun importCookieHeader(src: String, host: String, raw: String): Int {
        var n = 0
        raw.split(';').forEach {
            val part = it.trim()
            if (part.isEmpty()) return@forEach
            val eq = part.indexOf('=')
            if (eq <= 0) return@forEach
            val name = part.substring(0, eq).trim()
            val value = part.substring(eq + 1).trim().removeSurrounding("\"")
            storeSetCookie(host, "$name=$value; Path=/")
            n += 1
        }
        return n
    }

    fun importCookieJson(src: String, json: String): Int {
        val root = JsonParser.parseString(json)
        val arr = when {
            root.isJsonArray -> root.asJsonArray
            root.isJsonObject && root.asJsonObject.get("cookies")?.isJsonArray == true -> root.asJsonObject.getAsJsonArray("cookies")
            root.isJsonObject -> {
                var n = 0
                root.asJsonObject.entrySet().forEach {
                    val value = it.value.asStringOrNull() ?: return@forEach
                    storeSetCookie("localhost", "${it.key}=$value; Path=/")
                    n += 1
                }
                return n
            }
            else -> throw SourceError("PARSE", "Cookie JSON 格式无法识别")
        }
        var n = 0
        for (item in arr) {
            if (!item.isJsonObject) continue
            val obj = item.asJsonObject
            val name = obj.get("name")?.asStringOrNull()?.trim() ?: continue
            val value = obj.get("value")?.asStringOrNull() ?: ""
            val domain = obj.get("domain")?.asStringOrNull()?.trim()?.lowercase() ?: continue
            val path = obj.get("path")?.asStringOrNull()?.trim().orEmpty().ifBlank { "/" }
            val expires = obj.get("expires")?.asDoubleOrNull()?.toLong()?.let { if (it > 10_000_000_000L) it else it * 1000 }
                ?: obj.get("expirationDate")?.asDoubleOrNull()?.let { (it * 1000).toLong() }
            val secure = obj.get("secure")?.asBooleanOrNull() ?: false
            val httpOnly = obj.get("httpOnly")?.asBooleanOrNull() ?: false
            val key = domain.removePrefix(".")
            val list = cookies.getOrPut(key) { ArrayList() }
            val idx = list.indexOfFirst { it.name == name && it.path == path }
            val entry = CookieEntry(name, value, key, path, expires, secure, httpOnly)
            if (idx >= 0) list[idx] = entry else list.add(entry)
            n += 1
        }
        persist()
        return n
    }

    fun setToken(src: String, value: String) {
        val file = File(dir, "${sanitizeFileName(src, "src")}.json")
        val obj = if (file.exists()) runCatching { JsonParser.parseString(file.readText()).asJsonObject }.getOrElse { JsonObject() } else JsonObject()
        obj.addProperty("token", value.trim())
        obj.addProperty("updatedAt", System.currentTimeMillis())
        safeWriteFile(file, obj.toString())
    }

    fun token(src: String): String? {
        val obj = readSession(src) ?: return null
        return obj.get("token")?.asStringOrNull()?.takeIf { it.isNotBlank() }
    }

    fun hasToken(src: String): Boolean = !token(src).isNullOrBlank()

    fun authHeaderValue(src: String): String {
        val raw = token(src) ?: return ""
        return if (raw.startsWith("Bearer ", true) || raw.contains(' ')) raw else "Bearer $raw"
    }

    fun cookieCount(src: String): Int = cookies.values.sumOf { it.size }

    fun clear(src: String) {
        File(dir, "${sanitizeFileName(src, "src")}.json").delete()
        cookies.clear()
        persist()
    }

    fun snapshot(): Map<String, JsonObject> {
        val out = LinkedHashMap<String, JsonObject>()
        cookies.forEach { (domain, list) ->
            val arr = JsonArray()
            list.forEach { c ->
                arr.add(JsonObject().apply {
                    addProperty("name", c.name)
                    addProperty("value", c.value)
                    addProperty("domain", c.domain)
                    addProperty("path", c.path)
                    c.expiresAt?.let { addProperty("expires", it) }
                    addProperty("secure", c.secure)
                    addProperty("httpOnly", c.httpOnly)
                })
            }
            out[domain] = JsonObject().apply { add("cookies", arr) }
        }
        dir.listFiles { f -> f.extension == "json" }?.forEach { f ->
            val obj = runCatching { JsonParser.parseString(f.readText()).asJsonObject }.getOrNull() ?: return@forEach
            val id = f.nameWithoutExtension
            val merged = out.getOrPut(id) { JsonObject() }
            obj.get("token")?.asStringOrNull()?.let { merged.addProperty("token", it) }
        }
        return out
    }

    fun restore(snapshot: Map<String, JsonObject>) {
        snapshot.forEach { (key, obj) ->
            if (obj.get("token")?.asStringOrNull()?.isNotBlank() == true) setToken(key, obj.get("token").asString)
            if (obj.get("cookies")?.isJsonArray == true) importCookieJson(key, obj.getAsJsonArray("cookies").toString())
        }
    }

    private fun readSession(src: String): JsonObject? {
        val file = File(dir, "${sanitizeFileName(src, "src")}.json")
        if (!file.exists()) return null
        return runCatching { JsonParser.parseString(file.readText()).asJsonObject }.getOrNull()
    }

    private fun parseSetCookie(raw: String, requestHost: String): CookieEntry? {
        val parts = raw.split(';').map { it.trim() }
        if (parts.isEmpty()) return null
        val nv = parts[0]
        val eq = nv.indexOf('=')
        if (eq <= 0) return null
        val name = nv.substring(0, eq).trim()
        val value = nv.substring(eq + 1).trim().removeSurrounding("\"")
        var domain = requestHost.lowercase()
        var path = "/"
        var expiresAt: Long? = null
        var secure = false
        var httpOnly = false
        parts.drop(1).forEach { p ->
            val k = p.substringBefore('=').lowercase()
            val v = p.substringAfter('=', "").trim().removeSurrounding("\"")
            when (k) {
                "domain" -> domain = v.lowercase().removePrefix(".")
                "path" -> path = v.ifBlank { "/" }
                "max-age" -> v.toLongOrNull()?.let { expiresAt = System.currentTimeMillis() + it * 1000 }
                "expires" -> expiresAt = parseHttpDate(v)
                "secure" -> secure = true
                "httponly" -> httpOnly = true
            }
        }
        if (name.isBlank()) return null
        return CookieEntry(name, value, domain.removePrefix("."), path, expiresAt, secure, httpOnly)
    }

    private fun parseHttpDate(raw: String): Long? {
        val formats = listOf(
            "EEE, dd MMM yyyy HH:mm:ss zzz",
            "EEEE, dd-MMM-yy HH:mm:ss zzz",
            "EEE MMM d HH:mm:ss yyyy",
        )
        for (fmt in formats) {
            runCatching {
                val sdf = java.text.SimpleDateFormat(fmt, java.util.Locale.US)
                return sdf.parse(raw)?.time
            }
        }
        return null
    }

    private fun domainMatches(host: String, domain: String): Boolean {
        val h = host.lowercase()
        val d = domain.lowercase().removePrefix(".")
        return h == d || h.endsWith(".$d")
    }

    private fun load(): MutableMap<String, MutableList<CookieEntry>> {
        val map = LinkedHashMap<String, MutableList<CookieEntry>>()
        dir.listFiles { f -> f.name.endsWith(".cookies.json") }?.forEach { f ->
            runCatching {
                val obj = JsonParser.parseString(f.readText()).asJsonObject
                obj.entrySet().forEach { (domain, arr) ->
                    if (!arr.isJsonArray) return@forEach
                    val list = ArrayList<CookieEntry>()
                    arr.asJsonArray.forEach {
                        if (!it.isJsonObject) return@forEach
                        val o = it.asJsonObject
                        val name = o.get("name")?.asStringOrNull() ?: return@forEach
                        val value = o.get("value")?.asStringOrNull() ?: return@forEach
                        val path = o.get("path")?.asStringOrNull().orEmpty().ifBlank { "/" }
                        val expires = o.get("expiresAt")?.asLongOrNull()
                        list.add(CookieEntry(name, value, domain, path, expires, o.get("secure").asBooleanOrFalse(), o.get("httpOnly").asBooleanOrFalse()))
                    }
                    map[domain] = list
                }
            }
        }
        return map
    }

    private fun persist() {
        val root = JsonObject()
        val domains = JsonObject()
        cookies.forEach { (domain, list) ->
            val arr = JsonArray()
            list.forEach { c ->
                arr.add(JsonObject().apply {
                    addProperty("name", c.name)
                    addProperty("value", c.value)
                    addProperty("domain", c.domain)
                    addProperty("path", c.path)
                    c.expiresAt?.let { addProperty("expiresAt", it) }
                    addProperty("secure", c.secure)
                    addProperty("httpOnly", c.httpOnly)
                })
            }
            domains.add(domain, arr)
        }
        root.add("domains", domains)
        safeWriteFile(File(dir, "_cookies.cookies.json"), root.toString())
    }

    private fun com.google.gson.JsonElement?.asBooleanOrFalse(): Boolean = this?.asBooleanOrNull() ?: false
}
