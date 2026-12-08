package io.github.chatter.shell

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.Shader
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.*
import android.webkit.*
import android.widget.*
import org.json.JSONObject
import java.io.ByteArrayInputStream

@Suppress("DEPRECATION")
class MainActivity : Activity(), ChatterBridge.Host {
    companion object {
        private const val PREFS_NAME = "chatter_shell_prefs"
        private const val KEY_AUTO_BLUR = "auto_privacy_blur"
        private const val NOTIF_PERM_REQ = 203
        const val CHANNEL_MESSAGES = "chatter_messages"
        const val EXTRA_TEST_URL = "chatter_test_url"
        const val EXTRA_OPEN_CONV = "chatter_open_conv"
        const val EXTRA_OPEN_ACCOUNT = "chatter_open_account"
    }

    internal lateinit var page: WebView
    internal lateinit var content: FrameLayout
    internal lateinit var cover: TextView
    internal lateinit var chrome: BrowserChrome
    private lateinit var bridge: ChatterBridge
    private lateinit var retry: Button

    private var resumed = false
    private var generation = 0
    private var fading = false
    internal var autoPrivacyBlurEnabled = false
    private var manualVeilActive = false
    private var systemUiPending = false
    private var pendingNotifCallback: ((JSONObject) -> Unit)? = null
    internal var webReadyConfirmed = false
    private var currentAccountHash: String = ""
    private var pendingOpenConv: String? = null
    private var pendingOpenAccount: String? = null
    private var backCheckInFlight = false
    private val allowLocalTest: Boolean get() = BuildConfig.ALLOW_LOCAL_TEST_ORIGIN
    private var startUrl: String? = null

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        autoPrivacyBlurEnabled = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            .getBoolean(KEY_AUTO_BLUR, false)

        resolveInitialUrl(intent)
        extractOpenConv(intent)
        ensureNotificationChannel()

        val surface = getColor(R.color.surface)
        val root = FrameLayout(this).apply { setBackgroundColor(surface) }
        content = FrameLayout(this)
        page = WebView(this).apply { setBackgroundColor(surface) }
        content.addView(page)
        retry = Button(this).apply {
            setText(R.string.retry)
            visibility = View.GONE
            setOnClickListener { startUrl?.let { page.loadUrl(it) } }
        }
        content.addView(retry, FrameLayout.LayoutParams(-2, -2, Gravity.CENTER))
        root.addView(content)
        cover = TextView(this).apply {
            gravity = Gravity.CENTER
            setText(R.string.privacy)
            setTextColor(getColor(R.color.ink))
            textSize = 18f
            isClickable = true
            isFocusable = true
            visibility = View.GONE
            alpha = 0f
            val opacity = if (Build.VERSION.SDK_INT >= 31) 184 else 251
            setBackgroundColor(Color.argb(opacity, Color.red(surface), Color.green(surface), Color.blue(surface)))
        }
        root.addView(cover)
        setContentView(root)
        insets(root, surface)

        if (autoPrivacyBlurEnabled) conceal() else clearConcealImmediate()

        with(page.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = true
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(true)
            setSupportMultipleWindows(true)
            setSupportZoom(false)
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
        }

        val localOrigin = if (allowLocalTest) Site.originOf(startUrl) else null
        bridge = ChatterBridge(allowLocalTest, localOrigin, this)
        bridge.attach(page)

