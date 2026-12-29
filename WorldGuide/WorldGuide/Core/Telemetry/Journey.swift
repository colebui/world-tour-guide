import OSLog
import SwiftUI

/// Takes note of what people do in the app, one step after the other, so that we see where they stop during their free
/// days (docs/funnels.md, and the Funnels page of the admin console). JourneySteps.swift has all the steps.
///
/// It says what happened, on which screen and when. It never says who it was, or which place, list or words it was about.
/// The number it goes by is made up on the phone, and our server doesn't keep it with the account. Settings has a switch
/// that turns it off and deletes what was noted.
enum Journey {
    /// Nil in demo mode, in the Simulator and in unit tests. That's not people.
    static var current: JourneyLog? { didSet { if isOnScreen { current?.appOpened() } } }
    private static var isOnScreen = false

    static func log(_ step: Step) { current?.log(step) }
    static func log(_ step: Step, _ detail: Detail) { current?.log(step, detail: detail.rawValue) }
    static func log(_ step: Step, _ number: Int) { current?.log(step, detail: String(number)) }
    /// With a choice from one of the app's own lists. There's no way to put in a text, so none can get in by mistake.
    static func log<Choice: CaseIterable & RawRepresentable<String>>(_ step: Step, _ choice: Choice) {
        current?.log(step, detail: choice.rawValue)
    }
    /// Only the first time in each visit, for what happens all the time, such as moving the map.
    static func logOnce(_ step: Step) { current?.log(step, isOnce: true) }

    /// Call once, as early as possible. When iOS starts the app ahead of time or in the background, nobody has opened it.
    static func appLaunched() {
        Perf.on(UIScene.willEnterForegroundNotification) {
            isOnScreen = true
            current?.appOpened()
        }
        // Someone who closes the app from the app switcher gives it no time to send anything after that.
        Perf.on(UIApplication.willResignActiveNotification) { current?.send() }
        Perf.on(UIApplication.didEnterBackgroundNotification) {
            isOnScreen = false
            current?.appLeft()
        }
    }
}

/// The steps on this phone, until they're sent.
final class JourneyLog {
    /// How a journey began. Only `new` is someone who opened World Guide for the first time.
    enum Began: String, Codable {
        case new
        /// They had it before and deleted it: iOS has kept the sign-in.
        case back
        /// They had it before it took note of steps, or turned that on again.
        case update
        /// After signing out or deleting the account. From then on it may be someone else.
        case signedOut = "signed_out"
    }

    /// One step, the way the server wants it.
    struct Entry: Codable, Equatable {
        /// 1 for the first one.
        let n: Int
        /// Seconds since the first one.
        let at: Int
        /// A new visit begins after half an hour away.
        let visit: Int
        /// 0 on the first day, 1 on the day after.
        let day: Int
        /// Free days used by then. Nil until the server has said.
        let used: Int?
        /// Nil while the app isn't on screen, as with a button on an alert.
        let screen: String?
        let step: String
        let detail: String?
    }

    /// What the server gets: some steps, or the wish to delete them all.
    struct Report: Encodable {
        let journey: String
        var forget: Bool?
        var app_version: String?
        var began: Began?
        /// Seconds since the first step. The server works out the day from that and drops the rest.
        var age: Int?
        var steps: [Entry]?
    }

    private struct Trip: Codable {
        var id = UUID().uuidString.lowercased()
        let began: Began
        let startedAt: Date
        /// The last step while the app was on screen.
        var lastSeen: Date
        var count = 0, at = 0, visit = 1, day = 0
        var waiting: [Entry] = []
        /// Steps leave the phone only after someone has read on the first page that they're noted, and has gone on.
        var isAgreed: Bool
        /// Turned off in Settings. The server hasn't heard of it yet.
        var isForgotten = false
    }

    /// The last one goes on. Those before it are over and wait to be sent.
    private var trips: [Trip] { didSet { saveSoon() } }
    /// What `logOnce` has noted in this visit.
    private var noted: Set<Journey.Step> = []
    private var isOnScreen = false
    private var saving: Task<Void, Never>?
    private(set) var sending: Task<Void, Never>?
    private let timeToSend = BackgroundTime("Send steps")

    private let app: AppModel
    private let file: URL?
    private let now: () -> Date
    private let post: (Report) async throws -> Void

    static let defaultFile = URL.applicationSupportDirectory.appending(path: "journey.json")
    private static let awayFor: TimeInterval = 30 * 60
    /// The most our server takes at once.
    private static let batch = 100
    /// After weeks without a connection the first steps say more than the last.
    private static let mostWaiting = 2_000

    init(of app: AppModel, file: URL? = defaultFile, now: @escaping () -> Date = { .now },
         post: @escaping (Report) async throws -> Void = { try await JourneyLog.send($0) }) {
        self.app = app
        self.file = file
        self.now = now
        self.post = post
        trips = file.flatMap { try? Data(contentsOf: $0) }.flatMap { try? JSONDecoder().decode([Trip].self, from: $0) } ?? []
    }

    /// The number of the journey that goes on, for deleting it together with the account.
    var id: String? { current?.id }
    private var current: Trip? { trips.last.flatMap { $0.isForgotten ? nil : $0 } }

    // MARK: - Taking note

    func appOpened() {
        guard !isOnScreen else { return }   // another window of an iPad
        isOnScreen = true
        guard app.settings.sharesSteps else { return }
        if let current {
            if now().timeIntervalSince(current.lastSeen) > Self.awayFor {
                trips[trips.count - 1].visit += 1
                noted = []
            }
        } else {
            begin(app.settings.hasFinishedSetup ? .update : app.account.wasHereBefore ? .back : .new)
        }
        log(.appOpened)
    }

