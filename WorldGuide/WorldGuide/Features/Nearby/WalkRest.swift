import Foundation

/// Decides how long the GPS can stay off without missing a place. The GPS is what uses the battery
/// during a walk, and most of the time no alert could be sent anyway: one just was, it's quiet hours,
/// or nothing is close. So after each decision Walk mode asks how soon the next alert could possibly
/// happen, and lets the GPS rest until just before that.
///
/// Pure, so the tests can replay a walk and measure how long the GPS was on.
nonisolated enum WalkRest {
    /// The fastest anyone moves without counting as riding, so the GPS is always back on before they
    /// could have reached a place.
    static let walkingSpeed = WalkEngine.fastSpeed
    /// Used instead when the person also wants alerts while riding.
    static let ridingSpeed = 30.0
    /// Shorter rests aren't worth it: getting a position again takes a few seconds.
    static let shortest: TimeInterval = 20
    static let longest: TimeInterval = 5 * 60
    /// How often to check whether someone in a car or train is walking again.
    static let whileRiding: TimeInterval = 30

    /// Seconds the GPS can rest after `fix`, or nil to keep it on.
    static func duration(after fix: WalkEngine.Fix, outcome: WalkEngine.Outcome, isRiding: Bool,
                         candidates: [WalkCandidate], settings: WalkSettings, memory: WalkMemory,
                         metersToNextSearch: Double?, calendar: Calendar = .current) -> TimeInterval? {
        switch outcome {
        case .hold(.weakSignal):
            return nil
        case .hold(.movingFast):
            return isRiding ? whileRiding : nil   // just got off: stay awake, the walk goes on in a minute
        case .hold(.quietHours(let until)):
            return until.map { $0.timeIntervalSince(fix.date) }.flatMap { $0 >= shortest ? $0 : nil }
        case .alert, .hold(.waiting), .hold(.nothingNearby):
            break
        }

        let speed = settings.onlyWalking ? walkingSpeed : ridingSpeed
        func wait(_ kind: WalkKind) -> TimeInterval {
            let until = WalkEngine.waitUntil(kind, at: fix.date, settings: settings, memory: memory, calendar: calendar)
            return max(0, until?.timeIntervalSince(fix.date) ?? 0)
        }
        let waits = Dictionary(uniqueKeysWithValues: WalkKind.allCases.map { ($0, wait($0)) })

        var soonest = longest
        for place in candidates {
            let meters = max(0, fix.point.distance(to: place.point) - settings.distance.meters - fix.accuracy)
            let seconds = max(meters / speed, waits[place.kind] ?? 0)
            if seconds < soonest, WalkEngine.isEligible(place, at: fix.date, settings: settings, memory: memory) { soonest = seconds }
        }
        if let metersToNextSearch { soonest = min(soonest, max(metersToNextSearch / speed, waits[.popular] ?? 0)) }
        return soonest >= shortest ? soonest : nil
    }
}
