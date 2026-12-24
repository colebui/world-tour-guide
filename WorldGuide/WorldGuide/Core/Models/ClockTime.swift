import Foundation

nonisolated extension Date {
    /// "8 PM", "8:30 PM", or "20:00" on a 24-hour clock.
    func clockTime(in zone: TimeZone = .current, locale: Locale = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let isFullHour = calendar.component(.minute, from: self) == 0
        let style = Date.FormatStyle(locale: locale, timeZone: zone).hour()
        return formatted(isFullHour && !locale.uses24HourClock ? style : style.minute())
    }
}

nonisolated extension Locale {
    /// For the phone's own locale that's the switch in the Settings app.
    var uses24HourClock: Bool { [.zeroToTwentyThree, .oneToTwentyFour].contains(hourCycle) }
}
