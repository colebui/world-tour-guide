import CoreLocation
import Foundation

/// Hot places and events for demo mode. All made up, with dates and times that fit the day it's opened.
struct DemoNow: NowSource {
    let account: AccountModel

    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        guard !account.needsPlus else { return NowReply(needsPlan: true) }
        return center.distance(to: DemoData.here) < 30_000 ? NowReply(hot: Self.hot, events: Self.events) : NowReply()
    }

    func at(_ place: Place) async throws -> NowReply {
        guard !DemoMode.hasNoTokens else { return NowReply() }
        return NowReply(hot: Self.hot.filter { $0.place == place }, events: Self.events.filter { $0.place == place })
    }

    /// Finds something at the café and nothing anywhere else, so both answers can be seen.
    func findEvents(at placeID: String) async throws -> [LocalEvent] {
        guard !DemoMode.hasNoTokens else { throw BackendFailure.limited(.monthly) }
        try await Task.sleep(for: .seconds(2))
        let fado = Self.event("Fado by the window", .liveMusic, at: "Café A Brasileira", starts: Self.day(2, at: 19), hours: 2, weekly: true)
        return fado.place.id == placeID ? [fado] : []
    }

    private static let source = "example.com"
    private static let link = URL(string: "https://example.com")

    private static let hot: [HotPlace] = [
        HotPlace(place: DemoData.carmo, level: .onFire, score: 86, reason: "New light show in the ruins, through January",
                 weekPercent: 172, monthPercent: 95, sourceName: source, sourceURL: link),
        HotPlace(place: DemoData.timeOut, level: .hot, score: 71, reason: "Three new kitchens opened this month",
                 sourceName: source, sourceURL: link),
        HotPlace(place: place("Pavilhão Chinês"), level: .warmingUp, score: 50, reason: "On two lists of the city’s best bars",
                 sourceName: source, sourceURL: link),
        HotPlace(place: DemoData.gulbenkian, level: .warmingUp, score: 44, reason: "Looked up 31% more than usual this week",
                 weekPercent: 31, monthPercent: 12, sourceName: source, sourceURL: link),
    ]

    private static var events: [LocalEvent] {
        let lastHour = lisbon.dateInterval(of: .hour, for: .now.addingTimeInterval(-3_600))!.start
        let drinks = (0..<7).map { day($0, at: 17) }.filter { !lisbon.isDateInWeekend($0) }.map {
            event("Sunset Drinks", .happyHour, at: "Park Rooftop", starts: $0, hours: 2, weekly: true, on: [1, 2, 3, 4, 5])
        }
        let others = [
            event("Tile Painting Class", .art, at: "National Tile Museum", starts: lastHour, hours: 3, weekly: false),   // always on now
            event("Riverside Lights", .festival, at: "Praça do Comércio", starts: day(0, at: 18), hours: 5, weekly: false, until: day(12, at: 18)),
            event("Karaoke Night", .karaoke, at: "Park Rooftop", starts: day(0, at: 21), hours: 4, weekly: true),
            event("Pub Quiz", .trivia, at: "Pavilhão Chinês", starts: day(1, at: 20), hours: 2, weekly: true),
            event("Winter Concert", .liveMusic, at: "Calouste Gulbenkian Museum", starts: day(2, at: 18), hours: 2, weekly: false),
            event("Flower Market", .market, at: "Jardim da Estrela", starts: day(3, at: 9), hours: 5, weekly: true),
            event("Open Mic", .openMic, at: "Park Rooftop", starts: day(5, at: 20), hours: 3, weekly: true),
        ]
        return (drinks + others).sorted { $0.startsAt! < $1.startsAt! }
    }

    private static let lisbon: Calendar = {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/Lisbon")!
        return calendar
    }()

    private static func day(_ days: Int, at hour: Int) -> Date {
        lisbon.date(bySettingHour: hour, minute: 0, second: 0, of: lisbon.date(byAdding: .day, value: days, to: .now)!)!
    }

    private static func place(_ name: String) -> Place { DemoData.places.first { $0.name == name }! }

    private static func event(_ title: String, _ kind: EventKind, at venue: String, starts: Date, hours: Double, weekly: Bool,
                              on weekdays: [Int] = [], until last: Date? = nil) -> LocalEvent {
        let format = Date.ISO8601FormatStyle(timeZone: lisbon.timeZone).year().month().day()
        let date = starts.formatted(format)
        return LocalEvent(id: "demo-\(title)-\(date)", title: title, kind: kind, place: place(venue), isWeekly: weekly,
                   weekdays: weekdays, date: date, lastDate: last?.formatted(format),
                   startsAt: starts, endsAt: starts.addingTimeInterval(hours * 3_600), timeZone: lisbon.timeZone,
                   sourceName: source, sourceURL: link, checkedAt: .now)
    }
}
