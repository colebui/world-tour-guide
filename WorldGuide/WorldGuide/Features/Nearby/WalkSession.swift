import Foundation

/// What Walk mode is doing right now.
nonisolated enum WalkStatus: Equatable, Sendable {
    case off
    /// On, but no position yet.
    case starting
    case looking
    case paused(until: Date)
    /// Quiet hours.
    case quiet(until: Date)
    case holding(WalkEngine.Hold)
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
    private var lastDecision: WalkEngine.Fix?
    private var restUntil: Date?
    /// The current bad patch: when it began, and since when the GPS has been trying without a rest.
    private var badPatch: (since: Date, trying: Date)?
    /// Where the person has been since when, give or take a few steps.
    private var spot: WalkEngine.Fix?

    init(places: WalkPlaces) { self.places = places }

    func reset() {
        places.reset()
        engine = WalkEngine()
        status = .starting
        lastFix = nil
        lastDecision = nil
        restUntil = nil
        badPatch = nil
        spot = nil
    }

    /// Takes one position. Nil when it can't change anything: it's too close to the last one (they
    /// arrive every second, and a walker covers about a meter in that time), or the GPS is resting and
    /// this is one of the rough positions that come in meanwhile.
    func receive(_ fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar = .current) -> Step? {
        if let restUntil, fix.date < restUntil, !WalkEngine.isUsable(fix, settings: state.settings) { return nil }
        engine.track(fix)
        lastFix = fix
        if let last = lastDecision, fix.date.timeIntervalSince(last.date) < 5, last.point.distance(to: fix.point) < 15 { return nil }
        return decide(from: fix, at: fix.date, state: &state, calendar: calendar)
    }

    /// Decides again because a lookup finished or the person changed something. A position from a
    /// moment ago is good enough for that. With an older one, it says to turn the GPS on.
    func lookAgain(at now: Date, state: inout WalkState, calendar: Calendar = .current) -> Step {
        var fix = lastFix.flatMap { now.timeIntervalSince($0.date) < 20 ? $0 : nil }
        fix?.date = now
        return decide(from: fix, at: now, state: &state, calendar: calendar)
    }

    // MARK: - Deciding

    private func decide(from fix: WalkEngine.Fix?, at now: Date, state: inout WalkState, calendar: Calendar) -> Step {
        let step: Step
        if let until = state.pausedUntil, until > now {
            step = Step(status: .paused(until: until), rest: until.timeIntervalSince(now))
        } else if let until = state.quietUntil(now, calendar: calendar) {
            step = Step(status: .quiet(until: until), rest: until.timeIntervalSince(now))
        } else if let fix {
            state.pausedUntil = nil
            step = lookAround(from: fix, state: &state, calendar: calendar)
        } else {
            step = Step(status: lastFix == nil ? .starting : .looking)
        }
        lastDecision = fix
        status = step.status
        restUntil = step.rest.map(now.addingTimeInterval)
        return step
    }

    private func lookAround(from fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar) -> Step {
        let now = fix.date, settings = state.settings
        let isStill = isStill(at: fix)
        let outcome = engine.evaluate(fix, candidates: places.candidates, settings: settings, memory: state.memory, calendar: calendar)
        if outcome == .hold(.weakSignal) { return waitForSignal(at: now) }
        badPatch = nil

        var step = Step(status: .looking)
        switch outcome {
        case .alert(let place, let meters):
            // Someone in a café isn't walking past anything. They hear about it when they move on.
            guard !isStill else { break }
            let copy = WalkCopy(place, meters: meters)
            let record = WalkRecord(id: UUID(), date: now, kind: place.kind, candidateID: place.id, placeID: place.placeID,
                                    name: place.name, point: place.point, types: place.types, note: copy.note)
            state.memory.remember(record, key: place.memoryKey)
            state.tally.countSent(place.kind)
            step.alert = Alert(copy: copy, record: record, worth: place.worth)
        case .hold(.movingFast):
            // Just got off? Then stay awake, because the walk goes on in a minute.
            return Step(status: .holding(.movingFast), rest: engine.isRidingNow ? WalkRest.whileRiding : nil)
        case .hold(.waiting(let until)):
            step.status = .holding(.waiting(until: until))
        case .hold(.nothingNearby), .hold(.weakSignal):
            break
        }

        places.refresh(around: fix, state: &state, calendar: calendar)
        guard !places.isLooking else { return step }   // its answer may bring something close
        step.rest = WalkRest.duration(after: fix, isStill: isStill, candidates: places.candidates, settings: settings, memory: state.memory,
                                      metersToNextSearch: places.metersToNextSearch(from: fix, state: state, calendar: calendar),
                                      calendar: calendar)
        return step
    }

    /// Bad positions are normal for a few seconds whenever the GPS comes back on, so the status only
    /// mentions them after 20. Underground they can go on for long: try for a minute at a time, with
    /// longer and longer rests in between.
    private func waitForSignal(at now: Date) -> Step {
        var patch = badPatch ?? (since: now, trying: now)
        let lasted = now.timeIntervalSince(patch.since)
        var step = Step(status: lasted < 20 ? status : .holding(.weakSignal))
        if now.timeIntervalSince(patch.trying) >= 60 {
            let rest = min(lasted, WalkRest.longest)
            step.rest = rest
            patch.trying = now.addingTimeInterval(rest)
        }
        badPatch = patch
        return step
    }

    /// True after two minutes in one spot.
    private func isStill(at fix: WalkEngine.Fix) -> Bool {
        guard let spot, spot.point.distance(to: fix.point) <= max(25, fix.accuracy) else {
            self.spot = fix
            return false
        }
        return fix.date.timeIntervalSince(spot.date) >= 120
    }
}
