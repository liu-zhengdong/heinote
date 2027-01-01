package cn.babelgo.heinote

import android.content.ContentValues
import android.content.Context
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream
import java.util.UUID

interface AndroidBridgeHost {
    fun currentServerUrl(): String
    fun onSetSystemBars(bgColorHex: String, isDark: Boolean)
    fun onOpenServerSwitcher()
    fun onOpenQrScanner()
    fun onStartAppUpdate()
}

internal class PendingEvents {
    private val entries = ArrayDeque<String>()

    fun add(event: String): String? {
        entries.addLast(event)
        return if (entries.size > 64) entries.removeFirst() else null
    }

    fun drain() = entries.toList().also { entries.clear() }
}

/**
 * Security-scoped native bridge for the HeiNote Android shell.
 * Bound exclusively to the active trusted server origin's top-level document via DOCUMENT_START_SCRIPT.
 */
class AndroidBridge(
    private val context: Context,
    private val host: AndroidBridgeHost,
    private val shareInbox: ShareInbox,
) {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val eventLock = Any()
    private val pendingEvents = PendingEvents()
    private val downloads = DownloadStaging(context.cacheDir)
    private val sessionKey = UUID.randomUUID().toString()

    @Volatile
    private var webView: WebView? = null

    private var scriptHandler: ScriptHandler? = null
    private var jsReady: Boolean = false

    @Volatile
    private var safeInsetTopDp: Int = 0

    @Volatile
    private var safeInsetBottomDp: Int = 0

    fun attachWebView(wv: WebView) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        webView = wv
        wv.addJavascriptInterface(
            object {
                @JavascriptInterface
                fun connect(value: String?): AndroidBridge? = if (value == sessionKey) this@AndroidBridge else null
            },
            "__heinoteConnect",
        )
    }

    fun bindTrustedOrigin(origin: String) {
        val wv = webView ?: return
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) return
        scriptHandler?.remove()
        scriptHandler = WebViewCompat.addDocumentStartJavaScript(
            wv,
            """
            if (window === top && location.origin === ${JSONObject.quote(origin)}) {
              let bridge;
              Object.defineProperty(window, '__heinoteAndroid', {
                get: () => bridge ||= window.__heinoteConnect.connect('$sessionKey')
              });
            }
            """.trimIndent(),
            setOf(origin),
        )
    }

    fun updateSafeInsets(topDp: Int, bottomDp: Int) {
        if (topDp == safeInsetTopDp && bottomDp == safeInsetBottomDp) return
        safeInsetTopDp = topDp
        safeInsetBottomDp = bottomDp
        emitEvent(
            JSONObject()
                .put("type", "insets_changed")
                .put("top", topDp)
                .put("bottom", bottomDp)
                .toString(),
        )
    }

    fun resetPageReady() {
        synchronized(eventLock) { jsReady = false }
    }

    fun emitEvent(eventJson: String) {
        synchronized(eventLock) {
            if (webView == null) return
            if (!jsReady) {
                pendingEvents.add(eventJson)?.let { dropped ->
                    val files = runCatching { JSONObject(dropped).optJSONArray("files") }.getOrNull()
                    if (files != null) {
                        for (i in 0 until files.length()) {
                            files.optJSONObject(i)?.optString("token")?.takeIf { it.isNotBlank() }?.let(shareInbox::release)
                        }
                    }
                }
                return
            }
        }
        val quoted = JSONObject.quote(eventJson)
        mainHandler.post {
            webView?.evaluateJavascript("window.__heinoteAndroidEvent && window.__heinoteAndroidEvent($quoted);", null)
        }
    }

    fun shutdown() {
        scriptHandler?.remove()
        scriptHandler = null
        webView = null
        mainHandler.removeCallbacksAndMessages(null)
        downloads.close()
    }

    @JavascriptInterface
    fun getInfo(): String = JSONObject()
        .put("appVersion", BuildConfig.VERSION_NAME)
        .put("versionCode", BuildConfig.VERSION_CODE)
        .put("shellFingerprint", BuildConfig.SHELL_FINGERPRINT)
        .put("supportsSelfUpdate", true)
        .put("sdkInt", Build.VERSION.SDK_INT)
        .put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        .put("serverUrl", host.currentServerUrl())
        .put("safeInsetTop", safeInsetTopDp)
        .put("safeInsetBottom", safeInsetBottomDp)
        .toString()

    @JavascriptInterface
    fun setSystemBars(bgColorHex: String, isDark: Boolean) {
        mainHandler.post { host.onSetSystemBars(bgColorHex, isDark) }
    }

    @JavascriptInterface
    fun openServerSwitcher() {
        mainHandler.post { host.onOpenServerSwitcher() }
    }

    @JavascriptInterface
    fun openQrScanner() {
        mainHandler.post { host.onOpenQrScanner() }
    }

    @JavascriptInterface
    fun startAppUpdate() {
        mainHandler.post { host.onStartAppUpdate() }
    }

    @JavascriptInterface
    fun drainPendingEvents(): String = synchronized(eventLock) {
        jsReady = true
        pendingEvents.drain().joinToString(",", "[", "]")
    }

    @JavascriptInterface
    fun readSharedFileChunk(token: String, offset: Long, length: Int): String =
        shareInbox.readChunkBase64(token, offset, length) ?: ""

    @JavascriptInterface
    fun releaseSharedFile(token: String) {
        shareInbox.release(token)
    }

    private inline fun saveStep(id: String, step: () -> Unit) {
        try {
            step()
        } catch (err: Exception) {
            emitFileSaveResult(id, false, null, err.message ?: "Download failed")
        }
    }

    @JavascriptInterface
    fun beginFileSave(requestId: String, filename: String, mimeType: String) = saveStep(requestId) {
        downloads.begin(requestId, sanitizeFilename(filename), mimeType)
    }

    @JavascriptInterface
    fun writeFileChunk(requestId: String, base64Chunk: String) = saveStep(requestId) {
        downloads.write(requestId, base64Chunk)
    }

    @JavascriptInterface
    fun finishFileSave(requestId: String) = saveStep(requestId) {
        val path = downloads.finish(requestId, ::persistToDownloads)
        emitFileSaveResult(requestId, true, path, null)
    }

    private fun persistToDownloads(source: File, filename: String, mimeType: String): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = context.contentResolver
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, filename)
                put(MediaStore.Downloads.MIME_TYPE, mimeType)
                put(MediaStore.Downloads.RELATIVE_PATH, "${Environment.DIRECTORY_DOWNLOADS}/HeiNote")
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("Cannot create Downloads entry")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    source.inputStream().use { input -> input.copyTo(out) }
                } ?: throw IllegalStateException("Cannot open Downloads stream")
                values.clear()
                values.put(MediaStore.Downloads.IS_PENDING, 0)
                resolver.update(uri, values, null, null)
                return "Download/HeiNote/${context.queryDisplayName(uri) ?: filename}"
            } catch (err: Exception) {
                runCatching { resolver.delete(uri, null, null) }
                throw err
            }
        }

        @Suppress("DEPRECATION")
        val dir = File(
            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
            "HeiNote",
        ).apply { mkdirs() }
        val target = uniqueFile(dir, filename)
        source.inputStream().use { input ->
            FileOutputStream(target).use { out: OutputStream -> input.copyTo(out) }
        }
        return target.absolutePath
    }

    private fun uniqueFile(dir: File, filename: String): File {
        var candidate = File(dir, filename)
        if (!candidate.exists()) return candidate
        val dot = filename.lastIndexOf('.')
        val stem = if (dot > 0) filename.substring(0, dot) else filename
        val ext = if (dot > 0) filename.substring(dot) else ""
        var n = 1
        while (candidate.exists()) {
            candidate = File(dir, "$stem ($n)$ext")
            n += 1
        }
        return candidate
    }

    private fun sanitizeFilename(raw: String): String =
        raw.replace(Regex("""[/\\:*?"<>|\u0000-\u001F]"""), "_").trim().ifEmpty { "download" }

    private fun emitFileSaveResult(requestId: String, saved: Boolean, path: String?, error: String?) {
        val obj = JSONObject()
            .put("type", "file_save_result")
            .put("requestId", requestId)
            .put("saved", saved)
        if (!path.isNullOrBlank()) obj.put("path", path)
        if (!error.isNullOrBlank()) obj.put("error", error)
        emitEvent(obj.toString())
    }
}
