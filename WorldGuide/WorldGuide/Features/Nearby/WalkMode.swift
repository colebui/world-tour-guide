import Foundation
import Observation
import OSLog
import UIKit
import UserNotifications

/// Walk mode: while it's on, World Guide tells you when you walk near a favorite or somewhere worth
/// a look, even with the phone locked in your pocket.
///
/// The parts:
///  - `WalkTracker` follows the location, with "While Using the App" permission only.
///  - `WalkSession` compares each position with nearby places and decides. That happens here on the
///    phone, and the alerts are local notifications, so no server follows anyone's walk.
///  - `WalkPlaces` looks up popular places only when the answer could lead to an alert, with the
///    location rounded to about 100 m.
///  - `WalkRest` turns the GPS off whenever no alert is possible, because it's what uses the battery.
///
/// This class connects them, and turns the mode off by itself (after four hours by default), so it
/// can't be left running by accident. The rules are in WalkEngine.swift, the choices in
/// WalkSettings.swift and the wording in WalkCopy.swift.
@MainActor @Observable
final class WalkMode {
    static let shared = DemoMode.isOn ? demo() : WalkMode(
        file: WalkStateFile(url: .applicationSupportDirectory.appending(path: "walk-mode.json")), source: WalkFinder())

    /// Something only the person can fix, in Settings.
    enum Problem: Equatable {
        case notificationsOff
        case locationOff
        /// Precise Location is off, so iOS only gives a position within a few kilometers.
        case locationApproximate
    }

    /// An alert the person tapped, for the app to open. Kept until something takes it.
    struct OpenRequest: Equatable, Identifiable {
        let id = UUID()
        var placeID: String
        var name: String
        var point: GeoPoint
        var types: [String]
        var wantsDirections: Bool
    }

    private(set) var status: WalkStatus
    private(set) var problem: Problem?
    var openRequest: OpenRequest?
    /// Someone tapped a notice about Walk mode itself, or asked Siri to start it and no alerts can come. The app
    /// then shows Walk mode's screen, which says how things are.
    var shouldShowScreen = false
    /// Called with every alert, so its guide can be on the phone before anyone taps it.
    @ObservationIgnored var onAlert: ((WalkRecord) -> Void)?

    var isOn: Bool { state.isOn }
    var endsAt: Date? { state.endsAt }
    var recentAlerts: [WalkRecord] { state.memory.alerts.reversed() }
    var mutedPlaces: [WalkMutedPlace] { state.memory.muted }
    var savedCount: Int { state.savedCount }
    /// Also those that aren't in the list of recent alerts anymore, because someone cleared it.
    var alertsToday: Int {
        let today = Calendar.current.startOfDay(for: .now)
        return state.memory.sent.count { $0.date >= today }
    }

    var settings: WalkSettings {
        get { state.settings }
        set {
            let old = state.settings
            guard newValue != old else { return }
            Self.log(newValue, instead: old)
            state.change(to: newValue, at: .now)
            if newValue.interests != old.interests { session.places.interestsChanged(at: .now) }
            save()
            lookAgain()
            startClock()
        }
    }

    /// The screens change every choice through `settings`, so this is where to take note of which one it was.
    private static func log(_ new: WalkSettings, instead old: WalkSettings) {
        func source(_ choice: KeyPath<WalkSettings, Bool>, _ name: Journey.Detail) {
            if new[keyPath: choice] != old[keyPath: choice] { Journey.log(new[keyPath: choice] ? .walkSourceOn : .walkSourceOff, name) }
        }
        source(\.favorites, .favorites)
        source(\.popular, .popular)
        source(\.hot, .hot)
        source(\.events, .events)
        for interest in Interest.allCases where new.interests.contains(interest.rawValue) != old.interests.contains(interest.rawValue) {
            Journey.log(new.interests.contains(interest.rawValue) ? .walkKindOn : .walkKindOff, interest)
        }
        if new.distance != old.distance { Journey.log(.walkDistanceChanged, new.distance) }
        if new.frequency != old.frequency { Journey.log(.walkFrequencyChanged, new.frequency) }
        if new.onlyWalking != old.onlyWalking { Journey.log(new.onlyWalking ? .walkOnlyWalkingOn : .walkOnlyWalkingOff) }
        if new.quietHours != old.quietHours { Journey.log(new.quietHours ? .walkQuietOn : .walkQuietOff) }
        if (new.quietStart, new.quietEnd) != (old.quietStart, old.quietEnd) { Journey.logOnce(.walkQuietTimeChanged) }
        if new.autoOff != old.autoOff { Journey.log(.walkAutoOffChanged, new.autoOff) }
    }

