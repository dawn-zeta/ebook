package com.ebook.android

class SourceError(
    val code: String,
    override val message: String,
    val status: Int? = null,
    val retryAfterMs: Long? = null,
) : RuntimeException(message)

fun toSourceError(err: Throwable): SourceError {
    if (err is SourceError) return err
    val name = err.javaClass.simpleName
    if (name == "SocketTimeoutException" || name == "InterruptedIOException") {
        return SourceError("TIMEOUT", "请求超时")
    }
    return SourceError("NETWORK", err.message ?: "网络错误")
}

fun errorHttpStatus(code: String): Int = when (code) {
    "NOT_FOUND" -> 404
    "FORBIDDEN", "URL_BLOCKED" -> 403
    "LOGIN_REQUIRED" -> 401
    "RATE_LIMITED" -> 429
    "TIMEOUT" -> 504
    "PARSE" -> 422
    "UNSUPPORTED", "NOT_CONFIGURED" -> 400
    "NETWORK", "HTTP", "PLUGIN_ERROR" -> 502
    else -> 500
}
