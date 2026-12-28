package cn.babelgo.heinote

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.Base64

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
}
