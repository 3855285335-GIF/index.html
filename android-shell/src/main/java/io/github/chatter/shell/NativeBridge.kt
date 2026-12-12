package io.github.chatter.shell

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.JavascriptInterface
import android.webkit.WebView
import org.json.JSONObject

internal class NativeBridge(
    private val activity: Activity,
    private val page: WebView,
    private val onAutoBlurChanged: (Boolean) -> Unit,
    private val onManualVeilChanged: (Boolean) -> Unit
) {
    companion object {
        const val HOST_NAME = "__chatterAndroidHost"
        const val CHANNEL_ID = "chatter_messages"
        const val EXTRA_CONV_ID = "chatter_conv_id"
        const val EXTRA_ACCOUNT_HASH = "chatter_account_hash"
        const val NOTIF_PERMISSION_REQ = 203
    }

    private var webReady = false
    private var pendingPermReqId: String? = null
    private var pendingConvId: String? = null
    private var pendingAccountHash: String = ""

    fun injectShim(view: WebView) {
        val js = "(function(){" +
            "if(window.chatterNativeBridge&&window.chatterNativeBridge.__chatterShim)return;" +
            "var prev=window.chatterNativeBridge&&window.chatterNativeBridge.onmessage;" +
            "window.chatterNativeBridge={__chatterShim:true,onmessage:prev||null," +
            "postMessage:function(s){if(window.$HOST_NAME)window.$HOST_NAME.postMessage(String(s));}};" +
            "})();"
        view.evaluateJavascript(js, null)
    }

    fun onPageReset() {
        webReady = false
    }

    fun dispatchOpenConv(convId: String, accountHash: String) {
        if (convId.isBlank()) return
        if (!webReady) {
            pendingConvId = convId
            pendingAccountHash = accountHash
            return
        }
        sendToWeb(
            JSONObject()
                .put("type", "open_conv")
                .put("convId", convId)
                .put("accountHash", accountHash)
        )
    }

    fun onPermissionResult() {
        val reqId = pendingPermReqId ?: return
        pendingPermReqId = null
        reply(reqId, notificationStateJson())
    }

    @JavascriptInterface
    fun postMessage(raw: String) {
        activity.runOnUiThread {
            if (!Site.trusted(page.url)) return@runOnUiThread
            val obj = try { JSONObject(raw) } catch (_: Exception) { return@runOnUiThread }
            val reqId = obj.optString("id", "")
            val type = obj.optString("type", "")
            when (type) {
                "web_ready" -> {
                    webReady = true
                    reply(reqId, JSONObject().put("ok", true).put("platform", "android"))
                    val cid = pendingConvId
                    if (!cid.isNullOrBlank()) {
                        val acct = pendingAccountHash
                        pendingConvId = null
                        pendingAccountHash = ""
                        dispatchOpenConv(cid, acct)
                    }
                }
                "sync_privacy_blur" -> {
                    val enabled = obj.optBoolean("enabled", false)
                    onAutoBlurChanged(enabled)
                    reply(reqId, JSONObject().put("ok", true).put("enabled", enabled))
                }
                "set_manual_privacy_veil" -> {
                    val active = obj.optBoolean("active", false)
                    onManualVeilChanged(active)
                    reply(reqId, JSONObject().put("ok", true).put("active", active))
                }
                "notif_get_state" -> {
                    reply(reqId, notificationStateJson())
                }
                "notif_request_permission" -> {
                    if (Build.VERSION.SDK_INT >= 33 &&
                        activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
                    ) {
                        pendingPermReqId = reqId
                        activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTIF_PERMISSION_REQ)
                    } else {
                        reply(reqId, notificationStateJson())
                    }
                }
                "notif_open_settings" -> {
                    openNotificationSettings()
                    reply(reqId, JSONObject().put("ok", true))
                }
                "notif_notify_local" -> {
                    val posted = postLocalNotification(
                        title = obj.optString("title", "Chatter"),
                        body = obj.optString("body", ""),
                        convId = obj.optString("convId", ""),
                        accountHash = obj.optString("accountHash", ""),
                        hidePreview = obj.optBoolean("hidePreview", false)
                    )
                    reply(reqId, JSONObject().put("ok", true).put("posted", posted))
                }
                "notif_clear_account" -> {
                    val nm = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    nm.cancelAll()
                    reply(reqId, JSONObject().put("ok", true))
                }
                "open_conv_ack" -> {
                    val ackId = obj.optString("convId", "")
                    if (ackId.isNotBlank() && ackId == pendingConvId) {
                        pendingConvId = null
                        pendingAccountHash = ""
                    }
                }
                else -> {
                    reply(reqId, JSONObject().put("ok", false).put("supported", false))
                }
            }
        }
    }

    private fun ensureChannel(nm: NotificationManager) {
        if (Build.VERSION.SDK_INT >= 26) {
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                val ch = NotificationChannel(CHANNEL_ID, "消息提醒", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Chatter 新消息与通话提醒"
                    enableVibration(true)
                    setShowBadge(true)
                }
                nm.createNotificationChannel(ch)
            }
        }
    }

    private fun notificationStateJson(): JSONObject {
        val nm = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        ensureChannel(nm)
        val systemEnabled = nm.areNotificationsEnabled()
        val channelEnabled = if (Build.VERSION.SDK_INT >= 26) {
            val ch = nm.getNotificationChannel(CHANNEL_ID)
            ch == null || ch.importance != NotificationManager.IMPORTANCE_NONE
        } else true
        val perm = if (Build.VERSION.SDK_INT >= 33) {
            if (activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                "granted"
            } else {
                "denied"
            }
        } else {
            if (systemEnabled) "legacy_granted" else "denied"
        }
        return JSONObject()
            .put("ok", true)
            .put("permission", perm)
            .put("systemEnabled", systemEnabled)
            .put("channelEnabled", channelEnabled)
            .put("offlinePushAvailable", false)
    }

    private fun openNotificationSettings() {
        val intent = if (Build.VERSION.SDK_INT >= 26) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
            }
        } else {
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                data = Uri.fromParts("package", activity.packageName, null)
            }
        }
        try { activity.startActivity(intent) } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun postLocalNotification(
        title: String,
        body: String,
        convId: String,
        accountHash: String,
        hidePreview: Boolean
    ): Boolean {
        val state = notificationStateJson()
        val perm = state.optString("permission", "denied")
        if ((perm != "granted" && perm != "legacy_granted") ||
            !state.optBoolean("systemEnabled", false) ||
            !state.optBoolean("channelEnabled", true)
        ) {
            return false
        }
        val nm = activity.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        ensureChannel(nm)
        val notifId = if (convId.isNotBlank()) convId.hashCode() else 1001
        val tapIntent = Intent(activity, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_CONV_ID, convId)
            putExtra(EXTRA_ACCOUNT_HASH, accountHash)
        }
        val pending = PendingIntent.getActivity(
            activity,
            notifId,
            tapIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val displayTitle = if (title.isBlank()) "Chatter" else title
        val displayBody = if (hidePreview) "收到一条新消息" else (if (body.isBlank()) "点击查看消息" else body)
        val builder = if (Build.VERSION.SDK_INT >= 26) {
            Notification.Builder(activity, CHANNEL_ID)
        } else {
            Notification.Builder(activity).setPriority(Notification.PRIORITY_HIGH)
        }
        val notif = builder
            .setSmallIcon(R.drawable.chatter)
            .setContentTitle(displayTitle)
            .setContentText(displayBody)
            .setAutoCancel(true)
            .setContentIntent(pending)
            .build()
        return try {
            nm.notify(notifId, notif)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    private fun reply(reqId: String, data: JSONObject) {
        if (reqId.isBlank()) return
        sendToWeb(JSONObject().put("id", reqId).put("data", data))
    }

    private fun sendToWeb(payload: JSONObject) {
        val quoted = JSONObject.quote(payload.toString())
        val js = "if(window.chatterNativeBridge&&typeof window.chatterNativeBridge.onmessage==='function'){" +
            "window.chatterNativeBridge.onmessage({data:$quoted});}"
        page.evaluateJavascript(js, null)
    }
}
