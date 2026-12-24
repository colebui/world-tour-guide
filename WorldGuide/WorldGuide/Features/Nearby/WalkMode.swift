import CoreLocation
import Foundation
import Observation
import UIKit
import UserNotifications

/// Walk mode: while it's on, World Guide tells you when you walk near a favorite or somewhere worth
/// a look, even with the phone locked in your pocket.
///
/// How it works, and why:
///  - Location comes from `CLLocationUpdate.liveUpdates` held open by a `CLBackgroundActivitySession`.
///    That needs only "While Using the App" permission, shows iOS's own location indicator the whole
///    time, and reports real positions every second. The alternative, region monitoring, needs "Always"
///    permission, allows 20 places, and is too coarse to notice a place 100 m away.
///  - `WalkEngine` compares each position with nearby places and decides. Everything is decided here
///    on the phone, and the alerts are local notifications, so no server learns where anyone walks.
///  - `WalkFinder` looks up popular places only when the answer could lead to an alert, with the
///    location rounded to about 100 m. Results are kept in memory for the walk, not saved.
///  - It turns itself off (after four hours by default), so it can't be left running by accident.
///
/// The rules are in WalkEngine.swift, the choices in WalkSettings.swift, the wording in WalkCopy.swift.
@MainActor @Observable
final class WalkMode {
    static let shared = WalkMode()

