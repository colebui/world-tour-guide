import Foundation

/// Decides, from one location fix at a time, whether to alert and about what. Pure: the same walk
/// always gives the same alerts, which is how the tests check it.
///
/// A place gets an alert when all of these hold:
///  1. The fix is good enough for the chosen distance, and the person is on foot, not in a car or train.
///  2. The place is within the chosen distance and its kind is switched on.
///  3. It isn't muted, ticked off, already opened (popular places) or alerted about recently, and it
///     isn't a place that is closed now, unless there's something to see from the street.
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

        /// Exact to about a block. From a cell tower alone, a position can be more than a kilometer off.
        var isExact: Bool { (0...150).contains(accuracy) }

        /// Whether `other` can be the same spot.
        func isSameSpot(as other: Fix, within meters: Double) -> Bool { room(for: other, within: meters) >= 0 }

        /// How many meters farther away `other` could be and still be the same spot. Positions say how exact they
        /// are, but the real spot is outside that circle a third of the time. In one 1.73 times as wide it is 95% of
        /// the time (https://developer.apple.com/forums/thread/699996), so that's what still counts.
        private func room(for other: Fix, within meters: Double) -> Double {
            max(meters, 1.73 * (accuracy + other.accuracy)) - point.distance(to: other.point)
        }

        /// Takes over a more exact position of the same spot. The date stays. Positions often get exact bit by bit,
        /// and the spot would come along with someone who walks away meanwhile. So for them it moves only if they
        /// have less far to go from there.
        mutating func sharpen(with other: Fix, within meters: Double) {
            let isBetter = (other.speed ?? 0) > 0.5
                ? other.room(for: other, within: meters) < room(for: other, within: meters)
                : accuracy > 0 && other.accuracy <= accuracy / 2   // in the Simulator all of them say 0
            guard isBetter else { return }
            point = other.point
            accuracy = other.accuracy
        }
    }

    enum Outcome: Equatable, Sendable {
        case alert(WalkCandidate, meters: Double)
        case hold(Hold)
    }

    /// Why nothing was sent.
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
    /// Stay quiet this long after a ride, so a red light doesn't look like a walk.
    static let settleTime: TimeInterval = 60
    /// Trains and buses can stand for minutes, so where a ride stopped it stays quiet until the person
    /// is more than this many meters away, or farther if the positions are less exact than that.
    static let stopRadius = 50.0
    /// But not for longer than this: someone may be having coffee right at the station.
    static let longestStop: TimeInterval = 10 * 60

    private var fastCount = 0
    private var lastFastDate: Date?
    /// Only the distance says that it was a ride, after a minute or more without a position. It may be over by now,
    /// as when someone comes out of the subway.
    private var wasUnseen = false
    private var lastTracked: Date?
    /// An earlier fix to measure speed from when Core Location doesn't report one.
    private var anchor: Fix?
    /// The first reading after a ride that wasn't fast. The ride may be over, or it's a red light.
    private var stop: (fix: Fix, wasLeft: Bool)?

    init() {}

    // MARK: - Movement

    /// Feeds one fix into the speed check. Call it for every fix, including ones that aren't evaluated.
    mutating func track(_ fix: Fix) {
        guard fix.isExact else { return }
        let wasRiding = isRidingNow
        lastTracked = fix.date
        if let speed = fix.speed {
            anchor = fix
            fastCount = speed > Self.fastSpeed ? fastCount + 1 : 0
            if fastCount >= Self.fastStreak { (lastFastDate, wasUnseen) = (fix.date, false) }
        } else {
            trackWithoutSpeed(fix)
        }
        if isRidingNow {
            stop = nil
        } else if wasRiding {
            stop = (fix, false)
        } else if let from = stop?.fix, from.isSameSpot(as: fix, within: Self.stopRadius) {
            stop?.fix.sharpen(with: fix, within: Self.stopRadius)
        } else {
            stop?.wasLeft = true
        }
    }

    /// True while riding and for a minute after. The minute starts with the first slow reading, not
    /// the last fast one, because the GPS rests in between.
    func isMovingFast(at date: Date) -> Bool {
        guard let lastFastDate else { return false }
        return date.timeIntervalSince(stop?.fix.date ?? lastFastDate) < Self.settleTime
    }

    /// True if the latest reading was fast, so there's no sign yet that the ride is over.
    private var isRidingNow: Bool { lastFastDate != nil && lastFastDate == lastTracked }

    /// Whether the person is still where their last ride ended.
    var isAtStop: Bool { stop.map { !$0.wasLeft } ?? false }

    /// Seconds since a ride stopped here, or nil if the person left that spot or was there for long.
    private func timeAtStop(_ date: Date) -> TimeInterval? {
        guard let stop, !stop.wasLeft else { return nil }
        let seconds = date.timeIntervalSince(stop.fix.date)
        return seconds < Self.longestStop ? seconds : nil
    }

    /// Whether to hold back at this fix. One fast reading is enough to wait a moment, even if it turns
    /// out to be a GPS jump. Only several in a row bring the longer quiet after a ride.
    func isRiding(_ fix: Fix) -> Bool {
        isMovingFast(at: fix.date) || timeAtStop(fix.date) != nil || (fix.speed ?? 0) > Self.fastSpeed
    }

    /// Whether the GPS can rest while `isRiding` holds alerts back. Not in the first three minutes
    /// after a ride, because the walk goes on any moment.
    func canRest(at date: Date) -> Bool { isRidingNow && !wasUnseen || (timeAtStop(date) ?? 0) >= 180 }

    /// Measures speed over 10 to 60 seconds, or since the last position when none came for longer, as while the
    /// GPS rests. The uncertainty of both fixes is taken off the distance first, so a jumpy signal while
    /// standing still isn't a car.
    private mutating func trackWithoutSpeed(_ fix: Fix) {
        guard let from = anchor else { anchor = fix; return }
        let seconds = fix.date.timeIntervalSince(from.date)
        guard seconds >= 0, seconds <= 600 else { anchor = fix; return }
        guard seconds >= 10 else { return }
        let moved = max(0, from.point.distance(to: fix.point) - from.accuracy - fix.accuracy)
        if moved / seconds > Self.fastSpeed {
            (lastFastDate, wasUnseen) = (fix.date, seconds > 60)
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
            .filter { $0.meters <= radius && Self.isEligible($0.place, at: fix.date, settings: settings, memory: memory, calendar: calendar) }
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
    static func isEligible(_ place: WalkCandidate, at now: Date, settings: WalkSettings, memory: WalkMemory, calendar: Calendar) -> Bool {
        guard settings.includes(place.kind), !memory.isMuted(place) else { return false }
        if let last = memory.lastAlert[place.memoryKey], now.timeIntervalSince(last) < place.cooldown { return false }
        switch place.kind {
        case .favorite:
            return true
        case .event:
            return place.event?.isSoon(at: now) ?? false
        case .hot:
            return place.isWorthGoing(at: now, calendar: calendar)
        case .popular:
            return place.isWorthGoing(at: now, calendar: calendar) && place.notifyWorthy != false && memory.opened[place.placeID] == nil
                && place.worth >= settings.frequency.bar
        }
    }

    /// When this kind may alert again, or nil if it may right now.
    static func waitUntil(_ kind: WalkKind, at now: Date, settings: WalkSettings,
                          memory: WalkMemory, calendar: Calendar) -> Date? {
        let sent = memory.sent.filter { $0.date <= now }   // later ones are from before the clock was set back
        let gap = kind == .favorite ? WalkSettings.favoriteGap : settings.frequency.gap
        if let last = sent.last?.date, now.timeIntervalSince(last) < gap { return last.addingTimeInterval(gap) }
        guard kind != .favorite, isDoneForToday(at: now, settings: settings, memory: memory, calendar: calendar) else { return nil }
        return calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: now))
    }

    /// Whether today's alerts are used up. Favorites don't count toward the limit, and still come up.
    static func isDoneForToday(at now: Date, settings: WalkSettings, memory: WalkMemory, calendar: Calendar) -> Bool {
        let today = calendar.startOfDay(for: now)
        return memory.sent.count { $0.kind != .favorite && $0.date >= today && $0.date <= now } >= settings.frequency.perDay
    }

    private static func rank(_ place: WalkCandidate, _ meters: Double, _ radius: Double) -> Double {
        place.kind.priority * 10 + place.worth - 0.5 * meters / max(radius, 1)
    }
}

