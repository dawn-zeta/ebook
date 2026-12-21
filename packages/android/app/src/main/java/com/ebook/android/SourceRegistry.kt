package com.ebook.android

import android.content.res.AssetManager
import com.google.gson.GsonBuilder
import com.google.gson.JsonArray
import com.google.gson.JsonElement
import com.google.gson.JsonNull
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.util.Collections
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors

class SourceEntry(
    val id: String,
    val name: String,
    val type: String,
    val version: String,
    val license: String,
    val licenseNote: String,
    val domains: List<String>,
    val readDomains: List<String>,
    val category: String,
    val storage: String,
    val experimental: Boolean,
    val custom: Boolean,
    val requiresBrowser: Boolean,
    val auth: JsonObject,
    val description: String,
    val homepage: String,
    val manifest: JsonObject,
    val runtime: SourceRuntime?,
    var enabled: Boolean = true,
    val file: File? = null,
) {
    val logs: MutableList<String> = Collections.synchronizedList(ArrayList())
    val errors: MutableList<String> = Collections.synchronizedList(ArrayList())
}

class SourceRegistry(
    private val assets: AssetManager,
    private val filesDir: File,
    private val httpClient: HttpClient,
    private val policyStore: PolicyStore,
    private val db: EBookDb,
    private val onlineReader: OnlineReader,
) {
    private val stateFile = File(filesDir, "sources-state.json")
    private val rulesDir = File(filesDir, "rules")
    private val portalsDir = File(filesDir, "portals")
    private val pluginsDir = File(filesDir, "plugins")
    private val customDir = File(filesDir, "custom")
    private val customSources = CustomSources(customDir, httpClient)
    private val sources = LinkedHashMap<String, SourceEntry>()
    private val executor = Executors.newFixedThreadPool(5)
    val downloadLogs: MutableList<String> = Collections.synchronizedList(ArrayList<String>())
    private val stateCache = LinkedHashMap<String, Boolean>()
    private val globalBooks = Collections.synchronizedMap(object : LinkedHashMap<String, Book>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Book>?): Boolean = size > 800
    })

    init {
        rulesDir.mkdirs()
        portalsDir.mkdirs()
        pluginsDir.mkdirs()
        customDir.mkdirs()
        File(filesDir, "backups").mkdirs()
        File(filesDir, "library").mkdirs()
        copyAssetTree("rules", rulesDir, overwrite = false)
        copyAssetTree("portals", portalsDir, overwrite = false)
        copyAssetTree("plugins", pluginsDir, overwrite = false)
        httpClient.onSourceLog { id, msg -> addLog(id, msg, msg.contains("失败") || msg.contains("异常") || msg.contains("限流")) }
        httpClient.onDownloadLog { addDownloadLog(it) }
        load()
    }

    fun close() {
        executor.shutdownNow()
        saveState()
    }

    fun list(): List<JsonObject> = sources.values.map { status(it) }

    fun sourceStatus(sourceId: String): JsonObject? = sources[sourceId]?.let { status(it) }

    fun customList(): List<JsonObject> = customSources.list()

    fun customDefinition(id: String): JsonObject? = customSources.get(id)?.let {
        JsonObject().apply {
            addProperty("id", id)
            addProperty("type", it.str("type"))
            add("definition", it)
        }
    }

    fun validateCustom(definition: JsonObject): JsonObject = try {
        val res = customSources.validate(definition)
        val summary = JsonObject().apply {
            addProperty("id", res.str("id"))
            addProperty("name", res.str("name"))
            addProperty("version", res.str("version", "1.0.0"))
            addProperty("type", res.str("type"))
            add("domains", res.get("domains") ?: JsonArray())
        }
        JsonObject().apply {
            addProperty("valid", true)
            add("errors", JsonArray())
            add("summary", summary)
        }
    } catch (e: Exception) {
        JsonObject().apply {
            addProperty("valid", false)
            add("errors", JsonArray().apply { add(toSourceError(e).message) })
            add("summary", JsonNull.INSTANCE)
        }
    }

    fun testCustom(definition: JsonObject, keyword: String): JsonObject = testSourcePayload(
        JsonObject().apply { add("definition", definition) },
        keyword,
    )

    fun saveCustom(definition: JsonObject, originalId: String?): JsonObject {
        val id = definition.str("id")
        if (originalId != null && originalId != id) {
            if (sources[originalId]?.custom != true) throw SourceError("NOT_FOUND", "原自定义书源不存在")
            customSources.delete(originalId)
            sources.remove(originalId)
            policyStore.migrateSourcePolicy(originalId, id)
            cleanupResidue(originalId)
        }
        if (sources[id]?.custom != true) {
            val existing = sources[id]
            if (existing != null) throw SourceError("FORBIDDEN", "书源 ID 与内置书源冲突")
        }
        val saved = customSources.save(definition)
        registerManifest(saved, custom = true, file = customSources.fileFor(id))
        httpClient.clearCache(id)
        saveState()
        return status(sources.getValue(id))
    }

    fun deleteCustom(id: String) {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "自定义书源不存在")
        if (!entry.custom) throw SourceError("FORBIDDEN", "内置书源不可删除")
        customSources.delete(id)
        sources.remove(id)
        policyStore.clearSourcePolicy(id)
        cleanupResidue(id)
        saveState()
    }

    fun validateSourcePayload(payload: JsonObject): JsonObject {
        val pluginEl = payload.get("plugin")
        if (pluginEl != null && !pluginEl.isJsonNull) {
            if (!pluginEl.isJsonObject) return validationResult(false, listOf("plugin 必须是对象"), null)
            val plugin = pluginEl.asJsonObject
            val v = validatePluginPayload(plugin.get("manifest"), plugin.get("code"))
            if (v.manifest == null || v.errors.isNotEmpty()) {
                return validationResult(false, v.errors.ifEmpty { listOf("插件书源定义无效") }, null)
            }
            val m = v.manifest
            val domains = m.get("domains") ?: JsonArray()
            return validationResult(true, emptyList(), summaryJson(m.str("id"), m.str("name"), "plugin", m.str("version", "1.0.0"), domains))
        }
        val defEl = payload.get("definition")
        if (defEl == null || !defEl.isJsonObject) return validationResult(false, listOf("书源定义必须是 JSON 对象"), null)
        val definition = defEl.asJsonObject
        return try {
            val res = customSources.validate(definition)
            validationResult(
                true,
                emptyList(),
                summaryJson(res.str("id"), res.str("name"), res.str("type"), res.str("version", "1.0.0"), res.get("domains") ?: JsonArray()),
            )
        } catch (e: Exception) {
            validationResult(false, listOf(toSourceError(e).message), null)
        }
    }

    fun testSourcePayload(payload: JsonObject, keyword: String): JsonObject {
        val kw = cleanText(keyword)
        if (kw.isEmpty()) throw SourceError("NOT_CONFIGURED", "请输入测试搜索关键词")
        if (kw.length > 100) throw SourceError("NOT_CONFIGURED", "测试关键词过长")
        val runtime: SourceRuntime
        val pageSizeDefault: Int
        val pluginEl = payload.get("plugin")
        if (pluginEl != null && !pluginEl.isJsonNull) {
            if (!pluginEl.isJsonObject) throw SourceError("NOT_CONFIGURED", "plugin 必须是对象")
            val plugin = pluginEl.asJsonObject
            val v = validatePluginPayload(plugin.get("manifest"), plugin.get("code"))
            if (v.manifest == null || v.errors.isNotEmpty()) {
                throw SourceError("NOT_CONFIGURED", v.errors.joinToString("；").ifBlank { "插件书源定义无效" })
            }
            val m = v.manifest
            runtime = nativePlugin(m.str("id"), m)
                ?: throw SourceError("UNSUPPORTED", "Android 离线版暂不支持该插件书源运行时")
            pageSizeDefault = m.get("rateLimit")?.takeIf { it.isJsonObject }?.asJsonObject?.int("pageSize", 20) ?: 20
        } else {
            val defEl = payload.get("definition")
            if (defEl == null || !defEl.isJsonObject) throw SourceError("NOT_CONFIGURED", "书源定义必须是 JSON 对象")
            val definition = defEl.asJsonObject
            try {
                customSources.validate(definition)
            } catch (e: Exception) {
                throw SourceError("NOT_CONFIGURED", toSourceError(e).message)
            }
            if (definition.str("type").trim().lowercase() != "rule") {
                throw SourceError("UNSUPPORTED", "Android 离线版暂不支持测试门户书源")
            }
            runtime = RuleSource(definition, definition, httpClient)
            pageSizeDefault = definition.get("search")?.takeIf { it.isJsonObject }?.asJsonObject?.int("pageSize", 20) ?: 20
        }
        val started = System.currentTimeMillis()
        val (books, total) = runtime.search(kw, 1)
        val elapsed = System.currentTimeMillis() - started
        return JsonObject().apply {
            addProperty("keyword", kw)
            addProperty("count", books.size)
            total?.let { addProperty("total", it) }
            addProperty("hasMore", books.isNotEmpty() && books.size >= pageSizeDefault)
            addProperty("elapsedMs", elapsed)
            add("books", JsonArray().apply { books.take(8).forEach { add(it.toJson()) } })
        }
    }

    fun saveSource(originalId: String?, payload: JsonObject): JsonObject {
        val pluginEl = payload.get("plugin")
        if (pluginEl != null && !pluginEl.isJsonNull) return savePluginSource(originalId, pluginEl)
        return saveJsonSource(originalId, payload.get("definition"))
    }

    private fun savePluginSource(originalId: String?, pluginEl: JsonElement): JsonObject {
        if (!pluginEl.isJsonObject) throw SourceError("NOT_CONFIGURED", "plugin 必须是对象")
        val plugin = pluginEl.asJsonObject
        val v = validatePluginPayload(plugin.get("manifest"), plugin.get("code"))
        if (v.manifest == null || v.errors.isNotEmpty()) {
            throw SourceError("NOT_CONFIGURED", v.errors.joinToString("；").ifBlank { "插件书源定义无效" })
        }
        val manifest = v.manifest
        val newId = manifest.str("id").trim()
        val old = originalId?.let { sources[it] ?: throw SourceError("NOT_FOUND", "原书源不存在：$it") }
        if (old != null && old.type != "plugin") {
            throw SourceError("UNSUPPORTED", "这是规则/门户书源，请使用 JSON 编辑器修改")
        }
        val conflict = sources[newId]
        if (conflict != null && conflict.id != old?.id) {
            throw SourceError("NOT_CONFIGURED", "书源 ID 已存在：$newId（请更换 id）")
        }
        val oldDir = old?.file
        val targetDir = if (old != null && old.id == newId && oldDir != null && oldDir.isDirectory) oldDir else File(pluginsDir, newId)
        val oldCanonical = oldDir?.canonicalFile
        val targetCanonical = targetDir.canonicalFile
        if ((old == null || oldCanonical != targetCanonical) && targetDir.exists()) {
            throw SourceError("NOT_CONFIGURED", "插件目录已存在：plugins/$newId（请更换 id 或先删除同名目录）")
        }
        if (!targetCanonical.path.startsWith(pluginsDir.canonicalFile.path + File.separator)) {
            throw SourceError("NOT_CONFIGURED", "插件目录无效")
        }
        targetDir.mkdirs()
        val previouslyKnownEntry = oldDir?.let { dir ->
            runCatching {
                val raw = JsonParser.parseString(File(dir, "manifest.json").readText()).asJsonObject
                val e = raw.str("entry").trim().ifBlank { "index.ts" }
                if (Regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$").matches(e) && !e.contains("..")) e else "index.ts"
            }.getOrNull()
        }
        val manifestText = GsonBuilder().setPrettyPrinting().create().toJson(manifest) + "\n"
        safeWriteFile(File(targetDir, "manifest.json"), manifestText)
        val entryFile = File(targetDir, v.entry)
        if (!entryFile.canonicalFile.path.startsWith(targetCanonical.path + File.separator)) {
            throw SourceError("PARSE", "entry 只能是插件目录内的单个文件名")
        }
        val codeText = if (v.code.endsWith("\n")) v.code else v.code + "\n"
        safeWriteFile(entryFile, codeText)
        if (old != null && oldDir != null && oldDir.canonicalFile == targetCanonical) {
            val oldEntry = previouslyKnownEntry ?: "index.ts"
            if (oldEntry != v.entry) {
                val oldFile = File(oldDir, oldEntry)
                if (oldFile.canonicalFile.path.startsWith(targetCanonical.path + File.separator)) oldFile.delete()
            }
        }
        if (old != null && oldDir != null && oldDir.canonicalFile != targetCanonical) {
            deleteFileSafe(oldDir)
        }
        val oldId = old?.id
        if (old != null && old.id != newId) {
            policyStore.migrateSourcePolicy(old.id, newId)
            cleanupResidue(old.id)
        }
        httpClient.clearCache(newId)
        reloadFromDisk()
        val message = when {
            old == null -> "已创建插件书源"
            oldId == newId -> "插件书源已更新"
            else -> "插件书源已保存并重命名：${oldId} → $newId"
        }
        addLog(newId, message)
        val entry = sources[newId] ?: throw SourceError("NOT_CONFIGURED", "插件书源保存后未能加载：$newId")
        return status(entry)
    }

    private fun saveJsonSource(originalId: String?, defEl: JsonElement?): JsonObject {
        if (defEl == null || !defEl.isJsonObject) throw SourceError("NOT_CONFIGURED", "书源定义必须是 JSON 对象")
        val definition = defEl.asJsonObject
        try {
            customSources.validate(definition)
        } catch (e: Exception) {
            throw SourceError("NOT_CONFIGURED", toSourceError(e).message)
        }
        val newId = definition.str("id").trim()
        val type = definition.str("type").trim().lowercase()
        val old = originalId?.let { sources[it] ?: throw SourceError("NOT_FOUND", "原书源不存在：$it") }
        if (old != null && old.type == "plugin") {
            throw SourceError("UNSUPPORTED", "这是插件书源，请使用插件编辑器修改 manifest 与入口代码")
        }
        val conflict = sources[newId]
        if (conflict != null && conflict.id != old?.id) {
            throw SourceError("NOT_CONFIGURED", "书源 ID 已存在：$newId（请更换 id）")
        }
        val targetFile: File = when {
            old != null && old.type == type && old.id == newId && old.file != null -> old.file
            old != null && old.custom -> File(customDir, "$newId.json")
            old != null -> File(if (type == "rule") rulesDir else portalsDir, "$newId.json")
            else -> File(customDir, "$newId.json")
        }
        val oldFile = old?.file
        if ((old == null || oldFile == null || targetFile.canonicalFile != oldFile.canonicalFile) && targetFile.exists()) {
            throw SourceError("NOT_CONFIGURED", "目标书源文件已存在：${relativeStorage(targetFile)}")
        }
        val rootCanonical = filesDir.canonicalFile
        if (!targetFile.canonicalFile.path.startsWith(rootCanonical.path + File.separator)) {
            throw SourceError("NOT_CONFIGURED", "目标书源路径无效")
        }
        targetFile.parentFile?.mkdirs()
        val text = GsonBuilder().setPrettyPrinting().create().toJson(definition) + "\n"
        safeWriteFile(targetFile, text)
        val oldId = old?.id
        if (oldFile != null && oldFile.canonicalFile != targetFile.canonicalFile) deleteFileSafe(oldFile)
        if (old != null && old.id != newId) {
            policyStore.migrateSourcePolicy(old.id, newId)
            cleanupResidue(old.id)
        }
        httpClient.clearCache(newId)
        reloadFromDisk()
        val message = when {
            old == null -> "已创建书源"
            oldId == newId -> "书源已更新"
            else -> "书源已保存并重命名：${oldId} → $newId"
        }
        addLog(newId, message)
        val entry = sources[newId] ?: throw SourceError("NOT_CONFIGURED", "书源保存后未能加载：$newId")
        return status(entry)
    }

    fun removeSource(sourceId: String): JsonObject {
        val entry = sources[sourceId] ?: throw SourceError("NOT_FOUND", "书源不存在：$sourceId")
        val file = entry.file
        if (file != null) deleteFileSafe(file)
        sources.remove(sourceId)
        policyStore.clearSourcePolicy(sourceId)
        cleanupResidue(sourceId)
        saveState()
        return JsonObject().apply {
            addProperty("deleted", true)
            addProperty("id", sourceId)
        }
    }

    fun restoreBuiltinSources(): JsonObject {
        var restored = 0
        val pluginNames = runCatching { assets.list("plugins")?.toList() }.getOrNull().orEmpty()
        for (name in pluginNames) {
            val target = File(pluginsDir, name)
            if (target.exists()) target.deleteRecursively()
            target.mkdirs()
            copyAssetTree("plugins/$name", target, overwrite = true)
            restored++
        }
        val ruleNames = runCatching { assets.list("rules")?.toList() }.getOrNull().orEmpty().filter { it.endsWith(".json") }
        rulesDir.mkdirs()
        for (name in ruleNames) {
            runCatching {
                assets.open("rules/$name").use { input -> File(rulesDir, name).outputStream().use { input.copyTo(it) } }
                restored++
            }
        }
        val portalNames = runCatching { assets.list("portals")?.toList() }.getOrNull().orEmpty().filter { it.endsWith(".json") }
        portalsDir.mkdirs()
        for (name in portalNames) {
            runCatching {
                assets.open("portals/$name").use { input -> File(portalsDir, name).outputStream().use { input.copyTo(it) } }
                restored++
            }
        }
        reloadFromDisk()
        return JsonObject().apply { addProperty("restored", restored) }
    }

    fun getSourceDefinition(sourceId: String): JsonObject {
        val entry = sources[sourceId] ?: throw SourceError("NOT_FOUND", "书源不存在：$sourceId")
        if (entry.type == "plugin") {
            val dir = entry.file
            val manifest = dir?.let { File(it, "manifest.json") }?.takeIf { it.exists() }?.let {
                runCatching { JsonParser.parseString(it.readText()).asJsonObject }.getOrNull()
            } ?: entry.manifest
            val entryName = manifest.str("entry").trim().takeIf {
                it.isNotEmpty() && Regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$").matches(it) && !it.contains("..")
            } ?: "index.ts"
            val code = dir?.let { File(it, entryName) }?.takeIf { it.exists() }?.let { runCatching { it.readText() }.getOrNull() }.orEmpty()
            return JsonObject().apply {
                addProperty("id", entry.id)
                addProperty("type", "plugin")
                add("manifest", manifest)
                addProperty("code", code)
                addProperty("entry", entryName)
            }
        }
        val raw = entry.file?.takeIf { it.exists() }?.let {
            runCatching { JsonParser.parseString(it.readText()).asJsonObject }.getOrNull()
        } ?: entry.manifest
        return JsonObject().apply {
            addProperty("id", entry.id)
            addProperty("type", entry.type)
            add("definition", raw)
        }
    }

    fun setEnabled(id: String, enabled: Boolean) {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        entry.enabled = enabled
        saveState()
        addLog(id, if (enabled) "书源已启用" else "书源已停用")
    }

    fun reload(id: String) {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        val file = entry.file
        val manifest = when (entry.type) {
            "plugin" -> file?.let { File(it, "manifest.json") }?.takeIf { it.exists() }?.let {
                runCatching { JsonParser.parseString(it.readText()).asJsonObject }.getOrNull()
            } ?: entry.manifest
            "portal" -> file?.takeIf { it.exists() }?.let {
                runCatching { PortalSource.manifestFrom(JsonParser.parseString(it.readText()).asJsonObject) }.getOrNull()
            } ?: entry.manifest
            else -> file?.takeIf { it.exists() }?.let {
                runCatching { JsonParser.parseString(it.readText()).asJsonObject }.getOrNull()
            } ?: entry.manifest
        }
        val wasEnabled = entry.enabled
        sources.remove(id)
        registerManifest(manifest, custom = entry.custom, file = file)
        sources[id]?.enabled = wasEnabled
        httpClient.clearCache(id)
        saveState()
        addLog(id, "已重新加载书源")
    }

    fun clearCooldown(id: String) {
        sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        httpClient.clearCooldown(id)
        addLog(id, "冷却已解除")
    }

    fun setSourcePolicy(sourceId: String, policyEl: JsonElement?): JsonObject {
        val entry = sources[sourceId] ?: throw SourceError("NOT_FOUND", "书源不存在：$sourceId")
        policyStore.saveSourcePolicy(sourceId, policyEl)
        httpClient.clearCache(sourceId)
        return status(entry)
    }

    fun clearHttpCache(sourceId: String? = null) {
        httpClient.clearCache(sourceId)
    }

    fun clearSession(id: String): JsonObject {
        sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        httpClient.clearSession(id)
        addLog(id, "已清除本地会话")
        return JsonObject().apply {
            add("session", sessionInfo(id))
            addProperty("message", "已清除本地会话")
        }
    }

    fun importCookie(id: String, cookie: String): JsonObject {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        val host = entry.domains.firstOrNull() ?: java.net.URI(entry.homepage.ifBlank { "https://${entry.domains.firstOrNull() ?: "example.com"}" }).host
        val n = if (cookie.trim().startsWith("[") || cookie.trim().startsWith("{")) httpClient.importCookiesJson(id, cookie) else httpClient.importCookies(id, host.orEmpty(), cookie)
        addLog(id, "导入 $n 个 Cookie")
        return JsonObject().apply {
            addProperty("imported", n)
            add("session", sessionInfo(id))
        }
    }

    fun importToken(id: String, token: String): JsonObject {
        sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        httpClient.setToken(id, token)
        addLog(id, "已保存访问令牌")
        return JsonObject().apply { add("session", sessionInfo(id)) }
    }

    fun verifySession(id: String): JsonObject {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        if (entry.requiresBrowser) throw SourceError("UNSUPPORTED", "Android 离线版无法通过浏览器验证门户会话")
        val url = entry.auth.str("verifyUrl").ifBlank { entry.homepage.ifBlank { "https://${entry.domains.firstOrNull() ?: return unsupportedSession(id, "书源没有可验证地址")}" } }
        return try {
            val res = httpClient.fetch(url, timeoutMs = entry.manifest.int("timeoutMs", 15000), sourceId = id, maxBytes = 1L * 1024 * 1024)
            val lower = res.text().lowercase()
            val contains = entry.auth.str("verifyContains")
            val notContains = entry.auth.str("verifyNotContains")
            val ok = res.status in 200..399 &&
                (contains.isBlank() || lower.contains(contains.lowercase())) &&
                (notContains.isBlank() || !lower.contains(notContains.lowercase()))
            val msg = when {
                res.status == 401 || res.status == 403 -> "需要登录或访问受限（HTTP ${res.status}）"
                ok && (httpClient.cookieCount(id) > 0 || httpClient.hasToken(id)) -> "会话可用"
                ok -> "无需登录"
                else -> "未检测到有效登录态"
            }
            val s = sessionInfo(id).apply {
                addProperty("message", msg)
                addProperty("checkedAt", System.currentTimeMillis())
            }
            addLog(id, "会话校验：$msg")
            JsonObject().apply { add("session", s) }
        } catch (e: Exception) {
            val err = toSourceError(e)
            addLog(id, "会话校验失败：${err.message}", true)
            val s = sessionInfo(id).apply {
                addProperty("loggedIn", false)
                addProperty("message", err.message)
            }
            JsonObject().apply { add("session", s) }
        }
    }

    private fun unsupportedSession(id: String, message: String): JsonObject {
        val s = sessionInfo(id).apply { addProperty("message", message) }
        return JsonObject().apply { add("session", s) }
    }

    fun browserStatus(): JsonObject = BrowserAvailability().toJson().apply {
        addProperty("customPath", "")
        addProperty("note", "移动端不需要本机浏览器")
    }

    fun updateBrowserConfig(body: JsonObject): JsonObject {
        throw SourceError("UNSUPPORTED", "Android 离线版不支持配置本机浏览器路径")
    }

    fun refreshBrowser(): JsonObject = browserStatus()

    fun closeBrowser(): JsonObject = JsonObject().apply {
        addProperty("closed", false)
        addProperty("message", "Android 离线版没有可关闭的登录窗口")
    }

    fun openLogin(id: String): JsonObject {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        if (entry.requiresBrowser || !entry.canBrowserLogin()) {
            throw SourceError("UNSUPPORTED", "Android 离线版不支持内置浏览器登录，请在官网自行登录或使用 Cookie/令牌")
        }
        throw SourceError("UNSUPPORTED", "Android 离线版不支持内置浏览器登录")
    }

    fun completeLogin(id: String): JsonObject {
        throw SourceError("UNSUPPORTED", "Android 离线版无法读取浏览器登录会话，请手动粘贴 Cookie/令牌")
    }

    fun cancelLogin(id: String): JsonObject = JsonObject().apply {
        addProperty("cancelled", false)
        addProperty("message", "Android 离线版没有打开的登录窗口")
    }

    fun openReader(id: String, url: String): JsonObject {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        throw SourceError("UNSUPPORTED", "Android 离线版不打开外部浏览器窗口，请使用应用内在线阅读；可在浏览器中手动访问：${entry.name}")
    }

    fun readOnline(id: String, url: String): JsonObject {
        val entry = sources[id] ?: throw SourceError("NOT_FOUND", "书源不存在")
        val result = onlineReader.readStatic(id, entry.name, url, entry.manifest)
        return JsonObject().apply { add("page", result.toJson()) }
    }

    fun targets(sourceIds: String?): List<SourceEntry> {
        if (sourceIds.isNullOrBlank()) return sources.values.filter { it.enabled }
        val ids = sourceIds.split(',', '，').map { it.trim() }.filter { it.isNotEmpty() }
        return ids.map { sources[it] ?: throw SourceError("NOT_FOUND", "未知书源：$it") }
    }

    fun searchStream(keyword: String, page: Int, sourceIds: String?, emit: (JsonObject) -> Unit) {
        val targets = targets(sourceIds)
        val start = JsonObject().apply {
            addProperty("type", "start")
            addProperty("keyword", keyword)
            addProperty("page", page)
            add("sources", JsonArray().apply { targets.forEach { emitStartChip(it) } })
        }
        emit(start)
        val byId = targets.associateBy { it.id }
        val completion = ExecutorCompletionService<Pair<String, Pair<SourceSearchStatus, List<Book>>>>(executor)
        targets.forEach { entry ->
            completion.submit { entry.id to searchOne(entry, keyword, page) }
        }
        for (i in targets.indices) {
            val future = runCatching { completion.take() }.getOrNull() ?: break
            val pair = runCatching { future.get() }.getOrNull() ?: continue
            val entry = byId[pair.first] ?: continue
            val (status, books) = pair.second
            val event = JsonObject().apply {
                addProperty("type", "source")
                add("status", status.toJson().apply {
                    addProperty("type", entry.type)
                    addProperty("category", entry.category)
                    addProperty("experimental", entry.experimental)
                })
                add("books", JsonArray().apply { books.forEach { add(it.toJson()) } })
            }
            emit(event)
        }
        emit(JsonObject().apply { addProperty("type", "done") })
    }

    private fun JsonArray.emitStartChip(entry: SourceEntry) {
        add(JsonObject().apply {
            addProperty("sourceId", entry.id)
            addProperty("name", entry.name)
            addProperty("type", entry.type)
            addProperty("category", entry.category)
            addProperty("status", "pending")
            addProperty("count", 0)
            addProperty("elapsedMs", 0)
            addProperty("experimental", entry.experimental)
        })
    }

    private fun searchOne(entry: SourceEntry, keyword: String, page: Int): Pair<SourceSearchStatus, List<Book>> {
        val started = System.currentTimeMillis()
        if (!entry.enabled) {
            return SourceSearchStatus(entry.id, entry.name, SearchStatus.SKIPPED, elapsedMs = elapsed(started), message = "书源已禁用", category = entry.category) to emptyList()
        }
        if (entry.requiresBrowser) {
            return SourceSearchStatus(entry.id, entry.name, SearchStatus.SKIPPED, elapsedMs = elapsed(started), message = "Android 离线版没有可用浏览器，门户检索已跳过", category = entry.category) to emptyList()
        }
        val runtime = entry.runtime ?: return SourceSearchStatus(
            entry.id,
            entry.name,
            SearchStatus.ERROR,
            elapsedMs = elapsed(started),
            message = if (entry.type == "plugin") "Android 离线版暂不支持该插件书源运行时" else "书源运行时不可用",
            category = entry.category,
        ) to emptyList()
        return try {
            val (books, total) = runtime.search(keyword, page)
            val status = if (books.isEmpty()) SearchStatus.EMPTY else SearchStatus.OK
            addLog(entry.id, if (books.isEmpty()) "检索完成：0 条" else "检索完成：${books.size} 条")
            SourceSearchStatus(entry.id, entry.name, status, books.size, total, elapsed(started), category = entry.category) to books
        } catch (e: Exception) {
            val err = toSourceError(e)
            addLog(entry.id, "检索失败：${err.message}", true)
            val status = when (err.code) {
                "RATE_LIMITED" -> SearchStatus.COOLDOWN
                "TIMEOUT" -> SearchStatus.TIMEOUT
                "LOGIN_REQUIRED" -> SearchStatus.LOGIN_REQUIRED
                "UNSUPPORTED", "NOT_CONFIGURED" -> SearchStatus.SKIPPED
                else -> SearchStatus.ERROR
            }
            SourceSearchStatus(entry.id, entry.name, status, 0, null, elapsed(started), err.message, err.retryAfterMs, entry.category) to emptyList()
        }
    }

    fun rememberBook(book: Book) {
        globalBooks[book.id] = book
    }

    fun getBook(sourceId: String, bookId: String): Book? {
        sources[sourceId]?.runtime?.getBook(bookId)?.let { return it }
        val cached = globalBooks[bookId]
        if (cached != null && (sourceId.isBlank() || cached.sourceId == sourceId)) return cached
        return sources.values.firstNotNullOfOrNull { it.runtime?.getBook(bookId) }
    }

    fun getBook(bookId: String): Book? {
        globalBooks[bookId]?.let { return it }
        sources.values.forEach { entry -> entry.runtime?.getBook(bookId)?.let { return it } }
        return null
    }

    fun bookSourceId(bookId: String): String? = getBook(bookId)?.sourceId

    fun manifestFor(sourceId: String): JsonObject =
        sources[sourceId]?.manifest ?: throw SourceError("NOT_FOUND", "书源不存在：$sourceId")

    fun supportsDownloadResolver(sourceId: String): Boolean = sources[sourceId]?.runtime?.supportsDownloadResolver == true

    fun downloadUrl(sourceId: String, bookId: String, format: String): String? =
        getBook(sourceId, bookId)?.downloads?.firstOrNull { it.format.equals(format, true) }?.url

    fun bookCover(sourceId: String, bookId: String): String? = getBook(sourceId, bookId)?.cover

    fun sourceName(sourceId: String): String = sources[sourceId]?.name ?: sourceId

    fun addDownloadLog(message: String) {
        synchronized(downloadLogs) {
            downloadLogs.add(0, message)
            while (downloadLogs.size > 80) downloadLogs.removeAt(downloadLogs.size - 1)
        }
    }

    private fun addLog(id: String, message: String, error: Boolean = false) {
        val entry = sources[id] ?: return
        val line = "[${formatTime(System.currentTimeMillis())}] $message"
        synchronized(entry.logs) {
            entry.logs.add(0, line)
            while (entry.logs.size > 50) entry.logs.removeAt(entry.logs.size - 1)
        }
        if (error) synchronized(entry.errors) {
            entry.errors.add(0, line)
            while (entry.errors.size > 20) entry.errors.removeAt(entry.errors.size - 1)
        }
    }

    private fun elapsed(started: Long): Long = System.currentTimeMillis() - started

    private fun status(entry: SourceEntry): JsonObject = JsonObject().apply {
        addProperty("id", entry.id)
        addProperty("name", entry.name)
        addProperty("version", entry.version)
        addProperty("type", entry.type)
        entry.description.takeIf { it.isNotBlank() }?.let { addProperty("description", it) }
        entry.homepage.takeIf { it.isNotBlank() }?.let { addProperty("homepage", it) }
        addProperty("license", entry.license)
        addProperty("licenseNote", entry.licenseNote)
        add("domains", stringListJson(entry.domains))
        add("readDomains", stringListJson(entry.readDomains))
        addProperty("category", entry.category)
        entry.storage.takeIf { it.isNotBlank() }?.let { addProperty("storage", it) }
        addProperty("experimental", entry.experimental)
        addProperty("enabled", entry.enabled)
        addProperty("custom", entry.custom)
        addProperty("requiresBrowser", entry.requiresBrowser)
        add("auth", entry.auth)
        add("policy", JsonObject().apply {
            add("override", policyStore.sourcePolicyOverride(entry.id) ?: JsonObject())
            add("effective", policyStore.effectiveFor(entry.id).toSourcePolicyJson())
            add("manifest", manifestPolicyJson(entry.manifest))
        })
        addProperty("canBrowserLogin", entry.canBrowserLogin())
        addProperty("canImportCookie", true)
        addProperty("canImportToken", true)
        add("session", sessionInfo(entry.id))
        addProperty("loginWindowOpen", false)
        add("activeWindow", JsonNull.INSTANCE)
        val cooldown = httpClient.cooldown(entry.id)
        add("cooldown", JsonObject().apply {
            addProperty("active", cooldown.first)
            cooldown.second?.let { addProperty("until", System.currentTimeMillis() + it) }
            addProperty("reason", if (cooldown.first) "请求频率受限" else "")
        })
        add("logs", JsonArray().apply { synchronized(entry.logs) { entry.logs.forEach { add(it) } } })
        add("errors", JsonArray().apply { synchronized(entry.errors) { entry.errors.forEach { add(it) } } })
    }

    private fun SourceEntry.canBrowserLogin(): Boolean = false

    private fun Policy.toSourcePolicyJson(): JsonObject = JsonObject().apply {
        addProperty("userAgent", userAgent)
        addProperty("defaultRps", defaultRps)
        addProperty("requestTimeoutMs", requestTimeoutMs)
        addProperty("cacheTtlMs", cacheTtlMs)
        addProperty("maxRetries", maxRetries)
        addProperty("proxy", proxy)
    }

    private fun manifestPolicyJson(manifest: JsonObject): JsonObject = JsonObject().apply {
        val rate = manifest.get("rateLimit")?.takeIf { it.isJsonObject }?.asJsonObject
        val rps = rate?.dbl("rps", 0.0) ?: 0.0
        if (rps > 0) addProperty("rps", rps)
        val timeoutMs = manifest.get("timeoutMs")?.takeIf { it.isJsonPrimitive }?.asIntOrNull()
        if (timeoutMs != null && timeoutMs > 0) addProperty("timeoutMs", timeoutMs)
        val proxy = manifest.str("proxy").trim().lowercase()
        if (proxy == "direct" || proxy == "default") addProperty("proxy", proxy)
    }

    private fun sessionInfo(id: String): JsonObject {
        val cookieCount = httpClient.cookieCount(id)
        val hasToken = httpClient.hasToken(id)
        return JsonObject().apply {
            addProperty("hasCookies", cookieCount > 0)
            addProperty("cookieCount", cookieCount)
            addProperty("hasToken", hasToken)
            addProperty("loggedIn", false)
            addProperty("message", if (cookieCount > 0 || hasToken) "已导入本地会话，未自动验证" else "无本地会话")
        }
    }

    fun backupState(): JsonObject {
        val out = JsonObject()
        sources.forEach { (id, entry) ->
            out.add(id, JsonObject().apply { addProperty("enabled", entry.enabled) })
        }
        return out
    }

    fun applyBackupState(obj: JsonObject) {
        obj.entrySet().forEach { (id, value) ->
            if (!value.isJsonObject) return@forEach
            val enabled = value.asJsonObject.bool("enabled", true)
            sources[id]?.enabled = enabled
        }
        saveState()
    }

    fun snapshotSessions(): Map<String, JsonObject> = httpClient.snapshotSessions()

    fun restoreSessions(snapshot: Map<String, JsonObject>) {
        httpClient.restoreSessions(snapshot)
    }

    private fun load() {
        loadState()
        sources.clear()
        pluginsDir.listFiles { f -> f.isDirectory }?.sortedBy { it.name }?.forEach { dir ->
            val manifestFile = File(dir, "manifest.json")
            if (!manifestFile.exists()) return@forEach
            runCatching {
                val raw = JsonParser.parseString(manifestFile.readText()).asJsonObject
                registerManifest(raw, custom = false, file = dir)
            }
        }
        rulesDir.listFiles { f -> f.isFile && f.extension == "json" }?.sortedBy { it.name }?.forEach { file ->
            runCatching { registerManifest(JsonParser.parseString(file.readText()).asJsonObject, custom = false, file = file) }
        }
        portalsDir.listFiles { f -> f.isFile && f.extension == "json" }?.sortedBy { it.name }?.forEach { file ->
            runCatching {
                val raw = JsonParser.parseString(file.readText()).asJsonObject
                registerManifest(PortalSource.manifestFrom(raw), custom = false, file = file)
            }
        }
        customDir.listFiles { f -> f.isFile && f.extension == "json" }?.sortedBy { it.name }?.forEach { file ->
            runCatching { registerManifest(JsonParser.parseString(file.readText()).asJsonObject, custom = true, file = file) }
        }
    }

    private fun reloadFromDisk() {
        val enabledBefore = sources.mapValues { it.value.enabled }
        load()
        sources.forEach { (id, entry) ->
            enabledBefore[id]?.let { entry.enabled = it }
        }
        saveState()
    }

    private fun registerManifest(manifest: JsonObject, custom: Boolean, file: File? = null) {
        val id = manifest.str("id").trim()
        if (id.isBlank()) return
        val type = manifest.str("type", "rule").trim().lowercase().ifBlank { "rule" }
        val domains = manifest.stringList("domains")
        val readDomains = manifest.stringList("readDomains")
        val category = if (manifest.str("category").trim().lowercase() == "paper") "paper" else "book"
        val requiresBrowser = type == "portal" || manifest.bool("requiresBrowser")
        val auth = manifest.get("auth")?.takeIf { it.isJsonObject }?.asJsonObject ?: JsonObject().apply { addProperty("type", "none") }
        val runtime: SourceRuntime? = when (type) {
            "plugin" -> nativePlugin(id, manifest)
            "rule" -> runCatching { RuleSource(manifest, manifest, httpClient) }.getOrNull()
            "portal" -> PortalSource(manifest, httpClient) { true }
            else -> null
        }
        val manifestRps = manifest.get("rateLimit")?.takeIf { it.isJsonObject }?.asJsonObject?.dbl("rps", 0.0) ?: 0.0
        httpClient.setRateLimit(id, if (manifestRps > 0) manifestRps else 0.0)
        val enabled = readStateEnabled(id, true)
        val entry = SourceEntry(
            id = id,
            name = manifest.str("name", id),
            type = type,
            version = manifest.str("version", "1.0.0"),
            license = manifest.str("license", "external"),
            licenseNote = manifest.str("licenseNote"),
            domains = domains,
            readDomains = readDomains,
            category = category,
            storage = relativeStorage(file),
            experimental = manifest.bool("experimental"),
            custom = custom,
            requiresBrowser = requiresBrowser,
            auth = auth,
            description = manifest.str("description"),
            homepage = manifest.str("homepage"),
            manifest = manifest,
            runtime = runtime,
            enabled = enabled,
            file = file,
        )
        sources[id] = entry
        if (type == "plugin" && runtime == null) addLog(id, "Android 离线版暂不支持该插件书源运行时", true)
        if (type == "rule" && runtime == null) addLog(id, "规则书源加载失败，请检查 search/fields 配置", true)
    }

    private fun nativePlugin(id: String, manifest: JsonObject): SourceRuntime? = when (id) {
        "gutendex" -> GutendexSource(manifest, httpClient)
        "standard-ebooks" -> StandardEbooksSource(manifest, httpClient)
        "arxiv" -> ArxivSource(manifest, httpClient)
        "doaj" -> DoajSource(manifest, httpClient)
        "openalex" -> OpenAlexSource(manifest, httpClient)
        "openstax" -> OpenStaxSource(manifest, httpClient)
        "wikisource" -> WikisourceSource(manifest, httpClient)
        else -> null
    }

    private data class PluginValidation(
        val manifest: JsonObject?,
        val code: String,
        val entry: String,
        val errors: List<String>,
    )

    private fun validatePluginPayload(manifestEl: JsonElement?, codeEl: JsonElement?): PluginValidation {
        if (manifestEl == null || !manifestEl.isJsonObject) {
            return PluginValidation(null, "", "index.ts", listOf("manifest.json 必须是 JSON 对象"))
        }
        val r = manifestEl.asJsonObject
        val errors = ArrayList<String>()
        val id = r.str("id").trim()
        val name = cleanText(r.str("name"))
        val version = r.str("version").trim()
        if (id.isBlank()) errors.add("缺少字段 id") else if (!CUSTOM_SOURCE_ID_RE.matcher(id).matches()) {
            errors.add("id 只能包含小写字母、数字、连字符和下划线，以字母或数字开头，最长 48 个字符")
        }
        if (name.isBlank()) errors.add("缺少字段 name")
        if (version.isBlank()) errors.add("缺少字段 version")
        if (r.str("type").trim() != "plugin") errors.add("type 必须为 \"plugin\"")
        val license = r.str("license").trim()
        if (license !in setOf("public-domain", "open-access", "metadata-only", "external", "copyrighted")) {
            errors.add("license 必须是 public-domain / open-access / metadata-only / external / copyrighted 之一")
        }
        val entry = r.str("entry").trim().ifBlank { "index.ts" }
        if (!Regex("^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$").matches(entry) || entry.contains("..")) {
            errors.add("entry 只能是单个文件名（例如 index.ts）")
        }
        val category = r.str("category").trim().lowercase()
        if (category.isNotEmpty() && category != "book" && category != "paper") errors.add("category 只能是 book 或 paper")
        for (key in listOf("domains", "readDomains")) {
            val el = r.get(key)
            if (el != null) {
                if (!el.isJsonArray || el.asJsonArray.any { !it.isJsonPrimitive || it.asStringOrNull().isNullOrBlank() }) {
                    errors.add("$key 必须是字符串数组")
                } else if (key == "readDomains") {
                    el.asJsonArray.forEach { item ->
                        val d = item.asStringOrNull()?.trim()?.lowercase().orEmpty()
                        if (d != "*" && !Regex("^\\.?[a-z0-9]([a-z0-9.-]*[a-z0-9])?$").matches(d)) {
                            errors.add("readDomains 包含非法域名：$d")
                        }
                    }
                }
            }
        }
        val code = when {
            codeEl == null || codeEl.isJsonNull -> {
                errors.add("缺少插件入口代码")
                ""
            }
            !codeEl.isJsonPrimitive -> {
                errors.add("插件入口代码必须是字符串")
                ""
            }
            else -> codeEl.asString
        }
        if (id.isNotBlank() && CUSTOM_SOURCE_ID_RE.matcher(id).matches() && id !in NATIVE_PLUGIN_IDS) {
            errors.add("Android 版本使用原生内置插件运行时，仅支持内置插件（${NATIVE_PLUGIN_IDS.joinToString("、")}）的 manifest 编辑；暂不支持运行自定义 TypeScript 插件代码，请改用规则(rule)或门户(portal)书源")
        }
        return PluginValidation(r, code, entry, errors.distinct())
    }

    private fun validationResult(valid: Boolean, errors: List<String>, summary: JsonObject?): JsonObject =
        JsonObject().apply {
            addProperty("valid", valid)
            add("errors", JsonArray().apply { errors.forEach { add(it) } })
            add("summary", summary ?: JsonNull.INSTANCE)
        }

    private fun summaryJson(id: String, name: String, type: String, version: String, domains: JsonElement): JsonObject =
        JsonObject().apply {
            addProperty("id", id)
            addProperty("name", name)
            addProperty("type", type)
            addProperty("version", version)
            add("domains", domains)
        }

    private fun cleanupResidue(id: String) {
        runCatching { httpClient.clearSession(id) }
        runCatching { httpClient.clearCooldown(id) }
        runCatching { httpClient.clearCache(id) }
        synchronized(globalBooks) {
            globalBooks.entries.removeAll { it.value.sourceId == id }
        }
    }

    private fun deleteFileSafe(file: File) {
        runCatching {
            val root = filesDir.canonicalFile
            val target = file.canonicalFile
            if (!target.path.startsWith(root.path + File.separator)) return
            if (target.isDirectory) target.deleteRecursively() else target.delete()
        }
    }

    private fun relativeStorage(file: File?): String {
        if (file == null) return ""
        return runCatching {
            file.canonicalFile.relativeTo(filesDir.canonicalFile).path.replace('\\', '/')
        }.getOrDefault("")
    }

    private fun loadState() {
        if (!stateFile.exists()) return
        runCatching {
            val obj = JsonParser.parseString(stateFile.readText()).asJsonObject
            stateCache.clear()
            obj.entrySet().forEach { stateCache[it.key] = it.value.asJsonObject?.bool("enabled", true) ?: true }
        }
    }

    private fun readStateEnabled(id: String, fallback: Boolean): Boolean = stateCache[id] ?: fallback

    private fun saveState() {
        val out = JsonObject()
        sources.forEach { (id, entry) ->
            out.add(id, JsonObject().apply { addProperty("enabled", entry.enabled) })
        }
        safeWriteFile(stateFile, GsonBuilder().setPrettyPrinting().create().toJson(out))
    }

    private fun copyAssetTree(assetPath: String, target: File, overwrite: Boolean): Int {
        target.mkdirs()
        val names = runCatching { assets.list(assetPath)?.toList() }.getOrNull() ?: return 0
        var count = 0
        for (name in names) {
            val childAsset = "$assetPath/$name"
            val childNames = runCatching { assets.list(childAsset)?.toList() }.getOrNull().orEmpty()
            val dest = File(target, name)
            if (childNames.isNotEmpty()) {
                if (dest.exists() && !dest.isDirectory) dest.delete()
                count += copyAssetTree(childAsset, dest, overwrite)
            } else {
                if (dest.exists() && !overwrite) continue
                runCatching {
                    dest.parentFile?.mkdirs()
                    assets.open(childAsset).use { input -> dest.outputStream().use { input.copyTo(it) } }
                    count++
                }
            }
        }
        return count
    }

    companion object {
        val NATIVE_PLUGIN_IDS = setOf("gutendex", "standard-ebooks", "arxiv", "doaj", "openalex", "openstax", "wikisource")
    }
}
