package com.ebook.android

import java.net.InetAddress
import java.net.URI

object UrlSafety {
    private val hostLabelRe = Regex("^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$")

    fun assertPublicHttpUrl(raw: String, allowedDomains: List<String> = emptyList()): String {
        val uri = try {
            URI(raw)
        } catch (_: Exception) {
            throw SourceError("URL_BLOCKED", "URL 无法解析")
        }
        val scheme = uri.scheme?.lowercase() ?: throw SourceError("URL_BLOCKED", "仅允许 http/https 请求")
        if (scheme != "http" && scheme != "https") throw SourceError("URL_BLOCKED", "仅允许 http/https 请求")
        if (!uri.userInfo.isNullOrBlank()) throw SourceError("URL_BLOCKED", "URL 不允许包含用户名或密码")
        val host = uri.host?.lowercase() ?: throw SourceError("URL_BLOCKED", "URL 缺少主机名")
        if (host == "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
            throw SourceError("URL_BLOCKED", "禁止访问本机或内网地址")
        }
        if (allowedDomains.isNotEmpty() && !domainMatches(host, allowedDomains)) {
            throw SourceError("URL_BLOCKED", "域名不在书源白名单中: $host")
        }
        if (looksLikeIp(host) && isPrivateIpLiteral(host)) throw SourceError("URL_BLOCKED", "禁止访问本机或内网地址")
        if (!looksLikeIp(host)) {
            if (!hostLabelRe.matches(host)) throw SourceError("URL_BLOCKED", "非法主机名")
            val addresses = try {
                InetAddress.getAllByName(host)
            } catch (e: Exception) {
                throw SourceError("NETWORK", "DNS 解析失败: ${e.message}")
            }
            if (addresses.any { isPrivateAddress(it) }) throw SourceError("URL_BLOCKED", "禁止访问本机或内网地址")
        }
        return raw
    }

    fun domainMatches(host: String, domains: List<String>): Boolean {
        val h = host.lowercase()
        return domains.any { d ->
            val raw = d.trim().lowercase()
            if (raw == "*") return@any true
            val dd = raw.removePrefix("www.")
            val target = if (dd.startsWith(".")) dd.removePrefix(".") else dd
            h == target || h.endsWith(".$target") || h == raw.removePrefix("www.")
        }
    }

    fun isReadHostAllowed(host: String, manifest: com.google.gson.JsonObject): Boolean {
        val readDomains = manifest.stringList("readDomains")
        if (readDomains.any { it.trim() == "*" }) return true
        val all = manifest.stringList("domains") + readDomains
        if (all.isEmpty()) return true
        return domainMatches(host, all)
    }

    fun isHttpHostAllowed(host: String, manifest: com.google.gson.JsonObject): Boolean {
        val domains = manifest.stringList("domains")
        if (domains.any { it.trim() == "*" }) return true
        if (domains.isEmpty()) return true
        return domainMatches(host, domains)
    }

    private fun looksLikeIp(host: String): Boolean =
        Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(host) || host.contains(":")

    private fun isPrivateIpLiteral(text: String): Boolean = try {
        isPrivateAddress(InetAddress.getByName(text))
    } catch (_: Exception) {
        false
    }

    fun isPrivateAddress(addr: InetAddress): Boolean =
        addr.isLoopbackAddress || addr.isAnyLocalAddress || addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress || addr.isMulticastAddress
}