/// Decides when to look up places around the person. A lookup takes battery, and tokens when Google is asked for food and
/// the like, so it only happens when the answer could lead to an alert.
nonisolated struct WalkSearchPolicy: Sendable {
    /// Meters around the person that one lookup covers.
    static let radius = 1_000.0
    /// Look again after this much walking. `radius - moveBeforeRefresh` has to stay above the longest
    /// alert distance (400 m) plus the rounding of the search point, or places would be missed.
    static let moveBeforeRefresh = 500.0
    /// An answer this old doesn't say anymore what's open, so a shorter way is enough for a new one.
    /// Without moving at all it's never renewed, or a phone on a nightstand would ask all night.
    static let maxAge: TimeInterval = 3 * 3_600
    static let moveWhenOld = 200.0
    /// Most lookups per phone per day.
    static let perDay = 25

    struct Mark: Codable, Hashable, Sendable {
        var point: GeoPoint
        var date: Date
    }

    /// Shortest time between two lookups. In a car they would otherwise be used up within the hour.
    /// Positions from Wi-Fi come without a speed, so then the way since the last lookup says how fast it is.
    static func interval(at fix: WalkEngine.Fix, last: Mark?) -> TimeInterval {
        let speed = fix.speed ?? last.map { $0.point.distance(to: fix.point) / max(1, fix.date.timeIntervalSince($0.date)) }
        return (speed ?? 0) > WalkEngine.fastSpeed ? 300 : 90
    }

    /// Whether the last answer still says what's around here. `last` is where and when it was asked for.
    static func isCovered(_ fix: WalkEngine.Fix, by last: Mark?) -> Bool {
        guard let last else { return false }
        let isOld = fix.date.timeIntervalSince(last.date) >= maxAge
        return last.point.distance(to: fix.point) < (isOld ? moveWhenOld : moveBeforeRefresh)
    }

    /// `earliest` is when a lookup may start at the soonest, `ready` when a non-favorite alert could next
    /// be sent (nil = now, for both). Looking up places long before that would be wasted, because the
    /// person will have walked on by then.
    static func shouldSearch(at fix: WalkEngine.Fix, last: Mark?, earliest: Date?, searchesToday: Int, ready: Date?) -> Bool {
        if let ready, ready.timeIntervalSince(fix.date) > 60 { return false }
        if let earliest, fix.date < earliest { return false }
        return searchesToday < perDay && !isCovered(fix, by: last)
    }
}

