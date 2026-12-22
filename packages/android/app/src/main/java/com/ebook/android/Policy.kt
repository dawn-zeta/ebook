package com.ebook.android

import com.google.gson.GsonBuilder
import com.google.gson.JsonElement
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File

data class Policy(
    var userAgent: String = "EBook/0.1.5-android (local personal reader)",
    var defaultRps: Double = 1.0,
    var requestTimeoutMs: Int = 15000,
    var downloadTimeoutMs: Int = 120000,
    var cacheTtlMs: Long = 10 * 60 * 1000,
    var maxRetries: Int = 2,
    var proxy: String = "",
) {
    fun toJson(): JsonObject = JsonObject().apply {
        addProperty("userAgent", userAgent)
        addProperty("defaultRps", defaultRps)
        addProperty("requestTimeoutMs", requestTimeoutMs)
        addProperty("downloadTimeoutMs", downloadTimeoutMs)
        addProperty("cacheTtlMs", cacheTtlMs)
        addProperty("maxRetries", maxRetries)
        addProperty("proxy", proxy)
    }

    companion object {
        fun fromJson(obj: JsonObject): Policy {
            val p = Policy()
            obj.get("userAgent")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()?.let { p.userAgent = it }
            obj.get("defaultRps")?.takeIf { it.isJsonPrimitive }?.asDoubleOrNull()?.let { p.defaultRps = it }
            obj.get("requestTimeoutMs")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.let { p.requestTimeoutMs = it }
            obj.get("downloadTimeoutMs")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.let { p.downloadTimeoutMs = it }
            obj.get("cacheTtlMs")?.takeIf { it.isJsonPrimitive }?.asLongOrNull()?.let { p.cacheTtlMs = it }
            obj.get("maxRetries")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.let { p.maxRetries = it }
            obj.get("proxy")?.takeIf { it.isJsonPrimitive }?.asStringOrNull()?.let { p.proxy = it }
            p.userAgent = cleanText(p.userAgent).ifBlank { "EBook/0.1.5-android (local personal reader)" }.take(300)
            p.defaultRps = p.defaultRps.coerceIn(0.05, 20.0)
            p.requestTimeoutMs = p.requestTimeoutMs.coerceIn(1000, 120000)
            p.downloadTimeoutMs = p.downloadTimeoutMs.coerceIn(5000, 600000)
            p.cacheTtlMs = p.cacheTtlMs.coerceIn(0, 60L * 60_000)
            p.maxRetries = p.maxRetries.coerceIn(0, 5)
            p.proxy = p.proxy.trim().take(500)
            return p
        }
    }
}

fun JsonElement.asStringOrNull(): String? = if (isJsonPrimitive) asString else null
fun JsonElement.asIntOrNull(): Int? = if (isJsonPrimitive) runCatching { asInt }.getOrNull() else null
fun JsonElement.asLongOrNull(): Long? = if (isJsonPrimitive) runCatching { asLong }.getOrNull() else null
fun JsonElement.asDoubleOrNull(): Double? = if (isJsonPrimitive) runCatching { asDouble }.getOrNull() else null

private val SOURCE_ID_PATTERN = Regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$")
private val PROXY_PATTERN = Regex("^(https?|socks5h?)://[^\\s]+$", RegexOption.IGNORE_CASE)
private const val PROXY_HINT = "代理格式应类似 http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
private const val MAX_CACHE_TTL_MS = 24L * 60 * 60 * 1000

private fun parsePolicyNumber(raw: JsonElement?): Double? {
    if (raw == null || raw.isJsonNull) return null
    if (!raw.isJsonPrimitive) return Double.NaN
    val p = raw.asJsonPrimitive
    if (p.isString) {
        val text = p.asString.trim()
        if (text.isEmpty()) return null
        return text.toDoubleOrNull() ?: Double.NaN
    }
    if (p.isNumber) return runCatching { p.asDouble }.getOrElse { Double.NaN }
    return Double.NaN
}

