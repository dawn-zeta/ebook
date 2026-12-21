package com.ebook.android

import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.util.regex.Pattern

val CUSTOM_SOURCE_ID_RE = Pattern.compile("^[a-z0-9][a-z0-9_-]{0,47}$")

class CustomSources(private val dir: File, private val httpClient: HttpClient) {
    init {
        dir.mkdirs()
    }

    fun list(): List<JsonObject> {
        return (dir.listFiles { f -> f.extension == "json" } ?: emptyArray()).mapNotNull { file ->
            runCatching {
                val definition = JsonParser.parseString(file.readText()).asJsonObject
                definitionSummary(definition, file)
            }.getOrNull()
        }.sortedBy { it.str("name") }
    }

    fun get(id: String): JsonObject? {
        val file = fileFor(id) ?: return null
        if (!file.exists()) return null
        return runCatching { JsonParser.parseString(file.readText()).asJsonObject }.getOrNull()
    }

    fun validate(raw: JsonObject): JsonObject {
        val errors = ArrayList<String>()
        val id = raw.str("id").trim()
        if (!CUSTOM_SOURCE_ID_RE.matcher(id).matches()) errors.add("id 只能包含小写字母、数字、连字符和下划线，以字母或数字开头，最长 48 个字符")
        val type = raw.str("type").trim().lowercase()
        if (type !in setOf("rule", "portal")) errors.add("书源 type 只能是 rule 或 portal")
        val name = cleanText(raw.str("name"))
        if (name.isEmpty()) errors.add("缺少书源名称")
        val version = raw.str("version").trim()
        val license = raw.str("license").trim()
        if (license.isNotEmpty() && license !in setOf("public-domain", "open-access", "metadata-only", "external", "copyrighted")) {
            errors.add("license 必须是 public-domain / open-access / metadata-only / external / copyrighted 之一")
        }
        val category = raw.str("category").trim().lowercase()
        if (category.isNotEmpty() && category !in setOf("book", "paper")) errors.add("category 只能是 book 或 paper")

        val domainsEl = raw.get("domains")
        val rawDomains: List<String> = if (domainsEl == null) emptyList() else {
            if (!domainsEl.isJsonArray || domainsEl.asJsonArray.any { !it.isJsonPrimitive || it.asStringOrNull().isNullOrBlank() }) {
                errors.add("domains 必须是非空字符串数组")
                emptyList()
            } else domainsEl.asJsonArray.map { it.asStringOrNull().orEmpty().trim().lowercase() }
        }
        val readDomainsEl = raw.get("readDomains")
        if (readDomainsEl != null) {
            if (!readDomainsEl.isJsonArray) {
                errors.add("readDomains 必须是域名数组")
            } else {
                readDomainsEl.asJsonArray.forEach { item ->
                    val d = item.asStringOrNull()?.trim()?.lowercase().orEmpty()
                    val ok = d == "*" || Regex("^\\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$").matches(d)
                    if (!ok) errors.add("readDomains 包含非法域名：$d")
                }
            }
        }

        val search = raw.get("search")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        val templates = raw.get("templates")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject()
        val url = search.str("url").trim().ifBlank { templates.str("search").trim() }
        var searchHost = ""
        if (url.isBlank()) {
            errors.add("搜索地址模板不能为空")
        } else {
            val filled = url.replace(Regex("\\{\\{[^{}]*\\}\\}"), "x").replace(Regex("\\{[^{}]*\\}"), "x").trim()
            val scheme = filled.substringBefore("://", "").lowercase()
            val host = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://([^/:?#]+)").find(filled)?.groupValues?.get(1)?.lowercase().orEmpty()
            if ((scheme != "http" && scheme != "https") || host.isBlank()) {
                errors.add("搜索地址必须是 http:// 或 https:// 开头的地址（可用 {{keyword}}、{{page}} 占位符）")
            } else {
                searchHost = host
                val allowed = rawDomains.ifEmpty { listOf(searchHost) }
                val wildcard = allowed.any { it == "*" }
                val hostMatches = wildcard || allowed.any { d ->
                    val dd = d.removePrefix("www.")
                    val target = dd.removePrefix(".")
                    searchHost == target || searchHost.endsWith(".$target")
                }
                if (!hostMatches) errors.add("搜索域名必须属于书源白名单：${allowed.joinToString(", ")}")
            }
        }

        val authEl = raw.get("auth")
        if (authEl != null && !authEl.isJsonObject) errors.add("auth 必须是对象")
        val auth = authEl?.takeIf { it.isJsonObject }?.asJsonObject
        if (auth != null) {
            val authType = auth.str("type").trim()
            if (authType.isNotEmpty() && authType !in setOf("none", "cookie", "token", "browser-session")) {
                errors.add("auth.type 必须是 none / cookie / token / browser-session 之一")
            }
        }
        if (type == "portal") {
            if (auth == null) errors.add("门户书源缺少 auth")
            else if (auth.str("type") != "browser-session") errors.add("门户书源 auth.type 必须为 browser-session")
        }
        val timeoutEl = raw.get("timeoutMs")
        if (timeoutEl != null) {
            val t = timeoutEl.asIntOrNull()
            if (t == null || t < 1000 || t > 120000) errors.add("timeoutMs 必须是 1000~120000 之间的数字（毫秒）")
        }
        if (type == "rule") {
            val fields = raw.get("fields")?.takeIf { it.isJsonObject }?.asJsonObject
            if (fields == null) errors.add("规则书源缺少 fields")
            else if (fields.str("title").isBlank()) errors.add("fields.title 不能为空")
        }
        if (errors.isNotEmpty()) throw SourceError("PARSE", errors.distinct().joinToString("；"))

        val allowedDomains = rawDomains.ifEmpty { if (searchHost.isNotBlank()) listOf(searchHost) else emptyList() }
        val out = JsonObject()
        out.addProperty("ok", true)
        out.addProperty("id", id)
        out.addProperty("name", name)
        out.addProperty("version", version.ifBlank { "1.0.0" })
        out.addProperty("type", type)
        out.addProperty("requiresBrowser", type == "portal")
        out.add("domains", stringListJson(allowedDomains))
        return out
    }

