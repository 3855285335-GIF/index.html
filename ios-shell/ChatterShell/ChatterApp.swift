import SwiftUI

@main
struct ChatterApp: App {
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var privacyStore = ChatterPrivacyStore()

    private var launchConfig: (url: URL?, allowLocal: Bool) {
        #if DEBUG
        if let envUrl = ProcessInfo.processInfo.environment["CHATTER_TEST_URL"],
           let parsed = URL(string: envUrl),
           ChatterSitePolicy.isTrusted(parsed, allowLocalTest: true) {
            return (parsed, true)
        }
        // In DEBUG isolated builds, NEVER silently fall back to production URL.
        return (nil, true)
        #else
        return (ChatterSitePolicy.homeURL, false)
        #endif
    }

    private var shouldShowPrivacyCover: Bool {
        privacyStore.manualVeilActive || (privacyStore.autoPrivacyBlurEnabled && scenePhase != .active)
    }

    var body: some Scene {
        WindowGroup {
            ZStack(alignment: .top) {
                let cfg = launchConfig
                if let url = cfg.url {
                    ChatterWebView(
                        initialURL: url,
                        allowLocalTest: cfg.allowLocal,
                        privacyStore: privacyStore
                    )
                    .ignoresSafeArea(.container, edges: [.bottom])
                } else {
                    VStack(spacing: 12) {
                        Text("Chatter Isolated Debug Build")
                            .font(.headline)
                        Text("Missing CHATTER_TEST_URL loopback fixture. Production URL is blocked in Debug test builds.")
                            .font(.subheadline)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 24)
                    }
                    .accessibilityIdentifier("debug_missing_fixture")
                }

                // Native iOS frosted-glass privacy cover when enabled
                if shouldShowPrivacyCover {
                    Rectangle()
                        .fill(.ultraThinMaterial)
                        .ignoresSafeArea()
                        .overlay(
                            VStack(spacing: 8) {
                                Image(systemName: "lock.fill")
                                    .font(.system(size: 28, weight: .semibold))
                                    .foregroundStyle(.secondary)
                                Text("Chatter 隐私保护中")
                                    .font(.headline)
                                    .foregroundStyle(.primary)
                            }
                        )
                        .accessibilityIdentifier("privacy_cover_overlay")
                        .onTapGesture {
                            if privacyStore.manualVeilActive {
                                privacyStore.manualVeilActive = false
                            }
                        }
                }
            }
        }
    }
}