fun sanitizeSourcePolicy(input: JsonElement?): JsonObject {
    if (input == null || input.isJsonNull) return JsonObject()
    if (!input.isJsonObject) {
        throw SourceError("NOT_CONFIGURED", "书源策略必须是 JSON 对象（传 null 或空对象恢复使用默认策略）")
    }
    val raw = input.asJsonObject
    val out = JsonObject()

    val uaEl = raw.get("userAgent")
    if (uaEl != null && !uaEl.isJsonNull) {
        if (!uaEl.isJsonPrimitive || !uaEl.asJsonPrimitive.isString) {
            throw SourceError("NOT_CONFIGURED", "User-Agent 必须是字符串")
        }
        val ua = uaEl.asString.trim()
        if (ua.isNotEmpty()) out.addProperty("userAgent", ua.take(200))
    }

    val rps = parsePolicyNumber(raw.get("defaultRps"))
    if (rps != null) {
        if (!rps.isFinite() || rps <= 0 || rps > 20) {
            throw SourceError("NOT_CONFIGURED", "书源限速需为大于 0 且不超过 20 的数字")
        }
        out.addProperty("defaultRps", rps)
    }

    val timeoutMs = parsePolicyNumber(raw.get("requestTimeoutMs"))
    if (timeoutMs != null) {
        if (!timeoutMs.isFinite() || timeoutMs < 2000 || timeoutMs > 120000) {
            throw SourceError("NOT_CONFIGURED", "书源请求超时需为 2000–120000 毫秒之间的数字")
        }
        out.addProperty("requestTimeoutMs", kotlin.math.floor(timeoutMs).toLong())
    }

    val cacheTtlMs = parsePolicyNumber(raw.get("cacheTtlMs"))
    if (cacheTtlMs != null) {
        if (!cacheTtlMs.isFinite() || cacheTtlMs < 0 || cacheTtlMs > MAX_CACHE_TTL_MS) {
            throw SourceError("NOT_CONFIGURED", "书源缓存时间需为 0–86400000 毫秒之间的数字")
        }
        out.addProperty("cacheTtlMs", kotlin.math.floor(cacheTtlMs).toLong())
    }

    val maxRetries = parsePolicyNumber(raw.get("maxRetries"))
    if (maxRetries != null) {
        if (!maxRetries.isFinite() || maxRetries % 1.0 != 0.0 || maxRetries < 0 || maxRetries > 5) {
            throw SourceError("NOT_CONFIGURED", "书源最大重试次数需为 0–5 的整数")
        }
        out.addProperty("maxRetries", maxRetries.toInt())
    }

    val proxyEl = raw.get("proxy")
    if (proxyEl != null && !proxyEl.isJsonNull) {
        if (!proxyEl.isJsonPrimitive || !proxyEl.asJsonPrimitive.isString) {
            throw SourceError("NOT_CONFIGURED", "代理必须是字符串")
        }
        val proxy = proxyEl.asString.trim()
        if (proxy.isNotEmpty() && !PROXY_PATTERN.matches(proxy)) {
            throw SourceError("NOT_CONFIGURED", PROXY_HINT)
        }
        out.addProperty("proxy", proxy)
    }
    return out
}

class PolicyStore(private val file: File) {
    private val sourceFile = File(file.parentFile ?: File("."), "source-policies.json")
    private val lock = Any()

    @Volatile var current: Policy = Policy()
        private set

    @Volatile private var sourceOverrides: Map<String, JsonObject> = emptyMap()

    init {
        reload()
    }

    fun reload() {
        if (file.exists()) {
            runCatching {
                val obj = JsonParser.parseString(file.readText()).asJsonObject
                current = Policy.fromJson(obj)
            }
        }
        sourceOverrides = readSourceOverrides()
    }

    private fun readSourceOverrides(): Map<String, JsonObject> {
        val loaded = LinkedHashMap<String, JsonObject>()
        if (!sourceFile.exists()) return loaded
        runCatching {
            val root = JsonParser.parseString(sourceFile.readText()).asJsonObject
            val sources = root.get("sources")?.takeIf { it.isJsonObject }?.asJsonObject ?: return@runCatching
            sources.entrySet().forEach { (id, value) ->
                if (!SOURCE_ID_PATTERN.matches(id)) return@forEach
                runCatching {
                    val clean = sanitizeSourcePolicy(value)
                    if (clean.entrySet().isNotEmpty()) loaded[id] = clean
                }
            }
        }
        return loaded
    }

    fun update(patch: JsonObject): Policy = synchronized(lock) {
        val merged = current.toJson().deepCopyAsObject()
        patch.entrySet().forEach { merged.add(it.key, it.value) }
        val next = Policy.fromJson(merged)
        current = next
        safeWriteFile(file, GsonBuilder().setPrettyPrinting().create().toJson(next.toJson()))
        next
    }

    fun sourcePolicyOverride(sourceId: String): JsonObject? =
        sourceOverrides[sourceId]?.deepCopy()?.asJsonObject

