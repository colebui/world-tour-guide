import CoreLocation
import Foundation
import SwiftUI

/// What the backend knows about an area or a place (functions/src/trending/nearby.ts).
nonisolated struct NowReply: Equatable, Sendable {
    /// Hottest first.
    var hot: [HotPlace] = []
    /// Soonest first.
    var events: [LocalEvent] = []
    /// The backend is still looking this area up, so more may arrive in a few minutes.
    var looking = false
    /// It would have to look, but this person's tokens for the month are used up.
    var outOfTokens = false
}

/// A place that is getting a lot more attention than usual.
nonisolated struct HotPlace: Identifiable, Hashable, Sendable {
    let place: Place
    let level: HeatLevel
    /// 0 to 100. A place shows from 40, is hot from 60 and red hot from 80.
    let score: Double
    /// One short sentence, like "New rooftop bar, opened in December".
    let reason: String
    /// How much its readership on Wikipedia grew, in percent. Nil when that isn't why it's hot.
    var weekPercent: Double?
    var monthPercent: Double?
    let sourceName: String
    let sourceURL: URL?

    var id: String { place.id }
    /// AI read about it on the web, instead of us counting Wikipedia's readers.
    var isFoundByAI: Bool { sourceName != "Wikipedia" }
}

/// Something on at a place: a single night, a regular one such as karaoke every Thursday, or something
/// that runs for weeks, such as an exhibition.
nonisolated struct LocalEvent: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let kind: EventKind
    let place: Place
    let isWeekly: Bool
    /// Each day of the week it's on, 0 for Sunday. A happy hour from Monday to Friday comes as five events.
    /// Empty for a single day, and for something that runs for weeks and is on every day.
    var weekdays: [Int] = []
    /// The next day it's on, at the venue: "2026-12-31".
    private(set) var date: String
    /// The last day of something that runs for days or weeks. It has the same hours on all of them.
    var lastDate: String?
    /// Days until then when it's closed, though it would be on by its weekdays.
    var daysOff: [String] = []
    /// Nil when the source doesn't give a time.
    private(set) var startsAt: Date?
    private(set) var endsAt: Date?
    /// The venue's. Every day and time is shown in it.
    let timeZone: TimeZone
    let sourceName: String
    let sourceURL: URL?
    /// When we last saw it at the source.
    let checkedAt: Date?
}

/// Raw values are part of the backend contract (`EVENT_CATEGORIES` in functions/src/trending/store.ts).
nonisolated enum EventKind: String, CaseIterable, Identifiable, Sendable {
    case karaoke, trivia
    case liveMusic = "live_music"
    case openMic = "open_mic"
    case comedy, dj, dancing
    case happyHour = "happy_hour"
    case sports, theater, art, market, festival, family, tour, food, other

    var id: String { rawValue }

    var label: String {
        switch self {
        case .karaoke: "Karaoke"
        case .trivia: "Trivia"
        case .liveMusic: "Live music"
        case .openMic: "Open mic"
        case .comedy: "Comedy"
        case .dj: "DJ"
        case .dancing: "Dancing"
        case .happyHour: "Happy hour"
        case .sports: "Sports"
        case .theater: "Theater"
        case .art: "Art"
        case .market: "Market"
        case .festival: "Festival"
        case .family: "Family"
        case .tour: "Tour"
        case .food: "Food"
        case .other: "Event"
        }
    }

    /// On a page where everything is an event.
    var filterLabel: String { self == .other ? "Other events" : label }

    var symbol: String {
        switch self {
        case .karaoke: "music.mic"
        case .trivia: "questionmark.bubble.fill"
        case .liveMusic: "music.note"
        case .openMic: "mic.fill"
        case .comedy: "face.smiling.inverse"
        case .dj: "hifispeaker.fill"
        case .dancing: "figure.dance"
        case .happyHour: "wineglass.fill"
        case .sports: "sportscourt.fill"
        case .theater: "theatermasks.fill"
        case .art: "paintpalette.fill"
        case .market: "basket.fill"
        case .festival: "party.popper.fill"
        case .family: "figure.2.and.child.holdinghands"
        case .tour: "figure.walk"
        case .food: "fork.knife"
        case .other: "calendar"
        }
    }

    var tint: Color {
        switch self {
        case .karaoke, .dancing, .happyHour: .pink   // happy hour like the bars it's in
        case .trivia, .tour: .blue
        case .liveMusic, .art: .purple
        case .openMic, .dj: .indigo
        case .comedy, .food: .orange
        case .sports, .family: .green
        case .theater, .festival: .red
        case .market: .teal
        case .other: .gray
        }
    }

    /// The same color for behind white text.
    var fill: Color {
        switch self {
        case .karaoke, .dancing, .happyHour: .pinkFill
        case .trivia, .tour: .blueFill
        case .liveMusic, .art: .purpleFill
        case .openMic, .dj: .indigoFill
        case .comedy, .food: .orangeFill
        case .sports, .family: .greenFill
        case .theater, .festival: .redFill
        case .market: .tealFill
        case .other: .grayFill
        }
    }
}

