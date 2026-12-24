import XCTest

/// Measures how long someone waits for a guide that's already written, with a made-up server that takes
/// as long as the real one did in December 2026 (docs/perf/results.json). The times come from the app
/// itself, between the same two moments that are measured on people's own phones (Perf.swift).
@MainActor
final class SpeedTests: XCTestCase {
    private let serverDelay = "1365"

    func testTheFirstGuideFromTheServer() { measureTheFirst("-noHeadStart") }
    func testTheFirstGuideThatCameAheadOfTheTap() { measureTheFirst() }
    func testMoreGuidesFromTheServer() { measureMore("-noHeadStart") }
    func testMoreGuidesThatCameAheadOfTheTap() { measureMore() }

    /// With a server this slow, only a guide that was there before the tap can show in time.
    func testAHeadStartDoesNotNeedTheServerAnymore() {
        let app = launch(["-serverDelay", "8000"])
        Thread.sleep(forTimeInterval: 9)
        open("Carmo Convent", in: app, within: 4)
    }

    /// TEMP: one first guide, long after the app came to rest, while `sample` looks at what the app does.
    func testForTheProfile() {
        let app = launch(["-serverDelay", serverDelay])
        Thread.sleep(forTimeInterval: 20)
        open("Carmo Convent", in: app)
        Thread.sleep(forTimeInterval: 10)
    }

    /// The first guide after opening the app. iOS still has to load everything a page is made of.
    private func measureTheFirst(_ extra: String...) {
        measure(metrics: [waits(for: "tap_to_guide"), waits(for: "launch_to_pins")]) {
            open("Carmo Convent", in: launch(["-serverDelay", serverDelay] + extra))
        }
    }

    /// The guides after that one, each opened for the first time.
    private func measureMore(_ extra: String...) {
        let app = launch(["-serverDelay", serverDelay] + extra)
        var places = ["Carmo Convent", "Santa Justa Lift", "Belém Tower", "Jerónimos Monastery", "Miradouro da Graça",
                      "Praça do Comércio", "São Jorge Castle", "Lisbon Cathedral"]
        open(places.removeFirst(), in: app)
        measure(metrics: [waits(for: "tap_to_guide")]) {
            app.navigationBars.buttons.firstMatch.tap()
            open(places.removeFirst(), in: app)
        }
    }

    /// Starts the app on a list of sights.
    private func launch(_ arguments: [String]) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup"] + arguments
        app.launch()
        app.tabBars.buttons["Search"].tap()
        app.buttons["Sights"].tap()
        return app
    }

    private func open(_ name: String, in app: XCUIApplication, within limit: TimeInterval = 10) {
        let row = app.buttons.containing(.staticText, identifier: name).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2)   // someone looks at the list before choosing
        row.tap()
        XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: limit))
    }

    private func waits(for name: String) -> XCTMetric {
        XCTOSSignpostMetric(subsystem: "com.cole.WorldGuide", category: "PointsOfInterest", name: name)
    }
}
