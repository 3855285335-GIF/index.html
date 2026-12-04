import Foundation

let home = SitePolicy.home.absoluteString
precondition(SitePolicy.isSite(SitePolicy.home))
for address in [
    "http://3855285335-gif.github.io/index.html/",
    "https://3855285335-gif.github.io:444/index.html/",
    "https://3855285335-gif.github.io.example.org/",
    "https://3855285335-gif.github.io@example.org/"
] {
    precondition(!SitePolicy.isSite(URL(string: address)))
}
let cases: [(String, SitePolicy.Target, Bool, Bool, SitePolicy.Route)] = [
    (home, .main, false, false, .web),
    (home + "navigation.html", .subframe, false, false, .web),
    (home + "?chat=friend", .newWindow, true, false, .here),
    ("https://example.org/article", .newWindow, true, false, .system),
    ("https://maps.apple.com/?q=park", .main, true, false, .system),
    ("https://uri.amap.com/marker", .subframe, true, false, .system),
    ("iosamap://path", .main, true, false, .system),
    ("https://www.bilibili.com/video/test", .subframe, true, false, .system),
    ("https://player.bilibili.com/player.html", .subframe, false, false, .web),
    ("https://bilibili.com.example.org/", .subframe, true, false, .web),
    ("https://example.org/article", .subframe, true, false, .web),
    ("blob:" + home + "local-file", .main, true, true, .download),
    ("file:///private/file", .main, false, false, .cancel)
]
for (address, target, tap, download, expected) in cases {
    let actual = SitePolicy.route(URL(string: address)!, target: target, tapped: tap, download: download)
    precondition(actual == expected, "Unexpected route for \(address)")
}
print("Origin and navigation checks passed")
