import AVFoundation
import UIKit
import WebKit

final class BrowserController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private var webView: WKWebView!
    private let retry = UIButton(type: .system)
    private var downloads: [ObjectIdentifier: URL] = [:]
    private var readyFiles: [URL] = []
    private var sharing = false

    override func viewDidLoad() {
        super.viewDidLoad()
        let background = UIColor(named: "Background") ?? .systemBackground
        view.backgroundColor = background
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        // Chatter checks for the Safari/ token before offering microphone access on iOS.
        config.applicationNameForUserAgent = "ChatterShell/1.0 Safari/605.1.15"
        webView = WKWebView(frame: view.bounds, configuration: config)
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.isOpaque = false
        webView.backgroundColor = background
        webView.underPageBackgroundColor = background
        webView.scrollView.backgroundColor = background
        // The website uses viewport-fit=cover and env(safe-area-inset-*).
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.navigationDelegate = self
        webView.uiDelegate = self
        view.addSubview(webView)

        retry.setTitle("页面未能打开，点此重试", for: .normal)
        retry.addTarget(self, action: #selector(openHome), for: .touchUpInside)
        retry.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(retry)
        NSLayoutConstraint.activate([
            retry.centerXAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerXAnchor),
            retry.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor)
        ])
        openHome()
    }

    @objc private func openHome() {
        retry.isHidden = true
        webView.load(URLRequest(url: SitePolicy.home))
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        retry.isHidden = true
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                 withError error: Error) {
        if (error as NSError).code != NSURLErrorCancelled && webView.url == nil { retry.isHidden = false }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if SitePolicy.isSite(webView.url) { webView.reload() } else { openHome() }
    }

    private func openExternally(_ url: URL) {
        UIApplication.shared.open(url, options: [:]) { opened in
            if !opened {
                self.message("设备上没有能打开这个链接的应用。")
            }
        }
    }

    private func message(_ text: String) {
        guard viewIfLoaded?.window != nil, presentedViewController == nil else { return }
        let alert = UIAlertController(title: "Chatter", message: text, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "知道了", style: .default))
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        let target: SitePolicy.Target = action.targetFrame.map { $0.isMainFrame ? .main : .subframe } ?? .newWindow
        let tapped = action.navigationType == .linkActivated
        switch SitePolicy.route(url, target: target, tapped: tapped, download: action.shouldPerformDownload) {
        case .web: decisionHandler(.allow)
        case .download: decisionHandler(.download)
        case .here: decisionHandler(.allow) // createWebViewWith routes new windows exactly once.
        case .system:
            if target == .newWindow { decisionHandler(.allow); return }
            decisionHandler(.cancel)
            if action.sourceFrame.isMainFrame || tapped { openExternally(url) }
        case .cancel: decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        let tapped = action.navigationType == .linkActivated
        switch SitePolicy.route(url, target: .newWindow, tapped: tapped, download: action.shouldPerformDownload) {
        case .here: webView.load(action.request)
        case .system:
            if action.sourceFrame.isMainFrame || tapped { openExternally(url) }
        case .download:
            webView.startDownload(using: action.request) { [weak self] download in download.delegate = self }
        case .web, .cancel: break
        }
        return nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        let attachment = disposition?.lowercased().split(separator: ";").first?.trimmingCharacters(in: .whitespaces)
        decisionHandler(attachment == "attachment" || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        func trusted(_ origin: WKSecurityOrigin) -> Bool {
            origin.protocol.lowercased() == "https" && origin.host.lowercased() == SitePolicy.host
                && (origin.port == 0 || origin.port == 443)
        }
        guard SitePolicy.isSite(webView.url), trusted(origin), trusted(frame.securityOrigin) else {
            decisionHandler(.deny)
            return
        }
        let devices: [AVMediaType]
        switch type {
        case .camera: devices = [.video]
        case .microphone: devices = [.audio]
        case .cameraAndMicrophone: devices = [.video, .audio]
        @unknown default: decisionHandler(.deny); return
        }
        Task { @MainActor in
            for device in devices {
                switch AVCaptureDevice.authorizationStatus(for: device) {
                case .authorized: continue
                case .notDetermined:
                    if await AVCaptureDevice.requestAccess(for: device) { continue }
                default: break
                }
                decisionHandler(.deny)
                return
            }
            decisionHandler(SitePolicy.isSite(webView.url) ? .grant : .deny)
        }
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let name = (suggestedFilename as NSString).lastPathComponent
        let safe = !name.isEmpty && name != "." && name != ".." && name.utf8.count <= 255
            && name.rangeOfCharacter(from: .controlCharacters) == nil
        let file = directory.appendingPathComponent(safe ? name : "Chatter-下载")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            downloads[ObjectIdentifier(download)] = file
            completionHandler(file)
        } catch {
            completionHandler(nil)
            message("暂时无法保存文件，请检查设备剩余空间。")
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        guard let file = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        readyFiles.append(file)
        presentNextDownload()
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        if let file = downloads.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
        }
        if (error as NSError).code != NSURLErrorCancelled { message("下载中断，请回到原处再试一次。") }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        presentNextDownload()
    }

    func presentNextDownload() {
        guard !sharing, !readyFiles.isEmpty, viewIfLoaded?.window?.windowScene?.activationState == .foregroundActive else { return }
        if presentedViewController != nil {
            NSObject.cancelPreviousPerformRequests(withTarget: self, selector: #selector(checkDownloads), object: nil)
            perform(#selector(checkDownloads), with: nil, afterDelay: 0.5)
            return
        }
        sharing = true
        let file = readyFiles.removeFirst()
        let sheet = UIActivityViewController(activityItems: [file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: view.bounds.midX, y: view.bounds.midY, width: 1, height: 1)
        sheet.completionWithItemsHandler = { [weak self] _, _, _, _ in
            try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
            self?.sharing = false
            self?.presentNextDownload()
        }
        present(sheet, animated: true)
    }

    @objc private func checkDownloads() { presentNextDownload() }
}
