import Foundation
import SwiftUI
import Testing
@testable import WorldGuide

/// A phone that takes note of steps, with a clock the test sets and a server that takes every report, or none.
/// It isn't `Journey.current`: other tests run in between, and what they do would end up in here.
@MainActor
private final class Phone {
    let test = TestApp()
    let file: URL?
    /// Noon, so that a few hours more or less stay on the same day.
    var now = Calendar.current.date(from: DateComponents(year: 2027, month: 1, day: 15, hour: 12))!
    var error: Error?
    /// What someone does while the server answers the next report.
    var meanwhile: (() -> Void)?
    private(set) var reports: [JourneyLog.Report] = []
    private(set) var journey: JourneyLog!

    init(file: URL? = nil, _ prepare: (AppModel) -> Void = { _ in }) {
        self.file = file
        prepare(test.app)
        restart()
    }

    func restart() {
        journey = JourneyLog(of: test.app, file: file, now: { [unowned self] in now }, post: { [unowned self] report in
            if let error { throw error }
            reports.append(report)
            defer { meanwhile = nil }
            meanwhile?()
        })
    }

    func wait(_ seconds: TimeInterval) { now += seconds }

    /// Opens the app and goes on from the first page.
    func getStarted() {
        journey.appOpened()
        journey.log(.setupStarted)
    }

    func send() async {
        journey.send()
        await journey.sending?.value
    }

    var steps: [JourneyLog.Entry] { reports.flatMap { $0.steps ?? [] } }
    var names: [String] { steps.map(\.step) }
}

@MainActor
struct JourneyTests {
    // MARK: Taking note