    func appLeft() {
        log(.appLeft)
        isOnScreen = false
        save()
        send()
    }

    private func begin(_ began: Began) {
        noted = []
        trips.append(Trip(began: began, startedAt: now(), lastSeen: now(), isAgreed: began == .update || began == .signedOut))
    }

    func log(_ step: Journey.Step, detail: String? = nil, isOnce: Bool = false) {
        guard var trip = current, !isOnce || noted.insert(step).inserted else { return }
        let time = now()
        // Never less than before, also when someone sets the clock back.
        trip.at = max(trip.at, Int(time.timeIntervalSince(trip.startedAt)))
        trip.day = max(trip.day, Self.days(from: trip.startedAt, to: time))
        trip.count += 1
        if isOnScreen { trip.lastSeen = time }
        if step == .setupStarted { trip.isAgreed = true }
        if trip.waiting.count < Self.mostWaiting {
            trip.waiting.append(Entry(n: trip.count, at: trip.at, visit: trip.visit, day: trip.day, used: app.account.usedDays?.count,
                                      screen: isOnScreen ? app.router.screen.rawValue.inSnakeCase : nil,
                                      step: step.name, detail: detail?.inSnakeCase))
        }
        trips[trips.count - 1] = trip
    }

    private static func days(from start: Date, to end: Date) -> Int {
        let calendar = Calendar.current
        return calendar.dateComponents([.day], from: calendar.startOfDay(for: start), to: calendar.startOfDay(for: end)).day ?? 0
    }

    // MARK: - Ending it

    /// Someone signed out or deleted their account. What comes next may be about someone else.
    func startOver() {
        guard app.settings.sharesSteps else { return }
        begin(.signedOut)
        send()
    }

    /// The account is deleted, and the server has deleted the steps along with it.
    func wasDeleted() { trips.removeAll { !$0.isForgotten } }

    /// The switch in Settings.
    func turn(on isOn: Bool) {
        if isOn {
            begin(.update)
            log(.settingsStepsOn)
        } else {
            for index in trips.indices {
                trips[index].waiting = []
                trips[index].isForgotten = true
            }
            send()
        }
    }

    // MARK: - Sending

    func send() {
        guard sending == nil, next != nil else { return }
        timeToSend.begin()
        sending = Task {
            await sendAll()
            sending = nil
            timeToSend.end()
        }
    }

    private var next: Trip? { trips.first { $0.isForgotten || ($0.isAgreed && !$0.waiting.isEmpty) } }

    private func sendAll() async {
        while let trip = next {
            let steps = Array(trip.waiting.prefix(Self.batch))
            var report = Report(journey: trip.id)
            if trip.isForgotten {
                report.forget = true
            } else {
                report.app_version = Perf.release
                report.began = trip.began
                report.age = max(trip.at, Int(now().timeIntervalSince(trip.startedAt)))
                report.steps = steps
            }
            do {
                try await post(report)
            } catch BackendFailure.refused(400, _) {
                Logger.network.error("the server doesn't take these steps")   // and never will
            } catch {
                Logger.network.error("steps not sent: \(error.localizedDescription, privacy: .public)")
                return   // they wait for the next time. The console drops what comes twice.
            }
            guard let index = trips.firstIndex(where: { $0.id == trip.id }) else { continue }   // deleted meanwhile
            trips[index].waiting.removeAll { $0.n <= steps.last?.n ?? 0 }
            // Over, and nothing left to say about it. If it was turned off just now, the server still has to hear that.
            let isOver = index < trips.count - 1 && trips[index].waiting.isEmpty && !trips[index].isForgotten
            if trip.isForgotten || isOver { trips.remove(at: index) }
        }
    }

    private static func send(_ report: Report) async throws {
        struct Reply: Decodable {}
        let _: Reply = try await Backend.post("journey", report, timeout: 15)
    }

    // MARK: - Saving

    /// Not at every step, because several often come together.
    private func saveSoon() {
        guard file != nil, saving == nil else { return }
        saving = Task {
            try? await Task.sleep(for: .seconds(1))
            save()
        }
    }

    private func save() {
        saving = nil
        guard let file else { return }
        do { try JSONEncoder().encode(trips).writePrivately(to: file) }
        catch { Logger.app.error("couldn't save steps: \(error.localizedDescription, privacy: .public)") }
    }
}

// MARK: - For the screens

extension Binding where Value: Equatable {
    /// Takes note when someone changes it on screen. `onChange(of:)` would also run when the app does.
    func onPick(_ note: @escaping (Value) -> Void) -> Binding {
        Binding {
            wrappedValue
        } set: { value, transaction in
            if value != wrappedValue { note(value) }
            self.transaction(transaction).wrappedValue = value
        }
    }
}

extension View {
    /// For what doesn't say when it's tapped, such as a `ShareLink`. Not in a menu: iOS draws those itself.
    func onTap(log step: Journey.Step) -> some View {
        simultaneousGesture(TapGesture().onEnded { Journey.log(step) })
    }

    /// Takes note once when this page opens, and not again when someone comes back to it from the page after it.
    func onOpen(log step: Journey.Step, _ detail: Journey.Detail? = nil) -> some View { modifier(OnOpen(step: step, detail: detail)) }
}

private struct OnOpen: ViewModifier {
    let step: Journey.Step
    let detail: Journey.Detail?
    @State private var isNoted = false

    func body(content: Content) -> some View {
        content.onAppear {
            guard !isNoted else { return }
            isNoted = true
            if let detail { Journey.log(step, detail) } else { Journey.log(step) }
        }
    }
}
