package cn.babelgo.heinote

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.PermissionRequest
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), AndroidBridgeHost {
    companion object {
        const val ACTION_SWITCH_SERVER = "cn.babelgo.heinote.ACTION_SWITCH_SERVER"
    }

    private lateinit var rootContainer: FrameLayout
    private lateinit var webView: WebView
    private lateinit var setupView: ServerSetupView
    private lateinit var errorOverlay: LinearLayout
    private lateinit var errorDetailView: TextView
    private lateinit var serverStore: ServerStore
    private lateinit var shareInbox: ShareInbox
    private lateinit var bridge: AndroidBridge
    private lateinit var appUpdater: AppUpdater

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private var fileUploadCallback: ValueCallback<Array<Uri>>? = null
    private var pendingWebPermRequest: PermissionRequest? = null
    private var pendingPathAfterSetup: String? = null
    private var qrForServerSetup = false
    private var lastBackPressAt = 0L

    private val qrLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val value = if (result.resultCode == RESULT_OK) {
                result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_VALUE)
            } else {
                null
            }
            if (qrForServerSetup) {
                qrForServerSetup = false
                if (!value.isNullOrBlank()) {
                    setupView.prefillAndConnect(value)
                } else {
                    val err = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_ERROR)
                    if (!err.isNullOrBlank()) Toast.makeText(this, err, Toast.LENGTH_SHORT).show()
                }
                return@registerForActivityResult
            }
            val obj = JSONObject().put("type", "qr_result")
            if (!value.isNullOrBlank()) {
                obj.put("value", value)
            } else {
                val err = result.data?.getStringExtra(QrScannerActivity.EXTRA_QR_ERROR)
                if (!err.isNullOrBlank()) obj.put("error", err) else obj.put("cancelled", true)
            }
            bridge.emitEvent(obj.toString())
        }

    private val fileChooserLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            val cb = fileUploadCallback
            fileUploadCallback = null
            if (cb == null) return@registerForActivityResult
            if (result.resultCode != RESULT_OK || result.data == null) {
                cb.onReceiveValue(null)
                return@registerForActivityResult
            }
            val data = result.data!!
            val uris = ArrayList<Uri>()
            data.clipData?.let { clip ->
                for (i in 0 until clip.itemCount) clip.getItemAt(i)?.uri?.let(uris::add)
            }
            if (uris.isEmpty()) data.data?.let(uris::add)
            cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
        }

    private val mediaPermissionLauncher =
        registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { results ->
            val req = pendingWebPermRequest
            pendingWebPermRequest = null
            if (req == null) return@registerForActivityResult
            val granted = ArrayList<String>()
            for (resource in req.resources) {
                when (resource) {
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE ->
                        if (results[Manifest.permission.RECORD_AUDIO] == true) granted.add(resource)
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE ->
                        if (results[Manifest.permission.CAMERA] == true) granted.add(resource)
                }
            }
            if (granted.isNotEmpty()) req.grant(granted.toTypedArray()) else req.deny()
        }

    private val unknownSourcesLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) {
            appUpdater.onUnknownSourcesReturned()
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        configureEdgeToEdge()

        serverStore = ServerStore(applicationContext)
        shareInbox = ShareInbox(applicationContext)
        bridge = AndroidBridge(applicationContext, this, shareInbox)
        appUpdater = AppUpdater(
            activity = this,
            host = this,
            emitEvent = bridge::emitEvent,
            onRequestUnknownSources = { intent -> unknownSourcesLauncher.launch(intent) },
        )
        appUpdater.cleanupInstalledCacheOnBoot()

        rootContainer = FrameLayout(this).apply {
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.heinote_bg))
        }
        webView = createConfiguredWebView()
        setupView = ServerSetupView(
            context = this,
            store = serverStore,
            ioExecutor = ioExecutor,
            onConnect = { origin, initialPath ->
                val targetPath = if (initialPath != "/") initialPath else (pendingPathAfterSetup ?: "/")
                pendingPathAfterSetup = null
                loadServerOrigin(origin, targetPath)
            },
            onScanQr = { qrForServerSetup = true; qrLauncher.launch(Intent(this, QrScannerActivity::class.java)) },
            onDismiss = { hideSetupView() },
        )
        errorOverlay = buildErrorOverlay()

        val matchParent = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        rootContainer.addView(webView, matchParent)
        rootContainer.addView(errorOverlay, matchParent)
        rootContainer.addView(setupView, matchParent)
        setContentView(rootContainer)

        installInsetsHandler()
        installBackDispatcher()

        val active = serverStore.activeServer()
        if (intent?.action == ACTION_SWITCH_SERVER || active == null) {
            showSetupView(allowDismiss = active != null)
            captureIntentForLater(intent)
        } else {
            hideSetupView()
            val initialPath = extractDeepLinkPath(intent) ?: "/"
            loadServerOrigin(active, initialPath)
            handleShareIntent(intent)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (intent.action == ACTION_SWITCH_SERVER) {
            showSetupView(allowDismiss = serverStore.activeServer() != null)
            return
        }
        val active = serverStore.activeServer()
        if (active == null) {
            captureIntentForLater(intent)
            showSetupView(allowDismiss = false)
            return
        }
        hideSetupView()
        val deepPath = extractDeepLinkPath(intent)
        if (deepPath != null) {
            webView.loadUrl("$active$deepPath")
        }
        handleShareIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        webView.resumeTimers()
    }

    override fun onPause() {
        super.onPause()
        CookieManager.getInstance().flush()
        webView.onPause()
    }

    override fun onDestroy() {
        fileUploadCallback?.onReceiveValue(null)
        fileUploadCallback = null
        pendingWebPermRequest?.deny()
        pendingWebPermRequest = null
        ioExecutor.shutdownNow()
        appUpdater.shutdown()
        bridge.shutdown()
        rootContainer.removeView(webView)
        webView.destroy()
        super.onDestroy()
    }

    override fun currentServerUrl(): String = serverStore.activeServer().orEmpty()

    override fun onSetSystemBars(bgColorHex: String, isDark: Boolean) {
        runCatching { Color.parseColor(bgColorHex) }.getOrNull()?.let { color ->
            rootContainer.setBackgroundColor(color)
        }
        val ctrl = WindowInsetsControllerCompat(window, rootContainer)
        ctrl.isAppearanceLightStatusBars = !isDark
        ctrl.isAppearanceLightNavigationBars = !isDark
    }

    override fun onOpenServerSwitcher() {
        showSetupView(allowDismiss = serverStore.activeServer() != null)
    }

    override fun onOpenQrScanner() {
        qrForServerSetup = false
        qrLauncher.launch(Intent(this, QrScannerActivity::class.java))
    }

    override fun onStartAppUpdate() {
        appUpdater.startUpdate()
    }

    private fun configureEdgeToEdge() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        @Suppress("DEPRECATION")
        window.statusBarColor = Color.TRANSPARENT
        @Suppress("DEPRECATION")
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_ALWAYS
                    } else {
                        WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                    }
            }
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            @Suppress("DEPRECATION")
            window.isStatusBarContrastEnforced = false
            window.isNavigationBarContrastEnforced = false
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun createConfiguredWebView(): WebView {
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true)
        CookieManager.getInstance().setAcceptCookie(true)
        return WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            overScrollMode = WebView.OVER_SCROLL_NEVER
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = true
                setSupportMultipleWindows(false)
                mediaPlaybackRequiresUserGesture = false
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                cacheMode = WebSettings.LOAD_DEFAULT
                textZoom = 100
            }
            bridge.attachWebView(this)
            webViewClient = createWebViewClient()
            webChromeClient = createWebChromeClient()
            setDownloadListener(createDownloadListener())
        }
    }

    private fun createWebViewClient(): WebViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val uri = request.url ?: return true
            val urlStr = uri.toString()
            val scheme = uri.scheme?.lowercase()
            if (scheme == "heinote" || scheme == "web+heinote") {
                val active = serverStore.activeServer() ?: return true
                val targetPath = UrlGuard.parseDeepLinkPath(urlStr) ?: return true
                view.loadUrl("$active$targetPath")
                return true
            }
            val active = serverStore.activeServer()
            if (UrlGuard.isSameOrigin(urlStr, active)) return false
            if (!uri.host.isNullOrBlank() &&
                UrlGuard.canOpenExternal(scheme, request.isForMainFrame, request.hasGesture())
            ) {
                runCatching { CustomTabsIntent.Builder().build().launchUrl(this@MainActivity, uri) }
            }
            return true
        }

        override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
            super.onPageStarted(view, url, favicon)
            bridge.resetPageReady()
            errorOverlay.visibility = View.GONE
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            super.onReceivedError(view, request, error)
            if (request.isForMainFrame) {
                errorDetailView.text = "${serverStore.activeServer().orEmpty()}\n${error.description}"
                errorOverlay.visibility = View.VISIBLE
            }
        }
    }

    private fun createWebChromeClient(): WebChromeClient = object : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView?,
            filePathCallback: ValueCallback<Array<Uri>>?,
            fileChooserParams: FileChooserParams?,
        ): Boolean {
            fileUploadCallback?.onReceiveValue(null)
            fileUploadCallback = filePathCallback
            val allowMultiple = fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE
            val acceptTypes = fileChooserParams?.acceptTypes?.filter { it.isNotBlank() }.orEmpty()
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = if (acceptTypes.size == 1) acceptTypes[0] else "*/*"
                if (acceptTypes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, acceptTypes.toTypedArray())
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, allowMultiple)
            }
            return try {
                fileChooserLauncher.launch(Intent.createChooser(intent, null))
                true
            } catch (_: Exception) {
                fileUploadCallback = null
                false
            }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val active = serverStore.activeServer()
            if (!UrlGuard.isSameOrigin(request.origin?.toString(), active)) {
                request.deny()
                return
            }
            val needed = ArrayList<String>()
            val immediate = ArrayList<String>()
            for (res in request.resources) {
                when (res) {
                    PermissionRequest.RESOURCE_AUDIO_CAPTURE -> {
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                            immediate.add(res)
                        } else {
                            needed.add(Manifest.permission.RECORD_AUDIO)
                        }
                    }
                    PermissionRequest.RESOURCE_VIDEO_CAPTURE -> {
                        if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
                            immediate.add(res)
                        } else {
                            needed.add(Manifest.permission.CAMERA)
                        }
                    }
                }
            }
            if (needed.isEmpty()) {
                if (immediate.isNotEmpty()) request.grant(immediate.toTypedArray()) else request.deny()
                return
            }
            pendingWebPermRequest?.deny()
            pendingWebPermRequest = request
            mediaPermissionLauncher.launch(needed.toTypedArray())
        }
    }

    private fun createDownloadListener(): DownloadListener = DownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return@DownloadListener
        if (uri.scheme != "http" && uri.scheme != "https") return@DownloadListener
        val fileName = URLUtil.guessFileName(url, contentDisposition, mimetype)
        runCatching {
            val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(uri).apply {
                setTitle(fileName)
                setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "HeiNote/$fileName")
                CookieManager.getInstance().getCookie(url)?.takeIf { it.isNotBlank() }?.let { addRequestHeader("Cookie", it) }
                if (!userAgent.isNullOrBlank()) addRequestHeader("User-Agent", userAgent)
            }
            dm.enqueue(req)
            Toast.makeText(this, "已开始下载 $fileName", Toast.LENGTH_SHORT).show()
        }
    }

    private fun buildErrorOverlay(): LinearLayout {
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()
        val ink = ContextCompat.getColor(this, R.color.heinote_ink)
        val muted = ContextCompat.getColor(this, R.color.heinote_ink_muted)
        val accent = ContextCompat.getColor(this, R.color.heinote_accent)
        val border = ContextCompat.getColor(this, R.color.heinote_border)

        return LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            visibility = View.GONE
            setBackgroundColor(ContextCompat.getColor(this@MainActivity, R.color.heinote_surface))
            setPadding(dp(28), dp(28), dp(28), dp(28))

            addView(
                TextView(this@MainActivity).apply {
                    text = getString(R.string.error_load_title)
                    setTextColor(ink)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
                    gravity = Gravity.CENTER
                },
            )
            errorDetailView = TextView(this@MainActivity).apply {
                setTextColor(muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(8); bottomMargin = dp(18) }
            }
            addView(errorDetailView)

            val row = LinearLayout(this@MainActivity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
            }
            val retryBtn = TextView(this@MainActivity).apply {
                text = getString(R.string.error_retry)
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setPadding(dp(20), dp(10), dp(20), dp(10))
                background = GradientDrawable().apply { setColor(accent); cornerRadius = dp(10).toFloat() }
                layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT).apply {
                    marginEnd = dp(10)
                }
                setOnClickListener {
                    errorOverlay.visibility = View.GONE
                    webView.reload()
                }
            }
            val switchBtn = TextView(this@MainActivity).apply {
                text = getString(R.string.error_switch_server)
                setTextColor(ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
                setPadding(dp(18), dp(10), dp(18), dp(10))
                background = GradientDrawable().apply {
                    setColor(ContextCompat.getColor(this@MainActivity, R.color.heinote_card))
                    setStroke(dp(1), border)
                    cornerRadius = dp(10).toFloat()
                }
                setOnClickListener { showSetupView(allowDismiss = true) }
            }
            row.addView(retryBtn)
            row.addView(switchBtn)
            addView(row)
        }
    }

    private fun loadServerOrigin(origin: String, path: String) {
        hideSetupView()
        errorOverlay.visibility = View.GONE
        bridge.bindTrustedOrigin(origin)
        val cleanPath = if (path.startsWith("/")) path else "/$path"
        webView.loadUrl("$origin$cleanPath")
    }

    private fun showSetupView(allowDismiss: Boolean) {
        setupView.refresh(allowDismiss)
        setupView.visibility = View.VISIBLE
    }

    private fun hideSetupView() {
        setupView.visibility = View.GONE
    }

    private fun installInsetsHandler() {
        ViewCompat.setOnApplyWindowInsetsListener(rootContainer) { v, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            v.setPadding(0, 0, 0, ime.bottom)
            setupView.applyTopInset(sys.top)
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val topDp = kotlin.math.ceil(sys.top / density).toInt()
            val bottomDp = if (ime.bottom > 0) 0 else kotlin.math.ceil(sys.bottom / density).toInt()
            bridge.updateSafeInsets(topDp, bottomDp)
            // Consume IME insets already applied via rootContainer padding so child WebView
            // does not double-shrink visualViewport and trigger false keyboard-dismiss rebounds.
            if (ime != Insets.NONE) {
                WindowInsetsCompat.Builder(insets)
                    .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                    .build()
            } else {
                insets
            }
        }
    }

    private fun installBackDispatcher() {
        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (setupView.visibility == View.VISIBLE && serverStore.activeServer() != null) {
                        hideSetupView()
                        return
                    }
                    webView.evaluateJavascript(
                        "(function(){return window.__heinoteAndroidBack ? window.__heinoteAndroidBack() : false;})()",
                    ) { result ->
                        if (result == "true") return@evaluateJavascript
                        if (webView.canGoBack()) {
                            webView.goBack()
                            return@evaluateJavascript
                        }
                        val now = System.currentTimeMillis()
                        if (now - lastBackPressAt < 2000L) {
                            finish()
                        } else {
                            lastBackPressAt = now
                            Toast.makeText(this@MainActivity, R.string.press_back_again, Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            },
        )
    }

    private fun extractDeepLinkPath(incoming: Intent?): String? {
        if (incoming?.action != Intent.ACTION_VIEW) return null
        return UrlGuard.parseDeepLinkPath(incoming.dataString)
    }

    private fun captureIntentForLater(incoming: Intent?) {
        extractDeepLinkPath(incoming)?.let { pendingPathAfterSetup = it }
        handleShareIntent(incoming)
    }

    private fun handleShareIntent(incoming: Intent?) {
        val action = incoming?.action ?: return
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return
        val copy = Intent(incoming)
        ioExecutor.execute {
            shareInbox.extractShareEventJson(copy)?.let(bridge::emitEvent)
        }
    }
}
