import Foundation

/// What Walk mode is doing right now.
nonisolated enum WalkStatus: Equatable, Sendable {
    case off
    /// On, but no position yet.
    case starting
    case looking
    /// Still watching out for saved places, but there's no way to find others.
    case cannotLookUp(WalkTrouble)
    /// The last alert was a moment ago, so the next one has to wait. Saved places don't, if there are any.
    case waiting(until: Date, savedOnly: Bool)
    /// Today's alerts are used up. Saved places can still come up, if there are any.
    case doneForToday(savedOnly: Bool)
    /// Every kind of place is switched off, or only saved places are on and there are none.
    case nothingChosen
    case paused(until: Date)
    /// Quiet hours.
    case quiet(until: Date)
    case weakSignal
    /// In a car, on a train or a bike.
    case riding
}

/// One walk, from position to decision. Core Location, notifications and views are all somewhere
/// else (WalkMode.swift), so the tests can run whole walks through exactly what the app runs.
final class WalkSession {
    struct Alert: Equatable {
        var copy: WalkCopy
        var record: WalkRecord
        var worth: Double
    }

    /// What to do after a position came in.
    struct Step: Equatable {
        var status: WalkStatus
        var alert: Alert?
        /// Seconds the GPS can stay off, or nil to keep it on.
        var rest: TimeInterval?
    }

    let places: WalkPlaces
    private var engine = WalkEngine()
    private var status = WalkStatus.starting
    private var lastFix: WalkEngine.Fix?
    /// The last exact one, maybe from the walk before.
    private var lastExact: WalkEngine.Fix?
    private var lastDecision: WalkEngine.Fix?
    private var restUntil: Date?
    /// Since when the GPS has been on, or nil while it rests.
    private var onSince: Date?
    /// The current bad patch: when it began, and since when the GPS has been trying without a rest.
    private var badPatch: (since: Date, trying: Date)?
    /// Where the person has been for a while, give or take a few steps.
    private var stay: Stay?
    /// An alert that waits for a second position: about which place, and since when. Positions that jump can make
    /// it another place each time, so `began` is when the first of them came up.
    private var pending: (key: String, since: Date, began: Date)?
    /// Places the person saved a moment ago, until a walk's position comes in.
    private var justSaved: [String: JustSaved] = [:]
    /// Places they know are close by, because they just saved them or came there by car. See `reach(of:within:)`.
    private var known: [String: Known] = [:]
    /// Whether nothing was looked at for a while, as during a pause, and no position since then had a speed.
    private var wasPaused = false

    init(places: WalkPlaces) { self.places = places }

    func reset() {
        // The next walk can begin right there. The last position doesn't say so, because in a basement it can be anywhere.
        if let lastFix { for id in known.keys { justSaved[id] = JustSaved(date: lastFix.date) } }
        places.reset()
        engine = WalkEngine()
        status = .starting
        lastFix = nil
        lastDecision = nil
        restUntil = nil
        onSince = nil
        badPatch = nil
        stay = nil
        pending = nil
        known = [:]
        wasPaused = false
    }

    /// Takes one position. Nil when it can't change anything: it's too close to the last one (they
    /// arrive every second, and a walker covers about a meter in that time), or the GPS is resting and
    /// this is one of the rough positions that come in meanwhile.
    func receive(_ fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar = .current) -> Step? {
        if let lastFix, fix.date < lastFix.date.addingTimeInterval(-60) { reset() }   // someone set the clock back
        if fix.isExact { lastExact = fix }
        let isResting = restUntil.map { fix.date < $0 } ?? false
        if isResting, !WalkEngine.isUsable(fix, settings: state.settings) { return nil }
        engine.track(fix)
        if isResting, needsExact(insteadOf: fix, state, calendar) { return nil }
        lastFix = fix
        if let last = lastDecision, fix.date.timeIntervalSince(last.date) < 5, last.point.distance(to: fix.point) < 15 { return nil }
        return decide(from: fix, at: fix.date, state: &state, calendar: calendar)
    }

    /// Decides again because a lookup finished or the person changed something. A position from a
    /// moment ago is good enough for that. With an older one, it says to turn the GPS on.
    func lookAgain(at now: Date, state: inout WalkState, calendar: Calendar = .current) -> Step {
        decide(from: lastFix.flatMap { now.timeIntervalSince($0.date) < 20 ? $0 : nil }, at: now, state: &state, calendar: calendar)
    }

