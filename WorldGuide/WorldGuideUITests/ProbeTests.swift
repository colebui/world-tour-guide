import CoreLocation
import XCTest

/// Temporary, not for main: pictures of Walk mode's screens in dark mode and in the largest text.
@MainActor
final class ProbeTests: XCTestCase {
    private let phone = XCUIDevice.shared
    private var app: XCUIApplication!

    override func setUp() async throws { continueAfterFailure = true }

    private func look(_ name: String, after delay: TimeInterval = 1) {
        Thread.sleep(forTimeInterval: delay)
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        picture.name = name
        picture.lifetime = .keepAlways
        add(picture)
    }

    private func inDark(_ name: String) {
        phone.appearance = .dark
        look("\(name), dark", after: 4)
        phone.appearance = .light
        Thread.sleep(forTimeInterval: 2)
    }

    private func find(_ id: String) -> XCUIElement { app.descendants(matching: .any)[id].firstMatch }

    /// Slowly, so it can't shoot past a row. False if it isn't there.
    private func reach(_ element: XCUIElement) -> Bool {
        let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75))
        let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35))
        for _ in 0..<20 where !(element.exists && element.isHittable) {
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0.2)
        }
        return element.exists && element.isHittable
    }

    private func start(_ size: String) {
        phone.location = XCUILocation(location: CLLocation(latitude: 38.7090, longitude: -9.1406))
        app = XCUIApplication()
        app.launchArguments = ["-demo", "-skipSetup", "-UIPreferredContentSizeCategoryName", size]
        app.launch()
        _ = find("walkButton").waitForExistence(timeout: 15)
        find("walkButton").tap()
        _ = find("walkSwitch").waitForExistence(timeout: 10)
        find("walkSwitch").switches.firstMatch.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for allow in ["Allow", "Allow While Using App"] where springboard.buttons[allow].waitForExistence(timeout: 4) {
            springboard.buttons[allow].tap()
        }
        _ = find("walkStatus").waitForExistence(timeout: 10)
    }

    private func back() {
        app.navigationBars.buttons.firstMatch.tap()
        Thread.sleep(forTimeInterval: 1)
    }

    private func lists(_ name: String) {
        guard reach(find("recentAlerts")) else { return look("\(name): no recent alerts") }
        find("recentAlerts").tap()
        look("\(name), recent alerts")
        let alert = app.buttons.containing(.staticText, identifier: "Carmo Convent").firstMatch
        if alert.waitForExistence(timeout: 3) { alert.swipeLeft() }
        if app.buttons["Mute"].waitForExistence(timeout: 2) { app.buttons["Mute"].tap() }
        look("\(name), one muted", after: 2)
        inDark("\(name), one muted")
        back()
        let muted = app.staticTexts["Muted places"].firstMatch
        if reach(muted) {
            muted.tap()
            look("\(name), muted places")
            back()
        }
    }

    func test1Normal() {
        start("UICTContentSizeCategoryL")
        inDark("normal")
        app.buttons["Kinds of places"].firstMatch.tap()
        look("normal, kinds of places")
        back()
        let quiet = app.switches["Quiet hours"].firstMatch
        if reach(quiet) {
            (quiet.switches.firstMatch.exists ? quiet.switches.firstMatch : quiet).tap()
            look("normal, quiet hours")
            inDark("normal, quiet hours")
        }
        lists("normal")
    }

    func test2Largest() {
        start("UICTContentSizeCategoryAccessibilityXXXL")
        inDark("largest")
        let end = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Turn off after'")).firstMatch
        if reach(end) { look("largest, turn off after") }
        lists("largest")
    }
}
