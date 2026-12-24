import XCTest

/// Measures how long someone waits for a guide that's already written: from a server as slow as ours was
/// before December 24, 2026 (docs/perf/results.json), and when it came ahead of the tap. The app takes the
/// times itself, between the same two moments as on people's own phones (Perf.swift): from the tap until
/// the page has been drawn with the whole guide on it. iOS may still be zooming in on that page.
@MainActor
final class SpeedTests: XCTestCase {
    private let oldServer = ["-serverDelay", "1365"]
    /// One to begin with, one that XCTest runs without counting it, and the five it measures.
    private let sights = ["Carmo Convent", "Santa Justa Lift", "Belém Tower", "Jerónimos Monastery", "Miradouro da Graça",
                          "Praça do Comércio", "São Jorge Castle"]

    func testTheFirstGuideFromTheOldServer() { measureTheFirst(oldServer + ["-noHeadStart"]) }
    func testTheFirstGuideThatCameAheadOfTheTap() { measureTheFirst(oldServer) }
    func testMoreGuidesFromTheOldServer() { measureMore(oldServer + ["-noHeadStart"]) }
    func testMoreGuidesThatCameAheadOfTheTap() { measureMore(oldServer) }

    /// With a server this slow, only a guide that was there before the tap can show in time.
    func testAHeadStartDoesNotNeedTheServerAnymore() {
        let app = launch(["-serverDelay", "8000"])
        Thread.sleep(forTimeInterval: 9)
        tap(sights[0], in: app)
        XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 4))
    }

    /// The first guide after opening the app. iOS still has to load everything a page is made of.
    private func measureTheFirst(_ arguments: [String]) {
        open(sights[0], in: launch(arguments))   // makes the pictures, see below
        measure(metrics: [waitForGuide]) { open(sights[0], in: launch(arguments)) }
    }

    /// The guides after that one, each opened for the first time since the app started.
    private func measureMore(_ arguments: [String]) {
        // iOS makes a picture of each place once. That's hard work for a simulated iPhone, and it would
        // count as waiting. So someone has been everywhere before.
        let earlier = launch(arguments)
        for sight in sights {
            open(sight, in: earlier)
            goBack(in: earlier)
        }
        Thread.sleep(forTimeInterval: 10)

        let app = launch(arguments)
        var places = sights
        open(places.removeFirst(), in: app)
        measure(metrics: [waitForGuide]) {
            goBack(in: app)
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

    private func open(_ sight: String, in app: XCUIApplication) {
        tap(sight, in: app)
        Thread.sleep(forTimeInterval: 4)   // a test that looks at the screen keeps the app busy, which would count too
        XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 10))
    }

    private func tap(_ sight: String, in app: XCUIApplication) {
        let row = app.buttons.containing(.staticText, identifier: sight).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2)   // someone looks at the list before choosing
        row.tap()
    }

    private func goBack(in app: XCUIApplication) { app.navigationBars.buttons.firstMatch.tap() }

    private var waitForGuide: XCTMetric {
        XCTOSSignpostMetric(subsystem: "com.cole.WorldGuide", category: "PointsOfInterest", name: "tap_to_guide")
    }
}