// MARK: - When it's on

nonisolated extension LocalEvent {
    /// "On now", "Tonight", "Today", "Tomorrow", "Thursday" within a week, then "Jan 7".
    func dayLabel(now: Date = .now, locale: Locale = .current) -> String {
        if isOn(at: now) { return "On now" }
        switch daysAway(from: now) {
        case 0: return startsInTheEvening ? "Tonight" : "Today"
        case 1: return "Tomorrow"
        case 2...6: return day.formatted(style(locale).weekday(.wide))
        default: return day.formatted(style(locale).month(.abbreviated).day())
        }
    }

    /// Today or tomorrow.
    func isSoon(now: Date = .now) -> Bool { daysAway(from: now) <= 1 }

    /// A weekly night that takes a break, such as over the holidays. Only for the next of all its days, which is
    /// the one that its venue's page shows.
    func isPaused(now: Date = .now) -> Bool { isOff(on: weekdays + [weekday], now: now) }

    /// Is there one of these days of the week before its date, maybe today, on which it would still be on?
    private func isOff(on weekdays: [Int], now: Date) -> Bool {
        isWeekly && stride(from: daysAway(from: now), to: 0, by: -1).lazy.map { moved(by: -$0) }
            .contains { weekdays.contains($0.weekday) && !$0.isOver(at: now) }
    }

    /// "Tonight, 8 PM to 11 PM", or "Thursday, Dec 31, time not given".
    func when(now: Date = .now, locale: Locale = .current) -> String {
        let day = daysAway(from: now) <= 0 && !isOver(at: now) ? dayLabel(now: now, locale: locale) : dayTitle(now: now, locale: locale)
        return "\(day), \(hours(locale: locale) ?? "time not given")"
    }

    /// "Tomorrow", or "Thursday, Dec 31".
    func dayTitle(now: Date = .now, locale: Locale = .current) -> String {
        switch daysAway(from: now) {
        case 0: "Today"
        case 1: "Tomorrow"
        default: day.formatted(style(locale).weekday(.wide).month(.abbreviated).day())
        }
    }

    /// "8 PM", and once it has started "until 11 PM" or "since 8 PM". Nil when the source doesn't say.
    func timeLabel(now: Date = .now, locale: Locale = .current) -> String? {
        guard let startsAt else { return nil }
        guard isOn(at: now) else { return clock(startsAt, locale) }
        return endsAt.map { "until \(clock($0, locale))" } ?? "since \(clock(startsAt, locale))"
    }

    /// "8 PM to 11 PM"
    func hours(locale: Locale = .current) -> String? {
        guard let startsAt else { return nil }
        return clock(startsAt, locale) + (endsAt.map { " to \(clock($0, locale))" } ?? "")
    }

    /// The last day of something that runs for days or weeks, while it's on more than once. A party on
    /// December 31 that is over on January 1 isn't.
    var runsUntil: Date? {
        daysLeft == 0 || weekdaysLeft.count == 1 && daysLeft < 7 ? nil : lastDate.map { noon(on: $0, in: timeZone) }
    }

    /// From the next day it's on to its last one.
    private var daysLeft: Int {
        guard let lastDate else { return 0 }
        return max(0, Int((noon(on: lastDate, in: timeZone).timeIntervalSince(day) / 86_400).rounded()))   // the clocks may change
    }

    /// Those that still come. A show from Thursday to Sunday isn't "Monday to Saturday", though the gallery is.
    private var weekdaysLeft: [Int] { lastDate == nil ? weekdays : weekdays.filter { ($0 - weekday + 7) % 7 <= daysLeft } }

    /// 0 for Sunday.
    private var weekday: Int { calendar(in: timeZone).component(.weekday, from: day) - 1 }

    /// "Every Thursday", "Until January 3", "Friday to Sunday, until January 3", or "Thursday, December 31"
    /// for a single day.
    func occurs(locale: Locale = .current) -> String {
        guard let runsUntil else { return isWeekly ? everyWeek(locale) : wholeDate(locale) }
        let lastDay = runsUntil.formatted(style(locale).month(.wide).day()).replacing(" ", with: "\u{00A0}")   // stays on one line
        guard (1..<7).contains(weekdays.count) else { return "Until \(lastDay)" }
        // Two nights of a concert aren't "every Friday and Saturday".
        let days = daysLeft < 7 ? everyWeek(locale).replacing("Every ", with: "") : everyWeek(locale)
        return "\(days), until \(lastDay)"
    }

    /// For a message: when it's on, and what time. What runs for weeks may not have begun, or may be
    /// closed today, and a weekly night may take a break. Then it says which day is next. A happy hour from
    /// Monday to Friday can be opened under any of its days, so only that day of the week counts, unless
    /// this is the soonest of them.
    func summary(isSoonest: Bool = false, now: Date = .now, locale: Locale = .current) -> String {
        let isBack = isSoonest ? isPaused(now: now) : isOff(on: [weekday], now: now)
        let isLater = isBack || runsUntil != nil && daysAway(from: now) > 0
        let next = isLater ? "Next on \(wholeDate(locale)). " : ""
        return next + occurs(locale: locale) + (hours(locale: locale).map { ", \($0)" } ?? "")
    }

    /// "Thursday, December 31"
    private func wholeDate(_ locale: Locale) -> String { day.formatted(style(locale).weekday(.wide).month(.wide).day()) }

    /// "Every Thursday", "Monday to Friday" or "Every day".
    private func everyWeek(_ locale: Locale) -> String {
        let weekdays = weekdaysLeft
        guard weekdays.count > 1 else { return "Every \(day.formatted(style(locale).weekday(.wide)))" }
        guard weekdays.count < 7 else { return "Every day" }
        var calendar = calendar(in: timeZone)
        calendar.locale = locale
        let names = calendar.weekdaySymbols
        // Days in a row have one first day, also over a weekend.
        let first = weekdays.filter { !weekdays.contains(($0 + 6) % 7) }
        if weekdays.count > 2, first.count == 1 { return "\(names[first[0]]) to \(names[(first[0] + weekdays.count - 1) % 7])" }
        let fromMonday = weekdays.sorted { ($0 + 6) % 7 < ($1 + 6) % 7 }.map { names[$0] }
        return "Every \(fromMonday.formatted(.list(type: .and).locale(locale)))"
    }

    /// True when it has a time and the phone's clock says something else then.
    func isInAnotherTimeZone(phone: TimeZone = .current) -> Bool {
        startsAt.map { timeZone.secondsFromGMT(for: $0) != phone.secondsFromGMT(for: $0) } ?? false
    }

    func isOn(at now: Date) -> Bool {
        guard let startsAt, startsAt <= now else { return false }
        return !isOver(at: now)
    }

    /// Without a time it's over with its day.
    func isOver(at now: Date) -> Bool { probableEnd.map { $0 <= now } ?? (daysAway(from: now) < 0) }

    /// The same, on the first day that isn't over. What runs for weeks and has closed for today is on again
    /// tomorrow. Nil when there is no such day, or when only the backend knows it.
    func next(at now: Date) -> LocalEvent? {
        guard isOver(at: now) else { return self }
        let first = max(1, -daysAway(from: now) - 1)   // last night's may still be on
        return stride(from: first, through: daysLeft, by: 1).lazy.map(moved)
            .first { (weekdays.isEmpty || weekdays.contains($0.weekday)) && !daysOff.contains($0.date) && !$0.isOver(at: now) }
    }

    /// For a page that stays open overnight: on its next day, or still on its last one when there is no other.
    func current(at now: Date = .now) -> LocalEvent { next(at: now) ?? self }

    private func moved(by days: Int) -> LocalEvent {
        let calendar = calendar(in: timeZone)
        func later(_ time: Date) -> Date { calendar.date(byAdding: .day, value: days, to: time) ?? time }
        var event = self
        event.date = later(day).formatted(Date.ISO8601FormatStyle(timeZone: timeZone).year().month().day())
        event.startsAt = startsAt.map(later)
        event.endsAt = endsAt.map(later)
        return event
    }

    /// Two hours after the start when the source doesn't say. The backend assumes the same.
    private var probableEnd: Date? { endsAt ?? startsAt?.addingTimeInterval(2 * 3_600) }

    /// Start and end for a calendar entry. Without a time it fills the whole day, and calendars read
    /// that day in the phone's own time zone, wherever the venue is.
    func calendarTimes(phone: TimeZone = .current) -> (start: Date, end: Date, isAllDay: Bool) {
        guard let startsAt, let probableEnd else {
            let day = noon(on: date, in: phone)
            return (day, day, true)
        }
        return (startsAt, probableEnd, false)
    }

    /// Noon on the day it's on.
    var day: Date { noon(on: date, in: timeZone) }

    private func noon(on date: String, in zone: TimeZone) -> Date {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return startsAt ?? .distantPast }
        return calendar(in: zone).date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)) ?? .distantPast
    }

    private func calendar(in zone: TimeZone) -> Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        return calendar
    }

    private var startsInTheEvening: Bool { startsAt.map { calendar(in: timeZone).component(.hour, from: $0) >= 17 } ?? false }

    /// How many days until the day it's on, at the venue. Counted from noon to noon, because in some
    /// countries the day the clocks change starts at 1 AM.
    fileprivate func daysAway(from now: Date) -> Int {
        let calendar = calendar(in: timeZone)
        let noon = calendar.date(bySettingHour: 12, minute: 0, second: 0, of: now) ?? now
        return calendar.dateComponents([.day], from: noon, to: day).day ?? 0
    }

    private func style(_ locale: Locale) -> Date.FormatStyle { Date.FormatStyle(locale: locale, timeZone: timeZone) }

    private func clock(_ time: Date, _ locale: Locale) -> String { time.clockTime(in: timeZone, locale: locale) }
}

