package com.ebook.android

import com.google.gson.JsonElement
import com.google.gson.JsonObject
import java.io.File

data class Policy(
    var userAgent: String = "EBook/0.1.3-android (local personal reader)",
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
            p.userAgent = cleanText(p.userAgent).ifBlank { "EBook/0.1.3-android (local personal reader)" }.take(300)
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

class PolicyStore(private val file: File) {
    @Volatile var current: Policy = Policy()
        private set

    init {
        reload()
    }

    fun reload() {
        if (!file.exists()) return
        runCatching {
            val obj = com.google.gson.JsonParser.parseString(file.readText()).asJsonObject
            current = Policy.fromJson(obj)
        }
    }

    fun update(patch: JsonObject): Policy {
        val merged = current.toJson().deepCopyAsObject()
        patch.entrySet().forEach { merged.add(it.key, it.value) }
        val next = Policy.fromJson(merged)
        current = next
        safeWriteFile(file, com.google.gson.GsonBuilder().setPrettyPrinting().create().toJson(next.toJson()))
        return next
    }
}

fun JsonObject.deepCopyAsObject(): JsonObject = deepCopy().asJsonObject