    enum Status: Equatable {
        case off
        /// On, but no position yet.
        case starting
        case looking
        case paused(until: Date)
        case holding(WalkEngine.Hold)
    }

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
        var placeID: String?
        var name: String
        var point: GeoPoint
        var types: [String]
        var wantsDirections: Bool
    }

    private(set) var status: Status = .off
    private(set) var problem: Problem?
    var openRequest: OpenRequest?

    var isOn: Bool { state.startedAt != nil }
    var endsAt: Date? { state.endsAt }
    var recentAlerts: [WalkRecord] { state.memory.alerts.reversed() }
    var mutedPlaces: [WalkMutedPlace] { state.memory.muted }
    var trendingAvailable: Bool { state.trendingAvailable }
    var savedCount: Int { state.saved.count { !$0.isDone } }
    var alertsToday: Int {
        let today = Calendar.current.startOfDay(for: .now)
        return state.memory.alerts.count { $0.date >= today }
    }

    var settings: WalkSettings {
        get { state.settings }
        set {
            guard newValue != state.settings else { return }
            let old = state.settings
            state.settings = newValue
            if isOn, newValue.autoOff != old.autoOff {
                state.endsAt = newValue.autoOff.end(from: .now)
                startTimer()
            }
            if newValue.interests != old.interests { popular = []; lastSearch = nil }
            save()
            rebuildCandidates()
        }
    }

    // MARK: - Internals

    private var state: WalkState
    @ObservationIgnored private let file: WalkStateFile
    @ObservationIgnored private let finder = WalkFinder()
    @ObservationIgnored private let notifier = WalkNotifier()
    @ObservationIgnored private let tapReceiver = WalkTapReceiver()

    @ObservationIgnored private var engine = WalkEngine()
    @ObservationIgnored private var service: CLServiceSession?
    @ObservationIgnored private var background: CLBackgroundActivitySession?
    @ObservationIgnored private var updates: Task<Void, Never>?
    @ObservationIgnored private var timer: Task<Void, Never>?
    /// Live updates pause while the phone is still, and iOS may then suspend the app and later close
    /// it, which would end the walk over lunch without a word. A second, very coarse location request
    /// (cell towers, no GPS) keeps the app running, and lets the timer turn Walk mode off on time.
    @ObservationIgnored private let keepAlive = CLLocationManager()

    @ObservationIgnored private var candidates: [WalkCandidate] = []
    @ObservationIgnored private var popular: [WalkCandidate] = []
    @ObservationIgnored private var hot: [WalkCandidate] = []
    @ObservationIgnored private var events: [WalkCandidate] = []
    @ObservationIgnored private var highlights: [String: WalkFinder.Highlight] = [:]
    @ObservationIgnored private var askedHighlights: Set<String> = []

    @ObservationIgnored private var lastEvaluated: WalkEngine.Fix?
    @ObservationIgnored private var lastFix: WalkEngine.Fix?
    @ObservationIgnored private var lastSearch: WalkSearchPolicy.Mark?
    @ObservationIgnored private var lastTrending: WalkSearchPolicy.Mark?
    @ObservationIgnored private var searchBackoff = Backoff()
    @ObservationIgnored private var trendingBackoff = Backoff()
    @ObservationIgnored private var highlightBackoff = Backoff()
    @ObservationIgnored private var lookups: [String: Task<Void, Never>] = [:]

    init(file: WalkStateFile = .standard) {
        self.file = file
        state = file.load()
        state.memory.prune(now: .now)
    }

    /// Call while the app is launching, before any view exists. iOS can start the app in the background
    /// to carry on with a walk, and it only delivers a tap on an alert if the delegate is already set.
    func appDidLaunch() {
        UNUserNotificationCenter.current().delegate = tapReceiver
        notifier.registerActions()
        NotificationCenter.default.addObserver(forName: UIApplication.willEnterForegroundNotification,
                                               object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { WalkMode.shared.appCameForward() }
        }
        guard isOn else { return }
        if let endsAt, endsAt <= .now { return end(.timer, at: endsAt) }
        switch keepAlive.authorizationStatus {
        case .authorizedWhenInUse, .authorizedAlways: begin()
        default: end(.lostPermission)
        }
    }

    // MARK: - On and off

    /// Turns Walk mode on, asking for permission the first time. Has to be called with the app open,
    /// because iOS only lets a visible app start following the location.
    func turnOn() async {
        guard !isOn else { return }
        problem = nil
        guard await notifier.requestPermission() else { problem = .notificationsOff; return }
        switch keepAlive.authorizationStatus {
        case .denied, .restricted: problem = .locationOff; return
        default: break   // .notDetermined: starting the updates makes iOS ask
        }
        guard !isOn else { return }
        notifier.clearEnded()
        let now = Date.now
        state.startedAt = now
        state.endsAt = settings.autoOff.end(from: now)
        state.pausedUntil = nil
        state.countedUntil = now
        state.tally.sessions += 1
        save()
        begin()
    }

    func turnOff() { end(.user) }

    func pause(for duration: TimeInterval = 3_600) {
        let until = Date.now.addingTimeInterval(duration)
        state.pausedUntil = until
        if isOn { status = .paused(until: until) }
        save()
    }

    func resume() {
        state.pausedUntil = nil
        if isOn { status = .looking }
        lastEvaluated = nil
        save()
    }

    private enum EndReason { case user, timer, lostPermission }

    private func end(_ reason: EndReason, at date: Date = .now) {
        guard isOn else { return }
        countTime(until: date)
        updates?.cancel(); updates = nil
        timer?.cancel(); timer = nil
        lookups.values.forEach { $0.cancel() }
        lookups = [:]
        keepAlive.stopUpdatingLocation()
        background?.invalidate(); background = nil
        service?.invalidate(); service = nil
        popular = []; hot = []; events = []; highlights = [:]; askedHighlights = []; candidates = []
        lastSearch = nil; lastTrending = nil; lastEvaluated = nil; lastFix = nil

        switch reason {
        case .user: state.tally.endedByUser += 1
        case .timer:
            state.tally.endedByTimer += 1
            if let hours = settings.autoOff.hours { notifier.postEnded(after: hours) }
        case .lostPermission: break
        }
        state.startedAt = nil
        state.endsAt = nil
        state.pausedUntil = nil
        state.countedUntil = nil
        status = .off
        save()
        sendReport()
    }

    private func begin() {
        guard Self.canRunInBackground else {
            assertionFailure("Add 'location' to UIBackgroundModes in Info.plist")
            return
        }
        engine = WalkEngine()
        status = .starting
        rebuildCandidates()
        service = CLServiceSession(authorization: .whenInUse)
        background = CLBackgroundActivitySession()

        keepAlive.desiredAccuracy = kCLLocationAccuracyThreeKilometers
        keepAlive.activityType = .fitness
        keepAlive.pausesLocationUpdatesAutomatically = false
        keepAlive.allowsBackgroundLocationUpdates = true
        keepAlive.startUpdatingLocation()

        updates?.cancel()
        updates = Task { [weak self] in
            do {
                for try await update in CLLocationUpdate.liveUpdates(.fitness) {
                    guard !Task.isCancelled else { return }
                    self?.receive(update)
                }
            } catch {
                print("walk mode location error: \(error)")
            }
        }
        startTimer()
    }

    private func startTimer() {
        timer?.cancel()
        timer = nil
        guard let endsAt = state.endsAt else { return }
        timer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, endsAt.timeIntervalSinceNow)))
            guard !Task.isCancelled else { return }
            self?.end(.timer)
        }
    }

    /// Setting `allowsBackgroundLocationUpdates` without this key crashes the app, so check first.
    private static var canRunInBackground: Bool {
        (Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String])?.contains("location") == true
    }

    private func appCameForward() {
        Task {
            if problem == .notificationsOff, await notifier.isAllowed() { problem = nil }
            if problem == .locationOff, [.authorizedWhenInUse, .authorizedAlways].contains(keepAlive.authorizationStatus) { problem = nil }
            if isOn, await notifier.isDenied() { problem = .notificationsOff }
        }
        guard isOn else { return sendReport() }
        if let endsAt, endsAt <= .now { return end(.timer, at: endsAt) }
        if updates == nil { begin() }
        if (state.lastReport ?? .distantPast) < .now.addingTimeInterval(-6 * 3_600) { sendReport() }
    }

    // MARK: - Following the walk

    private func receive(_ update: CLLocationUpdate) {
        if update.authorizationDenied || update.authorizationDeniedGlobally || update.authorizationRestricted {
            problem = .locationOff
            return end(.lostPermission)
        }
        if update.accuracyLimited { problem = .locationApproximate }
        else if problem == .locationApproximate { problem = nil }

        guard let location = update.location else { return }
        receive(WalkEngine.Fix(point: GeoPoint(location.coordinate), accuracy: location.horizontalAccuracy,
                               speed: location.speed >= 0 ? location.speed : nil, date: location.timestamp))
    }

    private func receive(_ fix: WalkEngine.Fix) {
        guard isOn else { return }
        if let endsAt, endsAt <= .now { return end(.timer, at: endsAt) }
        engine.track(fix)
        lastFix = fix
        countTime(until: .now)

        // Fixes arrive every second; a walker covers about a meter in that time.
        if let last = lastEvaluated, fix.date.timeIntervalSince(last.date) < 5, last.point.distance(to: fix.point) < 15 { return }
        lastEvaluated = fix

        if let until = state.pausedUntil {
            guard until <= .now else { return show(.paused(until: until)) }
            state.pausedUntil = nil
        }
        switch engine.evaluate(fix, candidates: candidates, settings: settings, memory: state.memory) {
        case .alert(let place, let meters):
            show(.looking)
            alert(place, meters: meters)
        case .hold(.nothingNearby):
            show(.looking)
        case .hold(let reason):
            show(.holding(reason))
        }
        lookAround(fix)
    }

    /// Only touches `status` when it changes, so an open Walk mode screen isn't redrawn every second.
    private func show(_ new: Status) { if status != new { status = new } }

    private func alert(_ place: WalkCandidate, meters: Double) {
        let copy = WalkCopy(place, meters: meters)
        let record = WalkRecord(id: UUID(), date: .now, kind: place.kind, candidateID: place.id, placeID: place.placeID,
                                name: place.name, point: place.point, types: place.types, line: copy.body)
        state.memory.remember(record, key: place.memoryKey)
        state.tally.countSent(place.kind)
        save()
        notifier.post(copy, record: record, worth: place.worth)
    }

    // MARK: - Finding places

    /// Starts whichever lookups are due. Each kind runs at most once at a time.
    private func lookAround(_ fix: WalkEngine.Fix) {
        let now = fix.date
        guard fix.accuracy >= 0, fix.accuracy <= 200, settings.quietUntil(now, calendar: .current) == nil,
              !(settings.onlyWalking && engine.isMovingFast(at: now)) else { return }
        let ready = WalkEngine.waitUntil(.popular, at: now, settings: settings, memory: state.memory, calendar: .current)

        if settings.includes(.popular), searchBackoff.isOver(now),
           WalkSearchPolicy.shouldSearch(at: fix.point, now: now, last: lastSearch, searchesToday: state.searches(on: now), ready: ready) {
            run("popular") { [self] in
                state.countSearch(at: now)
                lastSearch = .init(point: fix.point.rounded(decimals: 3), date: now)
                do {
                    popular = try await finder.popular(around: fix.point, interests: settings.interests.compactMap(Interest.init))
                    searchBackoff.reset()
                } catch where !Task.isCancelled {
                    print("walk mode search error: \(error)")
                    lastSearch = nil
                    searchBackoff.fail(at: now)
                } catch {}
            }
        }

        if settings.hot || settings.events, trendingBackoff.isOver(now), ready.map({ $0.timeIntervalSince(now) <= 60 }) ?? true,
           lastTrending.map({ now.timeIntervalSince($0.date) > 20 * 60 || $0.point != fix.point.rounded(decimals: 2) }) ?? true {
            run("trending") { [self] in
                lastTrending = .init(point: fix.point.rounded(decimals: 2), date: now)
                do {
                    (hot, events) = try await finder.trending(around: fix.point)
                    trendingBackoff.reset()
                    if !state.trendingAvailable { state.trendingAvailable = true; save() }
                } catch where !Task.isCancelled {
                    trendingBackoff.fail(at: now, isMissing: (error as? WalkFinder.FinderError) == .notAvailable)
                } catch {}
            }
        }

        if highlightBackoff.isOver(now) {
            let wanted = candidates.filter {
                $0.placeID != nil && $0.blurb == nil && !askedHighlights.contains($0.id)
                    && $0.point.distance(to: fix.point) <= WalkSearchPolicy.radius
                    && WalkEngine.isEligible($0, at: now, settings: settings, memory: state.memory)
            }
            .sorted { $0.point.distance(to: fix.point) < $1.point.distance(to: fix.point) }
            .prefix(40).compactMap(\.placeID)
            if !wanted.isEmpty {
                run("highlights") { [self] in
                    do {
                        for highlight in try await finder.highlights(for: Array(Set(wanted))) { highlights[highlight.placeID] = highlight }
                        askedHighlights.formUnion(wanted)
                        highlightBackoff.reset()
                    } catch where !Task.isCancelled {
                        highlightBackoff.fail(at: now, isMissing: (error as? WalkFinder.FinderError) == .notAvailable)
                    } catch {}
                }
            }
        }
    }

    private func run(_ name: String, _ work: @escaping @MainActor () async -> Void) {
        guard lookups[name] == nil else { return }
        lookups[name] = Task { [weak self] in
            await work()
            guard let self, !Task.isCancelled else { return }
            lookups[name] = nil
            rebuildCandidates()
        }
    }

    private func rebuildCandidates() {
        guard isOn else { return }
        candidates = WalkCandidate.merge(saved: state.saved, popular: popular, hot: hot, events: events).map { place in
            guard let known = place.placeID.flatMap({ highlights[$0] }) else { return place }
            var copy = place
            copy.blurb = copy.blurb ?? known.blurb
            copy.notifyWorthy = known.notifyWorthy
            copy.richness = known.richness
            return copy
        }
        lastEvaluated = nil   // look again with the new places right away
    }

    // MARK: - What the rest of the app tells us

    /// Mirrors the person's saved places. Called whenever they change.
    func savedPlacesChanged(_ places: [WalkSavedPlace]) {
        guard places != state.saved else { return }
        state.saved = places
        save()
        rebuildCandidates()
    }

    /// A guide was opened, so there's no need to "discover" that place on the next walk.
    func guideOpened(placeID: String) {
        state.memory.opened[placeID] = .now
        save()
    }

    func unmute(_ place: WalkMutedPlace) {
        state.memory.muted.removeAll { $0.id == place.id }
        save()
        rebuildCandidates()
    }

    func clearRecentAlerts() {
        state.memory.alerts = []
        save()
    }

    /// Forgets everything, for account deletion.
    func eraseEverything() {
        turnOff()
        state = WalkState()
        file.erase()
        UNUserNotificationCenter.current().removeAllDeliveredNotifications()
    }

    // MARK: - Taps on alerts

    func handleTap(_ tap: WalkTap, action: String) {
        let record = tap.record
        switch WalkNotifier.Action(rawValue: action) {
        case .pause:
            pause()
        case .mute:
            guard !tap.isExample else { return }
            state.memory.mute(id: record.placeID ?? record.candidateID, name: record.name)
            state.tally.muted += 1
            save()
            rebuildCandidates()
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
        let here = lastFix?.point
        let place = candidates.filter { $0.placeID != nil }
            .min { a, b in here.map { a.point.distance(to: $0) < b.point.distance(to: $0) } ?? (a.kind.priority > b.kind.priority) }
            ?? state.saved.first { !$0.isDone }.map {
                WalkCandidate(id: $0.placeID, placeID: $0.placeID, name: $0.name, point: $0.point, types: $0.types,
                              kind: .favorite, listName: $0.listName)
            }
            ?? Self.example
        let copy = WalkCopy(place, meters: 190)
        let record = WalkRecord(id: UUID(), date: .now, kind: place.kind, candidateID: place.id, placeID: place.placeID,
                                name: place.name, point: place.point, types: place.types, line: copy.body)
        notifier.post(copy, record: record, worth: 1, after: 5, isExample: true)
    }

    private static let example = WalkCandidate(
        id: "ChIJLU7jZClu5kcR4PcOOO6p3I0", placeID: "ChIJLU7jZClu5kcR4PcOOO6p3I0", name: "Eiffel Tower",
        point: GeoPoint(lat: 48.8584, lng: 2.2945), types: ["tourist_attraction", "monument"], kind: .popular,
        typeLabel: "Monument", rating: 4.7, ratingCount: 400_000,
        blurb: "It was meant to be torn down after 20 years.")

    // MARK: - Saving and totals

    private func save() { file.save(state) }

    /// Adds the time since the last count. Not saved every second; `save()` runs with the next change.
    private func countTime(until date: Date) {
        guard let from = state.countedUntil, date > from else { return }
        state.tally.secondsOn += date.timeIntervalSince(from)
        state.countedUntil = date
    }

    /// Sends the anonymous totals. If that fails they stay here and go with the next report.
    private func sendReport() {
        let tally = state.tally
        guard !tally.isEmpty else { return }
        state.lastReport = .now
        let report = WalkReport(tally, settings: settings)
        Task {
            do {
                try await finder.report(report)
                state.tally.subtract(tally)
                save()
            } catch {
                print("walk mode report not sent: \(error)")
            }
        }
    }

    /// Waits longer after each failure: 1.5 minutes, 3, 6, up to 30. An endpoint that doesn't exist
    /// yet is tried once an hour.
    private struct Backoff {
        private var failures = 0
        private var until: Date?

        func isOver(_ now: Date) -> Bool { until.map { now >= $0 } ?? true }
        mutating func reset() { self = Backoff() }
        mutating func fail(at now: Date, isMissing: Bool = false) {
            failures += 1
            until = now.addingTimeInterval(isMissing ? 3_600 : min(90 * pow(2, Double(failures - 1)), 1_800))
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
