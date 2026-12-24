import Foundation

/// Decides, from one location fix at a time, whether to alert and about what. Pure: the same walk
/// always gives the same alerts, which is how the tests check it.
///
/// A place gets an alert when all of these hold:
///  1. The fix is good enough for the chosen distance, and the person is on foot, not in a car or train.
///  2. The place is within the chosen distance and its kind is switched on.
///  3. It isn't muted, ticked off, already opened (popular places) or alerted about recently.
///  4. Enough time has passed since the last alert, and today's limit isn't used up. Favorites skip
///     the limit and wait only a minute, because the person asked for them by name.
/// When several places qualify, favorites go first, then events, trending, and popular places, with
/// better and closer places ahead of others.
nonisolated struct WalkEngine: Sendable {
    /// One location reading.
    struct Fix: Hashable, Sendable {
        var point: GeoPoint
        /// Radius of uncertainty in meters. Negative means invalid, as in Core Location.
        var accuracy: Double
        /// Meters per second, or nil when the phone doesn't know.
        var speed: Double?
        var date: Date
    }

    enum Outcome: Equatable, Sendable {
        case alert(WalkCandidate, meters: Double)
        case hold(Hold)
    }

    /// Why nothing was sent. Shown as the status line on the Walk mode screen.
    enum Hold: Equatable, Sendable {
        case weakSignal
        case movingFast
        case waiting(until: Date)
        case nothingNearby
    }

    /// Faster than a good runner (about 14 km/h): a bike, a bus, a car.
    static let fastSpeed = 4.0
    /// Fast readings in a row before we believe them; GPS jumps between tall buildings.
    static let fastStreak = 3
    /// Stay quiet this long after the last fast reading, so a red light doesn't look like a walk.
    static let settleTime: TimeInterval = 60

    private var fastCount = 0
    private var lastFastDate: Date?
    private var lastTracked: Date?
    /// An earlier fix to measure speed from when Core Location doesn't report one.
    private var anchor: Fix?

    init() {}

    // MARK: - Movement

    /// Feeds one fix into the speed check. Call it for every fix, including ones that aren't evaluated.
    mutating func track(_ fix: Fix) {
        guard fix.accuracy >= 0, fix.accuracy <= 150 else { return }
        lastTracked = fix.date
        guard let speed = fix.speed else { return trackWithoutSpeed(fix) }
        anchor = fix
        if speed > Self.fastSpeed {
            fastCount += 1
            if fastCount >= Self.fastStreak { lastFastDate = fix.date }
        } else {
            fastCount = 0
        }
    }

    /// True while riding and for a minute after.
    func isMovingFast(at date: Date) -> Bool {
        guard let lastFastDate else { return false }
        return date.timeIntervalSince(lastFastDate) < Self.settleTime
    }

    /// True if the latest reading was fast, so there's no sign yet that the ride is over.
    var isRidingNow: Bool { lastFastDate != nil && lastFastDate == lastTracked }

    /// Whether to hold back at this fix. One fast reading is enough to wait a moment, even if it turns
    /// out to be a GPS jump. Only several in a row bring the longer quiet of `isMovingFast`.
    func isRiding(_ fix: Fix) -> Bool { isMovingFast(at: fix.date) || (fix.speed ?? 0) > Self.fastSpeed }

    /// Measures speed over 10 to 60 seconds. The uncertainty of both fixes is taken off the distance
    /// first, so a jumpy signal while standing still isn't a car.
    private mutating func trackWithoutSpeed(_ fix: Fix) {
        guard let from = anchor else { anchor = fix; return }
        let seconds = fix.date.timeIntervalSince(from.date)
        guard seconds >= 0, seconds <= 120 else { anchor = fix; return }
        guard seconds >= 10 else { return }
        let moved = max(0, from.point.distance(to: fix.point) - from.accuracy - fix.accuracy)
        if moved / seconds > Self.fastSpeed {
            lastFastDate = fix.date
            anchor = fix
        } else if seconds >= 60 {
            anchor = fix
        }
    }

    // MARK: - Decision

    /// Whether a position is exact enough for the chosen distance.
    static func isUsable(_ fix: Fix, settings: WalkSettings) -> Bool {
        fix.accuracy >= 0 && fix.accuracy <= min(max(65, settings.distance.meters / 2), 150)
    }

    func evaluate(_ fix: Fix, candidates: [WalkCandidate], settings: WalkSettings,
                  memory: WalkMemory, calendar: Calendar = .current) -> Outcome {
        guard Self.isUsable(fix, settings: settings) else { return .hold(.weakSignal) }
        if settings.onlyWalking, isRiding(fix) { return .hold(.movingFast) }

        let radius = settings.distance.meters
        let nearby = candidates
            .map { (place: $0, meters: fix.point.distance(to: $0.point)) }
            .filter { $0.meters <= radius && Self.isEligible($0.place, at: fix.date, settings: settings, memory: memory) }
            .sorted { Self.rank($0.place, $0.meters, radius) > Self.rank($1.place, $1.meters, radius) }
        guard !nearby.isEmpty else { return .hold(.nothingNearby) }

        // Someone's own places can go ahead of the general gap, so look at each kind separately.
        var soonest = Date.distantFuture
        for (place, meters) in nearby {
            guard let wait = Self.waitUntil(place.kind, at: fix.date, settings: settings,
                                            memory: memory, calendar: calendar) else {
                return .alert(place, meters: meters)
            }
            soonest = min(soonest, wait)
        }
        return .hold(.waiting(until: soonest))
    }

    /// Rules about the place itself: right kind, good enough, and not heard about already.
    static func isEligible(_ place: WalkCandidate, at now: Date, settings: WalkSettings, memory: WalkMemory) -> Bool {
        guard settings.includes(place.kind) else { return false }
        let mutedIDs = Set(memory.muted.map(\.id))
        if mutedIDs.contains(place.id) || place.placeID.map(mutedIDs.contains) == true { return false }
        if let last = memory.lastAlert[place.memoryKey], now.timeIntervalSince(last) < place.kind.cooldown { return false }

        switch place.kind {
        case .favorite, .hot:
            return true
        case .popular:
            if place.notifyWorthy == false { return false }
            if memory.opened[place.id] != nil { return false }
            return place.worth >= settings.frequency.bar
        case .event:
            // On now, or starting within two hours.
            guard let starts = place.startsAt else { return false }
            let ends = place.endsAt ?? starts.addingTimeInterval(2 * 3_600)
            return ends > now && starts.timeIntervalSince(now) <= 2 * 3_600
        }
    }

    /// When this kind may alert again, or nil if it may right now.
    static func waitUntil(_ kind: WalkKind, at now: Date, settings: WalkSettings,
                          memory: WalkMemory, calendar: Calendar) -> Date? {
        let last = memory.alerts.last?.date
        let gap = kind == .favorite ? WalkSettings.favoriteGap : settings.frequency.gap
        if let last, now.timeIntervalSince(last) < gap { return last.addingTimeInterval(gap) }
        guard kind != .favorite else { return nil }

        let today = calendar.startOfDay(for: now)
        let sentToday = memory.alerts.filter { $0.kind != .favorite && $0.date >= today }.count
        guard sentToday >= settings.frequency.perDay else { return nil }
        return calendar.date(byAdding: .day, value: 1, to: today)
    }

    private static func rank(_ place: WalkCandidate, _ meters: Double, _ radius: Double) -> Double {
        place.kind.priority * 10 + place.worth - 0.5 * meters / max(radius, 1)
    }
}