    // MARK: - Internals

    /// Views follow this. Change it through `updating` from anything that runs with every position.
    private var state: WalkState
    @ObservationIgnored private let file: WalkStateFile
    @ObservationIgnored private let notifier = WalkNotifier()
    @ObservationIgnored let session: WalkSession
    /// Made when it's first needed, so it costs nothing while Walk mode is off.
    @ObservationIgnored private lazy var tracker = WalkTracker(
        onPosition: { [weak self] in self?.receive($0) }, onPermissionChange: { [weak self] in self?.permissionChanged() })

    @ObservationIgnored private var rest: Task<Void, Never>?
    @ObservationIgnored private var clock: Task<Void, Never>?
    @ObservationIgnored private var report: Task<Void, Never>?
    /// Set when a missing permission kept Walk mode off. Coming back from Settings with it fixed
    /// before then turns Walk mode on after all.
    @ObservationIgnored private var retryUntil: Date?
    /// The walk was carried on while the app wasn't on screen yet, so iOS may not have allowed it.
    @ObservationIgnored private var startedOffScreen = false
    /// iOS is asking whether the app may use the location.
    @ObservationIgnored private var isAsking = false
    /// The app has been in the background since it was last on screen.
    @ObservationIgnored private var wasAway = false
    /// When a position last came in, good or bad.
    @ObservationIgnored private var lastHeard = Date.now
    /// There may be a notice saying that none have come in for a while, also one from before the app was closed.
    @ObservationIgnored private var saidNoLocation = true

    init(file: WalkStateFile, source: any WalkSource, state: WalkState? = nil) {
        var state = state ?? file.load()
        state.memory.prune(now: .now)
        self.state = state
        status = state.isOn ? .starting : .off
        self.file = file
        session = WalkSession(places: WalkPlaces(source: source))
        for (id, date) in state.memory.justSaved { session.justSaved([id], at: date, near: nil) }
        session.places.onChange = { [weak self] in self?.lookAgain() }
    }

    // MARK: - The app's life

    private static let tapReceiver = WalkTapReceiver()

    /// Call this first when the app starts. iOS only delivers the tap that opened the app if the delegate
    /// is set by then.
    ///
    /// Everything else waits for the real launch. iOS may run the app up to here long before anyone opens
    /// it, to have it ready. After a restart that can be before the first unlock, when saved files can't
    /// be read yet, and Walk mode would forget its settings.
    static func prepare() {
        UNUserNotificationCenter.current().delegate = tapReceiver
        WalkNotifier().registerActions()
        func when(_ name: Notification.Name, _ action: @escaping @MainActor (WalkMode) -> Void) {
            NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { _ in
                MainActor.assumeIsolated { action(.shared) }
            }
        }
        when(UIApplication.didFinishLaunchingNotification) { $0.appDidLaunch() }
        when(UIApplication.didEnterBackgroundNotification) { $0.wasAway = true }
        when(UIApplication.didBecomeActiveNotification) { $0.appBecameActive() }
        when(UIApplication.willTerminateNotification) { $0.appWillClose() }
    }

    /// Carries on with a walk that was going on when the app was closed. When a button on an alert started
    /// the app in the background, iOS only allows that right at launch.
    private func appDidLaunch() {
        guard isOn else { return }
        startedOffScreen = true
        carryOn()
    }

    private func appBecameActive() {
        if isAsking, wasAway { tracker.askAgain() }
        wasAway = false
        if isOn {
            if !tracker.isRunning { carryOn() } else if startedOffScreen || silence > 120 { tracker.start() }
            clearNoLocation()   // the app says so itself
        }
        startedOffScreen = false
        if problem == .locationOff { notifier.clearNotice() }   // the app says so itself
        if !isOn || (state.lastReport ?? .distantPast) < .now.addingTimeInterval(-6 * 3_600) { sendReport() }
        Task {
            await endIfSilenced()
            await tryAgain()
        }
    }