/// What's on at one day, with a heading like "Tomorrow".
nonisolated struct EventDay: Identifiable, Equatable {
    let id: Int
    let title: String
    let events: [LocalEvent]
}

nonisolated extension [LocalEvent] {
    /// What is on now or still to come, soonest first. What runs for weeks comes at the end of its next day.
    func upcoming(at now: Date) -> [LocalEvent] {
        compactMap { $0.next(at: now) }.enumerated().sorted { a, b in
            (a.element.date, a.element.lastDate == nil ? 0 : 1, a.offset) < (b.element.date, b.element.lastDate == nil ? 0 : 1, b.offset)
        }.map(\.element)
    }

    /// Something that's on several days a week only once, on its next day.
    func withoutRepeats() -> [LocalEvent] {
        var seen = Set<[String]>()
        return filter { !$0.isWeekly || seen.insert([$0.place.id, $0.title.lowercased(), $0.hours() ?? ""]).inserted }
    }

    /// The same, day by day. What is still on from last night is with today's.
    func days(at now: Date, locale: Locale = .current) -> [EventDay] {
        Dictionary(grouping: upcoming(at: now)) { Swift.max(0, $0.daysAway(from: now)) }
            .sorted { $0.key < $1.key }
            .map { EventDay(id: $0.key, title: $0.key == 0 ? "Today" : $0.value[0].dayTitle(now: now, locale: locale), events: $0.value) }
    }
}

