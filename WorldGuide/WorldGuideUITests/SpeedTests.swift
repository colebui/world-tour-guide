import XCTest

/// Measures how long someone waits for a guide that's already written: from a server as slow as our old
/// one, and when it came ahead of the tap. The app takes the times itself, between the same two moments
/// as on people's own phones (Perf.swift): from the tap until the page has been drawn with the whole guide
/// on it. iOS may still be zooming in on that page.
@MainActor
final class SpeedTests: XCTestCase {
    /// The milliseconds our old server took for such a guide (docs/perf): after a quiet spell, when it had
    /// to start first, and when it was awake.
    private let asleep = 2_800, awake = 300
    /// One to begin with, one that XCTest runs without counting it, and the five it measures.
    private let sights = ["Carmo Convent", "Santa Justa Lift", "Belém Tower", "Jerónimos Monastery", "Miradouro da Graça",
                          "Praça do Comércio", "São Jorge Castle"]

    func testTheFirstGuideFromTheOldServer() { measureTheFirst(server: asleep, headStart: false) }
    func testTheFirstGuideThatCameAheadOfTheTap() { measureTheFirst(server: awake) }
    func testMoreGuidesFromTheOldServer() { measureMore(server: awake, headStart: false) }
    func testMoreGuidesThatCameAheadOfTheTap() { measureMore(server: awake) }

    /// Until the app's first picture. iOS takes this time, and sometimes, on a slow Mac, it doesn't tell it.
    func testOpeningTheApp() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup"]
        measure(metrics: [XCTApplicationLaunchMetric()]) { app.launch() }
    }

    /// With a server this slow, only a guide that was there before the tap can show in time.
    func testAHeadStartDoesNotNeedTheServerAnymore() {
        let app = launch(server: 8_000)
        Thread.sleep(forTimeInterval: 9)
        tap(sights[0], in: app)
        XCTAssertTrue(app.staticTexts["Fun facts"].waitForExistence(timeout: 4))
    }

    /// The first guide after opening the app. iOS still has to load everything a page is made of.
    private func measureTheFirst(server: Int, headStart: Bool = true) {
        open(sights[0], in: launch(server: server, headStart: headStart))   // makes the pictures, see below
        measure(metrics: [waitForGuide]) { open(sights[0], in: launch(server: server, headStart: headStart)) }
    }

    /// The guides after that one, each opened for the first time since the app started.
    private func measureMore(server: Int, headStart: Bool = true) {
        // iOS makes a picture of each place once. That's hard work for a simulated iPhone, and it would
        // count as waiting. So someone has been everywhere before.
        let earlier = launch(server: server, headStart: headStart)
        for sight in sights {
            open(sight, in: earlier)
            goBack(in: earlier)
        }
        Thread.sleep(forTimeInterval: 10)

        let app = launch(server: server, headStart: headStart)
        var places = sights
        open(places.removeFirst(), in: app)
        measure(metrics: [waitForGuide]) {
            goBack(in: app)
            open(places.removeFirst(), in: app)
        }
    }

    /// Starts the app on a list of sights, with a made-up server that takes this many milliseconds.
    private func launch(server: Int, headStart: Bool = true) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup", "-serverDelay", "\(server)"] + (headStart ? [] : ["-noHeadStart"])
        app.launch()
        app.tabBars.buttons["Search"].tap()
        app.buttons["Sights"].tap()
        return app
    }

    private func open(_ sight: String, in app: XCUIApplication) {
        tap(sight, in: app)
        Thread.sleep(forTimeInterval: 6)   // a test that looks at the screen keeps the app busy, which would count too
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
