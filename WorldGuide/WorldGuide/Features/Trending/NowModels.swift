import CoreLocation
import Foundation
import SwiftUI

/// What the backend knows about an area or a place (functions/src/trending/nearby.ts).
nonisolated struct NowReply: Equatable, Sendable {
    /// Hottest first.
    var hot: [HotPlace] = []
    /// Soonest first.
    var events: [LocalEvent] = []
    /// The backend is still looking this area up, so more may arrive in a minute or two.
    var looking = false
}

/// A place that is getting a lot more attention than usual.
nonisolated struct HotPlace: Identifiable, Hashable, Sendable {
    let place: Place
    let level: HeatLevel
    /// 0 to 100. A place shows from 40, is hot from 60 and on fire from 80.
    let score: Double
    /// One short sentence, like "New rooftop bar, opened in December".
    let reason: String
    /// How much its readership on Wikipedia grew, in percent. Nil for places without a page there.
    var weekPercent: Double?
    var monthPercent: Double?
    let sourceName: String
    let sourceURL: URL?

    var id: String { place.id }
}

/// Something on at a place: a single night, or a regular one such as karaoke every Thursday.
nonisolated struct LocalEvent: Identifiable, Hashable, Sendable {
    let id: String
    let title: String
    let kind: EventKind
    let place: Place
    let isWeekly: Bool
    /// The next day it's on, at the venue: "2026-12-31".
    let date: String
    /// Nil when the source doesn't give a time.
    let startsAt: Date?
    let endsAt: Date?
    /// The venue's. Every day and time is shown in it.
    let timeZone: TimeZone
    let sourceName: String
    let sourceURL: URL?
    /// When we last saw it at the source.
    let checkedAt: Date?
}

/// Raw values are part of the backend contract (`EVENT_CATEGORIES` in functions/src/trending/store.ts).
nonisolated enum EventKind: String, CaseIterable, Identifiable, Sendable {
    case karaoke, trivia, comedy, dj, dancing, sports, theater, art, market, festival, family, tour, food, other
    case liveMusic = "live_music"
    case openMic = "open_mic"
    case happyHour = "happy_hour"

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

    var symbol: String {
        switch self {
        case .karaoke: "music.mic"
        case .trivia: "questionmark.bubble.fill"
        case .liveMusic: "guitars.fill"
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
        case .karaoke, .dancing: .pink
        case .trivia, .tour: .blue
        case .liveMusic, .art: .purple
        case .openMic, .dj: .indigo
        case .comedy, .happyHour, .food: .orange
        case .sports, .family: .green
        case .theater, .festival: .red
        case .market: .teal
        case .other: .gray
        }
    }

    /// The same color for behind white text.
    var fill: Color {
        switch self {
        case .karaoke, .dancing: .pinkFill
        case .trivia, .tour: .blueFill
        case .liveMusic, .art: .purpleFill
        case .openMic, .dj: .indigoFill
        case .comedy, .happyHour, .food: .orangeFill
        case .sports, .family: .greenFill
        case .theater, .festival: .redFill
        case .market: .tealFill
        case .other: .grayFill
        }
    }

    /// A Google type that gives the venue a fitting icon. We only know what's on there, not what it is.
    fileprivate var venueTypes: [String] {
        switch self {
        case .karaoke, .trivia, .liveMusic, .openMic, .comedy, .dj, .dancing, .happyHour: ["live_music_venue"]
        case .market: ["market"]
        case .art: ["art_gallery"]
        case .sports, .theater, .festival, .family, .tour, .food, .other: []
        }
    }
}

// MARK: - When it's on

