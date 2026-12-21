package com.ebook.android

import com.google.gson.JsonObject

class PortalSource(
    override val manifest: JsonObject,
    private val httpClient: HttpClient,
    private val browserUnavailable: () -> Boolean,
) : SourceRuntime {
    val id = manifest.str("id")

    override fun search(keyword: String, page: Int): Pair<List<Book>, Int?> {
        if (manifest.bool("webOnly")) throw SourceError("UNSUPPORTED", "该门户仅支持网页端检索")
        if (browserUnavailable()) throw SourceError("UNSUPPORTED", "Android 离线版没有本地 Chromium 浏览器，门户检索已跳过")
        throw SourceError("UNSUPPORTED", "Android 离线版暂不支持门户检索")
    }

    fun onlineRead(url: String): OnlineReadResult {
        if (browserUnavailable()) {
            throw SourceError("UNSUPPORTED", "Android 离线版无法启动浏览器窗口，请在官网完成登录/阅读；静态页面可尝试在线阅读")
        }
        throw SourceError("UNSUPPORTED", "Android 离线版暂不支持门户在线阅读")
    }

    companion object {
        fun manifestFrom(raw: JsonObject): JsonObject {
            val out = raw.deepCopyAsObject()
            out.addProperty("type", "portal")
            out.addProperty("requiresBrowser", true)
            out.addProperty("canBrowserLogin", false)
            out.addProperty("browserReason", "Android 离线版不内置浏览器")
            return out
        }
    }
}