    /// The person just saved these. They know that the ones close by are there, so those stay quiet, without
    /// using up their turn, until the person walks toward them or has been farther away than an alert reaches.
    /// `here` is the last exact position the app had while it was on screen.
    func justSaved(_ placeIDs: Set<String>, at now: Date, near here: WalkEngine.Fix?) {
        let last = [here, lastExact].compactMap { $0 }.max { $0.date < $1.date }
        for id in placeIDs { justSaved[id] = JustSaved(date: now, last: last) }
    }

    /// Whether the person may have been close to this place when they saved it a moment ago.
    func mayHaveSavedNearby(_ place: WalkSavedPlace, within meters: Double) -> Bool {
        justSaved[place.placeID]?.canBe(within: max(JustSaved.nearby, meters + 50), of: place.point) ?? false
    }

    // MARK: - Deciding

    private func decide(from fix: WalkEngine.Fix?, at now: Date, state: inout WalkState, calendar: Calendar) -> Step {
        let step: Step
        if let until = state.pausedUntil, until > now {
            badPatch = nil   // it may be over by the time this is
            step = Step(status: .paused(until: until), rest: until.timeIntervalSince(now))
        } else if let until = state.quietUntil(now, calendar: calendar) {
            badPatch = nil
            step = Step(status: .quiet(until: until), rest: until.timeIntervalSince(now))
        } else if !WalkKind.allCases.contains(where: { state.settings.includes($0) && ($0 != .favorite || state.savedCount > 0) }) {
            step = Step(status: .nothingChosen, rest: WalkRest.longest)
        } else if let fix {
            state.pausedUntil = nil
            step = WalkEngine.isUsable(fix, settings: state.settings)
                ? lookAround(from: fix, state: &state, calendar: calendar) : waitForSignal(at: now)
        } else {
            step = Step(status: lastFix.map { looking(at: $0, state, calendar) } ?? .starting)
        }
        lastDecision = fix
        switch step.status {
        case .paused, .quiet, .nothingChosen:
            status = .looking   // what the line says once that's over
            wasPaused = true
        default: status = step.status
        }
        restUntil = step.rest.map(now.addingTimeInterval)
        onSince = step.rest == nil ? onSince ?? now : nil
        return step
    }

    private func lookAround(from fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar) -> Step {
        let now = fix.date, settings = state.settings
        badPatch = nil
        places.showsTrending = settings.hot
        // During a pause they may have gone to one of those places. The first speed tells whether they're sitting in it.
        // If they're walking, they're on the way there or just leaving.
        if wasPaused, let speed = fix.speed {
            for place in places.candidates where known[place.placeID] != nil {
                if speed <= Self.standing {
                    know(place, from: fix)
                } else {
                    known[place.placeID]?.walkingFrom = fix.point.distance(to: place.point)
                }
            }
            wasPaused = false
        }
        let timeHere = timeInOneSpot(fix)
        let isStill = timeHere >= 120
        if timeHere >= 300 { knowWhatIsRightHere() }
        let candidates = candidates(around: fix, within: settings.distance.meters)
        // Once they've been away from it, a place they saved is news, also if iOS closes the app now.
        state.memory.justSaved = state.memory.justSaved.filter { justSaved[$0.key] != nil || known[$0.key] != nil }
        // Someone who spent ten minutes in a museum doesn't need to hear about it on the way out.
        if timeHere >= 600 { countAsSeen(candidates, at: now, in: &state.memory) }
        let waiting = pending
        pending = nil

        var step = Step(status: looking(at: fix, state, calendar))
        switch engine.evaluate(fix, candidates: candidates, settings: settings, memory: state.memory, calendar: calendar) {
        // Someone in a café isn't walking past anything. They hear about it when they move on. Only
        // their own places come up anyway, because a slow walker can look like someone in a café.
        case .alert(let place, let meters) where !isStill || place.kind == .favorite:
            // One position can be hundreds of meters off, even if it claims to be exact. Two that agree
            // are rarely both wrong, so the GPS stays on for a second one. The first ones come without a speed,
            // and the person may be on a bus that just left, so it gives the GPS 15 seconds to say how fast they are.
            var wait = waiting.flatMap { now.timeIntervalSince($0.began) <= 120 ? $0 : nil } ?? (key: place.memoryKey, since: now, began: now)
            if wait.key != place.memoryKey { (wait.key, wait.since) = (place.memoryKey, now) }
            guard now.timeIntervalSince(wait.since) >= 3, fix.speed != nil || now.timeIntervalSince(wait.began) >= 15 else {
                pending = wait
                places.refresh(around: fix, state: &state, calendar: calendar)
                return step
            }
            step.alert = alert(about: place, meters: meters, among: candidates, at: now, state: &state, calendar: calendar)
            step.status = looking(at: fix, state, calendar)   // it can have been today's last one
        case .hold(.movingFast):
            return Step(status: .riding, rest: engine.canRest(at: now) && !isTryingForExact(fix, state, calendar) ? WalkRest.whileRiding : nil)
        case .hold(.waiting(let until)):
            if case .doneForToday = step.status { break }   // "next alert after" would promise too much
            let next = WalkEngine.waitUntil(.favorite, at: now, settings: settings, memory: state.memory, calendar: calendar) ?? now
            step.status = .waiting(until: until, savedOnly: next < until && canHearAboutSaved(at: now, state, calendar))
        case .alert, .hold(.nothingNearby), .hold(.weakSignal):
            break
        }

        places.refresh(around: fix, state: &state, calendar: calendar)
        guard !places.isLooking else { return step }   // its answer may bring something close
        step.rest = WalkRest.duration(after: fix, isStill: isStill, candidates: places.candidates, settings: settings, memory: state.memory,
                                      next: places.nextSearch(from: fix, state: state, calendar: calendar), calendar: calendar) {
            reach(of: $0, within: settings.distance.meters)
        }
        if isTryingForExact(fix, state, calendar) { step.rest = nil }
        return step
    }

