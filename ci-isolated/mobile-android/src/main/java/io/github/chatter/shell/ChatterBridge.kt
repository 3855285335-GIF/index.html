package io.github.chatter.shell

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject

/**
 * Strictly scoped native bridge using AndroidX WebViewCompat.addWebMessageListener.
 * - Restricted to exact trusted origin(s) and main frame only (never iframes).
 * - Whitelisted typed actions only; includes web_ready handshake & open_conv_ack.
 */
internal class ChatterBridge(
    private val allowLocalTest: Boolean,
    private val localTestOrigin: String?,
    private val host: Host
) {
    interface Host {
        fun onWebReady(accountHash: String)
        fun onOpenConvAck(convId: String)
        fun onSyncAutoPrivacyBlur(enabled: Boolean)
        fun onSetManualPrivacyVeil(active: Boolean)
        fun getNotificationStateJson(): JSONObject
        fun onRequestNotificationPermission(reply: (JSONObject) -> Unit)
        fun onOpenNotificationSettings()
        fun onShowLocalNotification(accountHash: String, convId: String, title: String, body: String, hidePreview: Boolean): Boolean
        fun onClearAccountNotifications(accountHash: String)
        fun onWebBackResult(handled: Boolean)
    }

    companion object {
        const val BRIDGE_NAME = "chatterNativeBridge"
        private const val MAX_PAYLOAD_BYTES = 4096
    }

    private var replyProxy: JavaScriptReplyProxy? = null

    fun attach(webView: WebView): Boolean {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            return false
        }
        val origins = mutableSetOf<String>()
        if (allowLocalTest) {
            if (!localTestOrigin.isNullOrBlank()) origins.add(localTestOrigin)
        } else {
            origins.add(Site.productionOrigin)
        }
        if (origins.isEmpty()) return false
        WebViewCompat.addWebMessageListener(
            webView,
            BRIDGE_NAME,
            origins
        ) { _, message: WebMessageCompat, sourceOrigin: Uri, isMainFrame: Boolean, proxy: JavaScriptReplyProxy ->
            if (!isMainFrame) return@addWebMessageListener
            val originStr = sourceOrigin.toString()
            if (!Site.trusted(originStr, allowLocalTest)) return@addWebMessageListener
            val raw = message.data ?: return@addWebMessageListener
            if (raw.length > MAX_PAYLOAD_BYTES) return@addWebMessageListener
            replyProxy = proxy
            handlePayload(raw, proxy)
        }
        return true
    }

    fun invalidateProxy() {
        replyProxy = null
    }

    fun sendEventToWeb(event: JSONObject): Boolean {
        val proxy = replyProxy ?: return false
        return try {
            proxy.postMessage(event.toString())
            true
        } catch (_: Exception) {
            replyProxy = null
            false
        }
    }

    internal fun handlePayload(raw: String, proxy: JavaScriptReplyProxy?) {
        val obj = try { JSONObject(raw) } catch (_: Exception) { return }
        val reqId = obj.optString("id", "")
        when (obj.optString("type", "")) {
            "web_ready" -> {
                val accountHash = obj.optString("accountHash", "").take(64)
                host.onWebReady(accountHash)
                reply(proxy, reqId, "web_ready_ack", JSONObject().put("ok", true))
            }
            "open_conv_ack" -> {
                val convId = obj.optString("convId", "").take(128)
                if (convId.isNotEmpty()) host.onOpenConvAck(convId)
            }
            "sync_privacy_blur" -> {
                if (!obj.has("enabled")) return
                val enabled = obj.optBoolean("enabled", false)
                host.onSyncAutoPrivacyBlur(enabled)
                reply(proxy, reqId, "sync_privacy_blur_ack", JSONObject().put("enabled", enabled))
            }
            "set_manual_privacy_veil" -> {
                val active = obj.optBoolean("active", false)
                host.onSetManualPrivacyVeil(active)
                reply(proxy, reqId, "manual_veil_ack", JSONObject().put("active", active))
            }
            "notif_get_state" -> {
                reply(proxy, reqId, "notif_state", host.getNotificationStateJson())
            }
            "notif_request_permission" -> {
                host.onRequestNotificationPermission { state ->
                    reply(proxy, reqId, "notif_state", state)
                }
            }
            "notif_open_settings" -> {
                host.onOpenNotificationSettings()
                reply(proxy, reqId, "notif_settings_opened", JSONObject().put("ok", true))
            }
            "notif_notify_local" -> {
                val accountHash = obj.optString("accountHash", "").take(64)
                val convId = obj.optString("convId", "").take(128)
                val title = obj.optString("title", "Chatter").take(80)
                val body = obj.optString("body", "").take(200)
                val hidePreview = obj.optBoolean("hidePreview", false)
                val posted = if (accountHash.isNotEmpty() && convId.isNotEmpty()) {
                    host.onShowLocalNotification(accountHash, convId, title, body, hidePreview)
                } else false
                reply(proxy, reqId, "notif_local_ack", JSONObject().put("posted", posted))
            }
            "notif_clear_account" -> {
                val accountHash = obj.optString("accountHash", "").take(64)
                host.onClearAccountNotifications(accountHash)
                reply(proxy, reqId, "notif_clear_ack", JSONObject().put("ok", true))
            }
            "back_result" -> {
                host.onWebBackResult(obj.optBoolean("handled", false))
            }
        }
    }

    private fun reply(proxy: JavaScriptReplyProxy?, reqId: String, type: String, data: JSONObject) {
        if (proxy == null) return
        val out = JSONObject()
            .put("type", type)
            .put("data", data)
        if (reqId.isNotEmpty()) out.put("id", reqId)
        try {
            proxy.postMessage(out.toString())
        } catch (_: Exception) {
        }
    }
}