extension WalkCandidate {
    /// Combines every source into one list with one entry per place. When a place has several reasons
    /// (a favorite that is also trending), the strongest kind wins and the other's text is kept.
    nonisolated static func merge(saved: [WalkSavedPlace], popular: [WalkCandidate],
                                  hot: [WalkCandidate], events: [WalkCandidate]) -> [WalkCandidate] {
        let done = Set(saved.filter(\.isDone).map(\.placeID))
        var byID: [String: WalkCandidate] = [:]
        var order: [String] = []
        for place in saved.map(WalkCandidate.init) + hot + popular where !done.contains(place.placeID) {
            if let known = byID[place.placeID] {
                byID[place.placeID] = known.kind.priority >= place.kind.priority ? known.filled(from: place) : place.filled(from: known)
            } else {
                byID[place.placeID] = place
                order.append(place.placeID)
            }
        }
        // Events stay separate entries: "karaoke tonight" and "your favorite bar" are different news.
        return order.compactMap { byID[$0] } + events.map { event in byID[event.placeID].map(event.filled) ?? event }
    }

    nonisolated init(_ saved: WalkSavedPlace) {
        self.init(placeID: saved.placeID, name: saved.name, point: saved.point, types: saved.types, kind: .favorite,
                  listName: saved.listName)
    }

    /// Fills this place's gaps with what another source knows about it. What kind of place it is comes
    /// from Google if possible, because for a trending place we only know roughly: a church is a "sight".
    nonisolated func filled(from other: WalkCandidate) -> WalkCandidate {
        var copy = self
        if types.isEmpty || (kind == .hot && !other.types.isEmpty) {
            copy.types = other.types
            copy.typeLabel = other.typeLabel ?? typeLabel
        } else {
            copy.typeLabel = typeLabel ?? other.typeLabel
        }
        copy.listName = listName ?? other.listName
        copy.rating = rating ?? other.rating
        copy.ratingCount = ratingCount ?? other.ratingCount
        copy.blurb = blurb ?? other.blurb
        copy.notifyWorthy = notifyWorthy ?? other.notifyWorthy
        copy.richness = richness ?? other.richness
        copy.reason = reason ?? other.reason
        copy.hours = hours ?? other.hours
        return copy
    }
}
