import SwiftUI
import UIKit
import WebKit

final class ChatterPrivacyStore: ObservableObject {
    private static let keyAutoBlur = "chatter_ios_auto_privacy_blur"
    @Published var autoPrivacyBlurEnabled: Bool {
        didSet { UserDefaults.standard.set(autoPrivacyBlurEnabled, forKey: Self.keyAutoBlur) }
    }
    @Published var manualVeilActive: Bool = false

    init() {
        self.autoPrivacyBlurEnabled = UserDefaults.standard.bool(forKey: Self.keyAutoBlur)
    }
}

struct ChatterWebView: UIViewRepresentable {
    let initialURL: URL
    let allowLocalTest: Bool
    @ObservedObject var privacyStore: ChatterPrivacyStore

    func makeCoordinator() -> Coordinator {
        Coordinator(allowLocalTest: allowLocalTest, privacyStore: privacyStore)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.add(context.coordinator, name: "chatterNative")

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = false
        webView.scrollView.bounces = false
        webView.scrollView.minimumZoomScale = 1.0
        webView.scrollView.maximumZoomScale = 1.0
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.accessibilityIdentifier = "chatter_webview"
        context.coordinator.webView = webView
        context.coordinator.bindCallManager()
        webView.load(URLRequest(url: initialURL))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let allowLocalTest: Bool
        let privacyStore: ChatterPrivacyStore
        weak var webView: WKWebView?
        private var webReady = false
        private var pendingConv: (String, String)?

        init(allowLocalTest: Bool, privacyStore: ChatterPrivacyStore) {
            self.allowLocalTest = allowLocalTest
            self.privacyStore = privacyStore
        }

        func bindCallManager() {
            ChatterCallManager.shared.onOpenConversation = { [weak self] convId, acct in
                self?.dispatchOpenConv(convId: convId, accountHash: acct)
            }
            ChatterCallManager.shared.onCallEvent = { [weak self] event, callId in
                let payload = Self.jsonString(["event": event, "callId": callId])
                self?.sendAck(id: "", type: event, payloadJson: payload)
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard navigationAction.targetFrame?.isMainFrame ?? true else {
                decisionHandler(.allow)
                return
            }
            if allowLocalTest {
                let host = navigationAction.request.url?.host?.lowercased() ?? ""
                let ok = (host == "127.0.0.1" || host == "localhost")
                decisionHandler(ok ? .allow : .cancel)
                return
            }
            switch ChatterSitePolicy.route(navigationAction.request.url, allowLocalTest: false) {
            case .internal:
                decisionHandler(.allow)
            case .external:
                if let url = navigationAction.request.url {
                    UIApplication.shared.open(url)
                }
                decisionHandler(.cancel)
            case .block:
                decisionHandler(.cancel)
            }
        }

        func webView(
            _ webView: WKWebView,
            requestMediaCapturePermissionFor origin: WKSecurityOrigin,
            initiatedByFrame frame: WKFrameInfo,
            type: WKMediaCaptureType,
            decisionHandler: @escaping (WKPermissionDecision) -> Void
        ) {
            if ChatterSitePolicy.isTrusted(frame.request.url, allowLocalTest: allowLocalTest) {
                decisionHandler(.grant)
            } else {
                decisionHandler(.deny)
            }
        }

        private static func jsonString(_ dict: [String: Any]) -> String {
            guard let data = try? JSONSerialization.data(withJSONObject: dict),
                  let str = String(data: data, encoding: .utf8) else {
                return "{}"
            }
            return str
        }

        private func sendAck(id: String, type: String, payloadJson: String) {
            guard let wv = webView else { return }
            let js = "window.__chatterIosNativeReply && window.__chatterIosNativeReply(\(id.debugDescription), \(type.debugDescription), \(payloadJson));"
            DispatchQueue.main.async {
                wv.evaluateJavaScript(js, completionHandler: nil)
            }
        }

        private func dispatchOpenConv(convId: String, accountHash: String) {
            guard !convId.isEmpty else { return }
            if !webReady {
                pendingConv = (convId, accountHash)
                return
            }
            guard let wv = webView else { return }
            let js = "window.__chatterOpenConvById && window.__chatterOpenConvById(\(convId.debugDescription), \(accountHash.debugDescription));"
            DispatchQueue.main.async {
                wv.evaluateJavaScript(js, completionHandler: nil)
            }
        }

        func userContentController(_ userContentController: WKUserContentController,
                                   didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame,
                  ChatterSitePolicy.isTrusted(message.frameInfo.request.url, allowLocalTest: allowLocalTest),
                  let dict = message.body as? [String: Any],
                  let type = dict["type"] as? String else {
                return
            }
            let reqId = dict["id"] as? String ?? ""
            DispatchQueue.main.async {
                switch type {
                case "web_ready":
                    self.webReady = true
                    self.sendAck(id: reqId, type: "web_ready_ack", payloadJson: "{\"ok\":true,\"platform\":\"ios\"}")
                    if let pending = self.pendingConv {
                        self.pendingConv = nil
                        self.dispatchOpenConv(convId: pending.0, accountHash: pending.1)
                    }
                case "sync_privacy_blur":
                    if let enabled = dict["enabled"] as? Bool {
                        self.privacyStore.autoPrivacyBlurEnabled = enabled
                        self.sendAck(id: reqId, type: "sync_privacy_blur_ack", payloadJson: "{\"ok\":true,\"enabled\":\(enabled ? "true" : "false")}")
                    }
                case "set_manual_privacy_veil":
                    if let active = dict["active"] as? Bool {
                        self.privacyStore.manualVeilActive = active
                        self.sendAck(id: reqId, type: "manual_veil_ack", payloadJson: "{\"ok\":true,\"active\":\(active ? "true" : "false")}")
                    }
                case "notif_get_state":
                    ChatterCallManager.shared.getNotificationState { state in
                        self.sendAck(id: reqId, type: "notif_state", payloadJson: Self.jsonString(state))
                    }
                case "notif_request_permission":
                    ChatterCallManager.shared.requestNotificationPermission { state in
                        self.sendAck(id: reqId, type: "notif_state", payloadJson: Self.jsonString(state))
                    }
                case "notif_open_settings":
                    if let url = URL(string: UIApplication.openSettingsURLString) {
                        UIApplication.shared.open(url)
                    }
                    self.sendAck(id: reqId, type: "notif_open_settings_ack", payloadJson: "{\"ok\":true}")
                case "notif_notify_local":
                    ChatterCallManager.shared.postLocalNotification(
                        title: dict["title"] as? String ?? "Chatter",
                        body: dict["body"] as? String ?? "",
                        convId: dict["convId"] as? String ?? "",
                        accountHash: dict["accountHash"] as? String ?? "",
                        hidePreview: dict["hidePreview"] as? Bool ?? false
                    ) { posted in
                        self.sendAck(id: reqId, type: "notif_notify_ack", payloadJson: "{\"ok\":true,\"posted\":\(posted ? "true" : "false")}")
                    }
                case "notif_clear_account":
                    ChatterCallManager.shared.clearNotifications()
                    self.sendAck(id: reqId, type: "notif_clear_ack", payloadJson: "{\"ok\":true}")
                case "call_audio_start":
                    let ok = ChatterCallManager.shared.activateVoiceSession()
                    self.sendAck(id: reqId, type: "call_audio_ack", payloadJson: "{\"ok\":\(ok ? "true" : "false")}")
                case "call_audio_stop":
                    ChatterCallManager.shared.deactivateVoiceSession()
                    self.sendAck(id: reqId, type: "call_audio_ack", payloadJson: "{\"ok\":true}")
                case "call_incoming":
                    let handle = dict["handle"] as? String ?? "Chatter 通话"
                    let hasVideo = dict["hasVideo"] as? Bool ?? false
                    ChatterCallManager.shared.reportIncomingCall(handle: handle, hasVideo: hasVideo) { ok in
                        self.sendAck(id: reqId, type: "call_incoming_ack", payloadJson: "{\"ok\":\(ok ? "true" : "false")}")
                    }
                case "call_end":
                    ChatterCallManager.shared.endActiveCall()
                    self.sendAck(id: reqId, type: "call_end_ack", payloadJson: "{\"ok\":true}")
                default:
                    self.sendAck(id: reqId, type: "unsupported", payloadJson: "{\"ok\":false,\"supported\":false,\"reason\":\"ios_native_action_not_implemented\"}")
                }
            }
        }
    }
}
