import XCTest

final class ChatterShellUITests: XCTestCase {
    override func setUpWithError() throws {
        continueAfterFailure = false
    }

    // CI-strict test: MUST receive CHATTER_TEST_URL and complete real WKWebView -> IOS_BRIDGE_READY handshake.
    // NEVER falls back to an alternate screen if CHATTER_TEST_URL is missing!
    func testIsolatedFixtureLoadsAndRespondsToBridge() throws {
        guard let testUrl = ProcessInfo.processInfo.environment["CHATTER_TEST_URL"], !testUrl.isEmpty else {
            XCTFail("CHATTER_TEST_URL is required for bridge handshake verification; refusing silent fallback")
            return
        }
        let app = XCUIApplication()
        app.launchEnvironment["CHATTER_TEST_URL"] = testUrl
        app.launch()

        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 10), "WKWebView must appear for isolated loopback fixture")
        let readyText = webView.staticTexts["IOS_BRIDGE_READY"]
        XCTAssertTrue(readyText.waitForExistence(timeout: 10), "Isolated fixture must load and complete native bridge handshake (IOS_BRIDGE_READY)")
    }

    // Separate test: explicitly verifies that Debug build WITHOUT CHATTER_TEST_URL blocks production fallback.
    func testDebugBuildWithoutTestUrlBlocksProduction() throws {
        let app = XCUIApplication()
        app.launchEnvironment["CHATTER_TEST_URL"] = ""
        app.launch()

        let fallback = app.staticTexts["Chatter Isolated Debug Build"]
        XCTAssertTrue(fallback.waitForExistence(timeout: 5), "Debug build without CHATTER_TEST_URL must show isolated block screen and never open production")
    }
}