    /// Whether the person can see the app, and iOS lets Walk mode start.
    private var isOnScreen: Bool { !wasAway && !startedOffScreen }

    /// Drops a problem that's solved, and turns Walk mode on if that's what kept it off.
    private func tryAgain() async {
        if problem == .notificationsOff, await notifier.isAllowed() { problem = nil }
        if problem == .locationOff, tracker.isAllowed { problem = nil }
        if problem == .locationApproximate, !tracker.isApproximate { problem = nil }
        if !isOn, problem == nil, let retryUntil, retryUntil > .now { await turnOn() }
    }

    /// The last chance to say that the alerts stop here, for example when someone swipes the app away.
    private func appWillClose() {
        guard isOn else { return }
        notifier.postBeforeClosing(.closed(until: endsAt), quietly: state.isQuiet(at: .now))
        save()
    }

    /// Starts following a walk: a new one, or one that was going on when the app was closed.
    private func carryOn() {
        state.countedUntil = .now   // nobody was watching while the app was closed
        if let endsAt, endsAt <= .now { return end(.timer, tellPerson: false) }
        permissionChanged()
        if isOn { begin() }
    }

    // MARK: - On and off

    /// Turns Walk mode on, asking for permission the first time. Has to be called with the app on screen,
    /// or iOS won't let it follow the location. When it's on already, `startingOver` begins a new walk:
    /// the full hours, and no pause or quiet hours left over from the last one.
    func turnOn(startingOver: Bool = false) async {
        guard startingOver || !isOn else { return }
        problem = await missingPermission()
        retryUntil = problem == nil ? nil : .now.addingTimeInterval(600)
        if let problem {
            Journey.log(.walkRefused, problem.detail)
            return end(.lostPermission)
        }
        guard startingOver || !isOn else { return }
        if tracker.isRunning { state.countTime(until: .now) }
        Journey.log(.walkOn)
        state.start(at: .now)
        save()
        carryOn()
    }

    private func missingPermission() async -> Problem? {
        guard await notifier.requestPermission() else { return .notificationsOff }
        isAsking = true
        defer { isAsking = false }
        return await tracker.requestPermission() ? nil : .locationOff
    }

    func turnOff() {
        if isOn { Journey.log(.walkOff) }
        retryUntil = nil   // it may be off already, waiting for a permission to come back
        end(.user)
    }

    func pause(for duration: TimeInterval = 3_600) {
        guard isOn else { return }
        Journey.log(.walkPaused)
        setPause(until: .now.addingTimeInterval(duration))
    }

    func resume() {
        guard isOn, state.pausedUntil != nil else { return }
        Journey.log(.walkResumed)
        setPause(until: nil)
    }

    private func setPause(until end: Date?) {
        state.pause(until: end, at: .now)
        save()
        lookAgain()
        startClock()
    }

    private enum EndReason { case user, timer, lostPermission }

    private func end(_ reason: EndReason, tellPerson: Bool = true, sendsReport: Bool = true) {
        guard isOn else { return }
        state.countTime(until: .now)
        rest?.cancel()
        clock?.cancel()
        tracker.stop()
        session.reset()
        clearNoLocation()

        switch reason {
        case .user: state.tally.endedByUser += 1
        case .timer:
            state.tally.endedByTimer += 1
            Journey.log(.walkEnded)
        case .lostPermission: break
        }
        if reason == .timer, tellPerson, let hours = settings.autoOff.hours {
            notifier.post(.ended(hours: hours), quietly: state.isQuiet(at: .now))
        } else if reason == .lostPermission, problem == .locationOff, !isOnScreen {
            notifier.post(.locationOff, after: 5, quietly: state.isQuiet(at: .now))   // unless the app is just being opened
        } else {
            notifier.clearNotice()
        }
        state.stop()
        status = .off
        save()
        if sendsReport { sendReport() }
    }

    private func begin() {
        lastHeard = .now
        clearNoLocation()
        session.reset()
        session.places.saved = state.saved
        tracker.start()
        lookAgain()
        startClock()
    }