// MARK: - Reading the backend's answer

nonisolated extension NowReply: Decodable {
    private enum Key: String, CodingKey { case hot, events, looking, outOfTokens = "out_of_tokens" }

    init(from decoder: Decoder) throws {
        let reply = try decoder.container(keyedBy: Key.self)
        hot = try reply.decode([Readable<HotPlace>].self, forKey: .hot).compactMap(\.row)
        events = try reply.decode([Readable<LocalEvent>].self, forKey: .events).compactMap(\.row)
        looking = try reply.decodeIfPresent(Bool.self, forKey: .looking) ?? false
        outOfTokens = try reply.decodeIfPresent(Bool.self, forKey: .outOfTokens) ?? false
    }
}

/// Skips a row this version of the app can't read, so one new kind doesn't hide all the others.
nonisolated struct Readable<Row: Decodable>: Decodable {
    let row: Row?
    init(from decoder: Decoder) throws { row = try? Row(from: decoder) }
}

nonisolated extension HotPlace: Decodable {
    private enum Key: String, CodingKey {
        case place_id, name, lat, lng, category, level, score, reason, week_pct, month_pct, source_name, source_url
    }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        let interest = Interest(rawValue: try row.decode(String.self, forKey: .category))
        place = Place(id: try row.decode(String.self, forKey: .place_id), name: try row.decode(String.self, forKey: .name),
                      coordinate: .init(latitude: try row.decode(Double.self, forKey: .lat), longitude: try row.decode(Double.self, forKey: .lng)),
                      types: interest.map { [$0.typicalType] } ?? [])
        level = try row.decode(HeatLevel.self, forKey: .level)
        score = try row.decode(Double.self, forKey: .score)
        reason = try row.decode(String.self, forKey: .reason)
        weekPercent = try row.decodeIfPresent(Double.self, forKey: .week_pct)
        monthPercent = try row.decodeIfPresent(Double.self, forKey: .month_pct)
        sourceName = try row.decode(String.self, forKey: .source_name)
        sourceURL = URL(webAddress: try row.decodeIfPresent(String.self, forKey: .source_url))
    }
}

