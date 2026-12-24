import XCTest

/// Measures what someone waits for, with a made-up server that is as slow as the real one was in the
/// recordings of December 2026 (docs/perf/results.json). The times come from the app itself, between
/// the same two moments that are measured on people's own phones (Perf.swift).
@MainActor
final class SpeedTests: XCTestCase {
    /// The median time our old server took to answer for a guide it already had.
    private let serverDelay = "1064"

    func testOpeningAGuideFromTheServer() { measureOpening("-noHeadStart") }

    func testOpeningAGuideThatCameAheadOfTheTap() { measureOpening() }

    private func measureOpening(_ extra: String...) {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup", "-serverDelay", serverDelay] + extra
        let options = XCTMeasureOptions()
        options.iterationCount = 5
        measure(metrics: [waits(for: "tap_to_first_words"), waits(for: "tap_to_guide"), waits(for: "launch_to_pins")], options: options) {
            app.launch()
            app.tabBars.buttons["Discover"].tap()
            let card = app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch
            XCTAssertTrue(card.waitForExistence(timeout: 10))
            Thread.sleep(forTimeInterval: 2)   // someone looks at the list before choosing
            card.tap()
            XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 10))
        }
    }

    private func waits(for name: String) -> XCTMetric {
        XCTOSSignpostMetric(subsystem: "com.cole.WorldGuide", category: "PointsOfInterest", name: name)
    }
}