    // MARK: - Following the walk

    /// Turns the GPS off for a while, or back on when `seconds` is nil. See `WalkRest` for why that
    /// doesn't miss anything. Every decision comes through here, so if there's none for a minute, no
    /// positions are coming in, as in a tunnel. Then it only tries every other minute.
    private func rest(for seconds: TimeInterval?) {
        rest?.cancel()
        tracker.isResting = seconds != nil
        rest = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds ?? 60))
            if !Task.isCancelled { self?.rest(for: seconds == nil ? 60 : nil) }
        }
    }

    /// Ends a pause or the walk on time, and saves every five minutes.
    private func startClock() {
        clock?.cancel()
        guard isOn else { return }
        clock = Task { [weak self] in
            while !Task.isCancelled, let self, isOn {
                await endIfSilenced()
                guard !Task.isCancelled, isOn else { return }
                tick()
                let next = [endsAt, state.pausedUntil, Date.now.addingTimeInterval(300)].compactMap { $0 }.min() ?? .now
                try? await Task.sleep(for: .seconds(max(1, next.timeIntervalSinceNow)))
            }
        }
    }

    private func tick() {
        if let endsAt, endsAt <= .now { return end(.timer) }
        if let until = state.pausedUntil, until <= .now {
            state.pausedUntil = nil
            lookAgain()
        }
        // Quiet hours can begin while no position comes in, and they go by local time, which changes on a flight.
        if state.pausedUntil == nil, state.quietUntil(.now) != quietShown { lookAgain() }
        if state.isQuiet(at: .now) || tracker.isApproximate { lastHeard = .now }   // few come in then, and nobody waits for alerts
        show(status)
        if isLost, status == .weakSignal, !isOnScreen { sayNoLocation() } else { clearNoLocation() }
        scheduleNotice()
        save()
    }

    private var quietShown: Date? { if case .quiet(let end) = status { end } else { nil } }
    private var silence: TimeInterval { Date.now.timeIntervalSince(lastHeard) }
    /// No positions, no alerts. That's normal underground, but on iOS 27 it has happened to people above ground
    /// as well, also in Apple Maps (https://developer.apple.com/forums/thread/850746).
    private var isLost: Bool { silence > 600 }

    private func sayNoLocation() {
        guard !saidNoLocation else { return }
        saidNoLocation = true
        notifier.post(.noLocation, after: 5, quietly: true)   // unless the app is just being opened
    }

    private func clearNoLocation() {
        guard saidNoLocation else { return }
        saidNoLocation = false
        notifier.clearNoLocation()
    }

    /// Shows the status, or that the location is missing if that's what keeps the alerts from coming.
    private func show(_ next: WalkStatus) {
        var next = next
        if isLost {
            switch next {
            case .off, .paused, .quiet, .nothingChosen: break
            default: next = .weakSignal
            }
        }
        if status != next { status = next }
    }

    /// If the app gets closed, nothing here runs anymore. So iOS always has a notice that says the alerts
    /// stopped, and each tick puts it off by another 15 minutes. Without it the silence would look like
    /// there was nothing nearby. Close to the end it's the notice about that, a moment late, because
    /// normally the real one takes its place.
    private func scheduleNotice() {
        let delay: TimeInterval = 15 * 60
        if let endsAt, let hours = settings.autoOff.hours, endsAt.timeIntervalSinceNow < delay {
            notifier.post(.ended(hours: hours), after: max(1, endsAt.timeIntervalSinceNow) + 10, quietly: state.isQuiet(at: endsAt))
        } else {
            notifier.post(.closed(until: endsAt), after: delay, quietly: state.isQuiet(at: .now.addingTimeInterval(delay)))
        }
    }

    /// Without notifications Walk mode has no way to tell anyone anything, so it stops following them.
    private func endIfSilenced() async {
        guard isOn, await notifier.isDenied(), isOn else { return }
        problem = .notificationsOff
        retryUntil = .now.addingTimeInterval(600)
        end(.lostPermission)
    }

    private func receive(_ fix: WalkEngine.Fix) {
        guard isOn, fix.date.timeIntervalSinceNow > -15 else { return }   // the first one can be an old one
        lastHeard = .now
        clearNoLocation()
        if let step = updating({ session.receive(fix, state: &$0) }) { apply(step) }
    }

    /// Keeps `problem` in step with the location permission, and ends the walk if it's gone.
    private func permissionChanged() {
        guard isOn else {
            if isOnScreen, !isAsking { Task { await tryAgain() } }   // the map asked, for example
            return
        }
        guard tracker.isAllowed else {
            problem = .locationOff
            retryUntil = .now.addingTimeInterval(600)
            return end(.lostPermission)
        }
        if tracker.isApproximate {
            problem = .locationApproximate
        } else if problem == .locationApproximate {
            problem = nil
            rest(for: nil)   // the GPS was resting, because nothing it said was of use
        }
    }

    /// Something other than the position changed: a lookup finished, or the person made a choice.
    private func lookAgain() {
        guard isOn else { return }
        apply(updating { session.lookAgain(at: .now, state: &$0) })
    }

    /// Assigns `state` only if something in it changed. Assigning redraws the views that show it, and
    /// positions arrive every second.
    private func updating<T>(_ change: (inout WalkState) -> T) -> T {
        var copy = state
        let result = change(&copy)
        if copy != state { state = copy }
        return result
    }

    private func apply(_ step: WalkSession.Step) {
        show(step.status)
        if let alert = step.alert {
            notifier.post(alert)
            Journey.log(.walkAlerted)
            save()
            onAlert?(alert.record)
        }
        rest(for: step.rest)
    }

    // MARK: - What the rest of the app tells us

    /// Mirrors the person's saved places. Called whenever they change. `justNow` are those in lists that were
    /// changed a moment ago, `here` is the last exact position on screen. The other places came from the server.
    func savedPlacesChanged(_ places: [WalkSavedPlace], justNow: Set<String>, here: WalkEngine.Fix?) {
        guard places != state.saved else { return }
        let added = Set(places.map(\.placeID)).subtracting(state.saved.map(\.placeID))
        state.memory.wantToHear(about: added)
        func open(_ places: [WalkSavedPlace]) -> Set<String> { Set(places.filter { !$0.isDone }.map(\.placeID)) }
        let new = open(places).subtracting(open(state.saved)).intersection(justNow)   // or someone took a tick off again
        session.justSaved(new, at: .now, near: here)
        for place in places where new.contains(place.placeID) {
            state.memory.justSaved[place.placeID] = session.mayHaveSavedNearby(place, within: settings.distance.meters) ? .now : nil
        }
        state.saved = places
        session.places.saved = places
        save()
        lookAgain()
    }

    /// A guide was opened, so there's no need to "discover" that place on the next walk.
    func guideOpened(placeID: String) {
        state.memory.opened[placeID] = .now
        save()
    }

    /// Someone cleared their recently viewed places, so Walk mode doesn't keep a list of them either.
    func forgetOpenedGuides() {
        state.memory.opened = [:]
        save()
    }

    func unmute(_ place: WalkMutedPlace) {
        Journey.log(.walkUnmuted)
        state.memory.muted.removeAll { $0.id == place.id }
        save()
        lookAgain()
    }

    /// An event is silent when it's muted itself, or its venue is.
    func isMuted(_ record: WalkRecord) -> Bool { state.memory.muted.contains { $0.id == record.placeID || $0.id == record.muted.id } }

    func unmute(_ record: WalkRecord) {
        Journey.log(.walkUnmuted)
        state.memory.muted.removeAll { $0.id == record.placeID || $0.id == record.muted.id }
        save()
        lookAgain()
    }

    func clearRecentAlerts() {
        Journey.log(.walkAlertsCleared)
        state.memory.alerts = []
        save()
    }

    /// Someone is deleting their account. No totals from now on, because they would create the account's
    /// record on the server again.
    func endWithoutReport() {
        retryUntil = nil
        end(.user, sendsReport: false)
        report?.cancel()
        state.tally = WalkTally()
        save()
    }

    /// Someone signed out or deleted their account. Ends the walk and clears where they've been.
    func forgetPerson() {
        endWithoutReport()
        state.forgetPerson()
        save()
        notifier.removeAll()
    }

    // MARK: - Taps on alerts

    func handleTap(_ tap: WalkTap, action: String) {
        let record = tap.record
        if action != UNNotificationDismissActionIdentifier {
            Journey.log(tap.isExample ? .walkExampleTapped : .walkAlertTapped, WalkNotifier.Action(rawValue: action)?.detail ?? .guide)
        }
        switch WalkNotifier.Action(rawValue: action) {
        case .pause:
            pause()
        case .mute:
            guard !tap.isExample else { return }
            mute(record)
        case .directions, nil:
            guard action != UNNotificationDismissActionIdentifier else { return }
            if !tap.isExample { markOpened(record) }
            open(record, directions: action == WalkNotifier.Action.directions.rawValue)
        }
    }

    /// Opens an alert's guide, from the notification or from the list of recent alerts.
    func open(_ record: WalkRecord, directions: Bool = false) {
        openRequest = OpenRequest(placeID: record.placeID, name: record.name, point: record.point,
                                  types: record.types, wantsDirections: directions)
    }

    func mute(_ record: WalkRecord) {
        guard state.memory.mute(record.muted) else { return }
        Journey.log(.walkMuted)
        state.tally.muted += 1
        save()
        lookAgain()
    }

    private func markOpened(_ record: WalkRecord) {
        guard let i = state.memory.alerts.firstIndex(where: { $0.id == record.id }), !state.memory.alerts[i].opened else { return }
        state.memory.alerts[i].opened = true
        state.tally.countOpened(record.kind)
        save()
    }

    /// Sends a sample five seconds from now, which leaves time to lock the phone and see it arrive.
    /// False if notifications are off.
    func sendExample() async -> Bool {
        guard await notifier.requestPermission() else { return false }
        Journey.log(.walkExampleSent)
        if problem == .notificationsOff { problem = nil }
        let place = state.saved.first { !$0.isDone }.map(WalkCandidate.init) ?? Self.example
        let copy = WalkCopy(place, meters: 190, at: .now)
        notifier.post(.init(copy: copy, record: WalkRecord(place, note: copy.note, at: .now), worth: 1), after: 5, isExample: true)
        return true
    }

    private static let example = WalkCandidate(
        placeID: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Eiffel Tower",
        point: GeoPoint(lat: 48.8584, lng: 2.2945), types: ["tourist_attraction", "monument"], kind: .popular,
        typeLabel: "Monument", rating: 4.7, ratingCount: 400_000,
        blurb: "It was meant to be torn down after 20 years.")

    // MARK: - Saving and totals

    private func save() {
        state.countTime(until: .now)
        state.memory.prune(now: .now)
        do { try file.save(state) }
        catch { Logger.app.error("walk mode save: \(error.localizedDescription, privacy: .public)") }
    }

    /// Sends the anonymous totals. If that fails they stay here and go with the next report.
    private func sendReport() {
        let tally = state.tally
        guard !DemoMode.isOn, !tally.isEmpty, report == nil else { return }
        state.lastReport = .now
        let body = WalkReport(tally, settings: settings)
        // Without this iOS may stop the app halfway, right after the walk ended with the phone locked. The
        // totals would then go out twice.
        let time = BackgroundTime("Send Walk mode's totals")
        time.begin()
        report = Task {
            defer { report = nil; time.end() }
            do {
                try await WalkFinder().send(body)
                guard !Task.isCancelled else { return }
                state.tally.subtract(tally)
                save()
            } catch {
                Logger.network.error("walk mode report: \(error.localizedDescription, privacy: .public)")
            }
        }
    }
}

/// Receives notification taps. iOS calls it off the main actor, so it hands over what it needs.
private final class WalkTapReceiver: NSObject, UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                                            withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
        completionHandler([.banner, .list, .sound])
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse,
                                            withCompletionHandler completionHandler: @escaping () -> Void) {
        let tap = WalkTap(userInfo: response.notification.request.content.userInfo)
        let action = response.actionIdentifier
        DispatchQueue.main.async {
            if let tap { WalkMode.shared.handleTap(tap, action: action) } else { WalkMode.shared.shouldShowScreen = true }
            completionHandler()
        }
    }
}
