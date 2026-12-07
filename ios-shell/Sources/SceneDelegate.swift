import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    var window: UIWindow?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession,
               options connectionOptions: UIScene.ConnectionOptions) {
        guard let scene = scene as? UIWindowScene else { return }
        let window = PrivacyWindow(windowScene: scene)
        window.backgroundColor = UIColor(named: "Background")
        window.rootViewController = BrowserController()
        self.window = window
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(applicationWillResign(_:)),
                           name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(applicationBecameActive(_:)),
                           name: UIApplication.didBecomeActiveNotification, object: nil)
        window.makeKeyAndVisible()
    }

    func sceneWillResignActive(_ scene: UIScene) { cover() }
    func sceneDidEnterBackground(_ scene: UIScene) { cover() }
    func sceneDidBecomeActive(_ scene: UIScene) { uncover() }

    private func cover() { (window as? PrivacyWindow)?.coverImmediately() }

    @objc private func applicationWillResign(_ notification: Notification) { cover() }

    @objc private func applicationBecameActive(_ notification: Notification) {
        if window?.windowScene?.activationState == .foregroundActive { uncover() }
    }

    private func uncover() {
        (window as? PrivacyWindow)?.uncover()
        (window?.rootViewController as? BrowserController)?.presentNextDownload()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        NotificationCenter.default.removeObserver(self)
    }
}

final class PrivacyWindow: UIWindow {
    private var shield: UIVisualEffectView?
    private var fading = false
    private var coverGeneration: UInt = 0

    override func didAddSubview(_ subview: UIView) {
        super.didAddSubview(subview)
        if let shield, subviews.last !== shield { bringSubviewToFront(shield) }
    }

    func coverImmediately() {
        coverGeneration &+= 1
        if let shield {
            fading = false
            shield.layer.removeAllAnimations()
            shield.alpha = 1
            bringSubviewToFront(shield)
            return
        }
        let cover = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
        cover.frame = bounds
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        cover.accessibilityViewIsModal = true
        let label = UILabel()
        label.text = "Chatter 隐私保护中"
        label.textColor = .label
        label.font = .preferredFont(forTextStyle: .headline)
        label.adjustsFontForContentSizeCategory = true
        label.translatesAutoresizingMaskIntoConstraints = false
        cover.contentView.addSubview(label)
        NSLayoutConstraint.activate([
            label.centerXAnchor.constraint(equalTo: cover.contentView.centerXAnchor),
            label.centerYAnchor.constraint(equalTo: cover.contentView.centerYAnchor)
        ])
        shield = cover
        addSubview(cover)
        cover.layoutIfNeeded()
    }

    func uncover() {
        guard let shield, !fading else { return }
        fading = true
        let generation = coverGeneration
        UIView.animate(withDuration: 0.15, animations: { shield.alpha = 0 }) { finished in
            guard finished, self.coverGeneration == generation, self.fading, self.shield === shield else { return }
            self.fading = false
            self.shield = nil
            shield.removeFromSuperview()
        }
    }
}
