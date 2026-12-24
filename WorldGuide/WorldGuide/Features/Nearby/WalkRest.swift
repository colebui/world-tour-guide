import Foundation

/// Decides how long the GPS can stay off without missing a place. The GPS is what uses the battery
/// during a walk, and most of the time no alert could be sent anyway: one just was, or nothing is
/// close. So after each decision Walk mode asks how soon the next alert could possibly happen, and
/// lets the GPS rest until just before that.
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
    /// How often to check whether someone sitting in a café is walking again.
    static let whileStill: TimeInterval = 45

    /// Seconds the GPS can rest after `fix`, or nil to keep it on. `next` is how far the person can
    /// still walk, and how long it takes at least, until popular places are looked up again. `reach` is how
    /// close they have to come to a place for an alert about it.
    static func duration(after fix: WalkEngine.Fix, isStill: Bool, candidates: [WalkCandidate], settings: WalkSettings, memory: WalkMemory,
                         next: (meters: Double, seconds: TimeInterval)?, calendar: Calendar, reach: (WalkCandidate) -> Double) -> TimeInterval? {
        let speed = settings.onlyWalking ? walkingSpeed : ridingSpeed
        func wait(_ kind: WalkKind) -> TimeInterval {
            let until = WalkEngine.waitUntil(kind, at: fix.date, settings: settings, memory: memory, calendar: calendar)
            return max(0, until?.timeIntervalSince(fix.date) ?? 0)
        }
        let waits = Dictionary(uniqueKeysWithValues: WalkKind.allCases.map { ($0, wait($0)) })

        var soonest = longest
        for place in candidates {
            let reach = reach(place)
            guard reach > 0 else { continue }   // they know it from right next to it
            let meters = max(0, fix.point.distance(to: place.point) - reach - fix.accuracy)
            let seconds = max(meters / speed, waits[place.kind] ?? 0)
            guard seconds < soonest, WalkEngine.isEligible(place, at: fix.date, settings: settings, memory: memory, calendar: calendar) else { continue }
            soonest = seconds
        }
        if let next { soonest = min(soonest, max(next.meters / speed, next.seconds, waits[.popular] ?? 0)) }
        if isStill { soonest = max(soonest, whileStill) }
        return soonest >= shortest ? soonest : nil
    }
}
