package cn.babelgo.heinote

import android.content.Context
import org.json.JSONArray
import java.net.URI

/**
 * Pure URL normalization, origin trust boundary, deep-link routing, and multi-server persistence.
 */
object UrlGuard {
    data class ConnectTarget(
        val origin: String,
        val initialPath: String = "/",
    )

    private val IPV4_RE = Regex("""^\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?(?:/.*)?$""")
    private val LOCAL_HOST_RE = Regex("""^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|[^/]+\.local)(?::\d+)?(?:/.*)?$""", RegexOption.IGNORE_CASE)
    private val CONTROL_RE = Regex("""[\u0000-\u001F\u007F]""")
    private val QR_LOGIN_CODE_RE = Regex("""^[A-Za-z0-9_-]{16,128}$""")

    private fun toHttpUri(raw: String?): URI? {
        if (raw.isNullOrBlank() || CONTROL_RE.containsMatchIn(raw)) return null
        val trimmed = raw.trim()
        val withScheme = when {
            trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("https://", ignoreCase = true) -> trimmed
            trimmed.contains("://") -> return null
            IPV4_RE.matches(trimmed) || LOCAL_HOST_RE.matches(trimmed) -> "http://$trimmed"
            else -> "https://$trimmed"
        }
        return runCatching { URI(withScheme) }.getOrNull()
    }

    /**
     * Normalizes a user-typed or QR-scanned HeiNote server URL into `scheme://host[:port]`.
     * Rejects non-HTTP(S) schemes, embedded credentials, and malformed inputs.
     */
    fun normalizeServerUrl(raw: String?): String? {
        val uri = toHttpUri(raw) ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (!uri.rawUserInfo.isNullOrEmpty()) return null
        val host = uri.host?.lowercase()?.takeIf { it.isNotBlank() } ?: return null
        val port = uri.port
        if (port < -1 || port == 0 || port > 65535) return null
        val defaultPort = (scheme == "http" && port == 80) || (scheme == "https" && port == 443)
        val portSuffix = if (port > 0 && !defaultPort) ":$port" else ""
        return "$scheme://$host$portSuffix"
    }

    /**
     * Parses a server connect QR payload into a canonical origin plus an optional
     * allowlisted one-time QR login fragment (`/#qr_login=<code>`).
     * The login code is never persisted by `ServerStore`.
     */
    fun parseConnectTarget(raw: String?): ConnectTarget? {
        val origin = normalizeServerUrl(raw) ?: return null
        val fragment = toHttpUri(raw)?.rawFragment.orEmpty()
        if (fragment.isNotEmpty()) {
            for (part in fragment.split("&")) {
                val eq = part.indexOf('=')
                if (eq <= 0) continue
                if (part.substring(0, eq) == "qr_login") {
                    val code = part.substring(eq + 1)
                    if (QR_LOGIN_CODE_RE.matches(code)) {
                        return ConnectTarget(origin = origin, initialPath = "/#qr_login=$code")
                    }
                }
            }
        }
        return ConnectTarget(origin = origin, initialPath = "/")
    }

    fun originOf(raw: String?): String? = normalizeServerUrl(raw)

    fun isSameOrigin(targetUrl: String?, activeOrigin: String?): Boolean {
        if (targetUrl.isNullOrBlank() || activeOrigin.isNullOrBlank()) return false
        return originOf(targetUrl) == originOf(activeOrigin)
    }

    fun canOpenExternal(scheme: String?, isMainFrame: Boolean, hasGesture: Boolean): Boolean {
        if (!isMainFrame || !hasGesture) return false
        return scheme.equals("http", ignoreCase = true) || scheme.equals("https", ignoreCase = true)
    }

    /**
     * Converts `heinote://` or `web+heinote://` deep links to an in-app relative path.
     */
    fun parseDeepLinkPath(raw: String?): String? {
        if (raw.isNullOrBlank() || CONTROL_RE.containsMatchIn(raw)) return null
        val uri = runCatching { URI(raw.trim()) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "heinote" && scheme != "web+heinote") return null
        val host = uri.host?.lowercase().orEmpty()
        val segments = uri.rawPath.orEmpty().split("/").filter { it.isNotEmpty() }
        val command = host.ifEmpty { segments.firstOrNull()?.lowercase().orEmpty() }
        val rest = if (host.isNotEmpty()) segments else segments.drop(1)
        val query = uri.rawQuery?.takeIf { it.isNotBlank() }

        return when (command) {
            "memos", "memo" -> "/?action=memo"
            "todos", "todo" -> "/?action=todo"
            "new" -> "/?action=new"
            "admin" -> "/admin"
            "page" -> rest.firstOrNull()?.let { "/?page=$it${if (query != null) "&$query" else ""}" }
            "", "open" -> if (query != null) "/?$query" else "/"
            else -> null
        }
    }
}

class ServerStore(context: Context) {
    companion object {
        private const val PREFS_NAME = "heinote_shell_prefs"
        private const val KEY_ACTIVE = "active_server"
        private const val KEY_SAVED = "saved_servers"
        private const val MAX_SAVED = 12
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun activeServer(): String? = UrlGuard.normalizeServerUrl(prefs.getString(KEY_ACTIVE, null))

    fun savedServers(): List<String> {
        val raw = prefs.getString(KEY_SAVED, null) ?: return activeServer()?.let { listOf(it) } ?: emptyList()
        val out = LinkedHashSet<String>()
        runCatching {
            val arr = JSONArray(raw)
            for (i in 0 until arr.length()) {
                UrlGuard.normalizeServerUrl(arr.optString(i))?.let(out::add)
            }
        }
        activeServer()?.let { out.add(it) }
        return out.toList()
    }

    fun selectServer(rawUrl: String): String {
        val norm = UrlGuard.normalizeServerUrl(rawUrl) ?: throw IllegalArgumentException("Invalid server URL")
        val next = LinkedHashSet<String>()
        next.add(norm)
        for (existing in savedServers()) {
            if (next.size >= MAX_SAVED) break
            next.add(existing)
        }
        val arr = JSONArray()
        next.forEach(arr::put)
        prefs.edit()
            .putString(KEY_ACTIVE, norm)
            .putString(KEY_SAVED, arr.toString())
            .apply()
        return norm
    }

    fun removeServer(url: String) {
        val norm = UrlGuard.normalizeServerUrl(url) ?: return
        val remaining = savedServers().filter { it != norm }
        val arr = JSONArray()
        remaining.forEach(arr::put)
        val editor = prefs.edit().putString(KEY_SAVED, arr.toString())
        if (activeServer() == norm) {
            if (remaining.isNotEmpty()) editor.putString(KEY_ACTIVE, remaining.first())
            else editor.remove(KEY_ACTIVE)
        }
        editor.apply()
    }
}
