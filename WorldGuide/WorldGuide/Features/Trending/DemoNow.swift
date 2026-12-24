import CoreLocation
import Foundation

/// Hot places and events for demo mode. All made up, with dates and times that fit the day it's opened.
struct DemoNow: NowSource {
    func around(_ center: CLLocationCoordinate2D) async throws -> NowReply {
        center.distance(to: DemoData.here) < 30_000 ? NowReply(hot: Self.hot, events: Self.events) : NowReply()
    }

    func at(_ place: Place) async throws -> NowReply {
        NowReply(hot: Self.hot.filter { $0.place == place }, events: Self.events.filter { $0.place == place })
    }

    /// Finds something at the café and nothing anywhere else, so both answers can be seen.
    func findEvents(at placeID: String) async throws -> [LocalEvent] {
        try await Task.sleep(for: .seconds(2))
        let fado = Self.event("Fado by the window", .liveMusic, at: "Café A Brasileira", inDays: 2, from: 19, hours: 2, weekly: true)
        return fado.place.id == placeID ? [fado] : []
    }

    private static let hot: [HotPlace] = [
        HotPlace(place: DemoData.carmo, level: .onFire, score: 86, reason: "New light show in the ruins, through January",
                 weekPercent: 172, monthPercent: 95, sourceName: "Demo", sourceURL: nil),
        HotPlace(place: DemoData.timeOut, level: .hot, score: 71, reason: "Three new kitchens opened this month",
                 sourceName: "Demo", sourceURL: nil),
        HotPlace(place: place("Pavilhão Chinês"), level: .warmingUp, score: 50, reason: "On two lists of the city's best bars",
                 sourceName: "Demo", sourceURL: nil),
        HotPlace(place: DemoData.gulbenkian, level: .warmingUp, score: 44, reason: "Looked up 31% more than usual this week",
                 weekPercent: 31, monthPercent: 12, sourceName: "Demo", sourceURL: nil),
    ]

    private static var events: [LocalEvent] {
        [event("Karaoke Night", .karaoke, at: "Park Rooftop", inDays: 0, from: 21, hours: 4, weekly: true),
         event("Pub Quiz", .trivia, at: "Pavilhão Chinês", inDays: 1, from: 20, hours: 2, weekly: true),
         event("Winter Concert", .liveMusic, at: "Calouste Gulbenkian Museum", inDays: 2, from: 18, hours: 2, weekly: false),
         event("Flower Market", .market, at: "Jardim da Estrela", inDays: 3, from: 9, hours: 5, weekly: true),
         event("Open Mic", .openMic, at: "Park Rooftop", inDays: 5, from: 20, hours: 3, weekly: true)]
    }

    private static func place(_ name: String) -> Place { DemoData.places.first { $0.name == name }! }

    private static func event(_ title: String, _ kind: EventKind, at venue: String, inDays days: Int,
                              from hour: Int, hours: Double, weekly: Bool) -> LocalEvent {
        let lisbon = TimeZone(identifier: "Europe/Lisbon")!
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = lisbon
        let day = calendar.date(byAdding: .day, value: days, to: calendar.startOfDay(for: .now))!
        let starts = calendar.date(bySettingHour: hour, minute: 0, second: 0, of: day)!
        return LocalEvent(id: "demo-\(title)", title: title, kind: kind, place: place(venue), isWeekly: weekly,
                          date: day.formatted(Date.ISO8601FormatStyle(timeZone: lisbon).year().month().day()),
                          startsAt: starts, endsAt: starts.addingTimeInterval(hours * 3_600), timeZone: lisbon,
                          sourceName: "Demo", sourceURL: nil, checkedAt: .now)
    }
}
