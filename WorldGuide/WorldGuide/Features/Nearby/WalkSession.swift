import Foundation

/// What Walk mode is doing right now.
nonisolated enum WalkStatus: Equatable, Sendable {
    case off
    /// On, but no position yet.
    case starting
    case looking
    case paused(until: Date)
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
    private(set) var lastFix: WalkEngine.Fix?
    private var lastDecision: WalkEngine.Fix?
    private var weakSince: Date?

    init(places: WalkPlaces) { self.places = places }

    func reset() {
        places.reset()
        engine = WalkEngine()
        lastFix = nil
        lastDecision = nil
        weakSince = nil
    }

    /// Takes one position. Nil when it's too close to the last one to change anything: they arrive
    /// every second, and a walker covers about a meter in that time.
    func receive(_ fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar = .current) -> Step? {
        engine.track(fix)
        lastFix = fix
        if let last = lastDecision, fix.date.timeIntervalSince(last.date) < 5, last.point.distance(to: fix.point) < 15 { return nil }
        return decide(fix, state: &state, calendar: calendar)
    }

    /// Decides again from the last position, because a lookup finished or a choice changed. Nil when
    /// that position is too old to go by.
    func lookAgain(at now: Date, state: inout WalkState, calendar: Calendar = .current) -> Step? {
        guard let lastFix, now.timeIntervalSince(lastFix.date) < 60 else { return nil }
        var step = decide(lastFix, state: &state, calendar: calendar)
        if let rest = step.rest {
            let left = rest - now.timeIntervalSince(lastFix.date)
            step.rest = left >= WalkRest.shortest ? left : nil
        }
        return step
    }

    private func decide(_ fix: WalkEngine.Fix, state: inout WalkState, calendar: Calendar) -> Step {
        lastDecision = fix
        let now = fix.date
        if let until = state.pausedUntil {
            if until > now { return Step(status: .paused(until: until), rest: until.timeIntervalSince(now)) }
            state.pausedUntil = nil
        }

        let settings = state.activeSettings(at: now)
        let outcome = engine.evaluate(fix, candidates: places.candidates, settings: settings, memory: state.memory, calendar: calendar)
        var step = Step(status: .looking)
        switch outcome {
        case .alert(let place, let meters):
            let copy = WalkCopy(place, meters: meters)
            let record = WalkRecord(id: UUID(), date: now, kind: place.kind, candidateID: place.id, placeID: place.placeID,
                                    name: place.name, point: place.point, types: place.types, line: copy.body)
            state.memory.remember(record, key: place.memoryKey)
            state.tally.countSent(place.kind)
            step.alert = Alert(copy: copy, record: record, worth: place.worth)
        case .hold(.nothingNearby):
            break
        case .hold(let reason):
            step.status = .holding(reason)
        }

        let isRiding = engine.isMovingFast(at: now)
        places.refresh(around: fix, isRiding: isRiding, state: &state, calendar: calendar)
        guard !places.isLooking else { return step }   // its answer may bring something close
        if outcome == .hold(.weakSignal) {
            // Underground the position can stay bad for a while. Try for a minute, then rest for one.
            let since = weakSince ?? now
            weakSince = now.timeIntervalSince(since) > 60 ? nil : since
            step.rest = weakSince == nil ? 60 : nil
        } else {
            weakSince = nil
            step.rest = WalkRest.duration(after: fix, outcome: outcome, isRiding: engine.isRidingNow,
                                          candidates: places.candidates, settings: settings, memory: state.memory,
                                          metersToNextSearch: places.metersToNextSearch(from: fix, state: state, calendar: calendar),
                                          calendar: calendar)
        }
        return step
    }
}
