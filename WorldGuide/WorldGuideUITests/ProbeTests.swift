import CoreLocation
import XCTest

/// Temporary, not for main: which gestures outside the app work on GitHub's Macs, and what happens when
/// the app is closed during a walk.
@MainActor
final class ProbeTests: XCTestCase {
    private let phone = XCUIDevice.shared

    override func setUp() async throws { continueAfterFailure = true }

    private func note(_ text: String) {
        let note = XCTAttachment(string: text)
        note.name = "NOTE \(text)"
        note.lifetime = .keepAlways
        add(note)
    }

    private func look(_ name: String, _ springboard: XCUIApplication? = nil) {
        Thread.sleep(forTimeInterval: 1)
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
        guard let springboard else { return }
        let tree = XCTAttachment(string: springboard.debugDescription)
        tree.name = "TREE \(name)"
        tree.lifetime = .keepAlways
        add(tree)
    }

    private func pullDown(_ element: XCUIElement) {
        func spot(_ y: Double) -> XCUICoordinate { element.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: y)) }
        spot(0).press(forDuration: 0.1, thenDragTo: spot(0.8))
    }

    private func home() {
        phone.press(.home)
        Thread.sleep(forTimeInterval: 2)
    }

    private func newSpringboard() -> XCUIApplication { XCUIApplication(bundleIdentifier: "com.apple.springboard") }

    private func start(walkFile: String? = nil) -> XCUIApplication {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup"]
        if let walkFile { app.launchEnvironment["WALK_FILE"] = walkFile }
        app.launch()
        return app
    }

    private func turnOnWalkMode(_ app: XCUIApplication) {
        let springboard = newSpringboard()
        let button = app.descendants(matching: .any)["walkButton"].firstMatch
        _ = button.waitForExistence(timeout: 15)
        button.tap()
        let toggle = app.descendants(matching: .any)["walkSwitch"].firstMatch
        _ = toggle.waitForExistence(timeout: 10)
        toggle.switches.firstMatch.tap()
        for allow in ["Allow", "Allow While Using App"] where springboard.buttons[allow].waitForExistence(timeout: 4) {
            springboard.buttons[allow].tap()
        }
        note("walk status: \(app.descendants(matching: .any)["walkStatus"].firstMatch.waitForExistence(timeout: 10))")
    }

    func test1NotificationCenter() {
        _ = start()
        home()
        let springboard = newSpringboard()
        pullDown(springboard)
        look("1 pulled down, with an object that was never used", springboard)
        home()

        let icons = springboard.descendants(matching: .any)["Home screen icons"].firstMatch
        note("icons: \(icons.exists)")
        if icons.exists { pullDown(icons) }
        look("2 pulled down, from an element")
        home()

        pullDown(springboard)
        look("3 pulled down, with the object again")
        home()

        let files = springboard.icons["Files"].firstMatch
        note("files: \(files.exists)")
        if files.exists { files.tap() }
        look("4 opened Files")
        home()
        pullDown(springboard)
        look("5 pulled down, after tapping something with the object")
        home()
    }

    func test2AppSwitcher() {
        let app = start(), springboard = newSpringboard()
        func spot(_ y: Double) -> XCUICoordinate { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        spot(0.999).press(forDuration: 0.1, thenDragTo: spot(0.5), withVelocity: .slow, thenHoldForDuration: 1)
        look("6 the app switcher, from the app", springboard)
        note("app state: \(app.state.rawValue)")
        home()

        let icons = springboard.descendants(matching: .any)["Home screen icons"].firstMatch
        func onIcons(_ y: Double) -> XCUICoordinate { icons.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        if icons.exists { onIcons(0.999).press(forDuration: 0.1, thenDragTo: onIcons(0.5), withVelocity: .slow, thenHoldForDuration: 1) }
        look("7 the app switcher, from the home screen")
        home()
    }

    func test3ClosingDuringAWalk() {
        phone.location = XCUILocation(location: CLLocation(latitude: 38.7090, longitude: -9.1406))
        let app = start(walkFile: "walk-\(UUID().uuidString).json"), springboard = newSpringboard()
        turnOnWalkMode(app)
        look("8 walk mode is on")
        func spot(_ y: Double) -> XCUICoordinate { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y)) }
        spot(0.999).press(forDuration: 0.1, thenDragTo: spot(0.5), withVelocity: .slow, thenHoldForDuration: 1)
        look("9 the app switcher")
        let card = springboard.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'card:com.cole.WorldGuide'")).firstMatch
        note("card: \(card.waitForExistence(timeout: 5))")
        if card.exists { card.swipeUp(velocity: .fast) }
        let notice = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Walk mode stopped'")).firstMatch
        note("notice: \(notice.waitForExistence(timeout: 8))")
        look("10 after swiping it away", springboard)
        note("app state: \(app.state.rawValue)")
        home()
        pullDown(springboard)
        look("11 pulled down", springboard)
    }

    /// iOS can close the app in the background without telling it. Then the notice comes within 15 minutes.
    func test4KilledDuringAWalk() {
        phone.location = XCUILocation(location: CLLocation(latitude: 38.7090, longitude: -9.1406))
        let app = start(walkFile: "walk-\(UUID().uuidString).json"), springboard = newSpringboard()
        turnOnWalkMode(app)
        home()
        app.terminate()
        note("app state: \(app.state.rawValue)")
        let began = Date.now
        let notice = springboard.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Walk mode stopped'")).firstMatch
        while Date.now.timeIntervalSince(began) < 17 * 60, !notice.waitForExistence(timeout: 20) {}
        look("12 the notice after \(Int(Date.now.timeIntervalSince(began))) seconds", springboard)
        note("notice: \(notice.exists)")
    }
}