    /// The status when there's nothing to wait for.
    private func looking(at fix: WalkEngine.Fix, _ state: WalkState, _ calendar: Calendar) -> WalkStatus {
        let settings = state.settings
        if WalkKind.allCases.contains(where: { $0 != .favorite && settings.includes($0) }),
           WalkEngine.isDoneForToday(at: fix.date, settings: settings, memory: state.memory, calendar: calendar) {
            return .doneForToday(savedOnly: canHearAboutSaved(at: fix.date, state, calendar))
        }
        return places.trouble(at: fix, state: state, calendar: calendar).map(WalkStatus.cannotLookUp) ?? .looking
    }

    /// Whether any saved place could come up now. One they just heard about stays quiet for days.
    private func canHearAboutSaved(at now: Date, _ state: WalkState, _ calendar: Calendar) -> Bool {
        state.saved.contains {
            !$0.isDone && WalkEngine.isEligible(WalkCandidate($0), at: now, settings: state.settings, memory: state.memory, calendar: calendar)
        }
    }

    private func alert(about place: WalkCandidate, meters: Double, among candidates: [WalkCandidate], at now: Date,
                       state: inout WalkState, calendar: Calendar) -> Alert {
        var place = place
        // What's on at a favorite goes into the same alert. On its own it would have to wait for its
        // turn, and by then the person is long past.
        if place.kind == .favorite, let news = candidates.first(where: {
            $0.kind == .event && $0.placeID == place.placeID
                && WalkEngine.isEligible($0, at: now, settings: state.settings, memory: state.memory, calendar: calendar)
        }) {
            place.event = news.event
            state.memory.lastAlert[news.memoryKey] = now
        }
        // Who heard what's on at a bar doesn't need to hear that the bar is popular. A saved one still comes up on
        // its own, because the person asked for that.
        if place.kind == .event, !state.saved.contains(where: { $0.placeID == place.placeID }) {
            state.memory.lastAlert[place.placeID] = now
        }
        let copy = WalkCopy(place, meters: meters, at: now)
        let record = WalkRecord(place, note: copy.note, at: now)
        state.memory.remember(record, key: place.memoryKey)
        state.tally.countSent(place.kind)
        return Alert(copy: copy, record: record, worth: place.worth)
    }

