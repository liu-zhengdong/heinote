package cn.babelgo.heinote

import android.content.Intent
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import android.webkit.CookieManager
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal object ApkUpdateDownloader {
    const val MANIFEST_PATH = "/api/android/manifest"
    const val DOWNLOAD_PATH = "/api/android/download"
    const val MAX_APK_BYTES = 50L * 1024 * 1024
    const val UPDATE_APK_NAME = "HeiNote-update.apk"
    private const val MAX_MANIFEST_BYTES = 64 * 1024
    private const val MAX_REDIRECTS = 3
    private val SHA256_RE = Regex("^[0-9a-fA-F]{64}$")

    data class Manifest(
        val version: String,
        val sha256: String,
        val size: Long,
    )

    fun trustedEndpoint(activeOrigin: String?, path: String): String {
        if (path != MANIFEST_PATH && path != DOWNLOAD_PATH) {
            throw SecurityException("不允许的更新路径")
        }
        val origin = UrlGuard.normalizeServerUrl(activeOrigin)
            ?: throw SecurityException("当前未连接受信任的服务器")
        return "$origin$path"
    }

    fun openSameOriginConnection(
        initialUrl: String,
        activeOrigin: String,
        cookieProvider: (String) -> String? = { null },
        readTimeoutMs: Int = 60_000,
    ): HttpURLConnection {
        var current = initialUrl
        for (hop in 0..MAX_REDIRECTS) {
            if (!UrlGuard.isSameOrigin(current, activeOrigin)) {
                throw SecurityException("拒绝访问非当前服务器地址")
            }
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = 15_000
                readTimeout = readTimeoutMs
                requestMethod = "GET"
                setRequestProperty("Cache-Control", "no-cache")
                cookieProvider(current)?.takeIf { it.isNotBlank() }?.let { setRequestProperty("Cookie", it) }
            }
            val code = conn.responseCode
            if (code in setOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank() || hop == MAX_REDIRECTS) throw IOException("服务器重定向异常")
                val resolved = runCatching { URI(current).resolve(location).toString() }.getOrNull()
                    ?: throw SecurityException("无效的重定向地址")
                if (!UrlGuard.isSameOrigin(resolved, activeOrigin)) {
                    throw SecurityException("拒绝跳转到非当前服务器地址")
                }
                current = resolved
                continue
            }
            return conn
        }
        throw IOException("重定向次数过多")
    }

    /** API 26-compatible bounded stream reader (avoids InputStream.readNBytes added in API 33). */
    internal fun readBoundedBytes(input: InputStream, maxBytes: Int, failOnOverflow: Boolean): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(4096)
        var total = 0
        while (true) {
            val remaining = maxBytes - total
            val toRead = if (failOnOverflow) minOf(buf.size, remaining + 1) else minOf(buf.size, remaining)
            if (toRead <= 0) break
            val n = input.read(buf, 0, toRead)
            if (n <= 0) break
            total += n
            if (total > maxBytes) {
                if (failOnOverflow) throw IOException("响应体积超过安全上限")
                out.write(buf, 0, n - (total - maxBytes))
                break
            }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }

    private fun jsonStr(raw: String, key: String): String =
        Regex("\"${Regex.escape(key)}\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"").find(raw)
            ?.groupValues?.get(1)
            ?.replace("\\\"", "\"")
            ?.replace("\\\\", "\\")
            ?.replace("\\/", "/")
            .orEmpty()

    private fun readError(conn: HttpURLConnection, fallback: String): String {
        val text = conn.errorStream?.use {
            runCatching { readBoundedBytes(it, 4096, failOnOverflow = false).toString(Charsets.UTF_8) }.getOrDefault("")
        }.orEmpty()
        return jsonStr(text, "error").ifBlank { jsonStr(text, "message") }.ifBlank { fallback }
    }

    fun fetchManifest(
        activeOrigin: String,
        cookieProvider: (String) -> String? = { null },
    ): Manifest {
        val conn = openSameOriginConnection(trustedEndpoint(activeOrigin, MANIFEST_PATH), activeOrigin, cookieProvider, 20_000)
        try {
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                throw IOException(readError(conn, "获取安装包信息失败（HTTP $code）"))
            }
            val raw = conn.inputStream.use { readBoundedBytes(it, MAX_MANIFEST_BYTES, failOnOverflow = true).toString(Charsets.UTF_8) }
            val version = jsonStr(raw, "version").trim()
            val sha = jsonStr(raw, "sha256").trim().lowercase()
            if (version.isEmpty() || !SHA256_RE.matches(sha)) {
                throw IOException("服务端返回的安装包校验信息无效")
            }
            val size = Regex("\"size\"\\s*:\\s*(\\d+)").find(raw)?.groupValues?.get(1)?.toLongOrNull() ?: 0L
            return Manifest(version = version, sha256 = sha, size = size.coerceAtLeast(0L))
        } finally {
            conn.disconnect()
        }
    }

    fun sha256File(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buf = ByteArray(16 * 1024)
        FileInputStream(file).use { input ->
            while (true) {
                val n = input.read(buf)
                if (n <= 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    fun pruneTempFiles(updatesDir: File) {
        updatesDir.listFiles()?.forEach { f ->
            if (f.isFile && f.name.endsWith(".tmp")) runCatching { f.delete() }
        }
    }

    fun downloadAndVerify(
        activeOrigin: String,
        expectedSha256: String,
        updatesDir: File,
        expectedSize: Long = 0L,
        cookieProvider: (String) -> String? = { null },
        isCancelled: () -> Boolean = { false },
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): File {
        val normExpected = expectedSha256.trim().lowercase()
        if (!SHA256_RE.matches(normExpected)) throw IllegalArgumentException("无效的 SHA-256 校验值")
        if (!updatesDir.exists() && !updatesDir.mkdirs()) throw IOException("无法创建更新缓存目录")
        pruneTempFiles(updatesDir)

        val targetFile = File(updatesDir, UPDATE_APK_NAME)
        if (targetFile.isFile && targetFile.length() in 1L..MAX_APK_BYTES) {
            if (runCatching { sha256File(targetFile) }.getOrNull() == normExpected) {
                val sz = targetFile.length()
                onProgress(sz, sz)
                return targetFile
            }
            runCatching { targetFile.delete() }
        }

        val conn = openSameOriginConnection(trustedEndpoint(activeOrigin, DOWNLOAD_PATH), activeOrigin, cookieProvider, 120_000)
        val tmpFile = File(updatesDir, "update-${UUID.randomUUID()}.apk.tmp")
        try {
            val code = conn.responseCode
            if (code != HttpURLConnection.HTTP_OK) throw IOException(readError(conn, "下载安装包失败（HTTP $code）"))
            val contentLength = conn.contentLengthLong
            if (contentLength > MAX_APK_BYTES) throw IOException("安装包体积超过 50 MiB 安全上限")
            val total = if (contentLength > 0L) contentLength else expectedSize
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            var lastEmitAt = 0L
            var lastPct = -1

            conn.inputStream.use { input ->
                FileOutputStream(tmpFile).use { out ->
                    val buf = ByteArray(16 * 1024)
                    while (true) {
                        if (isCancelled()) throw IOException("下载已取消")
                        val n = input.read(buf)
                        if (n <= 0) break
                        downloaded += n
                        if (downloaded > MAX_APK_BYTES) throw IOException("安装包体积超过 50 MiB 安全上限")
                        out.write(buf, 0, n)
                        digest.update(buf, 0, n)

                        val now = System.currentTimeMillis()
                        val pct = if (total > 0L) ((downloaded * 100L) / total).toInt().coerceIn(0, 100) else -1
                        if ((pct >= 0 && (lastPct < 0 || pct - lastPct >= 5 || pct == 100)) || now - lastEmitAt >= 150L) {
                            lastEmitAt = now
                            lastPct = pct
                            onProgress(downloaded, total)
                        }
                    }
                    out.flush()
                }
            }

            if (downloaded <= 0L) throw IOException("下载的安装包为空")
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (actualSha != normExpected) throw IOException("安装包 SHA-256 校验失败，已自动清理")
            if (targetFile.exists()) targetFile.delete()
            if (!tmpFile.renameTo(targetFile)) throw IOException("无法保存已校验的安装包")
            onProgress(downloaded, if (total > 0L) total else downloaded)
            return targetFile
        } catch (err: Exception) {
            runCatching { tmpFile.delete() }
            throw err
        } finally {
            conn.disconnect()
        }
    }
}

internal class AppUpdater(
    private val activity: AppCompatActivity,
    private val host: AndroidBridgeHost,
    private val emitEvent: (String) -> Unit,
    private val onRequestUnknownSources: (Intent) -> Unit,
) {
    private data class PendingInstall(val file: File, val version: String, val sha256: String)

    private val mainHandler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()
    private val inProgress = AtomicBoolean(false)
    private val updatesDir = File(activity.cacheDir, "apk-updates")

    @Volatile private var cancelled = false
    @Volatile private var pendingInstall: PendingInstall? = null
    @Volatile private var lastStateJson: String? = null

    fun cleanupInstalledCacheOnBoot() {
        executor.execute {
            runCatching {
                ApkUpdateDownloader.pruneTempFiles(updatesDir)
                val cached = File(updatesDir, ApkUpdateDownloader.UPDATE_APK_NAME)
                if (!cached.isFile) return@runCatching
                val info = readArchiveInfo(cached)
                if (info == null || info.packageName != activity.packageName || archiveVersionCode(info) <= BuildConfig.VERSION_CODE.toLong()) {
                    cached.delete()
                }
            }
        }
    }

    fun startUpdate() {
        if (!inProgress.compareAndSet(false, true)) {
            lastStateJson?.let(emitEvent)
            return
        }
        val activeOrigin = UrlGuard.normalizeServerUrl(host.currentServerUrl()) ?: run {
            inProgress.set(false)
            emitState("error", error = "当前未连接有效的服务器地址")
            return
        }
        pendingInstall = null
        emitState("checking")

        executor.execute {
            try {
                val cookies: (String) -> String? = { url -> runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull() }
                val manifest = ApkUpdateDownloader.fetchManifest(activeOrigin, cookies)
                emitState("downloading", version = manifest.version, progress = 0)
                val apkFile = ApkUpdateDownloader.downloadAndVerify(
                    activeOrigin = activeOrigin,
                    expectedSha256 = manifest.sha256,
                    updatesDir = updatesDir,
                    expectedSize = manifest.size,
                    cookieProvider = cookies,
                    isCancelled = { cancelled },
                    onProgress = { dl, total ->
                        val pct = if (total > 0L) ((dl * 100L) / total).toInt().coerceIn(0, 100) else null
                        emitState("downloading", version = manifest.version, progress = pct)
                    },
                )
                emitState("verifying", version = manifest.version, progress = 100)
                verifyArchivePackage(apkFile)
                mainHandler.post {
                    if (cancelled || activity.isFinishing || activity.isDestroyed) {
                        inProgress.set(false)
                        return@post
                    }
                    launchInstallOrRequestPermission(apkFile, manifest.version, manifest.sha256)
                }
            } catch (err: Exception) {
                inProgress.set(false)
                if (!cancelled) emitState("error", error = err.message ?: "更新下载失败")
            }
        }
    }

    fun onUnknownSourcesReturned() {
        val pending = pendingInstall ?: return
        if (!activity.packageManager.canRequestPackageInstalls()) {
            pendingInstall = null
            inProgress.set(false)
            emitState("error", version = pending.version, error = "尚未开启「允许安装未知来源应用」，请开启后重试")
            return
        }
        executor.execute {
            try {
                if (!pending.file.isFile || ApkUpdateDownloader.sha256File(pending.file) != pending.sha256) {
                    runCatching { pending.file.delete() }
                    throw IOException("安装包缓存已失效，请重新点击更新")
                }
                verifyArchivePackage(pending.file)
                mainHandler.post {
                    pendingInstall = null
                    launchInstaller(pending.file, pending.version)
                }
            } catch (err: Exception) {
                pendingInstall = null
                inProgress.set(false)
                emitState("error", version = pending.version, error = err.message ?: "无法启动安装器")
            }
        }
    }

    fun shutdown() {
        cancelled = true
        pendingInstall = null
        inProgress.set(false)
        mainHandler.removeCallbacksAndMessages(null)
        executor.shutdownNow()
        ApkUpdateDownloader.pruneTempFiles(updatesDir)
    }

    private fun verifyArchivePackage(apkFile: File) {
        val info = readArchiveInfo(apkFile) ?: run {
            runCatching { apkFile.delete() }
            throw IOException("安装包解析失败，文件可能已损坏")
        }
        if (info.packageName != activity.packageName) {
            runCatching { apkFile.delete() }
            throw SecurityException("安装包应用标识不匹配（${info.packageName}），已拒绝安装")
        }
        if (archiveVersionCode(info) < BuildConfig.VERSION_CODE.toLong()) {
            runCatching { apkFile.delete() }
            throw IOException("安装包版本号低于当前已安装版本，无法降级覆盖")
        }
    }

    private fun readArchiveInfo(apkFile: File): PackageInfo? =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            activity.packageManager.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.PackageInfoFlags.of(0L))
        } else {
            @Suppress("DEPRECATION")
            activity.packageManager.getPackageArchiveInfo(apkFile.absolutePath, 0)
        }

    private fun archiveVersionCode(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode
        else @Suppress("DEPRECATION") info.versionCode.toLong()

    private fun launchInstallOrRequestPermission(apkFile: File, version: String, sha256: String) {
        if (!activity.packageManager.canRequestPackageInstalls()) {
            pendingInstall = PendingInstall(apkFile, version, sha256)
            emitState("permission_required", version = version, progress = 100)
            val intent = Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}"))
            runCatching { onRequestUnknownSources(intent) }.onFailure { err ->
                pendingInstall = null
                inProgress.set(false)
                emitState("error", version = version, error = err.message ?: "无法打开系统安装权限设置")
            }
            return
        }
        launchInstaller(apkFile, version)
    }

    private fun launchInstaller(apkFile: File, version: String) {
        try {
            val uri = FileProvider.getUriForFile(activity, "${BuildConfig.APPLICATION_ID}.fileprovider", apkFile)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(intent)
            inProgress.set(false)
            emitState("installing", version = version, progress = 100)
        } catch (err: Exception) {
            inProgress.set(false)
            emitState("error", version = version, error = err.message ?: "拉起系统安装器失败")
        }
    }

    private fun emitState(stage: String, version: String? = null, progress: Int? = null, error: String? = null) {
        val obj = JSONObject().put("type", "app_update_state").put("stage", stage)
        if (!version.isNullOrBlank()) obj.put("version", version)
        if (progress != null) obj.put("progress", progress)
        if (!error.isNullOrBlank()) obj.put("error", error)
        val json = obj.toString()
        lastStateJson = if (stage == "error" || stage == "installing") null else json
        emitEvent(json)
    }
}
