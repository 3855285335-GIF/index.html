import XCTest
@testable import ChatterShell

final class ChatterSitePolicyTests: XCTestCase {
    func testProductionOriginIsInternal() {
        XCTAssertEqual(ChatterSitePolicy.route(ChatterSitePolicy.homeURL), .internal)
        XCTAssertEqual(ChatterSitePolicy.route(URL(string: "https://3855285335-GIF.github.io:443/chat")), .internal)
    }

    func testExternalAndBlockedRoutes() {
        XCTAssertEqual(ChatterSitePolicy.route(URL(string: "https://example.org/")), .external)
        XCTAssertEqual(ChatterSitePolicy.route(URL(string: "http://3855285335-gif.github.io/")), .external)
        XCTAssertEqual(ChatterSitePolicy.route(URL(string: "javascript:alert(1)")), .block)
        XCTAssertEqual(ChatterSitePolicy.route(URL(string: "file:///etc/passwd")), .block)
    }

    func testLocalLoopbackRequiresDebugFlag() {
        let local = URL(string: "http://127.0.0.1:18080/test.html")
        XCTAssertEqual(ChatterSitePolicy.route(local, allowLocalTest: false), .external)
        XCTAssertEqual(ChatterSitePolicy.route(local, allowLocalTest: true), .internal)
    }
}
