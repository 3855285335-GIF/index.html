import SwiftUI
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
        webView.load(URLRequest(url: initialURL))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        let allowLocalTest: Bool
        let privacyStore: ChatterPrivacyStore
        weak var webView: WKWebView?

        init(allowLocalTest: Bool, privacyStore: ChatterPrivacyStore) {
            self.allowLocalTest = allowLocalTest
            self.privacyStore = privacyStore
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard navigationAction.targetFrame?.isMainFrame ?? true else {
                decisionHandler(.allow)
                return
            }
            if allowLocalTest {
                // In Debug isolated mode, block all non-loopback navigations.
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

        private func sendAck(id: String, type: String, payloadJson: String) {
            guard let wv = webView else { return }
            let js = "window.__chatterIosNativeReply && window.__chatterIosNativeReply(\(id.debugDescription), \(type.debugDescription), \(payloadJson));"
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
                    self.sendAck(id: reqId, type: "web_ready_ack", payloadJson: "{\"ok\":true,\"platform\":\"ios\"}")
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
                default:
                    // Explicitly report unsupported actions instead of faking success.
                    self.sendAck(id: reqId, type: "unsupported", payloadJson: "{\"ok\":false,\"supported\":false,\"reason\":\"ios_native_action_not_implemented\"}")
                }
            }
        }
    }
}
