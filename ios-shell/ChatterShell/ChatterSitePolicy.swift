import Foundation

enum ChatterRoute: Equatable {
    case `internal`
    case external
    case block
}

enum ChatterSitePolicy {
    static let homeURL = URL(string: "https://chatterapphtml.vercel.app/")!
    static let trustedHosts: Set<String> = [
        "chatterapphtml.vercel.app",
        "3855285335-gif.github.io"
    ]

    static func route(_ url: URL?, allowLocalTest: Bool = false) -> ChatterRoute {
        guard let url = url, let scheme = url.scheme?.lowercased() else { return .block }
        if scheme == "iosamap" { return .external }
        guard scheme == "http" || scheme == "https" else { return .block }
        guard let host = url.host, !host.isEmpty, url.user == nil, url.password == nil else {
            return .block
        }
        if allowLocalTest && scheme == "http" &&
            (host == "127.0.0.1" || host.lowercased() == "localhost") {
            if let port = url.port, (1024...65535).contains(port) {
                return .internal
            }
            return .external
        }
        if scheme == "https" && trustedHosts.contains(host.lowercased()) && (url.port == nil || url.port == 443) {
            return .internal
        }
        return .external
    }

    static func isTrusted(_ url: URL?, allowLocalTest: Bool = false) -> Bool {
        route(url, allowLocalTest: allowLocalTest) == .internal
    }
}
