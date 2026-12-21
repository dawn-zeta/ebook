package com.ebook.android

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class BackupManager(
    private val filesDir: File,
    private val db: EBookDb,
    private val registry: SourceRegistry,
    private val policyStore: PolicyStore,
) {
    private val backupDir = File(filesDir, "backups").apply { mkdirs() }

    fun export(password: String, includeSessions: Boolean): JsonObject {
        if (password.isNotBlank()) throw SourceError("UNSUPPORTED", "Android 离线版第一版仅支持明文备份，密码加密备份暂未开放")
        val payload = buildPayload(includeSessions)
        val name = "ebook-${SimpleDateFormat("yyyyMMdd-HHmmss", Locale.US).format(Date())}.ebookbak"
        val file = File(backupDir, name)
        safeWriteFile(file, com.google.gson.GsonBuilder().setPrettyPrinting().serializeNulls().create().toJson(payload))
        val library = payload.get("library")?.asJsonArray?.size() ?: 0
        val sessions = if (includeSessions) payload.get("sessions")?.asJsonObject?.entrySet()?.size ?: 0 else 0
        return JsonObject().apply {
            addProperty("file", file.absolutePath)
            addProperty("relativeFile", name)
            addProperty("bytes", file.length())
            addProperty("createdAt", java.time.Instant.now().toString())
            addProperty("encrypted", false)
            addProperty("includesSessions", includeSessions)
            addProperty("libraryCount", library)
            addProperty("sessionCount", sessions)
        }
    }

    fun fileByName(name: String): File? {
        val safe = sanitizeFileName(name, "backup")
        val file = File(backupDir, safe)
        return if (file.exists() && file.parentFile == backupDir) file else null
    }

    fun import(raw: String, password: String): JsonObject {
        if (password.isNotBlank()) throw SourceError("UNSUPPORTED", "Android 离线版第一版仅支持导入明文备份")
        val root = JsonParser.parseString(raw).asJsonObject
        if (root.str("app") != "ebook" || root.get("version")?.asIntOrNull() != 1) {
            throw SourceError("PARSE", "备份文件格式不受支持")
        }
        var statesChanged = 0
        var sessionsImported = 0
        var progressUpdated = 0
        var progressSkipped = 0
        var policyChanged = false
        var sourcePoliciesChanged = false

        root.get("policy")?.takeIf { it.isJsonObject }?.asJsonObject?.let { patch ->
            val before = policyStore.current.toJson()
            val next = policyStore.update(patch)
            policyChanged = next.toJson() != before
        }
        root.get("sourcePolicies")?.let { el ->
            if (el.isJsonObject) {
                val (_, changed) = policyStore.replaceSourcePolicies(el)
                sourcePoliciesChanged = changed
            }
        }
        if (policyChanged || sourcePoliciesChanged) registry.clearHttpCache()
        root.get("sources")?.takeIf { it.isJsonObject }?.asJsonObject?.let { sourcesObj ->
            val before = registry.backupState()
            registry.applyBackupState(sourcesObj)
            val after = registry.backupState()
            sourcesObj.entrySet().forEach { (id, _) ->
                if (before.get(id)?.asJsonObject?.bool("enabled") != after.get(id)?.asJsonObject?.bool("enabled")) statesChanged += 1
            }
        }
        root.get("sessions")?.takeIf { it.isJsonObject }?.asJsonObject?.let { sessions ->
            val map = LinkedHashMap<String, JsonObject>()
            sessions.entrySet().forEach { map[it.key] = it.value.asJsonObject }
            registry.restoreSessions(map)
            sessionsImported = map.size
        }
        root.get("library")?.takeIf { it.isJsonArray }?.asJsonArray?.forEach {
            if (!it.isJsonObject) return@forEach
            val item = it.asJsonObject
            val sourceId = item.str("sourceId")
            val bookId = item.str("bookId")
            val progress = item.get("progress")?.takeIf { p -> p.isJsonObject }?.asJsonObject
            val existing = db.findLibraryByBook(sourceId, bookId)
            if (existing == null || progress == null) {
                progressSkipped += 1
            } else {
                db.updateLibrary(existing.id, mapOf("progress" to progress.toString(), "updated_at" to System.currentTimeMillis()))
                progressUpdated += 1
            }
        }
        return JsonObject().apply {
            addProperty("policy", policyChanged)
            addProperty("sourcePolicies", sourcePoliciesChanged)
            addProperty("statesChanged", statesChanged)
            addProperty("sessionsImported", sessionsImported)
            addProperty("progressUpdated", progressUpdated)
            addProperty("progressSkipped", progressSkipped)
            addProperty("exportedAt", root.str("exportedAt"))
        }
    }

    private fun buildPayload(includeSessions: Boolean): JsonObject {
        val library = JsonArray()
        db.listLibrary().forEach { r ->
            library.add(JsonObject().apply {
                addProperty("sourceId", r.sourceId)
                addProperty("bookId", r.bookId)
                addProperty("title", r.title)
                r.progress?.let { add("progress", it) }
            })
        }
        return JsonObject().apply {
            addProperty("app", "ebook")
            addProperty("version", 1)
            addProperty("exportedAt", java.time.Instant.now().toString())
            add("policy", policyStore.current.toJson())
            add("sourcePolicies", policyStore.sourcePoliciesSnapshot())
            add("sources", registry.backupState())
            addProperty("includesSessions", includeSessions)
            if (includeSessions) {
                val sessions = JsonObject()
                registry.snapshotSessions().forEach { (k, v) -> sessions.add(k, v) }
                add("sessions", sessions)
            }
            add("library", library)
        }
    }
}