    /// Bad positions are normal for a few seconds whenever the GPS comes back on, so the status only
    /// mentions them after 20. Underground they can go on for long: after a minute and a half it tries
    /// half of each minute and a half, which finds the way out soon and spares the battery.
    private func waitForSignal(at now: Date) -> Step {
        var patch = badPatch ?? (since: now, trying: now)
        // Nothing came at all for a while, as in some tunnels. That says nothing about the signal here.
        if now.timeIntervalSince(patch.trying) > 90 { patch = (since: now, trying: now) }
        let lasted = now.timeIntervalSince(patch.since)
        var step = Step(status: lasted < 20 ? status : .weakSignal)
        if now.timeIntervalSince(patch.trying) >= (lasted < 90 ? 60 : 30) {
            step.rest = 60
            patch.trying = now.addingTimeInterval(60)
        }
        badPatch = patch
        return step
    }

    // MARK: - Staying in one spot

    private struct Stay {
        /// How many meters someone can move about there. It's more when the positions are rough.
        static let radius = 25.0
        private(set) var start: WalkEngine.Fix
        private var sum: (lat: Double, lng: Double)
        private var count = 1.0

        init(_ fix: WalkEngine.Fix) {
            start = fix
            sum = (fix.point.lat, fix.point.lng)
        }

        /// Whether the person may be in this place. A big one, like a museum, can have its pin 80 m from them. By the
        /// average of all positions there, because single ones wander indoors, and would reach places one street over.
        func isAt(_ place: WalkCandidate, within meters: Double) -> Bool {
            GeoPoint(lat: sum.lat / count, lng: sum.lng / count).distance(to: place.point) <= meters
        }

        mutating func add(_ fix: WalkEngine.Fix) {
            start.sharpen(with: fix, within: Self.radius)
            sum = (sum.lat + fix.point.lat, sum.lng + fix.point.lng)
            count += 1
        }
    }

    /// Seconds the person has been in one spot.
    private func timeInOneSpot(_ fix: WalkEngine.Fix) -> TimeInterval {
        guard let start = stay?.start, start.isSameSpot(as: fix, within: Stay.radius) else {
            stay = Stay(fix)
            return 0
        }
        stay?.add(fix)
        return fix.date.timeIntervalSince(start.date)
    }

    /// Popular and trending places where the person is staying count as announced, and so does what's on there by
    /// now. Music that began next door during dinner is still news.
    private func countAsSeen(_ candidates: [WalkCandidate], at now: Date, in memory: inout WalkMemory) {
        guard let stay else { return }
        func isSeen(_ place: WalkCandidate) -> Bool {
            if let event = place.event { return event.startsAt <= now && stay.isAt(place, within: 40) }
            return place.kind != .favorite && stay.isAt(place, within: 80)
        }
        for place in candidates where isSeen(place) {
            if let last = memory.lastAlert[place.memoryKey], now.timeIntervalSince(last) < place.cooldown { continue }
            memory.lastAlert[place.memoryKey] = now
        }
    }

    private struct JustSaved {
        var date: Date
        /// The last exact position before that. On the subway it's from where they got on, in a basement it's from the
        /// door, or from where they set out on foot.
        var last: WalkEngine.Fix?

        /// The spot they know the place from, once a walk has its first position. It can be far away, and then the place
        /// is news. So it is with nil: when they saved it, they can't have been anywhere near it or here.
        func spot(of place: GeoPoint, first fix: WalkEngine.Fix) -> WalkEngine.Fix? {
            guard let last else { return fix }
            let since = date.timeIntervalSince(last.date), way = last.point.distance(to: place) + place.distance(to: fix.point)
            // The app saw where they saved it. That's the spot, unless they've had the time to go there and stay for
            // five minutes. Then they may just be leaving the place, and only know it from right here.
            if since < 20, fix.date.timeIntervalSince(date) < way / Self.walkingSpeed + 300 { return last }
            return [fix.point, place].contains { canBe(within: Self.nearby, of: $0) } ? fix : nil
        }

        /// Whether they may have been that close to this point when they saved it. A position that's older than most
        /// rides says nothing about it.
        func canBe(within meters: Double, of point: GeoPoint) -> Bool {
            guard let last else { return true }
            let since = date.timeIntervalSince(last.date)
            return since > 40 * 60 || last.point.distance(to: point) < max(meters, Self.walkingSpeed * since)
        }

        /// Someone who saved a place this close to it, or to where the walk begins, hasn't really gone anywhere.
        static let nearby = 300.0
        /// On foot, hardly anyone gets farther in a second as the crow flies.
        private static let walkingSpeed = 1.2
    }

    private struct Known {
        /// The spot they know the place from, as exactly as any position there says.
        var spot: WalkEngine.Fix
        /// How many meters away they were when a pause ended while they were walking. Only from closer by it's news.
        var walkingFrom = Double.infinity
    }

