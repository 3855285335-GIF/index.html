import Foundation

enum SitePolicy {
    static let home = URL(string: "https://3855285335-gif.github.io/index.html/")!
    static let host = "3855285335-gif.github.io"

    static func isSite(_ url: URL?) -> Bool {
        guard let url else { return false }
        return url.scheme?.lowercased() == "https" && url.host?.lowercased() == host
            && (url.port ?? 443) == 443 && url.user == nil && url.password == nil
    }

    enum Target { case main, subframe, newWindow }
    enum Route { case web, here, system, download, cancel }

    static func route(_ url: URL, target: Target, tapped: Bool, download: Bool) -> Route {
        let scheme = url.scheme?.lowercased() ?? ""
        let webLink = scheme == "https" || scheme == "http"
        if download && (webLink || scheme == "blob" || scheme == "data") { return .download }
        if isSite(url) { return target == .newWindow ? .here : .web }
        if scheme == "iosamap" || scheme == "mailto" || scheme == "tel" {
            return tapped || target == .main || target == .newWindow ? .system : .cancel
        }
        if webLink {
            let hostname = url.host?.lowercased() ?? ""
            let appLink = hostname == "uri.amap.com" || hostname == "maps.apple.com"
                || hostname == "bilibili.com" || hostname.hasSuffix(".bilibili.com")
            // A map tile or Bilibili player inside an iframe must not launch another app by itself.
            if target == .subframe { return tapped && appLink ? .system : .web }
            return .system
        }
        if target == .subframe && ["about", "blob", "data"].contains(scheme) { return .web }
        return .cancel
    }
}
