package io.github.chatter.shell

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.RenderEffect
import android.graphics.Shader
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.*
import android.webkit.*
import android.widget.*

@Suppress("DEPRECATION")
class MainActivity : Activity() {
    companion object {
        private const val PREFS = "chatter_shell"
        private const val KEY_AUTO_BLUR = "auto_privacy_blur"
    }

    private lateinit var page: WebView
    private lateinit var content: FrameLayout
    private lateinit var cover: TextView
    private lateinit var chrome: BrowserChrome
    private lateinit var bridge: NativeBridge
    private lateinit var retry: Button
    private var resumed = false
    private var autoPrivacyBlur = false
    private var manualPrivacyVeil = false
    private var generation = 0
    private var fading = false

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        autoPrivacyBlur = getSharedPreferences(PREFS, MODE_PRIVATE).getBoolean(KEY_AUTO_BLUR, false)
        val surface = getColor(R.color.surface)
        val root = FrameLayout(this).apply { setBackgroundColor(surface) }
        content = FrameLayout(this)
        page = WebView(this).apply { setBackgroundColor(surface) }
        content.addView(page)
        retry = Button(this).apply {
            setText(R.string.retry)
            visibility = View.GONE
            setOnClickListener { page.loadUrl(Site.home) }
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
            val opacity = if (Build.VERSION.SDK_INT >= 31) 184 else 251
            setBackgroundColor(Color.argb(opacity, Color.red(surface), Color.green(surface), Color.blue(surface)))
            setOnClickListener {
                if (manualPrivacyVeil) {
                    manualPrivacyVeil = false
                    syncPrivacyCover()
                }
            }
        }
        root.addView(cover)
        setContentView(root)
        insets(root, surface)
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
        }
        bridge = NativeBridge(
            activity = this,
            page = page,
            onAutoBlurChanged = { enabled ->
                autoPrivacyBlur = enabled
                getSharedPreferences(PREFS, MODE_PRIVATE).edit().putBoolean(KEY_AUTO_BLUR, enabled).apply()
                syncPrivacyCover()
            },
            onManualVeilChanged = { active ->
                manualPrivacyVeil = active
                syncPrivacyCover()
            }
        )
        page.addJavascriptInterface(bridge, NativeBridge.HOST_NAME)
        chrome = BrowserChrome(this, page, ::openLink)
        page.webChromeClient = chrome
        page.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                if (Site.trusted(request.url.toString())) return false
                openLink(request.url)
                return true
            }

            override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                chrome.pageChanged()
                bridge.onPageReset()
                retry.visibility = View.GONE
                // WebView skips the navigation callback for some main-frame POSTs.
                if (!Site.trusted(url)) {
                    view.stopLoading()
                    if (Site.route(url) == Site.Route.EXTERNAL) openLink(Uri.parse(url))
                    if (view.canGoBack()) view.goBack() else view.loadUrl(Site.home)
                    return
                }
                bridge.injectShim(view)
            }

            override fun onPageFinished(view: WebView, url: String) {
                if (Site.trusted(url)) bridge.injectShim(view)
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) retry.visibility = View.VISIBLE
            }
        }
        if (state == null || page.restoreState(state) == null) page.loadUrl(Site.home)
        handleLaunchIntent(intent)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(
                android.window.OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::navigateBack)
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleLaunchIntent(intent)
    }

    private fun handleLaunchIntent(intent: Intent?) {
        val convId = intent?.getStringExtra(NativeBridge.EXTRA_CONV_ID) ?: return
        val acct = intent.getStringExtra(NativeBridge.EXTRA_ACCOUNT_HASH) ?: ""
        if (convId.isNotBlank()) bridge.dispatchOpenConv(convId, acct)
    }

    private fun openLink(uri: Uri) {
        when (Site.route(uri.toString())) {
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
            // API 24/25 only have white navigation buttons.
            window.navigationBarColor = if (light && Build.VERSION.SDK_INT < 26) Color.BLACK else surface
            window.decorView.systemUiVisibility = if (light) View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                (if (Build.VERSION.SDK_INT >= 26) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR else 0) else 0
        }
    }

    private fun syncPrivacyCover() {
        val shouldConceal = manualPrivacyVeil || (autoPrivacyBlur && (!resumed || !hasWindowFocus()))
        if (shouldConceal) conceal() else reveal()
    }

    private fun conceal() {
        if (!::cover.isInitialized) return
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

    private fun reveal() {
        if (!::cover.isInitialized || manualPrivacyVeil || fading || cover.visibility != View.VISIBLE) return
        if (autoPrivacyBlur && (!resumed || !hasWindowFocus())) return
        fading = true
        val token = ++generation
        cover.animate().alpha(0f).setDuration(150).withEndAction {
            if (token == generation && !manualPrivacyVeil && (!autoPrivacyBlur || (resumed && hasWindowFocus()))) {
                cover.visibility = View.GONE
                if (Build.VERSION.SDK_INT >= 31) content.setRenderEffect(null)
                content.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                fading = false
            }
        }.start()
    }

    override fun onPause() { resumed = false; syncPrivacyCover(); super.onPause() }
    override fun onResume() { super.onResume(); resumed = true; syncPrivacyCover() }
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        syncPrivacyCover()
    }

    private fun navigateBack() {
        page.evaluateJavascript(
            "(function(){try{return !!(window.__chatterHandleNativeBack&&window.__chatterHandleNativeBack());}catch(e){return false;}})()"
        ) { result ->
            if (result == "true") return@evaluateJavascript
            if (page.canGoBack()) page.goBack() else moveTaskToBack(true)
        }
    }

    @Deprecated("Compatibility for Android 12 and earlier")
    override fun onBackPressed() = navigateBack()

    override fun onSaveInstanceState(out: Bundle) {
        super.onSaveInstanceState(out)
        page.saveState(out)
    }

    override fun onActivityResult(code: Int, result: Int, data: Intent?) {
        super.onActivityResult(code, result, data)
        if (code == BrowserChrome.PICK) chrome.onPicked(result, data)
    }

    override fun onRequestPermissionsResult(code: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(code, permissions, results)
        when (code) {
            BrowserChrome.ACCESS -> chrome.onAccessResult()
            NativeBridge.NOTIF_PERMISSION_REQ -> bridge.onPermissionResult()
        }
    }

    override fun onDestroy() {
        generation++
        cover.animate().cancel()
        chrome.dispose()
        page.removeJavascriptInterface(NativeBridge.HOST_NAME)
        content.removeView(page)
        page.destroy()
        super.onDestroy()
    }
}
