import CoreLocation
import XCTest

/// Walks through every screen in demo mode and keeps a picture of each. Nothing here touches the
/// network, an account or an API key.
@MainActor
final class ScreensTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws { continueAfterFailure = false }

    private func launch(_ extra: String...) {
        app = XCUIApplication()
        app.launchArguments = ["-demo"] + extra
        app.launch()
    }

    private func keep(_ name: String, after delay: TimeInterval = 1.2) {
        Thread.sleep(forTimeInterval: delay)   // let animations and map tiles finish
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    private func find(_ id: String, file: StaticString = #filePath, line: UInt = #line) -> XCUIElement {
        let element = app.descendants(matching: .any)[id].firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 10), "\(id) isn't on screen", file: file, line: line)
        return element
    }

    /// Scrolls down until `element` can be tapped. The finger stands still before it lets go, because a
    /// flick can shoot past a button near the top of a long page.
    private func reach(_ element: XCUIElement) -> XCUIElement {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        for _ in 0..<16 where !element.isHittable {
            start.press(forDuration: 0.05, thenDragTo: end, withVelocity: .fast, thenHoldForDuration: 0.2)
        }
        return element
    }

    func testFirstRun() {
        launch()
        let setup = find("setup")   // the map behind it has buttons with the same names
        keep("01 Setup welcome")
        find("setupNext").tap()   // demo mode already has a location, so the next step only explains it
        keep("02 Setup location")
        find("setupNext").tap()
        keep("03 Setup interests")
        setup.buttons["Coffee"].tap()
        find("setupNext").tap()
        keep("04 Setup walk mode")
        setup.buttons["Not now"].tap()
        XCTAssertTrue(setup.wait(for: \.exists, toEqual: false, timeout: 10), "setup is still there")
        keep("05 Map", after: 4)
    }

    func testPlaceAndPlayer() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        _ = find("discover")
        keep("10 Discover", after: 4)
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placePage")
        keep("11 Place", after: 3)
        app.swipeUp()
        keep("12 Place, further down")
        app.swipeDown()
        find("listen").tap()
        find("nowPlaying").tap()
        _ = find("player")
        keep("13 Player")
    }

    /// In the largest text, Discover once jumped back while someone scrolled down, or froze for good. Long drags
    /// slipped past that spot, so these are short, and it takes every interest to be sure.
    func testDiscoverInTheLargestText() throws {
        launch("-skipSetup", "-exploreInterests", "(sightseeing, food, drinks, coffee, outdoors, museums, activities, nightlife, shopping)",
               "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL")
        app.tabBars.buttons["Discover"].tap()
        _ = find("discover")
        keep("14 Discover in the largest text", after: 3)
        let ending = app.buttons["Choose what you see"]
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.73))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.57))
        var lastSeen = try heights()
        for _ in 0..<40 where !ending.isHittable {
            start.press(forDuration: 0.02, thenDragTo: end)
            let now = try heights()
            for (name, y) in now { XCTAssertLessThan(y, lastSeen[name, default: .infinity] + 1, "The page jumped back at \(name)") }
            lastSeen.merge(now) { $1 }   // also those that have left the screen, or a jump of a whole screen goes unnoticed
        }
        ending.tap()
        XCTAssertTrue(app.navigationBars["What are you into?"].waitForExistence(timeout: 10), "Discover doesn't answer")
    }

    /// How far down Discover's titles and events are, the ones in view.
    private func heights() throws -> [String: CGFloat] {
        let names = ["Hot right now", "What's on", "Tile Painting Class", "Sunset Drinks", "Riverside Lights", "Karaoke Night",
                     "Must-see sights", "Places to eat", "Where to drink", "Coffee and sweets", "Walks and outdoors", "Museums and art",
                     "Things to do", "Nightlife", "Shopping"]
        var found: [String: CGFloat] = [:]
        func look(at element: any XCUIElementSnapshot) {
            if names.contains(element.label), app.frame.intersects(element.frame) { found[element.label] = element.frame.minY }
            element.children.forEach(look)
        }
        look(at: try app.snapshot())
        return found
    }

    func testDirections() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        find("directions").tap()
        _ = find("directionsSheet")
        keep("20 Directions", after: 3)
        app.buttons.containing(.staticText, identifier: "Walk").firstMatch.tap()
        _ = find("routeCard")
        keep("21 A route on the map", after: 3)
        app.buttons["End route"].tap()
    }

    func testMapCard() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placePage")
        reach(app.buttons["Show on map"]).tap()
        _ = find("previewCard")
        keep("06 A place on the map", after: 3)
    }

    func testPlanner() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("plannerCard").tap()
        _ = find("planner")
        keep("30 Planner")
        app.buttons["Plan my whole day"].tap()
        XCTAssertTrue(app.buttons["Save as a list"].waitForExistence(timeout: 10))
        keep("31 Plan", after: 3)
        app.buttons["Save as a list"].tap()
        app.buttons["Show"].tap()
        keep("32 Plan saved as a list", after: 2)
    }

    /// A new question goes up to the title, so its answer has the whole page, and the keyboard goes away.
    func testAskingThePlannerAgain() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("plannerCard").tap()
        app.buttons["Plan my whole day"].tap()
        XCTAssertTrue(app.buttons["Save as a list"].waitForExistence(timeout: 10))
        let field = find("plannerInput")
        field.tap()
        field.typeText("And if it rains?\n")
        let question = app.staticTexts["And if it rains?"], title = app.navigationBars.firstMatch
        XCTAssertTrue(question.waitForExistence(timeout: 10))
        keep("33 A second question", after: 3)
        XCTAssertGreaterThanOrEqual(question.frame.minY, title.frame.maxY)
        XCTAssertLessThan(question.frame.minY, title.frame.maxY + 60)
        XCTAssertFalse(app.keyboards.firstMatch.exists)

        // A place opened with the keyboard up. Back from it, the text field is at the bottom again, and then above the keyboard.
        field.tap()
        let stops = app.buttons.containing(.staticText, identifier: "Carmo Convent")
        stops.element(boundBy: stops.count - 1).tap()   // in the new answer, because the old one is off the screen
        _ = find("placePage")
        title.buttons.firstMatch.tap()
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 1.5)   // until the page has slid away
        XCTAssertGreaterThan(field.frame.maxY, app.frame.maxY - 200, "there's a gap as tall as the keyboard")
        field.tap()
        keep("34 Back in the planner", after: 2)
        let keyboard = app.keyboards.firstMatch   // there's none on screen when the Simulator uses the Mac's
        if keyboard.exists { XCTAssertLessThanOrEqual(field.frame.maxY, keyboard.frame.minY) }
        field.typeText("x")   // fails when it can't be typed in
    }

    func testSaved() {
        launch("-skipSetup")
        app.tabBars.buttons["Saved"].tap()
        _ = find("saved")
        keep("40 Saved", after: 3)
        app.buttons["New list"].tap()
        let name = app.alerts.textFields.firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        name.tap()
        name.typeText("Rainy days")
        keep("42 A new list")
        app.alerts.buttons["Create"].tap()
        XCTAssertTrue(app.staticTexts["Rainy days"].waitForExistence(timeout: 10))
        app.staticTexts["Lisbon weekend"].tap()
        keep("41 List", after: 2)
    }

    func testSearch() {
        launch("-skipSetup")
        app.tabBars.buttons["Search"].tap()
        keep("50 Search", after: 2)
        app.buttons["Cities"].tap()
        _ = find("cityPicker")
        app.staticTexts["Rome"].tap()
        XCTAssertTrue(app.staticTexts["Colosseum"].waitForExistence(timeout: 10), "Discover doesn't show Rome")
        keep("51 Rome in Discover", after: 4)
    }

    func testSettings() {
        launch("-skipSetup")
        find("profile").tap()
        _ = find("settings")
        keep("60 Settings")
        app.buttons["World Guide Plus"].tap()
        _ = find("paywall")
        keep("61 Plus")
    }

    /// Only opens the sheet that asks. Nothing is deleted.
    func testDeleteAccountSheet() {
        launch("-skipSetup")
        find("profile").tap()
        _ = find("settings")
        reach(app.buttons["Delete account and data"]).tap()
        _ = find("deleteAccount")
        keep("62 Delete account")
    }

    func testHotPlacesAndEvents() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("hotNow").tap()
        _ = find("hotPage")
        keep("90 Hot right now", after: 3)
        app.navigationBars.buttons.firstMatch.tap()   // back to Discover
        find("whatsOn").tap()
        _ = find("eventsPage")
        keep("91 What's on")
        // The kinds of events once slipped down over the first one. Which one that is depends on the time of day.
        let events = ["Tile Painting Class", "Sunset Drinks", "Karaoke Night"]
            .map { app.buttons.containing(.staticText, identifier: $0).firstMatch }.filter { $0.exists }
        XCTAssertLessThanOrEqual(app.buttons["Karaoke"].frame.maxY, try XCTUnwrap(events.map { $0.frame.minY }.min()))
        app.buttons.containing(.staticText, identifier: "Karaoke Night").firstMatch.tap()
        _ = find("eventSheet")
        keep("92 An event")
        find("addToCalendar").tap()
        // Its name stands in a text field on iOS 26 and in a text view on iOS 27.
        let name = app.descendants(matching: .any).matching(NSPredicate(format: "value == 'Karaoke Night'")).firstMatch
        XCTAssertTrue(name.waitForExistence(timeout: 30), "iOS's page for a new event stays empty")
        keep("93 Add to Calendar", after: 3)
    }

    func testHeatAndEventsOnAPlacesPage() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("hotNow").tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placeHeat")
        keep("94 Why a place is hot", after: 3)
        app.buttons["How this works"].tap()
        keep("95 How the meter works")
        app.terminate()

        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("whatsOn").tap()
        app.buttons.containing(.staticText, identifier: "Karaoke Night").firstMatch.tap()
        find("eventSheet").buttons["Guide"].tap()
        _ = find("placePage")
        keep("96 A bar's own page", after: 3)
    }

    /// Temporary: looks that iOS 27 may draw differently.
    func testTemporaryLooks() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        _ = find("discover")
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        func pullUp(_ points: CGFloat) {
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -points)), withVelocity: .slow, thenHoldForDuration: 0.3)
        }
        pullUp(120)
        keep("T1 Discover, scrolled a little", after: 3)
        pullUp(150)
        keep("T2 Discover, scrolled more", after: 2)
        pullUp(-300)
        find("whatsOn").tap()
        _ = find("eventsPage")
        pullUp(150)
        keep("T3 What's on, scrolled")
        app.navigationBars.buttons.firstMatch.tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placePage")
        pullUp(120)
        keep("T4 Place, scrolled a little", after: 2)
        pullUp(-200)
        keep("T7 Place, after pulling it down", after: 2)
        app.terminate()

        launch("-skipSetup")
        app.tabBars.buttons["Search"].tap()
        pullUp(200)
        keep("T5 Search, scrolled", after: 2)
        app.tabBars.buttons["Map"].tap()
        app.tabBars.buttons["Search"].tap()
        keep("T6 Search, back from another tab", after: 2)
    }

    func testLookingAVenueUp() {
        launch("-skipSetup")
        app.tabBars.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Brasileira\n")
        app.buttons.containing(.staticText, identifier: "Café A Brasileira").firstMatch.tap()
        _ = find("placePage")
        let lookUp = reach(find("findEvents"))
        keep("97 A café with nothing known yet")
        lookUp.tap()
        XCTAssertTrue(app.staticTexts["Fado by the window"].waitForExistence(timeout: 10))
        keep("98 What the search found")
    }

    func testWalkMode() {
        launch("-skipSetup")
        find("walkButton").tap()
        _ = find("walkMode")
        keep("80 Walk mode")
        app.swipeUp()
        keep("81 Walk mode, further down")
        reach(app.descendants(matching: .any)["recentAlerts"].firstMatch).tap()
        keep("82 Recent alerts")
    }

    /// The whole thing: turn it on, put the phone away, walk through Lisbon, get an alert, tap it.
    /// Demo mode makes up the places. The location, the background and the alert are iOS's own.
    func testAWalkBringsAnAlert() {
        let phone = XCUIDevice.shared, springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        func stand(at latitude: Double) { phone.location = XCUILocation(location: CLLocation(latitude: latitude, longitude: -9.1406)) }
        var latitude = 38.7090   // Carmo Convent is 330 m north, and nothing else is close
        stand(at: latitude)
        launch("-skipSetup")
        find("walkButton").tap()
        find("walkSwitch").switches.firstMatch.tap()
        let status = app.descendants(matching: .any)["walkStatus"].firstMatch
        for _ in 0..<15 where !status.waitForExistence(timeout: 2) {   // a slow Mac takes a while to ask
            for allow in ["Allow", "Allow While Using App"] where springboard.buttons[allow].exists { springboard.buttons[allow].tap() }
        }
        XCTAssertTrue(status.exists, "Walk mode didn't turn on")
        keep("83 Walk mode on", after: 3)

        phone.press(.home)
        let alert = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Carmo Convent'")).firstMatch
        while latitude < 38.7120, !alert.waitForExistence(timeout: 1) {
            latitude += 0.0000135   // 1.5 meters
            stand(at: latitude)
        }
        keep("84 An alert", after: 0)
        func spot(_ x: Double, _ y: Double) -> XCUICoordinate { springboard.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
        spot(0.5, 0.1).tap()   // where the banner is
        if !app.wait(for: .runningForeground, timeout: 4) {
            // iOS takes a banner away after a few seconds. From then on it's in Notification Center.
            spot(0.3, 0).press(forDuration: 0.1, thenDragTo: spot(0.3, 0.8))
            XCTAssertTrue(alert.waitForExistence(timeout: 10), "walked past Carmo Convent without an alert")
            alert.tap()
        }
        _ = find("placePage")
        keep("85 The alert's guide", after: 2)
    }

    func testCityPicker() {
        launch("-skipSetup")
        find("cityButton").tap()
        _ = find("cityPicker")
        keep("70 Cities")
        app.staticTexts["Rome"].tap()
        keep("71 Rome on the map", after: 4)
    }

    /// Apple's own accessibility checks. Something without a name, or too small to tap, fails the test.
    /// The checks for contrast and large text judge a picture of the screen. They also object to text
    /// that's under the tab bar and to iOS's own gray, so what they say is kept as a list to read.
    /// ColorTests measures our own colors exactly.
    func testAccessibility() throws {
        continueAfterFailure = true   // so it lists everything it finds, on every screen
        let certain: XCUIAccessibilityAuditType = [.sufficientElementDescription, .elementDetection, .hitRegion, .trait]
        var toRead: [String] = []
        try onMainScreens { screen in
            try audit { issue in
                let name = issue.element?.label ?? "?"
                // How far the narration has come may be a thin line, because there's nothing to tap.
                if certain.contains(issue.auditType) { return issue.auditType == .hitRegion && issue.element?.elementType == .progressIndicator }
                toRead.append("\(screen): \(issue.compactDescription): \(name)")
                return true
            }
        }
        let list = XCTAttachment(string: toRead.joined(separator: "\n"))
        list.name = "Accessibility findings to read"
        list.lifetime = .keepAlways
        add(list)
    }

    /// On a busy Mac Apple's checks can run out of time. That says nothing about the screen, so they start over.
    private func audit(_ isFine: @escaping (XCUIAccessibilityAuditIssue) throws -> Bool) throws {
        for tries in 1... {
            do { return try app.performAccessibilityAudit(isFine) }
            catch let error as NSError where error.domain.hasSuffix("accessibilityAudit") && tries < 3 {}
        }
    }

    /// The map is left out: its pins and street names are Apple's.
    private func onMainScreens(_ check: (_ screen: String) throws -> Void) throws {
        func look(at screen: String) throws {
            Thread.sleep(forTimeInterval: 1.5)
            try check(screen)
        }
        launch("-skipSetup")
        for tab in ["Saved", "Discover"] {
            app.tabBars.buttons[tab].tap()
            try look(at: tab)
        }
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placePage")
        try look(at: "Place page")
        find("listen").tap()
        find("nowPlaying").tap()
        _ = find("player")
        try look(at: "Player")
        launch("-skipSetup")   // Search hides the other tabs, so it comes last, on its own
        app.tabBars.buttons["Search"].tap()
        try look(at: "Search")
    }
}