    @Test func aStepSaysWhatWhenAndWhere() async throws {
        let phone = Phone { $0.router.setupPage = .setupWelcome }
        phone.journey.appOpened()
        phone.wait(12.7)
        phone.journey.log(.setupStarted)
        phone.wait(5)
        phone.test.app.router.setupPage = nil
        phone.test.app.router.sheet = .player
        phone.journey.log(.listenSpeedChanged, detail: "150")
        await phone.send()

        let report = try #require(phone.reports.first)
        #expect(phone.reports.count == 1 && report.began == .new && report.forget == nil)
        #expect(report.steps == [
            .init(n: 1, at: 0, visit: 1, day: 0, used: 0, screen: "setup_welcome", step: "app.opened", detail: nil),
            .init(n: 2, at: 12, visit: 1, day: 0, used: 0, screen: "setup_welcome", step: "setup.started", detail: nil),
            .init(n: 3, at: 17, visit: 1, day: 0, used: 0, screen: "player", step: "listen.speed_changed", detail: "150"),
        ])
        #expect(report.age == 17)
    }

    /// What our server reads (functions/src/journeys.ts), letter by letter.
    @Test func theReportIsWhatTheServerWants() throws {
        let report = JourneyLog.Report(journey: "abc", app_version: "2.3", began: .signedOut, age: 9, steps: [
            .init(n: 1, at: 0, visit: 1, day: 0, used: nil, screen: nil, step: "walk.alert_tapped", detail: "guide"),
        ])
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        #expect(String(decoding: try encoder.encode(report), as: UTF8.self) == """
            {"age":9,"app_version":"2.3","began":"signed_out","journey":"abc","steps":\
            [{"at":0,"day":0,"detail":"guide","n":1,"step":"walk.alert_tapped","visit":1}]}
            """)
        #expect(String(decoding: try encoder.encode(JourneyLog.Report(journey: "abc", forget: true)), as: UTF8.self)
                == #"{"forget":true,"journey":"abc"}"#)
    }

    @Test func halfAnHourAwayMakesANewVisit() async {
        let phone = Phone()
        phone.getStarted()
        phone.journey.appLeft()
        phone.wait(29 * 60)
        phone.journey.appOpened()
        phone.journey.appLeft()
        phone.wait(31 * 60)
        phone.journey.appOpened()
        await phone.send()
        #expect(phone.steps.filter { $0.step == "app.opened" }.map(\.visit) == [1, 1, 2])
    }

    /// An alert while the phone is in a pocket isn't a visit.
    @Test func whatHappensOffScreenIsNoVisit() async {
        let phone = Phone()
        phone.getStarted()
        phone.journey.appLeft()
        phone.wait(20 * 60)
        phone.journey.log(.walkAlerted)
        phone.wait(20 * 60)
        phone.journey.appOpened()
        await phone.send()
        #expect(phone.steps.first { $0.step == "walk.alerted" }?.screen == nil)
        #expect(phone.steps.last?.visit == 2)
    }

    @Test func someStepsCountOncePerVisit() async {
        let phone = Phone()
        phone.getStarted()
        for _ in 0..<3 { phone.journey.log(.mapMoved, isOnce: true) }
        phone.journey.appLeft()
        phone.wait(3_600)
        phone.journey.appOpened()
        for _ in 0..<3 { phone.journey.log(.mapMoved, isOnce: true) }
        await phone.send()
        #expect(phone.steps.filter { $0.step == "map.moved" }.map(\.visit) == [1, 2])
    }

    @Test func daysChangeAtMidnight() async {
        let phone = Phone()
        phone.getStarted()
        phone.wait(13 * 3_600)
        phone.journey.log(.mapPinTapped)
        phone.wait(24 * 3_600)
        phone.journey.log(.mapPinTapped)
        await phone.send()
        #expect(phone.steps.map(\.day) == [0, 0, 1, 2])
    }

    @Test func settingTheClockBackDoesNotMixUpTheOrder() async {
        let phone = Phone()
        phone.getStarted()
        phone.wait(600)
        phone.journey.log(.mapPinTapped)
        phone.wait(-7_200)
        phone.journey.log(.mapCardClosed)
        await phone.send()
        #expect(phone.steps.map(\.at) == [0, 0, 600, 600])
        #expect(phone.reports.last?.age == 600)
    }

    // MARK: Who agreed to it

    @Test func nothingLeavesThePhoneBeforeSomeoneGetsStarted() async {
        let phone = Phone()
        phone.journey.appOpened()
        phone.journey.log(.legalOpened, detail: "privacy")
        phone.journey.appLeft()
        await phone.send()
        #expect(phone.reports.isEmpty)
        phone.journey.appOpened()
        phone.journey.log(.setupStarted)
        await phone.send()
        #expect(phone.names == ["app.opened", "legal.opened", "app.left", "app.opened", "setup.started"])
    }

    @Test func turningItOffDeletesWhatWasNoted() async {
        let phone = Phone()
        phone.getStarted()
        await phone.send()
        let id = phone.journey.id
        phone.journey.log(.mapPinTapped)
        phone.test.app.settings.sharesSteps = false
        phone.journey.turn(on: false)
        phone.journey.log(.mapPinTapped)
        await phone.send()
        #expect(phone.names == ["app.opened", "setup.started"])
        #expect(phone.reports.last?.forget == true && phone.reports.last?.journey == id && phone.reports.last?.steps == nil)
        #expect(phone.journey.id == nil)

        // Nothing begins by itself as long as it's off.
        phone.journey.appLeft()
        phone.journey.appOpened()
        phone.journey.startOver()
        #expect(phone.journey.id == nil)

        phone.test.app.settings.sharesSteps = true
        phone.journey.turn(on: true)
        await phone.send()
        #expect(phone.reports.last?.began == .update && phone.reports.last?.journey != id)
        #expect(phone.names.last == "settings.steps_on")
    }

    /// The steps from before someone signed out go first, and may be on their way just then.
    @Test func turningItOffDeletesOlderStepsToo() async {
        let phone = Phone()
        phone.getStarted()
        let first = phone.journey.id
        phone.error = URLError(.notConnectedToInternet)   // so they have to wait
        phone.journey.startOver()
        await phone.journey.sending?.value
        phone.journey.log(.mapPinTapped)
        let second = phone.journey.id

        phone.error = nil
        phone.meanwhile = { phone.journey.turn(on: false) }
        await phone.send()
        #expect(phone.names == ["app.opened", "setup.started"])
        #expect(phone.reports.filter { $0.forget == true }.map(\.journey) == [first, second])
    }

    /// Without a connection the wish to delete has to wait too, but it mustn't get lost.
    @Test func theWishToDeleteOutlivesTheApp() async throws {
        let file = URL.temporaryDirectory.appending(path: "journey-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let phone = Phone(file: file)
        phone.getStarted()
        let id = try #require(phone.journey.id)
        await phone.send()
        phone.error = URLError(.notConnectedToInternet)
        phone.test.app.settings.sharesSteps = false
        phone.journey.turn(on: false)
        phone.journey.appLeft()
        await phone.journey.sending?.value
        phone.restart()
        phone.error = nil
        await phone.send()
        #expect(phone.reports.last?.journey == id && phone.reports.last?.forget == true)
        let count = phone.reports.count
        await phone.send()
        #expect(phone.reports.count == count, "once is enough")
    }

    // MARK: Whose it is

    @Test func onlyAFirstVisitIsNew() async {
        let hadItBefore = Phone { $0.settings.hasFinishedSetup = true }
        hadItBefore.journey.appOpened()
        await hadItBefore.send()
        #expect(hadItBefore.reports.first?.began == .update)
        let isNew = Phone()
        isNew.getStarted()
        await isNew.send()
        #expect(isNew.reports.first?.began == .new)
    }

    @Test func signingOutBeginsAnotherJourney() async {
        let phone = Phone()
        phone.getStarted()
        let first = phone.journey.id
        phone.journey.log(.accountSignedOut)
        phone.journey.startOver()
        phone.journey.log(.mapPinTapped)
        await phone.send()
        let second = phone.journey.id
        #expect(first != second)
        #expect(phone.reports.filter { $0.journey == first }.flatMap { $0.steps ?? [] }.last?.step == "account.signed_out")
        #expect(phone.reports.filter { $0.journey == second }.map(\.began) == [.signedOut])
        #expect(phone.reports.last?.steps?.first?.n == 1)
    }

    /// The server deletes the journey along with the account, so nothing of it may be sent after that.
    @Test func aDeletedAccountTakesItsStepsAlong() async {
        let phone = Phone()
        phone.getStarted()
        let first = phone.journey.id
        phone.journey.wasDeleted()
        #expect(phone.journey.id == nil)
        phone.journey.startOver()
        await phone.send()
        phone.journey.log(.mapPinTapped)
        await phone.send()
        #expect(first != nil && !phone.reports.contains { $0.journey == first })
        #expect(phone.reports.map(\.began) == [.signedOut])
    }

    // MARK: Sending

    @Test func manyStepsGoInSeveralReports() async {
        let phone = Phone()
        phone.getStarted()
        for _ in 0..<248 { phone.journey.log(.mapPinTapped) }
        await phone.send()
        #expect(phone.reports.map { $0.steps?.count } == [100, 100, 50])
        #expect(phone.steps.map(\.n) == Array(1...250))
        await phone.send()
        #expect(phone.reports.count == 3, "nothing goes twice")
    }

    @Test func stepsWaitForAConnection() async {
        let phone = Phone()
        phone.error = URLError(.notConnectedToInternet)
        phone.getStarted()
        await phone.send()
        phone.error = BackendFailure.notThere   // the app can be newer than the server
        await phone.send()
        phone.journey.log(.mapPinTapped)
        #expect(phone.reports.isEmpty)
        phone.error = nil
        await phone.send()
        #expect(phone.steps.map(\.n) == [1, 2, 3])
    }

    @Test func whatTheServerWillNeverTakeIsDropped() async {
        let phone = Phone()
        phone.getStarted()
        phone.error = BackendFailure.refused(400, code: "bad_request")
        await phone.send()
        phone.error = nil
        phone.journey.log(.mapPinTapped)
        await phone.send()
        #expect(phone.steps.map(\.n) == [3])
    }

    @Test func theAppCanCloseInBetween() async throws {
        let file = URL.temporaryDirectory.appending(path: "journey-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let phone = Phone(file: file)
        phone.error = URLError(.notConnectedToInternet)
        phone.getStarted()
        let id = phone.journey.id
        phone.journey.appLeft()
        await phone.journey.sending?.value
        phone.restart()
        phone.error = nil
        phone.wait(60)
        phone.journey.appOpened()
        await phone.send()
        #expect(phone.journey.id == id)
        #expect(phone.names == ["app.opened", "setup.started", "app.left", "app.opened"])
        #expect(phone.steps.map(\.n) == [1, 2, 3, 4] && phone.steps.last?.at == 60)
    }

    // MARK: Names

    /// The server leaves out what doesn't look like this, and nobody would notice.
    @Test func theServerTakesEveryName() {
        let names = Journey.Step.allCases.map(\.name)
        #expect(names.allSatisfy { $0.wholeMatch(of: #/[a-z]{2,20}\.[a-z_]{2,40}/#) != nil })
        #expect(Set(names).count == names.count)
        #expect(Journey.Step.placePhotoSwiped.name == "place.photo_swiped")
        let words = Journey.Screen.allCases.map(\.rawValue.inSnakeCase) + Journey.Detail.allCases.map(\.rawValue.inSnakeCase)
            + Interest.allCases.map(\.rawValue.inSnakeCase) + AppTab.allCases.map(\.rawValue.inSnakeCase)
        #expect(words.allSatisfy { $0.wholeMatch(of: #/[a-z0-9_]{1,40}/#) != nil })
    }
}

/// Whether the app's parts take note of the right thing. No `await` in here: other tests would get in between.
@MainActor
struct JourneyStepTests {
    /// The steps that `action` leaves behind, like "place.opened card".
    private func steps(_ test: TestApp, _ action: (AppModel) -> Void) -> [String] {
        entries(test, action).map { [$0.step, $0.detail].compactMap { $0 }.joined(separator: " ") }
    }

    private func entries(_ test: TestApp, _ action: (AppModel) -> Void) -> [JourneyLog.Entry] {
        let file = URL.temporaryDirectory.appending(path: "journey-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: file) }
        let journey = JourneyLog(of: test.app, file: file, post: { _ in })
        journey.appOpened()
        Journey.current = journey
        action(test.app)
        Journey.current = nil
        journey.appLeft()   // saves

        struct Trip: Decodable { let waiting: [JourneyLog.Entry] }
        let trips = (try? JSONDecoder().decode([Trip].self, from: Data(contentsOf: file))) ?? []
        return trips.flatMap(\.waiting).filter { $0.step != "app.opened" && $0.step != "app.left" }
    }

    /// The console counts free days by `used`, so the one that just began has to be in there.
    @Test func aFreeDayCountsFromItsOwnStep() {
        let days = entries(TestApp()) { app in
            app.account.update(usedDays: ["2026-11-01"], isFromServer: true)
            app.account.update(usedDays: ["2026-11-01", AccountModel.today], isFromServer: true)
        }
        #expect(days.map(\.step) == ["trial.day_started"] && days.map(\.detail) == ["2"] && days.map(\.used) == [2])
    }

    @Test func aPlaceSaysWhereItWasOpenedFrom() {
        let test = TestApp()
        func origin(_ source: String?, on tab: AppTab = .map, sheet: AppSheet? = nil) -> String? {
            steps(test) { app in
                app.router.closePages()
                app.router.tab = tab
                app.router.sheet = sheet
                app.router.open(makePlace("Tile Museum"), source: source)
            }.last
        }
        #expect(origin("preview/x") == "place.opened card")
        #expect(origin("hot/x") == "place.opened hot")
        #expect(origin("hot-page/x") == "place.opened hot")
        #expect(origin("result/x", on: .search) == "place.opened result")
        #expect(origin("search-recent/x", on: .search) == "place.opened recent")
        #expect(origin("recent/x", on: .saved) == "place.opened recent")
        #expect(origin("list-1/x", on: .saved) == "place.opened list")
        #expect(origin("plan-1/x", on: .discover) == "place.opened plan")
        #expect(origin("museums/x", on: .discover) == "place.opened interest")
        #expect(origin("page-museums/x", on: .discover) == "place.opened interest")
        #expect(origin(nil, on: .search) == "place.opened suggestion")
        #expect(origin(nil, sheet: .player) == "place.opened player")
        #expect(origin(nil) == "place.opened route")
        #expect(steps(test) { $0.router.closePages(); $0.router.open(placeID: "a", name: "A") } == ["screen.closed", "place.opened alert"])
    }

    @Test func pagesAndSheetsSayWhenTheyOpenAndClose() {
        let place = makePlace("Tile Museum")
        #expect(steps(TestApp()) { app in
            app.router.tab = .discover
            app.router.push(.interest(.coffee))
            app.router.open(place, source: "page-coffee/x")
            app.router.sheet = .directions(place)
            app.router.sheet = nil
            app.router.discoverPath.removeLast()
            app.router.discoverPath.removeAll()
        } == ["discover.interest_opened coffee", "place.opened interest", "route.asked", "screen.closed", "screen.closed", "screen.closed"])
    }

    @Test func listsAndFavorites() {
        let place = makePlace("Tile Museum"), other = makePlace("Cafe")
        #expect(steps(TestApp()) { app in
            app.toggleFavorite(place)
            let list = app.saved.createList(name: "Sunday", places: [place])
            app.saved.add(other, to: list.id)
            app.saved.add(other, to: list.id)   // it's in there already
            app.saved.setDone(true, placeID: other.id, in: list.id)
            app.saved.rename(list.id, to: "  ")   // not a name
            app.saved.rename(list.id, to: "Monday")
            app.saved.remove(other.id, from: list.id)
            app.saved.deleteList(list.id)
            app.toggleFavorite(place)
        } == ["favorite.added", "list.created", "list.place_added", "list.place_added", "list.visited", "list.renamed",
              "list.place_removed", "list.deleted", "favorite.removed"])
    }

    @Test func listeningAndInterests() {
        let place = makePlace("Tile Museum")
        #expect(steps(TestApp()) { app in
            app.settings.toggle(.shopping)
            app.settings.toggle(.shopping)
            app.player.speed = 1.5
            app.listen(to: place)
            app.listen(to: place)   // the same button stops it while it loads
        } == ["interests.added shopping", "interests.removed shopping", "listen.speed_changed 150", "listen.tapped", "listen.stopped"])
    }

    /// Someone who has turned it off, and everyone in demo mode.
    @Test func withoutAJourneyNothingHappens() {
        Journey.current = nil
        Journey.log(.appOpened)
        Journey.logOnce(.mapMoved)
        #expect(Journey.current == nil)
    }
}

/// Needs the real SwiftUI.
@MainActor
struct PickTests {
    @Test func onlyAnotherChoiceIsAPick() {
        var value = "a", picks: [String] = []
        let binding = Binding { value } set: { value = $0 }.onPick { picks.append($0) }
        binding.wrappedValue = "a"
        binding.wrappedValue = "b"
        #expect(value == "b" && picks == ["b"])
    }
}
