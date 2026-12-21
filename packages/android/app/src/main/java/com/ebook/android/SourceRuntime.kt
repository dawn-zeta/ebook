package com.ebook.android

import com.google.gson.JsonObject

interface SourceRuntime {
    val manifest: JsonObject
    val supportsDownloadResolver: Boolean get() = false
    fun search(keyword: String, page: Int): Pair<List<Book>, Int?>
    fun getBook(bookId: String): Book? = null
}

fun JsonObject.str(key: String, fallback: String = ""): String =
    get(key)?.takeIf { it.isJsonPrimitive }?.asStringOrNull() ?: fallback

fun JsonObject.bool(key: String, fallback: Boolean = false): Boolean =
    get(key)?.takeIf { it.isJsonPrimitive }?.asBooleanOrNull() ?: fallback

fun JsonObject.obj(key: String): JsonObject =
    get(key)?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()

fun JsonObject.int(key: String, fallback: Int): Int =
    get(key)?.takeIf { it.isJsonPrimitive }?.asIntOrNull()?.takeIf { it > 0 } ?: fallback

fun JsonObject.dbl(key: String, fallback: Double): Double =
    get(key)?.takeIf { it.isJsonPrimitive }?.asDoubleOrNull()?.takeIf { it > 0 } ?: fallback

fun com.google.gson.JsonElement.asBooleanOrNull(): Boolean? = if (isJsonPrimitive) runCatching { asBoolean }.getOrNull() else null

fun manifestRateLimit(manifest: JsonObject, fallback: Double): Double =
    manifest.get("rateLimit")?.takeIf { it.isJsonObject }?.asJsonObject?.dbl("rps", fallback) ?: fallback

fun JsonObject.stringList(key: String): List<String> =
    get(key)?.takeIf { it.isJsonArray }?.asJsonArray?.mapNotNull { it.asStringOrNull() } ?: emptyList()