nonisolated extension LocalEvent: Decodable {
    private enum Key: String, CodingKey {
        case id, title, category, place_id, place_name, lat, lng, date, last_date, not_on, starts_at, ends_at, time_zone, weekly, weekdays
        case source_name, source_url, verified_at
    }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        id = try row.decode(String.self, forKey: .id)
        title = try row.decode(String.self, forKey: .title)
        kind = EventKind(rawValue: try row.decode(String.self, forKey: .category)) ?? .other
        place = Place(id: try row.decode(String.self, forKey: .place_id), name: try row.decode(String.self, forKey: .place_name),
                      coordinate: .init(latitude: try row.decode(Double.self, forKey: .lat), longitude: try row.decode(Double.self, forKey: .lng)),
                      types: [])   // we know what's on there, not what it is
        isWeekly = try row.decode(Bool.self, forKey: .weekly)
        weekdays = try (row.decodeIfPresent([Int].self, forKey: .weekdays) ?? []).filter { (0...6).contains($0) }
        date = try row.decode(String.self, forKey: .date)
        lastDate = try row.decodeIfPresent(String.self, forKey: .last_date)
        daysOff = try row.decodeIfPresent([String].self, forKey: .not_on) ?? []
        startsAt = moment(try row.decodeIfPresent(String.self, forKey: .starts_at))
        endsAt = moment(try row.decodeIfPresent(String.self, forKey: .ends_at))
        timeZone = TimeZone(identifier: try row.decode(String.self, forKey: .time_zone)) ?? .current
        sourceName = try row.decode(String.self, forKey: .source_name)
        sourceURL = URL(webAddress: try row.decodeIfPresent(String.self, forKey: .source_url))
        checkedAt = moment(try row.decodeIfPresent(String.self, forKey: .verified_at))
    }
}

/// "2026-12-24T20:00:00-06:00", with or without fractions of a second.
private nonisolated func moment(_ text: String?) -> Date? {
    guard let text else { return nil }
    return (try? Date(text, strategy: .iso8601)) ?? (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
}

nonisolated extension Interest {
    /// One Google type that gives a place of this kind the right icon and name.
    var typicalType: String {
        switch self {
        case .sightseeing: "tourist_attraction"
        case .food: "restaurant"
        case .drinks: "bar"
        case .coffee: "cafe"
        case .outdoors: "park"
        case .museums: "museum"
        case .activities: "amusement_park"
        case .nightlife: "night_club"
        case .shopping: "shopping_mall"
        }
    }
}