    fun sourcePoliciesSnapshot(): JsonObject {
        val out = JsonObject()
        sourceOverrides.forEach { (id, item) -> out.add(id, item.deepCopy()) }
        return out
    }

    fun sourceOverrideRps(sourceId: String): Double? =
        sourceOverrides[sourceId]?.get("defaultRps")?.asDoubleOrNull()

    fun sourceOverrideTimeoutMs(sourceId: String): Int? =
        sourceOverrides[sourceId]?.get("requestTimeoutMs")?.asIntOrNull()

    fun sourceOverrideUserAgent(sourceId: String): String? =
        sourceOverrides[sourceId]?.get("userAgent")?.asStringOrNull()?.takeIf { it.isNotBlank() }

    fun effectiveFor(sourceId: String?): Policy {
        val base = current
        val override = sourceId?.let { sourceOverrides[it] } ?: return base
        val userAgent = override.get("userAgent")?.asStringOrNull()?.takeIf { it.isNotBlank() } ?: base.userAgent
        val rps = override.get("defaultRps")?.asDoubleOrNull()?.takeIf { it > 0 } ?: base.defaultRps
        val timeout = override.get("requestTimeoutMs")?.asIntOrNull()?.takeIf { it > 0 } ?: base.requestTimeoutMs
        val cache = override.get("cacheTtlMs")?.asLongOrNull()?.takeIf { it >= 0 } ?: base.cacheTtlMs
        val retries = override.get("maxRetries")?.asIntOrNull()?.takeIf { it >= 0 } ?: base.maxRetries
        val proxy = if (override.has("proxy")) (override.get("proxy")?.asStringOrNull() ?: "") else base.proxy
        return base.copy(
            userAgent = userAgent,
            defaultRps = rps,
            requestTimeoutMs = timeout,
            cacheTtlMs = cache,
            maxRetries = retries,
            proxy = proxy,
        )
    }

    fun saveSourcePolicy(sourceId: String, input: JsonElement?): JsonObject? {
        if (!SOURCE_ID_PATTERN.matches(sourceId)) throw SourceError("NOT_CONFIGURED", "书源 ID 不合法")
        val clean = sanitizeSourcePolicy(input)
        synchronized(lock) {
            val next = LinkedHashMap(sourceOverrides)
            if (clean.entrySet().isEmpty()) {
                if (next.remove(sourceId) != null) {
                    sourceOverrides = next
                    persistSourceOverrides()
                }
                return null
            }
            next[sourceId] = clean
            sourceOverrides = next
            persistSourceOverrides()
            return clean.deepCopy().asJsonObject
        }
    }

    fun clearSourcePolicy(sourceId: String): Boolean {
        synchronized(lock) {
            if (!sourceOverrides.containsKey(sourceId)) return false
            val next = LinkedHashMap(sourceOverrides)
            next.remove(sourceId)
            sourceOverrides = next
            persistSourceOverrides()
            return true
        }
    }

    fun migrateSourcePolicy(fromId: String, toId: String) {
        if (fromId == toId) return
        synchronized(lock) {
            val existing = sourceOverrides[fromId] ?: return
            val next = LinkedHashMap(sourceOverrides)
            next[toId] = existing
            next.remove(fromId)
            sourceOverrides = next
            persistSourceOverrides()
        }
    }

    fun replaceSourcePolicies(raw: JsonElement?): Pair<Int, Boolean> {
        if (raw == null || !raw.isJsonObject) return 0 to false
        val next = LinkedHashMap<String, JsonObject>()
        raw.asJsonObject.entrySet().forEach { (id, value) ->
            if (!SOURCE_ID_PATTERN.matches(id)) return@forEach
            runCatching {
                val clean = sanitizeSourcePolicy(value)
                if (clean.entrySet().isNotEmpty()) next[id] = clean
            }
        }
        synchronized(lock) {
            val changed = overridesJson(sourceOverrides) != overridesJson(next)
            if (changed) {
                sourceOverrides = next
                persistSourceOverrides()
            }
            return next.size to changed
        }
    }

    private fun overridesJson(map: Map<String, JsonObject>): JsonObject =
        JsonObject().apply { map.forEach { (id, item) -> add(id, item) } }

    private fun persistSourceOverrides() {
        val root = JsonObject().apply {
            addProperty("version", 1)
            add("sources", overridesJson(sourceOverrides))
        }
        safeWriteFile(sourceFile, GsonBuilder().setPrettyPrinting().create().toJson(root) + "\n")
    }
}

fun JsonObject.deepCopyAsObject(): JsonObject = deepCopy().asJsonObject