/// Decides when to look up places around the person. Every lookup costs money (Google) and battery,
/// so it only happens when the answer could lead to an alert.
nonisolated struct WalkSearchPolicy: Sendable {
    /// Meters around the person that one lookup covers.
    static let radius = 1_000.0
    /// Look again after this much walking. `radius - moveBeforeRefresh` has to stay above the longest
    /// alert distance (400 m) plus the rounding of the search point, or places would be missed.
    static let moveBeforeRefresh = 500.0
    static let minInterval: TimeInterval = 90
    /// Results older than this are looked up again even without moving.
    static let maxAge: TimeInterval = 60 * 60
    /// Most lookups per phone per day.
    static let perDay = 25

    struct Mark: Codable, Hashable, Sendable {
        var point: GeoPoint
        var date: Date
    }

    /// `ready` is when a non-favorite alert could next be sent (nil = now). Looking up places long
    /// before that would be wasted, because the person will have walked on by then.
    static func shouldSearch(at point: GeoPoint, now: Date, last: Mark?, searchesToday: Int, ready: Date?) -> Bool {
        guard searchesToday < perDay else { return false }
        if let ready, ready.timeIntervalSince(now) > 60 { return false }
        guard let last else { return true }
        let age = now.timeIntervalSince(last.date)
        guard age >= minInterval else { return false }
        return age >= maxAge || last.point.distance(to: point) >= moveBeforeRefresh
    }
}

extension WalkCandidate {
    /// Combines every source into one list with one entry per place. When a place has several reasons
    /// (a favorite that is also trending), the strongest kind wins and the other's text is kept.
    nonisolated static func merge(saved: [WalkSavedPlace], popular: [WalkCandidate],
                                  hot: [WalkCandidate], events: [WalkCandidate]) -> [WalkCandidate] {
        let done = Set(saved.filter(\.isDone).map(\.placeID))
        let favorites = saved.filter { !$0.isDone && !done.contains($0.placeID) }.map {
            WalkCandidate(id: $0.placeID, placeID: $0.placeID, name: $0.name, point: $0.point,
                          types: $0.types, kind: .favorite, listName: $0.listName)
        }
        var byID: [String: WalkCandidate] = [:]
        var order: [String] = []
        for place in favorites + hot + popular where !done.contains(place.placeID ?? place.id) {
            let key = place.placeID ?? place.id
            if let known = byID[key] {
                byID[key] = known.kind.priority >= place.kind.priority ? known.filled(from: place) : place.filled(from: known)
            } else {
                byID[key] = place
                order.append(key)
            }
        }
        // Events stay separate entries: "karaoke tonight" and "your favorite bar" are different news.
        let extra = events.map { event -> WalkCandidate in
            guard let place = event.placeID.flatMap({ byID[$0] }) else { return event }
            return event.filled(from: place)
        }
        return order.compactMap { byID[$0] } + extra
    }

    /// Fills this place's gaps with what another source knows about it.
    nonisolated func filled(from other: WalkCandidate) -> WalkCandidate {
        var copy = self
        copy.placeID = placeID ?? other.placeID
        if copy.types.isEmpty { copy.types = other.types }
        copy.listName = listName ?? other.listName
        copy.typeLabel = typeLabel ?? other.typeLabel
        copy.rating = rating ?? other.rating
        copy.ratingCount = ratingCount ?? other.ratingCount
        copy.blurb = blurb ?? other.blurb
        copy.notifyWorthy = notifyWorthy ?? other.notifyWorthy
        copy.richness = richness ?? other.richness
        copy.reason = reason ?? other.reason
        return copy
    }
}
