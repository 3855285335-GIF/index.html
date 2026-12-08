package io.github.chatter.shell

import android.Manifest.permission
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Message
import android.webkit.*
import android.widget.Toast
import java.util.ArrayDeque

/**
 * Pure requestCode <-> pickerToken binder so each system file-picker launch has a
 * unique request code (PICK_BASE..PICK_MAX). A late ActivityResult always resolves
 * to its original token and can never consume a newer picker session's callback.
 */
internal class PickerRequestRouter<T> {
    companion object {
        const val PICK_BASE = 21000
        const val PICK_MAX = 21999
    }

    private val state = FilePickerState<T>()
    private val codeToToken = LinkedHashMap<Int, Long>()
    private var nextCode = PICK_BASE

    val isOpen: Boolean get() = state.isOpen
    val activeToken: Long? get() = state.activeToken

    fun isPickerRequestCode(code: Int): Boolean = code in PICK_BASE..PICK_MAX

    fun allocateLaunch(origin: String, multiple: Boolean, callback: T): Triple<Int, FilePickerState.Session<T>, T?> {
        val code = nextCode
        nextCode = if (nextCode >= PICK_MAX) PICK_BASE else nextCode + 1
        val (session, displaced) = state.begin(origin, multiple, callback)
        codeToToken[code] = session.token
        if (codeToToken.size > 64) {
            val oldest = codeToToken.keys.first()
            codeToToken.remove(oldest)
        }
        return Triple(code, session, displaced)
    }

    fun resolveResult(requestCode: Int, currentOrigin: String?): FilePickerState.Session<T>? {
        val originalToken = codeToToken.remove(requestCode) ?: return null
        return state.complete(originalToken, currentOrigin)
    }

    fun invalidateAll(): T? = state.invalidateAll()
}

