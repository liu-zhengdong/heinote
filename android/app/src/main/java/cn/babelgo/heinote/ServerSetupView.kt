package cn.babelgo.heinote

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.content.ContextCompat
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ExecutorService

/**
 * Clean, restrained native server setup & switcher view (supports manual URL, offline QR scan,
 * live reachability check, and multi-server switching).
 */
internal class ServerSetupView(
    context: Context,
    private val store: ServerStore,
    private val ioExecutor: ExecutorService,
    private val onConnect: (String, String) -> Unit,
    private val onScanQr: () -> Unit,
    private val onDismiss: () -> Unit,
) : ScrollView(context) {
    private val density = resources.displayMetrics.density
    private val inputField: EditText
    private val statusText: TextView
    private val connectBtn: TextView
    private val savedContainer: LinearLayout
    private val savedHeader: TextView
    private val backBtn: TextView
    private var checking = false
    private var pendingQrOrigin: String? = null
    private var pendingQrPath: String? = null

    init {
        isFillViewport = true
        setBackgroundColor(ContextCompat.getColor(context, R.color.heinote_surface))

        val ink = ContextCompat.getColor(context, R.color.heinote_ink)
        val muted = ContextCompat.getColor(context, R.color.heinote_ink_muted)
        val cardBg = ContextCompat.getColor(context, R.color.heinote_card)
        val border = ContextCompat.getColor(context, R.color.heinote_border)
        val accent = ContextCompat.getColor(context, R.color.heinote_accent)

        val outer = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(24), dp(56), dp(24), dp(36))
        }

        val card = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(22), dp(26), dp(22), dp(22))
            background = GradientDrawable().apply {
                setColor(cardBg)
                setStroke(dp(1), border)
                cornerRadius = dp(16).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }

        val headerRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val logo = ImageView(context).apply {
            setImageResource(R.mipmap.ic_launcher)
            layoutParams = LinearLayout.LayoutParams(dp(44), dp(44)).apply { marginEnd = dp(12) }
        }
        val titleCol = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        val title = TextView(context).apply {
            text = context.getString(R.string.setup_title)
            setTextColor(ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 20f)
            typeface = Typeface.DEFAULT_BOLD
        }
        val subtitle = TextView(context).apply {
            text = context.getString(R.string.setup_subtitle)
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        }
        titleCol.addView(title)
        titleCol.addView(subtitle)
        headerRow.addView(logo)
        headerRow.addView(titleCol)
        card.addView(headerRow)

        inputField = EditText(context).apply {
            hint = context.getString(R.string.setup_url_hint)
            setTextColor(ink)
            setHintTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            imeOptions = EditorInfo.IME_ACTION_GO
            isSingleLine = true
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = GradientDrawable().apply {
                setColor(ContextCompat.getColor(context, R.color.heinote_surface))
                setStroke(dp(1), border)
                cornerRadius = dp(10).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(20) }
            setOnEditorActionListener { _, actionId, _ ->
                if (actionId == EditorInfo.IME_ACTION_GO) {
                    submitInput()
                    true
                } else {
                    false
                }
            }
        }
        card.addView(inputField)

        statusText = TextView(context).apply {
            setTextColor(Color.parseColor("#C44536"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
        }
        card.addView(statusText)

        val btnRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(14) }
        }
        connectBtn = TextView(context).apply {
            text = context.getString(R.string.setup_connect)
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14.5f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(12), dp(16), dp(12))
            background = GradientDrawable().apply {
                setColor(accent)
                cornerRadius = dp(10).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(10)
            }
            setOnClickListener { submitInput() }
        }
        val scanBtn = TextView(context).apply {
            text = context.getString(R.string.setup_scan_qr)
            setTextColor(ink)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
            gravity = Gravity.CENTER
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = GradientDrawable().apply {
                setColor(ContextCompat.getColor(context, R.color.heinote_surface))
                setStroke(dp(1), border)
                cornerRadius = dp(10).toFloat()
            }
            setOnClickListener { onScanQr() }
        }
        btnRow.addView(connectBtn)
        btnRow.addView(scanBtn)
        card.addView(btnRow)

        savedHeader = TextView(context).apply {
            text = context.getString(R.string.setup_saved_header)
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(20); bottomMargin = dp(6) }
        }
        card.addView(savedHeader)

        savedContainer = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL }
        card.addView(savedContainer)

        backBtn = TextView(context).apply {
            text = context.getString(R.string.setup_back_current)
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            gravity = Gravity.CENTER
            setPadding(dp(12), dp(12), dp(12), dp(4))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(8) }
            setOnClickListener { onDismiss() }
        }
        card.addView(backBtn)

        val versionLabel = TextView(context).apply {
            text = "HeiNote Android v${BuildConfig.VERSION_NAME}"
            setTextColor(muted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(16) }
        }

        outer.addView(card)
        outer.addView(versionLabel)
        addView(outer)
        refresh(allowDismiss = false)
    }

    fun applyTopInset(topPx: Int) {
        val outer = getChildAt(0) ?: return
        outer.setPadding(dp(24), topPx + dp(28), dp(24), dp(36))
    }

    fun prefillAndConnect(rawUrl: String) {
        val target = UrlGuard.parseConnectTarget(rawUrl)
        if (target != null) {
            pendingQrOrigin = target.origin
            pendingQrPath = target.initialPath
            inputField.setText(target.origin)
        } else {
            pendingQrOrigin = null
            pendingQrPath = null
            inputField.setText(rawUrl)
        }
        submitInput()
    }

    fun refresh(allowDismiss: Boolean) {
        val active = store.activeServer()
        if (inputField.text.isNullOrBlank() && !active.isNullOrBlank()) {
            inputField.setText(active)
        }
        backBtn.visibility = if (allowDismiss && !active.isNullOrBlank()) View.VISIBLE else View.GONE
        statusText.visibility = View.GONE

        val saved = store.savedServers()
        savedContainer.removeAllViews()
        savedHeader.visibility = if (saved.isEmpty()) View.GONE else View.VISIBLE

        val ink = ContextCompat.getColor(context, R.color.heinote_ink)
        val muted = ContextCompat.getColor(context, R.color.heinote_ink_muted)
        val border = ContextCompat.getColor(context, R.color.heinote_border)
        val surface = ContextCompat.getColor(context, R.color.heinote_surface)

        for (url in saved) {
            val row = LinearLayout(context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(12), dp(10), dp(10), dp(10))
                background = GradientDrawable().apply {
                    setColor(surface)
                    setStroke(dp(1), border)
                    cornerRadius = dp(9).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { topMargin = dp(6) }
            }
            val label = TextView(context).apply {
                text = if (url == active) "$url  ·  当前" else url
                setTextColor(ink)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                setOnClickListener {
                    pendingQrOrigin = null
                    pendingQrPath = null
                    store.selectServer(url)
                    onConnect(url, "/")
                }
            }
            val delBtn = TextView(context).apply {
                text = context.getString(R.string.setup_delete)
                setTextColor(muted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setPadding(dp(8), dp(4), dp(4), dp(4))
                setOnClickListener {
                    store.removeServer(url)
                    refresh(allowDismiss)
                }
            }
            row.addView(label)
            row.addView(delBtn)
            savedContainer.addView(row)
        }
    }

    private fun submitInput() {
        if (checking) return
        val normalized = UrlGuard.normalizeServerUrl(inputField.text?.toString())
        if (normalized == null) {
            pendingQrOrigin = null
            pendingQrPath = null
            showStatus("请输入有效的 HTTP/HTTPS 地址，例如 https://notes.example.com 或 192.168.1.10:3000")
            return
        }
        val initialPath = if (normalized == pendingQrOrigin && !pendingQrPath.isNullOrBlank()) {
            pendingQrPath!!
        } else {
            "/"
        }
        pendingQrOrigin = null
        pendingQrPath = null
        checking = true
        connectBtn.text = context.getString(R.string.setup_connecting)
        connectBtn.alpha = 0.7f
        statusText.visibility = View.GONE

        ioExecutor.execute {
            val probeErr = probeServer(normalized)
            post {
                checking = false
                connectBtn.text = context.getString(R.string.setup_connect)
                connectBtn.alpha = 1f
                if (probeErr != null) {
                    showStatus("无法连接到 $normalized：$probeErr")
                } else {
                    store.selectServer(normalized)
                    onConnect(normalized, initialPath)
                }
            }
        }
    }

    private fun probeServer(origin: String): String? {
        for (path in listOf("/api/v1/health", "/manifest.webmanifest", "/")) {
            var conn: HttpURLConnection? = null
            try {
                conn = (URL("$origin$path").openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = 5000
                    readTimeout = 5000
                    instanceFollowRedirects = true
                }
                val code = conn.responseCode
                if (code in 200..399) return null
            } catch (err: Exception) {
                if (path == "/") return err.message ?: "网络不可达"
            } finally {
                conn?.disconnect()
            }
        }
        return "服务返回异常状态"
    }

    private fun showStatus(msg: String) {
        statusText.text = msg
        statusText.visibility = View.VISIBLE
    }

    private fun dp(v: Int): Int = (v * density).toInt()
}
