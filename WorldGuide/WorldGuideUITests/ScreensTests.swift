import CoreLocation
import Vision
import XCTest

/// Walks through every screen in demo mode and keeps a picture of each. Nothing here touches the
/// network, an account or an API key.
@MainActor
final class ScreensTests: XCTestCase {
    private var app: XCUIApplication!
    /// The home screen, notifications and iOS's questions.
    private lazy var springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    override func setUp() async throws {
        continueAfterFailure = false
        // The blue dot, where demo mode says it is.
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 38.7110, longitude: -9.1398))
    }

    private func launch(_ extra: String..., walkFile: String? = nil, journeyFile: URL? = nil) {
        app = XCUIApplication()
        app.launchArguments = ["-demo"] + extra
        app.launchEnvironment["WALK_FILE"] = walkFile
        app.launchEnvironment["JOURNEY_FILE"] = journeyFile?.path
        // On a busy Mac the simulated iPhone can stand still for minutes while its own libraries write their log,
        // and the app with it, until Xcode gives up.
        app.launchEnvironment["OS_ACTIVITY_MODE"] = "disable"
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
    /// flick can shoot past a button near the top of a long page. `step` is a share of the screen. With `bar`, all of it
    /// has to be above that, because a tap at the screen's lower edge can miss.
    private func reach(_ element: XCUIElement, step: Double = 0.4, above bar: XCUIElement? = nil) -> XCUIElement {
        let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7))
        let end = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7 - step))
        for _ in 0..<40 {
            if element.isHittable, bar.map({ element.frame.maxY < $0.frame.minY }) ?? true { break }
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
        // Until it stands above the tab bar. At the screen's lower edge a tap can miss it, and where the page
        // comes to rest depends on the events, so on the time of day.
        let tabBar = app.tabBars.firstMatch
        for _ in 0..<90 {
            if ending.isHittable && ending.frame.maxY < tabBar.frame.minY { break }
            start.press(forDuration: 0.02, thenDragTo: end)
            let now = try heights()
            for (name, y) in now { XCTAssertLessThan(y, lastSeen[name, default: .infinity] + 1, "The page jumped back at \(name)") }
            lastSeen.merge(now) { $1 }   // also those that have left the screen, or a jump of a whole screen goes unnoticed
        }
        // iOS gets this line twice, once for the big title and once for this small one.
        XCTAssertEqual(app.navigationBars.staticTexts.matching(NSPredicate(format: "label == 'Around you'")).count, 1)
        ending.tap()
        XCTAssertTrue(app.navigationBars["What are you into?"].waitForExistence(timeout: 10), "Discover doesn't answer")
    }

    /// How far down Discover's titles and events are, the ones in view.
    private func heights() throws -> [String: CGFloat] {
        let names = ["Hot right now", "What’s on", "Tile Painting Class", "Sunset Drinks", "Riverside Lights", "Karaoke Night",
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
        app.terminate()

        // The same place before anyone has opened it. Looking at its card has no guide written, because that takes tokens.
        launch("-skipSetup", "-noHeadStart")
        app.tabBars.buttons["Discover"].tap()
        let convent = app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch
        XCTAssertTrue(convent.waitForExistence(timeout: 10))
        convent.press(forDuration: 3)
        let show = app.buttons["Show on map"]
        XCTAssertTrue(show.waitForExistence(timeout: 5), "the menu didn't open")
        show.tap()
        let card = find("previewCard")
        keep("06 A place without a guide on the map", after: 3)
        XCTAssertTrue(card.label.contains("Opening it can take up to 17 tokens"), "it says \(card.label)")
    }

    /// The map and Discover start with well-known places. Google takes tokens, so it's only asked after a tap.
    func testAskingGoogleForMore() {
        let file = journeyFile()
        launch("-skipSetup", journeyFile: file)
        let search = app.buttons["searchHere"]
        XCTAssertFalse(search.waitForExistence(timeout: 5), "the first map has enough places")
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.35))
        for _ in 0..<4 where !search.exists {
            from.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.6, dy: 0.7)))
            _ = search.waitForExistence(timeout: 3)
        }
        keep("07 Search this area")
        search.tap()
        XCTAssertTrue(search.waitForNonExistence(timeout: 10), "the tap didn't get to the button")
        app.buttons["Drinks"].firstMatch.tap()   // no bar is well known, so this asks Google right away
        keep("08 Drinks on the map", after: 3)

        app.tabBars.buttons["Discover"].tap()
        let more = reach(app.buttons["findMore-drinks"], step: 0.2, above: app.tabBars.firstMatch)
        keep("15 A row that asks Google")
        more.tap()
        XCTAssertTrue(app.staticTexts["Pavilhão Chinês"].waitForExistence(timeout: 10), "Google wasn't asked")
        keep("16 What Google found", after: 3)
        let noted = journeys(in: file) { $0.last?.names.contains("discover.more_tapped drinks") == true }.last?.names ?? []
        XCTAssertEqual(noted.filter { $0.contains("searched") || $0.contains("more_tapped") }, ["map.area_searched", "discover.more_tapped drinks"])
        app.terminate()

        launch("-skipSetup", "-noTokens")
        app.buttons["Food"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Not enough tokens left"].waitForExistence(timeout: 10))
        keep("09 No tokens for Google")
        app.buttons["See your tokens"].tap()
        _ = find("tokens")
    }

    /// Every new spot on a ride would take tokens, for as long as a page is open. So Google waits for a tap there.
    func testAPageThatStaysOpenOnARide() {
        launch("-skipSetup", "-ride")
        app.tabBars.buttons["Discover"].tap()
        reach(app.descendants(matching: .any)["Where to drink"].firstMatch, step: 0.2, above: app.tabBars.firstMatch).tap()
        _ = find("interestPage")
        let bar = app.staticTexts["Pavilhão Chinês"], more = app.buttons["Find more"], first = app.buttons["Find places"]
        XCTAssertTrue(bar.waitForExistence(timeout: 10), "no bar is well known, so opening the page asks Google")
        XCTAssertFalse(more.exists || first.exists)

        func ride() {
            XCUIDevice.shared.press(.home)
            for _ in 0..<20 where app.state == .runningForeground { Thread.sleep(forTimeInterval: 0.5) }
            app.activate()
        }
        ride()
        XCTAssertTrue(more.waitForExistence(timeout: 10), "Google was asked without a tap")
        XCTAssertTrue(bar.exists, "it's still close")
        XCTAssertTrue(app.staticTexts["Places and ratings from Wikipedia and Google Maps"].exists)
        keep("17 A page after a ride")
        ride()
        XCTAssertTrue(first.waitForExistence(timeout: 10), "there's no way to ask Google")
        XCTAssertFalse(bar.exists, "it's six kilometers away")
        keep("18 A page with nothing after a ride")
        first.tap()
        XCTAssertTrue(bar.waitForExistence(timeout: 10), "the tap didn't get to Google")
    }

    func testPlanner() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("plannerCard").tap()
        _ = find("planner")
        keep("30 Planner")
        app.buttons["Plan my whole day"].tap()
        XCTAssertTrue(app.buttons["savePlan"].waitForExistence(timeout: 10))
        keep("31 Plan", after: 3)
        app.buttons["savePlan"].tap()
        app.buttons["Show"].tap()
        keep("32 Plan saved as a list", after: 2)
    }

    /// A new question goes up to the title, so its answer has the whole page, and the keyboard goes away.
    func testAskingThePlannerAgain() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("plannerCard").tap()
        app.buttons["Plan my whole day"].tap()
        XCTAssertTrue(app.buttons["savePlan"].waitForExistence(timeout: 10))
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
        app.buttons.containing(.staticText, identifier: "Calouste Gulbenkian Museum").firstMatch.tap()   // only the new answer has it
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
        find("tokensRow").tap()
        _ = find("tokens")
        keep("63 Tokens")
        app.navigationBars["Tokens"].buttons.firstMatch.tap()   // back to Settings
        app.buttons["World Guide Plus"].tap()
        _ = find("paywall")
        keep("61 Plus")
    }

    /// Someone whose free days are over sees both plans, takes the smaller one, and then buys extra tokens.
    func testPlansAndTokens() {
        launch("-skipSetup", "-daysUsed", "-shop")
        app.tabBars.buttons["Discover"].tap()
        let card = find("needsPlan")
        keep("52 Discover after the free days", after: 3)
        card.tap()
        _ = find("paywall")
        let main = app.buttons["subscribe"]
        func expect(_ words: String, line: UInt = #line) {
            let isSaid = main.waitForExistence(timeout: 10) && main.wait(for: \.label, toEqual: words, timeout: 10)
            XCTAssertTrue(isSaid, "it says \(main.exists ? main.label : "nothing")", line: line)
        }
        expect("Subscribe for $4.99 a month")
        keep("53 Both plans")
        for (plan, price) in [("World Guide Pro", "$9.99"), ("World Guide Plus", "$4.99")] {
            app.buttons.containing(.staticText, identifier: plan).firstMatch.tap()
            expect("Subscribe for \(price) a month")
        }
        main.tap()
        XCTAssertTrue(main.waitForNonExistence(timeout: 10), "the page didn't close")
        XCTAssertTrue(card.waitForNonExistence(timeout: 10), "with a plan, the area is looked up")

        find("profile").tap()
        find("tokensRow").tap()
        _ = find("tokens")
        let pack = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "500 extra tokens")).firstMatch
        XCTAssertTrue(pack.waitForExistence(timeout: 10))
        keep("54 Tokens with Plus")
        pack.tap()
        let more = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "and 750 extra")).firstMatch
        XCTAssertTrue(more.waitForExistence(timeout: 15), "250 to start with, and the 500 that were bought")
        find("largerPlan").tap()
        expect("Change to Pro for $9.99 a month")
        keep("55 From Plus to Pro")
    }

    /// Someone who has used up this month's tokens reads why nothing new gets made, wherever that happens.
    func testWithoutTokens() {
        launch("-skipSetup", "-noTokens")
        app.tabBars.buttons["Discover"].tap()
        find("plannerCard").tap()
        _ = find("planner")
        app.buttons["Plan my whole day"].tap()
        let link = app.buttons["See your tokens"]
        XCTAssertTrue(link.waitForExistence(timeout: 10))
        keep("66 The planner without tokens")
        link.tap()
        _ = find("tokens")
        keep("65 No tokens left")
        app.terminate()

        launch("-skipSetup", "-noTokens")
        app.tabBars.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Brasileira\n")
        app.buttons.containing(.staticText, identifier: "Café A Brasileira").firstMatch.tap()
        _ = find("placePage")
        keep("67 A place without a guide", after: 3)
        reach(find("findEvents"), step: 0.18).tap()
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Not enough tokens left")).firstMatch
        XCTAssertTrue(answer.waitForExistence(timeout: 10))
        app.swipeUp()   // to the end of the page, or the tab bar can lie over the button
        keep("68 Neither its events nor its guide")
        find("guideFailed").buttons["See your tokens"].tap()
        _ = find("tokens")
    }

    /// Someone's first look at the app. Every tap has to be noted, in this order and on the right screen (docs/funnels.md).
    func testStepsAreNoted() throws {
        let file = journeyFile()
        launch(journeyFile: file)
        let setup = find("setup")
        find("setupNext").tap()
        find("setupNext").tap()
        setup.buttons["Coffee"].tap()
        find("setupNext").tap()
        setup.buttons["Not now"].tap()
        XCTAssertTrue(setup.wait(for: \.exists, toEqual: false, timeout: 10), "setup is still there")

        app.buttons["Food"].firstMatch.tap()
        XCTAssertTrue(dragMap(notedIn: file), "moving the map isn't noted")

        app.tabBars.buttons["Discover"].tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = find("placePage")
        find("favorite").tap()
        app.buttons["Add to list"].firstMatch.tap()
        _ = find("newListName")
        app.buttons["Create"].tap()
        app.buttons["Done"].tap()
        find("listen").tap()
        find("nowPlaying").tap()
        _ = find("player")
        app.buttons["Close"].firstMatch.tap()

        app.tabBars.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Brasileira\n")
        app.buttons.containing(.staticText, identifier: "Café A Brasileira").firstMatch.tap()
        _ = find("placePage")
        app.buttons["Share"].firstMatch.tap()   // last, because iOS's sheet covers everything

        let journey = try XCTUnwrap(journeys(in: file) { $0.last?.names.contains("place.shared") == true }.last)
        let list = XCTAttachment(string: journey.waiting.map { "\($0.n). \($0.at) s, \($0.screen ?? "-"): \($0.name)" }.joined(separator: "\n"))
        list.name = "Noted steps"
        list.lifetime = .keepAlways
        add(list)
        XCTAssertEqual(journey.began, "new")
        XCTAssertEqual(journey.waiting.map(\.n), Array(1...journey.waiting.count))
        XCTAssertEqual(journey.waiting.map(\.at), journey.waiting.map(\.at).sorted())

        // Others come in between, such as "place.guide_shown", whenever they happen.
        var rest = journey.waiting[...]
        for (screen, name) in [
            ("setup_welcome", "app.opened"), ("setup_welcome", "setup.started"), ("setup_location", "setup.location_continued"),
            ("setup_interests", "interests.added coffee"), ("setup_interests", "setup.interests_continued"),
            ("setup_walk", "setup.finished not_now"), ("map", "map.filter_on food"), ("map", "map.moved"), ("map", "tab.tapped discover"),
            ("discover", "place.opened"), ("place", "favorite.added"), ("place", "list.picker_opened"), ("list_picker", "list.created"),
            ("list_picker", "list.place_added"), ("list_picker", "screen.closed"), ("place", "listen.tapped"), ("place", "listen.player_opened"),
            ("player", "screen.closed"), ("place", "tab.tapped search"), ("search", "search.typed"), ("search", "search.submitted"),
            ("search", "place.opened result"), ("place", "place.shared"),
        ] {
            let step = try XCTUnwrap(rest.first { $0.name == name || $0.step == name }, "\(name) is missing, or came too early")
            XCTAssertEqual(step.screen, screen, name)
            rest = rest.drop { $0.n <= step.n }
        }
        for name in ["map.places_shown", "place.guide_shown", "search.found 1"] {
            XCTAssertTrue(journey.names.contains(name), "\(name) is missing")
        }
    }

    /// The switch in Settings forgets what was noted, and the app starts anew when it's turned on again.
    func testTurningStepsOff() throws {
        let file = journeyFile()
        launch("-skipSetup", journeyFile: file)
        find("profile").tap()
        _ = find("settings")
        _ = reach(app.buttons["Delete account and data"], step: 0.2)   // the last row there, so the switch is in full view too
        keep("69 Privacy in Settings")
        let before = journeys(in: file) { $0.last?.names.contains("settings.opened") == true }
        XCTAssertEqual(before.last?.names.contains("settings.opened"), true, "nothing was noted")
        XCTAssertEqual(before.last?.names.contains("map.moved"), false, "nobody has touched the map")

        let toggle = find("sharesSteps").switches.firstMatch
        toggle.tap()
        let off = journeys(in: file) { $0.last?.isForgotten == true }
        XCTAssertEqual(off.map(\.isForgotten), [true])
        XCTAssertEqual(off.flatMap(\.names), [])

        toggle.tap()
        let on = journeys(in: file) { $0.last?.isForgotten == false }
        XCTAssertEqual(on.last?.began, "update")
        XCTAssertEqual(on.last?.names, ["settings.steps_on"])
        XCTAssertNotEqual(on.last?.id, before.last?.id)
    }

    /// MapKit says "by the user" also when the app has moved the map or the phone was turned, so the app has a rule of its own.
    func testOnlyPeopleMoveTheMap() {
        let file = journeyFile()
        launch("-skipSetup", journeyFile: file)
        app.buttons["Hot"].firstMatch.tap()   // goes to where they all fit in
        keep("07 Hot places on the map", after: 2)
        app.buttons["Hot right now"].firstMatch.tap()   // closes them
        find("cityButton").tap()
        _ = find("cityPicker")
        app.staticTexts["Rome"].tap()
        Thread.sleep(forTimeInterval: 2)
        app.buttons["Show my location"].tap()
        Thread.sleep(forTimeInterval: 2)
        XCUIDevice.shared.orientation = .landscapeLeft
        Thread.sleep(forTimeInterval: 2)
        XCUIDevice.shared.orientation = .portrait
        Thread.sleep(forTimeInterval: 3)
        let names = journeys(in: file) { $0.last?.names.contains("map.located") == true }.last?.names ?? []
        XCTAssertTrue(names.contains("map.located"), "nothing was noted")
        XCTAssertFalse(names.contains("map.moved"), "nobody has touched the map: \(names)")
        XCTAssertTrue(dragMap(notedIn: file), "moving the map isn't noted")
    }

    /// Drags the map until the app has noted it. On a busy Mac, the simulated iPhone sometimes misses the finger.
    private func dragMap(notedIn file: URL) -> Bool {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.5))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.4))
        for _ in 0..<3 {
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.1)
            let found = journeys(in: file) { $0.last?.names.contains("map.moved") == true }
            if found.last?.names.contains("map.moved") == true { return true }
        }
        return false
    }

    /// What the app has noted, the way it saves it (`JourneyLog`).
    private struct NotedJourney: Decodable {
        struct Step: Decodable {
            let n, at: Int
            let screen: String?
            let step: String
            let detail: String?
            /// "map.filter_on food"
            var name: String { [step, detail].compactMap(\.self).joined(separator: " ") }
        }
        let id, began: String
        let waiting: [Step]
        let isForgotten: Bool
        var names: [String] { waiting.map(\.name) }
    }

    /// The simulated iPhone's /tmp is the Mac's, so the app and this test both reach it.
    private func journeyFile() -> URL {
        let file = URL(filePath: "/tmp/journey-\(UUID().uuidString).json")
        addTeardownBlock { try? FileManager.default.removeItem(at: file) }
        return file
    }

    /// Reads the file until it's as expected, because the app saves it a second after a step. For ten seconds at most.
    private func journeys(in file: URL, until isReady: ([NotedJourney]) -> Bool) -> [NotedJourney] {
        var found: [NotedJourney] = []
        for _ in 0..<40 {
            found = (try? JSONDecoder().decode([NotedJourney].self, from: Data(contentsOf: file))) ?? found
            if isReady(found) { break }
            Thread.sleep(forTimeInterval: 0.25)
        }
        return found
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
        // iOS draws this page itself, in a process of its own. On a busy test Mac that can take longer than half a minute.
        XCTAssertTrue(name.waitForExistence(timeout: 120), "iOS's page for a new event stays empty")
        keep("93 Add to Calendar", after: 3)
    }

    func testHeatAndEventsOnAPlacesPage() {
        launch("-skipSetup")
        app.tabBars.buttons["Discover"].tap()
        find("hotNow").tap()
        app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch.tap()
        _ = reach(app.staticTexts["Found by AI on"], step: 0.18)   // the card's last line, so all of it is in the picture
        keep("94 Why a place is hot", after: 3)
        app.buttons["How this works"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "AI searches the web"))
            .firstMatch.waitForExistence(timeout: 10))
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

    func testLookingAVenueUp() {
        launch("-skipSetup")
        app.tabBars.buttons["Search"].tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        field.tap()
        field.typeText("Brasileira\n")
        app.buttons.containing(.staticText, identifier: "Café A Brasileira").firstMatch.tap()
        _ = find("placePage")
        let lookUp = reach(find("findEvents"), step: 0.18)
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
        reach(app.staticTexts["Kinds of places"]).tap()
        keep("80 Walk mode, kinds of places")
        app.navigationBars["Kinds of places"].buttons.firstMatch.tap()
        app.swipeUp()
        keep("81 Walk mode, further down")
        reach(app.descendants(matching: .any)["recentAlerts"].firstMatch).tap()
        keep("82 Recent alerts")
    }

    /// The button on the map shows whether alerts can come, and its menu changes that.
    func testPausingWalkMode() {
        // Nothing is close here. The other tests stand 130 m from Carmo Convent, so its alert would come in as soon as
        // the alerts are resumed, and the banner covers the button for some seconds.
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 38.7090, longitude: -9.1406))
        launch("-skipSetup")
        turnOnWalkMode()
        app.buttons["Close"].firstMatch.tap()
        let button = find("walkButton")
        func check(_ value: String, line: UInt = #line) {
            let shows = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", value), object: button)
            XCTAssertEqual(XCTWaiter.wait(for: [shows], timeout: 5), .completed, "it says \(button.value ?? "nothing")", line: line)
        }
        func choose(_ item: String) {
            // Longer than it takes: when the app is busy for half a second just then, a press of a second counts as a
            // tap and opens the screen instead, which has buttons to pause and go on too. Only the menu has this one.
            button.press(forDuration: 3)
            XCTAssertTrue(app.buttons["Turn off Walk mode"].waitForExistence(timeout: 5), "the menu didn't open")
            app.buttons[item].tap()
        }
        check("On")
        choose("Pause for an hour")
        check("Paused")
        keep("86 Walk mode paused")
        choose("Resume alerts")
        check("On")
        choose("Turn off Walk mode")
        check("Off")
    }

    /// iOS asks about notifications and the location only the first time.
    private func turnOnWalkMode() {
        find("walkButton").tap()
        find("walkSwitch").switches.firstMatch.tap()
        let status = app.descendants(matching: .any)["walkStatus"].firstMatch
        for _ in 0..<15 {   // a slow Mac takes a while to ask
            if status.waitForExistence(timeout: 2) { break }
            for allow in ["Allow", "Allow While Using App"] where springboard.buttons[allow].exists { springboard.buttons[allow].tap() }
        }
        XCTAssertTrue(status.exists, "Walk mode didn't turn on")
    }

    /// The whole thing: turn it on, put the phone away, walk through Lisbon, get an alert, tap it.
    /// Demo mode makes up the places. The location, the background and the alert are iOS's own.
    func testAWalkBringsAnAlert() {
        let phone = XCUIDevice.shared
        func stand(at latitude: Double) { phone.location = XCUILocation(location: CLLocation(latitude: latitude, longitude: -9.1406)) }
        var latitude = 38.7090   // Carmo Convent is 330 m north, and nothing else is close
        stand(at: latitude)
        launch("-skipSetup")
        turnOnWalkMode()
        keep("83 Walk mode on", after: 3)

        phone.press(.home)
        let alert = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Carmo Convent'")).firstMatch
        while latitude < 38.7120, !alert.waitForExistence(timeout: 1) {
            latitude += 0.0000135   // 1.5 meters
            stand(at: latitude)
        }
        keep("84 An alert", after: 0)

        // The banner goes away after a few seconds, often before a slow Mac can tap it. From then on the
        // alert waits in Notification Center. Now and then iOS doesn't notice a finger that comes from
        // the edge of the screen, so it's pulled down again from the icons.
        for _ in 0..<20 where alert.exists { Thread.sleep(forTimeInterval: 1) }
        let icons = springboard.descendants(matching: .any)["Home screen icons"].firstMatch
        for from in [springboard, icons, springboard] where !alert.waitForExistence(timeout: 3) && from.exists {
            func spot(_ y: Double) -> XCUICoordinate { from.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: y)) }
            spot(0).press(forDuration: 0.1, thenDragTo: spot(0.8))
        }
        XCTAssertTrue(alert.waitForExistence(timeout: 3), "walked past Carmo Convent without an alert")
        // There, it can lie in a stack with a notice of iOS's own, and the first tap only unfolds that. Another tap
        // sometimes only uncovers an "Open" button beside the alert.
        let open = springboard.buttons["Open"].firstMatch
        for _ in 0..<3 where app.state != .runningForeground && alert.waitForExistence(timeout: 3) {
            if !open.exists { alert.tap() }
            // iOS 27 takes the button back within 3 seconds, and waitForExistence only looks once a second.
            for _ in 0..<6 where app.state != .runningForeground {
                guard let there = frameOfOpenButton() else { Thread.sleep(forTimeInterval: 0.2); continue }
                springboard.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: there.midX, dy: there.midY)).tap()
                break
            }
            if app.wait(for: .runningForeground, timeout: 10) { break }
            keep("84 The alert after a tap", after: 0)
            let words = XCTAttachment(string: springboard.debugDescription)
            words.name = "App UI hierarchy after a tap"   // what-was-on-screen.py puts it into the log
            add(words)
        }
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 10), "tapping the alert didn't open the app")
        XCTAssertTrue(find("placePage").staticTexts["Carmo Convent"].waitForExistence(timeout: 10), "it opened another place")
        keep("85 The alert's guide", after: 2)
    }

    /// Where the "Open" button beside an alert is, or nil when there's none. Asking iOS for a button that isn't there takes
    /// 2.5 seconds, so this looks through a picture of everything instead.
    private func frameOfOpenButton() -> CGRect? {
        func look(at element: any XCUIElementSnapshot) -> CGRect? {
            if element.elementType == .button, [element.label, element.identifier].contains("Open") { return element.frame }
            for child in element.children { if let frame = look(at: child) { return frame } }
            return nil
        }
        return (try? springboard.snapshot()).flatMap(look)
    }

    /// Someone swipes the app away during a walk. A notice says that the alerts have stopped, and opening
    /// the app again carries on.
    func testClosingTheAppDuringAWalk() {
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 38.7090, longitude: -9.1406))
        launch("-skipSetup", walkFile: "walk-\(UUID().uuidString).json")
        turnOnWalkMode()

        func spot(_ y: Double) -> XCUICoordinate { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        let card = springboard.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'card:com.cole.WorldGuide:'")).firstMatch
        // The app has a card while it's in front too, as large as the screen. In the switcher it begins lower down.
        func isOpen() -> Bool { card.exists && card.frame.minY > 0 }
        for _ in 0..<3 where !isOpen() {   // iOS doesn't always notice a finger that comes from the edge
            spot(0.999).press(forDuration: 0.1, thenDragTo: spot(0.5), withVelocity: .slow, thenHoldForDuration: 1)
            Thread.sleep(forTimeInterval: 1)
        }
        XCTAssertTrue(isOpen(), "the app switcher didn't open")
        keep("87 The app switcher", after: 0)
        for _ in 0..<3 where isOpen() {
            card.swipeUp(velocity: .fast)
            Thread.sleep(forTimeInterval: 1)
        }
        let notice = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Walk mode stopped'")).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 15), "nothing said that the alerts have stopped")
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 10))
        keep("88 Walk mode stopped", after: 0)

        app.launch()
        let button = find("walkButton")
        XCTAssertEqual(button.value as? String, "On")
        button.tap()
        let line = app.staticTexts["walkStatus"].firstMatch   // the symbol next to it has the same name
        XCTAssertTrue(line.waitForExistence(timeout: 10))
        // A new position, because Walk mode doesn't go by an old one, and the Simulator may only have that.
        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 38.7091, longitude: -9.1406))
        let isLooking = XCTNSPredicateExpectation(predicate: NSPredicate(format: "label == 'Looking around you'"), object: line)
        XCTAssertEqual(XCTWaiter.wait(for: [isLooking], timeout: 15), .completed, "it doesn't follow the location again: \(line.label)")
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
                if certain.contains(issue.auditType) {
                    if issue.auditType == .hitRegion && issue.element?.elementType == .progressIndicator { return true }
                    var found = "\(screen): \(issue.compactDescription): \(name)"
                    // Text that VoiceOver doesn't get is found in a picture too, and Apple doesn't say which.
                    if issue.auditType == .elementDetection {
                        let picture = try self.wordsInThePicture()
                        found += ". \(picture.report)"
                        if picture.onlyShowsThroughTheTabBar {
                            toRead.append(found)
                            return true
                        }
                    }
                    XCTFail(found)
                    return true
                }
                toRead.append("\(screen): \(issue.compactDescription): \(name)")
                return true
            }
        }
        let list = XCTAttachment(string: toRead.joined(separator: "\n"))
        list.name = "Accessibility findings to read"
        list.lifetime = .keepAlways
        add(list)
    }

    /// Reads the picture of the screen again and looks for each line's element: one at the same spot with
    /// the same words. `report` is every line with how far down it is, and the lines without an element.
    ///
    /// A page goes on behind the tab bar, and a row that's half under it shows through. Now and then Apple's
    /// check reads such a row and doesn't find its element, which the tab bar covers. That's what
    /// `onlyShowsThroughTheTabBar` means: there is such a row, and everything above the bar has its element.
    private func wordsInThePicture() throws -> (report: String, onlyShowsThroughTheTabBar: Bool) {
        let reading = VNRecognizeTextRequest()
        reading.recognitionLevel = .accurate   // .fast skips small gray text
        let picture = try XCTUnwrap(XCUIScreen.main.screenshot().image.cgImage)
        try VNImageRequestHandler(cgImage: picture).perform([reading])

        let window = try app.snapshot()
        var page: [XCUIElementSnapshot] = [], bar = CGRect.null
        func sort(_ element: XCUIElementSnapshot) {
            if element.elementType == .tabBar { bar = element.frame; return }
            page.append(element)
            // VoiceOver only says a button's own label. The texts inside it are there for tests, even hidden ones.
            if element.elementType != .button { element.children.forEach(sort) }
        }
        sort(window)

        func words(_ text: String) -> [String] {
            text.folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil).split { !$0.isLetter }.map(String.init)
        }
        /// A letter or two may be misread, and the end may be cut off.
        func isSame(_ read: String, _ word: String) -> Bool {
            word.hasPrefix(read) || Array(word).difference(from: Array(read)).count <= (read.count < 8 ? 2 : 4)
        }
        func says(_ element: XCUIElementSnapshot, _ read: [String], at place: CGRect) -> Bool {
            guard element.frame.intersects(place) else { return false }
            let own = words([element.label, element.value as? String ?? "", element.placeholderValue ?? ""].joined(separator: " "))
            return read.allSatisfy { read in own.contains { isSame(read, $0) } }
        }

        var lines: [String] = [], unnamed: [String] = []
        for result in (reading.results ?? []).sorted(by: { $0.boundingBox.maxY > $1.boundingBox.maxY }) {
            guard let line = result.topCandidates(1).first?.string else { continue }
            let box = result.boundingBox, size = window.frame.size   // Vision counts from the bottom, from 0 to 1
            let place = CGRect(x: box.minX * size.width, y: (1 - box.maxY) * size.height,
                               width: box.width * size.width, height: box.height * size.height)
            let entry = "\(Int((1 - box.maxY) * 100))% \(line)"
            lines.append(entry)
            var read = words(line)
            if box.maxX > 0.98 { _ = read.popLast() }   // the screen's edge cuts it off
            read.removeAll { $0.count < 4 || isSame($0, "maps") }   // such as the time, and Apple's name in its pictures
            if read.isEmpty || place.intersects(bar) { continue }   // the glass blurs what's under it too much to judge
            if !page.contains(where: { says($0, read, at: place) }) { unnamed.append(entry) }
        }
        // The search field lies on the bar's place too, so only a row or a text counts.
        let showsThrough = page.contains { [.button, .staticText].contains($0.elementType) && $0.frame.intersects(bar) }
        return ("In the picture: \(lines.joined(separator: " | ")). Without an element: \(unnamed.joined(separator: " | "))",
                showsThrough && unnamed.isEmpty)
    }

    /// On a busy Mac Apple's checks can run out of time. That says nothing about the screen, so they start over. Either the
    /// check itself gives up ("accessibilityAudit"), or Xcode stops waiting for it ("XCTFuture").
    private func audit(_ isFine: @escaping (XCUIAccessibilityAuditIssue) throws -> Bool) throws {
        for tries in 1... {
            do { return try app.performAccessibilityAudit(isFine) }
            catch let error as NSError where tries < 3 && ["accessibilityAudit", "XCTFuture"].contains(where: { error.domain.hasSuffix($0) }) {}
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
        launch("-skipSetup", "-plus", "-shop")
        find("profile").tap()
        find("tokensRow").tap()
        let plans = find("largerPlan")
        try look(at: "Tokens")
        plans.tap()
        _ = find("subscribe")
        try look(at: "Plans")
        launch("-skipSetup")   // Search hides the other tabs, so it comes last, on its own
        app.tabBars.buttons["Search"].tap()
        try look(at: "Search")
    }
}