    /// How many meters closer to a place than the spot they know it from it takes at least, or someone may just have
    /// changed tables.
    private static let closer = 25.0
    /// Up to this many meters a second, they're not on their way.
    private static let standing = 0.5

    /// How close the person has to come for an alert about this place. If they know it, they have to go a quarter of the
    /// way first, because their hotel room can already be 40 m closer than the breakfast table. What's on there is news.
    private func reach(of place: WalkCandidate, within meters: Double) -> Double {
        guard place.kind != .event, let known = known[place.placeID] else { return meters }
        let way = known.spot.point.distance(to: place.point)
        return min(meters, way - max(Self.closer, way / 4), known.walkingFrom)
    }

    /// Whether they may be on their way to a place they just saved around here, or be leaving it before what's on
    /// there. Rough positions can't tell: with those, someone still seems to be where they saved it when they're
    /// already past it.
    private func needsExact(insteadOf fix: WalkEngine.Fix, _ state: WalkState, _ calendar: Calendar) -> Bool {
        fix.accuracy > Self.closer && !state.memory.justSaved.isEmpty && places.candidates.contains {
            let reach = reach(of: $0, within: state.settings.distance.meters)
            return state.memory.justSaved[$0.placeID] != nil && reach > 0
                && fix.point.distance(to: $0.point) < reach + 1.73 * fix.accuracy + 60
                && WalkEngine.isEligible($0, at: fix.date, settings: state.settings, memory: state.memory, calendar: calendar)
        }
    }

    /// The GPS gets 15 seconds for a better position than this one.
    private func isTryingForExact(_ fix: WalkEngine.Fix, _ state: WalkState, _ calendar: Calendar) -> Bool {
        fix.date.timeIntervalSince(onSince ?? fix.date) < 15 && needsExact(insteadOf: fix, state, calendar)
    }

    /// After five minutes where a ride ended, a saved place right there is what they came for, so it isn't news at the
    /// table. Another time it is, because it may be next door, or the train just stood here. And one they knew before
    /// they went there isn't news when they leave.
    private func knowWhatIsRightHere() {
        guard let stay else { return }
        for place in places.candidates where place.kind == .favorite {
            let spot = known[place.placeID]?.spot
            // Not if they know it from right there, as something they saved after the ride.
            let cameForIt = engine.isAtStop && spot?.isSameSpot(as: stay.start, within: WalkEngine.stopRadius) != true
            if cameForIt ? stay.isAt(place, within: 80) : spot != nil && stay.isAt(place, within: 50) { know(place, from: stay.start) }
        }
    }

    /// From now on they know this place from this spot, unless they know it from closer by.
    private func know(_ place: WalkCandidate, from spot: WalkEngine.Fix) {
        let before = known[place.placeID]?.spot.point.distance(to: place.point) ?? .infinity
        if spot.point.distance(to: place.point) < before { known[place.placeID] = Known(spot: spot) }
    }

    /// Every place but the ones they know from right here. One of those counts once the person is on the way and has come
    /// closer, or was farther away than an alert reaches. One they saved somewhere else counts at once.
    private func candidates(around fix: WalkEngine.Fix, within meters: Double) -> [WalkCandidate] {
        guard !justSaved.isEmpty || !known.isEmpty else { return places.candidates }
        return places.candidates.filter { place in
            guard place.kind != .event else { return true }
            if let saved = justSaved.removeValue(forKey: place.placeID), fix.date.timeIntervalSince(saved.date) < WalkMemory.justSavedFor {
                known[place.placeID] = saved.spot(of: place.point, first: fix).map { Known(spot: $0) }
            }
            guard let spot = known[place.placeID]?.spot else { return true }
            if spot.isSameSpot(as: fix, within: Self.closer) {
                known[place.placeID]?.spot.sharpen(with: fix, within: Self.closer)
                return false
            }
            let away = fix.point.distance(to: place.point)
            // Someone at home isn't away when a single position is off, so it takes 150 m from there, too.
            if away > meters + max(50, 2 * fix.accuracy), !spot.isSameSpot(as: fix, within: 150) { known[place.placeID] = nil }
            return away < reach(of: place, within: meters) && (fix.speed ?? (wasPaused ? 0 : 1)) > Self.standing
        }
    }
}
