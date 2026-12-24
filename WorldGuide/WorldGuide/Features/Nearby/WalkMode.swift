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
///    phone, and the alerts are local notifications, so no server learns where anyone walks.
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
        /// Nil for a trending place that hasn't been matched to Google yet.
        var placeID: String?
        var name: String
        var point: GeoPoint
        var types: [String]
        var wantsDirections: Bool
    }

    private(set) var status: WalkStatus
    private(set) var problem: Problem?
    var openRequest: OpenRequest?

    var isOn: Bool { state.isOn }
    var endsAt: Date? { state.endsAt }
    var recentAlerts: [WalkRecord] { state.memory.alerts.reversed() }
    var mutedPlaces: [WalkMutedPlace] { state.memory.muted }
    var savedCount: Int { state.saved.count { !$0.isDone } }
    var alertsToday: Int {
        let today = Calendar.current.startOfDay(for: .now)
        return state.memory.alerts.count { $0.date >= today }
    }

    var settings: WalkSettings {
        get { state.settings }
        set {
            let old = state.settings
            guard newValue != old else { return }
            state.settings = newValue
            if isOn, newValue.autoOff != old.autoOff {
                state.endsAt = newValue.autoOff.end(from: .now)
                startClock()
            }
            if newValue.interests != old.interests { session.places.interestsChanged() }
            save()
            lookAgain()
        }
    }

    // MARK: - Internals

    /// Views follow this. Change it through `updating` from anything that runs with every position.
    private var state: WalkState
    @ObservationIgnored private let file: WalkStateFile
    @ObservationIgnored private let notifier = WalkNotifier()
    @ObservationIgnored private let tapReceiver = WalkTapReceiver()
    @ObservationIgnored private let session: WalkSession
    /// Made when it's first needed, so it costs nothing while Walk mode is off.
    @ObservationIgnored private lazy var tracker = WalkTracker(
        onPosition: { [weak self] in self?.receive($0) }, onPermissionChange: { [weak self] in self?.permissionChanged() })

    @ObservationIgnored private var rest: Task<Void, Never>?
    @ObservationIgnored private var clock: Task<Void, Never>?
    @ObservationIgnored private var report: Task<Void, Never>?
    /// Set when a missing permission kept Walk mode off. Coming back from Settings with it fixed
    /// before then turns Walk mode on after all.
    @ObservationIgnored private var retryUntil: Date?

    init(file: WalkStateFile, source: any WalkSource, state: WalkState? = nil) {
        var state = state ?? file.load()
        state.memory.prune(now: .now)
        self.state = state
        status = state.isOn ? .starting : .off
        self.file = file
        session = WalkSession(places: WalkPlaces(source: source))
        session.places.onChange = { [weak self] in self?.lookAgain() }
    }

    /// Call while the app is launching. iOS only delivers the tap that opened the app if the delegate is
    /// set by then.
    func appDidLaunch() {
        UNUserNotificationCenter.current().delegate = tapReceiver
        notifier.registerActions()
        NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { WalkMode.shared.appBecameActive() }
        }
    }

    private func appBecameActive() {
        if isOn, !tracker.isRunning { carryOn() }
        if !isOn || (state.lastReport ?? .distantPast) < .now.addingTimeInterval(-6 * 3_600) { sendReport() }
        Task {
            if problem == .notificationsOff, await notifier.isAllowed() { problem = nil }
            if problem == .locationOff, tracker.isAllowed { problem = nil }
            if isOn, await notifier.isDenied() { problem = .notificationsOff }
            if !isOn, problem == nil, let retryUntil, retryUntil > .now { await turnOn() }
        }
    }

    /// The app was closed during a walk and is open again.
    private func carryOn() {
        state.countedUntil = .now   // nobody was watching in between
        if let endsAt, endsAt <= .now { return end(.timer, tellPerson: false) }
        tracker.isAllowed ? begin() : permissionChanged()
    }

    // MARK: - On and off

    /// Turns Walk mode on, asking for permission the first time. Has to be called with the app on screen,
    /// or iOS won't let it follow the location.
    func turnOn() async {
        guard !isOn else { return }
        problem = await missingPermission()
        retryUntil = problem == nil ? nil : .now.addingTimeInterval(600)
        guard problem == nil, !isOn else { return }
        state.start(at: .now)
        begin()
        permissionChanged()
    }

    private func missingPermission() async -> Problem? {
        guard await notifier.requestPermission() else { return .notificationsOff }
        return await tracker.requestPermission() ? nil : .locationOff
    }

    func turnOff() { end(.user) }

    func pause(for duration: TimeInterval = 3_600) {
        guard isOn else { return }
        state.pausedUntil = .now.addingTimeInterval(duration)
        lookAgain()
        startClock()
    }

    func resume() {
        guard isOn, state.pausedUntil != nil else { return }
        state.pausedUntil = nil
        lookAgain()
        save()
    }

    private enum EndReason { case user, timer, lostPermission }

    private func end(_ reason: EndReason, tellPerson: Bool = true, sendsReport: Bool = true) {
        guard isOn else { return }
        state.countTime(until: .now)
        rest?.cancel()
        clock?.cancel()
        tracker.stop()
        session.reset()
        notifier.cancelStoppedNotice()

        switch reason {
        case .user: state.tally.endedByUser += 1
        case .timer:
            state.tally.endedByTimer += 1
            if tellPerson, let hours = settings.autoOff.hours { notifier.postEnded(after: hours) }
        case .lostPermission: break
        }
        state.stop()
        status = .off
        save()
        if sendsReport { sendReport() }
    }

    private func begin() {
        notifier.clearNotices()
        session.reset()
        session.places.saved = state.saved
        tracker.start()
        lookAgain()
        startClock()
    }

    // MARK: - Following the walk

    /// Turns the GPS off for a while, or back on when `seconds` is nil. See `WalkRest` for why that
    /// doesn't miss anything.
    private func rest(for seconds: TimeInterval?) {
        rest?.cancel()
        tracker.isResting = seconds != nil
        guard let seconds else { return }
        rest = Task { [tracker] in
            try? await Task.sleep(for: .seconds(seconds))
            if !Task.isCancelled { tracker.isResting = false }
        }
    }

    /// Ends a pause or the walk on time. Also saves every five minutes, and each time pushes the "Walk
    /// mode stopped" notice further into the future. If iOS closes the app, that notice is what tells
    /// the person, instead of a silence that looks like there was nothing nearby.
    private func startClock() {
        clock?.cancel()
        clock = Task { [weak self] in
            while !Task.isCancelled, let self, isOn {
                tick()
                let next = [endsAt, state.pausedUntil, Date.now.addingTimeInterval(300)].compactMap { $0 }.min() ?? .now
                try? await Task.sleep(for: .seconds(max(1, next.timeIntervalSinceNow)))
            }
        }
    }

    private func tick() {
        if let endsAt, endsAt <= .now { return end(.timer) }
        if let until = state.pausedUntil, until <= .now { resume() }
        notifier.scheduleStoppedNotice(in: 15 * 60)
        save()
    }

    private func receive(_ fix: WalkEngine.Fix) {
        guard isOn, fix.date.timeIntervalSinceNow > -15 else { return }   // the first one can be an old one
        if let step = updating({ session.receive(fix, state: &$0) }) { apply(step) }
    }

    /// Keeps `problem` in step with the location permission, and ends the walk if it's gone.
    private func permissionChanged() {
        guard isOn else { return }
        guard tracker.isAllowed else {
            problem = .locationOff
            retryUntil = .now.addingTimeInterval(600)
            return end(.lostPermission)
        }
        if tracker.isApproximate { problem = .locationApproximate }
        else if problem == .locationApproximate { problem = nil }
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
        if status != step.status { status = step.status }
        if let alert = step.alert {
            notifier.post(alert)
            save()
        }
        rest(for: step.rest)
    }

    // MARK: - What the rest of the app tells us

    /// Mirrors the person's saved places. Called whenever they change.
    func savedPlacesChanged(_ places: [WalkSavedPlace]) {
        guard places != state.saved else { return }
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

    func unmute(_ place: WalkMutedPlace) {
        state.memory.muted.removeAll { $0.id == place.id }
        save()
    }

    func clearRecentAlerts() {
        state.memory.alerts = []
        save()
    }

    /// Someone signed out or deleted their account. Ends the walk and clears where they've been. No
    /// totals are sent, because that would create the deleted account's server record again.
    func forgetPerson() {
        end(.user, sendsReport: false)
        report?.cancel()
        state.forgetPerson()
        save()
        notifier.removeAll()
    }

    // MARK: - Taps on alerts

    func handleTap(_ tap: WalkTap, action: String) {
        let record = tap.record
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
        state.memory.mute(id: record.placeID ?? record.candidateID, name: record.name)
        state.tally.muted += 1
        save()
    }

    private func markOpened(_ record: WalkRecord) {
        guard let i = state.memory.alerts.firstIndex(where: { $0.id == record.id }), !state.memory.alerts[i].opened else { return }
        state.memory.alerts[i].opened = true
        state.tally.countOpened(record.kind)
        save()
    }

    /// Sends a sample five seconds from now, which leaves time to lock the phone and see it arrive.
    func sendExample() async {
        guard await notifier.requestPermission() else { problem = .notificationsOff; return }
        if problem == .notificationsOff { problem = nil }
        let place = state.saved.first { !$0.isDone }.map {
            WalkCandidate(id: $0.placeID, placeID: $0.placeID, name: $0.name, point: $0.point, types: $0.types,
                          kind: .favorite, listName: $0.listName)
        } ?? Self.example
        let copy = WalkCopy(place, meters: 190)
        let record = WalkRecord(id: UUID(), date: .now, kind: place.kind, candidateID: place.id, placeID: place.placeID,
                                name: place.name, point: place.point, types: place.types, note: copy.note)
        notifier.post(.init(copy: copy, record: record, worth: 1), after: 5, isExample: true)
    }

    private static let example = WalkCandidate(
        id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", placeID: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Eiffel Tower",
        point: GeoPoint(lat: 48.8584, lng: 2.2945), types: ["tourist_attraction", "monument"], kind: .popular,
        typeLabel: "Monument", rating: 4.7, ratingCount: 400_000,
        blurb: "It was meant to be torn down after 20 years.")

    // MARK: - Saving and totals

    private func save() {
        state.countTime(until: .now)
        do { try file.save(state) }
        catch { Logger.app.error("walk mode save: \(error.localizedDescription, privacy: .public)") }
    }

    /// Sends the anonymous totals. If that fails they stay here and go with the next report.
    private func sendReport() {
        let tally = state.tally
        guard !DemoMode.isOn, !tally.isEmpty, report == nil else { return }
        state.lastReport = .now
        let body = WalkReport(tally, settings: settings)
        report = Task {
            defer { report = nil }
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
            if let tap { WalkMode.shared.handleTap(tap, action: action) }
            completionHandler()
        }
    }
}
