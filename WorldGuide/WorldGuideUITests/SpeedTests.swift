import XCTest

/// Measures how long someone waits for a guide that's already written, with a made-up server that takes
/// as long as the real one did in December 2026 (docs/perf/results.json). The times come from the app
/// itself, between the same two moments that are measured on people's own phones (Perf.swift).
@MainActor
final class SpeedTests: XCTestCase {
    private let serverDelay = "1365"

    func testOpeningAGuideFromTheServer() { measureOpening("-noHeadStart") }

    func testOpeningAGuideThatCameAheadOfTheTap() { measureOpening() }

    /// With a server this slow, only a guide that was there before the tap can show in time.
    func testAHeadStartDoesNotNeedTheServerAnymore() {
        let app = launch(["-serverDelay", "8000"])
        Thread.sleep(forTimeInterval: 9)
        card(in: app).tap()
        XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 4))
    }

    /// TEMP: the same guide again and again, while `sample` looks at what the app is doing.
    func testForTheProfile() {
        let app = launch(["-serverDelay", serverDelay])
        Thread.sleep(forTimeInterval: 3)
        for _ in 0..<8 {
            card(in: app).tap()
            Thread.sleep(forTimeInterval: 2)
            app.navigationBars.buttons.firstMatch.tap()
            Thread.sleep(forTimeInterval: 1)
        }
    }

    private func measureOpening(_ extra: String...) {
        let options = XCTMeasureOptions()
        options.iterationCount = 5
        measure(metrics: [waits(for: "tap_to_first_words"), waits(for: "tap_to_guide"), waits(for: "launch_to_pins")], options: options) {
            let app = launch(["-serverDelay", serverDelay] + extra)
            Thread.sleep(forTimeInterval: 2)   // someone looks at the list before choosing
            card(in: app).tap()
            XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 10))
        }
    }

    /// Starts the app on Discover, with places to choose from.
    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup"] + arguments
        app.launch()
        app.tabBars.buttons["Discover"].tap()
        XCTAssertTrue(card(in: app).waitForExistence(timeout: 10))
        return app
    }

    private func card(in app: XCUIApplication) -> XCUIElement {
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch
    }

    private func waits(for name: String) -> XCTMetric {
        XCTOSSignpostMetric(subsystem: "com.cole.WorldGuide", category: "PointsOfInterest", name: name)
    }
}