        chrome = BrowserChrome(this, page, allowLocalTest, ::openLink) { pending ->
            systemUiPending = pending
        }
        page.webChromeClient = chrome
        page.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                // In Debug isolated test mode, strictly block all production/external network traffic.
                if (allowLocalTest && !isLoopbackUrl(request.url)) {
                    return WebResourceResponse(
                        "text/plain",
                        "utf-8",
                        403,
                        "Blocked in isolated test mode",
                        emptyMap(),
                        ByteArrayInputStream(ByteArray(0))
                    )
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val target = request.url.toString()
                if (allowLocalTest) {
                    return !isLoopbackUrl(request.url)
                }
                if (Site.trusted(target, false)) return false
                openLink(request.url)
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                webReadyConfirmed = false
                bridge.invalidateProxy()
                chrome.pageChanged()
                retry.visibility = View.GONE
                val allowed = if (allowLocalTest) isLoopbackUrl(Uri.parse(url)) else Site.trusted(url, false)
                if (!allowed && url != "about:blank") {
                    view.stopLoading()
                    if (!allowLocalTest && Site.route(url, false) == Site.Route.EXTERNAL) openLink(Uri.parse(url))
                    startUrl?.let { view.loadUrl(it) }
                }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) retry.visibility = View.VISIBLE
            }
        }

        val initial = startUrl
        if (initial != null) {
            if (state == null || page.restoreState(state) == null) page.loadUrl(initial)
        } else {
            // Debug build launched without EXTRA_TEST_URL: NEVER silently fall back to production!
            page.loadDataWithBaseURL(
                null,
                "<!doctype html><html><body style='font-family:sans-serif;padding:24px'><h3>Chatter Isolated Debug Build</h3><p>Missing EXTRA_TEST_URL loopback fixture; production URL is blocked in debug test builds.</p></body></html>",
                "text/html",
                "utf-8",
                null
            )
        }

        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::navigateBack)
        }
    }

    private fun isLoopbackUrl(uri: Uri?): Boolean {
        if (uri == null) return false
        val scheme = uri.scheme?.lowercase() ?: return false
        val host = uri.host?.lowercase() ?: return false
        return scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "10.0.2.2") &&
            uri.port in 1024..65535
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        extractOpenConv(intent)
        tryDispatchPendingOpenConv()
    }

    private fun resolveInitialUrl(intent: Intent?) {
        if (allowLocalTest) {
            val candidate = intent?.getStringExtra(EXTRA_TEST_URL)
            startUrl = if (!candidate.isNullOrBlank() && isLoopbackUrl(Uri.parse(candidate))) candidate else null
        } else {
            startUrl = BuildConfig.DEFAULT_HOME_URL
        }
    }

    private fun extractOpenConv(intent: Intent?) {
        val conv = intent?.getStringExtra(EXTRA_OPEN_CONV)
        val acct = intent?.getStringExtra(EXTRA_OPEN_ACCOUNT)
        if (!conv.isNullOrBlank()) {
            pendingOpenConv = conv.take(128)
            pendingOpenAccount = acct?.take(64)
        }
    }

    private fun tryDispatchPendingOpenConv() {
        val conv = pendingOpenConv ?: return
        if (!webReadyConfirmed) return
        val expectedAcct = pendingOpenAccount
        // Prevent a stale notification from opening another account's conversation after logout/switch.
        if (!expectedAcct.isNullOrEmpty() && currentAccountHash.isNotEmpty() && expectedAcct != currentAccountHash) {
            pendingOpenConv = null
            pendingOpenAccount = null
            return
        }
        val payload = JSONObject()
            .put("type", "open_conv")
            .put("convId", conv)
            .put("accountHash", expectedAcct ?: "")
        // Do NOT clear pendingOpenConv until web confirms via open_conv_ack.
        bridge.sendEventToWeb(payload)
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            if (nm.getNotificationChannel(CHANNEL_MESSAGES) == null) {
                val ch = NotificationChannel(
                    CHANNEL_MESSAGES,
                    "消息提醒",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Chatter 新消息本地提醒"
                    enableVibration(true)
                    lockscreenVisibility = Notification.VISIBILITY_PRIVATE
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    // ---- ChatterBridge.Host implementations ----

    override fun onWebReady(accountHash: String) {
        runOnUiThread {
            webReadyConfirmed = true
            currentAccountHash = accountHash
            tryDispatchPendingOpenConv()
        }
    }

    override fun onOpenConvAck(convId: String) {
        runOnUiThread {
            if (pendingOpenConv == convId) {
                pendingOpenConv = null
                pendingOpenAccount = null
            }
        }
    }

    override fun onSyncAutoPrivacyBlur(enabled: Boolean) {
        runOnUiThread {
            autoPrivacyBlurEnabled = enabled
            getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit().putBoolean(KEY_AUTO_BLUR, enabled).apply()
            if (!enabled && !manualVeilActive) {
                clearConcealImmediate()
            }
        }
    }

    override fun onSetManualPrivacyVeil(active: Boolean) {
        runOnUiThread {
            manualVeilActive = active
            if (active) conceal() else if (resumed && hasWindowFocus()) clearConcealImmediate()
        }
    }

    private fun isMessageChannelEnabled(nm: NotificationManager?): Boolean {
        if (nm == null) return false
        if (Build.VERSION.SDK_INT < 26) return true
        ensureNotificationChannel()
        val ch = nm.getNotificationChannel(CHANNEL_MESSAGES)
        return ch == null || ch.importance != NotificationManager.IMPORTANCE_NONE
    }

    override fun getNotificationStateJson(): JSONObject {
        val nm = getSystemService(NotificationManager::class.java)
        val appEnabled = nm?.areNotificationsEnabled() ?: false
        val channelEnabled = if (appEnabled) isMessageChannelEnabled(nm) else false
        val systemEnabled = appEnabled && channelEnabled
        val permState = when {
            Build.VERSION.SDK_INT < 33 -> if (systemEnabled) "legacy_granted" else "denied"
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED -> "granted"
            shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS) -> "prompt"
            else -> "denied_or_prompt"
        }
        val reason = when {
            Build.VERSION.SDK_INT >= 33 && permState != "granted" -> "permission_not_granted"
            !appEnabled -> "app_notifications_disabled"
            !channelEnabled -> "channel_disabled"
            else -> "ok"
        }
        return JSONObject()
            .put("permission", permState)
            .put("appEnabled", appEnabled)
            .put("channelEnabled", channelEnabled)
            .put("systemEnabled", systemEnabled)
            .put("reason", reason)
            .put("apiLevel", Build.VERSION.SDK_INT)
            .put("offlinePushAvailable", false)
            .put("offlinePushReason", "native_remote_push_not_configured")
    }

    override fun onRequestNotificationPermission(reply: (JSONObject) -> Unit) {
        runOnUiThread {
            if (Build.VERSION.SDK_INT < 33 ||
                checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                reply(getNotificationStateJson())
                return@runOnUiThread
            }
            pendingNotifCallback = reply
            systemUiPending = true
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIF_PERM_REQ)
        }
    }

    override fun onOpenNotificationSettings() {
        runOnUiThread {
            val intent = if (Build.VERSION.SDK_INT >= 26) {
                Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                    putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                }
            } else {
                Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.fromParts("package", packageName, null)
                }
            }
            try { startActivity(intent) } catch (_: Exception) {}
        }
    }

    override fun onShowLocalNotification(
        accountHash: String,
        convId: String,
        title: String,
        body: String,
        hidePreview: Boolean
    ): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            return false
        }
        val nm = getSystemService(NotificationManager::class.java) ?: return false
        if (!nm.areNotificationsEnabled()) return false
        if (!isMessageChannelEnabled(nm)) return false

        val notifKey = "$accountHash|$convId".hashCode()
        val tapIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_OPEN_CONV, convId)
            putExtra(EXTRA_OPEN_ACCOUNT, accountHash)
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= 23) PendingIntent.FLAG_IMMUTABLE else 0)
        val pi = PendingIntent.getActivity(this, notifKey, tapIntent, piFlags)

        val displayTitle = if (hidePreview) "Chatter" else title
        val displayBody = if (hidePreview) "你收到一条新消息" else body

        val builder = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(this, CHANNEL_MESSAGES)
        } else {
            Notification.Builder(this)
        }
        val notification = builder
            .setSmallIcon(R.drawable.chatter)
            .setContentTitle(displayTitle)
            .setContentText(displayBody)
            .setVisibility(if (hidePreview) Notification.VISIBILITY_SECRET else Notification.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()

        nm.notify("acct_$accountHash", notifKey, notification)
        return true
    }

    override fun onClearAccountNotifications(accountHash: String) {
        if (pendingOpenAccount == accountHash || accountHash.isEmpty()) {
            pendingOpenConv = null
            pendingOpenAccount = null
        }
        val nm = getSystemService(NotificationManager::class.java) ?: return
        if (accountHash.isEmpty()) {
            nm.cancelAll()
            return
        }
        val targetTag = "acct_$accountHash"
        if (Build.VERSION.SDK_INT >= 23) {
            nm.activeNotifications.filter { it.tag == targetTag }.forEach {
                nm.cancel(it.tag, it.id)
            }
        } else {
            nm.cancelAll()
        }
    }

    override fun onWebBackResult(handled: Boolean) {
        runOnUiThread {
            backCheckInFlight = false
            if (!handled) performNativeBackFallback()
        }
    }

    // ---- Navigation & Back protocol (AND-04) ----

    internal fun navigateBack() {
        val current = page.url
        val trustedNow = if (allowLocalTest) isLoopbackUrl(Uri.parse(current ?: "")) else Site.trusted(current, false)
        if (!trustedNow) {
            performNativeBackFallback()
            return
        }
        if (backCheckInFlight) return
        backCheckInFlight = true
        page.evaluateJavascript(
            "(function(){try{return typeof window.__chatterHandleNativeBack==='function'?(window.__chatterHandleNativeBack()?'1':'0'):'0';}catch(e){return '0';}})();"
        ) { result ->
            backCheckInFlight = false
            val handled = result == "\"1\"" || result == "1" || result == "true"
            if (!handled) performNativeBackFallback()
        }
    }

    private fun performNativeBackFallback() {
        val list = page.copyBackForwardList()
        val prev = if (list.currentIndex > 0) list.getItemAtIndex(list.currentIndex - 1)?.url else null
        val prevAllowed = if (allowLocalTest) isLoopbackUrl(Uri.parse(prev ?: "")) else Site.trusted(prev, false)
        if (page.canGoBack() && prevAllowed) {
            page.goBack()
        } else {
            finish()
        }
    }

    @Deprecated("Compatibility for Android 12 and earlier")
    override fun onBackPressed() = navigateBack()

    // ---- Links & Insets ----

    private fun openLink(uri: Uri) {
        if (allowLocalTest) return
        when (Site.route(uri.toString(), false)) {
            Site.Route.INTERNAL -> page.loadUrl(uri.toString())
            Site.Route.EXTERNAL -> try {
                startActivity(Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this, R.string.unavailable, Toast.LENGTH_SHORT).show()
            } catch (_: SecurityException) {
                Toast.makeText(this, R.string.unavailable, Toast.LENGTH_SHORT).show()
            }
            Site.Route.BLOCK -> Unit
        }
    }

    private fun insets(root: View, surface: Int) {
        val light = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK != Configuration.UI_MODE_NIGHT_YES
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
            window.isNavigationBarContrastEnforced = false
            val icons = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            window.insetsController?.setSystemBarsAppearance(if (light) icons else 0, icons)
            root.setOnApplyWindowInsetsListener { _, w ->
                val gap = w.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime())
                content.setPadding(gap.left, gap.top, gap.right, gap.bottom)
                w
            }
            root.requestApplyInsets()
        } else {
            window.statusBarColor = surface
            window.navigationBarColor = if (light && Build.VERSION.SDK_INT < 26) Color.BLACK else surface
            window.decorView.systemUiVisibility = if (light) View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                (if (Build.VERSION.SDK_INT >= 26) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0) else 0
        }
    }

    // ---- Privacy Veil & RenderEffect lifecycle (AND-01) ----

    private fun shouldAutoConceal(): Boolean =
        manualVeilActive || (autoPrivacyBlurEnabled && !systemUiPending)

    internal fun conceal() {
        if (!::cover.isInitialized) return
        if (!shouldAutoConceal()) {
            clearConcealImmediate()
            return
        }
        generation++
        fading = false
        cover.animate().cancel()
        cover.alpha = 1f
        cover.visibility = View.VISIBLE
        cover.bringToFront()
        content.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        if (Build.VERSION.SDK_INT >= 31) {
            val radius = 22f * resources.displayMetrics.density
            content.setRenderEffect(RenderEffect.createBlurEffect(radius, radius, Shader.TileMode.CLAMP))
        }
    }

    internal fun clearConcealImmediate() {
        if (!::cover.isInitialized) return
        generation++
        fading = false
        cover.animate().cancel()
        cover.alpha = 0f
        cover.visibility = View.GONE
        if (Build.VERSION.SDK_INT >= 31) content.setRenderEffect(null)
        content.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
    }

    internal fun reveal() {
        if (!::cover.isInitialized || !resumed || !hasWindowFocus()) return
        if (manualVeilActive) return
        if (cover.visibility != View.VISIBLE) {
            if (Build.VERSION.SDK_INT >= 31) content.setRenderEffect(null)
            fading = false
            return
        }
        cover.animate().cancel()
        fading = true
        val token = ++generation
        cover.animate().alpha(0f).setDuration(150).withEndAction {
            if (token == generation && resumed && hasWindowFocus() && !manualVeilActive) {
                cover.visibility = View.GONE
                if (Build.VERSION.SDK_INT >= 31) content.setRenderEffect(null)
                content.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                fading = false
            }
        }.start()
    }

    override fun onPause() { resumed = false; conceal(); super.onPause() }
    override fun onResume() { super.onResume(); resumed = true; reveal() }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) reveal() else conceal()
    }

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        page.saveState(out)
    }

    override fun onActivityResult(code: Int, result: Int, data: Intent?) {
        super.onActivityResult(code, result, data)
        if (code in BrowserChrome.PICK_BASE..BrowserChrome.PICK_MAX) {
            chrome.onPicked(code, result, data)
        }
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        when (code) {
            BrowserChrome.ACCESS -> chrome.onAccessResult()
            NOTIF_PERM_REQ -> {
                systemUiPending = false
                val cb = pendingNotifCallback
                pendingNotifCallback = null
                cb?.invoke(getNotificationStateJson())
            }
        }
    }

    override fun onDestroy() {
        generation++
        cover.animate().cancel()
        chrome.dispose()
        content.removeView(page)
        page.destroy()
        super.onDestroy()
    }
}