internal class BrowserChrome(
    private val activity: Activity,
    private val page: WebView,
    private val allowLocalTest: Boolean,
    private val openLink: (Uri) -> Unit,
    private val onSystemUiPending: (Boolean) -> Unit
) : WebChromeClient() {
    companion object {
        const val ACCESS = 202
        const val PICK_BASE = PickerRequestRouter.PICK_BASE
        const val PICK_MAX = PickerRequestRouter.PICK_MAX
    }
    private data class Access(val owner: Any, val origin: String, val permissions: List<String>,
                              val finish: (Boolean) -> Unit)
    private val waiting = ArrayDeque<Access>()
    private var active: Access? = null
    private var awaitingSystem = false
    private val pickerRouter = PickerRequestRouter<ValueCallback<Array<Uri>>>()
    private val popups = mutableSetOf<WebView>()

    private fun granted(name: String) =
        activity.checkSelfPermission(name) == PackageManager.PERMISSION_GRANTED

    override fun onPermissionRequest(request: PermissionRequest) {
        val resources = request.resources.mapNotNull { resource ->
            when (resource) {
                PermissionRequest.RESOURCE_AUDIO_CAPTURE -> resource to permission.RECORD_AUDIO
                PermissionRequest.RESOURCE_VIDEO_CAPTURE -> resource to permission.CAMERA
                else -> null
            }
        }
        enqueue(Access(request, request.origin.toString(), resources.map { it.second }) { trusted ->
            val allowed = resources.filter { trusted && granted(it.second) }.map { it.first }
            if (allowed.isEmpty()) request.deny() else request.grant(allowed.toTypedArray())
        })
    }

    override fun onPermissionRequestCanceled(request: PermissionRequest) = cancel(request)

    override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) {
        enqueue(Access(callback, origin, listOf(permission.ACCESS_COARSE_LOCATION, permission.ACCESS_FINE_LOCATION)) {
            callback.invoke(origin, it && (granted(permission.ACCESS_COARSE_LOCATION) ||
                granted(permission.ACCESS_FINE_LOCATION)), false)
        })
    }

    override fun onGeolocationPermissionsHidePrompt() {
        waiting.removeAll { it.owner is GeolocationPermissions.Callback }
        active?.takeIf { it.owner is GeolocationPermissions.Callback }?.let { cancel(it.owner) }
    }

    private fun cancel(owner: Any) {
        waiting.removeAll { it.owner === owner }
        if (active?.owner === owner) active = null
    }

    private fun trusted(origin: String) =
        Site.trusted(origin, allowLocalTest) && Site.trusted(page.url, allowLocalTest)

    private fun enqueue(item: Access) {
        waiting.addLast(item)
        advance()
    }

    private fun advance() {
        if (awaitingSystem) return
        while (waiting.isNotEmpty()) {
            val item = waiting.removeFirst()
            val valid = trusted(item.origin)
            val missing = item.permissions.filterNot(::granted)
            val approximate = item.owner is GeolocationPermissions.Callback && granted(permission.ACCESS_COARSE_LOCATION)
            if (valid && missing.isNotEmpty() && !approximate) {
                active = item
                awaitingSystem = true
                onSystemUiPending(true)
                activity.requestPermissions(missing.toTypedArray(), ACCESS)
                return
            }
            item.finish(valid)
        }
    }

    fun onAccessResult() {
        val item = active
        active = null
        awaitingSystem = false
        onSystemUiPending(false)
        item?.finish?.invoke(trusted(item.origin))
        advance()
    }

    override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>,
                                   params: FileChooserParams): Boolean {
        val url = view.url
        val origin = Site.originOf(url)
        if (!Site.trusted(url, allowLocalTest) || origin == null) {
            callback.onReceiveValue(null)
            return true
        }
        val types = params.acceptTypes.flatMap { it.split(',') }.map { it.trim().lowercase() }
            .mapNotNull { type ->
                if (type.startsWith('.')) MimeTypeMap.getSingleton().getMimeTypeFromExtension(type.drop(1))
                else type.takeIf { '/' in it }
            }.distinct()
        val multiple = params.mode == FileChooserParams.MODE_OPEN_MULTIPLE
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = types.singleOrNull() ?: "*/*"
            if (types.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, types.toTypedArray())
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple)
        }
        val (reqCode, _, displaced) = pickerRouter.allocateLaunch(origin, multiple, callback)
        displaced?.onReceiveValue(null)
        onSystemUiPending(true)
        try {
            activity.startActivityForResult(intent, reqCode)
        } catch (_: android.content.ActivityNotFoundException) {
            onPicked(reqCode, Activity.RESULT_CANCELED, null)
            Toast.makeText(activity, R.string.unavailable, Toast.LENGTH_SHORT).show()
        }
        return true
    }

    fun onPicked(requestCode: Int, result: Int, data: Intent?) {
        val currentOrigin = Site.originOf(page.url)
        val session = pickerRouter.resolveResult(requestCode, currentOrigin) ?: return
        onSystemUiPending(false)
        val uris = linkedSetOf<Uri>()
        if (result == Activity.RESULT_OK && data != null && Site.trusted(page.url, allowLocalTest)) {
            val clips = data.clipData
            if (clips != null) for (i in 0 until clips.itemCount) clips.getItemAt(i).uri?.let { uris.add(it) }
            data.data?.let { uris.add(it) }
        }
        val safe = uris.filter { it.scheme == "content" }
        val selected = if (session.multiple) safe else safe.take(1)
        session.callback.onReceiveValue(selected.takeIf { it.isNotEmpty() }?.toTypedArray())
    }

    override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, result: Message): Boolean {
        if (!isUserGesture || !Site.trusted(view.url, allowLocalTest)) return false
        val transport = result.obj as? WebView.WebViewTransport ?: return false
        val popup = WebView(activity)
        popups.add(popup)
        popup.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.toString() == "about:blank") return false
                if (request.isForMainFrame && popups.remove(popup)) {
                    openLink(request.url)
                    popup.post { popup.destroy() }
                }
                return true
            }
        }
        transport.webView = popup
        result.sendToTarget()
        page.postDelayed({ if (popups.remove(popup)) popup.destroy() }, 15000)
        return true
    }

    fun pageChanged() {
        val oldPicker = pickerRouter.invalidateAll()
        oldPicker?.onReceiveValue(null)
        onSystemUiPending(false)
        val pending = waiting.toList()
        waiting.clear()
        val old = active
        active = null
        awaitingSystem = false
        old?.finish?.invoke(false)
        pending.forEach { it.finish(false) }
    }

    fun dispose() {
        pageChanged()
        popups.forEach { it.destroy() }
        popups.clear()
    }
}
