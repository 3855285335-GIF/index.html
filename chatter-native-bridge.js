/* Chatter Native Bridge (Staging r2 — Real RC2 Integration)
 * - Strictly scoped to trusted main-frame origin.
 * - Android: WebViewCompat.addWebMessageListener with web_ready & open_conv_ack handshake.
 * - iOS: WKScriptMessageHandler with real native reply map (never fakes ok=true on unimplemented actions).
 * - Back handler: delegates to real RC2 close*() / backFromChat() functions and body.chat-open state.
 */
(function initChatterNativeBridge() {
  if (window.__chatterNativeBridgeLoaded) return;
  window.__chatterNativeBridgeLoaded = true;

  const pending = new Map();
  let reqSeq = 0;

  const IOS_SUPPORTED_ACTIONS = new Set(['web_ready', 'sync_privacy_blur', 'set_manual_privacy_veil', 'notif_get_state', 'notif_request_permission', 'notif_open_settings', 'notif_notify_local', 'notif_clear_account', 'call_audio_start', 'call_audio_stop', 'call_incoming', 'call_end']);

  function hasAndroidBridge() {
    return typeof window.chatterNativeBridge === 'object' &&
      window.chatterNativeBridge !== null &&
      typeof window.chatterNativeBridge.postMessage === 'function';
  }

  function hasIosBridge() {
    return !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.chatterNative);
  }

  window.__chatterIosNativeReply = function (id, type, data) {
    if (id && pending.has(id)) {
      const fn = pending.get(id);
      pending.delete(id);
      fn(Object.assign({ type: type }, data || {}));
    }
  };

  function postToNative(type, payload) {
    const id = 'nb_' + (++reqSeq);
    const msg = Object.assign({ id: id, type: type }, payload || {});
    if (hasAndroidBridge()) {
      return new Promise((resolve) => {
        const timeoutMs = type === 'notif_request_permission' ? 60000 : 4000;
        const timer = setTimeout(() => { pending.delete(id); resolve(null); }, timeoutMs);
        pending.set(id, (data) => { clearTimeout(timer); resolve(data); });
        try {
          window.chatterNativeBridge.postMessage(JSON.stringify(msg));
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          resolve(null);
        }
      });
    }
    if (hasIosBridge()) {
      if (!IOS_SUPPORTED_ACTIONS.has(type)) {
        return Promise.resolve({ ok: false, supported: false, reason: 'ios_native_action_not_implemented' });
      }
      return new Promise((resolve) => {
        const timeoutMs = type === 'notif_request_permission' ? 60000 : 4000;
        const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, timeout: true }); }, timeoutMs);
        pending.set(id, (data) => { clearTimeout(timer); resolve(data); });
        try {
          window.webkit.messageHandlers.chatterNative.postMessage(msg);
        } catch (e) {
          clearTimeout(timer);
          pending.delete(id);
          resolve({ ok: false, error: 'post_failed' });
        }
      });
    }
    return Promise.resolve(null);
  }

  if (hasAndroidBridge()) {
    window.chatterNativeBridge.onmessage = function (event) {
      let parsed = null;
      try { parsed = JSON.parse(event && event.data ? event.data : ''); } catch (e) { return; }
      if (!parsed || typeof parsed !== 'object') return;
      if (parsed.id && pending.has(parsed.id)) {
        const fn = pending.get(parsed.id);
        pending.delete(parsed.id);
        fn(parsed.data || parsed);
        return;
      }
      if (parsed.type === 'open_conv' && parsed.convId) {
        const convId = String(parsed.convId);
        const acct = parsed.accountHash ? String(parsed.accountHash) : '';
        if (typeof window.__chatterOpenConvById === 'function') {
          const opened = window.__chatterOpenConvById(convId, acct);
          if (opened) {
            postToNative('open_conv_ack', { convId: convId });
          }
        }
      }
    };
  }

  function readAutoBlurPref() {
    try { return JSON.parse(localStorage.getItem('ch2privBlur') || 'false') === true; } catch (e) { return false; }
  }

  function syncBlurToNative(explicitVal) {
    const enabled = typeof explicitVal === 'boolean' ? explicitVal : readAutoBlurPref();
    return postToNative('sync_privacy_blur', { enabled: enabled });
  }

  function sendWebReady(accountHash) {
    return postToNative('web_ready', { accountHash: String(accountHash || '') });
  }

  // AND-04: Unified in-page back handler reusing REAL RC2 close*() and backFromChat() functions.
  window.__chatterHandleNativeBack = function () {
    const hasActive = (id) => {
      const el = document.getElementById(id);
      return !!(el && el.classList.contains('active'));
    };
    if (hasActive('lightbox') && typeof window.closeLightbox === 'function') { window.closeLightbox(); return true; }
    if (hasActive('cm-video-modal') && typeof window.closeCmVideo === 'function') { window.closeCmVideo(); return true; }
    if (hasActive('text-zoom') && typeof window.closeTextZoom === 'function') { window.closeTextZoom(); return true; }
    if ((hasActive('msg-menu') || hasActive('msg-menu-backdrop')) && typeof window.closeMenu === 'function') { window.closeMenu(); return true; }
    if (hasActive('chat-search') && typeof window.closeSearch === 'function') { window.closeSearch(); return true; }
    if (hasActive('chat-media') && typeof window.closeMediaGallery === 'function') { window.closeMediaGallery(); return true; }
    if (hasActive('form-sheet') && typeof window.closeForm === 'function') { window.closeForm(); return true; }
    if (hasActive('act-sheet') && typeof window.closeActs === 'function') { window.closeActs(); return true; }
    if (hasActive('gi-sheet') && typeof window.closeGrpInfo === 'function') { window.closeGrpInfo(); return true; }
    if (hasActive('profile-card') && typeof window.closeProfile === 'function') { window.closeProfile(); return true; }
    if (hasActive('pick-sheet') && typeof window.closePick === 'function') { window.closePick(); return true; }
    if (hasActive('vis-sheet') && typeof window.closeVis === 'function') { window.closeVis(); return true; }
    if (document.body && document.body.classList.contains('chat-open') && typeof window.backFromChat === 'function') {
      window.backFromChat();
      return true;
    }
    return false;
  };

  window.__chatterNativeApi = {
    isAndroidNative: hasAndroidBridge,
    isIosNative: hasIosBridge,
    sendWebReady: sendWebReady,
    syncBlurToNative: syncBlurToNative,
    setManualVeil: (active) => postToNative('set_manual_privacy_veil', { active: !!active }),
    getNotificationState: () => postToNative('notif_get_state'),
    requestNotificationPermission: () => postToNative('notif_request_permission'),
    openNotificationSettings: () => postToNative('notif_open_settings'),
    notifyLocal: (opts) => postToNative('notif_notify_local', opts),
    clearAccountNotifications: (accountHash) => postToNative('notif_clear_account', { accountHash: String(accountHash || '') }),
    isNativeShell: () => hasAndroidBridge() || hasIosBridge(),
    startCallAudio: () => postToNative('call_audio_start'),
    stopCallAudio: () => postToNative('call_audio_stop'),
    reportIncomingCall: (opts) => postToNative('call_incoming', opts),
    endNativeCall: () => postToNative('call_end')
  };

  const boot = () => {
    syncBlurToNative();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
