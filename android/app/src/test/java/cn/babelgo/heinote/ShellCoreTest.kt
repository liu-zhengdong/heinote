package cn.babelgo.heinote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ShellCoreTest {
    @Test
    fun normalizeServerUrlHandlesCloudAndLanOrigins() {
        assertEquals("https://heinote.shrc.babelgo.cn", UrlGuard.normalizeServerUrl("heinote.shrc.babelgo.cn"))
        assertEquals("https://heinote.shrc.babelgo.cn", UrlGuard.normalizeServerUrl("https://heinote.shrc.babelgo.cn:443/notes"))
        assertEquals("http://192.168.1.10:3000", UrlGuard.normalizeServerUrl("192.168.1.10:3000/"))
        assertEquals("http://localhost:3000", UrlGuard.normalizeServerUrl("localhost:3000"))
        assertEquals("http://nas.local:8080", UrlGuard.normalizeServerUrl("nas.local:8080"))
    }

    @Test
    fun normalizeServerUrlRejectsUnsafeInputs() {
        assertNull(UrlGuard.normalizeServerUrl(""))
        assertNull(UrlGuard.normalizeServerUrl("javascript:alert(1)"))
        assertNull(UrlGuard.normalizeServerUrl("file:///etc/passwd"))
        assertNull(UrlGuard.normalizeServerUrl("https://user:pass@notes.example.com"))
        assertNull(UrlGuard.normalizeServerUrl("https://notes.example.com\nX-Injected: 1"))
    }

    @Test
    fun parseConnectTargetPreservesAllowlistedQrLoginFragmentOnly() {
        val code = "AbCdEf0123456789-_XYZ9876543210a"
        assertEquals(
            UrlGuard.ConnectTarget("https://heinote.shrc.babelgo.cn", "/#qr_login=$code"),
            UrlGuard.parseConnectTarget("https://heinote.shrc.babelgo.cn/#qr_login=$code"),
        )
        assertEquals(
            UrlGuard.ConnectTarget("http://192.168.1.10:3000", "/#qr_login=$code"),
            UrlGuard.parseConnectTarget("http://192.168.1.10:3000/#qr_login=$code"),
        )
        assertEquals(
            UrlGuard.ConnectTarget("https://heinote.shrc.babelgo.cn", "/"),
            UrlGuard.parseConnectTarget("https://heinote.shrc.babelgo.cn"),
        )
        assertEquals(
            UrlGuard.ConnectTarget("https://heinote.shrc.babelgo.cn", "/"),
            UrlGuard.parseConnectTarget("https://heinote.shrc.babelgo.cn/admin#qr_login=short"),
        )
        assertEquals(
            UrlGuard.ConnectTarget("https://heinote.shrc.babelgo.cn", "/"),
            UrlGuard.parseConnectTarget("https://heinote.shrc.babelgo.cn/#qr_login=../evil/path012345"),
        )
        assertNull(UrlGuard.parseConnectTarget("javascript:alert(1)#qr_login=$code"))
    }

    @Test
    fun originBoundaryAndExternalLinkGuardsEnforceIsolation() {
        assertTrue(UrlGuard.isSameOrigin("https://notes.example.com/api/records", "https://notes.example.com"))
        assertFalse(UrlGuard.isSameOrigin("https://evil.example.com/", "https://notes.example.com"))
        assertTrue(UrlGuard.canOpenExternal("https", isMainFrame = true, hasGesture = true))
        assertFalse(UrlGuard.canOpenExternal("https", isMainFrame = false, hasGesture = true))
        assertFalse(UrlGuard.canOpenExternal("javascript", isMainFrame = true, hasGesture = true))
    }

    @Test
    fun deepLinksMapToCanonicalInAppPaths() {
        assertEquals("/?action=memo", UrlGuard.parseDeepLinkPath("heinote://memos"))
        assertEquals("/?action=todo", UrlGuard.parseDeepLinkPath("web+heinote://todos"))
        assertEquals("/?action=new", UrlGuard.parseDeepLinkPath("heinote://new"))
        assertEquals("/?page=abc123", UrlGuard.parseDeepLinkPath("heinote://open?page=abc123"))
        assertEquals("/?page=doc-1", UrlGuard.parseDeepLinkPath("heinote://page/doc-1"))
        assertNull(UrlGuard.parseDeepLinkPath("https://notes.example.com"))
    }

    @Test
    fun downloadStagingEnforcesBoundsAndCleansUpTempFiles() {
        val dir = Files.createTempDirectory("heinote-dl-test").toFile()
        try {
            val staging = DownloadStaging(dir, limit = 16)
            staging.begin("req_1", "note.md", "text/markdown")
            staging.write("req_1", Base64.getEncoder().encodeToString("hello world".toByteArray()))
            var persistedText = ""
            val out = staging.finish("req_1") { file, name, _ ->
                persistedText = file.readText()
                "Download/HeiNote/$name"
            }
            assertEquals("hello world", persistedText)
            assertEquals("Download/HeiNote/note.md", out)
            assertTrue(dir.listFiles().orEmpty().isEmpty())

            staging.begin("req_big", "big.bin", "application/octet-stream")
            val err = runCatching {
                staging.write("req_big", Base64.getEncoder().encodeToString(ByteArray(20)))
            }.exceptionOrNull()
            assertTrue(err is IllegalArgumentException)
            assertTrue(dir.listFiles().orEmpty().isEmpty())
            staging.close()
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun shareInboxSanitizesNamesAndPendingEventsBoundsQueue() {
        assertEquals("a_b_c.png", ShareInbox.sanitizeName("a/b:c.png"))
        assertEquals("shared-file", ShareInbox.sanitizeName("   "))

        val q = PendingEvents()
        var dropped = 0
        for (i in 1..70) {
            if (q.add("ev-$i") != null) dropped++
        }
        assertEquals(6, dropped)
        val drained = q.drain()
        assertEquals(64, drained.size)
        assertEquals("ev-7", drained.first())
        assertEquals("ev-70", drained.last())
    }

    @Test
    fun apkUpdateDownloaderEnforcesSameOriginSha256AndCacheReuse() {
        val payload = ByteArray(40_000) { (it % 251).toByte() }
        val goodSha = MessageDigest.getInstance("SHA-256").digest(payload).joinToString("") { "%02x".format(it) }
        val dlHits = AtomicInteger(0)
        val redirectCrossOrigin = AtomicBoolean(false)
        val server = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        val serverThread = Thread {
            while (!server.isClosed) {
                val sock = runCatching { server.accept() }.getOrNull() ?: break
                sock.use { s ->
                    val reader = BufferedReader(InputStreamReader(s.getInputStream()))
                    val reqLine = reader.readLine().orEmpty()
                    while (true) {
                        val line = reader.readLine()
                        if (line.isNullOrEmpty()) break
                    }
                    val path = reqLine.split(" ").getOrNull(1).orEmpty()
                    val out = s.getOutputStream()
                    when (path) {
                        "/api/android/manifest" -> {
                            val body = """{"version":"0.2.0","tag":"v0.2.0","shellFingerprint":"0123456789abcdef","assetName":"HeiNote-v0.2.0-android.apk","sha256":"$goodSha","size":${payload.size}}""".toByteArray()
                            out.write("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.size}\r\nConnection: close\r\n\r\n".toByteArray())
                            out.write(body)
                        }
                        "/api/android/download" -> {
                            if (redirectCrossOrigin.get()) {
                                out.write("HTTP/1.1 302 Found\r\nLocation: https://evil.example.com/malicious.apk\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                            } else {
                                dlHits.incrementAndGet()
                                out.write("HTTP/1.1 200 OK\r\nContent-Type: application/vnd.android.package-archive\r\nContent-Length: ${payload.size}\r\nConnection: close\r\n\r\n".toByteArray())
                                out.write(payload)
                            }
                        }
                        else -> out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray())
                    }
                    out.flush()
                }
            }
        }.apply { isDaemon = true; start() }
        val origin = "http://127.0.0.1:${server.localPort}"
        val dir = Files.createTempDirectory("heinote-apk-test").toFile()

        try {
            // Reject arbitrary paths & invalid origins
            assertTrue(runCatching { ApkUpdateDownloader.trustedEndpoint(origin, "/evil.apk") }.exceptionOrNull() is SecurityException)
            assertTrue(runCatching { ApkUpdateDownloader.trustedEndpoint("javascript:alert(1)", ApkUpdateDownloader.DOWNLOAD_PATH) }.exceptionOrNull() is SecurityException)

            // API 26-compatible bounded stream reader enforces limits cleanly
            assertEquals("hello", ApkUpdateDownloader.readBoundedBytes(ByteArrayInputStream("hello".toByteArray()), 8, true).toString(Charsets.UTF_8))
            assertEquals("hel", ApkUpdateDownloader.readBoundedBytes(ByteArrayInputStream("hello".toByteArray()), 3, false).toString(Charsets.UTF_8))
            assertTrue(runCatching { ApkUpdateDownloader.readBoundedBytes(ByteArrayInputStream("hello".toByteArray()), 3, true) }.exceptionOrNull() is IOException)

            val manifest = ApkUpdateDownloader.fetchManifest(origin)
            assertEquals("0.2.0", manifest.version)
            assertEquals(goodSha, manifest.sha256)

            var lastDownloaded = 0L
            val apk1 = ApkUpdateDownloader.downloadAndVerify(origin, goodSha, dir, expectedSize = payload.size.toLong()) { dl, _ ->
                lastDownloaded = dl
            }
            assertTrue(apk1.isFile)
            assertEquals(payload.size.toLong(), lastDownloaded)
            assertEquals(1, dlHits.get())
            assertEquals(goodSha, ApkUpdateDownloader.sha256File(apk1))

            // Second call reuses verified cached APK without hitting network again
            val apk2 = ApkUpdateDownloader.downloadAndVerify(origin, goodSha, dir)
            assertEquals(apk1.absolutePath, apk2.absolutePath)
            assertEquals(1, dlHits.get())

            // Mismatched SHA-256 deletes temp file and fails cleanly
            apk1.delete()
            val badSha = "0".repeat(64)
            val badErr = runCatching { ApkUpdateDownloader.downloadAndVerify(origin, badSha, dir) }.exceptionOrNull()
            assertTrue(badErr != null)
            assertTrue(dir.listFiles().orEmpty().none { it.name.endsWith(".tmp") || it.name == ApkUpdateDownloader.UPDATE_APK_NAME })

            // Cross-origin redirect must be rejected with SecurityException
            redirectCrossOrigin.set(true)
            val redirErr = runCatching { ApkUpdateDownloader.downloadAndVerify(origin, goodSha, dir) }.exceptionOrNull()
            assertTrue(redirErr is SecurityException)
        } finally {
            runCatching { server.close() }
            serverThread.join(2000)
            dir.deleteRecursively()
        }
    }
}