nonisolated extension LocalEvent {
    /// "On now", "Tonight", "Today", "Tomorrow", "Thursday" within a week, then "Jan 7".
    func dayLabel(now: Date = .now, locale: Locale = .current) -> String {
        if isOn(at: now) { return "On now" }
        switch daysAway(from: now) {
        case ...0: return startsInTheEvening ? "Tonight" : "Today"
        case 1: return "Tomorrow"
        case 2...6: return day.formatted(style(locale).weekday(.wide))
        default: return day.formatted(style(locale).month(.abbreviated).day())
        }
    }

    /// For a heading over one day's events: "Today", "Tomorrow", then "Thursday, Dec 31".
    func dayTitle(now: Date = .now, locale: Locale = .current) -> String {
        switch daysAway(from: now) {
        case ...0: "Today"
        case 1: "Tomorrow"
        default: day.formatted(style(locale).weekday(.wide).month(.abbreviated).day())
        }
    }

    /// "8 PM", or "until 11 PM" once it has started. Nil when the source doesn't say.
    func timeLabel(now: Date = .now, locale: Locale = .current) -> String? {
        guard let startsAt else { return nil }
        if isOn(at: now) { return endsAt.map { "until \(clock($0, locale))" } }
        return clock(startsAt, locale)
    }

    /// "8 PM to 11 PM"
    func hours(locale: Locale = .current) -> String? {
        guard let startsAt else { return nil }
        return clock(startsAt, locale) + (endsAt.map { " to \(clock($0, locale))" } ?? "")
    }

    /// "Every Thursday", or "Thursday, December 31" for something that happens once.
    func occurs(locale: Locale = .current) -> String {
        isWeekly ? "Every \(day.formatted(style(locale).weekday(.wide)))"
                 : day.formatted(style(locale).weekday(.wide).month(.wide).day())
    }

    /// True when the phone's clock says something else than the venue's.
    var isInAnotherTimeZone: Bool {
        let at = startsAt ?? day
        return timeZone.secondsFromGMT(for: at) != TimeZone.current.secondsFromGMT(for: at)
    }

    func isOn(at now: Date) -> Bool {
        guard let startsAt, startsAt <= now else { return false }
        return now < endsAt ?? startsAt.addingTimeInterval(2 * 3_600)   // the backend assumes the same
    }

    /// Noon on the day it's on.
    var day: Date {
        let parts = date.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return startsAt ?? .distantPast }
        return calendar.date(from: DateComponents(year: parts[0], month: parts[1], day: parts[2], hour: 12)) ?? .distantPast
    }

    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        return calendar
    }

    private var startsInTheEvening: Bool { startsAt.map { calendar.component(.hour, from: $0) >= 17 } ?? false }

    private func daysAway(from now: Date) -> Int {
        calendar.dateComponents([.day], from: calendar.startOfDay(for: now), to: calendar.startOfDay(for: day)).day ?? 0
    }

    private func style(_ locale: Locale) -> Date.FormatStyle { Date.FormatStyle(locale: locale, timeZone: timeZone) }

    /// "8 PM", "8:30 PM", or "20:00" on a 24-hour clock.
    private func clock(_ time: Date, _ locale: Locale) -> String {
        let is24Hour = [.zeroToTwentyThree, .oneToTwentyFour].contains(locale.hourCycle)
        let isFullHour = calendar.component(.minute, from: time) == 0
        return time.formatted(isFullHour && !is24Hour ? style(locale).hour() : style(locale).hour().minute())
    }
}

// MARK: - Reading the backend's answer

nonisolated extension NowReply: Decodable {
    private enum Key: String, CodingKey { case hot, events, looking }

    init(from decoder: Decoder) throws {
        let reply = try decoder.container(keyedBy: Key.self)
        hot = try reply.decode([Readable<HotPlace>].self, forKey: .hot).compactMap(\.row)
        events = try reply.decode([Readable<LocalEvent>].self, forKey: .events).compactMap(\.row)
        looking = try reply.decodeIfPresent(Bool.self, forKey: .looking) ?? false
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
        sourceURL = webAddress(try row.decodeIfPresent(String.self, forKey: .source_url))
    }
}

nonisolated extension LocalEvent: Decodable {
    private enum Key: String, CodingKey {
        case id, title, category, place_id, place_name, lat, lng, date, starts_at, ends_at, time_zone, weekly
        case source_name, source_url, verified_at
    }

    init(from decoder: Decoder) throws {
        let row = try decoder.container(keyedBy: Key.self)
        id = try row.decode(String.self, forKey: .id)
        title = try row.decode(String.self, forKey: .title)
        kind = EventKind(rawValue: try row.decode(String.self, forKey: .category)) ?? .other
        place = Place(id: try row.decode(String.self, forKey: .place_id), name: try row.decode(String.self, forKey: .place_name),
                      coordinate: .init(latitude: try row.decode(Double.self, forKey: .lat), longitude: try row.decode(Double.self, forKey: .lng)),
                      types: kind.venueTypes)
        isWeekly = try row.decode(Bool.self, forKey: .weekly)
        date = try row.decode(String.self, forKey: .date)
        startsAt = moment(try row.decodeIfPresent(String.self, forKey: .starts_at))
        endsAt = moment(try row.decodeIfPresent(String.self, forKey: .ends_at))
        timeZone = TimeZone(identifier: try row.decode(String.self, forKey: .time_zone)) ?? .current
        sourceName = try row.decode(String.self, forKey: .source_name)
        sourceURL = webAddress(try row.decodeIfPresent(String.self, forKey: .source_url))
        checkedAt = moment(try row.decodeIfPresent(String.self, forKey: .verified_at))
    }
}

/// "2026-12-24T20:00:00-06:00", with or without fractions of a second.
private nonisolated func moment(_ text: String?) -> Date? {
    guard let text else { return nil }
    return (try? Date(text, strategy: .iso8601)) ?? (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true)))
}

/// Links come from the web, so only ones a browser would open are kept.
private nonisolated func webAddress(_ text: String?) -> URL? {
    guard let url = text.flatMap(URL.init(string:)), ["https", "http"].contains(url.scheme?.lowercased()) else { return nil }
    return url
}

private nonisolated extension Interest {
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