    fun save(raw: JsonObject): JsonObject {
        validate(raw)
        val id = raw.str("id")
        val definition = raw.deepCopyAsObject()
        definition.addProperty("custom", true)
        val file = fileFor(id) ?: throw SourceError("PARSE", "非法书源 ID")
        safeWriteFile(file, com.google.gson.GsonBuilder().setPrettyPrinting().serializeNulls().create().toJson(definition))
        return definition
    }

    fun delete(id: String) {
        val file = fileFor(id) ?: throw SourceError("NOT_FOUND", "未知自定义书源")
        if (!file.exists()) throw SourceError("NOT_FOUND", "自定义书源不存在")
        file.delete()
    }

    fun test(id: String, keyword: String, page: Int): JsonObject {
        val definition = get(id) ?: throw SourceError("NOT_FOUND", "自定义书源不存在")
        if (definition.str("type") != "rule") throw SourceError("UNSUPPORTED", "移动端离线版仅支持测试 rule 类型自定义书源")
        val runtime = RuleSource(definition, definition, httpClient)
        val (books, total) = runtime.search(keyword, page)
        val out = JsonObject()
        out.addProperty("ok", true)
        out.addProperty("count", books.size)
        total?.let { out.addProperty("total", it) }
        out.add("books", com.google.gson.JsonArray().apply { books.take(5).forEach { add(it.toJson()) } })
        return out
    }

    private fun requireId(id: String): String {
        if (!CUSTOM_SOURCE_ID_RE.matcher(id).matches()) throw SourceError("PARSE", "自定义书源 ID 只能包含小写字母、数字、下划线和短横线")
        return id
    }

    private fun definitionSummary(definition: JsonObject, file: File): JsonObject = JsonObject().apply {
        addProperty("id", definition.str("id"))
        addProperty("name", definition.str("name"))
        addProperty("version", definition.str("version", "1.0.0"))
        addProperty("type", definition.str("type"))
        addProperty("path", file.absolutePath)
        addProperty("custom", true)
    }

    fun fileFor(id: String): File? {
        requireId(id)
        return File(dir, "$id.json")
    }
}
